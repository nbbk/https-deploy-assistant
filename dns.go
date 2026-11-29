package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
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

type DNSRecord struct {
	ID      string         `json:"id"`
	Name    string         `json:"name"`
	Type    string         `json:"type"`
	Content string         `json:"content"`
	Proxied bool           `json:"proxied"`
	TTL     int            `json:"ttl"`
	Meta    map[string]any `json:"metadata,omitempty"`
}
type DNSClient struct {
	HTTP          *http.Client
	CloudflareURL string
	AliURL        string
}

func newDNSClient() *DNSClient {
	return &DNSClient{HTTP: &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, CloudflareURL: "https://api.cloudflare.com/client/v4", AliURL: "https://alidns.aliyuncs.com"}
}
func (d *DNSClient) cf(ctx context.Context, method, path, token string, payload any, out any) error {
	var body io.Reader
	if payload != nil {
		b, e := json.Marshal(payload)
		if e != nil {
			return e
		}
		body = strings.NewReader(string(b))
	}
	req, e := http.NewRequestWithContext(ctx, method, d.CloudflareURL+path, body)
	if e != nil {
		return e
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, e := d.HTTP.Do(req)
	if e != nil {
		return errors.New("Cloudflare 连接失败，请检查服务器网络")
	}
	defer res.Body.Close()
	var reply struct {
		Success    bool            `json:"success"`
		Result     json.RawMessage `json:"result"`
		ResultInfo struct {
			TotalPages int `json:"total_pages"`
		} `json:"result_info"`
	}
	if e = json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(&reply); e != nil {
		return errors.New("Cloudflare 返回无效响应")
	}
	if res.StatusCode >= 300 || !reply.Success {
		return fmt.Errorf("Cloudflare 请求未成功（HTTP %d），请检查令牌权限与区域配置", res.StatusCode)
	}
	if reply.ResultInfo.TotalPages > 1 {
		return errors.New("该精确域名返回过多DNS记录，请先整理冲突记录")
	}
	if out != nil {
		return json.Unmarshal(reply.Result, out)
	}
	return nil
}
func rpcEscape(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }
func (d *DNSClient) ali(ctx context.Context, action string, cred map[string]string, params map[string]string, out any) error {
	values := url.Values{}
	for k, v := range params {
		values.Set(k, v)
	}
	values.Set("Action", action)
	values.Set("Format", "JSON")
	values.Set("Version", "2015-01-09")
	values.Set("AccessKeyId", cred["accessKeyId"])
	values.Set("SignatureMethod", "HMAC-SHA1")
	values.Set("SignatureVersion", "1.0")
	values.Set("SignatureNonce", randomID())
	values.Set("Timestamp", time.Now().UTC().Format("2006-01-02T15:04:05Z"))
	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := []string{}
	for _, k := range keys {
		parts = append(parts, rpcEscape(k)+"="+rpcEscape(values.Get(k)))
	}
	mac := hmac.New(sha1.New, []byte(cred["accessKeySecret"]+"&"))
	_, _ = mac.Write([]byte("POST&%2F&" + rpcEscape(strings.Join(parts, "&"))))
	values.Set("Signature", base64.StdEncoding.EncodeToString(mac.Sum(nil)))
	req, e := http.NewRequestWithContext(ctx, "POST", d.AliURL, strings.NewReader(values.Encode()))
	if e != nil {
		return e
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, e := d.HTTP.Do(req)
	if e != nil {
		return errors.New("阿里云DNS连接失败，请检查服务器网络")
	}
	defer res.Body.Close()
	b, e := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if e != nil {
		return e
	}
	var fail struct {
		Code string `json:"Code"`
	}
	if e = json.Unmarshal(b, &fail); e != nil {
		return errors.New("阿里云DNS返回无效响应")
	}
	if res.StatusCode >= 300 || fail.Code != "" {
		return fmt.Errorf("阿里云DNS请求未成功（HTTP %d），请检查AccessKey权限、区域和服务器时间", res.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}
func (d *DNSClient) ResolveZone(ctx context.Context, p Provider, cred map[string]string) (Provider, error) {
	if p.Type != "cloudflare" && p.Type != "alidns" {
		return d.extraZone(ctx, p, cred)
	}
	if p.Type == "cloudflare" {
		var zones []struct{ ID, Name string }
		path := "/zones?name=" + url.QueryEscape(p.Zone) + "&per_page=50"
		if p.ZoneID != "" {
			var z struct{ ID, Name string }
			if e := d.cf(ctx, "GET", "/zones/"+url.PathEscape(p.ZoneID), cred["apiToken"], nil, &z); e != nil {
				return p, e
			}
			zones = append(zones, z)
		} else {
			if e := d.cf(ctx, "GET", path, cred["apiToken"], nil, &zones); e != nil {
				return p, e
			}
		}
		for _, z := range zones {
			if z.Name == p.Zone && z.ID != "" {
				p.ZoneID = z.ID
				return p, nil
			}
		}
		return p, errors.New("令牌未授权指定的 Cloudflare 区域")
	}
	var result struct{ DomainName string }
	if e := d.ali(ctx, "DescribeDomainInfo", cred, map[string]string{"DomainName": p.Zone}, &result); e != nil {
		return p, e
	}
	if result.DomainName != p.Zone {
		return p, errors.New("阿里云返回的域名区域不匹配")
	}
	return p, nil
}
func (d *DNSClient) List(ctx context.Context, p Provider, cred map[string]string, name string) ([]DNSRecord, error) {
	if p.Type != "cloudflare" && p.Type != "alidns" {
		return d.extraList(ctx, p, cred, name)
	}
	if p.Type == "cloudflare" {
		var raw []map[string]any
		e := d.cf(ctx, "GET", "/zones/"+url.PathEscape(p.ZoneID)+"/dns_records?name="+url.QueryEscape(name)+"&per_page=100", cred["apiToken"], nil, &raw)
		records := []DNSRecord{}
		for _, v := range raw {
			b, _ := json.Marshal(v)
			var rec DNSRecord
			_ = json.Unmarshal(b, &rec)
			rec.Meta = selectMetadata(v, "comment", "tags", "settings")
			records = append(records, rec)
		}
		return records, e
	}
	var result struct {
		TotalCount    int
		DomainRecords struct {
			Record []struct {
				RecordID                    string `json:"RecordId"`
				RR, DomainName, Type, Value string
				TTL                         int
				Line                        string
				Status                      string
				Weight                      int
			}
		}
	}
	e := d.ali(ctx, "DescribeSubDomainRecords", cred, map[string]string{"SubDomain": name, "PageSize": "500"}, &result)
	if e != nil {
		return nil, e
	}
	if result.TotalCount > 500 {
		return nil, errors.New("该域名记录过多，请先整理")
	}
	out := []DNSRecord{}
	for _, r := range result.DomainRecords.Record {
		domain := r.DomainName
		if r.RR != "@" {
			domain = r.RR + "." + domain
		}
		if domain == name {
			out = append(out, DNSRecord{ID: r.RecordID, Name: domain, Type: r.Type, Content: r.Value, TTL: r.TTL, Meta: map[string]any{"Line": r.Line, "Status": r.Status, "Weight": r.Weight}})
		}
	}
	return out, nil
}
func (d *DNSClient) Write(ctx context.Context, p Provider, cred map[string]string, name, typ, value, id string) (string, error) {
	if p.Type != "cloudflare" && p.Type != "alidns" {
		return d.extraWrite(ctx, p, cred, name, typ, value, id)
	}
	if p.Type == "cloudflare" {
		method, path := "POST", "/zones/"+url.PathEscape(p.ZoneID)+"/dns_records"
		if id != "" {
			method = "PUT"
			path += "/" + url.PathEscape(id)
		}
		var rec DNSRecord
		e := d.cf(ctx, method, path, cred["apiToken"], map[string]any{"type": typ, "name": name, "content": value, "ttl": 300, "proxied": false}, &rec)
		if e == nil && (rec.ID == "" || rec.Name != name || rec.Type != typ || !sameRecordValue(typ, rec.Content, value)) {
			return "", errors.New("DNS写入结果与请求不一致，请核对云控制台")
		}
		return rec.ID, e
	}
	rr := strings.TrimSuffix(name, "."+p.Zone)
	if name == p.Zone {
		rr = "@"
	}
	params := map[string]string{"RR": rr, "Type": typ, "Value": value, "TTL": "600"}
	action := "AddDomainRecord"
	if id == "" {
		params["DomainName"] = p.Zone
	} else {
		action = "UpdateDomainRecord"
		params["RecordId"] = id
	}
	var result struct {
		RecordID string `json:"RecordId"`
	}
	e := d.ali(ctx, action, cred, params, &result)
	if e == nil && result.RecordID == "" {
		return "", errors.New("DNS写入没有返回记录编号，请核对云控制台")
	}
	return result.RecordID, e
}
func (d *DNSClient) Remove(ctx context.Context, p Provider, cred map[string]string, id string) error {
	if p.Type != "cloudflare" && p.Type != "alidns" {
		return d.extraRemove(ctx, p, cred, id)
	}
	if p.Type == "cloudflare" {
		return d.cf(ctx, "DELETE", "/zones/"+url.PathEscape(p.ZoneID)+"/dns_records/"+url.PathEscape(id), cred["apiToken"], nil, nil)
	}
	return d.ali(ctx, "DeleteDomainRecord", cred, map[string]string{"RecordId": id}, nil)
}
func validateCredentials(kind string, c map[string]string) error {
	if kind == "cloudflare" {
		if len(c["apiToken"]) < 10 {
			return errors.New("请输入Cloudflare API Token")
		}
	} else if kind == "alidns" {
		if c["accessKeyId"] == "" || c["accessKeySecret"] == "" {
			return errors.New("请输入阿里云AccessKey ID和Secret")
		}
	} else {
		if e := extraCredentials(kind, c); e != nil {
			return e
		}
	}
	for _, v := range c {
		if len(v) > 4096 || strings.ContainsAny(v, "\r\n") {
			return errors.New("凭据格式无效")
		}
	}
	return nil
}
func (a *App) syncDNS(ctx context.Context, s Site) (Site, error) {
	s.IPv4 = canonicalIP(s.IPv4)
	s.IPv6 = canonicalIP(s.IPv6)
	if s.ProviderID == "" || !s.Enabled {
		return s, nil
	}
	st := a.store.Read()
	p, ok := st.Providers[s.ProviderID]
	if !ok {
		return s, errors.New("DNS连接已不存在")
	}
	cred, e := a.store.Decrypt(p.Encrypted)
	if e != nil {
		return s, e
	}
	p, e = a.dns.ResolveZone(ctx, p, cred)
	if e != nil {
		return s, e
	}
	for _, domain := range s.Domains {
		records, e := a.dns.List(ctx, p, cred, domain)
		if e != nil {
			return s, e
		}
		owned := map[string]RecordRef{}
		for _, r := range s.Records {
			if r.Domain == domain && r.ProviderID == p.ID {
				owned[r.ID] = r
			}
		}
		// Fail before writing either family if any pre-existing traffic record is not ours.
		for _, r := range records {
			if r.Name != domain {
				return s, errors.New("DNS返回跨域记录，操作已中止")
			}
			if r.Type == "CNAME" {
				return s, fmt.Errorf("%s 存在CNAME，请先在DNS控制台处理", domain)
			}
			if r.Type == "A" || r.Type == "AAAA" {
				o, ours := owned[r.ID]
				if !ours || o.Type != r.Type || !sameRecordValue(r.Type, o.Value, r.Content) || r.Proxied {
					return s, fmt.Errorf("%s 存在外部或已改动的 %s 记录，请核对后使用手动DNS模式", domain, r.Type)
				}
			}
		}
		for _, typ := range []string{"A", "AAAA"} {
			value := s.IPv4
			if typ == "AAAA" {
				value = s.IPv6
			}
			matches := []DNSRecord{}
			for _, r := range records {
				if r.Type == typ {
					matches = append(matches, r)
				}
			}
			if len(matches) > 1 {
				return s, errors.New("同名同类型DNS记录超过一条，请先整理")
			}
			id := ""
			if len(matches) == 1 {
				id = matches[0].ID
			}
			if value == "" {
				if id != "" {
					if e = a.dns.Remove(ctx, p, cred, id); e != nil {
						return s, e
					}
					s.Records = filterRefs(s.Records, domain, typ)
				}
				if e = a.persistRecords(s); e != nil {
					return s, e
				}
				continue
			}
			if len(matches) == 1 && sameRecordValue(typ, matches[0].Content, value) {
				continue
			}
			id, e = a.dns.Write(ctx, p, cred, domain, typ, value, id)
			if e != nil {
				return s, e
			}
			s.Records = filterRefs(s.Records, domain, typ)
			s.Records = append(s.Records, RecordRef{ID: id, ProviderID: p.ID, Domain: domain, Type: typ, Value: value})
			if e = a.persistRecords(s); e != nil {
				return s, errors.New("DNS已更新但本机记录失败，请到云控制台核对，勿重复创建")
			}
		}
	}
	return s, nil
}
func filterRefs(refs []RecordRef, domain, typ string) []RecordRef {
	out := []RecordRef{}
	for _, r := range refs {
		if r.Domain != domain || r.Type != typ {
			out = append(out, r)
		}
	}
	return out
}
func (a *App) persistRecords(s Site) error {
	return a.store.Update(func(st *State) error {
		current := st.Sites[s.ID]
		current.Records = s.Records
		st.Sites[s.ID] = current
		return nil
	})
}

func canonicalIP(v string) string {
	if ip := net.ParseIP(v); ip != nil {
		return ip.String()
	}
	return v
}
func sameRecordValue(typ, a, b string) bool {
	if typ == "A" || typ == "AAAA" {
		x, y := net.ParseIP(a), net.ParseIP(b)
		return x != nil && y != nil && x.Equal(y)
	}
	return a == b
}
