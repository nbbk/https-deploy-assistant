package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestMigrationTenProviderMetadataContracts(t *testing.T) {
	fixtures := []struct{ kind, list, want string }{
		{"cloudflare", `{"success":true,"result":[{"id":"r","name":"app.example.invalid","type":"A","content":"192.0.2.1","ttl":1800,"proxied":true,"comment":"original","tags":["owner:test"],"settings":{}}]}`, `"comment":"original"`},
		{"alidns", `{"TotalCount":1,"DomainRecords":{"Record":[{"RecordId":"12","RR":"app","DomainName":"example.invalid","Type":"A","Value":"192.0.2.1","TTL":1800,"Line":"default","Status":"ENABLE"}]}}`, "TTL=1800"},
		{"digitalocean", `{"domain_records":[{"id":12,"name":"app","type":"A","data":"192.0.2.1","ttl":1800}]}`, `"ttl":1800`},
		{"hetzner", `{"rrsets":[{"name":"app","type":"A","ttl":1800,"records":[{"value":"192.0.2.1","comment":"original"},{"value":"192.0.2.2","comment":"second"}]}]}`, `"comment":"second"`},
		{"porkbun", `{"status":"SUCCESS","records":[{"id":"12","name":"app.example.invalid","type":"A","content":"192.0.2.1","ttl":"1800","notes":"original"}]}`, `"notes":"original"`},
		{"godaddy", `[{"name":"app","type":"A","data":"192.0.2.1","ttl":1800},{"name":"app","type":"A","data":"192.0.2.2","ttl":1800}]`, `"ttl":1800`},
		{"dnspod", `{"Response":{"RecordList":[{"RecordId":12,"Name":"app","Type":"A","Value":"192.0.2.1","TTL":1800,"Line":"默认","LineId":"0","Status":"ENABLE","Weight":0,"Remark":"original"}],"RecordCountInfo":{"TotalCount":1}}}`, `"RecordLineId":"0"`},
		{"huaweicloud", `{"recordsets":[{"id":"12","name":"app.example.invalid.","type":"A","ttl":1800,"description":"original","records":["192.0.2.1","192.0.2.2"]}]}`, `"description":"original"`},
		{"volcengine", `{"Result":{"Records":[{"RecordID":"12","Host":"app","Type":"A","Value":"192.0.2.1","TTL":1800,"Line":"default","Weight":1,"Remark":"original"}],"TotalCount":1}}`, `"Remark":"original"`},
		{"route53", `<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>app.example.invalid.</Name><Type>A</Type><TTL>1800</TTL><ResourceRecords><ResourceRecord><Value>192.0.2.1</Value></ResourceRecord><ResourceRecord><Value>192.0.2.2</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>`, `<TTL>1800</TTL>`},
	}
	for _, f := range fixtures {
		t.Run(f.kind, func(t *testing.T) {
			mode := "list"
			payload := ""
			d := newDNSClient()
			d.HTTP = &http.Client{Transport: dnsTransport(func(r *http.Request) (*http.Response, error) {
				var b []byte
				if r.Body != nil {
					b, _ = io.ReadAll(r.Body)
				}
				text := f.list
				if mode == "write" {
					payload = string(b)
					text = `{}`
					switch f.kind {
					case "cloudflare":
						text = `{"success":true,"result":{}}`
					case "porkbun":
						text = `{"status":"SUCCESS"}`
					case "dnspod":
						text = `{"Response":{}}`
					case "volcengine":
						text = `{"Result":{}}`
					case "hetzner":
						text = `{"action":{"status":"success"}}`
					case "route53":
						text = `<ChangeResourceRecordSetsResponse/>`
					}
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(text)), Header: http.Header{}}, nil
			})}
			p := Provider{ID: "p", Type: f.kind, Zone: "example.invalid", ZoneID: "12"}
			creds := map[string]string{"apiToken": "fake-token", "accessKeyId": "fake-id", "accessKeySecret": "fake-key", "secretAccessKey": "fake-key", "secretId": "fake-id", "secretKey": "fake-key", "apiKey": "fake", "apiSecret": "fake", "secretApiKey": "fake"}
			records, e := d.List(context.Background(), p, creds, "app.example.invalid")
			if e != nil || len(records) < 1 {
				t.Fatal(e, records)
			}
			if records[0].TTL != 1800 {
				t.Fatal("TTL lost", records)
			}
			site := basicV3Site()
			site.IPv4 = "192.0.2.9"
			items, e := migrationItems(site, records)
			if e != nil {
				t.Fatal(e)
			}
			if len(items) != 1 || len(items[0].Before) != len(records) {
				t.Fatal("lost original values")
			}
			mode = "write"
			if e = d.replaceMigrationRecords(context.Background(), p, creds, items[0].Before); e != nil {
				t.Fatal(e)
			}
			if !strings.Contains(payload, f.want) {
				t.Fatalf("original attribute missing %s: %s", f.want, payload)
			}
			if f.kind == "cloudflare" {
				var m map[string]any
				json.Unmarshal([]byte(payload), &m)
				if m["proxied"] != true {
					t.Fatal("lost proxy")
				}
			}
		})
	}
}
func TestMigrationRefusesUnsupportedComplexRecords(t *testing.T) {
	s := basicV3Site()
	s.IPv4 = "192.0.2.2"
	for _, records := range [][]DNSRecord{{{ID: "r", Name: s.Domains[0], Type: "CNAME", Content: "old.example.invalid", TTL: 300}}, {{ID: "a", Name: s.Domains[0], Type: "A", Content: "192.0.2.1", TTL: 300, Meta: map[string]any{"Line": "overseas"}}}} {
		if _, e := migrationItems(s, records); e == nil {
			t.Fatal("unsupported record accepted")
		}
	}
}
