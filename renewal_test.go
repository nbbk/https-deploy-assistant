package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRenewalAPICapabilityScopeAndJob(t *testing.T) {
	a := testApp(t)
	cookie, csrf := testLogin(t, a)
	site := basicV3Site()
	site.Status = "applied"
	raw, _ := renderConfig(a.cfg, map[string]Site{site.ID: site})
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/config/":
			w.Write(raw)
		case "/https-assistant/renew":
			if r.Method == "GET" {
				json.NewEncoder(w).Encode(map[string]any{"version": 1, "forceRenew": true})
				return
			}
			calls++
			var in map[string]string
			json.NewDecoder(r.Body).Decode(&in)
			json.NewEncoder(w).Encode(map[string]any{"ok": true, "domain": in["domain"], "serial": "new-serial", "expiresAt": time.Now().Add(60 * 24 * time.Hour).UTC().Format(time.RFC3339)})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	a.caddy = newCaddyClient(srv.URL)
	a.store.Update(func(st *State) error {
		st.Sites[site.ID] = site
		st.Applied[site.ID] = site
		st.AppliedHash = configHash(raw)
		return nil
	})
	w := callAPI(a, "POST", "/api/certificates/renew", map[string]string{"siteId": site.ID, "domain": "not-owned.example.invalid"}, cookie, csrf)
	if w.Code != 400 || calls != 0 {
		t.Fatal("renewed unknown domain", w.Body.String())
	}
	w = callAPI(a, "POST", "/api/certificates/renew", map[string]string{"siteId": site.ID, "domain": site.Domains[0]}, cookie, csrf)
	if w.Code != 202 {
		t.Fatal(w.Body.String())
	}
	var job Job
	decodeData(t, w, &job)
	deadline := time.Now().Add(25 * time.Second)
	state := ""
	for time.Now().Before(deadline) {
		for _, j := range a.store.Read().Jobs {
			if j.ID == job.ID {
				state = j.State
			}
		}
		if state == "succeeded" || state == "failed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if state != "succeeded" || calls != 1 {
		t.Fatal(state, calls)
	}
}
func TestCertificatesKeepAppliedWhenDraftChanges(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	cookie, csrf := testLogin(t, a)
	live := basicV3Site()
	live.Status = "applied"
	draft := live
	draft.Domains = []string{"next.example.invalid"}
	draft.Status = "draft"
	a.store.Update(func(st *State) error { st.Applied[live.ID] = live; st.Sites[draft.ID] = draft; return nil })
	w := callAPI(a, "GET", "/api/certificates", nil, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var certs []Certificate
	decodeData(t, w, &certs)
	if len(certs) != 2 {
		t.Fatal(certs)
	}
	for _, cert := range certs {
		if cert.Domain == live.Domains[0] && !cert.Active {
			t.Fatal("live cert hidden")
		}
		if cert.Domain == draft.Domains[0] && (!cert.Draft || cert.ManualRenewSupported) {
			t.Fatal("draft pretends active")
		}
	}
}
func TestStockCaddyRenewCapabilityAndFailedRenew(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(404) }))
	defer srv.Close()
	c := newCaddyClient(srv.URL)
	if c.renewCapability(context.Background()) {
		t.Fatal("stock pretended support")
	}
	if e := c.renew(context.Background(), "example.invalid"); e == nil || !strings.Contains(e.Error(), "增强版") {
		t.Fatal(e)
	}
}
