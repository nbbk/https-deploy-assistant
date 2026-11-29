package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func validateStorage(t StorageTarget) error {
	if t.Name == "" {
		return errors.New("请输入存储名称")
	}
	if t.Type == "local" {
		return nil
	}
	if t.Type != "s3" && t.Type != "r2" && t.Type != "kodo" {
		return errors.New("存储类型无效")
	}
	u, e := url.Parse(t.Endpoint)
	if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" && u.Path != "/" {
		return errors.New("请输入HTTPS存储Endpoint")
	}
	if t.Bucket == "" || strings.ContainsAny(t.Bucket, "/\\") || t.Region == "" {
		return errors.New("请输入Bucket及Region")
	}
	if strings.Contains(t.Prefix, "..") || strings.Contains(t.Prefix, "\\") {
		return errors.New("前缀无效")
	}
	return nil
}
func namespace(t StorageTarget) string {
	prefix := strings.Trim(t.Prefix, "/")
	if prefix == "" {
		prefix = "backups"
	}
	return prefix + "/https-assistant/" + t.ID + "/"
}

type backupObject struct {
	ID        string `json:"id"`
	TargetID  string `json:"targetId"`
	Key       string `json:"key"`
	Size      int64  `json:"size"`
	CreatedAt string `json:"createdAt"`
}

