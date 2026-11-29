const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../core.js");
const form = (values) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const valid = () => ({
  name: "测试网站",
  domains: ["app.example.com"],
  template: "generic",
  upstream: "http://127.0.0.1:8080",
  providerId: "",
  ipv4: "",
  ipv6: "",
  enabled: true,
  streaming: false,
});
test("untrusted names and errors cannot inject HTML or attributes", () =>
  assert.equal(
    C.escape('<img src=x onerror="boom()">&\''),
    "&lt;img src=x onerror=&quot;boom()&quot;&gt;&amp;&#39;",
  ));
test("dates always render Shanghai time independently of host zone", () => {
  const result = C.date("2026-01-01T00:00:00Z");
  assert.match(result, /2026/);
  assert.match(result, /08:00:00/);
});
test("invalid or absent date does not leak Invalid Date", () => {
  assert.equal(C.date("broken"), "—");
  assert.equal(C.date(null), "—");
});
test("multiple domain separators are normalized and duplicates removed", () =>
  assert.deepEqual(
    C.domains(
      " APP.EXAMPLE.COM\napp.example.com，www.example.com, api.example.com ",
    ),
    ["app.example.com", "www.example.com", "api.example.com"],
  ));
test("site must have an explicit domain and a valid upstream", () => {
  assert.equal(C.validateSite(valid()), "");
  for (const upstream of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:pass@127.0.0.1:8080",
    "http://127.0.0.1:8080/api",
    "http://127.0.0.1/?token=1",
  ])
    assert.ok(C.validateSite({ ...valid(), upstream }));
});
test("site refuses domain URLs, wildcards, empty label and port", () => {
  for (const domain of [
    "https://app.example.com",
    "*.example.com",
    "x..example.com",
    "app.example.com:443",
  ])
    assert.ok(C.validateSite({ ...valid(), domains: [domain] }));
});
test("automatic DNS requires a target address, manual DNS does not", () => {
  assert.equal(C.validateSite(valid()), "");
  assert.ok(C.validateSite({ ...valid(), providerId: "provider-1" }));
  assert.equal(
    C.validateSite({
      ...valid(),
      providerId: "provider-1",
      ipv4: "203.0.113.10",
    }),
    "",
  );
});
test("site form preserves deliberate enabled and streaming flags", () => {
  const payload = C.sitePayload(
    form({
      name: " 测试 ",
      domains: "APP.EXAMPLE.COM",
      upstream: "http://127.0.0.1:8080",
      template: "yoga",
      providerId: "",
      streaming: "on",
    }),
  );
  assert.equal(payload.name, "测试");
  assert.equal(payload.enabled, false);
  assert.equal(payload.streaming, true);
  assert.equal(payload.template, "yoga");
});
test("editing provider with empty fields never sends stored placeholder secrets", () => {
  const payload = C.providerPayload(
    form({
      name: "My DNS",
      type: "cloudflare",
      zone: "example.com",
      apiToken: "",
    }),
  );
  assert.equal(payload.credentials, undefined);
});
test("provider switching never serializes credentials for previous provider", () => {
  const cloudflare = C.providerPayload(
    form({
      type: "cloudflare",
      apiToken: "new-token",
      accessKeyId: "old-id",
      accessKeySecret: "old-secret",
    }),
  );
  assert.deepEqual(cloudflare.credentials, { apiToken: "new-token" });
  const ali = C.providerPayload(
    form({
      type: "alidns",
      apiToken: "old-token",
      accessKeyId: "new-id",
      accessKeySecret: "new-secret",
    }),
  );
  assert.deepEqual(ali.credentials, {
    accessKeyId: "new-id",
    accessKeySecret: "new-secret",
  });
});
test("unknown backend enum is not exposed as confusing raw internal code", () =>
  assert.equal(C.label("some_internal_failure"), "未知状态"));

test("catalog-driven provider serializes only visible declared keys", () => {
  const f = new FormData();
  f.set("type", "route53");
  f.append("credentialKey", "accessKeyId");
  f.append("credentialKey", "secretAccessKey");
  f.set("accessKeyId", "id");
  f.set("secretAccessKey", "secret");
  f.set("apiToken", "stale");
  assert.deepEqual(C.providerPayload(f).credentials, {
    accessKeyId: "id",
    secretAccessKey: "secret",
  });
});
test("Cloudflare host binding does not require a server IP", () => {
  assert.equal(
    C.validateSite(
      {
        name: "edge",
        domains: ["app.example.com"],
        upstream: "https://origin.example.com",
        providerId: "p",
        ipv4: "",
        ipv6: "",
      },
      "cloudflare",
    ),
    "",
  );
});

