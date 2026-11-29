/* Real browser/API smoke test. Run only against an isolated instance.
   HTTPS_TEST_URL, HTTPS_TEST_USERNAME and HTTPS_TEST_PASSWORD are required.
   Artifacts and the fresh Chrome profile are kept under HTTPS_TEST_EVIDENCE on E:.
   No npm dependency or user browser profile is used. */
const http = require("node:http");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  { spawn } = require("node:child_process"),
  assert = require("node:assert/strict");
const isCF = process.env.HTTPS_TEST_MODE === "cloudflare";
const base = process.env.HTTPS_TEST_URL,
  user = process.env.HTTPS_TEST_USERNAME,
  password = process.env.HTTPS_TEST_PASSWORD;
if (!base || !user || !password)
  throw new Error(
    "Set HTTPS_TEST_URL, HTTPS_TEST_USERNAME, HTTPS_TEST_PASSWORD for an isolated test instance.",
  );
const evidence = path.resolve(
  process.env.HTTPS_TEST_EVIDENCE ||
    "E:/HTTPS-Deploy-Assistant/.local/evidence/ui-" + Date.now(),
);
if (process.platform === "win32" && !evidence.toLowerCase().startsWith("e:\\"))
  throw new Error("Browser test artifacts must stay on E:.");
fs.mkdirSync(evidence, { recursive: true });
for (const dir of ["profile", "downloads", "tmp"])
  fs.mkdirSync(path.join(evidence, dir), { recursive: true });
const chrome =
  process.env.HTTPS_TEST_CHROME ||
  "C:/Program Files/Google/Chrome/Application/chrome.exe";
const log = fs.openSync(path.join(evidence, "chrome.log"), "w"),
  child = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      "--user-data-dir=" + path.join(evidence, "profile"),
      "about:blank",
    ],
    {
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: {
        ...process.env,
        TEMP: path.join(evidence, "tmp"),
        TMP: path.join(evidence, "tmp"),
      },
    },
  );
let ws,
  nextID = 1;
const pending = new Map(),
  failures = [],
  passes = [];
const upstreamServer = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/plain");
  res.end("Isolated UI test upstream");
});
let createdSite = "",
  createdProvider = "";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, message, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await fn()) return;
    } catch (_) {}
    await delay(100);
  }
  throw new Error("Timeout: " + message);
}
function command(method, params = {}) {
  const id = nextID++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("CDP timeout: " + method));
    }, 25000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await command("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails)
    throw new Error(
      r.exceptionDetails.text +
        ": " +
        r.exceptionDetails.exception?.description,
    );
  return r.result.value;
}
const exists = (selector) =>
  evaluate("Boolean(document.querySelector(" + JSON.stringify(selector) + "))");
