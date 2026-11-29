package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func basicV3Site() Site {
	return Site{ID: "site-test", Name: "Site", Domains: []string{"app.example.invalid"}, Template: "generic", Upstream: "http://127.0.0.1:19091", Enabled: true, Status: "draft", UpdatedAt: now()}
}
func TestV3WizardRouteValidationAndClone(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	cookie, csrf := testLogin(t, a)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer server.Close()
	input := SiteInput{Name: "wizard", Domains: []string{"app.example.invalid"}, Template: "generic", Upstream: server.URL, Enabled: true, Routes: []PathRoute{{PathPrefix: "/api", Upstream: server.URL, Enabled: true}}}
	w := callAPI(a, "POST", "/api/sites/preview", map[string]any{"site": input}, cookie, csrf)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"ok":true`) {
		t.Fatal(w.Code, w.Body.String())
	}
	if len(a.store.Read().Sites) != 0 {
		t.Fatal("preview mutated state")
	}
	w = callAPI(a, "POST", "/api/sites", input, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var s Site
	decodeData(t, w, &s)
	if s.Routes[0].ID == "" {
		t.Fatal("missing generated route id")
	}
	w = callAPI(a, "POST", "/api/sites/"+s.ID+"/copy", map[string]any{"name": "copy", "domains": []string{"copy.example.invalid"}}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var clone Site
	decodeData(t, w, &clone)
	if clone.Enabled || clone.ID == s.ID || len(clone.Records) > 0 || len(clone.Routes) != 1 {
		t.Fatal("bad clone", clone)
	}
	backupFile, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(backupFile)
	archive, e := inspectArchive(backupFile)
	if e != nil {
		t.Fatal(e)
	}
	restoredClone, exists := archive.State.Sites[clone.ID]
	if !exists || !sameJSON(restoredClone, clone) {
		t.Fatal("clone did not roundtrip through native backup", restoredClone)
	}
	bad := s
	bad.Routes[0].Upstream = "http://127.0.0.1:19082"
	if validateSite(bad, a.cfg, a.store.Read()) == nil {
		t.Fatal("route exposes manager")
	}
	bad = s
	bad.Routes = append([]PathRoute{}, s.Routes...)
	bad.Routes[0].PathPrefix = "/api/*"
	if validateSite(bad, a.cfg, a.store.Read()) == nil {
		t.Fatal("wildcard accepted")
	}
}
func TestV3NativeAndPortableRulesHistory(t *testing.T) {
	a := testApp(t)
	s := basicV3Site()
	s.Routes = []PathRoute{{ID: "r1", PathPrefix: "/api", Upstream: "http://127.0.0.1:19888", Enabled: true, StripPrefix: true}}
	s.Migration = &DNSMigration{State: "migrated", Token: "private-token", Before: []DNSRecord{{ID: "r", Type: "A", Content: "192.0.2.1", TTL: 1800}}}
	a.store.Update(func(st *State) error { st.Sites[s.ID] = s; return nil })
	p, e := a.portable()
	if e != nil {
		t.Fatal(e)
	}
	state, e := a.importPortable(mustJSON(p))
	if e != nil {
		t.Fatal(e)
	}
	got := state.Sites[s.ID]
	if !sameJSON(got.Routes, s.Routes) || got.Migration.State != "archived" || got.Migration.Token != "" || len(got.Migration.Before) != 1 {
		t.Fatal("portable lost rules/history", got)
	}
	file, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(file)
	archive, e := inspectArchive(file)
	if e != nil {
		t.Fatal(e)
	}
	if !sameJSON(archive.State.Sites[s.ID].Routes, s.Routes) || archive.State.Sites[s.ID].Migration.Token != "private-token" {
		t.Fatal("native lost history")
	}
}
func TestV3BeforeRestoreStagingAndRollback(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	a.store.Update(func(st *State) error {
		st.Sites["old"] = Site{ID: "old", Name: "old", Domains: []string{"old.example.invalid"}, Template: "generic", Upstream: "http://127.0.0.1:19091"}
		return nil
	})
	f, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	b, _ := os.ReadFile(f)
	a.store.Update(func(st *State) error {
		delete(st.Sites, "old")
		st.Sites["new"] = Site{ID: "new", Name: "new", Domains: []string{"new.example.invalid"}, Template: "generic", Upstream: "http://127.0.0.1:19092"}
		return nil
	})
	if e = a.restoreOnline(f, b); e != nil {
		t.Fatal(e)
	}
	cookie, csrf := testLogin(t, a)
	w := callAPI(a, "GET", "/api/backup/recovery-before", nil, cookie, csrf)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"available":true`) {
		t.Fatal(w.Body.String())
	}
	w = callAPI(a, "POST", "/api/backup/recovery-before/inspect", map[string]any{}, cookie, csrf)
	var inspected struct{ ID string }
	decodeData(t, w, &inspected)
	staged := filepath.Join(a.dir, "pending-backups", inspected.ID)
	original, _ := os.ReadFile(staged)
	if len(original) == 0 {
		t.Fatal("not staged")
	}
	if e = a.restoreOnline(staged, original); e != nil {
		t.Fatal(e)
	}
	if _, ok := a.store.Read().Sites["new"]; !ok {
		t.Fatal("rollback did not restore former current state")
	}
	after, _ := os.ReadFile(staged)
	if string(original) != string(after) {
		t.Fatal("staged input overwritten")
	}
}
func TestV3CertificateRealDatesAndExpiry(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "isolated test CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(90 * 24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, e := x509.CreateCertificate(rand.Reader, root, root, &key.PublicKey, key)
	if e != nil {
		t.Fatal(e)
	}
	ca, _ := x509.ParseCertificate(der)
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	for _, tc := range []struct {
		days   int
		status string
	}{{60, "ready"}, {10, "expiring"}, {-1, "expired"}} {
		leaf := &x509.Certificate{SerialNumber: big.NewInt(int64(tc.days + 100)), DNSNames: []string{"app.example.invalid"}, NotBefore: time.Now().Add(-48 * time.Hour), NotAfter: time.Now().Add(time.Duration(tc.days) * 24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		raw, e := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, key)
		if e != nil {
			t.Fatal(e)
		}
		cert, _ := x509.ParseCertificate(raw)
		got := certificateDetails("s", "app.example.invalid", []*x509.Certificate{cert, ca}, roots)
		if got.Status != tc.status || got.ExpiresAt == nil || got.DaysRemaining == nil {
			t.Fatal(got)
		}
		bad := certificateDetails("s", "other.example.invalid", []*x509.Certificate{cert, ca}, roots)
		if bad.Status == "ready" || bad.Status == "expiring" {
			t.Fatal("wrong hostname accepted")
		}
	}
}
func TestV3MigrationDriftLostResponseAndUndo(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	cookie, csrf := testLogin(t, a)
	var mu sync.Mutex
	current := DNSRecord{ID: "dns1", Name: "app.example.invalid", Type: "A", Content: "192.0.2.1", TTL: 1800, Meta: map[string]any{"comment": "keep"}}
	writes := 0
	lose := false
	a.dns.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		defer mu.Unlock()
		var response any
		switch {
		case strings.Contains(r.URL.Path, "dns_records") && r.Method == "GET":
			m := map[string]any{"id": current.ID, "name": current.Name, "type": current.Type, "content": current.Content, "ttl": current.TTL, "proxied": current.Proxied, "comment": "keep"}
			response = []any{m}
		case strings.Contains(r.URL.Path, "dns_records") && r.Method == "PUT":
			var m map[string]any
			json.NewDecoder(r.Body).Decode(&m)
			current.Content = ds(m["content"])
			current.TTL = int(m["ttl"].(float64))
			current.Proxied = m["proxied"].(bool)
			writes++
			if lose {
				lose = false
				return nil, fmt.Errorf("simulated lost response")
			}
			response = map[string]any{}
		default:
			response = map[string]any{"id": "zone", "name": "example.invalid"}
		}
		raw := mustJSON(map[string]any{"success": true, "result": response})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(raw))), Header: http.Header{}}, nil
	})}
	enc, _ := a.store.Encrypt(map[string]string{"apiToken": "test-only-token"})
	s := basicV3Site()
	s.ProviderID = "p"
	s.IPv4 = "192.0.2.2"
	a.store.Update(func(st *State) error {
		st.Providers["p"] = Provider{ID: "p", Type: "cloudflare", Zone: "example.invalid", ZoneID: "zone", Encrypted: enc}
		st.Sites[s.ID] = s
		return nil
	})
	preview := func() string {
		w := callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/preview", map[string]any{}, cookie, csrf)
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		var out struct{ Token string }
		decodeData(t, w, &out)
		return out.Token
	}
	token := preview()
	mu.Lock()
	current.TTL = 900
	mu.Unlock()
	w := callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/confirm", map[string]any{"token": token, "confirm": true}, cookie, csrf)
	if w.Code != 409 || writes != 0 {
		t.Fatal("stale preview wrote", w.Body.String())
	}
	token = preview()
	mu.Lock()
	lose = true
	mu.Unlock()
	w = callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/confirm", map[string]any{"token": token, "confirm": true}, cookie, csrf)
	if w.Code != 409 || writes != 1 {
		t.Fatal("lost response test", w.Body.String())
	}
	w = callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/confirm", map[string]any{"token": token, "confirm": true}, cookie, csrf)
	if w.Code != 202 || writes != 1 {
		t.Fatal("retry duplicated write", w.Body.String())
	}
	for i := 0; i < 100; i++ {
		if a.opMu.TryLock() {
			a.opMu.Unlock()
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	w = callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/undo", map[string]any{"confirm": true}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	mu.Lock()
	if current.Content != "192.0.2.1" || current.TTL != 900 || writes != 2 {
		t.Fatal(current, writes)
	}
	mu.Unlock()
	w = callAPI(a, "POST", "/api/sites/"+s.ID+"/migration/undo", map[string]any{"confirm": true}, cookie, csrf)
	if w.Code != 200 || writes != 2 {
		t.Fatal("undo not idempotent", w.Body.String())
	}
}
func TestV3RealCaddyRoutes(t *testing.T) {
	bin := os.Getenv("CADDY_TEST_BIN")
	if bin == "" {
		t.Skip("set CADDY_TEST_BIN for real gateway integration")
	}
	serve := func(label string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, label+":"+r.URL.RequestURI()) }))
	}
	base, api, v2 := serve("base"), serve("api"), serve("v2")
	defer base.Close()
	defer api.Close()
	defer v2.Close()
	usedPorts := map[int]bool{}
	port := func() int {
		var lastErr error
		for attempt := 0; attempt < 100; attempt++ {
			tcp, e := net.Listen("tcp", "127.0.0.1:0")
			if e != nil {
				t.Fatal(e)
			}
			selected := tcp.Addr().(*net.TCPAddr).Port
			if usedPorts[selected] {
				tcp.Close()
				continue
			}
			// Caddy serves HTTP/3 on UDP at the HTTPS port. Windows can allow
			// TCP while reserving the same UDP port, so probe both transports.
			udp, e := net.ListenPacket("udp", fmt.Sprintf("127.0.0.1:%d", selected))
			tcp.Close()
			if e != nil {
				lastErr = e
				continue
			}
			udp.Close()
			usedPorts[selected] = true
			return selected
		}
		t.Fatalf("no free TCP+UDP test port after 100 attempts: %v", lastErr)
		return 0
	}
	dir := t.TempDir()
	c := Config{Listen: fmt.Sprintf("127.0.0.1:%d", port()), CaddyAdmin: fmt.Sprintf("http://127.0.0.1:%d", port()), CaddyData: filepath.Join(dir, "caddy"), HTTPPort: port(), HTTPSPort: port(), InternalTLS: true}
	s := Site{ID: "s", Name: "routes", Domains: []string{"routes.localhost"}, Template: "yoga", Upstream: base.URL, Enabled: true, Routes: []PathRoute{{ID: "r1", PathPrefix: "/api", Upstream: api.URL, Enabled: true}, {ID: "r2", PathPrefix: "/api/v2", Upstream: v2.URL, Enabled: true, StripPrefix: true}, {ID: "r3", PathPrefix: "/disabled", Upstream: api.URL, Enabled: false}, {ID: "r4", PathPrefix: "/backups", Upstream: api.URL, Enabled: true}, {ID: "r5", PathPrefix: "/private", Upstream: api.URL, Enabled: true, StripPrefix: true}}}
	raw, e := renderConfig(c, map[string]Site{"s": s})
	if e != nil {
		t.Fatal(e)
	}
	config := filepath.Join(dir, "config.json")
	os.WriteFile(config, raw, 0600)
	log, _ := os.Create(filepath.Join(dir, "caddy.log"))
	defer log.Close()
	cmd := exec.Command(bin, "run", "--config", config)
	cmd.Stdout = log
	cmd.Stderr = log
	cmd.Env = append(os.Environ(), "XDG_DATA_HOME="+filepath.Join(dir, "xdg-data"), "XDG_CONFIG_HOME="+filepath.Join(dir, "xdg-config"))
	if e = cmd.Start(); e != nil {
		t.Fatal(e)
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, fmt.Sprintf("127.0.0.1:%d", c.HTTPSPort))
	}}
	client := &http.Client{Transport: tr, Timeout: time.Second}
	defer tr.CloseIdleConnections()
	ready := false
	for i := 0; i < 100; i++ {
		r, e := client.Get("https://routes.localhost/")
		if e == nil {
			r.Body.Close()
			ready = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		b, _ := os.ReadFile(filepath.Join(dir, "caddy.log"))
		t.Fatal("Caddy start", string(b))
	}
	noRedirect := *client
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	redirected, e := noRedirect.Get("https://routes.localhost/private/admin")
	if e != nil {
		t.Fatal(e)
	}
	redirected.Body.Close()
	if redirected.StatusCode != 301 || redirected.Header.Get("Location") != "/private/admin/" {
		t.Fatalf("strip redirect escaped route: %d %s", redirected.StatusCode, redirected.Header.Get("Location"))
	}
	for _, tc := range []struct {
		path, want string
		code       int
	}{{"/private/admin", "api:/admin/", 200}, {"/admin", "base:/admin/", 200}, {"/api?x=1", "api:/api?x=1", 200}, {"/api/x?x=1", "api:/api/x?x=1", 200}, {"/apix", "base:/apix", 200}, {"/api/v2/x?q=2", "v2:/x?q=2", 200}, {"/disabled", "base:/disabled", 200}, {"/backups/archive", "", 404}, {"/.env", "", 404}, {"/private/storage/file", "", 404}, {"/private/%73torage/file", "", 404}, {"/private/.env", "", 404}} {
		r, e := client.Get("https://routes.localhost" + tc.path)
		if e != nil {
			t.Fatal(e)
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != tc.code || string(b) != tc.want {
			t.Fatalf("%s got %d %s", tc.path, r.StatusCode, b)
		}
	}
}
