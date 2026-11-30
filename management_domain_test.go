package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManagementDomainTransaction(t *testing.T) {
	for _, mode := range []string{"success", "rejected", "accepted-error", "third-state"} {
		t.Run(mode, func(t *testing.T) {
			a := testApp(t)
			business := Site{ID: "business", Domains: []string{"business.localhost"}, Enabled: true, Upstream: "http://127.0.0.1:8090", Template: "generic"}
			a.store.Update(func(st *State) error { st.Applied["business"] = business; return nil })
			original, _ := renderConfig(a.cfg, a.store.Read().Applied)
			current := original
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/load" {
					b, _ := io.ReadAll(r.Body)
					if mode == "rejected" {
						w.WriteHeader(400)
						return
					}
					current = b
					if mode == "third-state" {
						current = []byte(`{"other":true}`)
					}
					if mode == "accepted-error" {
						w.WriteHeader(500)
					}
					return
				}
				w.Write(current)
			}))
			defer server.Close()
			a.caddy = newCaddyClient(server.URL)
			old := a.store.Read()
			key, _ := os.ReadFile(filepath.Join(a.dir, "master.key"))
			err := a.setManagementDomain(context.Background(), "new.localhost")
			if mode == "success" || mode == "accepted-error" {
				if err != nil {
					t.Fatal(err)
				}
				cfg, _ := readConfig(a.dir)
				if cfg.ManagementDomain != "new.localhost" || a.store.Read().AppliedHash != configHash(current) {
					t.Fatal("config/hash not committed")
				}
				if !strings.Contains(string(current), "business.localhost") {
					t.Fatal("business route lost")
				}
			} else if err == nil {
				t.Fatal("expected unconfirmed/rejected result")
			}
			st := a.store.Read()
			if (mode == "third-state") != (st.ManagementJournal != nil) {
				t.Fatal("journal lifecycle")
			}
			if st.Username != old.Username || st.PasswordHash != old.PasswordHash || len(st.Applied) != 1 || len(st.Sites) != 0 {
				t.Fatal("unrelated state altered")
			}
			afterKey, _ := os.ReadFile(filepath.Join(a.dir, "master.key"))
			if string(key) != string(afterKey) {
				t.Fatal("master key changed")
			}
		})
	}
}
func TestManagementRecoveryBoundaries(t *testing.T) {
	for _, live := range []string{"before", "after", "other", "offline"} {
		for _, disk := range []string{"before", "after"} {
			t.Run(live+"/"+disk, func(t *testing.T) {
				a := testApp(t)
				before := a.cfg
				after := before
				after.ManagementDomain = "new.localhost"
				oldRaw, _ := renderConfig(before, nil)
				newRaw, _ := renderConfig(after, nil)
				a.store.Update(func(st *State) error {
					st.ManagementJournal = &ManagementJournal{Before: before, After: after, BeforeHash: configHash(oldRaw), AfterHash: configHash(newRaw)}
					return nil
				})
				if disk == "after" {
					b, _ := json.Marshal(after)
					if err := atomicFile(filepath.Join(a.dir, "config.json"), b, 0600); err != nil {
						t.Fatal(err)
					}
					a.cfg = after
				}
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch live {
					case "before":
						w.Write(oldRaw)
					case "after":
						w.Write(newRaw)
					case "other":
						w.Write([]byte(`{}`))
					default:
						w.WriteHeader(503)
					}
				}))
				defer server.Close()
				a.caddy = newCaddyClient(server.URL)
				err := a.recoverManagement(context.Background())
				if live == "other" || live == "offline" {
					if err == nil || a.store.Read().ManagementJournal == nil {
						t.Fatal("pending record discarded")
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				cfg, _ := readConfig(a.dir)
				want := before.ManagementDomain
				if live == "after" {
					want = after.ManagementDomain
				}
				if cfg.ManagementDomain != want || a.cfg.ManagementDomain != want || a.store.Read().ManagementJournal != nil {
					t.Fatal("wrong recovery decision")
				}
				if err := a.recoverManagement(context.Background()); err != nil {
					t.Fatal("not idempotent", err)
				}
			})
		}
	}
}
func TestManagementDomainValidationAndDNS(t *testing.T) {
	cfg := testConfig(t)
	for _, sites := range []State{{Sites: map[string]Site{"x": {Domains: []string{"used.localhost"}}}}, {Applied: map[string]Site{"x": {Domains: []string{"used.localhost"}}}}} {
		if managementDomainAvailable("used.localhost", cfg, sites) == nil {
			t.Fatal("collision accepted")
		}
	}
	for _, domain := range []string{"", "https://good.example.com", "*.example.com", "Bad.Example.com"} {
		if managementDomainAvailable(domain, cfg, State{}) == nil {
			t.Fatal("invalid domain", domain)
		}
	}
	local := []net.Addr{&net.IPNet{IP: net.ParseIP("8.8.8.8"), Mask: net.CIDRMask(24, 32)}}
	if !managementDNSMatch([]net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, local) {
		t.Fatal("match missed")
	}
	if managementDNSMatch([]net.IPAddr{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("1.1.1.1")}}, local) || managementDNSMatch(nil, local) {
		t.Fatal("partial match accepted")
	}
}