test("restore UI resumes expired work but waits for active task or domain lease", () => {
  const pending = { state: "pending", lease: 50 };
  assert.equal(C.restoreControls(pending, null, 100).resume, true);
  assert.equal(
    C.restoreControls({ ...pending, lease: 150 }, null, 100).resume,
    false,
  );
  assert.equal(C.restoreControls(pending, { lease: 150 }, 100).resume, false);
  assert.equal(C.restoreControls(pending, { lease: 50 }, 100).resume, true);
  assert.equal(C.restoreControls({ state: "failed" }, null, 100).resume, false);
});
test("stopping restore preserves a clear idle boundary and does not imply rollback", () => {
  assert.equal(C.restoreControls({ state: "failed" }, null, 100).cancel, true);
  assert.equal(
    C.restoreControls({ state: "pending", lease: 150 }, null, 100).cancel,
    false,
  );
  assert.equal(
    C.restoreControls({ state: "pending" }, { lease: 50 }, 100).cancel,
    false,
  );
  assert.equal(
    C.restoreControls({ state: "cancelled" }, null, 100).resume,
    false,
  );
  assert.equal(
    C.restoreControls({ state: "completed" }, null, 100).cancel,
    false,
  );
});

test("logging client uses authenticated read and bounded completed-job clear contract", () => {
  const source = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "../app.js"),
    "utf8",
  );
  assert.match(source, /api\("\/logging"\)/);
  assert.match(source, /api\("\/jobs\/clear", \{\s*method:\s*"POST"/);
  assert.match(source, /Windows 或自定义安装需以实际运行环境为准/);
});

test("restore terminal transition refreshes cached sites once, without idle refresh", () => {
  for (const state of ["completed", "failed", "cancelled", "needs_edit"]) {
    assert.equal(C.restoreFinished("pending", state), true);
    assert.equal(C.restoreFinished(state, state), false);
  }
  assert.equal(C.restoreFinished("pending", "pending"), false);
});

test("an accepted restore keeps waiting for its own status, not an absent or older result", () => {
  assert.equal(C.restoreResultMatches(null, "current"), false);
  assert.equal(C.restoreResultMatches({}, "current"), false);
  assert.equal(
    C.restoreResultMatches({ id: "older", state: "succeeded" }, "current"),
    false,
  );
  assert.equal(
    C.restoreResultMatches({ id: "current", state: "running" }, "current"),
    true,
  );
  assert.equal(
    C.restoreResultMatches({ id: "current", state: "succeeded" }, "current"),
    true,
  );
});

test("path route payload preserves order, disabled and strip intent", () => {
  const f = new FormData();
  f.set("name", "site");
  f.set("domains", "app.example.com");
  f.set("upstream", "http://127.0.0.1:8080");
  for (const r of [
    ["/api", "http://127.0.0.1:8081", "false", "true"],
    ["/api/v2", "https://origin.example.com", "true", "false"],
  ]) {
    f.append("routeId", "");
    f.append("routePrefix", r[0]);
    f.append("routeUpstream", r[1]);
    f.append("routeEnabled", r[2]);
    f.append("routeStrip", r[3]);
  }
  const p = C.sitePayload(f);
  assert.equal(p.routes.length, 2);
  assert.equal(p.routes[0].enabled, false);
  assert.equal(p.routes[0].stripPrefix, true);
  assert.equal(p.routes[1].pathPrefix, "/api/v2");
  assert.equal(C.validateSite(p), "");
  p.routes[0].pathPrefix = "api";
  assert.match(C.validateSite(p), /路径前缀/);
});

test("migration preview states target values without inventing a Cloudflare IP", () => {
  const site={ipv4:'203.0.113.8',ipv6:'2001:db8::8',domains:['app.example.com'],providerId:'test',updatedAt:'1'};
  assert.match(C.migrationTargetSummary(site,'selfhost'),/A → 203.0.113.8；AAAA → 2001:db8::8/);
  assert.match(C.migrationTargetSummary(site,'cloudflare'),/当前 Worker/);
  assert.doesNotMatch(C.migrationTargetSummary(site,'cloudflare'),/203\.0\.113/);
});
