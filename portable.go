package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type StorageTarget struct {
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	Type           string            `json:"type"`
	Endpoint       string            `json:"endpoint"`
	Region         string            `json:"region"`
	Bucket         string            `json:"bucket"`
	Prefix         string            `json:"prefix"`
	Encrypted      string            `json:"encrypted,omitempty"`
	Credentials    map[string]string `json:"credentials,omitempty"`
	HasCredentials bool              `json:"hasCredentials"`
}
type BackupPlan struct {
	Enabled   bool     `json:"enabled"`
	Frequency string   `json:"frequency"`
	Time      string   `json:"time"`
	Weekday   int      `json:"weekday"`
	TargetIDs []string `json:"targetIds"`
	Keep      int      `json:"keep"`
	LastSlot  string   `json:"lastSlot,omitempty"`
	LastRun   string   `json:"lastRun,omitempty"`
}
type PortableProvider struct {
	Provider
	Credentials map[string]string `json:"credentials"`
}
type Portable struct {
	Format         string             `json:"format"`
	CreatedAt      string             `json:"createdAt"`
	SourceMode     string             `json:"sourceMode"`
	Providers      []PortableProvider `json:"providers"`
	Sites          []Site             `json:"sites"`
	StorageTargets []StorageTarget    `json:"storageTargets"`
	Schedule       BackupPlan         `json:"backupPlan"`
}