func TestManagementRecoveryPersistenceFailures(t *testing.T) {
	for _, failure := range []string{"config-write", "state-commit"} {
		t.Run(failure, func(t *testing.T) {
			a := testApp(t)
			before := a.cfg
			after := before
			after.ManagementDomain = "new.localhost"
			oldRaw, _ := renderConfig(before, nil)
			newRaw, _ := renderConfig(after, nil)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(newRaw) }))
			defer server.Close()
			a.caddy = newCaddyClient(server.URL)
			if err := a.store.Update(func(st *State) error {
				st.ManagementJournal = &ManagementJournal{Before: before, After: after, BeforeHash: configHash(oldRaw), AfterHash: configHash(newRaw)}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			configPath := filepath.Join(a.dir, "config.json")
			if failure == "config-write" {
				if err := os.Remove(configPath); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(configPath, 0700); err != nil {
					t.Fatal(err)
				}
			} else {
				a.store.Close()
			}
			if err := a.recoverManagement(context.Background()); err == nil {
				t.Fatal("injected write failure not detected")
			}
			if a.store.Read().ManagementJournal == nil {
				t.Fatal("journal lost on failure")
			}
			if failure == "config-write" {
				if err := os.Remove(configPath); err != nil {
					t.Fatal(err)
				}
			} else {
				cfg, err := readConfig(a.dir)
				if err != nil || cfg.ManagementDomain != after.ManagementDomain {
					t.Fatal("config write boundary not reached", err)
				}
				reopened, err := openStore(a.dir)
				if err != nil {
					t.Fatal(err)
				}
				defer reopened.Close()
				a.store = reopened
			}
			if err := a.recoverManagement(context.Background()); err != nil {
				t.Fatal(err)
			}
			cfg, err := readConfig(a.dir)
			if err != nil || cfg.ManagementDomain != after.ManagementDomain || a.store.Read().ManagementJournal != nil {
				t.Fatal("recovery failed", err)
			}
		})
	}
}
func TestManagementStartupHostRecovery(t *testing.T) {
	a := testApp(t)
	before := a.cfg
	after := before
	after.ManagementDomain = "new.localhost"
	oldRaw, _ := renderConfig(before, nil)
	newRaw, _ := renderConfig(after, nil)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(newRaw) }))
	defer server.Close()
	before.CaddyAdmin = server.URL
	after.CaddyAdmin = server.URL
	a.store.Update(func(st *State) error {
		st.ManagementJournal = &ManagementJournal{Before: before, After: after, BeforeHash: configHash(oldRaw), AfterHash: configHash(newRaw)}
		return nil
	})
	started, err := newApp(a.dir, before, a.store)
	if err != nil {
		t.Fatal(err)
	}
	defer started.Close()
	for _, host := range []string{after.Listen, "new.localhost:18445"} {
		if !started.validHost(host) {
			t.Fatal("recovered host rejected", host)
		}
		req := httptest.NewRequest("POST", "http://"+host+"/api/login", nil)
		req.Host = host
		scheme := "https"
		if host == after.Listen {
			scheme = "http"
		}
		req.Header.Set("Origin", scheme+"://"+host)
		if !started.sameOrigin(req) {
			t.Fatal("recovered origin rejected", host)
		}
	}
	if started.validHost("manage.localhost:18445") {
		t.Fatal("old domain still authorized")
	}
}

