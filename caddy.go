package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

func configHash(raw []byte) string {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return ""
	}
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}
func reverseHandler(upstream string, streaming bool) map[string]any {
	u, _ := url.Parse(upstream)
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	transport := map[string]any{"protocol": "http", "dial_timeout": int64(5 * time.Second), "response_header_timeout": int64(60 * time.Second)}
	if u.Scheme == "https" {
		transport["tls"] = map[string]any{"server_name": u.Hostname()}
	}
	handler := map[string]any{"handler": "reverse_proxy", "upstreams": []any{map[string]any{"dial": net.JoinHostPort(u.Hostname(), port)}}, "transport": transport}
	if streaming {
		handler["flush_interval"] = -1
	}
	return handler
}
func yogaGuardRoutes(publicPrefix string) []any {
	routes := []any{}
	{
		blocked := []string{"/backups", "/backups/*", "/storage", "/storage/*", "/uploads/.deleted-studio-assets", "/uploads/.deleted-studio-assets/*"}
		routes = append(routes, map[string]any{"match": []any{map[string]any{"path": blocked}}, "handle": []any{map[string]any{"handler": "static_response", "status_code": 404}}, "terminal": true})
		routes = append(routes, map[string]any{"match": []any{map[string]any{"path_regexp": map[string]any{"pattern": `(?i)(^|/)(\.(env|git|svn|ssh)(/|\.|$)|docker-compose[^/]*|compose\.(ya?ml)|composer\.(json|lock)|artisan|deploy(/|$))`}}}, "handle": []any{map[string]any{"handler": "static_response", "status_code": 404}}, "terminal": true})
		routes = append(routes, map[string]any{"match": []any{map[string]any{"path": []string{"/admin"}}}, "handle": []any{map[string]any{"handler": "static_response", "status_code": 301, "headers": map[string]any{"Location": []string{strings.TrimSuffix(publicPrefix, "/") + "/admin/"}}}}, "terminal": true})
	}
	return routes
}
func siteRoutes(s Site) []any {
	routes := []any{}
	if s.Template == "yoga" {
		routes = append(routes, yogaGuardRoutes("")...)
	}
	rules := append([]PathRoute(nil), s.Routes...)
	sort.SliceStable(rules, func(i, j int) bool { return len(rules[i].PathPrefix) > len(rules[j].PathPrefix) })
	for _, rule := range rules {
		if !rule.Enabled {
			continue
		}
		paths := []string{rule.PathPrefix, rule.PathPrefix + "/*"}
		if rule.PathPrefix == "/" {
			paths = []string{"/*"}
		}
		handlers := []any{}
		if s.Template == "yoga" {
			handlers = append(handlers, map[string]any{"handler": "request_body", "max_size": 24 * 1024 * 1024})
		}
		if rule.StripPrefix && rule.PathPrefix != "/" {
			handlers = append(handlers, map[string]any{"handler": "rewrite", "strip_path_prefix": rule.PathPrefix})
		}
		if s.Template == "yoga" && rule.StripPrefix {
			post := yogaGuardRoutes(rule.PathPrefix)
			post = append(post, map[string]any{"handle": []any{reverseHandler(rule.Upstream, s.Streaming)}, "terminal": true})
			handlers = append(handlers, map[string]any{"handler": "subroute", "routes": post})
		} else {
			handlers = append(handlers, reverseHandler(rule.Upstream, s.Streaming))
		}
		routes = append(routes, map[string]any{"match": []any{map[string]any{"path": paths}}, "handle": handlers, "terminal": true})
	}
	handlers := []any{}
	if s.Template == "yoga" {
		handlers = append(handlers, map[string]any{"handler": "request_body", "max_size": 24 * 1024 * 1024})
	}
	handlers = append(handlers, reverseHandler(s.Upstream, s.Streaming))
	routes = append(routes, map[string]any{"handle": handlers, "terminal": true})
	return routes
}
func renderConfig(c Config, sites map[string]Site) ([]byte, error) {
	if e := validateConfig(c); e != nil {
		return nil, e
	}
	routes := []any{}
	if c.ManagementDomain != "" {
		routes = append(routes, map[string]any{"match": []any{map[string]any{"host": []string{c.ManagementDomain}}}, "handle": []any{reverseHandler("http://"+c.Listen, false)}, "terminal": true})
	}
	ids := []string{}
	for id := range sites {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		s := sites[id]
		if !s.Enabled {
			continue
		}
		routes = append(routes, map[string]any{"match": []any{map[string]any{"host": s.Domains}}, "handle": []any{map[string]any{"handler": "subroute", "routes": siteRoutes(s)}}, "terminal": true})
	}
	// Unknown hosts never receive a business upstream.
	routes = append(routes, map[string]any{"handle": []any{map[string]any{"handler": "static_response", "status_code": 404}}})
	admin := c.CaddyAdmin
	if strings.HasPrefix(admin, "http://") {
		u, _ := url.Parse(admin)
		admin = u.Host
	}
	bind := ""
	if c.InternalTLS {
		bind = "127.0.0.1"
	}
	issuer := map[string]any{"module": "acme"}
	if c.ACMEEmail != "" {
		issuer["email"] = c.ACMEEmail
	}
	if c.InternalTLS {
		issuer = map[string]any{"module": "internal"}
	}
	apps := map[string]any{"http": map[string]any{"http_port": c.HTTPPort, "https_port": c.HTTPSPort, "servers": map[string]any{"gateway": map[string]any{"listen": []string{net.JoinHostPort(bind, fmt.Sprint(c.HTTPSPort))}, "routes": routes}}}, "tls": map[string]any{"automation": map[string]any{"policies": []any{map[string]any{"issuers": []any{issuer}}}}}}
	if c.InternalTLS {
		apps["pki"] = map[string]any{"certificate_authorities": map[string]any{"local": map[string]any{"install_trust": false}}}
		redirect := map[string]any{"handler": "static_response", "status_code": 308, "headers": map[string]any{"Location": []string{fmt.Sprintf("https://{http.request.host}:%d{http.request.uri}", c.HTTPSPort)}}}
		apps["http"].(map[string]any)["servers"].(map[string]any)["http_redirects"] = map[string]any{
			"listen": []string{net.JoinHostPort(bind, fmt.Sprint(c.HTTPPort))},
			"routes": []any{map[string]any{"handle": []any{redirect}}},
		}
	}

	result := map[string]any{"admin": map[string]any{"listen": admin}, "storage": map[string]any{"module": "file_system", "root": c.CaddyData}, "apps": apps, "logging": map[string]any{"logs": map[string]any{"default": map[string]any{"level": "INFO", "writer": map[string]any{"output": "stderr"}}}}}
	return json.MarshalIndent(result, "", "  ")
}

