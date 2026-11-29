// DNS provider adapters. Endpoints are fixed; caller credentials never enter error messages.
export type Provider = {
  id?: string;
  type: string;
  zone: string;
  zoneId?: string;
  credentials: Record<string, string>;
};
export type DNSRecord = {
  id: string;
  name: string;
  type: string;
  value: string;
  ttl: number;
  protected?: boolean;
};
export type DNSFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(
    "",
  );
const sha = async (s: string) =>
  hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key: string | ArrayBuffer, text: string, alg = "SHA-256") {
  const k = await crypto.subtle.importKey(
    "raw",
    typeof key === "string" ? enc.encode(key) : key,
    { name: "HMAC", hash: alg },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", k, enc.encode(text));
}
const esc = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
const query = (p: Record<string, unknown>) =>
  Object.keys(p)
    .sort()
    .map((k) => esc(k) + "=" + esc(String(p[k])))
    .join("&");
const clean = (s: string) => s.toLowerCase().replace(/\.$/, "");
export function normalizeIP(value: string, type: string): string {
  if (type === "A") {
    if (
      !/^(\d{1,3}\.){3}\d{1,3}$/.test(value) ||
      value.split(".").some((x) => +x > 255)
    )
      throw Error("IPv4 地址无效");
    return value.split(".").map(Number).join(".");
  }
  if (type === "AAAA") {
    try {
      return new URL("http://[" + value + "]/").hostname.slice(1, -1);
    } catch {
      throw Error("IPv6 地址无效");
    }
  }
  throw Error("仅支持 A/AAAA");
}
const xml = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[c]!,
  );
const tag = (s: string, n: string) =>
  (
    s.match(
      new RegExp("<" + n + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + n + ">"),
    )?.[1] || ""
  ).replace(/&amp;/g, "&");
