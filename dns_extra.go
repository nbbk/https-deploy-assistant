package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var extraFields = map[string][]string{"dnspod": {"secretId", "secretKey"}, "huaweicloud": {"accessKeyId", "secretAccessKey"}, "volcengine": {"accessKeyId", "secretAccessKey"}, "route53": {"accessKeyId", "secretAccessKey"}, "digitalocean": {"apiToken"}, "hetzner": {"apiToken"}, "porkbun": {"apiKey", "secretApiKey"}, "godaddy": {"apiKey", "apiSecret"}}

func extraCredentials(k string, c map[string]string) error {
	fields, ok := extraFields[k]
	if !ok {
		return errors.New("未知DNS服务商")
	}
	for _, f := range fields {
		if strings.TrimSpace(c[f]) == "" {
			return fmt.Errorf("请填写 %s", f)
		}
	}
	return nil
}
func ds(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}
func dm(v any) map[string]any { m, _ := v.(map[string]any); return m }
func da(v any) []any          { a, _ := v.([]any); return a }
func relativeDNS(n, z string) string {
	if n == z {
		return "@"
	}
	return strings.TrimSuffix(n, "."+z)
}
func absoluteDNS(n, z string) string {
	n = strings.TrimSuffix(n, ".")
	if n == "" || n == "@" {
		return z
	}
	if n == z || strings.HasSuffix(n, "."+z) {
		return n
	}
	return n + "." + z
}
func dh(b []byte) string { v := sha256.Sum256(b); return hex.EncodeToString(v[:]) }
func hm(k []byte, s string) []byte {
	m := hmac.New(sha256.New, k)
	m.Write([]byte(s))
	return m.Sum(nil)
}
func (d *DNSClient) extraRequest(ctx context.Context, p Provider, c map[string]string, method, path string, payload any) (any, error) {
	base := map[string]string{"digitalocean": "https://api.digitalocean.com/v2", "hetzner": "https://api.hetzner.cloud/v1", "porkbun": "https://api.porkbun.com/api/json/v3", "godaddy": "https://api.godaddy.com/v1", "dnspod": "https://dnspod.tencentcloudapi.com", "huaweicloud": "https://dns.myhuaweicloud.com", "volcengine": "https://dns.volcengineapi.com"}[p.Type]
	if base == "" {
		return nil, errors.New("未知DNS协议")
	}
	if p.Type == "porkbun" {
		m := dm(payload)
		if m == nil {
			m = map[string]any{}
		}
		m["apikey"] = c["apiKey"]
		m["secretapikey"] = c["secretApiKey"]
		payload = m
	}
	var b []byte
	if payload != nil {
		b, _ = json.Marshal(payload)
	}
	req, e := http.NewRequestWithContext(ctx, method, base+path, strings.NewReader(string(b)))
	if e != nil {
		return nil, e
	}
	req.Header.Set("Content-Type", "application/json")
	switch p.Type {
	case "digitalocean", "hetzner":
		req.Header.Set("Authorization", "Bearer "+c["apiToken"])
	case "godaddy":
		req.Header.Set("Authorization", "sso-key "+c["apiKey"]+":"+c["apiSecret"])
	case "dnspod":
		action := strings.TrimPrefix(path, "/")
		req.URL.Path = "/"
		ts := time.Now().UTC()
		stamp := strconv.FormatInt(ts.Unix(), 10)
		date := ts.Format("2006-01-02")
		headers := "content-type;host"
		canonical := "POST\n/\n\ncontent-type:application/json\nhost:" + req.URL.Host + "\n\n" + headers + "\n" + dh(b)
		scope := date + "/dnspod/tc3_request"
		key := hm(hm(hm([]byte("TC3"+c["secretKey"]), date), "dnspod"), "tc3_request")
		sig := hex.EncodeToString(hm(key, "TC3-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+dh([]byte(canonical))))
		req.Header.Set("Authorization", "TC3-HMAC-SHA256 Credential="+c["secretId"]+"/"+scope+", SignedHeaders="+headers+", Signature="+sig)
		req.Header.Set("X-TC-Action", action)
		req.Header.Set("X-TC-Version", "2021-03-23")
		req.Header.Set("X-TC-Timestamp", stamp)
	case "huaweicloud":
		stamp := time.Now().UTC().Format("20060102T150405Z")
		req.Header.Set("X-Sdk-Date", stamp)
		headers := "host;x-sdk-date"
		uri := req.URL.EscapedPath()
		if !strings.HasSuffix(uri, "/") {
			uri += "/"
		}
		canonical := method + "\n" + uri + "\n" + req.URL.Query().Encode() + "\nhost:" + req.URL.Host + "\nx-sdk-date:" + stamp + "\n\n" + headers + "\n" + dh(b)
		sig := hex.EncodeToString(hm([]byte(c["secretAccessKey"]), "SDK-HMAC-SHA256\n"+stamp+"\n"+dh([]byte(canonical))))
		req.Header.Set("Authorization", "SDK-HMAC-SHA256 Access="+c["accessKeyId"]+", SignedHeaders="+headers+", Signature="+sig)
	case "volcengine":
		stamp := time.Now().UTC().Format("20060102T150405Z")
		date := stamp[:8]
		headers := "host;x-content-sha256;x-date"
		req.Header.Set("X-Date", stamp)
		req.Header.Set("X-Content-Sha256", dh(b))
		canonical := method + "\n/\n" + req.URL.Query().Encode() + "\nhost:" + req.URL.Host + "\nx-content-sha256:" + dh(b) + "\nx-date:" + stamp + "\n\n" + headers + "\n" + dh(b)
		scope := date + "/cn-beijing/dns/request"
		key := hm(hm(hm(hm([]byte(c["secretAccessKey"]), date), "cn-beijing"), "dns"), "request")
		sig := hex.EncodeToString(hm(key, "HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+dh([]byte(canonical))))
		req.Header.Set("Authorization", "HMAC-SHA256 Credential="+c["accessKeyId"]+"/"+scope+", SignedHeaders="+headers+", Signature="+sig)
	}
	res, e := d.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("%s DNS网络请求失败", p.Type)
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return nil, fmt.Errorf("%s DNS请求失败 HTTP %d；检查权限和区域", p.Type, res.StatusCode)
	}
	raw, e := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if e != nil {
		return nil, e
	}
	if len(raw) == 0 {
		return map[string]any{}, nil
	}
	var out any
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if e = dec.Decode(&out); e != nil {
		return nil, errors.New("DNS响应无效")
	}
	m := dm(out)
	if p.Type == "dnspod" {
		m = dm(m["Response"])
		if m["Error"] != nil {
			return nil, errors.New("DNSPod请求失败，请检查权限、参数和服务器时间")
		}
		return m, nil
	}
	if p.Type == "volcengine" {
		if dm(m["ResponseMetadata"])["Error"] != nil {
			return nil, errors.New("火山DNS请求失败，请检查权限和参数")
		}
		return m["Result"], nil
	}
	if p.Type == "porkbun" && m["status"] != "SUCCESS" {
		return nil, errors.New("Porkbun请求失败，请检查密钥及域名API开关")
	}
	if m["error"] != nil || m["error_code"] != nil {
		return nil, errors.New("DNS返回错误，请核对权限和区域")
	}
	return out, nil
}
func (d *DNSClient) extraZone(ctx context.Context, p Provider, c map[string]string) (Provider, error) {
	if p.Type == "route53" {
		return d.awsZone(ctx, p, c)
	}
	path := ""
	method := "GET"
	var body any
	switch p.Type {
	case "digitalocean":
		path = "/domains/" + url.PathEscape(p.Zone)
	case "hetzner":
		path = "/zones?name=" + url.QueryEscape(p.Zone)
	case "godaddy":
		path = "/domains/" + url.PathEscape(p.Zone)
	case "porkbun":
		method = "POST"
		path = "/dns/retrieve/" + url.PathEscape(p.Zone)
	case "dnspod":
		method = "POST"
		path = "/DescribeDomain"
		body = map[string]any{"Domain": p.Zone}
	case "huaweicloud":
		if p.ZoneID == "" {
			return p, errors.New("请输入公网Zone ID")
		}
		path = "/v2/zones/" + url.PathEscape(p.ZoneID)
	case "volcengine":
		if p.ZoneID == "" {
			return p, errors.New("请输入火山引擎ZID")
		}
		path = "/?Action=ListZones&Version=2018-08-01&Key=" + url.QueryEscape(p.Zone) + "&PageNumber=1&PageSize=100"
	default:
		return p, errors.New("未知DNS服务商")
	}
	out, e := d.extraRequest(ctx, p, c, method, path, body)
	if e != nil {
		return p, e
	}
	m := dm(out)
	name := ""
	switch p.Type {
	case "digitalocean":
		name = ds(dm(m["domain"])["name"])
	case "hetzner":
		for _, v := range da(m["zones"]) {
			z := dm(v)
			if ds(z["name"]) == p.Zone && ds(z["mode"]) == "primary" {
				name = ds(z["name"])
				p.ZoneID = ds(z["id"])
			}
		}
	case "godaddy":
		name = ds(m["domain"])
	case "porkbun":
		return p, nil
	case "dnspod":
		name = ds(dm(m["DomainInfo"])["Domain"])
	case "huaweicloud":
		name = ds(m["name"])
		if m["zone_type"] != "public" {
			return p, errors.New("仅支持公网Zone")
		}
	case "volcengine":
		for _, v := range da(m["Zones"]) {
			z := dm(v)
			if ds(z["ZID"]) == p.ZoneID {
				name = ds(z["ZoneName"])
			}
		}
	}
	if strings.TrimSuffix(name, ".") != p.Zone {
		return p, errors.New("DNS区域不匹配")
	}
	return p, nil
}
func (d *DNSClient) extraList(ctx context.Context, p Provider, c map[string]string, name string) ([]DNSRecord, error) {
	if p.Type == "route53" {
		return d.awsList(ctx, p, c, name)
	}
	if name != p.Zone && !strings.HasSuffix(name, "."+p.Zone) {
		return nil, errors.New("域名不在区域")
	}
	rr := relativeDNS(name, p.Zone)
	path := ""
	method := "GET"
	var body any
	switch p.Type {
	case "digitalocean":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records?name=" + url.QueryEscape(name) + "&per_page=200"
	case "hetzner":
		path = "/zones/" + url.PathEscape(p.ZoneID) + "/rrsets?name=" + url.QueryEscape(rr) + "&per_page=100"
	case "godaddy":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records?limit=1000"
	case "porkbun":
		method = "POST"
		path = "/dns/retrieve/" + url.PathEscape(p.Zone)
	case "dnspod":
		method = "POST"
		path = "/DescribeRecordList"
		body = map[string]any{"Domain": p.Zone, "Subdomain": rr, "Limit": 100}
	case "huaweicloud":
		path = "/v2/zones/" + url.PathEscape(p.ZoneID) + "/recordsets?name=" + url.QueryEscape(name+".") + "&limit=500"
	case "volcengine":
		path = "/?Action=ListRecords&Version=2018-08-01&ZID=" + url.QueryEscape(p.ZoneID) + "&Host=" + url.QueryEscape(rr) + "&SearchMode=exact&PageSize=500"
	}
	out, e := d.extraRequest(ctx, p, c, method, path, body)
	if e != nil {
		return nil, e
	}
	m := dm(out)
	var list []any
	switch p.Type {
	case "digitalocean":
		if dm(dm(m["links"])["pages"])["next"] != nil {
			return nil, errors.New("DNS记录分页过多，请整理")
		}
		list = da(m["domain_records"])
	case "hetzner":
		if dm(dm(m["meta"])["pagination"])["next_page"] != nil {
			return nil, errors.New("DNS记录分页过多，请整理")
		}
		list = da(m["rrsets"])
	case "godaddy":
		list = da(out)
		if len(list) >= 1000 {
			return nil, errors.New("DNS记录分页过多")
		}
	case "porkbun":
		list = da(m["records"])
	case "dnspod":
		list = da(m["RecordList"])
		if n, _ := strconv.Atoi(ds(dm(m["RecordCountInfo"])["TotalCount"])); n > len(list) {
			return nil, errors.New("DNS记录分页过多")
		}
	case "huaweicloud":
		list = da(m["recordsets"])
		if ds(dm(m["links"])["next"]) != "" || (func() bool { n, _ := strconv.Atoi(ds(dm(m["metadata"])["total_count"])); return n > len(list) })() {
			return nil, errors.New("DNS记录分页过多")
		}
	case "volcengine":
		list = da(m["Records"])
		if n, _ := strconv.Atoi(ds(m["TotalCount"])); n > 500 {
			return nil, errors.New("DNS记录分页过多")
		}
	}
	records := []DNSRecord{}
	for _, v := range list {
		r := dm(v)
		id, n, t, val := ds(r["id"]), ds(r["name"]), ds(r["type"]), ds(r["content"])
		switch p.Type {
		case "digitalocean":
			val = ds(r["data"])
		case "dnspod":
			id = ds(r["RecordId"])
			n = ds(r["Name"])
			t = ds(r["Type"])
			val = ds(r["Value"])
		case "volcengine":
			id = ds(r["RecordID"])
			n = ds(r["Host"])
			t = ds(r["Type"])
			val = ds(r["Value"])
		case "godaddy":
			val = ds(r["data"])
			id = t + "|" + n
		}
		n = absoluteDNS(n, p.Zone)
		if n != name {
			continue
		}
		if p.Type == "hetzner" || p.Type == "huaweicloud" {
			if p.Type == "hetzner" {
				id = t + "|" + relativeDNS(n, p.Zone)
			}
			for _, value := range da(r["records"]) {
				s := ds(value)
				if p.Type == "hetzner" {
					s = ds(dm(value)["value"])
				}
				meta := migrationMetadata(p.Type, r)
				if p.Type == "hetzner" {
					if comment, ok := dm(value)["comment"]; ok {
						meta["comment"] = comment
					}
				}
				records = append(records, DNSRecord{ID: id, Name: n, Type: t, Content: s, TTL: metadataTTL(r), Meta: meta})
			}
		} else {
			records = append(records, DNSRecord{ID: id, Name: n, Type: t, Content: val, TTL: metadataTTL(r), Meta: migrationMetadata(p.Type, r)})
		}
	}
	return records, nil
}
func (d *DNSClient) extraWrite(ctx context.Context, p Provider, c map[string]string, name, typ, value, id string) (string, error) {
	if p.Type == "route53" {
		return d.awsWrite(ctx, p, c, name, typ, value, id)
	}
	rr := relativeDNS(name, p.Zone)
	path := ""
	method := "POST"
	var body any
	switch p.Type {
	case "digitalocean":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records"
		body = map[string]any{"name": rr, "type": typ, "data": value, "ttl": 300}
		if id != "" {
			method = "PUT"
			path += "/" + url.PathEscape(id)
		}
	case "porkbun":
		path = "/dns/create/" + url.PathEscape(p.Zone)
		if id != "" {
			path = "/dns/edit/" + url.PathEscape(p.Zone) + "/" + url.PathEscape(id)
		}
		if rr == "@" {
			rr = ""
		}
		body = map[string]any{"name": rr, "type": typ, "content": value, "ttl": "600"}
	case "godaddy":
		method = "PUT"
		path = "/domains/" + url.PathEscape(p.Zone) + "/records/" + typ + "/" + url.PathEscape(rr)
		body = []any{map[string]any{"data": value, "ttl": 600}}
		id = typ + "|" + rr
	case "hetzner":
		path = "/zones/" + url.PathEscape(p.ZoneID) + "/rrsets"
		body = map[string]any{"name": rr, "type": typ, "ttl": 300, "records": []any{map[string]any{"value": value}}}
		if id != "" {
			path += "/" + url.PathEscape(rr) + "/" + typ + "/actions/set_records"
			body = map[string]any{"records": []any{map[string]any{"value": value}}}
		}
		id = typ + "|" + rr
	case "huaweicloud":
		path = "/v2/zones/" + url.PathEscape(p.ZoneID) + "/recordsets"
		body = map[string]any{"name": name + ".", "type": typ, "ttl": 300, "records": []string{value}}
		if id != "" {
			method = "PUT"
			path += "/" + url.PathEscape(id)
		}
	case "dnspod":
		path = "/CreateRecord"
		body = map[string]any{"Domain": p.Zone, "SubDomain": rr, "RecordType": typ, "RecordLine": "默认", "Value": value, "TTL": 600}
		if id != "" {
			path = "/ModifyRecord"
			v, _ := strconv.ParseUint(id, 10, 64)
			dm(body)["RecordId"] = v
		}
	case "volcengine":
		z, _ := strconv.ParseInt(p.ZoneID, 10, 64)
		path = "/?Action=CreateRecord&Version=2018-08-01"
		body = map[string]any{"ZID": z, "Host": rr, "Type": typ, "Value": value, "TTL": 600, "Line": "default"}
		if id != "" {
			path = "/?Action=UpdateRecord&Version=2018-08-01"
			dm(body)["RecordID"] = id
		}
	default:
		return "", errors.New("未知DNS服务商")
	}
	out, e := d.extraRequest(ctx, p, c, method, path, body)
	if e != nil {
		return "", e
	}
	m := dm(out)
	if p.Type == "hetzner" {
		if e = d.waitHetznerAction(ctx, p, c, dm(m["action"])); e != nil {
			return "", e
		}
	}
	switch p.Type {
	case "digitalocean":
		id = ds(dm(m["domain_record"])["id"])
	case "porkbun":
		if id == "" {
			id = ds(m["id"])
		}
	case "huaweicloud":
		id = ds(m["id"])
	case "dnspod":
		id = ds(m["RecordId"])
	case "volcengine":
		id = ds(m["RecordID"])
	}
	if id == "" {
		return "", errors.New("DNS未返回记录编号，请检查控制台")
	}
	return id, nil
}
func (d *DNSClient) extraRemove(ctx context.Context, p Provider, c map[string]string, id string) error {
	if p.Type == "route53" {
		return d.awsRemove(ctx, p, c, id)
	}
	path := ""
	method := "DELETE"
	var body any
	switch p.Type {
	case "digitalocean":
		path = "/domains/" + url.PathEscape(p.Zone) + "/records/" + url.PathEscape(id)
	case "porkbun":
		method = "POST"
		path = "/dns/delete/" + url.PathEscape(p.Zone) + "/" + url.PathEscape(id)
	case "godaddy", "hetzner":
		parts := strings.SplitN(id, "|", 2)
		if len(parts) != 2 {
			return errors.New("DNS记录编号无效")
		}
		if p.Type == "godaddy" {
			path = "/domains/" + url.PathEscape(p.Zone) + "/records/" + url.PathEscape(parts[0]) + "/" + url.PathEscape(parts[1])
		} else {
			path = "/zones/" + url.PathEscape(p.ZoneID) + "/rrsets/" + url.PathEscape(parts[1]) + "/" + url.PathEscape(parts[0])
		}
	case "huaweicloud":
		path = "/v2/zones/" + url.PathEscape(p.ZoneID) + "/recordsets/" + url.PathEscape(id)
	case "dnspod":
		method = "POST"
		path = "/DeleteRecord"
		v, _ := strconv.ParseUint(id, 10, 64)
		body = map[string]any{"Domain": p.Zone, "RecordId": v}
	case "volcengine":
		method = "POST"
		path = "/?Action=DeleteRecord&Version=2018-08-01"
		z, _ := strconv.ParseInt(p.ZoneID, 10, 64)
		body = map[string]any{"ZID": z, "RecordID": id}
	default:
		return errors.New("未知DNS服务商")
	}
	out, e := d.extraRequest(ctx, p, c, method, path, body)
	if e == nil && p.Type == "hetzner" {
		e = d.waitHetznerAction(ctx, p, c, dm(dm(out)["action"]))
	}
	return e
}
func supportedDNSProvider(kind string) bool {
	if kind == "cloudflare" || kind == "alidns" {
		return true
	}
	_, ok := extraFields[kind]
	return ok
}

func (d *DNSClient) waitHetznerAction(ctx context.Context, p Provider, c map[string]string, a map[string]any) error {
	if len(a) == 0 {
		return nil
	}
	id := ds(a["id"])
	for i := 0; i < 20; i++ {
		switch ds(a["status"]) {
		case "success":
			return nil
		case "error":
			return errors.New("Hetzner DNS变更失败，请检查云控制台")
		}
		if id == "" {
			return errors.New("Hetzner未返回有效任务编号")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
		out, e := d.extraRequest(ctx, p, c, "GET", "/actions/"+url.PathEscape(id), nil)
		if e != nil {
			return e
		}
		a = dm(dm(out)["action"])
	}
	return errors.New("Hetzner DNS变更尚未完成，请检查云控制台后重试")
}
