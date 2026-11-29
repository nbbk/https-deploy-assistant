import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { makeDNSClient, normalizeIP, type Provider } from "../src/dns.ts";
const zone = "example.com",
  name = "app.example.com";
const credentials = {
  apiToken: "fake-token",
  accessKeyId: "fake-id",
  accessKeySecret: "fake-secret",
  secretAccessKey: "fake-secret",
  secretId: "fake-id",
  secretKey: "fake-secret",
  apiKey: "fake-key",
  apiSecret: "fake-secret",
  secretApiKey: "fake-secret",
};
const json = (x: any) =>
  new Response(JSON.stringify(x), {
    headers: { "Content-Type": "application/json" },
  });
const ids = [
  "cloudflare",
  "alidns",
  "dnspod",
  "huaweicloud",
  "volcengine",
  "route53",
  "digitalocean",
  "hetzner",
  "porkbun",
  "godaddy",
];
function fixture(type: string) {
  let values = [{ id: "42", name, type: "A", value: "192.0.2.1", ttl: 600 }];
  let calls: any[] = [];
  let mutate = 0;
  const fetcher = async (input: any, init: any = {}) => {
    const u = new URL(input),
      body = init.body ? String(init.body) : "",
      j = body.startsWith("{") || body.startsWith("[") ? JSON.parse(body) : {},
      method = init.method || "GET";
    calls.push({ u, body, init });
    assert.equal(u.protocol, "https:");
    assert.equal(init.redirect, "error");
    const action =
      type === "alidns"
        ? new URLSearchParams(body).get("Action")
        : type === "dnspod"
          ? init.headers["X-TC-Action"]
          : u.searchParams.get("Action");
    if (type === "cloudflare") {
      if (!u.pathname.includes("dns_records"))
        return json({ success: true, result: { id: "z1", name: zone } });
      return json({
        success: true,
        result: values.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          content: r.value,
          ttl: r.ttl,
        })),
      });
    }
    if (type === "alidns") {
      assert.match(body, /Signature=/);
      if (action === "DescribeDomainInfo") return json({ DomainName: zone });
      return json({
        TotalCount: values.length,
        DomainRecords: {
          Record: values.map((r) => ({
            RecordId: r.id,
            RR: "app",
            Type: r.type,
            Value: r.value,
            TTL: r.ttl,
          })),
        },
      });
    }
    if (type === "dnspod") {
      assert.match(init.headers.Authorization, /TC3-HMAC-SHA256/);
      if (action === "DescribeDomain")
        return json({ Response: { DomainInfo: { Domain: zone } } });
      return json({
        Response: {
          RecordCountInfo: { TotalCount: values.length },
          RecordList: values.map((r) => ({
            RecordId: 42,
            Name: "app",
            Type: r.type,
            Value: r.value,
            TTL: r.ttl,
          })),
        },
      });
    }
    if (type === "huaweicloud") {
      assert.match(init.headers.Authorization, /SDK-HMAC-SHA256/);
      if (!u.pathname.endsWith("recordsets"))
        return json({ name: zone + ".", zone_type: "public" });
      return json({
        metadata: { total_count: values.length },
        recordsets: values.map((r) => ({
          id: r.id,
          name: r.name + ".",
          type: r.type,
          records: [r.value],
          ttl: r.ttl,
        })),
      });
    }
    if (type === "volcengine") {
      assert.match(init.headers.Authorization, /HMAC-SHA256 Credential=/);
      if (action === "ListZones")
        return json({
          Result: { Total: 1, Zones: [{ ZoneName: zone, ZID: 123 }] },
        });
      return json({
        Result: {
          TotalCount: values.length,
          Records: values.map((r) => ({
            RecordID: r.id,
            Host: "app",
            Type: r.type,
            Value: r.value,
            TTL: r.ttl,
          })),
        },
      });
    }
    if (type === "route53") {
      assert.match(init.headers.Authorization, /AWS4-HMAC-SHA256/);
      if (!u.pathname.endsWith("/rrset"))
        return new Response(
          "<GetHostedZoneResponse><HostedZone><Name>example.com.</Name><Config><PrivateZone>false</PrivateZone></Config></HostedZone></GetHostedZoneResponse>",
        );
      return new Response(
        "<ListResourceRecordSetsResponse><ResourceRecordSets>" +
          values
            .map(
              (r) =>
                "<ResourceRecordSet><Name>" +
                r.name +
                ".</Name><Type>" +
                r.type +
                "</Type><TTL>600</TTL><ResourceRecords><ResourceRecord><Value>" +
                r.value +
                "</Value></ResourceRecord></ResourceRecords></ResourceRecordSet>",
            )
            .join("") +
          "</ResourceRecordSets><IsTruncated>false</IsTruncated></ListResourceRecordSetsResponse>",
      );
    }
    if (type === "digitalocean") {
      if (!u.pathname.endsWith("/records"))
        return json({ domain: { name: zone } });
      return json({
        domain_records: values.map((r) => ({
          id: r.id,
          name: "app",
          type: r.type,
          data: r.value,
          ttl: r.ttl,
        })),
      });
    }
    if (type === "hetzner") {
      if (u.pathname === "/v1/zones")
        return json({ zones: [{ id: 123, name: zone, mode: "primary" }] });
      return json({
        rrsets: values.map((r) => ({
          name: "app",
          type: r.type,
          records: [{ value: r.value }],
          ttl: r.ttl,
        })),
      });
    }
    if (type === "porkbun") {
      assert.equal(j.apikey, credentials.apiKey);
      return json({
        status: "SUCCESS",
        records: values.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          content: r.value,
          ttl: r.ttl,
        })),
      });
    }
    if (type === "godaddy")
      return json(
        values.map((r) => ({
          name: "app",
          type: r.type,
          data: r.value,
          ttl: r.ttl,
        })),
      );
    throw Error("unexpected fixture");
  };
  return { fetcher, calls, set: (v: any[]) => (values = v) };
}
for (const type of ids) {
  test(
    type + " official response mapping, zone boundary, conflict and ownership",
    async () => {
      const f = fixture(type),
        client = makeDNSClient(
          { type, zone, zoneId: "z1", credentials },
          f.fetcher,
        );
      assert.equal((await client.test()).ok, true);
      const rows = await client.list(name);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].value, "192.0.2.1");
      assert.equal(rows[0].name, name);
      await assert.rejects(client.list("evil.example.org"), /区域/);
      await assert.rejects(client.create(name, "A", "192.0.2.2"), /已有/);
      await assert.rejects(
        client.update("unowned", name, "A", "192.0.2.2"),
        /归属/,
      );
      await assert.rejects(client.remove("unowned", name, "A"), /归属/);
      f.set([
        { id: rows[0].id, name, type: "A", value: "192.0.2.1", ttl: 600 },
        { id: "other", name, type: "A", value: "192.0.2.2", ttl: 600 },
      ]);
      await assert.rejects(
        client.update(rows[0].id, name, "A", "192.0.2.3"),
        /归属/,
      );
      assert.ok(
        f.calls.every((c) => !["PUT", "DELETE"].includes(c.init.method)),
      );
    },
  );
}
test("Cloudflare lifecycle rereads zone and records; IPv6 compressed roundtrip", async () => {
  let records: any[] = [];
  let changes = 0;
  const fetcher = async (input: any, init: any) => {
    const u = new URL(input);
    if (!u.pathname.includes("dns_records"))
      return json({ success: true, result: { id: "z1", name: zone } });
    if (init.method === "POST") {
      const b = JSON.parse(init.body);
      records.push({ id: "r1", ...b, content: normalizeIP(b.content, b.type) });
      changes++;
    }
    if (init.method === "PUT") {
      records = [{ id: "r1", ...JSON.parse(init.body) }];
      changes++;
    }
    if (init.method === "DELETE") {
      records = [];
      changes++;
    }
    return json({
      success: true,
      result: init.method === "GET" ? records : records[0] || {},
    });
  };
  const client = makeDNSClient(
    { type: "cloudflare", zone, zoneId: "z1", credentials },
    fetcher,
  );
  const r = await client.create(name, "AAAA", "2001:0db8::1");
  assert.equal(r.value, "2001:db8::1");
  await client.update(r.id, name, "AAAA", "2001:db8::2");
  await client.remove(r.id, name, "AAAA");
  assert.equal(changes, 3);
  assert.deepEqual(records, []);
});
test("IP validation and normalization", () => {
  assert.equal(normalizeIP("2001:0db8:0:0:0:0:0:1", "AAAA"), "2001:db8::1");
  assert.throws(() => normalizeIP("999.1.1.1", "A"));
  assert.throws(() => normalizeIP("not-ip", "AAAA"));
  assert.throws(() => normalizeIP("value", "TXT"));
});
test("provider error does not echo body credentials and redirect is prohibited", async () => {
  const cli = makeDNSClient(
    { type: "cloudflare", zone, zoneId: "z1", credentials },
    async (_i, init) => {
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({ error: credentials.apiToken }), {
        status: 403,
      });
    },
  );
  await assert.rejects(
    cli.test(),
    (e) =>
      !String(e).includes(credentials.apiToken) && String(e).includes("403"),
  );
});
test("Tencent signature independently recomputed using Node crypto", async () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex"),
    mac = (k: any, s: string) => createHmac("sha256", k).update(s).digest();
  await makeDNSClient(
    { type: "dnspod", zone, credentials },
    async (_i, init: any) => {
      const h = init.headers,
        ts = h["X-TC-Timestamp"],
        date = new Date(Number(ts) * 1000).toISOString().slice(0, 10),
        scope = date + "/dnspod/tc3_request",
        canonical =
          "POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:dnspod.tencentcloudapi.com\n\ncontent-type;host\n" +
          hash(init.body);
      const key = mac(
        mac(mac("TC3" + credentials.secretKey, date), "dnspod"),
        "tc3_request",
      );
      const expected = mac(
        key,
        "TC3-HMAC-SHA256\n" + ts + "\n" + scope + "\n" + hash(canonical),
      ).toString("hex");
      assert.ok(h.Authorization.endsWith(expected));
      return json({ Response: { DomainInfo: { Domain: zone } } });
    },
  ).test();
});
test("Ali signature independently recomputed and zone mismatch rejected", async () => {
  await assert.rejects(
    makeDNSClient(
      { type: "alidns", zone, credentials },
      async (_i, init: any) => {
        const q = new URLSearchParams(init.body),
          sig = q.get("Signature");
        q.delete("Signature");
        const escape = (s: string) =>
          encodeURIComponent(s).replace(
            /[!'()*]/g,
            (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
          );
        const canonical = [...q]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => escape(k) + "=" + escape(v))
          .join("&");
        assert.equal(
          sig,
          createHmac("sha1", credentials.accessKeySecret + "&")
            .update("POST&%2F&" + escape(canonical))
            .digest("base64"),
        );
        return json({ DomainName: "elsewhere.example" });
      },
    ).test(),
    /不匹配/,
  );
});
for (const type of ids.filter((x) => x !== "cloudflare"))
  test(
    type + " mutation paths preserve exact single-record scope",
    async () => {
      const f = fixture(type);
      f.set([]);
      let writes = 0;
      const transport = async (input: any, init: any = {}) => {
        const u = new URL(input),
          b = String(init.body || ""),
          j = b.startsWith("{") || b.startsWith("[") ? JSON.parse(b) : {},
          q = new URLSearchParams(b),
          action =
            type === "alidns"
              ? q.get("Action")
              : type === "dnspod"
                ? init.headers["X-TC-Action"]
                : u.searchParams.get("Action");
        const mutation =
          [
            "AddDomainRecord",
            "UpdateDomainRecord",
            "DeleteDomainRecord",
            "CreateRecord",
            "ModifyRecord",
            "DeleteRecord",
            "UpdateRecord",
          ].includes(action || "") ||
          (type === "porkbun" &&
            /\/dns\/(create|edit|delete)\//.test(u.pathname)) ||
          ([
            "huaweicloud",
            "route53",
            "digitalocean",
            "hetzner",
            "godaddy",
          ].includes(type) &&
            ["PUT", "POST", "DELETE"].includes(init.method));
        if (!mutation) return f.fetcher(input, init);
        writes++;
        const deleting =
          init.method === "DELETE" ||
          action?.startsWith("Delete") ||
          u.pathname.includes("/dns/delete/") ||
          b.includes("<Action>DELETE</Action>");
        let value = "";
        if (type === "alidns") {
          assert.ok(q.has("RecordId") || q.get("DomainName") === zone);
          value = q.get("Value") || "";
        }
        if (type === "dnspod") {
          assert.equal(j.Domain, zone);
          assert.ok(j.RecordId === 42 || j.SubDomain === "app");
          value = j.Value || "";
        }
        if (type === "volcengine") {
          assert.ok(j.RecordID === "42" || j.ZID === 123);
          value = j.Value || "";
        }
        if (type === "huaweicloud") {
          assert.ok(u.pathname.includes("/zones/z1/recordsets"));
          value = j.records?.[0] || "";
        }
        if (type === "route53") {
          assert.ok(u.pathname.endsWith("/hostedzone/z1/rrset"));
          assert.match(b, /<Name>app.example.com.<\/Name>/);
          value = b.match(/<Value>(.*?)<\/Value>/)?.[1] || "";
        }
        if (type === "digitalocean") {
          assert.ok(u.pathname.startsWith("/v2/domains/example.com/records"));
          value = j.data || "";
        }
        if (type === "hetzner") {
          assert.ok(u.pathname.startsWith("/v1/zones/123/rrsets"));
          if (writes === 2)
            assert.ok(u.pathname.endsWith("/app/A/actions/set_records"));
          value = j.records?.[0]?.value || "";
        }
        if (type === "porkbun") {
          assert.equal(j.apikey, credentials.apiKey);
          assert.ok(u.pathname.includes("/example.com"));
          value = j.content || "";
        }
        if (type === "godaddy") {
          assert.ok(u.pathname.endsWith("/example.com/records/A/app"));
          value = j[0]?.data || "";
        }
        f.set(deleting ? [] : [{ id: "42", name, type: "A", value, ttl: 600 }]);
        return type === "route53"
          ? new Response("<ChangeResourceRecordSetsResponse/>")
          : json({
              success: true,
              status: "SUCCESS",
              Response: {},
              Result: {},
            });
      };
      const cli = makeDNSClient(
        { type, zone, zoneId: "z1", credentials },
        transport,
      );
      const r = await cli.create(name, "A", "192.0.2.1");
      assert.equal(r.value, "192.0.2.1");
      assert.equal(
        (await cli.update(r.id, name, "A", "192.0.2.2")).value,
        "192.0.2.2",
      );
      await cli.remove(r.id, name, "A");
      assert.equal(writes, 3);
    },
  );
test("Cloudflare proxied and Route53 alias records cannot be mutated", async () => {
  const cf = makeDNSClient(
    { type: "cloudflare", zone, zoneId: "z1", credentials },
    async (input: any) =>
      json({
        success: true,
        result: String(input).includes("dns_records")
          ? [{ id: "42", name, type: "A", content: "192.0.2.1", proxied: true }]
          : { id: "z1", name: zone },
      }),
  );
  await assert.rejects(cf.update("42", name, "A", "192.0.2.2"), /归属/);
  const aws = makeDNSClient(
    { type: "route53", zone, zoneId: "z1", credentials },
    async (input: any) =>
      new Response(
        String(input).includes("/rrset")
          ? "<ResourceRecordSet><Name>app.example.com.</Name><Type>A</Type><AliasTarget><DNSName>elb.example.com</DNSName></AliasTarget></ResourceRecordSet>"
          : "<HostedZone><Name>example.com.</Name><PrivateZone>false</PrivateZone></HostedZone>",
      ),
  );
  await assert.rejects(aws.create(name, "A", "192.0.2.1"), /已有/);
  await assert.rejects(aws.remove(name + "|A", name, "A"), /归属/);
});
for (const type of ["huaweicloud", "volcengine", "route53"])
  test(type + " signature independently recomputed", async () => {
    const f = fixture(type),
      hash = (s: string) => createHash("sha256").update(s).digest("hex"),
      mac = (k: any, s: string) => createHmac("sha256", k).update(s).digest();
    await makeDNSClient(
      { type, zone, zoneId: "z1", credentials },
      async (input: any, init: any) => {
        const u = new URL(input),
          h = init.headers,
          auth = h.Authorization;
        const signed = auth.match(/SignedHeaders=([^,]+)/)[1],
          names = signed.split(";"),
          date = h["x-amz-date"] || h["x-date"] || h["x-sdk-date"];
        const canonical =
          init.method +
          "\n" +
          (type === "huaweicloud" ? u.pathname + "/" : u.pathname) +
          "\n" +
          u.search.slice(1) +
          "\n" +
          names.map((n: string) => n + ":" + h[n] + "\n").join("") +
          "\n" +
          signed +
          "\n" +
          hash(init.body || "");
        let expected = "";
        if (type === "huaweicloud")
          expected = mac(
            credentials.secretAccessKey,
            "SDK-HMAC-SHA256\n" + date + "\n" + hash(canonical),
          ).toString("hex");
        else {
          const aws = type === "route53",
            scope = auth.match(/Credential=[^/]+\/([^,]+)/)[1],
            parts = scope.split("/");
          let k = mac(
            (aws ? "AWS4" : "") + credentials.secretAccessKey,
            parts[0],
          );
          for (const part of parts.slice(1)) k = mac(k, part);
          expected = mac(
            k,
            (aws ? "AWS4-HMAC-SHA256" : "HMAC-SHA256") +
              "\n" +
              date +
              "\n" +
              scope +
              "\n" +
              hash(canonical),
          ).toString("hex");
        }
        assert.ok(auth.endsWith(expected));
        return f.fetcher(input, init);
      },
    ).test();
  });