func (a *App) runtimeConfig() Config {
	c := a.cfg
	if d := a.store.Read().CaddyData; d != "" {
		c.CaddyData = d
	}
	return c
}
func (a *App) portable() (Portable, error) {
	s := a.store.Read()
	p := Portable{Format: "https-assistant-portable-v1", SourceMode: "selfhost", CreatedAt: now(), Schedule: s.Schedule, Providers: []PortableProvider{}, Sites: []Site{}, StorageTargets: []StorageTarget{}}
	for _, v := range s.Providers {
		c, e := a.store.Decrypt(v.Encrypted)
		if e != nil {
			return p, e
		}
		v.Encrypted = ""
		p.Providers = append(p.Providers, PortableProvider{v, c})
	}
	for _, v := range s.Sites {
		v.Records = nil
		p.Sites = append(p.Sites, v)
	}
	for _, v := range s.Storage {
		if v.Encrypted != "" {
			c, e := a.store.Decrypt(v.Encrypted)
			if e != nil {
				return p, e
			}
			v.Credentials = c
		}
		v.Encrypted = ""
		p.StorageTargets = append(p.StorageTargets, v)
	}
	return p, nil
}
func (a *App) importPortable(b []byte) (State, error) {
	var p Portable
	if json.Unmarshal(b, &p) != nil || p.Format != "https-assistant-portable-v1" {
		return State{}, errors.New("迁移文件格式无效")
	}
	s := a.store.Read()
	for _, v := range p.Providers {
		if !safeID(v.ID) || validateCredentials(v.Type, v.Credentials) != nil || validDomain(v.Zone, false) != nil {
			return s, errors.New("DNS连接无效")
		}
		if old, ok := s.Providers[v.ID]; ok && providerReferenced(s, v.ID) && (old.Type != v.Type || old.Zone != v.Zone || old.ZoneID != v.ZoneID) {
			return s, errors.New("现用DNS连接与导入冲突，请使用新的连接编号")
		}
		enc, e := a.store.Encrypt(v.Credentials)
		if e != nil {
			return s, e
		}
		v.Encrypted = enc
		s.Providers[v.ID] = v.Provider
	}
	for _, v := range p.Sites {
		if !safeID(v.ID) {
			return s, errors.New("站点编号无效")
		}
		v.Records = nil
		if v.Migration != nil {
			v.Migration.State = "archived"
			v.Migration.Token = ""
		}
		v.Status = "draft"
		v.TLSStatus = "unchecked"
		if e := validateSite(v, a.runtimeConfig(), s); e != nil {
			return s, e
		}
		s.Sites[v.ID] = v
	}
	if s.Storage == nil {
		s.Storage = map[string]StorageTarget{}
	}
	for _, v := range p.StorageTargets {
		if !safeID(v.ID) {
			return s, errors.New("存储编号无效")
		}
		if e := validateStorage(v); e != nil {
			return s, e
		}
		if len(v.Credentials) > 0 {
			enc, e := a.store.Encrypt(v.Credentials)
			if e != nil {
				return s, e
			}
			v.Encrypted = enc
		}
		v.Credentials = nil
		s.Storage[v.ID] = v
	}
	s.Schedule = p.Schedule
	s.Schedule.Enabled = false
	return s, nil
}
func (a *App) backupRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/provider-catalog", a.auth(func(w http.ResponseWriter, r *http.Request) {
		b, _ := webFiles.ReadFile("providers/catalog.json")
		var v any
		_ = json.Unmarshal(b, &v)
		respond(w, 200, v)
	}))
	m.HandleFunc("GET /api/providers/catalog", a.auth(func(w http.ResponseWriter, r *http.Request) {
		b, _ := webFiles.ReadFile("providers/catalog.json")
		var v any
		_ = json.Unmarshal(b, &v)
		respond(w, 200, v)
	}))
	m.HandleFunc("GET /api/backup/portable", a.auth(func(w http.ResponseWriter, r *http.Request) {
		if !a.lockOperation(w) {
			return
		}
		defer a.opMu.Unlock()
		p, e := a.portable()
		if e != nil {
			failure(w, 400, "backup_failed", e.Error())
			return
		}
		w.Header().Set("Content-Disposition", "attachment; filename=configuration.json")
		_ = json.NewEncoder(w).Encode(p)
	}))
	m.HandleFunc("POST /api/backup/restore", a.auth(a.confirmRestore))
	m.HandleFunc("GET /api/backup/restore/status", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var v any
		b, _ := os.ReadFile(filepath.Join(a.dir, "restore-result.json"))
		_ = json.Unmarshal(b, &v)
		respond(w, 200, v)
	}))
	a.storageRoutes(m)
}
func (a *App) inspectWebBackup(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBackupBytes+(1<<20))
	mr, e := r.MultipartReader()
	if e != nil {
		failure(w, 400, "upload", "请选择备份文件")
		return
	}
	part, e := mr.NextPart()
	if e != nil || part.FormName() != "file" {
		failure(w, 400, "upload", "缺少备份文件")
		return
	}
	defer part.Close()
	b, e := io.ReadAll(io.LimitReader(part, maxBackupBytes+1))
	if e != nil || int64(len(b)) > maxBackupBytes {
		failure(w, 400, "upload", "备份过大或读取失败")
		return
	}
	a.inspectBytes(w, b)
}
func (a *App) inspectBytes(w http.ResponseWriter, b []byte) {
	id := randomID()
	dir := filepath.Join(a.dir, "pending-backups")
	_ = os.MkdirAll(dir, 0700)
	file := filepath.Join(dir, id)
	if e := atomicFile(file, b, 0600); e != nil {
		failure(w, 500, "upload", e.Error())
		return
	}
	var summary map[string]any
	if len(b) > 0 && b[0] == '{' {
		s, e := a.importPortable(b)
		if e != nil {
			os.Remove(file)
			failure(w, 400, "invalid_backup", e.Error())
			return
		}
		summary = map[string]any{"format": "https-assistant-portable-v1", "siteCount": len(s.Sites), "providerCount": len(s.Providers), "needsApply": true}
	} else {
		o, e := inspectArchive(file)
		if e != nil {
			os.Remove(file)
			failure(w, 400, "invalid_backup", e.Error())
			return
		}
		summary = map[string]any{"format": o.Manifest.Format, "siteCount": o.Manifest.SiteCount, "providerCount": o.Manifest.ProviderCount, "createdAt": o.Manifest.CreatedAt, "needsApply": false}
	}
	summary["id"] = id
	summary["taskId"] = id
	summary["checksum"] = fmt.Sprintf("%x", sha256.Sum256(b))
	summary["includesSecrets"] = true
	respond(w, 200, summary)
}

type RestoreJournal struct {
	Before State           `json:"before"`
	After  State           `json:"after"`
	OldRaw json.RawMessage `json:"oldRaw"`
	NewRaw json.RawMessage `json:"newRaw"`
}