export function makeDNSClient(provider: Provider, fetcher: DNSFetch = fetch) {
  const p = { ...provider, zone: clean(provider.zone) },
    c = p.credentials;
  let zoneId = p.zoneId || "";
  const relative = (name: string) => {
    name = clean(name);
    if (name !== p.zone && !name.endsWith("." + p.zone))
      throw Error("域名不属于所选区域");
    return name === p.zone ? "@" : name.slice(0, -p.zone.length - 1);
  };
  const full = (name: string) =>
    name === "@" || !name
      ? p.zone
      : clean(name).endsWith("." + p.zone)
        ? clean(name)
        : clean(name) + "." + p.zone;
  async function req(
    host: string,
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
    raw = false,
  ) {
    let payload =
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body);
    const r = await fetcher("https://" + host + path, {
      method,
      headers: {
        ...(payload ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok)
      throw Error(
        p.type + " 请求失败 (HTTP " + r.status + ")，请检查权限和区域",
      );
    const text = await r.text();
    if (text.length > 2097152) throw Error("DNS 响应过大");
    if (raw) return text;
    if (!text) return {};
    let j: any;
    try {
      j = JSON.parse(text);
    } catch {
      throw Error("DNS 响应格式无效");
    }
    if (
      j.success === false ||
      j.status === "ERROR" ||
      j.Code ||
      j.Response?.Error ||
      j.ResponseMetadata?.Error ||
      j.error
    )
      throw Error(p.type + " API 未成功，请检查凭据、权限与参数");
    return j;
  }
  const bearer = () => ({ Authorization: "Bearer " + c.apiToken });
  async function cf(path: string, method = "GET", body?: unknown) {
    const j = await req(
      "api.cloudflare.com",
      "/client/v4" + path,
      method,
      body,
      bearer(),
    );
    if (j.result_info?.total_pages > 1) throw Error("记录过多，请整理后重试");
    return j.result;
  }
  async function ali(action: string, params: Record<string, unknown>) {
    const q = {
      ...params,
      Action: action,
      Format: "JSON",
      Version: "2015-01-09",
      AccessKeyId: c.accessKeyId,
      SignatureMethod: "HMAC-SHA1",
      SignatureVersion: "1.0",
      SignatureNonce: crypto.randomUUID(),
      Timestamp: new Date().toISOString().replace(/\.\d{3}Z/, "Z"),
    };
    const signature = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await hmac(
            c.accessKeySecret + "&",
            "POST&%2F&" + esc(query(q)),
            "SHA-1",
          ),
        ),
      ),
    );
    return req(
      "alidns.aliyuncs.com",
      "/",
      "POST",
      query({ ...q, Signature: signature }),
      { "Content-Type": "application/x-www-form-urlencoded" },
    );
  }
  async function tc(action: string, params: unknown) {
    const host = "dnspod.tencentcloudapi.com",
      body = JSON.stringify(params),
      timestamp = Math.floor(Date.now() / 1000),
      date = new Date(timestamp * 1000).toISOString().slice(0, 10),
      scope = date + "/dnspod/tc3_request",
      canonical =
        "POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:" +
        host +
        "\n\ncontent-type;host\n" +
        (await sha(body));
    let k = await hmac("TC3" + c.secretKey, date);
    k = await hmac(k, "dnspod");
    k = await hmac(k, "tc3_request");
    const sig = hex(
      await hmac(
        k,
        "TC3-HMAC-SHA256\n" +
          timestamp +
          "\n" +
          scope +
          "\n" +
          (await sha(canonical)),
      ),
    );
    return (
      await req(host, "/", "POST", body, {
        "Content-Type": "application/json; charset=utf-8",
        Authorization:
          "TC3-HMAC-SHA256 Credential=" +
          c.secretId +
          "/" +
          scope +
          ", SignedHeaders=content-type;host, Signature=" +
          sig,
        "X-TC-Action": action,
        "X-TC-Version": "2021-03-23",
        "X-TC-Timestamp": String(timestamp),
      })
    ).Response;
  }
  async function signed(
    kind: string,
    path: string,
    method: string,
    body = "",
    params: Record<string, unknown> = {},
  ) {
    const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ""),
      day = date.slice(0, 8),
      host =
        kind === "route53"
          ? "route53.amazonaws.com"
          : kind === "huaweicloud"
            ? "dns.myhuaweicloud.com"
            : "dns.volcengineapi.com";
    const q = query(params);
    let headers: Record<string, string> = { host: host },
      signedHeaders = "",
      authorization = "";
    const digest = await sha(body);
    if (kind === "huaweicloud") {
      headers["x-sdk-date"] = date;
      headers["content-type"] = "application/json";
      signedHeaders = "content-type;host;x-sdk-date";
      const canonical =
        method +
        "\n" +
        (path.endsWith("/") ? path : path + "/") +
        "\n" +
        q +
        "\n" +
        signedHeaders
          .split(";")
          .map((x) => x + ":" + headers[x] + "\n")
          .join("") +
        "\n" +
        signedHeaders +
        "\n" +
        digest;
      authorization =
        "SDK-HMAC-SHA256 Access=" +
        c.accessKeyId +
        ", SignedHeaders=" +
        signedHeaders +
        ", Signature=" +
        hex(
          await hmac(
            c.secretAccessKey,
            "SDK-HMAC-SHA256\n" + date + "\n" + (await sha(canonical)),
          ),
        );
    } else {
      const aws = kind === "route53",
        prefix = aws ? "AWS4-HMAC-SHA256" : "HMAC-SHA256",
        service = aws ? "route53" : "dns",
        region = aws ? "us-east-1" : "cn-beijing",
        end = aws ? "aws4_request" : "request";
      headers[aws ? "x-amz-date" : "x-date"] = date;
      headers["content-type"] = aws ? "application/xml" : "application/json";
      if (aws && c.sessionToken)
        headers["x-amz-security-token"] = c.sessionToken;
      signedHeaders = Object.keys(headers).sort().join(";");
      const canonical =
          method +
          "\n" +
          path +
          "\n" +
          q +
          "\n" +
          signedHeaders
            .split(";")
            .map((x) => x + ":" + headers[x] + "\n")
            .join("") +
          "\n" +
          signedHeaders +
          "\n" +
          digest,
        scope = day + "/" + region + "/" + service + "/" + end;
      let k = await hmac((aws ? "AWS4" : "") + c.secretAccessKey, day);
      k = await hmac(k, region);
      k = await hmac(k, service);
      k = await hmac(k, end);
      authorization =
        prefix +
        " Credential=" +
        c.accessKeyId +
        "/" +
        scope +
        ", SignedHeaders=" +
        signedHeaders +
        ", Signature=" +
        hex(
          await hmac(
            k,
            prefix + "\n" + date + "\n" + scope + "\n" + (await sha(canonical)),
          ),
        );
    }
    headers.Authorization = authorization;
    return req(
      host,
      path + (q ? "?" + q : ""),
      method,
      body || undefined,
      headers,
      kind === "route53",
    );
  }
  const volc = (
    action: string,
    data: Record<string, unknown> = {},
    read = false,
  ) =>
    signed(
      "volcengine",
      "/",
      read ? "GET" : "POST",
      read ? "" : JSON.stringify(data),
      { Action: action, Version: "2018-08-01", ...(read ? data : {}) },
    ).then((x: any) => x.Result);
  const hw = (path: string, method = "GET", body?: unknown) =>
    signed("huaweicloud", path, method, body ? JSON.stringify(body) : "");
  const pork = (path: string, body: Record<string, unknown> = {}) =>
    req("api.porkbun.com", "/api/json/v3" + path, "POST", {
      apikey: c.apiKey,
      secretapikey: c.secretApiKey,
      ...body,
    });
  const gd = (path: string, method = "GET", body?: unknown) =>
    req("api.godaddy.com", "/v1/domains/" + esc(p.zone) + path, method, body, {
      Authorization: "sso-key " + c.apiKey + ":" + c.apiSecret,
    });
  async function resolve() {
    switch (p.type) {
      case "cloudflare": {
        const z = zoneId
          ? [await cf("/zones/" + esc(zoneId))]
          : await cf("/zones?name=" + esc(p.zone) + "&per_page=50");
        const hit = z.find((x: any) => clean(x.name) === p.zone);
        if (!hit) throw Error("区域不存在");
        zoneId = String(hit.id);
        break;
      }
      case "alidns": {
        const z = await ali("DescribeDomainInfo", { DomainName: p.zone });
        if (clean(z.DomainName) !== p.zone) throw Error("区域不匹配");
        break;
      }
      case "dnspod": {
        const z = await tc("DescribeDomain", { Domain: p.zone });
        if (clean(z.DomainInfo.Domain) !== p.zone) throw Error("区域不匹配");
        break;
      }
      case "huaweicloud": {
        if (!zoneId) throw Error("请填写 Zone ID");
        const z = await hw("/v2/zones/" + esc(zoneId));
        if (clean(z.name) !== p.zone || z.zone_type === "private")
          throw Error("公网区域不匹配");
        break;
      }
      case "volcengine": {
        const z = await volc("ListZones", { Key: p.zone, PageSize: 500 }, true);
        const hit = z.Zones?.find((x: any) => clean(x.ZoneName) === p.zone);
        if (!hit) throw Error("区域不存在");
        zoneId = String(hit.ZID);
        break;
      }
      case "route53": {
        if (!zoneId) throw Error("请填写 Hosted Zone ID");
        zoneId = zoneId.replace(/^\/hostedzone\//, "");
        const z = await signed(
          "route53",
          "/2013-04-01/hostedzone/" + esc(zoneId),
          "GET",
        );
        if (
          clean(tag(z, "Name")) !== p.zone ||
          tag(z, "PrivateZone") === "true"
        )
          throw Error("公网区域不匹配");
        break;
      }
      case "digitalocean": {
        const z = await req(
          "api.digitalocean.com",
          "/v2/domains/" + esc(p.zone),
          "GET",
          undefined,
          bearer(),
        );
        if (clean(z.domain.name) !== p.zone) throw Error("区域不匹配");
        break;
      }
      case "hetzner": {
        const z = await req(
          "api.hetzner.cloud",
          "/v1/zones?name=" + esc(p.zone),
          "GET",
          undefined,
          bearer(),
        );
        const hit = z.zones?.find(
          (x: any) => clean(x.name) === p.zone && x.mode === "primary",
        );
        if (!hit) throw Error("主区域不存在");
        zoneId = String(hit.id);
        break;
      }
      case "porkbun":
        await pork("/dns/retrieve/" + esc(p.zone));
        break;
      case "godaddy":
        await gd("/records?limit=1");
        break;
      default:
        throw Error("不支持的 DNS 服务商");
    }
  }
  async function list(name: string): Promise<DNSRecord[]> {
    name = clean(name);
    const rel = relative(name);
    await resolve();
    let rows: any[] = [];
    const record = (id: any, n: string, t: string, v: string, ttl = 600) => ({
      id: String(id),
      name: clean(n),
      type: t,
      value: v,
      ttl: Number(ttl),
    });
    switch (p.type) {
      case "cloudflare":
        rows = (
          await cf(
            "/zones/" +
              esc(zoneId) +
              "/dns_records?name=" +
              esc(name) +
              "&per_page=100",
          )
        ).map((r: any) => ({
          ...record(r.id, r.name, r.type, r.content, r.ttl),
          protected: !!r.proxied,
        }));
        break;
      case "alidns": {
        const j = await ali("DescribeSubDomainRecords", {
          SubDomain: name,
          PageSize: 500,
        });
        if (j.TotalCount > 500) throw Error("记录过多");
        rows = (j.DomainRecords?.Record || []).map((r: any) =>
          record(r.RecordId, full(r.RR), r.Type, r.Value, r.TTL),
        );
        break;
      }
      case "dnspod": {
        const j = await tc("DescribeRecordList", {
          Domain: p.zone,
          Subdomain: rel,
          Limit: 100,
        });
        if (j.RecordCountInfo?.TotalCount > 100) throw Error("记录过多");
        rows = (j.RecordList || []).map((r: any) =>
          record(r.RecordId, full(r.Name), r.Type, r.Value, r.TTL),
        );
        break;
      }
      case "huaweicloud": {
        const j = await hw("/v2/zones/" + esc(zoneId) + "/recordsets");
        if (j.metadata?.total_count > j.recordsets?.length)
          throw Error("区域记录过多");
        rows = (j.recordsets || []).flatMap((r: any) =>
          r.records.map((v: string) => record(r.id, r.name, r.type, v, r.ttl)),
        );
        break;
      }
      case "volcengine": {
        const j = await volc(
          "ListRecords",
          { ZID: zoneId, Host: rel, SearchMode: "exact", PageSize: 500 },
          true,
        );
        if (j.TotalCount > 500) throw Error("记录过多");
        rows = (j.Records || []).map((r: any) =>
          record(r.RecordID, full(r.Host), r.Type, r.Value, r.TTL),
        );
        break;
      }
      case "route53": {
        const j = await signed(
          "route53",
          "/2013-04-01/hostedzone/" + esc(zoneId) + "/rrset",
          "GET",
          "",
          { name: name + ".", maxitems: 100 },
        );
        rows = [
          ...j.matchAll(/<ResourceRecordSet>([\s\S]*?)<\/ResourceRecordSet>/g),
        ].flatMap((m: any) => {
          const n = tag(m[1], "Name"),
            t = tag(m[1], "Type"),
            special =
              /<(?:AliasTarget|SetIdentifier|Weight|Failover|GeoLocation|MultiValueAnswer)>/.test(
                m[1],
              );
          const values = [...m[1].matchAll(/<Value>(.*?)<\/Value>/g)].map(
            (v: any) => v[1],
          );
          return (values.length ? values : [""]).map((v: string) => ({
            ...record(clean(n) + "|" + t, n, t, v, Number(tag(m[1], "TTL"))),
            protected: special,
          }));
        });
        if (
          tag(j, "IsTruncated") === "true" &&
          clean(tag(j, "NextRecordName")) === name
        )
          throw Error("记录过多");
        break;
      }
      case "digitalocean": {
        const j = await req(
          "api.digitalocean.com",
          "/v2/domains/" +
            esc(p.zone) +
            "/records?name=" +
            esc(name) +
            "&per_page=200",
          "GET",
          undefined,
          bearer(),
        );
        if (j.links?.pages?.next) throw Error("记录过多");
        rows = j.domain_records.map((r: any) =>
          record(r.id, full(r.name), r.type, r.data, r.ttl),
        );
        break;
      }
      case "hetzner": {
        const j = await req(
          "api.hetzner.cloud",
          "/v1/zones/" +
            esc(zoneId) +
            "/rrsets?name=" +
            esc(rel) +
            "&per_page=100",
          "GET",
          undefined,
          bearer(),
        );
        if (j.meta?.pagination?.next_page) throw Error("记录过多");
        rows = j.rrsets.flatMap((r: any) =>
          r.records.map((v: any) =>
            record(r.name + "|" + r.type, full(r.name), r.type, v.value, r.ttl),
          ),
        );
        break;
      }
      case "porkbun": {
        const j = await pork("/dns/retrieve/" + esc(p.zone));
        rows = j.records.map((r: any) =>
          record(r.id, r.name, r.type, r.content, r.ttl),
        );
        break;
      }
      case "godaddy": {
        const j = await gd("/records?limit=500");
        if (j.length >= 500) throw Error("区域记录过多");
        rows = j.map((r: any) =>
          record(r.name + "|" + r.type, full(r.name), r.type, r.data, r.ttl),
        );
        break;
      }
    }
    return rows.filter((r) => r.name === name);
  }
  async function write(
    mode: string,
    id: string,
    name: string,
    type: string,
    value: string,
    old?: DNSRecord,
  ) {
    const rel = relative(name),
      deleting = mode === "delete";
    switch (p.type) {
      case "cloudflare":
        return cf(
          "/zones/" + esc(zoneId) + "/dns_records" + (id ? "/" + esc(id) : ""),
          deleting ? "DELETE" : id ? "PUT" : "POST",
          deleting
            ? undefined
            : { name, type, content: value, ttl: 300, proxied: false },
        );
      case "alidns":
        return ali(
          deleting
            ? "DeleteDomainRecord"
            : id
              ? "UpdateDomainRecord"
              : "AddDomainRecord",
          deleting
            ? { RecordId: id }
            : {
                ...(id ? { RecordId: id } : { DomainName: p.zone }),
                RR: rel,
                Type: type,
                Value: value,
                TTL: 600,
              },
        );
      case "dnspod":
        return tc(
          deleting ? "DeleteRecord" : id ? "ModifyRecord" : "CreateRecord",
          {
            Domain: p.zone,
            ...(id ? { RecordId: Number(id) } : {}),
            ...(!deleting
              ? {
                  SubDomain: rel,
                  RecordType: type,
                  RecordLine: "默认",
                  Value: value,
                  TTL: 600,
                }
              : {}),
          },
        );
      case "huaweicloud":
        return hw(
          "/v2/zones/" +
            esc(zoneId) +
            "/recordsets" +
            (id ? "/" + esc(id) : ""),
          deleting ? "DELETE" : id ? "PUT" : "POST",
          deleting
            ? undefined
            : { name: name + ".", type, records: [value], ttl: 600 },
        );
      case "volcengine":
        return volc(
          deleting ? "DeleteRecord" : id ? "UpdateRecord" : "CreateRecord",
          deleting
            ? { RecordID: id }
            : {
                ...(id ? { RecordID: id } : { ZID: Number(zoneId) }),
                Host: rel,
                Type: type,
                Value: value,
                Line: "default",
                TTL: 600,
              },
        );
      case "route53": {
        const action = deleting ? "DELETE" : id ? "UPSERT" : "CREATE",
          v = deleting ? old!.value : value,
          ttl = deleting ? old!.ttl : 600;
        return signed(
          "route53",
          "/2013-04-01/hostedzone/" + esc(zoneId) + "/rrset",
          "POST",
          '<ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeBatch><Changes><Change><Action>' +
            action +
            "</Action><ResourceRecordSet><Name>" +
            xml(name + ".") +
            "</Name><Type>" +
            type +
            "</Type><TTL>" +
            ttl +
            "</TTL><ResourceRecords><ResourceRecord><Value>" +
            xml(v) +
            "</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>",
        );
      }
      case "digitalocean":
        return req(
          "api.digitalocean.com",
          "/v2/domains/" + esc(p.zone) + "/records" + (id ? "/" + esc(id) : ""),
          deleting ? "DELETE" : id ? "PUT" : "POST",
          deleting ? undefined : { name: rel, type, data: value, ttl: 600 },
          bearer(),
        );
      case "hetzner":
        return req(
          "api.hetzner.cloud",
          "/v1/zones/" +
            esc(zoneId) +
            "/rrsets" +
            (id
              ? "/" +
                esc(rel) +
                "/" +
                type +
                (deleting ? "" : "/actions/set_records")
              : ""),
          deleting ? "DELETE" : "POST",
          deleting
            ? undefined
            : id
              ? { records: [{ value }] }
              : { name: rel, type, ttl: 600, records: [{ value }] },
          bearer(),
        );
      case "porkbun":
        return pork(
          "/dns/" +
            (deleting ? "delete" : id ? "edit" : "create") +
            "/" +
            esc(p.zone) +
            (id ? "/" + esc(id) : ""),
          deleting
            ? {}
            : { name: rel === "@" ? "" : rel, type, content: value, ttl: 600 },
        );
      case "godaddy":
        return gd(
          "/records/" + type + "/" + esc(rel),
          deleting ? "DELETE" : "PUT",
          deleting ? undefined : [{ data: value, ttl: 600 }],
        );
    }
  }
  async function verifyOwned(id: string, name: string, type: string) {
    const rows = await list(name),
      same = rows.filter((r) => r.type === type || r.type === "CNAME");
    if (
      same.length !== 1 ||
      same[0].id !== id ||
      same[0].type !== type ||
      same[0].protected
    )
      throw Error("记录归属或内容发生变化，停止修改");
    return same[0];
  }
  return {
    test: async () => {
      await resolve();
      return { ok: true, message: "区域读取成功；实际写入权限以应用结果为准" };
    },
    list,
    create: async (name: string, type: string, value: string) => {
      value = normalizeIP(value, type);
      const rows = await list(name);
      if (rows.some((r) => r.type === type || r.type === "CNAME"))
        throw Error("已有 DNS 记录，不能接管");
      await write("create", "", name, type, value);
      const result = (await list(name)).filter(
        (r) => r.type === type && normalizeIP(r.value, type) === value,
      );
      if (result.length !== 1) throw Error("写入后记录待确认，请检查服务商");
      return result[0];
    },
    update: async (id: string, name: string, type: string, value: string) => {
      value = normalizeIP(value, type);
      const old = await verifyOwned(id, name, type);
      await write("update", id, name, type, value, old);
      return (
        (await list(name)).find(
          (r) =>
            r.id === id &&
            r.type === type &&
            normalizeIP(r.value, type) === value,
        ) || Promise.reject(Error("更新后记录待确认"))
      );
    },
    remove: async (id: string, name: string, type: string) => {
      const old = await verifyOwned(id, name, type);
      await write("delete", id, name, type, "", old);
      if ((await list(name)).some((r) => r.id === id && r.type === type))
        throw Error("删除后记录待确认");
    },
  };
}
