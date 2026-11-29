package main

import (
	"context"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type awsRR struct {
	Name            string    `xml:"Name"`
	Type            string    `xml:"Type"`
	TTL             int       `xml:"TTL"`
	Values          []string  `xml:"ResourceRecords>ResourceRecord>Value"`
	Alias           *struct{} `xml:"AliasTarget"`
	SetIdentifier   string    `xml:"SetIdentifier,omitempty"`
	HealthCheckID   string    `xml:"HealthCheckId,omitempty"`
	TrafficPolicyID string    `xml:"TrafficPolicyInstanceId,omitempty"`
	MultiValue      bool      `xml:"MultiValueAnswer,omitempty"`
}

func (d *DNSClient) awsCall(ctx context.Context, c map[string]string, method, path string, body []byte, out any) error {
	req, e := http.NewRequestWithContext(ctx, method, "https://route53.amazonaws.com/2013-04-01"+path, strings.NewReader(string(body)))
	if e != nil {
		return e
	}
	stamp := time.Now().UTC().Format("20060102T150405Z")
	date := stamp[:8]
	req.Header.Set("X-Amz-Date", stamp)
	req.Header.Set("Content-Type", "application/xml")
	headers := "host;x-amz-date"
	ch := "host:" + req.URL.Host + "\nx-amz-date:" + stamp + "\n"
	if c["sessionToken"] != "" {
		headers += ";x-amz-security-token"
		ch += "x-amz-security-token:" + c["sessionToken"] + "\n"
		req.Header.Set("X-Amz-Security-Token", c["sessionToken"])
	}
	canonical := method + "\n" + req.URL.EscapedPath() + "\n" + req.URL.Query().Encode() + "\n" + ch + "\n" + headers + "\n" + dh(body)
	scope := date + "/us-east-1/route53/aws4_request"
	key := hm(hm(hm(hm([]byte("AWS4"+c["secretAccessKey"]), date), "us-east-1"), "route53"), "aws4_request")
	sig := hex.EncodeToString(hm(key, "AWS4-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+dh([]byte(canonical))))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+c["accessKeyId"]+"/"+scope+", SignedHeaders="+headers+", Signature="+sig)
	res, e := d.HTTP.Do(req)
	if e != nil {
		return errors.New("Route53网络连接失败")
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return fmt.Errorf("Route53请求失败 HTTP %d；检查IAM权限和Zone ID", res.StatusCode)
	}
	if out != nil {
		return xml.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(out)
	}
	return nil
}
func awsZonePath(p Provider) string {
	return "/hostedzone/" + url.PathEscape(strings.TrimPrefix(p.ZoneID, "/hostedzone/"))
}
func (d *DNSClient) awsZone(ctx context.Context, p Provider, c map[string]string) (Provider, error) {
	if p.ZoneID == "" {
		return p, errors.New("请输入Hosted Zone ID")
	}
	var r struct {
		Zone struct {
			Name   string `xml:"Name"`
			Config struct {
				Private bool `xml:"PrivateZone"`
			} `xml:"Config"`
		} `xml:"HostedZone"`
	}
	e := d.awsCall(ctx, c, "GET", awsZonePath(p), nil, &r)
	if e != nil {
		return p, e
	}
	if strings.TrimSuffix(r.Zone.Name, ".") != p.Zone || r.Zone.Config.Private {
		return p, errors.New("Route53需匹配的公网Hosted Zone")
	}
	return p, nil
}
func (d *DNSClient) awsRead(ctx context.Context, p Provider, c map[string]string, name string) ([]awsRR, error) {
	var r struct {
		Records []awsRR `xml:"ResourceRecordSets>ResourceRecordSet"`
		More    bool    `xml:"IsTruncated"`
		Next    string  `xml:"NextRecordName"`
	}
	e := d.awsCall(ctx, c, "GET", awsZonePath(p)+"/rrset?name="+url.QueryEscape(name+".")+"&maxitems=100", nil, &r)
	if e != nil {
		return nil, e
	}
	if r.More && strings.TrimSuffix(r.Next, ".") == name {
		return nil, errors.New("Route53同名记录过多")
	}
	out := []awsRR{}
	for _, x := range r.Records {
		if strings.TrimSuffix(x.Name, ".") == name {
			if x.Alias != nil || x.SetIdentifier != "" || x.HealthCheckID != "" || x.TrafficPolicyID != "" || x.MultiValue {
				return nil, errors.New("Route53别名或路由策略记录需手工处理")
			}
			out = append(out, x)
		}
	}
	return out, nil
}
func (d *DNSClient) awsList(ctx context.Context, p Provider, c map[string]string, name string) ([]DNSRecord, error) {
	rs, e := d.awsRead(ctx, p, c, name)
	if e != nil {
		return nil, e
	}
	out := []DNSRecord{}
	for _, r := range rs {
		for _, v := range r.Values {
			out = append(out, DNSRecord{ID: r.Type + "|" + name, Name: name, Type: r.Type, Content: v, TTL: r.TTL})
		}
	}
	return out, nil
}
func (d *DNSClient) awsChange(ctx context.Context, p Provider, c map[string]string, action string, r awsRR) error {
	type change struct {
		Action string `xml:"Action"`
		Record awsRR  `xml:"ResourceRecordSet"`
	}
	v := struct {
		XMLName xml.Name `xml:"ChangeResourceRecordSetsRequest"`
		NS      string   `xml:"xmlns,attr"`
		Changes []change `xml:"ChangeBatch>Changes>Change"`
	}{NS: "https://route53.amazonaws.com/doc/2013-04-01/", Changes: []change{{action, r}}}
	b, e := xml.Marshal(v)
	if e != nil {
		return e
	}
	return d.awsCall(ctx, c, "POST", awsZonePath(p)+"/rrset", b, nil)
}
func (d *DNSClient) awsWrite(ctx context.Context, p Provider, c map[string]string, n, t, v, id string) (string, error) {
	action := "CREATE"
	if id != "" {
		action = "UPSERT"
	}
	e := d.awsChange(ctx, p, c, action, awsRR{Name: n + ".", Type: t, TTL: 300, Values: []string{v}})
	return t + "|" + n, e
}
func (d *DNSClient) awsRemove(ctx context.Context, p Provider, c map[string]string, id string) error {
	parts := strings.SplitN(id, "|", 2)
	if len(parts) != 2 {
		return errors.New("Route53记录编号无效")
	}
	rs, e := d.awsRead(ctx, p, c, parts[1])
	if e != nil {
		return e
	}
	for _, r := range rs {
		if r.Type == parts[0] {
			if len(r.Values) != 1 {
				return errors.New("Route53多值记录不可删除")
			}
			return d.awsChange(ctx, p, c, "DELETE", r)
		}
	}
	return errors.New("Route53记录已不存在")
}
