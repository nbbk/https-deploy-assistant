package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const Version = "0.3.2"
const backupFormat = "https-assistant-gateway-v1"

type Config struct {
	Listen           string `json:"listen"`
	ManagementDomain string `json:"managementDomain"`
	CaddyAdmin       string `json:"caddyAdmin"`
	CaddyData        string `json:"caddyData"`
	ACMEEmail        string `json:"acmeEmail"`
	HTTPPort         int    `json:"httpPort"`
	HTTPSPort        int    `json:"httpsPort"`
	InternalTLS      bool   `json:"internalTLS"`
}
type Provider struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Type           string `json:"type"`
	Zone           string `json:"zone"`
	ZoneID         string `json:"zoneId,omitempty"`
	Encrypted      string `json:"encrypted,omitempty"`
	HasCredentials bool   `json:"hasCredentials"`
	UpdatedAt      string `json:"updatedAt"`
}
type RecordRef struct {
	ID         string `json:"id"`
	ProviderID string `json:"providerId"`
	Domain     string `json:"domain"`
	Type       string `json:"type"`
	Value      string `json:"value"`
}
type PathRoute struct {
	ID          string `json:"id"`
	PathPrefix  string `json:"pathPrefix"`
	Upstream    string `json:"upstream"`
	Enabled     bool   `json:"enabled"`
	StripPrefix bool   `json:"stripPrefix"`
}
type Certificate struct {
	Active               bool    `json:"active"`
	Draft                bool    `json:"draft"`
	ManualRenewSupported bool    `json:"manualRenewSupported"`
	Reason               string  `json:"reason"`
	SiteID               string  `json:"siteId"`
	Domain               string  `json:"domain"`
	Status               string  `json:"status"`
	ExpiresAt            *string `json:"expiresAt"`
	DaysRemaining        *int    `json:"daysRemaining"`
	CheckedAt            string  `json:"checkedAt"`
	Issuer               string  `json:"issuer,omitempty"`
	Message              string  `json:"message"`
}
type Site struct {
	ID           string        `json:"id"`
	Routes       []PathRoute   `json:"routes,omitempty"`
	Certificates []Certificate `json:"certificates,omitempty"`
	Migration    *DNSMigration `json:"migration,omitempty"`
	Name         string        `json:"name"`
	Domains      []string      `json:"domains"`
	Template     string        `json:"template"`
	Upstream     string        `json:"upstream"`
	ProviderID   string        `json:"providerId"`
	IPv4         string        `json:"ipv4"`
	IPv6         string        `json:"ipv6"`
	Enabled      bool          `json:"enabled"`
	Streaming    bool          `json:"streaming"`
	Status       string        `json:"status"`
	LastError    string        `json:"lastError"`
	TLSStatus    string        `json:"tlsStatus"`
	UpdatedAt    string        `json:"updatedAt"`
	Records      []RecordRef   `json:"records,omitempty"`
}
type Job struct {
	ID         string `json:"id"`
	SiteID     string `json:"siteId"`
	State      string `json:"state"`
	Stage      string `json:"stage"`
	Message    string `json:"message"`
	CreatedAt  string `json:"createdAt"`
	FinishedAt string `json:"finishedAt,omitempty"`
}
type Journal struct {
	BeforeHash string          `json:"beforeHash"`
	AfterHash  string          `json:"afterHash"`
	Applied    map[string]Site `json:"applied"`
	SiteID     string          `json:"siteId"`
	Delete     bool            `json:"delete"`
}
type ManagementJournal struct {
	Before     Config `json:"before"`
	After      Config `json:"after"`
	BeforeHash string `json:"beforeHash"`
	AfterHash  string `json:"afterHash"`
}
type State struct {
	ManagementJournal *ManagementJournal       `json:"managementJournal,omitempty"`
	CaddyData         string                   `json:"caddyData,omitempty"`
	Storage           map[string]StorageTarget `json:"storage,omitempty"`
	Schedule          BackupPlan               `json:"schedule"`
	Schema            int                      `json:"schema"`
	Username          string                   `json:"username"`
	PasswordHash      string                   `json:"passwordHash"`
	Providers         map[string]Provider      `json:"providers"`
	Sites             map[string]Site          `json:"sites"`
	Applied           map[string]Site          `json:"applied"`
	Jobs              []Job                    `json:"jobs"`
	AppliedHash       string                   `json:"appliedHash"`
	Journal           *Journal                 `json:"journal,omitempty"`
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }
func readConfig(dir string) (Config, error) {
	var c Config
	b, e := os.ReadFile(filepath.Join(dir, "config.json"))
	if e != nil {
		return c, e
	}
	e = json.Unmarshal(b, &c)
	if e != nil {
		return c, e
	}
	return c, validateConfig(c)
}
func validateConfig(c Config) error {
	host, port, e := net.SplitHostPort(c.Listen)
	if e != nil || port == "" || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		return errors.New("管理监听必须为 loopback IP:端口")
	}
	if c.ManagementDomain != "" {
		if e = validDomain(c.ManagementDomain, c.InternalTLS); e != nil {
			return e
		}
	}
	if c.HTTPPort < 1 || c.HTTPPort > 65535 || c.HTTPSPort < 1 || c.HTTPSPort > 65535 || c.HTTPPort == c.HTTPSPort {
		return errors.New("HTTP/HTTPS 端口无效")
	}
	if strings.HasPrefix(c.CaddyAdmin, "unix//") {
		if !filepath.IsAbs(strings.TrimPrefix(c.CaddyAdmin, "unix/")) {
			return errors.New("Caddy socket 必须为绝对路径")
		}
	} else {
		u, e := url.Parse(c.CaddyAdmin)
		if e != nil || u.Scheme != "http" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Port() == "" || net.ParseIP(u.Hostname()) == nil || !net.ParseIP(u.Hostname()).IsLoopback() {
			return errors.New("Caddy 管理接口必须是本机 HTTP 或 Unix socket")
		}
	}
	if !filepath.IsAbs(c.CaddyData) {
		return errors.New("Caddy 数据目录必须为绝对路径")
	}
	return nil
}

var domainPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

func validDomain(d string, local bool) error {
	if len(d) > 253 || d != strings.ToLower(d) || !domainPattern.MatchString(d) || net.ParseIP(d) != nil {
		return errors.New("请输入有效小写域名（国际化域名请用 punycode，不支持通配符）")
	}
	if !local && (strings.HasSuffix(d, ".localhost") || strings.HasSuffix(d, ".local")) {
		return errors.New("公共证书需要公网域名")
	}
	return nil
}
func validateSite(s Site, c Config, st State) error {
	if strings.TrimSpace(s.Name) == "" || len(s.Name) > 100 {
		return errors.New("站点名称必填，最多100字符")
	}
	if len(s.Domains) < 1 || len(s.Domains) > 10 {
		return errors.New("每站点需要1至10个域名")
	}
	seen := map[string]bool{}
	for _, d := range s.Domains {
		if e := validDomain(d, c.InternalTLS); e != nil {
			return e
		}
		if d == c.ManagementDomain {
			return errors.New("站点不能占用管理域名")
		}
		if seen[d] {
			return errors.New("域名重复")
		}
		seen[d] = true
		reserved := map[string]Site{}
		for id, other := range st.Applied {
			reserved[id+"/applied"] = other
		}
		for id, other := range st.Sites {
			reserved[id+"/draft"] = other
		}
		for _, other := range reserved {
			id := other.ID
			if id == s.ID {
				continue
			}
			for _, od := range other.Domains {
				if od == d {
					return fmt.Errorf("域名 %s 已属于其他站点", d)
				}
			}
		}
	}
	if s.Template != "generic" && s.Template != "yoga" {
		return errors.New("未知站点模板")
	}
	if e := validateUpstream(s.Upstream, s, c, st); e != nil {
		return e
	}
	if len(s.Routes) > 32 {
		return errors.New("每站点最多32条路径规则")
	}
	seenRoutes := map[string]bool{}
	for _, rule := range s.Routes {
		if rule.PathPrefix != "/" && (!strings.HasPrefix(rule.PathPrefix, "/") || strings.HasSuffix(rule.PathPrefix, "/") || strings.Contains(rule.PathPrefix, "//")) {
			return errors.New("路径前缀须以/开头且不以/结尾")
		}
		if strings.ContainsAny(rule.PathPrefix, "?#%\\*{} \r\n") || strings.Contains(rule.PathPrefix, "/.") {
			return errors.New("路径前缀不能含通配符、转义或相对路径")
		}
		if rule.ID == "" || seenRoutes[rule.ID] {
			return errors.New("路径规则编号缺失或重复")
		}
		seenRoutes[rule.ID] = true
		if e := validateUpstream(rule.Upstream, s, c, st); e != nil {
			return e
		}
	}
	if s.ProviderID != "" {
		p, ok := st.Providers[s.ProviderID]
		if !ok {
			return errors.New("DNS连接不存在")
		}
		for _, d := range s.Domains {
			if d != p.Zone && !strings.HasSuffix(d, "."+p.Zone) {
				return errors.New("域名不在 DNS 连接授权区域内")
			}
		}
		if s.IPv4 == "" && s.IPv6 == "" {
			return errors.New("自动 DNS 至少需要一个公网 IP")
		}
	}
	if s.IPv4 != "" {
		ip := net.ParseIP(s.IPv4)
		if ip == nil || ip.To4() == nil || !publicIP(ip) {
			return errors.New("IPv4 必须为公网 IPv4 地址")
		}
	}
	if s.IPv6 != "" {
		ip := net.ParseIP(s.IPv6)
		if ip == nil || ip.To4() != nil || !publicIP(ip) {
			return errors.New("IPv6 必须为公网 IPv6 地址")
		}
	}
	return nil
}
func publicIP(ip net.IP) bool {
	return !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsUnspecified() && !ip.IsMulticast() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast()
}