type CaddyClient struct {
	client   *http.Client
	endpoint string
}

func newCaddyClient(endpoint string) *CaddyClient {
	tr := &http.Transport{Proxy: nil}
	base := endpoint
	if strings.HasPrefix(endpoint, "unix//") {
		path := strings.TrimPrefix(endpoint, "unix/")
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", path)
		}
		base = "http://localhost"
	}
	return &CaddyClient{client: &http.Client{Transport: tr, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, endpoint: base}
}
func (c *CaddyClient) Current(ctx context.Context) ([]byte, error) {
	req, e := http.NewRequestWithContext(ctx, "GET", c.endpoint+"/config/", nil)
	if e != nil {
		return nil, e
	}
	res, e := c.client.Do(req)
	if e != nil {
		return nil, errors.New("Caddy管理连接失败，请检查独立Caddy服务")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("Caddy状态读取失败（HTTP %d）", res.StatusCode)
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if e != nil || configHash(b) == "" {
		return nil, errors.New("Caddy配置响应无效")
	}
	return b, nil
}
func (c *CaddyClient) Load(ctx context.Context, b []byte) error {
	req, e := http.NewRequestWithContext(ctx, "POST", c.endpoint+"/load", bytes.NewReader(b))
	if e != nil {
		return e
	}
	req.Header.Set("Content-Type", "application/json")
	res, e := c.client.Do(req)
	if e != nil {
		return errors.New("Caddy加载结果未确认，请刷新诊断检查实际配置")
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != 200 {
		return fmt.Errorf("Caddy拒绝新配置（HTTP %d），原配置保留；请查看Caddy服务日志", res.StatusCode)
	}
	return nil
}
func (a *App) reconcile(ctx context.Context) error {
	if a.store.Read().ManagementJournal != nil {
		return errors.New("管理域名切换待协调，请重新运行 https domain")
	}
	st := a.store.Read()
	current, e := a.caddy.Current(ctx)
	if e != nil {
		return e
	}
	actual := configHash(current)
	if st.Journal != nil {
		j := st.Journal
		switch actual {
		case j.AfterHash:
			return a.store.Update(func(next *State) error {
				next.Applied = j.Applied
				next.AppliedHash = j.AfterHash
				next.Journal = nil
				if j.Delete {
					delete(next.Sites, j.SiteID)
				} else {
					s := next.Sites[j.SiteID]
					s.Status = "applied"
					s.LastError = ""
					next.Sites[j.SiteID] = s
				}
				return nil
			})
		case j.BeforeHash:
			return a.store.Update(func(next *State) error { next.Journal = nil; return nil })
		default:
			return errors.New("Caddy实际配置与待提交记录不一致，请先恢复独占配置，未自动覆盖")
		}
	}
	if st.AppliedHash == "" {
		expected, e := renderConfig(a.runtimeConfig(), st.Applied)
		if e != nil {
			return e
		}
		if actual != configHash(expected) {
			return errors.New("Caddy不是本项目生成的初始配置，请用 render 初始化独立实例")
		}
		return a.store.Update(func(next *State) error { next.AppliedHash = actual; return nil })
	}
	if actual != st.AppliedHash {
		return errors.New("Caddy配置已被外部修改，请先核对，未自动覆盖")
	}
	return nil
}
func (a *App) applyConfig(ctx context.Context, site Site, remove bool) error {
	if e := a.reconcile(ctx); e != nil {
		return e
	}
	st := a.store.Read()
	oldRaw, e := a.caddy.Current(ctx)
	if e != nil {
		return e
	}
	applied := st.Applied
	if remove {
		delete(applied, site.ID)
	} else {
		applied[site.ID] = site
	}
	raw, e := renderConfig(a.runtimeConfig(), applied)
	if e != nil {
		return e
	}
	journal := &Journal{BeforeHash: configHash(oldRaw), AfterHash: configHash(raw), Applied: applied, SiteID: site.ID, Delete: remove}
	if e = a.store.Update(func(next *State) error { next.Journal = journal; return nil }); e != nil {
		return e
	}
	if e = a.caddy.Load(ctx, raw); e != nil {
		reconcileErr := a.reconcile(context.Background())
		if reconcileErr != nil {
			return fmt.Errorf("%s；状态需协调：%s", e, reconcileErr)
		}
		return e
	}
	if e = a.store.Update(func(next *State) error {
		next.Applied = applied
		next.AppliedHash = journal.AfterHash
		next.Journal = nil
		if remove {
			delete(next.Sites, site.ID)
		} else {
			s := next.Sites[site.ID]
			s.Status = "applied"
			s.TLSStatus = "pending"
			s.LastError = ""
			next.Sites[site.ID] = s
		}
		return nil
	}); e != nil {
		if rollbackErr := a.caddy.Load(context.Background(), oldRaw); rollbackErr != nil {
			return errors.New("配置已加载但状态保存失败，且回退未确认；请检查服务日志和磁盘空间")
		}
		return errors.New("状态保存失败，Caddy已回退，请检查磁盘空间")
	}
	return nil
}