func (a *App) resumeRestore() error {
	f := filepath.Join(a.dir, "restore-journal.json")
	b, e := os.ReadFile(f)
	if os.IsNotExist(e) {
		return nil
	}
	if e != nil {
		return e
	}
	var j RestoreJournal
	if e = json.Unmarshal(b, &j); e != nil {
		return e
	}
	raw, e := a.caddy.Current(context.Background())
	if e != nil {
		return e
	}
	next := j.Before
	if configHash(raw) == configHash(j.NewRaw) {
		next = j.After
	} else if configHash(raw) != configHash(j.OldRaw) {
		return errors.New("恢复中断且网关已被其他操作修改，请检查恢复日志")
	}
	a.authMu.Lock()
	e = a.store.Update(func(s *State) error { *s = next; return nil })
	if e == nil {
		a.sessions = map[string]session{}
	}
	a.authMu.Unlock()
	if e != nil {
		return e
	}
	return os.Remove(f)
}
func (a *App) confirmRestore(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ID       string `json:"id"`
		TaskID   string `json:"taskId"`
		Checksum string `json:"checksum"`
	}
	if !body(w, r, &in) {
		return
	}
	if in.ID == "" {
		in.ID = in.TaskID
	}
	if len(in.ID) != 48 || filepath.Base(in.ID) != in.ID {
		failure(w, 400, "id", "请先上传检查备份")
		return
	}
	if !a.lockOperation(w) {
		return
	}
	f := filepath.Join(a.dir, "pending-backups", in.ID)
	b, e := os.ReadFile(f)
	if e != nil {
		a.opMu.Unlock()
		failure(w, 400, "missing", "待恢复文件不存在，请重新上传")
		return
	}
	want := in.Checksum
	if want == "" {
		want = r.Header.Get("X-Backup-Checksum")
	}
	if want != "" && want != fmt.Sprintf("%x", sha256.Sum256(b)) {
		a.opMu.Unlock()
		failure(w, 400, "changed", "备份文件发生变化，请重新检查")
		return
	}
	respond(w, 202, map[string]any{"id": in.ID, "state": "running"})
	go func() {
		defer a.opMu.Unlock()
		result := map[string]any{"id": in.ID, "state": "running", "startedAt": now()}
		write := func() {
			v, _ := json.Marshal(result)
			_ = atomicFile(filepath.Join(a.dir, "restore-result.json"), v, 0600)
		}
		write()
		e := a.restoreOnline(f, b)
		result["finishedAt"] = now()
		if e != nil {
			result["state"] = "failed"
			result["message"] = e.Error()
		} else {
			result["state"] = "succeeded"
			result["needsApply"] = len(b) > 0 && b[0] == '{'
			os.Remove(f)
		}
		write()
	}()
}
func (a *App) restoreOnline(file string, b []byte) error {
	before := a.store.Read()
	after := before
	var e error
	if len(b) > 0 && b[0] == '{' {
		after, e = a.importPortable(b)
		if e != nil {
			return e
		}
	} else {
		stage := filepath.Join(a.dir, "restores", randomID())
		if e = restoreBackup(file, stage); e != nil {
			return e
		}
		src, e := openStore(stage)
		if e != nil {
			return e
		}
		defer src.Close()
		after = src.Read()
		after.Schedule.Enabled = false
		for id, p := range after.Providers {
			creds, e := src.Decrypt(p.Encrypted)
			if e != nil {
				return e
			}
			p.Encrypted, e = a.store.Encrypt(creds)
			if e != nil {
				return e
			}
			after.Providers[id] = p
		}
		for id, t := range after.Storage {
			if t.Encrypted != "" {
				c, e := src.Decrypt(t.Encrypted)
				if e != nil {
					return e
				}
				t.Encrypted, e = a.store.Encrypt(c)
				if e != nil {
					return e
				}
				after.Storage[id] = t
			}
		}
		for _, s := range after.Sites {
			if e = validateSite(s, a.cfg, after); e != nil {
				return e
			}
		}
		for _, s := range after.Applied {
			if e = validateSite(s, a.cfg, after); e != nil {
				return e
			}
		}
	}
	pre, e := a.makeBackup()
	if e != nil {
		return e
	}
	if e = os.Rename(pre, filepath.Join(a.dir, "before-restore.zip")); e != nil {
		return e
	}
	oldRaw, e := a.caddy.Current(context.Background())
	if e != nil {
		return e
	}
	cfg := a.cfg
	if after.CaddyData != "" {
		cfg.CaddyData = after.CaddyData
	}
	raw, e := renderConfig(cfg, after.Applied)
	if e != nil {
		return e
	}
	after.AppliedHash = configHash(raw)
	after.Journal = nil
	after.ManagementJournal = nil
	after.Jobs = nil
	j := RestoreJournal{before, after, oldRaw, raw}
	jb, _ := json.Marshal(j)
	journal := filepath.Join(a.dir, "restore-journal.json")
	if e = atomicFile(journal, jb, 0600); e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if e = a.caddy.Load(ctx, raw); e != nil {
		_ = a.resumeRestore()
		return e
	}
	a.authMu.Lock()
	e = a.store.Update(func(s *State) error { *s = after; return nil })
	if e == nil {
		a.sessions = map[string]session{}
	}
	a.authMu.Unlock()
	if e != nil {
		_ = a.caddy.Load(ctx, oldRaw)
		return e
	}
	return os.Remove(journal)
}
