package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
)

func testConfig(t *testing.T) Config {
	t.Helper()
	return Config{Listen: "127.0.0.1:19082", ManagementDomain: "manage.localhost", CaddyAdmin: "http://127.0.0.1:20201", CaddyData: filepath.Join(t.TempDir(), "caddy"), HTTPPort: 18082, HTTPSPort: 18445, InternalTLS: true}
}
func testApp(t *testing.T) *App {
	t.Helper()
	cfg := testConfig(t)
	dir := filepath.Join(t.TempDir(), "data")
	if e := initialize(dir, "admin", "test-password-123456", cfg); e != nil {
		t.Fatal(e)
	}
	s, e := openStore(dir)
	if e != nil {
		t.Fatal(e)
	}
	a, e := newApp(dir, cfg, s)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { a.Close(); s.Close() })
	return a
}
func callAPI(a *App, method, path string, body any, cookie, csrf string) *httptest.ResponseRecorder {
	var b io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		b = bytes.NewReader(raw)
	}
	r := httptest.NewRequest(method, "http://"+a.cfg.Listen+path, b)
	r.Host = a.cfg.Listen
	r.Header.Set("Origin", "http://"+a.cfg.Listen)
	r.Header.Set("Content-Type", "application/json")
	if cookie != "" {
		r.Header.Set("Cookie", cookie)
	}
	if csrf != "" {
		r.Header.Set("X-CSRF-Token", csrf)
	}
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, r)
	return w
}
func decodeData(t *testing.T, w *httptest.ResponseRecorder, target any) {
	t.Helper()
	var reply struct {
		Data json.RawMessage `json:"data"`
	}
	if e := json.Unmarshal(w.Body.Bytes(), &reply); e != nil {
		t.Fatal(e)
	}
	if e := json.Unmarshal(reply.Data, target); e != nil {
		t.Fatalf("%v %s", e, w.Body.String())
	}
}
func testLogin(t *testing.T, a *App) (string, string) {
	t.Helper()
	w := callAPI(a, "POST", "/api/login", map[string]string{"username": "admin", "password": "test-password-123456"}, "", "")
	if w.Code != 200 {
		t.Fatalf("login: %d %s", w.Code, w.Body.String())
	}
	var s struct {
		CSRF string `json:"csrfToken"`
	}
	decodeData(t, w, &s)
	return w.Result().Cookies()[0].String(), s.CSRF
}
func TestAuthenticationBoundaries(t *testing.T) {
	a := testApp(t)
	if w := callAPI(a, "GET", "/api/sites", nil, "", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	cookie, csrf := testLogin(t, a)
	if w := callAPI(a, "POST", "/api/logout", map[string]string{}, cookie, ""); w.Code != 403 {
		t.Fatal("csrf", w.Code)
	}
	r := httptest.NewRequest("POST", "http://"+a.cfg.Listen+"/api/logout", strings.NewReader("{}"))
	r.Host = a.cfg.Listen
	r.Header.Set("Cookie", cookie)
	r.Header.Set("X-CSRF-Token", csrf)
	r.Header.Set("Origin", "https://evil.example")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("origin", w.Code)
	}
	r = httptest.NewRequest("GET", "http://evil.example/api/session", nil)
	w = httptest.NewRecorder()
	a.Handler().ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("host", w.Code)
	}
	if w = callAPI(a, "POST", "/api/logout", map[string]string{}, cookie, csrf); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w = callAPI(a, "GET", "/api/sites", nil, cookie, ""); w.Code != 401 {
		t.Fatal("logout", w.Code)
	}
}
func TestCredentialsEncryptedAndRedacted(t *testing.T) {
	a := testApp(t)
	cookie, csrf := testLogin(t, a)
	token := "test-token-never-echo-secret"
	w := callAPI(a, "POST", "/api/providers", map[string]any{"name": "Test CF", "type": "cloudflare", "zone": "example.com", "credentials": map[string]string{"apiToken": token}}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), "encrypted") {
		t.Fatal("credential leak")
	}
	raw, _ := json.Marshal(a.store.Read())
	if bytes.Contains(raw, []byte(token)) {
		t.Fatal("plaintext state")
	}
	for _, p := range a.store.Read().Providers {
		c, e := a.store.Decrypt(p.Encrypted)
		if e != nil || c["apiToken"] != token {
			t.Fatal("decrypt", e)
		}
	}
	w = callAPI(a, "GET", "/api/providers", nil, cookie, "")
	if strings.Contains(w.Body.String(), token) {
		t.Fatal("list leak")
	}
}
func TestValidationRejectsControlPlaneAndPreservesPrivateBackend(t *testing.T) {
	cfg := testConfig(t)
	st := State{Sites: map[string]Site{}, Providers: map[string]Provider{}}
	s := Site{Name: "test", Domains: []string{"app.example.com"}, Template: "generic", Upstream: "http://192.168.10.20:8080", Enabled: true}
	if e := validateSite(s, cfg, st); e != nil {
		t.Fatal(e)
	}
	for _, up := range []string{"file:///etc/passwd", "http://user:password@host", "http://localhost:19082", "http://other:20201", "http://localhost:8080/path", "http://host/{env.SECRET}"} {
		s.Upstream = up
		if validateSite(s, cfg, st) == nil {
			t.Fatal("accepted", up)
		}
	}
	s.Upstream = "http://127.0.0.1:8080"
	s.Domains = []string{cfg.ManagementDomain}
	if validateSite(s, cfg, st) == nil {
		t.Fatal("management domain stolen")
	}
}