func objectID(t, key string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(t + "\n" + key))
}
func (a *App) objectRequest(t StorageTarget, method, key string, q url.Values, b []byte) ([]byte, error) {
	if t.Type == "local" {
		dir := filepath.Join(a.dir, "backups", t.ID)
		if e := os.MkdirAll(dir, 0700); e != nil {
			return nil, e
		}
		p := filepath.Join(dir, filepath.Base(key))
		switch method {
		case "PUT":
			return nil, atomicFile(p, b, 0600)
		case "GET":
			return os.ReadFile(p)
		case "DELETE":
			return nil, os.Remove(p)
		}
		return nil, errors.New("unsupported")
	}
	c, e := a.store.Decrypt(t.Encrypted)
	if e != nil {
		return nil, e
	}
	u, _ := url.Parse(strings.TrimSuffix(t.Endpoint, "/") + "/" + t.Bucket + "/" + key)
	u.RawQuery = strings.ReplaceAll(q.Encode(), "+", "%20")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	req, e := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(b))
	if e != nil {
		return nil, e
	}
	stamp := time.Now().UTC().Format("20060102T150405Z")
	hash := dh(b)
	headers := "host;x-amz-content-sha256;x-amz-date"
	canonicalHeaders := "host:" + u.Host + "\nx-amz-content-sha256:" + hash + "\nx-amz-date:" + stamp + "\n"
	req.Header.Set("X-Amz-Date", stamp)
	req.Header.Set("X-Amz-Content-Sha256", hash)
	if c["sessionToken"] != "" {
		headers += ";x-amz-security-token"
		canonicalHeaders += "x-amz-security-token:" + c["sessionToken"] + "\n"
		req.Header.Set("X-Amz-Security-Token", c["sessionToken"])
	}
	scope := stamp[:8] + "/" + t.Region + "/s3/aws4_request"
	canonical := method + "\n" + u.EscapedPath() + "\n" + u.RawQuery + "\n" + canonicalHeaders + "\n" + headers + "\n" + hash
	k := hm(hm(hm(hm([]byte("AWS4"+c["secretAccessKey"]), stamp[:8]), t.Region), "s3"), "aws4_request")
	sig := hex.EncodeToString(hm(k, "AWS4-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+dh([]byte(canonical))))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c["accessKeyId"]+"/"+scope+", SignedHeaders="+headers+", Signature="+sig)
	client := &http.Client{Timeout: 60 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if a.storageHTTP != nil {
		custom := *a.storageHTTP
		custom.CheckRedirect = client.CheckRedirect
		custom.Timeout = client.Timeout
		client = &custom
	}
	res, e := client.Do(req)
	if e != nil {
		return nil, errors.New("存储连接失败")
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return nil, fmt.Errorf("存储请求失败 HTTP %d，请检查区域和权限", res.StatusCode)
	}
	out, e := io.ReadAll(io.LimitReader(res.Body, maxBackupBytes+1))
	if int64(len(out)) > maxBackupBytes {
		return nil, errors.New("远程备份超过大小限制")
	}
	return out, e
}
func (a *App) listBackups(t StorageTarget) ([]backupObject, error) {
	out := []backupObject{}
	add := func(k string, n int64, at string) {
		base := strings.TrimPrefix(k, namespace(t))
		if strings.HasPrefix(k, namespace(t)) && !strings.Contains(base, "/") && strings.HasPrefix(base, "backup-") && (strings.HasSuffix(base, ".zip") || strings.HasSuffix(base, ".json")) {
			out = append(out, backupObject{objectID(t.ID, k), t.ID, k, n, at})
		}
	}
	if t.Type == "local" {
		items, e := os.ReadDir(filepath.Join(a.dir, "backups", t.ID))
		if os.IsNotExist(e) {
			return out, nil
		}
		if e != nil {
			return out, e
		}
		for _, v := range items {
			if !v.Type().IsRegular() {
				continue
			}
			i, e := v.Info()
			if e != nil {
				return nil, e
			}
			add(namespace(t)+v.Name(), i.Size(), i.ModTime().UTC().Format(time.RFC3339))
		}
	} else {
		token := ""
		for {
			q := url.Values{"list-type": {"2"}, "prefix": {namespace(t)}}
			if token != "" {
				q.Set("continuation-token", token)
			}
			b, e := a.objectRequest(t, "GET", "", q, nil)
			if e != nil {
				return nil, e
			}
			var v struct {
				Items []struct {
					Key          string
					Size         int64
					LastModified string
				} `xml:"Contents"`
				More bool   `xml:"IsTruncated"`
				Next string `xml:"NextContinuationToken"`
			}
			if e = xml.Unmarshal(b, &v); e != nil {
				return nil, e
			}
			for _, i := range v.Items {
				add(i.Key, i.Size, i.LastModified)
			}
			if !v.More {
				break
			}
			if v.Next == "" || v.Next == token {
				return nil, errors.New("存储列表分页无效")
			}
			token = v.Next
			if len(out) > 10000 {
				return nil, errors.New("备份数量过多")
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key > out[j].Key })
	return out, nil
}
func (a *App) storageRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/storage", a.auth(func(w http.ResponseWriter, r *http.Request) {
		out := []StorageTarget{}
		for _, t := range a.store.Read().Storage {
			t.HasCredentials = t.Encrypted != ""
			t.Encrypted = ""
			t.Credentials = nil
			out = append(out, t)
		}
		respond(w, 200, out)
	}))
	save := a.auth(a.saveStorage)
	m.HandleFunc("POST /api/storage", save)
	m.HandleFunc("PUT /api/storage/{id}", save)
	m.HandleFunc("DELETE /api/storage/{id}", a.auth(func(w http.ResponseWriter, r *http.Request) {
		if !a.lockOperation(w) {
			return
		}
		defer a.opMu.Unlock()
		id := r.PathValue("id")
		e := a.store.Update(func(s *State) error {
			for _, v := range s.Schedule.TargetIDs {
				if s.Schedule.Enabled && v == id {
					return errors.New("请先修改备份计划")
				}
			}
			delete(s.Storage, id)
			return nil
		})
		if e != nil {
			failure(w, 400, "storage", e.Error())
			return
		}
		respond(w, 200, map[string]bool{"ok": true})
	}))
	m.HandleFunc("POST /api/storage/{id}/test", a.auth(func(w http.ResponseWriter, r *http.Request) {
		if !a.lockOperation(w) {
			return
		}
		defer a.opMu.Unlock()
		t, ok := a.store.Read().Storage[r.PathValue("id")]
		if !ok {
			failure(w, 404, "missing", "存储不存在")
			return
		}
		key := namespace(t) + "probe-" + randomID()
		_, e := a.objectRequest(t, "PUT", key, nil, []byte("test"))
		if e == nil {
			var b []byte
			b, e = a.objectRequest(t, "GET", key, nil, nil)
			if e == nil && string(b) != "test" {
				e = errors.New("读回内容不符")
			}
			_, ce := a.objectRequest(t, "DELETE", key, nil, nil)
			if e == nil {
				e = ce
			}
		}
		if e != nil {
			failure(w, 400, "storage", e.Error())
			return
		}
		respond(w, 200, map[string]bool{"ok": true})
	}))
	m.HandleFunc("GET /api/backup/plan", a.auth(func(w http.ResponseWriter, r *http.Request) { respond(w, 200, a.store.Read().Schedule) }))
	m.HandleFunc("PUT /api/backup/plan", a.auth(a.savePlan))
	m.HandleFunc("POST /api/backups", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			TargetIDs []string `json:"targetIds"`
		}
		if !body(w, r, &v) || !a.lockOperation(w) {
			return
		}
		defer a.opMu.Unlock()
		respond(w, 200, a.createStoredBackups(v.TargetIDs))
	}))
	m.HandleFunc("GET /api/backups", a.auth(func(w http.ResponseWriter, r *http.Request) {
		t, ok := a.store.Read().Storage[r.URL.Query().Get("targetId")]
		if !ok {
			failure(w, 404, "missing", "请选择存储位置")
			return
		}
		v, e := a.listBackups(t)
		if e != nil {
			failure(w, 400, "storage", e.Error())
			return
		}
		respond(w, 200, v)
	}))
	m.HandleFunc("GET /api/backups/{id}/download", a.auth(a.remoteBackup))
	m.HandleFunc("POST /api/backups/{id}/inspect", a.auth(a.remoteBackup))
	m.HandleFunc("POST /api/backups/{id}/restore", a.auth(a.remoteBackup))
}
func (a *App) saveStorage(w http.ResponseWriter, r *http.Request) {
	var t StorageTarget
	if !body(w, r, &t) || !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	if e := validateStorage(t); e != nil {
		failure(w, 400, "storage", e.Error())
		return
	}
	id := r.PathValue("id")
	if id == "" {
		id = randomID()
	}
	old := a.store.Read().Storage[id]
	t.ID = id
	t.Encrypted = old.Encrypted
	if len(t.Credentials) > 0 {
		if t.Credentials["accessKeyId"] == "" || t.Credentials["secretAccessKey"] == "" {
			failure(w, 400, "storage", "缺少访问密钥")
			return
		}
		var e error
		t.Encrypted, e = a.store.Encrypt(t.Credentials)
		if e != nil {
			failure(w, 500, "storage", e.Error())
			return
		}
	}
	if t.Type != "local" && t.Encrypted == "" {
		failure(w, 400, "storage", "请输入凭据")
		return
	}
	t.Credentials = nil
	e := a.store.Update(func(s *State) error {
		if s.Storage == nil {
			s.Storage = map[string]StorageTarget{}
		}
		s.Storage[id] = t
		return nil
	})
	if e != nil {
		failure(w, 500, "storage", e.Error())
		return
	}
	t.Encrypted = ""
	t.HasCredentials = true
	respond(w, 200, t)
}
func (a *App) savePlan(w http.ResponseWriter, r *http.Request) {
	var p BackupPlan
	if !body(w, r, &p) || !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	_, e := time.Parse("15:04", p.Time)
	if e != nil || (p.Frequency != "daily" && p.Frequency != "weekly") || p.Weekday < 0 || p.Weekday > 6 || p.Keep < 1 || p.Keep > 100 || len(p.TargetIDs) > 5 || p.Enabled && len(p.TargetIDs) == 0 {
		failure(w, 400, "plan", "请填写有效时间、频率、位置和保留数量")
		return
	}
	for _, id := range p.TargetIDs {
		if _, ok := a.store.Read().Storage[id]; !ok {
			failure(w, 400, "plan", "存储位置不存在")
			return
		}
	}
	p.LastSlot = a.store.Read().Schedule.LastSlot
	e = a.store.Update(func(s *State) error { s.Schedule = p; return nil })
	if e != nil {
		failure(w, 500, "plan", e.Error())
		return
	}
	respond(w, 200, p)
}
func (a *App) createStoredBackups(ids []string) []map[string]any {
	out := []map[string]any{}
	file, e := a.makeBackup()
	if e != nil {
		return []map[string]any{{"state": "failed", "message": e.Error()}}
	}
	defer os.Remove(file)
	b, e := os.ReadFile(file)
	if e != nil {
		return []map[string]any{{"state": "failed", "message": e.Error()}}
	}
	for _, id := range ids {
		t, ok := a.store.Read().Storage[id]
		err := error(nil)
		if !ok {
			err = errors.New("存储不存在")
		} else {
			key := namespace(t) + "backup-" + time.Now().UTC().Format("20060102T150405Z") + "-" + randomID() + ".zip"
			_, err = a.objectRequest(t, "PUT", key, nil, b)
			if err == nil {
				items, le := a.listBackups(t)
				err = le
				keep := a.store.Read().Schedule.Keep
				if keep < 1 {
					keep = 30
				}
				if err == nil && len(items) > keep {
					for _, v := range items[keep:] {
						if _, err = a.objectRequest(t, "DELETE", v.Key, nil, nil); err != nil {
							break
						}
					}
				}
			}
		}
		v := map[string]any{"targetId": id, "state": "succeeded"}
		if err != nil {
			v["state"] = "failed"
			v["message"] = err.Error()
		}
		out = append(out, v)
	}
	return out
}
func (a *App) remoteBackup(w http.ResponseWriter, r *http.Request) {
	b, e := base64.RawURLEncoding.DecodeString(r.PathValue("id"))
	pair := strings.SplitN(string(b), "\n", 2)
	if e != nil || len(pair) != 2 {
		failure(w, 400, "id", "备份编号无效")
		return
	}
	t, ok := a.store.Read().Storage[pair[0]]
	if !ok || !strings.HasPrefix(pair[1], namespace(t)) || strings.Contains(strings.TrimPrefix(pair[1], namespace(t)), "/") || strings.Contains(pair[1], "..") {
		failure(w, 400, "id", "备份位置无效")
		return
	}
	data, e := a.objectRequest(t, "GET", pair[1], nil, nil)
	if e != nil {
		failure(w, 400, "storage", e.Error())
		return
	}
	if strings.HasSuffix(r.URL.Path, "/download") {
		w.Header().Set("Content-Disposition", "attachment; filename=backup.zip")
		w.Write(data)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/restore") {
		sum := fmt.Sprintf("%x", sha256.Sum256(data))
		if r.Header.Get("X-Backup-Checksum") != sum {
			failure(w, 409, "changed", "请先检查备份再确认恢复")
			return
		}
		id := randomID()
		dir := filepath.Join(a.dir, "pending-backups")
		_ = os.MkdirAll(dir, 0700)
		if e = atomicFile(filepath.Join(dir, id), data, 0600); e != nil {
			failure(w, 500, "save", e.Error())
			return
		}
		raw, _ := json.Marshal(map[string]string{"id": id, "checksum": sum})
		r.Body = io.NopCloser(bytes.NewReader(raw))
		a.confirmRestore(w, r)
		return
	}
	a.inspectBytes(w, data)
}
func (a *App) scheduleLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.runScheduled(time.Now())
		}
	}
}
func (a *App) runScheduled(t time.Time) {
	if !a.opMu.TryLock() {
		return
	}
	defer a.opMu.Unlock()
	if a.resumeRestore() != nil {
		return
	}
	p := a.store.Read().Schedule
	t = t.In(time.FixedZone("Asia/Shanghai", 8*3600))
	slot := t.Format("2006-01-02")
	if !p.Enabled || p.LastSlot == slot || t.Format("15:04") < p.Time || p.Frequency == "weekly" && int(t.Weekday()) != p.Weekday {
		return
	}
	if e := a.store.Update(func(s *State) error { s.Schedule.LastSlot = slot; return nil }); e != nil {
		return
	}
	result := a.createStoredBackups(p.TargetIDs)
	b, _ := json.Marshal(result)
	_ = a.store.Update(func(s *State) error { s.Schedule.LastRun = string(b); return nil })
}

func safeID(id string) bool {
	if len(id) < 1 || len(id) > 100 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}