func TestManagementDomainUpstreamConflict(t *testing.T) {
	for _, applied := range []bool{false, true} {
		for _, route := range []bool{false, true} {
			for _, scheme := range []string{"http", "https"} {
				t.Run(fmt.Sprintf("applied=%t/route=%t/%s", applied, route, scheme), func(t *testing.T) {
					a := testApp(t)
					port := a.cfg.HTTPPort
					if scheme == "https" {
						port = a.cfg.HTTPSPort
					}
					upstream := fmt.Sprintf("%s://new.localhost:%d", scheme, port)
					site := Site{ID: "business", Domains: []string{"business.localhost"}, Upstream: "http://127.0.0.1:8090", Enabled: true, Template: "generic"}
					if route {
						site.Routes = []PathRoute{{ID: "path", PathPrefix: "/path", Upstream: upstream, Enabled: true}}
					} else {
						site.Upstream = upstream
					}
					if err := validateUpstream(upstream, site, a.cfg, a.store.Read()); err != nil {
						t.Fatal("old config should allow upstream", err)
					}
					if err := a.store.Update(func(st *State) error {
						if applied {
							st.Applied[site.ID] = site
						} else {
							st.Sites[site.ID] = site
						}
						return nil
					}); err != nil {
						t.Fatal(err)
					}
					current, _ := renderConfig(a.cfg, a.store.Read().Applied)
					loads := 0
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if r.URL.Path == "/load" {
							loads++
						}
						w.Write(current)
					}))
					defer server.Close()
					a.caddy = newCaddyClient(server.URL)
					if err := a.reconcile(context.Background()); err != nil {
						t.Fatal(err)
					}
					before, _ := json.Marshal(a.store.Read())
					cfgBefore, _ := os.ReadFile(filepath.Join(a.dir, "config.json"))
					if err := a.setManagementDomain(context.Background(), "new.localhost"); err == nil {
						t.Fatal("gateway upstream collision accepted")
					}
					after, _ := json.Marshal(a.store.Read())
					cfgAfter, _ := os.ReadFile(filepath.Join(a.dir, "config.json"))
					if string(before) != string(after) || string(cfgBefore) != string(cfgAfter) || loads != 0 {
						t.Fatal("rejected change mutated state/config/Caddy")
					}
					// A real business port on the new hostname is still valid.
					allowed := fmt.Sprintf("%s://new.localhost:8091", scheme)
					if route {
						site.Routes[0].Upstream = allowed
					} else {
						site.Upstream = allowed
					}
					st := a.store.Read()
					if applied {
						st.Applied[site.ID] = site
					} else {
						st.Sites[site.ID] = site
					}
					if err := managementDomainAvailable("new.localhost", a.cfg, st); err != nil {
						t.Fatal("non-gateway upstream rejected", err)
					}
				})
			}
		}
	}
}

func TestManagementCertificateChineseOutput(t *testing.T) {
	// An HTTP-only loopback fixture cannot supply a TLS certificate.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(400) }))
	defer server.Close()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	a := &App{cfg: Config{ManagementDomain: "manage.localhost"}}
	if _, err = fmt.Sscanf(port, "%d", &a.cfg.HTTPSPort); err != nil {
		t.Fatal(err)
	}
	var output strings.Builder
	a.managementCertificate(&output)
	if !strings.Contains(output.String(), "证书尚未确认就绪") || !strings.Contains(output.String(), "配置应用不代表证书签发成功") {
		t.Fatal("missing meaningful certificate result", output.String())
	}
	if strings.Contains(output.String(), "unavailable") {
		t.Fatal("internal certificate status leaked", output.String())
	}
	t.Log(output.String())
}