async function fill(selector, value) {
  await evaluate(
    "(()=>{const el=document.querySelector(" +
      JSON.stringify(selector) +
      ');if(!el)throw new Error("Missing input");el.value=' +
      JSON.stringify(value) +
      ';el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));})()',
  );
}
async function click(selector) {
  await evaluate(
    "(()=>{const el=document.querySelector(" +
      JSON.stringify(selector) +
      ');if(!el)throw new Error("Missing control: ' +
      selector.replace(/"/g, "") +
      '");el.click();})()',
  );
}
async function submit(selector) {
  await evaluate(
    `(()=>{const f=document.querySelector(${JSON.stringify(selector)}); const draft=f.dataset.form==='site'?f.querySelector('[name=intent][value=draft]'):null; draft?f.requestSubmit(draft):f.requestSubmit();})()`,
  );
}
async function text() {
  return evaluate("document.body.innerText");
}
async function go(hash) {
  await evaluate("location.hash=" + JSON.stringify(hash));
  await until(() => exists("h1"), "page heading");
  await delay(200);
}
async function shot(name) {
  await delay(400);
  const r = await command("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  fs.writeFileSync(
    path.join(evidence, name + ".png"),
    Buffer.from(r.data, "base64"),
  );
}
function pass(name) {
  passes.push(name);
  console.log("PASS " + name);
}
async function request(api, method = "GET", body) {
  return evaluate(
    '(async()=>{const session=(await(await fetch("/api/session")).json()).data;const response=await fetch(' +
      JSON.stringify("/api" + api) +
      ",{method:" +
      JSON.stringify(method) +
      ',headers:{"Content-Type":"application/json","X-CSRF-Token":session.csrfToken},' +
      (body ? "body:" + JSON.stringify(JSON.stringify(body)) + "," : "") +
      "});return {status:response.status,body:await response.json()};})()",
  );
}
(async () => {
  try {
    await new Promise((resolve, reject) => {
      upstreamServer.once("error", reject);
      upstreamServer.listen(19091, "127.0.0.1", resolve);
    });
    await until(
      () => fs.existsSync(path.join(evidence, "profile", "DevToolsActivePort")),
      "Chrome DevTools start",
    );
    const port = fs
      .readFileSync(
        path.join(evidence, "profile", "DevToolsActivePort"),
        "utf8",
      )
      .split(/\r?\n/)[0];
    const tab = await (
      await fetch("http://127.0.0.1:" + port + "/json/new?about:blank", {
        method: "PUT",
      })
    ).json();
    ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    ws.onmessage = (event) => {
      const r = JSON.parse(event.data);
      if (r.id && pending.has(r.id)) {
        const p = pending.get(r.id);
        clearTimeout(p.timer);
        pending.delete(r.id);
        r.error ? p.reject(new Error(r.error.message)) : p.resolve(r.result);
      }
    };
    await command("Page.enable");
    await command("Runtime.enable");
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await command("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: path.join(evidence, "downloads"),
    });
    await command("Page.navigate", { url: base });
    await until(() => exists('[data-form="login"]'), "login form");
    await shot("01-login-desktop");
    await fill('[name="username"]', user);
    await fill('[name="password"]', "deliberately-wrong-password");
    await submit('[data-form="login"]');
    await until(
      () => exists("#login-error:not([hidden])"),
      "wrong password error",
    );
    assert.match(await text(), /密码|登录|账号/);
    pass("login error is visible");
    await fill('[name="password"]', password);
    await submit('[data-form="login"]');
    await until(() => exists(".workspace"), "authenticated dashboard");
    await until(
      () => evaluate('!document.querySelector(".loading-line")'),
      "dashboard data",
    );
    pass("real session login and dashboard");
    await shot("02-dashboard-desktop");
    const glass = await evaluate(
      'getComputedStyle(document.querySelector(".panel")).backdropFilter',
    );
    assert.match(glass, /blur/);
    const card = await evaluate(
      '(()=>{const r=document.querySelector(".stat-card").getBoundingClientRect();return {x:r.x+25,y:r.y+25};})()',
    );
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: card.x,
      y: card.y,
    });
    await delay(350);
    assert.notEqual(
      await evaluate(
        'getComputedStyle(document.querySelector(".stat-card")).transform',
      ),
      "none",
    );
    await shot("02a-glass-card-hover");
    pass("glass surface and actual card hover feedback are rendered");
    await command("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    assert.equal(
      await evaluate(
        'getComputedStyle(document.querySelector(".stat-card")).transform',
      ),
      "none",
    );
    assert.equal(
      await evaluate(
        'getComputedStyle(document.querySelector(".page-heading")).animationName',
      ),
      "none",
    );
    pass("reduced motion disables hover displacement and entrance animation");
    await command("Emulation.setEmulatedMedia", { features: [] });
    await command("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 0,
      y: 0,
    });
    await delay(300);
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 420,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const scrolls = await evaluate(
      '(()=>{const side=document.querySelector(".sidebar"), main=document.querySelector(".content"), sideY=side.getBoundingClientRect().y; main.scrollTop=100; const sidebarStayed=side.getBoundingClientRect().y===sideY; const mainTop=main.scrollTop; side.scrollTop=100; return {sidebarStayed,mainStayed:main.scrollTop===mainTop,sidebarScroll:side.scrollTop,mainScroll:mainTop};})()',
    );
    assert.equal(scrolls.sidebarStayed, true);
    assert.equal(scrolls.mainStayed, true);
    assert.ok(scrolls.sidebarScroll > 0);
    assert.ok(scrolls.mainScroll > 0);
    pass("sidebar and content scroll independently at short viewport");
    await shot("02b-independent-scroll");
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await go("providers");
    await click('[data-action="new-provider"]');
    assert.equal(
      await evaluate(
        'document.querySelectorAll("#editor [name=type] option").length',
      ),
      10,
    );
    for (const type of [
      "dnspod",
      "route53",
      "volcengine",
      "porkbun",
      "cloudflare",
    ]) {
      await fill('[name="type"]', type);
      assert.ok(
        await evaluate(
          'document.querySelector("#editor a[target=_blank]").href.startsWith("https://")',
        ),
      );
    }
    pass(
      "ten provider catalog renders corresponding fields and official links",
    );
    await fill('[name="name"]', "UI 自动测试连接");
    await fill('[name="zone"]', "ui-smoke.invalid");
    await fill('[name="apiToken"]', "isolated-ui-test-not-a-live-token");
    await submit('[data-form="provider"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "provider saved",
    );
    let r = await request("/providers");
    assert.equal(r.status, 200);
    const p = r.body.data.find((x) => x.name === "UI 自动测试连接");
    assert.ok(p);
    createdProvider = p.id;
    assert.equal(p.credentials, undefined);
    assert.equal(p.hasCredentials, true);
    pass("provider create stores masked credentials");
    await click('[data-action="edit-provider"][data-id="' + p.id + '"]');
    assert.equal(
      await evaluate('document.querySelector("[name=apiToken]").value'),
      "",
    );
    await submit('[data-form="provider"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "provider edit",
    );
    r = await request("/providers");
    assert.equal(r.body.data.find((x) => x.id === p.id).hasCredentials, true);
    pass("provider edit preserves blank credentials");
    await go("sites");
    await click('[data-action="new-site"]');
    await fill('[name="name"]', "UI 自动测试网站");
    await fill('[name="domains"]', "https://bad.example.com");
    await fill(
      '[name="upstream"]',
      isCF ? "https://origin.example.net" : "http://127.0.0.1:19091",
    );
    await submit('[data-form="site"]');
    await until(
      () => exists("#editor .form-error:not([hidden])"),
      "domain validation",
    );
    assert.match(await text(), /完整域名/);
    pass("invalid domain is blocked with Chinese message");
    await fill('[name="domains"]', "ui-smoke.invalid");
    await submit('[data-form="site"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "site saved",
    );
    r = await request("/sites");
    const site = r.body.data.find((x) => x.name === "UI 自动测试网站");
    assert.ok(site);
    createdSite = site.id;
    assert.equal(site.status, "draft");
    pass("site save creates draft, does not apply");
    await click('[data-action="edit-site"][data-id="' + site.id + '"]');
    await click('[name="template"][value="yoga"]');
    await click('[name="streaming"]');
    await submit('[data-form="site"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "site update",
    );
    r = await request("/sites");
    const edited = r.body.data.find((x) => x.id === site.id);
    assert.equal(edited.template, "yoga");
    assert.equal(edited.streaming, true);
    pass("site edits persist Yoga and streaming settings");
    if (process.env.HTTPS_TEST_APPLY === "1") {
      await click('[data-action="apply-site"][data-id="' + site.id + '"]');
      await until(
        async () => {
          const jobs = (await request("/jobs")).body.data;
          const job = jobs.find((j) => j.siteId === site.id);
          if (job && job.state === "failed") throw new Error(job.message);
          const sites = (await request("/sites")).body.data;
          return (
            jobs.some((j) => j.siteId === site.id && j.state === "succeeded") &&
            sites.some((s) => s.id === site.id && s.status === "applied")
          );
        },
        "real Caddy apply job",
        30000,
      );
      await click('[data-action="refresh"]');
      await until(
        () => evaluate('!document.querySelector(".loading-line")'),
        "applied UI refresh",
      );
      assert.match(await text(), /已应用/);
      pass(
        "real Caddy apply job is shown separately from certificate readiness",
      );
    }
    await shot("03-sites-desktop");
    await click('[data-action="check-site"][data-id="' + site.id + '"]');
    if (isCF) {
      await until(
        async () => (await text()).includes("站点未启用应用"),
        "unapplied CF site check explains prerequisite",
      );
      pass(
        "Cloudflare draft check explains that domain binding must be applied",
      );
    } else {
      await until(() => exists("#editor[open]"), "site check dialog", 35000);
      assert.match(await text(), /域名解析/);
      assert.match(await text(), /上游服务/);
      assert.match(await text(), /HTTPS 证书/);
      pass("site check shows actual component results");
      await shot("04-site-check");
      await click('#editor [data-action="close-dialog"]');
    }

    await go("sites");
    await click('[data-action="edit-site"][data-id="' + site.id + '"]');
    await click('[data-action="add-route"]');
    await fill('[name="routePrefix"]', "/api");
    await fill(
      '[name="routeUpstream"]',
      isCF ? "https://origin.example.net" : "http://127.0.0.1:19091",
    );
    await fill('[name="routeStrip"]', "true");
    await submit('[data-form="site"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "path rule draft saved",
    );
    let routed = (await request("/sites")).body.data.find(
      (x) => x.id === site.id,
    );
    assert.equal(routed.routes[0].pathPrefix, "/api");
    assert.equal(routed.routes[0].stripPrefix, true);
    pass("path routing form persists segment prefix and explicit stripping");
    if (!isCF) {
      await click('[data-action="edit-site"][data-id="' + site.id + '"]');
      await click('[data-action="preview-site"]');
      await until(() => exists("#site-preview .notice"), "connection preview");
      await click('[data-form="site"] button.primary[type="submit"]');
      await until(
        () => evaluate('!document.getElementById("editor").open'),
        "wizard save and apply",
      );
      pass("onboarding connection preview and save-and-apply use real backend");
    }
    await click('[data-action="quick-site"][data-id="' + site.id + '"]');
    await click('[data-action="copy-site"]');
    await fill('[data-form="copy-site"] [name="domains"]', "ui-copy.invalid");
    await submit('[data-form="copy-site"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "copy draft",
    );
    const copied = (await request("/sites")).body.data.find((x) =>
      x.domains.includes("ui-copy.invalid"),
    );
    assert.ok(copied);
    assert.equal(copied.status, "draft");
    assert.notEqual(copied.id, site.id);
    pass("quick copy requires new domain and creates an independent draft");
    await click('[data-action="batch-check"]');
    await click(
      '[data-form="batch-check"] [name="ids"][value="' + site.id + '"]',
    );
    await submit('[data-form="batch-check"]');
    await until(
      () =>
        evaluate(
          'document.getElementById("dialog-title").textContent==="批量检查结果"',
        ),
      "batch result",
    );
    assert.match(await text(), /UI 自动测试网站/);
    pass("batch check displays per-site real results");
    await click('#editor [data-action="close-dialog"]');
    await go("certificates");
    await until(
      () => evaluate('document.querySelector("h1").textContent==="证书管理"'),
      "certificate management",
    );
    assert.match(await text(), /有效期|尚无证书/);
    await shot("04a-certificates");
    pass("certificate page handles actual or unavailable platform expiration");
    await request("/sites/" + encodeURIComponent(copied.id), "DELETE", {});
    await go("backup");
    await click('[data-action="new-storage"]');
    await fill('[name="name"]', "UI本机备份");
    await fill('[name="storageType"]', "local");
    await submit('[data-form="storage"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "storage saved",
    );
    let targets = (await request("/storage")).body.data;
    const target = targets.find((t) => t.name === "UI本机备份");
    assert.ok(target);
    await click('[data-action="test-storage"][data-id="' + target.id + '"]');
    await click('[data-action="list-backups"][data-id="' + target.id + '"]');
    await until(
      () =>
        exists(
          '#backup-files[data-target-id="' +
            target.id +
            '"][aria-busy="false"]',
        ),
      "backup listing finished before editing plan",
    );
    await fill('[data-form="backup-plan"] [name="time"]', "05:30");
    await fill('[data-form="backup-plan"] [name="frequency"]', "weekly");
    await submit('[data-form="backup-plan"]');
    await until(
      async () => (await request("/backup/plan")).body.data.time === "05:30",
      "plan saved",
    );
    assert.match(await text(), /上海/);
    pass(
      "storage form and Shanghai weekly backup plan persist through real API",
    );
    await shot("05a-storage-backup-plan");
    await click('[data-action="download-backup"]');
    await until(
      () =>
        fs
          .readdirSync(path.join(evidence, "downloads"))
          .some((x) => x.endsWith(isCF ? ".json" : ".zip")),
      "backup download",
      30000,
    );
    const backup = fs
      .readdirSync(path.join(evidence, "downloads"))
      .find((x) => x.endsWith(isCF ? ".json" : ".zip"));
    const root = await command("DOM.getDocument"),
      node = await command("DOM.querySelector", {
        nodeId: root.root.nodeId,
        selector: "#backup-file",
      });
    await command("DOM.setFileInputFiles", {
      nodeId: node.nodeId,
      files: [path.join(evidence, "downloads", backup)],
    });
    await submit('[data-form="inspect-backup"]');
    await until(
      () => evaluate('document.body.innerText.includes("备份摘要")'),
      "backup summary",
      30000,
    );
    assert.match(await text(), /备份摘要/);
    pass("real backup download and upload inspect");
    await shot("05-backup-desktop");
    await go("diagnostics");
    await until(() => exists(".diagnostic-item"), "diagnostics loaded", 30000);
    pass("diagnostics load real API results");
    await command("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await go("overview");
    assert.equal(
      await evaluate("document.documentElement.scrollWidth>innerWidth"),
      false,
    );
    await delay(6800);
    await shot("06-dashboard-mobile");
    await click('[data-action="toggle-nav"]');
    assert.equal(
      await evaluate(
        'document.querySelector(".workspace").classList.contains("nav-open")',
      ),
      true,
    );
    await shot("07-mobile-navigation");
    await click('.nav-link[href="#sites"]');
    await until(
      () => evaluate('location.hash==="#sites"'),
      "mobile site navigation",
    );
    await shot("08-sites-mobile");
    await click('[data-action="edit-site"][data-id="' + site.id + '"]');
    assert.equal(
      await evaluate(
        'document.getElementById("editor").scrollWidth>innerWidth',
      ),
      false,
    );
    await shot("09-editor-mobile");
    await evaluate('document.getElementById("editor").close()');
    pass("mobile navigation and editor fit viewport");
    await go("sites");
    await click('[data-action="delete-site"][data-id="' + site.id + '"]');
    await submit('[data-form="delete-site"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "site deleted",
    );
    await until(
      async () => {
        const r = await request("/sites");
        return !r.body.data.some((x) => x.id === site.id);
      },
      "delete job completed",
      30000,
    );
    createdSite = "";
    await go("providers");
    await click('[data-action="delete-provider"][data-id="' + p.id + '"]');
    await submit('[data-form="delete-provider"]');
    await until(
      () => evaluate('!document.getElementById("editor").open'),
      "provider deleted",
    );
    createdProvider = "";
    r = await request("/providers");
    assert.ok(!r.body.data.some((x) => x.id === p.id));
    pass("confirmed deletes remove only test records");
    await go("settings");
    await until(
      () => exists('[data-action="clear-jobs"]'),
      "logging card loaded",
    );
    assert.match(await text(), /日志与空间/);
    r = await request("/logging");
    assert.equal(r.status, 200);
    assert.equal(r.body.data.mode, isCF ? "cloudflare" : "selfhost");
    assert.equal(r.body.data.taskLimit, isCF ? 50 : 100);
    if (!isCF) assert.equal(r.body.data.verified, false);
    await click('[data-action="clear-jobs"]');
    await until(
      async () => (await text()).includes("已清理完成的任务记录"),
      "finished jobs cleared",
    );
    r = await request("/jobs");
    assert.ok(
      r.body.data.every((job) => ["running", "queued"].includes(job.state)),
    );
    pass(
      "logging card reflects runtime and clears only completed task records",
    );
    await click('[data-action="change-password"]');
    await fill('[name="currentPassword"]', password);
    await fill('[name="newPassword"]', password + "X");
    await fill('[name="confirmPassword"]', password + "X");
    await submit('[data-form="password"]');
    await until(
      () => exists('[data-form="login"]'),
      "password change signs out",
    );
    assert.equal(
      await evaluate('document.getElementById("editor").open'),
      false,
    );
    await fill('[name="username"]', user);
    await fill('[name="password"]', password + "X");
    await submit('[data-form="login"]');
    await until(() => exists(".workspace"), "login with new password");
    await go("settings");
    await click('[data-action="change-password"]');
    await fill('[name="currentPassword"]', password + "X");
    await fill('[name="newPassword"]', password);
    await fill('[name="confirmPassword"]', password);
    await submit('[data-form="password"]');
    await until(() => exists('[data-form="login"]'), "restored test password");
    await fill('[name="username"]', user);
    await fill('[name="password"]', password);
    await submit('[data-form="login"]');
    await until(() => exists(".workspace"), "restored password login");
    pass("password change closes modal and requires fresh session");
    await go("backup");
    await click('[data-action="confirm-restore"]');
    await submit('[data-form="confirm-restore"]');
    await until(
      () => exists('[data-form="login"]'),
      "restore invalidates session",
      30000,
    );
    await fill('[name="username"]', user);
    await fill('[name="password"]', password);
    await submit('[data-form="login"]');
    await until(() => exists(".workspace"), "restore administrator login");
    const restored = await request(isCF ? "/status" : "/backup/restore/status");
    const rt = isCF ? restored.body.data.restoreTask : restored.body.data;
    assert.ok(["succeeded", "completed", "pending"].includes(rt.state));
    const restoredSites = (await request("/sites")).body.data;
    assert.ok(restoredSites.some((x) => x.name === "UI 自动测试网站"));
    pass("web confirm restores backup and permits fresh administrator login");
    await shot("10-restored-web-summary");

    await go("backup");
    await click('[data-action="recovery-before"]');
    await until(
      () => exists('[data-action="download-before"]'),
      "recovery-before copy is downloadable",
    );
    await click('[data-action="inspect-before"]');
    await until(
      () => exists('[data-action="confirm-restore"]'),
      "recovery-before summary",
    );
    pass(
      "recovery-before copy can be inspected through the normal rollback flow",
    );
    await click('[data-action="logout"]');
    await until(() => exists('[data-form="login"]'), "logout");
    pass("logout returns to login");
  } catch (err) {
    failures.push(err.stack);
    try {
      console.error(
        "UI diagnostic",
        await evaluate(
          `JSON.stringify({invalid:[...document.querySelectorAll("#editor :invalid")].map(x=>({name:x.name,message:x.validationMessage})),error:document.querySelector("#editor .form-error")?.textContent})`,
        ),
      );
    } catch {}
    console.error(err.stack);
    try {
      if (ws?.readyState === 1) await shot("failure");
    } catch (_) {}
    process.exitCode = 1;
  } finally {
    if (ws?.readyState === 1) {
      try {
        if (createdSite)
          await request(
            "/sites/" + encodeURIComponent(createdSite),
            "DELETE",
            {},
          );
        if (createdProvider)
          await request(
            "/providers/" + encodeURIComponent(createdProvider),
            "DELETE",
            {},
          );
      } catch (_) {}
      try {
        await command("Browser.close");
      } catch (_) {}
      ws.close();
    }
    upstreamServer.close();
    child.kill();
    fs.writeFileSync(
      path.join(evidence, "result.json"),
      JSON.stringify(
        {
          base,
          passed: passes,
          failures,
          finishedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    console.log("Evidence: " + evidence);
  }
})();
