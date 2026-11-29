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
  assert.deepEqual(payload.credentials, {});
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
