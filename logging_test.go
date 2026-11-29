package main

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLoggingStatusRequiresAuthAndDistinguishesTemplate(t *testing.T) {
	a := testApp(t)
	if w := callAPI(a, "GET", "/api/logging", nil, "", ""); w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
	cookie, csrf := testLogin(t, a)
	w := callAPI(a, "GET", "/api/logging", nil, cookie, csrf)
	var status struct {
		Mode     string `json:"mode"`
		Verified bool   `json:"verified"`
		Max      int64  `json:"systemLogMaxBytes"`
		Limit    int    `json:"taskLimit"`
	}
	decodeData(t, w, &status)
	if w.Code != 200 || status.Mode != "selfhost" || status.Max != 104857600 || status.Limit != 100 {
		t.Fatal(w.Body.String())
	}
	if runtime.GOOS != "linux" && status.Verified {
		t.Fatal("non-Linux falsely verified")
	}
	template, err := os.ReadFile("scripts/systemd/journald-https-assistant.conf")
	if err != nil {
		t.Fatal(err)
	}
	if !journalTemplateConfigured(func(path string) ([]byte, error) {
		if path != "/etc/systemd/journald@https-assistant.conf" {
			t.Fatal(path)
		}
		return template, nil
	}) {
		t.Fatal("standard config not detected")
	}
	if journalTemplateConfigured(func(string) ([]byte, error) { return nil, errors.New("unavailable") }) {
		t.Fatal("missing config verified")
	}
	if journalTemplateConfigured(func(string) ([]byte, error) { return append(template, []byte("\nSystemMaxUse=2G\n")...), nil }) {
		t.Fatal("overridden limit verified")
	}
}

func TestClearFinishedJobsPreservesLiveTasksAndFiles(t *testing.T) {
	a := testApp(t)
	cookie, csrf := testLogin(t, a)
	err := a.store.Update(func(s *State) error {
		s.Jobs = []Job{{ID: "done", State: "succeeded"}, {ID: "fail", State: "failed"}, {ID: "cancel", State: "cancelled"}, {ID: "active", State: "running"}, {ID: "wait", State: "queued"}, {ID: "unknown", State: "needs_attention"}}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(a.dir, "before-restore.zip")
	if err = os.WriteFile(file, []byte("backup"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := callAPI(a, "POST", "/api/jobs/clear", map[string]any{}, cookie, ""); w.Code != 403 {
		t.Fatal("missing CSRF accepted", w.Code)
	}
	a.opMu.Lock()
	w := callAPI(a, "POST", "/api/jobs/clear", map[string]any{}, cookie, csrf)
	a.opMu.Unlock()
	if w.Code != 409 {
		t.Fatal("active operation not respected", w.Code)
	}
	w = callAPI(a, "POST", "/api/jobs/clear", map[string]any{}, cookie, csrf)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	jobs := a.store.Read().Jobs
	if len(jobs) != 3 || jobs[0].ID != "active" || jobs[1].ID != "wait" || jobs[2].ID != "unknown" {
		t.Fatal(jobs)
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != "backup" {
		t.Fatal("backup affected", err)
	}
}