type caddyFake struct {
	mu     sync.Mutex
	raw    []byte
	reject bool
}

func attachCaddy(t *testing.T, a *App) *caddyFake {
	t.Helper()
	raw, e := renderConfig(a.cfg, map[string]Site{})
	if e != nil {
		t.Fatal(e)
	}
	f := &caddyFake{raw: raw}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Method == "GET" {
			_, _ = w.Write(f.raw)
			return
		}
		if f.reject {
			http.Error(w, "invalid config", 400)
			return
		}
		f.raw, _ = io.ReadAll(r.Body)
		w.WriteHeader(200)
	}))
	t.Cleanup(srv.Close)
	a.caddy = newCaddyClient(srv.URL)
	return f
}
func TestApplyRollbackJournalAndExternalChange(t *testing.T) {
	a := testApp(t)
	f := attachCaddy(t, a)
	s := Site{ID: "site1", Name: "One", Domains: []string{"one.localhost"}, Template: "yoga", Upstream: "http://127.0.0.1:18880", Enabled: true}
	if e := a.store.Update(func(st *State) error { st.Sites[s.ID] = s; return nil }); e != nil {
		t.Fatal(e)
	}
	if e := a.applyConfig(context.Background(), s, false); e != nil {
		t.Fatal(e)
	}
	st := a.store.Read()
	if st.AppliedHash == "" || len(st.Applied) != 1 || st.Journal != nil {
		t.Fatal("not committed")
	}
	f.mu.Lock()
	f.reject = true
	old := string(f.raw)
	f.mu.Unlock()
	s.Upstream = "http://127.0.0.1:18881"
	if e := a.applyConfig(context.Background(), s, false); e == nil {
		t.Fatal("expected failure")
	}
	f.mu.Lock()
	same := string(f.raw) == old
	f.raw = []byte(`{"external":true}`)
	f.mu.Unlock()
	if !same {
		t.Fatal("old config overwritten")
	}
	if e := a.reconcile(context.Background()); e == nil {
		t.Fatal("external config ignored")
	}
}
func TestJournalRecoveryAfterLoadBeforeCommit(t *testing.T) {
	a := testApp(t)
	f := attachCaddy(t, a)
	if e := a.reconcile(context.Background()); e != nil {
		t.Fatal(e)
	}
	s := Site{ID: "x", Name: "x", Domains: []string{"x.localhost"}, Template: "generic", Upstream: "http://127.0.0.1:18880", Enabled: true}
	raw, e := renderConfig(a.cfg, map[string]Site{"x": s})
	if e != nil {
		t.Fatal(e)
	}
	before := a.store.Read().AppliedHash
	if e = a.store.Update(func(st *State) error {
		st.Sites[s.ID] = s
		st.Journal = &Journal{BeforeHash: before, AfterHash: configHash(raw), Applied: map[string]Site{"x": s}, SiteID: "x"}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	f.mu.Lock()
	f.raw = raw
	f.mu.Unlock()
	if e = a.reconcile(context.Background()); e != nil {
		t.Fatal(e)
	}
	st := a.store.Read()
	if st.Journal != nil || st.Sites["x"].Status != "applied" || len(st.Applied) != 1 {
		t.Fatal("recovery not finalized")
	}
}
func TestCloudflareContractAndOwnership(t *testing.T) {
	a := testApp(t)
	zoneID := strings.Repeat("a", 32)
	provider := Provider{ID: "p", Type: "cloudflare", Zone: "example.com", ZoneID: zoneID}
	encrypted, e := a.store.Encrypt(map[string]string{"apiToken": "test-cloudflare-secret"})
	if e != nil {
		t.Fatal(e)
	}
	provider.Encrypted = encrypted
	records := []DNSRecord{}
	writes := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-cloudflare-secret" {
			t.Error("auth header")
		}
		var result any
		if r.URL.Path == "/zones/"+zoneID {
			result = map[string]string{"id": zoneID, "name": "example.com"}
		} else if r.Method == "GET" {
			if r.URL.Query().Get("name") != "app.example.com" {
				t.Error("exact domain query")
			}
			result = records
		} else {
			writes++
			var rec DNSRecord
			_ = json.NewDecoder(r.Body).Decode(&rec)
			rec.ID = "r1"
			records = []DNSRecord{rec}
			result = rec
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": result})
	}))
	defer srv.Close()
	a.dns.CloudflareURL = srv.URL
	s := Site{ID: "s", Domains: []string{"app.example.com"}, ProviderID: "p", IPv4: "8.8.8.8", Enabled: true}
	_ = a.store.Update(func(st *State) error { st.Providers["p"] = provider; st.Sites["s"] = s; return nil })
	s, e = a.syncDNS(context.Background(), s)
	if e != nil || writes != 1 || len(s.Records) != 1 {
		t.Fatal(e, writes)
	}
	s, e = a.syncDNS(context.Background(), s)
	if e != nil || writes != 1 {
		t.Fatal("idempotency", e, writes)
	}
	records[0].Content = "1.1.1.1"
	if _, e = a.syncDNS(context.Background(), s); e == nil || writes != 1 {
		t.Fatal("external modification accepted")
	}
	records = []DNSRecord{{ID: "external", Name: "app.example.com", Type: "AAAA", Content: "2606:4700:4700::1111"}}
	if _, e = a.syncDNS(context.Background(), s); e == nil {
		t.Fatal("external IPv6 ignored")
	}
}
func TestAliDNSContractSignature(t *testing.T) {
	client := newDNSClient()
	cred := map[string]string{"accessKeyId": "test-id", "accessKeySecret": "test-secret"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.RawQuery != "" {
			t.Error("credentials should be in POST body")
		}
		_ = r.ParseForm()
		signature := r.Form.Get("Signature")
		r.Form.Del("Signature")
		keys := []string{}
		for k := range r.Form {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := []string{}
		for _, k := range keys {
			parts = append(parts, rpcEscape(k)+"="+rpcEscape(r.Form.Get(k)))
		}
		mac := hmac.New(sha1.New, []byte("test-secret&"))
		_, _ = mac.Write([]byte("POST&%2F&" + rpcEscape(strings.Join(parts, "&"))))
		if signature != base64.StdEncoding.EncodeToString(mac.Sum(nil)) {
			t.Error("signature")
		}
		action := r.Form.Get("Action")
		switch action {
		case "DescribeDomainInfo":
			fmt.Fprint(w, `{"DomainName":"example.com"}`)
		case "DescribeSubDomainRecords":
			fmt.Fprint(w, `{"TotalCount":1,"DomainRecords":{"Record":[{"RecordId":"r","RR":"app","DomainName":"example.com","Type":"A","Value":"8.8.8.8"}]}}`)
		case "AddDomainRecord":
			if r.Form.Get("RR") != "app" || r.Form.Get("Value") != "8.8.8.8" {
				t.Error("record arguments")
			}
			fmt.Fprint(w, `{"RecordId":"new"}`)
		default:
			t.Error(action)
		}
	}))
	defer srv.Close()
	client.AliURL = srv.URL
	p := Provider{Type: "alidns", Zone: "example.com"}
	if _, e := client.ResolveZone(context.Background(), p, cred); e != nil {
		t.Fatal(e)
	}
	records, e := client.List(context.Background(), p, cred, "app.example.com")
	if e != nil || len(records) != 1 || records[0].Name != "app.example.com" {
		t.Fatal(e)
	}
	id, e := client.Write(context.Background(), p, cred, "app.example.com", "A", "8.8.8.8", "")
	if e != nil || id != "new" {
		t.Fatal(e)
	}
}
func TestBackupRestoreAndUnsafeArchives(t *testing.T) {
	a := testApp(t)
	enc, _ := a.store.Encrypt(map[string]string{"apiToken": "this-is-test-token"})
	_ = a.store.Update(func(st *State) error {
		st.Providers["p"] = Provider{ID: "p", Type: "cloudflare", Zone: "example.com", Encrypted: enc}
		return nil
	})
	if e := os.WriteFile(filepath.Join(a.cfg.CaddyData, "test-cert.txt"), []byte("test-certificate-data"), 0600); e != nil {
		t.Fatal(e)
	}
	file, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(file)
	inspected, e := inspectArchive(file)
	if e != nil || inspected.Manifest.ProviderCount != 1 {
		t.Fatal(e)
	}
	target := filepath.Join(t.TempDir(), "restored")
	if e = restoreBackup(file, target); e != nil {
		t.Fatal(e)
	}
	restored, e := openStore(target)
	if e != nil {
		t.Fatal(e)
	}
	defer restored.Close()
	value, e := restored.Decrypt(restored.Read().Providers["p"].Encrypted)
	if e != nil || value["apiToken"] != "this-is-test-token" {
		t.Fatal("restored key", e)
	}
	if e = restoreBackup(file, target); e == nil {
		t.Fatal("overwrote existing restore")
	}
	for _, name := range []string{"../outside", "/root/key", "caddy/../x", "caddy\\x", "caddy/file:stream"} {
		bad := filepath.Join(t.TempDir(), "bad.zip")
		f, _ := os.Create(bad)
		z := zip.NewWriter(f)
		w, _ := z.Create(name)
		_, _ = w.Write([]byte("bad"))
		z.Close()
		f.Close()
		if _, e = inspectArchive(bad); e == nil {
			t.Fatal("accepted", name)
		}
	}
}
func TestSiteDraftNotAppliedAndPasswordInvalidates(t *testing.T) {
	a := testApp(t)
	cookie, csrf := testLogin(t, a)
	w := callAPI(a, "POST", "/api/sites", map[string]any{"name": "Test", "domains": []string{"test.example.com"}, "template": "generic", "upstream": "http://127.0.0.1:8080", "providerId": "", "ipv4": "", "ipv6": "", "enabled": true, "streaming": false}, cookie, csrf)
	if w.Code != 200 || len(a.store.Read().Applied) != 0 {
		t.Fatal(w.Body.String())
	}
	w = callAPI(a, "POST", "/api/password", map[string]string{"currentPassword": "test-password-123456", "newPassword": "new-test-password-123456"}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w = callAPI(a, "GET", "/api/sites", nil, cookie, ""); w.Code != 401 {
		t.Fatal("old session survived")
	}
}

func TestAppliedDomainRemainsReservedUntilAppliedRemoval(t *testing.T) {
	cfg := testConfig(t)
	old := Site{ID: "a", Name: "A", Domains: []string{"old.example.com"}, Template: "generic", Upstream: "http://127.0.0.1:8080", Enabled: true}
	draft := old
	draft.Domains = []string{"new.example.com"}
	st := State{Sites: map[string]Site{"a": draft}, Applied: map[string]Site{"a": old}, Providers: map[string]Provider{}}
	other := old
	other.ID = "b"
	if e := validateSite(other, cfg, st); e == nil {
		t.Fatal("applied domain stolen by new draft")
	}
	st.Applied["a"] = draft
	if e := validateSite(other, cfg, st); e != nil {
		t.Fatal("released domain stayed locked", e)
	}
}
func TestPasswordRotationRejectsPreviouslyVerifiedLogin(t *testing.T) {
	a := testApp(t)
	oldHash := a.store.Read().PasswordHash
	cookie, csrf := testLogin(t, a)
	w := callAPI(a, "POST", "/api/password", map[string]string{"currentPassword": "test-password-123456", "newPassword": "new-password-long-enough"}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	done := make(chan bool)
	go func() { _, _, ok := a.issueSession(oldHash, "127.0.0.1"); done <- ok }()
	if <-done {
		t.Fatal("a login verified before password rotation created a live session")
	}
	if len(a.sessions) != 0 {
		t.Fatal("sessions survived rotation")
	}
}
func TestIPv6NormalizationAndEquivalentCloudflareReply(t *testing.T) {
	if got := canonicalIP("2001:4860:4860:0:0:0:0:8888"); got != "2001:4860:4860::8888" {
		t.Fatal(got)
	}
	if !sameRecordValue("AAAA", "2001:DB8::1", "2001:db8:0:0:0:0:0:1") {
		t.Fatal("IPv6 comparison")
	}
	d := newDNSClient()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"success":true,"result":{"id":"r","name":"x.example.com","type":"AAAA","content":"2001:4860:4860::8888"}}`)
	}))
	defer srv.Close()
	d.CloudflareURL = srv.URL
	if _, e := d.Write(context.Background(), Provider{Type: "cloudflare", ZoneID: "z"}, map[string]string{"apiToken": "test"}, "x.example.com", "AAAA", "2001:4860:4860:0:0:0:0:8888", ""); e != nil {
		t.Fatal(e)
	}
}
func TestBackupRejectsUnpairedOrMalformedCertificate(t *testing.T) {
	a := testApp(t)
	if e := os.WriteFile(filepath.Join(a.cfg.CaddyData, "site.crt"), []byte("certificate changed during renewal"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := a.makeBackup(); e == nil {
		t.Fatal("backup accepted unpaired cert")
	}
	if e := os.WriteFile(filepath.Join(a.cfg.CaddyData, "site.key"), []byte("wrong-key"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := a.makeBackup(); e == nil {
		t.Fatal("backup accepted mismatched cert")
	}
}
func TestRestoreExtractionUsesValidatedReader(t *testing.T) {
	a := testApp(t)
	file, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(file)
	reader, e := zip.OpenReader(file)
	if e != nil {
		t.Fatal(e)
	}
	defer reader.Close()
	snapshot, e := inspectZip(&reader.Reader)
	if e != nil || snapshot.Manifest.Format != backupFormat {
		t.Fatal(e)
	}
	for _, entry := range reader.File {
		if !validArchivePath(entry.Name) {
			t.Fatal("validated reader contains unsafe path")
		}
	}
}

func TestGatewaySelfProxyRejectedWithoutBlockingPrivateBackends(t *testing.T) {
	cfg := testConfig(t)
	cfg.HTTPPort = 80
	cfg.HTTPSPort = 443
	candidate := Site{ID: "candidate", Name: "Candidate", Domains: []string{"app.example.com"}, Template: "generic", Enabled: true}
	st := State{Sites: map[string]Site{"other": {ID: "other", Domains: []string{"other.example.com"}}}, Applied: map[string]Site{"old": {ID: "old", Domains: []string{"old.example.com"}}}, Providers: map[string]Provider{}}
	for _, upstream := range []string{"https://app.example.com", "https://APP.EXAMPLE.COM.:443", "https://app.example.com:0443", "http://127.0.0.1:80", "https://127.2.3.4:443", "https://[::1]:443", "http://localhost:80", "http://LOCALHOST.:80", "https://other.example.com", "https://old.example.com", "https://manage.localhost"} {
		t.Run("reject_"+upstream, func(t *testing.T) {
			s := candidate
			s.Upstream = upstream
			if validateSite(s, cfg, st) == nil {
				t.Fatalf("gateway self-proxy accepted: %s", upstream)
			}
		})
	}
	for _, upstream := range []string{"http://127.0.0.1:8080", "http://localhost:8080", "https://[::1]:8443", "http://192.168.10.20:80", "https://10.0.0.5:443", "https://external.example.com", "http://app.example.com:8080"} {
		t.Run("allow_"+upstream, func(t *testing.T) {
			s := candidate
			s.Upstream = upstream
			if e := validateSite(s, cfg, st); e != nil {
				t.Fatalf("valid backend rejected %s: %v", upstream, e)
			}
		})
	}
	cfg.HTTPPort = 18080
	cfg.HTTPSPort = 18443
	for _, upstream := range []string{"http://127.0.0.1:18080", "https://app.example.com:18443"} {
		s := candidate
		s.Upstream = upstream
		if validateSite(s, cfg, st) == nil {
			t.Fatal("custom gateway port accepted", upstream)
		}
	}
	s := candidate
	s.Upstream = "http://127.0.0.1:80"
	if e := validateSite(s, cfg, st); e != nil {
		t.Fatal("unused port rejected", e)
	}
}

func TestAppliedProviderReferenceSurvivesDraftChangeAndBackup(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	cookie, csrf := testLogin(t, a)
	providerInput := map[string]any{"name": "Test provider", "type": "cloudflare", "zone": "example.com", "zoneId": "", "credentials": map[string]string{"apiToken": "test-token-only-never-real"}}
	w := callAPI(a, "POST", "/api/providers", providerInput, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var provider Provider
	decodeData(t, w, &provider)
	siteInput := map[string]any{"name": "Disabled automatic DNS", "domains": []string{"disabled.example.com"}, "template": "generic", "upstream": "http://127.0.0.1:8080", "providerId": provider.ID, "ipv4": "8.8.8.8", "ipv6": "", "enabled": false, "streaming": false}
	w = callAPI(a, "POST", "/api/sites", siteInput, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var site Site
	decodeData(t, w, &site)
	if e := a.applyConfig(context.Background(), site, false); e != nil {
		t.Fatal(e)
	}
	siteInput["providerId"] = ""
	w = callAPI(a, "PUT", "/api/sites/"+site.ID, siteInput, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	decodeData(t, w, &site)
	if w = callAPI(a, "DELETE", "/api/providers/"+provider.ID, nil, cookie, csrf); w.Code != 409 {
		t.Fatalf("deleted applied provider: %d %s", w.Code, w.Body.String())
	}
	for _, change := range []map[string]any{
		{"name": "Changed type", "type": "alidns", "zone": "example.com", "zoneId": "", "credentials": map[string]string{"accessKeyId": "test-id", "accessKeySecret": "test-secret"}},
		{"name": "Changed zone", "type": "cloudflare", "zone": "other.example.com", "zoneId": ""},
		{"name": "Changed zone ID", "type": "cloudflare", "zone": "example.com", "zoneId": strings.Repeat("b", 32)},
	} {
		w = callAPI(a, "PUT", "/api/providers/"+provider.ID, change, cookie, csrf)
		if w.Code != 409 {
			t.Fatalf("changed applied provider: %d %s", w.Code, w.Body.String())
		}
	}
	// A cosmetic update and credential rotation remain available while referenced.
	providerInput["name"] = "Renamed provider"
	w = callAPI(a, "PUT", "/api/providers/"+provider.ID, providerInput, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	archive, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(archive)
	if e = restoreBackup(archive, filepath.Join(t.TempDir(), "restored-with-applied-provider")); e != nil {
		t.Fatal("backup lost applied provider", e)
	}
	// Only applying the draft releases the old live reference.
	if e = a.applyConfig(context.Background(), site, false); e != nil {
		t.Fatal(e)
	}
	w = callAPI(a, "DELETE", "/api/providers/"+provider.ID, nil, cookie, csrf)
	if w.Code != 200 {
		t.Fatalf("released provider stayed locked: %d %s", w.Code, w.Body.String())
	}
	archive2, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(archive2)
	if e = restoreBackup(archive2, filepath.Join(t.TempDir(), "restored-after-release")); e != nil {
		t.Fatal("backup after provider release failed", e)
	}
}