func validateUpstream(upstream string, s Site, c Config, st State) error {
	u, e := url.Parse(upstream)
	if e != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || strings.ContainsAny(upstream, "\r\n{} ") {
		return errors.New("上游仅支持无路径、无账号的 http(s)://主机:端口")
	}
	// Never expose this console or Caddy's control endpoint as an ordinary business site.
	upPort := u.Port()
	if upPort == "" {
		if u.Scheme == "http" {
			upPort = "80"
		} else {
			upPort = "443"
		}
	}
	portNumber, portErr := strconv.Atoi(upPort)
	if portErr != nil || portNumber < 1 || portNumber > 65535 {
		return errors.New("上游端口应为1至65535")
	}
	upPort = strconv.Itoa(portNumber)
	if portNumber == c.HTTPPort || portNumber == c.HTTPSPort {
		host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
		isGateway := host == "localhost"
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			isGateway = true
		}
		domains := append([]string{c.ManagementDomain}, s.Domains...)
		for _, other := range st.Sites {
			domains = append(domains, other.Domains...)
		}
		for _, other := range st.Applied {
			domains = append(domains, other.Domains...)
		}
		for _, domain := range domains {
			if domain != "" && host == domain {
				isGateway = true
			}
		}
		if isGateway {
			return errors.New("上游不能指向本网关HTTP/HTTPS入口，请填写业务服务的实际监听地址和端口")
		}
	}
	_, managePort, _ := net.SplitHostPort(c.Listen)
	adminURL, _ := url.Parse(c.CaddyAdmin)
	if upPort == managePort || (adminURL != nil && upPort == adminURL.Port()) {
		return errors.New("上游不能指向管理端口")
	}
	return nil
}
