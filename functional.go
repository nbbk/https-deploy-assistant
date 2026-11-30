package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type SiteInput struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	Domains    []string    `json:"domains"`
	Template   string      `json:"template"`
	Upstream   string      `json:"upstream"`
	ProviderID string      `json:"providerId"`
	IPv4       string      `json:"ipv4"`
	IPv6       string      `json:"ipv6"`
	Enabled    bool        `json:"enabled"`
	Streaming  bool        `json:"streaming"`
	Routes     []PathRoute `json:"routes"`
}

func (in SiteInput) site() Site {
	return Site{ID: in.ID, Name: in.Name, Domains: in.Domains, Template: in.Template, Upstream: in.Upstream, ProviderID: in.ProviderID, IPv4: canonicalIP(in.IPv4), IPv6: canonicalIP(in.IPv6), Enabled: in.Enabled, Streaming: in.Streaming, Routes: in.Routes, Status: "draft", TLSStatus: "unchecked", UpdatedAt: now()}
}
func (a *App) saveSiteInput(in SiteInput) (Site, error) {
	st := a.store.Read()
	s := in.site()
	for i := range s.Routes {
		if s.Routes[i].ID == "" {
			s.Routes[i].ID = randomID()
		}
	}
	if s.ID == "" {
		s.ID = randomID()
	} else if _, ok := st.Sites[s.ID]; !ok {
		return s, errors.New("站点不存在")
	}
	old := st.Sites[s.ID]
	if old.Migration != nil && (old.Migration.State == "migrating" || old.Migration.State == "undoing") {
		return s, errors.New("DNS迁入尚未完成，请先重试或撤回后编辑")
	}
	s.Records = old.Records
	s.Migration = old.Migration
	if e := validateSite(s, a.cfg, st); e != nil {
		return s, e
	}
	if len(old.Records) > 0 && (old.ProviderID != s.ProviderID || strings.Join(old.Domains, ",") != strings.Join(s.Domains, ",")) {
		return s, errors.New("本站点已有DNS记录，请先撤回迁入或核对旧记录后再更换域名/连接")
	}
	if old.Migration != nil && old.Migration.State != "undone" && (old.ProviderID != s.ProviderID || strings.Join(old.Domains, ",") != strings.Join(s.Domains, ",")) {
		return s, errors.New("请先撤回DNS迁入再更换域名或连接")
	}
	e := a.store.Update(func(st *State) error { st.Sites[s.ID] = s; return nil })
	return s, e
}
func probeUpstream(ctx context.Context, raw, template string) Check {
	path := "/"
	if template == "yoga" {
		path = "/up"
	}
	req, e := http.NewRequestWithContext(ctx, "GET", strings.TrimSuffix(raw, "/")+path, nil)
	if e != nil {
		return Check{Message: "上游地址无效"}
	}
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: nil}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	res, e := client.Do(req)
	if e != nil {
		return Check{Message: "上游无法连接，请检查服务监听、证书或防火墙"}
	}
	res.Body.Close()
	return Check{OK: res.StatusCode < 500, Message: fmt.Sprintf("上游HTTP状态 %d", res.StatusCode)}
}
func (a *App) functionalRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /api/sites/preview", a.auth(a.previewSite))
	m.HandleFunc("POST /api/sites/save-apply", a.auth(a.saveApplySite))
	m.HandleFunc("POST /api/sites/batch-check", a.auth(a.batchCheck))
	for _, action := range []string{"pause", "resume", "copy", "upstream"} {
		m.HandleFunc("POST /api/sites/{id}/"+action, a.auth(func(w http.ResponseWriter, r *http.Request) { a.siteAction(w, r, action) }))
	}
	m.HandleFunc("GET /api/certificates", a.auth(a.certificates))
	m.HandleFunc("POST /api/certificates/renew", a.auth(a.renewCertificate))
	m.HandleFunc("POST /api/certificates/{id}/retry", a.auth(a.applySite))
	m.HandleFunc("GET /api/backup/recovery-before", a.auth(a.beforeBackupInfo))
	m.HandleFunc("GET /api/backup/recovery-before/download", a.auth(a.beforeBackupDownload))
	m.HandleFunc("POST /api/backup/recovery-before/inspect", a.auth(a.beforeBackupInspect))
	a.migrationRoutes(m)
}
func (a *App) previewSite(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Site SiteInput `json:"site"`
	}
	if !body(w, r, &in) {
		return
	}
	s := in.Site.site()
	for i := range s.Routes {
		if s.Routes[i].ID == "" {
			s.Routes[i].ID = randomID()
		}
	}
	if e := validateSite(s, a.cfg, a.store.Read()); e != nil {
		failure(w, 400, "invalid_site", e.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	results := []map[string]any{}
	seen := map[string]bool{}
	urls := []string{s.Upstream}
	for _, route := range s.Routes {
		if route.Enabled {
			urls = append(urls, route.Upstream)
		}
	}
	for _, raw := range urls {
		if seen[raw] {
			continue
		}
		seen[raw] = true
		c := probeUpstream(ctx, raw, s.Template)
		results = append(results, map[string]any{"url": raw, "ok": c.OK, "message": c.Message})
	}
	warnings := []string{"此检查不会修改DNS、网关或申请证书；证书就绪以应用后的实际检查为准"}
	if s.ProviderID != "" {
		warnings = append(warnings, "域名已有记录时，请保存草稿后使用“迁入已有域名”确认替换")
	}
	respond(w, 200, map[string]any{"valid": true, "upstreams": results, "warnings": warnings})
}
func (a *App) saveApplySite(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Site SiteInput `json:"site"`
	}
	if !body(w, r, &in) {
		return
	}
	if !a.lockOperation(w) {
		return
	}
	s, e := a.saveSiteInput(in.Site)
	if e != nil {
		a.opMu.Unlock()
		failure(w, 400, "invalid_site", e.Error())
		return
	}
	a.enqueueSiteJob(w, s, false)
}
func (a *App) siteAction(w http.ResponseWriter, r *http.Request, action string) {
	var in struct {
		Name     string   `json:"name"`
		Domains  []string `json:"domains"`
		Upstream string   `json:"upstream"`
	}
	if !body(w, r, &in) {
		return
	}
	if !a.lockOperation(w) {
		return
	}
	s, ok := a.store.Read().Sites[r.PathValue("id")]
	if !ok {
		a.opMu.Unlock()
		failure(w, 404, "not_found", "站点不存在")
		return
	}
	switch action {
	case "copy":
		s.ID = randomID()
		s.Name = in.Name
		s.Domains = in.Domains
		s.Enabled = false
		s.Records = nil
		s.Migration = nil
		s.Certificates = nil
	case "pause":
		s.Enabled = false
	case "resume":
		s.Enabled = true
	case "upstream":
		s.Upstream = in.Upstream
	}
	s.Status = "draft"
	s.TLSStatus = "unchecked"
	s.LastError = ""
	s.UpdatedAt = now()
	if e := validateSite(s, a.cfg, a.store.Read()); e != nil {
		a.opMu.Unlock()
		failure(w, 400, "invalid_site", e.Error())
		return
	}
	if e := a.store.Update(func(st *State) error { st.Sites[s.ID] = s; return nil }); e != nil {
		a.opMu.Unlock()
		failure(w, 500, "save_failed", "站点保存失败")
		return
	}
	if action == "copy" {
		a.opMu.Unlock()
		respond(w, 200, s)
		return
	}
	a.enqueueSiteJob(w, s, false)
}
func (a *App) batchCheck(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []string `json:"ids"`
	}
	if !body(w, r, &in) {
		return
	}
	if len(in.IDs) < 1 || len(in.IDs) > 5 {
		failure(w, 400, "limit", "每批请选择1至5个站点")
		return
	}
	out := []map[string]any{}
	st := a.store.Read()
	for _, id := range in.IDs {
		s, ok := st.Sites[id]
		if !ok {
			out = append(out, map[string]any{"siteId": id, "ok": false, "message": "站点不存在"})
			continue
		}
		checks := a.checkSiteResult(r.Context(), s)
		ok = checks["dns"].(Check).OK && checks["tls"].(Check).OK && checks["upstream"].(Check).OK
		out = append(out, map[string]any{"siteId": id, "ok": ok, "checks": checks})
	}
	respond(w, 200, map[string]any{"results": out})
}
func certificateDetails(siteID, domain string, chain []*x509.Certificate, roots *x509.CertPool) Certificate {
	c := Certificate{SiteID: siteID, Domain: domain, Status: "unavailable", CheckedAt: now(), Message: "尚未取得证书"}
	if len(chain) == 0 {
		return c
	}
	leaf := chain[0]
	exp := leaf.NotAfter.UTC().Format(time.RFC3339)
	days := int(math.Floor(time.Until(leaf.NotAfter).Hours() / 24))
	c.ExpiresAt = &exp
	c.DaysRemaining = &days
	c.Issuer = leaf.Issuer.CommonName
	intermediates := x509.NewCertPool()
	for _, v := range chain[1:] {
		intermediates.AddCert(v)
	}
	if _, e := leaf.Verify(x509.VerifyOptions{DNSName: domain, Roots: roots, Intermediates: intermediates}); e != nil {
		c.Status = "invalid"
		c.Message = "证书主机名、信任链或有效期验证未通过"
		if time.Now().After(leaf.NotAfter) {
			c.Status = "expired"
			c.Message = "证书已过期"
		}
		return c
	}
	c.Status = "ready"
	c.Message = "当前HTTPS证书验证通过，由Caddy自动续期"
	if days <= 30 {
		c.Status = "expiring"
		c.Message = "证书将在30天内到期，请检查自动续期状态"
	}
	return c
}
func (a *App) probeCertificates(ctx context.Context, s Site) []Certificate {
	return a.probeCertificatesAt(ctx, s, "")
}
func (a *App) probeCertificatesAt(ctx context.Context, s Site, address string) []Certificate {
	out := []Certificate{}
	for _, domain := range s.Domains {
		// Inspect invalid/expired certificates too; verification is explicitly performed below.
		dialer := tls.Dialer{NetDialer: &net.Dialer{Timeout: 5 * time.Second}, Config: &tls.Config{ServerName: domain, MinVersion: tls.VersionTLS12, InsecureSkipVerify: true}}
		target := address
		if target == "" {
			target = net.JoinHostPort(domain, fmt.Sprint(a.cfg.HTTPSPort))
		}
		conn, e := dialer.DialContext(ctx, "tcp", target)
		if e != nil {
			out = append(out, Certificate{SiteID: s.ID, Domain: domain, Status: "unavailable", CheckedAt: now(), Message: "未取得HTTPS证书，请检查DNS、入口端口和Caddy日志"})
			continue
		}
		chain := conn.(*tls.Conn).ConnectionState().PeerCertificates
		conn.Close()
		out = append(out, certificateDetails(s.ID, domain, chain, nil))
	}
	return out
}
func (a *App) certificates(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	supported := a.caddy.renewCapability(ctx)
	out := []Certificate{}
	st := a.store.Read()
	seen := map[string]bool{}
	appendSite := func(s Site, active bool) {
		for _, domain := range s.Domains {
			key := s.ID + "/" + domain
			if seen[key] {
				continue
			}
			seen[key] = true
			cert := Certificate{SiteID: s.ID, Domain: domain, Status: "unchecked", Message: "尚未检查，请点击检查刷新真实证书信息"}
			for _, known := range s.Certificates {
				if known.Domain == domain {
					cert = known
					break
				}
			}
			cert.Active = active && s.Enabled
			cert.Draft = !active
			cert.ManualRenewSupported = supported && cert.Active
			cert.Reason = ""
			if !supported {
				cert.Reason = "当前Caddy不含手动续期能力，请升级到本项目增强版；自动续期不受影响"
			} else if !cert.Active {
				cert.Reason = "只有已应用并启用的运行域名可提前续期"
			}
			if !active {
				cert.Message = "未应用的草稿域名；应用后再检查证书"
			}
			if cert.ExpiresAt != nil {
				if expires, e := time.Parse(time.RFC3339, *cert.ExpiresAt); e == nil {
					days := int(math.Floor(time.Until(expires).Hours() / 24))
					cert.DaysRemaining = &days
					if days < 0 {
						cert.Status = "expired"
					} else if days <= 30 && cert.Status == "ready" {
						cert.Status = "expiring"
					}
				}
			}
			out = append(out, cert)
		}
	}
	for _, s := range st.Applied {
		appendSite(s, true)
	}
	for _, s := range st.Sites {
		appendSite(s, false)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Domain < out[j].Domain })
	respond(w, 200, out)
}
func (a *App) beforeBackupInfo(w http.ResponseWriter, r *http.Request) {
	f := filepath.Join(a.dir, "before-restore.zip")
	info, e := os.Stat(f)
	if e != nil {
		respond(w, 200, map[string]any{"available": false})
		return
	}
	backup, e := inspectArchive(f)
	if e != nil {
		failure(w, 400, "invalid_backup", "恢复前副本无法读取："+e.Error())
		return
	}
	respond(w, 200, map[string]any{"available": true, "createdAt": backup.Manifest.CreatedAt, "size": info.Size(), "includesSecrets": true, "siteCount": backup.Manifest.SiteCount})
}
func (a *App) beforeBackupDownload(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	w.Header().Set("Content-Disposition", "attachment; filename=before-restore.zip")
	http.ServeFile(w, r, filepath.Join(a.dir, "before-restore.zip"))
}
func (a *App) beforeBackupInspect(w http.ResponseWriter, r *http.Request) {
	if !a.lockOperation(w) {
		return
	}
	defer a.opMu.Unlock()
	b, e := os.ReadFile(filepath.Join(a.dir, "before-restore.zip"))
	if e != nil {
		failure(w, 404, "missing", "还没有恢复前副本")
		return
	}
	a.inspectBytes(w, b)
}

// JSON comparison ignores map ordering and preserves every meaningful model field.
func sameJSON(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return string(x) == string(y)
}
