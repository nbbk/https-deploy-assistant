package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"strings"
	"time"
)

// Only invoked before HTTP serving, or by the maintenance CLI under .serve.lock.
// The journal survives both the config-file rename and the SQLite commit.
func (a *App) recoverManagement(ctx context.Context) error {
	j := a.store.Read().ManagementJournal
	if j == nil {
		return nil
	}
	raw, err := a.caddy.Current(ctx)
	if err != nil {
		return err
	}
	var chosen Config
	var hash string
	switch configHash(raw) {
	case j.BeforeHash:
		chosen, hash = j.Before, j.BeforeHash
	case j.AfterHash:
		chosen, hash = j.After, j.AfterHash
	default:
		return errors.New("Caddy实际配置与管理域名记录不一致，未自动覆盖")
	}
	if err = validateConfig(chosen); err != nil {
		return err
	}
	b, err := json.MarshalIndent(chosen, "", "  ")
	if err != nil {
		return err
	}
	if err = atomicFile(filepath.Join(a.dir, "config.json"), b, 0600); err != nil {
		return err
	}
	// Even if the final DB commit fails, subsequent serving uses the disk config.
	a.cfg = chosen
	return a.store.Update(func(st *State) error { st.AppliedHash = hash; st.ManagementJournal = nil; return nil })
}
func managementDomainAvailable(domain string, cfg Config, st State) error {
	if err := validDomain(domain, cfg.InternalTLS); err != nil {
		return err
	}
	nextCfg := cfg
	nextCfg.ManagementDomain = domain
	for _, sites := range []map[string]Site{st.Sites, st.Applied} {
		for _, s := range sites {
			for _, d := range s.Domains {
				if d == domain {
					return fmt.Errorf("域名 %s 已被业务站点占用（含未应用或暂停站点）", domain)
				}
			}
			if err := validateUpstream(s.Upstream, s, nextCfg, st); err != nil {
				return fmt.Errorf("新管理域名与业务上游配置冲突：%w", err)
			}
			for _, route := range s.Routes {
				if err := validateUpstream(route.Upstream, s, nextCfg, st); err != nil {
					return fmt.Errorf("新管理域名与业务路径上游配置冲突：%w", err)
				}
			}
		}
	}
	return nil
}
func (a *App) setManagementDomain(ctx context.Context, domain string) error {
	if err := a.recoverManagement(ctx); err != nil {
		return err
	}
	if err := a.reconcile(ctx); err != nil {
		return err
	}
	st := a.store.Read()
	if err := managementDomainAvailable(domain, a.cfg, st); err != nil {
		return err
	}
	if domain == a.cfg.ManagementDomain {
		return nil
	}
	before := a.runtimeConfig()
	after := before
	after.ManagementDomain = domain
	raw, err := renderConfig(after, st.Applied)
	if err != nil {
		return err
	}
	current, err := a.caddy.Current(ctx)
	if err != nil {
		return err
	}
	if configHash(current) != st.AppliedHash {
		return errors.New("Caddy配置在检查后发生变化，未覆盖")
	}
	j := &ManagementJournal{Before: before, After: after, BeforeHash: st.AppliedHash, AfterHash: configHash(raw)}
	if err = a.store.Update(func(next *State) error { next.ManagementJournal = j; return nil }); err != nil {
		return err
	}
	loadErr := a.caddy.Load(ctx, raw)
	// A timeout does not imply failure. Read the live configuration with a fresh deadline.
	confirm, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	if err = a.recoverManagement(confirm); err != nil {
		return fmt.Errorf("应用结果待协调，记录已保留；SSH入口保留：%w", err)
	}
	if a.cfg.ManagementDomain != domain {
		if loadErr != nil {
			return loadErr
		}
		return errors.New("Caddy尚未采用新配置，原管理域名保留")
	}
	return nil
}
func managementDNSMatch(ips []net.IPAddr, local []net.Addr) bool {
	if len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		matched := false
		for _, addr := range local {
			host, _, err := net.ParseCIDR(addr.String())
			if err == nil && publicIP(host) && host.Equal(ip.IP) {
				matched = true
			}
		}
		if !matched {
			return false
		}
	}
	return true
}
func (a *App) managementDomain(input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	fmt.Fprintf(output, "当前管理域名：%s\n", a.cfg.ManagementDomain)
	fmt.Fprintln(output, "请输入管理域名（直接回车保留当前值；未设置时取消）：")
	line, err := reader.ReadString('\n')
	if err != nil && len(line) == 0 {
		return nil
	}
	domain := strings.TrimSpace(line)
	if domain == "" {
		fmt.Fprintln(output, "设置未改变。")
		return nil
	}
	if err = managementDomainAvailable(domain, a.cfg, a.store.Read()); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	ips, dnsErr := net.DefaultResolver.LookupIPAddr(ctx, domain)
	cancel()
	for _, ip := range ips {
		kind := "AAAA"
		if ip.IP.To4() != nil {
			kind = "A"
		}
		fmt.Fprintf(output, "%s：%s\n", kind, ip.IP.String())
	}
	local, _ := net.InterfaceAddrs()
	if dnsErr == nil && managementDNSMatch(ips, local) {
		fmt.Fprintln(output, "全部DNS地址与本机公网网卡匹配。")
	} else {
		fmt.Fprintln(output, "DNS未解析、存在不匹配或无法确认本机公网地址；NAT/代理场景请核对公网映射。")
	}
	fmt.Fprintln(output, "此检查没有实测公网80/443可达性。确认DNS指向本机或正确映射后，输入 yes 应用（其他输入取消）：")
	line, _ = reader.ReadString('\n')
	if strings.TrimSpace(line) != "yes" {
		fmt.Fprintln(output, "已取消。")
		return nil
	}
	ctx, cancel = context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	if err = a.setManagementDomain(ctx, domain); err != nil {
		return err
	}
	address := domain
	if a.cfg.HTTPSPort != 443 {
		address = net.JoinHostPort(domain, fmt.Sprint(a.cfg.HTTPSPort))
	}
	fmt.Fprintf(output, "管理域名配置已应用：https://%s；证书状态独立检查中。\n", address)
	a.managementCertificate(output)
	fmt.Fprintf(output, "SSH隧道入口仍保留：http://%s；Caddy继续自动申请和续期。\n", a.cfg.Listen)
	return nil
}
func (a *App) managementCertificate(output io.Writer) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	certs := a.probeCertificatesAt(ctx, Site{Domains: []string{a.cfg.ManagementDomain}}, net.JoinHostPort("127.0.0.1", fmt.Sprint(a.cfg.HTTPSPort)))
	for _, cert := range certs {
		if cert.Status == "ready" || cert.Status == "expiring" {
			fmt.Fprintf(output, "本机Caddy当前提供的证书：%s；%s\n", cert.Status, cert.Message)
		} else {
			fmt.Fprintf(output, "证书尚未确认就绪（%s）：%s；配置应用不代表证书签发成功。\n", cert.Status, cert.Message)
		}
	}
}
