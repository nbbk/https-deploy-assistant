package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOnlineRestoreKeepsTargetAndRecoversState(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	before := a.cfg
	file, e := a.makeBackup()
	if e != nil {
		t.Fatal(e)
	}
	defer os.Remove(file)
	_ = a.store.Update(func(s *State) error { s.Username = "changed"; return nil })
	b, _ := os.ReadFile(file)
	if e = a.restoreOnline(file, b); e != nil {
		t.Fatal(e)
	}
	if a.store.Read().Username != "admin" || a.cfg != before {
		t.Fatal("restore did not preserve target")
	}
	if a.store.Read().CaddyData == "" {
		t.Fatal("generation missing")
	}
	if _, e = os.Stat(filepath.Join(a.dir, "before-restore.zip")); e != nil {
		t.Fatal(e)
	}
	if _, e = a.makeBackup(); e != nil {
		t.Fatal("restored config cannot backup", e)
	}
}
func TestPortableRoundtripAndRejectPathIDs(t *testing.T) {
	a := testApp(t)
	p, e := a.portable()
	if e != nil {
		t.Fatal(e)
	}
	p.StorageTargets = []StorageTarget{{ID: "one", Name: "local", Type: "local"}}
	b, _ := json.Marshal(p)
	st, e := a.importPortable(b)
	if e != nil || st.Storage["one"].Type != "local" {
		t.Fatal(e)
	}
	p.StorageTargets[0].ID = "../escape"
	b, _ = json.Marshal(p)
	if _, e = a.importPortable(b); e == nil {
		t.Fatal("unsafe storage ID accepted")
	}
}
func TestLocalStorageRetentionAndScheduleOnce(t *testing.T) {
	a := testApp(t)
	target := StorageTarget{ID: "local", Name: "本机", Type: "local"}
	_ = a.store.Update(func(s *State) error {
		s.Storage = map[string]StorageTarget{"local": target}
		s.Schedule = BackupPlan{Enabled: true, Frequency: "daily", Time: "04:00", TargetIDs: []string{"local"}, Keep: 1}
		return nil
	})
	for i := 0; i < 2; i++ {
		r := a.createStoredBackups([]string{"local"})
		if r[0]["state"] != "succeeded" {
			t.Fatal(r)
		}
	}
	rows, e := a.listBackups(target)
	if e != nil || len(rows) != 1 {
		t.Fatal(rows, e)
	}
	a.runScheduled(time.Date(2026, 11, 29, 0, 0, 0, 0, time.UTC))
	first := a.store.Read().Schedule.LastRun
	a.runScheduled(time.Date(2026, 11, 29, 1, 0, 0, 0, time.UTC))
	if a.store.Read().Schedule.LastRun != first || first == "" {
		t.Fatal("schedule duplicate")
	}
}
func TestRestoreJournalResumeChoosesActualGateway(t *testing.T) {
	a := testApp(t)
	attachCaddy(t, a)
	before := a.store.Read()
	after := cloneState(before)
	after.Username = "restored"
	old, _ := a.caddy.Current(context.Background())
	raw, _ := renderConfig(a.cfg, after.Applied)
	j := RestoreJournal{before, after, old, raw}
	b, _ := json.Marshal(j)
	if e := atomicFile(filepath.Join(a.dir, "restore-journal.json"), b, 0600); e != nil {
		t.Fatal(e)
	}
	if e := a.caddy.Load(context.Background(), raw); e != nil {
		t.Fatal(e)
	}
	if e := a.resumeRestore(); e != nil {
		t.Fatal(e)
	}
	if a.store.Read().Username != "restored" {
		t.Fatal("resume wrong side")
	}
}

func TestS3PrivateStorageCRUDAndRedirect(t *testing.T) {
	a := testApp(t)
	objects := map[string]string{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=test-key/") || r.Header.Get("X-Amz-Content-Sha256") == "" {
			t.Error("unsigned request")
		}
		if r.URL.Query().Get("list-type") == "2" {
			w.Write([]byte("<ListBucketResult><Contents><Key>backups/https-assistant/t/backup-example.zip</Key><Size>3</Size></Contents></ListBucketResult>"))
			return
		}
		if r.Method == "PUT" {
			b, _ := io.ReadAll(r.Body)
			objects[r.URL.Path] = string(b)
		}
		if r.Method == "GET" {
			w.Write([]byte(objects[r.URL.Path]))
		}
		if r.Method == "DELETE" {
			delete(objects, r.URL.Path)
		}
	}))
	defer server.Close()
	a.storageHTTP = server.Client()
	enc, _ := a.store.Encrypt(map[string]string{"accessKeyId": "test-key", "secretAccessKey": "test-secret"})
	target := StorageTarget{ID: "t", Name: "S3", Type: "s3", Endpoint: server.URL, Region: "auto", Bucket: "test-bucket", Encrypted: enc}
	key := namespace(target) + "backup-example.zip"
	if _, e := a.objectRequest(target, "PUT", key, nil, []byte("abc")); e != nil {
		t.Fatal(e)
	}
	b, e := a.objectRequest(target, "GET", key, nil, nil)
	if e != nil || string(b) != "abc" {
		t.Fatal(e, string(b))
	}
	rows, e := a.listBackups(target)
	if e != nil || len(rows) != 1 {
		t.Fatal(e, rows)
	}
	if _, e = a.objectRequest(target, "DELETE", key, nil, nil); e != nil {
		t.Fatal(e)
	}
	redirect := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "https://unowned.invalid/", 302) }))
	defer redirect.Close()
	target.Endpoint = redirect.URL
	a.storageHTTP = redirect.Client()
	if _, e = a.objectRequest(target, "GET", key, url.Values{}, nil); e == nil {
		t.Fatal("redirect allowed")
	}
}

func TestRestorePendingBlocksMutationAndExpiresSessions(t *testing.T) {
	a := testApp(t)
	f := attachCaddy(t, a)
	before := a.store.Read()
	after := cloneState(before)
	after.Username = "new-admin"
	old, _ := a.caddy.Current(context.Background())
	raw := []byte(`{"restored":true}`)
	j := RestoreJournal{before, after, old, raw}
	b, _ := json.Marshal(j)
	_ = atomicFile(filepath.Join(a.dir, "restore-journal.json"), b, 0600)
	f.mu.Lock()
	f.raw = []byte(`{"foreign":true}`)
	f.mu.Unlock()
	w := httptest.NewRecorder()
	if a.lockOperation(w) || w.Code != 409 {
		t.Fatal("mutation allowed with unresolved journal")
	}
	a.authMu.Lock()
	a.sessions["old"] = session{CSRF: "old", Expires: time.Now().Add(time.Hour)}
	a.authMu.Unlock()
	f.mu.Lock()
	f.raw = raw
	f.mu.Unlock()
	if e := a.resumeRestore(); e != nil {
		t.Fatal(e)
	}
	if len(a.sessions) != 0 || a.store.Read().Username != "new-admin" {
		t.Fatal("resumed restore left session")
	}
}
func TestPortablePreservesBackupPlan(t *testing.T) {
	a := testApp(t)
	p, _ := a.portable()
	p.Schedule = BackupPlan{Enabled: true, Frequency: "weekly", Time: "06:30", Weekday: 2, Keep: 8}
	b, _ := json.Marshal(p)
	if !strings.Contains(string(b), `"backupPlan"`) {
		t.Fatal("wrong wire field")
	}
	st, e := a.importPortable(b)
	if e != nil || st.Schedule.Enabled || st.Schedule.Time != "06:30" || st.Schedule.Keep != 8 {
		t.Fatal(e, st.Schedule)
	}
}
