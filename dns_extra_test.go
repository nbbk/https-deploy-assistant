package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
)

type dnsTransport func(*http.Request) (*http.Response, error)

func (f dnsTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestNewDNSProviderLifecycleContracts(t *testing.T) {
	fixtures := []struct{ k, list, write string }{
		{"digitalocean", `{"domain_records":[{"id":123,"name":"app","type":"A","data":"192.0.2.1"}]}`, `{"domain_record":{"id":123}}`},
		{"hetzner", `{"rrsets":[{"name":"app","type":"A","records":[{"value":"192.0.2.1"}]}]}`, `{"action":{"status":"success"}}`},
		{"porkbun", `{"status":"SUCCESS","records":[{"id":"123","name":"app.example.com","type":"A","content":"192.0.2.1"}]}`, `{"status":"SUCCESS","id":"123"}`},
		{"godaddy", `[{"name":"app","type":"A","data":"192.0.2.1"}]`, `{}`},
		{"dnspod", `{"Response":{"RecordList":[{"RecordId":123,"Name":"app","Type":"A","Value":"192.0.2.1"}],"RecordCountInfo":{"TotalCount":1}}}`, `{"Response":{"RecordId":123}}`},
		{"huaweicloud", `{"recordsets":[{"id":"123","name":"app.example.com.","type":"A","records":["192.0.2.1"]}]}`, `{"id":"123"}`},
		{"volcengine", `{"Result":{"Records":[{"RecordID":"123","Host":"app","Type":"A","Value":"192.0.2.1"}],"TotalCount":1}}`, `{"Result":{"RecordID":"123"}}`},
		{"route53", `<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>app.example.com.</Name><Type>A</Type><TTL>300</TTL><ResourceRecords><ResourceRecord><Value>192.0.2.1</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets><IsTruncated>false</IsTruncated></ListResourceRecordSetsResponse>`, `<ChangeResourceRecordSetsResponse/>`},
	}
	for _, f := range fixtures {
		t.Run(f.k, func(t *testing.T) {
			mode := "list"
			requests := 0
			d := newDNSClient()
			d.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
				requests++
				b, _ := io.ReadAll(r.Body)
				if r.URL.Scheme != "https" {
					t.Fatal("nonTLS")
				}
				if f.k != "porkbun" && r.Header.Get("Authorization") == "" {
					t.Fatal("missing auth")
				}
				if f.k == "porkbun" && !strings.Contains(string(b), `"secretapikey":"secret"`) {
					t.Fatal("pork auth")
				}
				if f.k == "volcengine" && mode == "list" && r.Method != "GET" {
					t.Fatal("Volc list must GET")
				}
				if f.k == "route53" && r.Method == "POST" && !strings.Contains(string(b), "ChangeResourceRecordSetsRequest") {
					t.Fatal("AWS XML")
				}
				body := f.write
				if mode == "list" || (f.k == "route53" && r.Method == "GET") {
					body = f.list
				}
				if mode == "remove" && f.k != "route53" {
					body = `{}`
					if f.k == "porkbun" {
						body = `{"status":"SUCCESS"}`
					}
					if f.k == "dnspod" {
						body = `{"Response":{}}`
					}
					if f.k == "volcengine" {
						body = `{"Result":{}}`
					}
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
			})}
			p := Provider{ID: "p", Type: f.k, Zone: "example.com", ZoneID: "123"}
			c := map[string]string{"apiToken": "token", "apiKey": "key", "apiSecret": "secret", "secretApiKey": "secret", "accessKeyId": "key", "secretAccessKey": "secret", "secretId": "key", "secretKey": "secret"}
			ctx := context.Background()
			records, e := d.List(ctx, p, c, "app.example.com")
			if e != nil || len(records) != 1 || records[0].Content != "192.0.2.1" {
				t.Fatalf("list %v %#v", e, records)
			}
			mode = "write"
			id, e := d.Write(ctx, p, c, "app.example.com", "A", "192.0.2.2", records[0].ID)
			if e != nil || id == "" {
				t.Fatalf("write %v %s", e, id)
			}
			mode = "remove"
			if e = d.Remove(ctx, p, c, id); e != nil {
				t.Fatal(e)
			}
			if requests < 3 {
				t.Fatal("missing requests")
			}
		})
	}
}
func TestDNSCatalogAndCredentialCoverage(t *testing.T) {
	b, e := os.ReadFile("providers/catalog.json")
	if e != nil {
		t.Fatal(e)
	}
	var cat struct {
		Providers []struct {
			ID     string `json:"id"`
			Fields []struct {
				Key      string `json:"key"`
				Required bool   `json:"required"`
			} `json:"fields"`
		} `json:"providers"`
	}
	if e = json.Unmarshal(b, &cat); e != nil {
		t.Fatal(e)
	}
	if len(cat.Providers) != 10 {
		t.Fatal("expected 10")
	}
	for _, p := range cat.Providers {
		c := map[string]string{}
		for _, f := range p.Fields {
			if f.Required {
				c[f.Key] = "example-secret-value"
			}
		}
		if e = validateCredentials(p.ID, c); e != nil {
			t.Fatalf("%s: %v", p.ID, e)
		}
		if e = validateCredentials(p.ID, map[string]string{}); e == nil {
			t.Fatal("empty credential accepted")
		}
	}
}
func TestDNSFailuresAndMultiValuePreservation(t *testing.T) {
	d := newDNSClient()
	d.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader(`secret-sensitive-message`))}, nil
	})}
	for kind := range extraFields {
		_, e := d.List(context.Background(), Provider{Type: kind, Zone: "example.com", ZoneID: "1"}, map[string]string{}, "app.example.com")
		if e == nil || strings.Contains(e.Error(), "secret-sensitive") {
			t.Fatalf("%s unsafe error", kind)
		}
	}
	d.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"rrsets":[{"name":"app","type":"A","records":[{"value":"192.0.2.1"},{"value":"192.0.2.2"}]}]}`))}, nil
	})}
	rr, e := d.List(context.Background(), Provider{Type: "hetzner", Zone: "example.com", ZoneID: "1"}, nil, "app.example.com")
	if e != nil || len(rr) != 2 {
		t.Fatal("multi records must not collapse before syncDNS conflict check")
	}
}
func TestNewDNSResolveZoneAndExactMatch(t *testing.T) {
	cases := map[string]string{"digitalocean": `{"domain":{"name":"example.com"}}`, "hetzner": `{"zones":[{"id":123,"name":"example.com","mode":"primary"}]}`, "porkbun": `{"status":"SUCCESS","records":[]}`, "godaddy": `{"domain":"example.com"}`, "dnspod": `{"Response":{"DomainInfo":{"Domain":"example.com"}}}`, "huaweicloud": `{"name":"example.com.","zone_type":"public"}`, "volcengine": `{"Result":{"Zones":[{"ZID":123,"ZoneName":"example.com"}]}}`, "route53": `<GetHostedZoneResponse><HostedZone><Name>example.com.</Name><Config><PrivateZone>false</PrivateZone></Config></HostedZone></GetHostedZoneResponse>`}
	for k, body := range cases {
		t.Run(k, func(t *testing.T) {
			d := newDNSClient()
			d.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
				if k == "volcengine" && r.Method != "GET" {
					t.Fatal("ListZones must GET")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			p := Provider{Type: k, Zone: "example.com", ZoneID: "123"}
			if _, e := d.ResolveZone(context.Background(), p, map[string]string{}); e != nil {
				t.Fatal(e)
			}
			if k != "porkbun" {
				p.Zone = "other.example"
				if _, e := d.ResolveZone(context.Background(), p, map[string]string{}); e == nil {
					t.Fatal("cross-zone metadata accepted")
				}
			}
		})
	}
}
