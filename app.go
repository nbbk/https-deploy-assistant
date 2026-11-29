package main

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"golang.org/x/crypto/bcrypt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type session struct {
	CSRF    string
	Expires time.Time
}
type loginAttempts struct {
	Count int
	Since time.Time
}
type App struct {
	dir         string
	cfg         Config
	store       *Store
	dns         *DNSClient
	storageHTTP *http.Client
	caddy       *CaddyClient
	opMu        sync.Mutex
	authMu      sync.Mutex
	sessions    map[string]session
	attempts    map[string]loginAttempts
	lockPath    string
	closeOnce   sync.Once
}

func newApp(dir string, cfg Config, store *Store) (*App, error) {
	// A process-scoped lock is acquired by the CLI before serving; tests construct isolated Apps.
	a := &App{dir: dir, cfg: cfg, store: store, dns: newDNSClient(), caddy: newCaddyClient(cfg.CaddyAdmin), sessions: map[string]session{}, attempts: map[string]loginAttempts{}}
	_ = store.Update(func(s *State) error {
		for i := range s.Jobs {
			if s.Jobs[i].State == "running" || s.Jobs[i].State == "queued" {
				s.Jobs[i].State = "failed"
				s.Jobs[i].Message = "上次执行被中断，请检查配置与DNS状态后重试"
				s.Jobs[i].FinishedAt = now()
			}
		}
		return nil
	})
	if err := a.resumeRestore(); err != nil {
		return nil, err
	}
	return a, nil
}
func (a *App) Close() {
	a.closeOnce.Do(func() {
		if a.lockPath != "" {
			_ = os.Remove(a.lockPath)
		}
	})
}
func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/session", a.sessionInfo)
	mux.HandleFunc("POST /api/login", a.login)
	mux.HandleFunc("POST /api/logout", a.auth(a.logout))
	mux.HandleFunc("POST /api/password", a.auth(a.password))
	mux.HandleFunc("GET /api/status", a.auth(a.status))
	mux.HandleFunc("GET /api/diagnostics", a.auth(a.diagnostics))
	mux.HandleFunc("GET /api/providers", a.auth(a.providers))
	mux.HandleFunc("POST /api/providers", a.auth(a.saveProvider))
	mux.HandleFunc("PUT /api/providers/{id}", a.auth(a.saveProvider))
	mux.HandleFunc("DELETE /api/providers/{id}", a.auth(a.deleteProvider))
	mux.HandleFunc("POST /api/providers/{id}/test", a.auth(a.testProvider))
	mux.HandleFunc("GET /api/sites", a.auth(a.sites))
	mux.HandleFunc("POST /api/sites", a.auth(a.saveSite))
	mux.HandleFunc("PUT /api/sites/{id}", a.auth(a.saveSite))
	mux.HandleFunc("DELETE /api/sites/{id}", a.auth(a.deleteSite))
	mux.HandleFunc("POST /api/sites/{id}/apply", a.auth(a.applySite))
	mux.HandleFunc("POST /api/sites/{id}/check", a.auth(a.checkSite))
	mux.HandleFunc("GET /api/logging", a.auth(a.loggingStatus))
	mux.HandleFunc("POST /api/jobs/clear", a.auth(a.clearFinishedJobs))
	mux.HandleFunc("GET /api/jobs", a.auth(a.jobs))
	mux.HandleFunc("GET /api/jobs/{id}", a.auth(a.job))
	mux.HandleFunc("GET /api/backup", a.auth(a.backup))
	mux.HandleFunc("POST /api/backup/inspect", a.auth(a.inspectWebBackup))
	a.backupRoutes(mux)
	assets, _ := fs.Sub(webFiles, "web")
	files := http.FileServer(http.FS(assets))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			failure(w, 404, "not_found", "接口不存在")
			return
		}
		files.ServeHTTP(w, r)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		w.Header().Set("Cache-Control", "no-store")
		if !a.validHost(r.Host) {
			failure(w, 403, "invalid_host", "管理地址不匹配")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" && !a.sameOrigin(r) {
			failure(w, 403, "invalid_origin", "请从当前管理页面提交操作")
			return
		}
		mux.ServeHTTP(w, r)
	})
}
func (a *App) validHost(host string) bool {
	if host == a.cfg.Listen {
		return true
	}
	listenHost, port, _ := net.SplitHostPort(a.cfg.Listen)
	_ = listenHost
	if host == net.JoinHostPort("localhost", port) {
		return true
	}
	if a.cfg.ManagementDomain != "" {
		expected := a.cfg.ManagementDomain
		if a.cfg.HTTPSPort != 443 {
			expected = net.JoinHostPort(expected, fmt.Sprint(a.cfg.HTTPSPort))
		}
		return host == expected || host == a.cfg.ManagementDomain
	}
	return false
}
func (a *App) secureRequest(r *http.Request) bool {
	host := r.Host
	if h, _, e := net.SplitHostPort(host); e == nil {
		host = h
	}
	return a.cfg.ManagementDomain != "" && host == a.cfg.ManagementDomain
}
func (a *App) sameOrigin(r *http.Request) bool {
	raw := r.Header.Get("Origin")
	if raw == "" {
		raw = r.Header.Get("Referer")
	}
	u, e := url.Parse(raw)
	if e != nil || u.Host != r.Host || u.User != nil {
		return false
	}
	scheme := "http"
	if a.secureRequest(r) {
		scheme = "https"
	}
	return u.Scheme == scheme
}
func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"data": value})
}
func failure(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": code, "message": message}})
}
func body(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if e := d.Decode(v); e != nil {
		failure(w, 400, "invalid_json", "请求内容格式不正确")
		return false
	}
	if d.Decode(&struct{}{}) != io.EOF {
		failure(w, 400, "invalid_json", "请求内容格式不正确")
		return false
	}
	return true
}
func (a *App) getSession(r *http.Request) (string, session, bool) {
	cookie, e := r.Cookie("ha_session")
	if e != nil {
		return "", session{}, false
	}
	a.authMu.Lock()
	defer a.authMu.Unlock()
	s, ok := a.sessions[cookie.Value]
	if !ok || time.Now().After(s.Expires) {
		delete(a.sessions, cookie.Value)
		return "", session{}, false
	}
	return cookie.Value, s, true
}
func (a *App) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, s, ok := a.getSession(r)
		if !ok {
			failure(w, 401, "unauthorized", "请先登录")
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" && subtle.ConstantTimeCompare([]byte(s.CSRF), []byte(r.Header.Get("X-CSRF-Token"))) != 1 {
			failure(w, 403, "csrf", "页面会话已变化，请刷新后重试")
			return
		}
		next(w, r)
	}
}
func (a *App) sessionInfo(w http.ResponseWriter, r *http.Request) {
	_, s, ok := a.getSession(r)
	value := map[string]any{"initialized": true, "authenticated": ok, "version": Version, "executionMode": "selfhost", "authMode": "password"}
	if ok {
		value["csrfToken"] = s.CSRF
		value["username"] = a.store.Read().Username
	}
	respond(w, 200, value)
}
func (a *App) login(w http.ResponseWriter, r *http.Request) {
	var input struct{ Username, Password string }
	if !body(w, r, &input) {
		return
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	a.authMu.Lock()
	for k, v := range a.attempts {
		if time.Since(v.Since) > time.Minute {
			delete(a.attempts, k)
		}
	}
	denied := false
	for _, k := range []string{ip, "*"} {
		v := a.attempts[k]
		if v.Since.IsZero() {
			v.Since = time.Now()
		}
		v.Count++
		a.attempts[k] = v
		if v.Count > 10 {
			denied = true
		}
	}
	a.authMu.Unlock()
	if denied {
		w.Header().Set("Retry-After", "60")
		failure(w, 429, "rate_limited", "登录尝试较多，请一分钟后重试")
		return
	}
	st := a.store.Read()
	validPass := bcrypt.CompareHashAndPassword([]byte(st.PasswordHash), []byte(input.Password)) == nil
	if !validPass || subtle.ConstantTimeCompare([]byte(input.Username), []byte(st.Username)) != 1 {
		failure(w, 401, "login_failed", "账号或密码不正确")
		return
	}
	sid, s, issued := a.issueSession(st.PasswordHash, ip)
	if !issued {
		failure(w, 401, "login_failed", "登录凭据已变化，请重新登录")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "ha_session", Value: sid, Path: "/", Secure: a.secureRequest(r), HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: 8 * 60 * 60})
	respond(w, 200, map[string]any{"initialized": true, "authenticated": true, "csrfToken": s.CSRF, "username": st.Username, "version": Version})
}
func (a *App) issueSession(verifiedPasswordHash, ip string) (string, session, bool) {
	sid := randomID()
	s := session{CSRF: randomID(), Expires: time.Now().Add(8 * time.Hour)}
	a.authMu.Lock()
	defer a.authMu.Unlock()
	if a.store.Read().PasswordHash != verifiedPasswordHash {
		return "", session{}, false
	}
	for k, v := range a.sessions {
		if time.Now().After(v.Expires) {
			delete(a.sessions, k)
		}
	}
	if len(a.sessions) >= 32 {
		a.sessions = map[string]session{}
	}
	a.sessions[sid] = s
	delete(a.attempts, ip)
	return sid, s, true
}
func (a *App) logout(w http.ResponseWriter, r *http.Request) {
	id, _, _ := a.getSession(r)
	a.authMu.Lock()
	delete(a.sessions, id)
	a.authMu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: "ha_session", Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: a.secureRequest(r), SameSite: http.SameSiteStrictMode})
	respond(w, 200, map[string]bool{"ok": true})
}
func (a *App) password(w http.ResponseWriter, r *http.Request) {
	var input struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if !body(w, r, &input) {
		return
	}
	if len(input.NewPassword) < 12 || len(input.NewPassword) > 72 {
		failure(w, 400, "invalid_password", "密码长度应为12至72字节")
		return
	}
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	if bcrypt.CompareHashAndPassword([]byte(a.store.Read().PasswordHash), []byte(input.CurrentPassword)) != nil {
		failure(w, 400, "wrong_password", "当前密码不正确")
		return
	}
	hash, e := bcrypt.GenerateFromPassword([]byte(input.NewPassword), 12)
	a.authMu.Lock()
	defer a.authMu.Unlock()
	if e == nil {
		e = a.store.Update(func(st *State) error { st.PasswordHash = string(hash); return nil })
	}
	if e != nil {
		failure(w, 500, "save_failed", "密码保存失败，请检查磁盘与服务日志")
		return
	}
	a.sessions = map[string]session{}
	respond(w, 200, map[string]bool{"ok": true})
}
func (a *App) lockOperation(w http.ResponseWriter) bool {
	if !a.opMu.TryLock() {
		failure(w, 409, "busy", "已有操作正在执行，请稍候刷新")
		return false
	}
	if err := a.resumeRestore(); err != nil {
		a.opMu.Unlock()
		failure(w, 409, "restore_pending", "恢复状态尚待协调："+err.Error())
		return false
	}
	return true
}
func publicProvider(p Provider) Provider {
	p.HasCredentials = p.Encrypted != ""
	p.Encrypted = ""
	return p
}
func (a *App) providers(w http.ResponseWriter, r *http.Request) {
	out := []Provider{}
	for _, p := range a.store.Read().Providers {
		out = append(out, publicProvider(p))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	respond(w, 200, out)
}
func (a *App) saveProvider(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ID          string            `json:"id"`
		Name        string            `json:"name"`
		Type        string            `json:"type"`
		Zone        string            `json:"zone"`
		ZoneID      string            `json:"zoneId"`
		Credentials map[string]string `json:"credentials"`
	}
	if !body(w, r, &input) {
		return
	}
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	st := a.store.Read()
	id := r.PathValue("id")
	p := Provider{}
	if id != "" {
		var ok bool
		p, ok = st.Providers[id]
		if !ok {
			failure(w, 404, "not_found", "DNS连接不存在")
			return
		}
		if providerReferenced(st, id) && (p.Type != input.Type || p.Zone != input.Zone || p.ZoneID != input.ZoneID) {
			failure(w, 409, "provider_in_use", "DNS连接仍被草稿或已应用站点使用，请先应用站点变更，再更换类型或区域")
			return
		}
	} else {
		id = randomID()
	}
	if strings.TrimSpace(input.Name) == "" || len(input.Name) > 100 || validDomain(input.Zone, false) != nil || !supportedDNSProvider(input.Type) {
		failure(w, 400, "invalid_provider", "请填写有效名称、服务商和根域名区域")
		return
	}
	if input.Type == "cloudflare" && input.ZoneID != "" && !regexpZoneID(input.ZoneID) {
		failure(w, 400, "invalid_zone", "Cloudflare Zone ID格式不正确")
		return
	}
	if len(input.Credentials) > 0 {
		if e := validateCredentials(input.Type, input.Credentials); e != nil {
			failure(w, 400, "invalid_credentials", e.Error())
			return
		}
		encrypted, e := a.store.Encrypt(input.Credentials)
		if e != nil {
			failure(w, 500, "encrypt_failed", "凭据保存失败")
			return
		}
		p.Encrypted = encrypted
	}
	if p.Encrypted == "" {
		failure(w, 400, "credentials_required", "请填写DNS凭据")
		return
	}
	p.ID = id
	p.Name = input.Name
	p.Type = input.Type
	p.Zone = input.Zone
	p.ZoneID = input.ZoneID
	p.UpdatedAt = now()
	e := a.store.Update(func(st *State) error { st.Providers[id] = p; return nil })
	if e != nil {
		failure(w, 500, "save_failed", "DNS连接保存失败")
		return
	}
	respond(w, 200, publicProvider(p))
}
func regexpZoneID(s string) bool {
	if len(s) != 32 {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'f' || r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}
func providerReferenced(st State, id string) bool {
	for _, sites := range []map[string]Site{st.Sites, st.Applied} {
		for _, site := range sites {
			if site.ProviderID == id {
				return true
			}
		}
	}
	return false
}
func (a *App) deleteProvider(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	id := r.PathValue("id")
	st := a.store.Read()
	if _, ok := st.Providers[id]; !ok {
		failure(w, 404, "not_found", "DNS连接不存在")
		return
	}
	if providerReferenced(st, id) {
		failure(w, 409, "in_use", "DNS连接仍被草稿或已应用站点使用，请先应用站点变更或完成站点删除")
		return
	}
	if e := a.store.Update(func(st *State) error { delete(st.Providers, id); return nil }); e != nil {
		failure(w, 500, "save_failed", "删除失败")
		return
	}
	respond(w, 200, map[string]bool{"ok": true})
}
func (a *App) testProvider(w http.ResponseWriter, r *http.Request) {
	p, ok := a.store.Read().Providers[r.PathValue("id")]
	if !ok {
		failure(w, 404, "not_found", "DNS连接不存在")
		return
	}
	cred, e := a.store.Decrypt(p.Encrypted)
	if e == nil {
		_, e = a.dns.ResolveZone(r.Context(), p, cred)
	}
	if e != nil {
		respond(w, 200, map[string]any{"ok": false, "message": e.Error()})
		return
	}
	respond(w, 200, map[string]any{"ok": true, "message": "DNS区域读取成功；记录写入权限将在应用站点时验证"})
}
func (a *App) sites(w http.ResponseWriter, r *http.Request) {
	out := []Site{}
	for _, s := range a.store.Read().Sites {
		s.Records = nil
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	respond(w, 200, out)
}
func (a *App) saveSite(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ID         string   `json:"id"`
		Name       string   `json:"name"`
		Domains    []string `json:"domains"`
		Template   string   `json:"template"`
		Upstream   string   `json:"upstream"`
		ProviderID string   `json:"providerId"`
		IPv4       string   `json:"ipv4"`
		IPv6       string   `json:"ipv6"`
		Enabled    bool     `json:"enabled"`
		Streaming  bool     `json:"streaming"`
	}
	if !body(w, r, &input) {
		return
	}
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	st := a.store.Read()
	id := r.PathValue("id")
	old := Site{}
	if id != "" {
		var ok bool
		old, ok = st.Sites[id]
		if !ok {
			failure(w, 404, "not_found", "站点不存在")
			return
		}
	} else {
		id = randomID()
	}
	s := Site{ID: id, Name: input.Name, Domains: input.Domains, Template: input.Template, Upstream: input.Upstream, ProviderID: input.ProviderID, IPv4: canonicalIP(input.IPv4), IPv6: canonicalIP(input.IPv6), Enabled: input.Enabled, Streaming: input.Streaming, Status: "draft", TLSStatus: "unchecked", UpdatedAt: now(), Records: old.Records}
	if e := validateSite(s, a.cfg, st); e != nil {
		failure(w, 400, "invalid_site", e.Error())
		return
	}
	if len(old.Records) > 0 && (old.ProviderID != s.ProviderID || strings.Join(old.Domains, ",") != strings.Join(s.Domains, ",")) {
		failure(w, 409, "dns_records_exist", "此站点已管理DNS记录，更换区域或域名请新建站点，旧记录需在云控制台核对处理")
		return
	}
	if e := a.store.Update(func(st *State) error { st.Sites[id] = s; return nil }); e != nil {
		failure(w, 500, "save_failed", "站点保存失败")
		return
	}
	s.Records = nil
	respond(w, 200, s)
}
func (a *App) applySite(w http.ResponseWriter, r *http.Request)  { a.startSiteJob(w, r, false) }
func (a *App) deleteSite(w http.ResponseWriter, r *http.Request) { a.startSiteJob(w, r, true) }
func (a *App) startSiteJob(w http.ResponseWriter, r *http.Request, remove bool) {
	if !a.lockOperation(w) {
		return
	}
	st := a.store.Read()
	site, ok := st.Sites[r.PathValue("id")]
	if !ok {
		a.opMu.Unlock()
		failure(w, 404, "not_found", "站点不存在")
		return
	}
	job := Job{ID: randomID(), SiteID: site.ID, State: "queued", Stage: "prepare", Message: "等待执行", CreatedAt: now()}
	if e := a.store.Update(func(st *State) error {
		st.Jobs = append(st.Jobs, job)
		if len(st.Jobs) > 100 {
			st.Jobs = st.Jobs[len(st.Jobs)-100:]
		}
		return nil
	}); e != nil {
		a.opMu.Unlock()
		failure(w, 500, "save_failed", "任务创建失败")
		return
	}
	go func() {
		defer a.opMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		a.updateJob(job.ID, "running", "checking", "检查独立Caddy实例")
		e := a.reconcile(ctx)
		if e == nil && !remove {
			a.updateJob(job.ID, "running", "dns", "检查并应用本站点DNS记录")
			site, e = a.syncDNS(ctx, site)
		}
		if e == nil {
			a.updateJob(job.ID, "running", "caddy", "验证并加载网关配置")
			e = a.applyConfig(ctx, site, remove)
		}
		if e != nil {
			a.updateJob(job.ID, "failed", "failed", e.Error())
			_ = a.store.Update(func(st *State) error {
				if s, ok := st.Sites[site.ID]; ok {
					s.LastError = e.Error()
					s.Status = "error"
					st.Sites[site.ID] = s
				}
				return nil
			})
			return
		}
		message := "配置已应用；证书在后台申请，请使用检查按钮确认HTTPS就绪"
		if remove {
			message = "网关站点已删除，后端服务、DNS记录和已有证书保留"
		}
		a.updateJob(job.ID, "succeeded", "done", message)
	}()
	respond(w, 202, job)
}
func (a *App) updateJob(id, state, stage, message string) {
	_ = a.store.Update(func(st *State) error {
		for i := range st.Jobs {
			if st.Jobs[i].ID == id {
				st.Jobs[i].State = state
				st.Jobs[i].Stage = stage
				st.Jobs[i].Message = message
				if state == "failed" || state == "succeeded" {
					st.Jobs[i].FinishedAt = now()
				}
			}
		}
		return nil
	})
}
func (a *App) jobs(w http.ResponseWriter, r *http.Request) {
	jobs := a.store.Read().Jobs
	for i, j := 0, len(jobs)-1; i < j; i, j = i+1, j-1 {
		jobs[i], jobs[j] = jobs[j], jobs[i]
	}
	respond(w, 200, jobs)
}
func (a *App) job(w http.ResponseWriter, r *http.Request) {
	for _, job := range a.store.Read().Jobs {
		if job.ID == r.PathValue("id") {
			respond(w, 200, job)
			return
		}
	}
	failure(w, 404, "not_found", "任务不存在")
}
func (a *App) status(w http.ResponseWriter, r *http.Request) {
	st := a.store.Read()
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	_, e := a.caddy.Current(ctx)
	state, message := "ready", "Caddy管理连接正常，证书状态请逐站点检查"
	if e != nil {
		state = "unavailable"
		message = e.Error()
	}
	if st.Journal != nil {
		state = "attention"
		message = "存在待协调配置，请查看诊断"
	}
	respond(w, 200, map[string]any{"executionMode": "selfhost", "authMode": "password", "version": Version, "managementDomain": a.cfg.ManagementDomain, "caddy": map[string]any{"available": e == nil, "state": state, "message": message}, "siteCount": len(st.Sites), "appliedCount": len(st.Applied), "dnsProviderCount": len(st.Providers)})
}

type Check struct {
	OK      bool   `json:"ok"`
	Message string `json:"message"`
}

func (a *App) checkSite(w http.ResponseWriter, r *http.Request) {
	s, ok := a.store.Read().Sites[r.PathValue("id")]
	if !ok {
		failure(w, 404, "not_found", "站点不存在")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	dnsCheck := Check{OK: true, Message: "域名DNS解析完成"}
	for _, d := range s.Domains {
		ips, e := net.DefaultResolver.LookupIPAddr(ctx, d)
		if e != nil || len(ips) == 0 {
			dnsCheck = Check{Message: "域名尚未解析或DNS查询失败"}
			break
		}
		if s.ProviderID != "" {
			found4, found6 := s.IPv4 == "", s.IPv6 == ""
			for _, ip := range ips {
				if ip.IP.String() == s.IPv4 {
					found4 = true
				}
				if ip.IP.String() == s.IPv6 {
					found6 = true
				}
			}
			if !found4 || !found6 {
				dnsCheck = Check{Message: "公网DNS尚未解析到站点填写的IP，请等待传播"}
			}
		}
	}
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	path := "/"
	if s.Template == "yoga" {
		path = "/up"
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", strings.TrimSuffix(s.Upstream, "/")+path, nil)
	res, e := client.Do(req)
	up := Check{Message: "上游无法连接，请检查后端监听与防火墙"}
	if e == nil {
		_ = res.Body.Close()
		up = Check{OK: res.StatusCode < 500, Message: fmt.Sprintf("上游HTTP状态 %d", res.StatusCode)}
	}
	tlsResult := Check{OK: true, Message: "HTTPS证书主机名、信任链与有效期验证通过"}
	for _, d := range s.Domains {
		dialer := &tls.Dialer{NetDialer: &net.Dialer{Timeout: 5 * time.Second}, Config: &tls.Config{ServerName: d, MinVersion: tls.VersionTLS12}}
		conn, e := dialer.DialContext(ctx, "tcp", net.JoinHostPort(d, fmt.Sprint(a.cfg.HTTPSPort)))
		if e != nil {
			tlsResult = Check{Message: "HTTPS尚未就绪：请检查DNS、80/443端口和Caddy证书日志"}
			if a.cfg.InternalTLS {
				tlsResult.Message = "本地测试CA不会受系统信任，请用隔离测试客户端验证"
			}
			break
		}
		_ = conn.Close()
	}
	warnings := []string{}
	if s.Template == "yoga" {
		warnings = append(warnings, "瑜伽模板保留API/租户/上传路由。旧版内层Nginx可能以http覆盖转发协议，外层网关不能替代APP_URL与内层代理适配，请见瑜伽兼容教程。")
	}
	if s.Status != "applied" || !s.Enabled {
		tlsResult = Check{Message: "当前站点尚未应用或已停用，外部证书不代表当前草稿已生效"}
	}
	tlsState := "pending"
	if tlsResult.OK {
		tlsState = "ready"
	}
	_ = a.store.Update(func(st *State) error {
		if current, ok := st.Sites[s.ID]; ok && current.UpdatedAt == s.UpdatedAt && current.Status == s.Status && current.Enabled == s.Enabled && current.Upstream == s.Upstream && strings.Join(current.Domains, ",") == strings.Join(s.Domains, ",") {
			current.TLSStatus = tlsState
			st.Sites[s.ID] = current
		}
		return nil
	})
	respond(w, 200, map[string]any{"dns": dnsCheck, "upstream": up, "tls": tlsResult, "warnings": warnings})
}
func (a *App) diagnostics(w http.ResponseWriter, r *http.Request) {
	checks := []map[string]string{}
	add := func(n, s, m string) { checks = append(checks, map[string]string{"name": n, "status": s, "message": m}) }
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if a.opMu.TryLock() {
		e := a.resumeRestore()
		if e == nil {
			e = a.reconcile(ctx)
		}
		a.opMu.Unlock()
		if e != nil {
			add("网关配置", "error", e.Error())
		} else {
			add("网关配置", "ok", "独占Caddy实例与已应用配置一致")
		}
	} else {
		add("网关配置", "warning", "操作执行中，稍后刷新")
	}
	add("自动证书", "ok", "Caddy负责自动申请与续期，依赖域名持续正确解析、80/443可达和证书目录持久可写")
	if a.cfg.InternalTLS {
		add("证书模式", "warning", "当前使用本地测试CA，不是公网可信证书")
	}
	if a.cfg.ManagementDomain == "" {
		add("管理入口", "warning", "当前只允许本机访问，请通过SSH隧道使用；正式域名由安装器配置")
	}
	if info, e := os.Stat(a.cfg.CaddyData); e != nil || !info.IsDir() {
		add("证书目录", "error", "Caddy持久目录不可访问")
	} else {
		add("证书目录", "ok", "Caddy持久目录存在")
	}
	add("恢复范围", "ok", "备份只覆盖本网关配置、DNS凭据与证书，不包含被代理应用数据库或上传文件")
	respond(w, 200, map[string]any{"checks": checks})
}
