(function () {
  "use strict";
  const C = window.HTTPSCore,
    e = C.escape,
    app = document.getElementById("app"),
    dialog = document.getElementById("editor");
  const state = {
    page: "overview",
    session: null,
    status: {},
    sites: [],
    providers: [],
    jobs: [],
    diagnostics: [],
    backup: null,
    error: "",
    busy: false,
  };
  const navs = [
    ["overview", "总览", "◈"],
    ["sites", "网站与域名", "◎"],
    ["providers", "DNS 连接", "⌘"],
    ["diagnostics", "运行诊断", "⌁"],
    ["backup", "备份与恢复", "▣"],
    ["settings", "管理设置", "⚙"],
  ];
  let pollTimer = null,
    generation = 0;
  function toast(message, type = "success") {
    const el = document.createElement("div");
    el.className = "toast " + type;
    el.setAttribute("role", type === "error" ? "alert" : "status");
    el.textContent = message;
    const notices = document.getElementById("notifications");
    notices.append(el);
    while (notices.children.length > 2) notices.firstElementChild.remove();
    setTimeout(() => el.remove(), 6500);
  }
  function errorMessage(err) {
    return (err && err.message) || "操作未完成，请稍后重试。";
  }
  async function api(path, opts = {}) {
    const method = opts.method || "GET",
      headers = new Headers(opts.headers || {});
    headers.set("Accept", "application/json");
    if (method !== "GET" && state.session?.csrfToken)
      headers.set("X-CSRF-Token", state.session.csrfToken);
    let body = opts.body;
    if (body && !(body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch("/api" + path, {
        ...opts,
        method,
        headers,
        body,
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch (_) {
      throw new Error("无法连接部署助手，请检查服务是否运行及网络连接。");
    }
    if (response.status === 401 && path !== "/login") {
      state.session = { initialized: true, authenticated: false };
      clearTimeout(pollTimer);
      if (dialog.open) closeDialog();
      render();
      throw new Error("登录已过期，请重新登录。");
    }
    if (opts.download && response.ok) return response.blob();
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.error)
      throw new Error(
        result?.error?.message ||
          "请求失败（HTTP " + response.status + "），请查看运行诊断。",
      );
    return result && Object.hasOwn(result, "data") ? result.data : result;
  }
  function busy(button, value) {
    if (!button) return;
    button.disabled = value;
    button.classList.toggle("is-loading", value);
    button.setAttribute("aria-busy", String(value));
  }
  async function action(button, work) {
    if (button?.disabled) return;
    busy(button, true);
    try {
      await work();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      if (button?.isConnected) busy(button, false);
    }
  }
  function badge(value, text) {
    return (
      '<span class="badge ' +
      e(value) +
      '">' +
      e(text || C.label(value)) +
      "</span>"
    );
  }
  function button(action, label, cls = "secondary", id = "") {
    return (
      '<button class="button ' +
      cls +
      '" data-action="' +
      action +
      '"' +
      (id ? ' data-id="' + e(id) + '"' : "") +
      (["apply-site", "delete-site"].includes(action) &&
      state.jobs.some((j) => ["queued", "running"].includes(j.state))
        ? ' disabled title="正在执行配置任务，请等待完成"'
        : "") +
      ">" +
      e(label) +
      "</button>"
    );
  }
  function empty(title, detail, control = "") {
    return (
      '<div class="empty"><span class="empty-icon" aria-hidden="true">◎</span><h3>' +
      e(title) +
      "</h3><p>" +
      e(detail) +
      "</p>" +
      control +
      "</div>"
    );
  }
  function heading(title, desc, controls = "") {
    return (
      '<div class="page-heading"><div><span class="eyebrow">HTTPS DEPLOY ASSISTANT</span><h1>' +
      e(title) +
      "</h1><p>" +
      e(desc) +
      '</p></div><div class="heading-actions">' +
      controls +
      "</div></div>"
    );
  }
  function field(label, name, value = "", opts = {}) {
    return (
      '<div class="field ' +
      (opts.full ? "full" : "") +
      '"><label for="field-' +
      name +
      '">' +
      e(label) +
      (opts.required ? ' <span aria-label="必填">*</span>' : "") +
      '</label><input id="field-' +
      name +
      '" name="' +
      name +
      '" type="' +
      (opts.type || "text") +
      '" value="' +
      e(value) +
      '" ' +
      (opts.required ? "required " : "") +
      (opts.placeholder ? 'placeholder="' + e(opts.placeholder) + '" ' : "") +
      (opts.autocomplete ? 'autocomplete="' + opts.autocomplete + '" ' : "") +
      (opts.extra || "") +
      ">" +
      (opts.help ? "<small>" + e(opts.help) + "</small>" : "") +
      "</div>"
    );
  }
  function closeDialog() {
    dialog.close();
    dialog.innerHTML = "";
  }
  function openDialog(title, body, wide = false) {
    dialog.className = wide ? "wide" : "";
    dialog.innerHTML =
      '<div class="dialog-heading"><h2 id="dialog-title">' +
      e(title) +
      '</h2><button class="icon-button" data-action="close-dialog" aria-label="关闭">×</button></div>' +
      body;
    dialog.showModal();
  }
  function modalForm(body, submit, kind, id = "") {
    return (
      '<form data-form="' +
      kind +
      '" data-id="' +
      e(id) +
      '"><div class="dialog-body"><div class="form-error" role="alert" tabindex="-1" hidden></div>' +
      body +
      '</div><div class="dialog-footer"><button type="button" class="button secondary" data-action="close-dialog">取消</button><button class="button primary" type="submit">' +
      e(submit) +
      "</button></div></form>"
    );
  }
  function formError(message) {
    const el = dialog.querySelector(".form-error");
    if (el) {
      el.textContent = message;
      el.hidden = false;
      el.focus();
    }
  }
  function renderLogin() {
    app.innerHTML =
      '<main id="main" class="auth-page"><section class="auth-story"><div class="brand"><span class="brand-mark">H</span><span>HTTPS 部署助手</span></div><div><span class="eyebrow">YOUR SITES. SECURELY CONNECTED.</span><h1>让域名到 HTTPS，<br>简单一点。</h1><p>集中连接 DNS、管理反向代理、查看证书状态。<br>给每个网站一个可靠的入口。</p><div class="auth-pills"><span>自动 DNS</span><span>Caddy HTTPS</span><span>多站点管理</span></div></div><small>独立网关管理 · 本地保存配置</small></section><section class="auth-card">' +
      (state.session?.initialized === false
        ? '<div class="auth-symbol">H</div><h2>先完成本机初始化</h2><p>管理员尚未创建。请在服务器终端运行安装器，按提示设置管理员和管理域名，完成后刷新本页。</p><div class="notice"><strong>手动初始化</strong><p>运行 <code>https-assistant init --help</code> 查看初始化方式。管理密码通过标准输入传入。</p></div>' +
          button("reconnect", "我已初始化，重新连接", "primary stretch")
        : '<div class="auth-symbol">H</div><h2>欢迎回来</h2><p>登录以管理网站、域名和证书。</p><form data-form="login"><div class="form-error" id="login-error" role="alert" hidden></div>' +
          field("管理员账号", "username", "", {
            required: true,
            autocomplete: "username",
          }) +
          field("密码", "password", "", {
            required: true,
            type: "password",
            autocomplete: "current-password",
          }) +
          '<button class="button primary stretch" type="submit">登录管理后台 <span aria-hidden="true">→</span></button></form>') +
      '<div class="auth-foot">' +
      e(state.session?.version || "") +
      "</div></section></main>";
  }
  function render() {
    if (!state.session?.authenticated) {
      renderLogin();
      return;
    }
    const page = navs.find((n) => n[0] === state.page) || navs[0];
    app.innerHTML =
      '<div class="workspace"><aside class="sidebar" aria-label="主导航"><a class="brand" href="#overview"><span class="brand-mark">H</span><span>HTTPS<span class="brand-sub">部署助手</span></span></a><div class="sidebar-caption">工作空间</div><nav>' +
      navs
        .map(
          (n) =>
            '<a href="#' +
            n[0] +
            '" class="nav-link ' +
            (state.page === n[0] ? "active" : "") +
            '" ' +
            (state.page === n[0] ? 'aria-current="page"' : "") +
            '><span class="nav-symbol" aria-hidden="true">' +
            n[2] +
            "</span><span>" +
            n[1] +
            "</span></a>",
        )
        .join("") +
      '</nav><div class="sidebar-bottom"><span class="status-dot"></span> 独立网关管理<span class="version">' +
      e(state.session.version || "") +
      '</span></div></aside><button class="nav-backdrop" data-action="toggle-nav" aria-label="关闭导航"></button><div class="main-shell"><header class="topbar"><div class="topbar-path"><button class="icon-button mobile-menu" data-action="toggle-nav" aria-label="打开导航" aria-expanded="false">☰</button><span>工作空间</span><span class="divider">/</span><strong>' +
      page[1] +
      '</strong></div><div class="account"><span class="avatar">' +
      e((state.session.username || "A").slice(0, 1).toUpperCase()) +
      '</span><span class="account-name">' +
      e(state.session.username || "管理员") +
      '</span><button class="icon-button" data-action="logout" aria-label="退出登录" title="退出登录">↪</button></div></header><main id="main" class="content" tabindex="-1">' +
      (state.error
        ? '<div class="notice error" role="alert">' +
          e(state.error) +
          " " +
          button("refresh", "重试") +
          "</div>"
        : "") +
      (state.busy
        ? '<div class="loading-line" role="status">正在加载最新数据…</div>'
        : "") +
      renderPage() +
      '<footer class="page-footer">HTTPS 部署助手 · 页面时间均为上海时间（UTC+8）</footer></main></div></div>';
  }
  function renderPage() {
    return (
      {
        sites: renderSites,
        providers: renderProviders,
        diagnostics: renderDiagnostics,
        backup: renderBackup,
        settings: renderSettings,
      }[state.page] || renderOverview
    )();
  }
  function stat(name, value, symbol, detail) {
    return (
      '<section class="stat-card"><div><span>' +
      e(name) +
      "</span><strong>" +
      e(value) +
      "</strong><small>" +
      e(detail) +
      '</small></div><span class="stat-icon" aria-hidden="true">' +
      symbol +
      "</span></section>"
    );
  }
  function renderOverview() {
    const s = state.status,
      c = s.caddy || {},
      sites = state.sites;
    return (
      heading(
        "网站入口，一目了然",
        "从域名解析到 HTTPS，把每个站点的实际状态放在一起。",
        button("refresh", "刷新状态") +
          button("new-site", "添加网站", "primary"),
      ) +
      '<section class="welcome-panel"><div><span class="eyebrow">CONNECTED & IN CONTROL</span><h2>为每个网站，建立安全连接。</h2><p>选择模板、连接 DNS，应用配置后查看证书和上游状态。</p><a href="#sites" class="text-link">管理我的网站 →</a></div><div class="welcome-art" aria-hidden="true"><span>H</span><i></i><i></i></div></section><div class="stats-grid">' +
      stat("网站总数", s.siteCount ?? sites.length, "◎", "已保存的网站配置") +
      stat(
        "已应用",
        s.appliedCount ?? sites.filter((x) => x.status === "applied").length,
        "◈",
        "配置已提交至 Caddy",
      ) +
      stat(
        "证书可用",
        sites.filter((x) => x.tlsStatus === "ready").length,
        "✓",
        "以网站检查结果为准",
      ) +
      stat(
        "DNS 连接",
        s.dnsProviderCount ?? state.providers.length,
        "⌘",
        "自动解析使用的连接",
      ) +
      '</div><div class="overview-grid"><section class="panel"><div class="panel-heading"><h2>网站状态</h2><a href="#sites" class="text-link">查看全部 →</a></div>' +
      siteTable(sites.slice(0, 5), true) +
      '</section><section class="panel"><div class="panel-heading"><h2>网关运行</h2>' +
      badge(c.available ? "ok" : "warning", c.available ? "可连接" : "待检查") +
      '</div><div class="gateway-summary"><span aria-hidden="true">⌁</span><h3>Caddy 服务</h3><p>' +
      e(c.message || "加载后显示网关运行状态。") +
      '</p></div><dl class="detail-list"><div><dt>管理域名</dt><dd>' +
      e(s.managementDomain || "未设置") +
      "</dd></div><div><dt>程序版本</dt><dd>" +
      e(s.version || state.session.version || "—") +
      '</dd></div></dl><a href="#diagnostics" class="button secondary stretch">查看运行诊断</a></section></div><section class="panel"><div class="panel-heading"><h2>最近操作</h2><span class="muted">任务状态自动更新</span></div>' +
      jobsList(state.jobs.slice(0, 6)) +
      "</section>"
    );
  }
  function siteTable(sites, short = false) {
    if (!sites.length)
      return empty(
        "还没有网站",
        "添加域名和上游服务，开始配置 HTTPS。",
        button("new-site", "添加第一个网站", "primary"),
      );
    return (
      '<div class="table-scroll"><table><thead><tr><th>网站 / 域名</th><th>配置</th><th>HTTPS 证书</th>' +
      (short ? "" : "<th>上游服务</th>") +
      '<th class="actions-cell">操作</th></tr></thead><tbody>' +
      sites
        .map(
          (s) =>
            '<tr><td><strong class="row-title">' +
            e(s.name) +
            '</strong><div class="domain-list">' +
            s.domains.map((d) => "<span>" + e(d) + "</span>").join("") +
            "</div>" +
            (!s.enabled ? '<span class="subtle-tag">已停用</span>' : "") +
            "</td><td>" +
            badge(s.status) +
            (s.lastError
              ? '<small class="error-text">' + e(s.lastError) + "</small>"
              : "") +
            "</td><td>" +
            badge(s.tlsStatus) +
            "</td>" +
            (short
              ? ""
              : "<td><code>" +
                e(s.upstream) +
                "</code><small>" +
                e(C.label(s.template)) +
                (s.streaming ? " · 流式响应" : "") +
                "</small></td>") +
            '<td class="actions-cell"><div class="row-actions">' +
            button("check-site", "检查", "text", s.id) +
            button("edit-site", "编辑", "text", s.id) +
            (short
              ? ""
              : button("apply-site", "应用", "text accent", s.id) +
                button("delete-site", "删除", "text danger", s.id)) +
            "</div></td></tr>",
        )
        .join("") +
      "</tbody></table></div>"
    );
  }
  function renderSites() {
    return (
      heading(
        "网站与域名",
        "管理域名、上游和 HTTPS。保存配置后，点击“应用”才会更新 DNS 与网关。",
        button("refresh", "刷新") + button("new-site", "添加网站", "primary"),
      ) +
      '<div class="notice"><strong>应用配置与证书就绪是两种状态。</strong><p>应用成功表示 Caddy 已加载配置；首次证书签发可能仍在进行，请点击“检查”确认 DNS、上游与实际 HTTPS。</p></div><section class="panel">' +
      siteTable(state.sites) +
      '</section><section class="panel"><div class="panel-heading"><h2>应用任务</h2><span class="muted">离开页面不会取消已提交任务</span></div>' +
      jobsList(state.jobs) +
      "</section>"
    );
  }
  function jobsList(jobs) {
    if (!jobs.length)
      return '<p class="panel-empty">尚无应用任务。保存网站并点击“应用”后，可在这里查看进度。</p>';
    return (
      '<ul class="jobs">' +
      jobs
        .map((j) => {
          const s = state.sites.find((s) => s.id === j.siteId);
          return (
            '<li><span class="job-indicator ' +
            e(j.state) +
            '"></span><div class="job-description"><strong>' +
            e(s ? s.name : "网站应用") +
            "</strong><p>" +
            e(j.message || j.stage || "等待更新") +
            "</p><small>" +
            e(C.date(j.createdAt)) +
            "</small></div>" +
            badge(j.state) +
            "</li>"
          );
        })
        .join("") +
      "</ul>"
    );
  }
  function renderProviders() {
    return (
      heading(
        "DNS 连接",
        "连接域名所在的 DNS 服务商，应用网站时自动创建或更新解析。",
        button("new-provider", "添加 DNS 连接", "primary"),
      ) +
      '<div class="notice"><strong>按域名区域授权即可</strong><p>Cloudflare 使用 API Token；阿里云使用 AccessKey。凭据加密保存在服务器，保存后只显示是否已配置。</p></div><div class="provider-grid">' +
      (state.providers.length
        ? state.providers
            .map(
              (p) =>
                '<section class="panel provider-card"><div class="provider-logo ' +
                e(p.type) +
                '">' +
                (p.type === "cloudflare" ? "CF" : "阿里") +
                '</div><div class="provider-title"><h2>' +
                e(p.name) +
                "</h2><span>" +
                e(C.label(p.type)) +
                "</span></div>" +
                badge(
                  p.hasCredentials ? "ok" : "warning",
                  p.hasCredentials ? "凭据已保存" : "缺少凭据",
                ) +
                '<dl class="detail-list"><div><dt>域名区域</dt><dd>' +
                e(p.zone) +
                "</dd></div><div><dt>最近更新</dt><dd>" +
                e(C.date(p.updatedAt)) +
                '</dd></div></dl><div class="provider-actions">' +
                button("test-provider", "测试连接", "secondary", p.id) +
                button("edit-provider", "编辑", "secondary", p.id) +
                button("delete-provider", "删除", "text danger", p.id) +
                "</div></section>",
            )
            .join("")
        : empty(
            "尚未添加 DNS 连接",
            "也可以手动配置域名解析，并在网站设置中选择“手动 DNS”。",
            button("new-provider", "添加连接", "primary"),
          )) +
      "</div>"
    );
  }
  function renderDiagnostics() {
    return (
      heading(
        "运行诊断",
        "检查网关配置与运行环境。具体网站的 DNS、上游和证书请在网站列表中检查。",
        button("run-diagnostics", "重新诊断", "primary"),
      ) +
      '<section class="panel">' +
      (state.diagnostics.length
        ? '<div class="diagnostic-list">' +
          state.diagnostics
            .map(
              (c) =>
                '<div class="diagnostic-item"><span class="check-symbol ' +
                e(c.status) +
                '">' +
                (c.status === "ok" ? "✓" : c.status === "error" ? "×" : "!") +
                "</span><div><h3>" +
                e(c.name) +
                "</h3><p>" +
                e(c.message) +
                "</p></div>" +
                badge(c.status) +
                "</div>",
            )
            .join("") +
          "</div>"
        : empty("等待运行诊断", "点击“重新诊断”检查当前环境。")) +
      "</section>"
    );
  }
  function renderBackup() {
    const b = state.backup;
    return (
      heading(
        "备份与恢复",
        "保存部署助手的站点、DNS 凭据及证书配置，便于迁移和重建。",
      ) +
      '<div class="notice warning"><strong>这是网关备份，不是业务系统整站备份。</strong><p>不包含被代理网站的数据库、会员、图片等业务数据。备份包含恢复所需的私密材料，请妥善保管，仅上传可信文件。</p></div><div class="backup-grid"><section class="panel backup-card"><span class="feature-icon" aria-hidden="true">▣</span><h2>下载当前网关备份</h2><p>导出部署助手配置及必要恢复材料，保存到你的设备。</p>' +
      button("download-backup", "下载备份文件", "primary") +
      '</section><section class="panel backup-card"><span class="feature-icon" aria-hidden="true">✓</span><h2>检查已有备份</h2><p>上传 ZIP 文件，查看版本和网站数量。此操作仅检查，不修改当前配置。</p><form data-form="inspect-backup"><label class="file-label" for="backup-file">选择网关备份 ZIP<input id="backup-file" name="file" type="file" accept=".zip,application/zip" required></label><button class="button secondary" type="submit">上传并查看摘要</button></form></section></div>' +
      (b
        ? '<section class="panel"><div class="panel-heading"><h2>备份摘要</h2>' +
          badge("ok", "已读取") +
          '</div><dl class="summary-grid"><div><dt>格式</dt><dd>' +
          e(b.format) +
          "</dd></div><div><dt>版本</dt><dd>" +
          e(b.version) +
          "</dd></div><div><dt>创建时间（上海）</dt><dd>" +
          e(C.date(b.createdAt)) +
          "</dd></div><div><dt>网站数量</dt><dd>" +
          e(b.siteCount) +
          "</dd></div><div><dt>DNS 连接数量</dt><dd>" +
          e(b.providerCount) +
          "</dd></div><div><dt>私密材料</dt><dd>" +
          e(b.includesSecrets ? "包含，请妥善保管" : "不包含") +
          "</dd></div></dl><p>" +
          e(b.message || "") +
          "</p></section>"
        : "") +
      '<section class="panel"><div class="panel-heading"><h2>恢复到服务器</h2><span class="subtle-tag">终端离线恢复</span></div><p class="section-intro">恢复会替换管理程序及证书配置，需在服务器终端完成。请按下方步骤操作。</p><ol class="steps"><li><strong>准备备份与新目录</strong><p>将备份上传到服务器，选择一个新的空数据目录；同时保留当前数据目录。</p></li><li><strong>恢复备份</strong><pre><code>https-assistant restore --data-dir /var/lib/https-assistant-restored --backup gateway-backup.zip</code></pre></li><li><strong>停止管理服务，切换数据目录，再启动</strong><p>按安装教程切换服务使用的数据目录，核对域名、解析和端口，再运行诊断及逐个网站检查。新服务器还需确认域名解析已指向新 IP。</p></li></ol></section>'
    );
  }
  function renderSettings() {
    const s = state.status;
    return (
      heading("管理设置", "管理管理员凭据与当前网关信息。") +
      '<div class="settings-grid"><section class="panel"><div class="panel-heading"><h2>账号安全</h2></div><dl class="detail-list"><div><dt>当前账号</dt><dd>' +
      e(state.session.username) +
      "</dd></div><div><dt>登录方式</dt><dd>服务器会话</dd></div></dl>" +
      button("change-password", "修改管理员密码") +
      '</section><section class="panel"><div class="panel-heading"><h2>部署信息</h2></div><dl class="detail-list"><div><dt>管理域名</dt><dd>' +
      e(s.managementDomain || "未设置") +
      "</dd></div><div><dt>程序版本</dt><dd>" +
      e(s.version || state.session.version || "—") +
      '</dd></div><div><dt>显示时区</dt><dd>Asia/Shanghai · UTC+8</dd></div></dl><p class="muted">管理域名、服务监听和数据目录在安装器及服务器服务配置中维护。</p></section></div>'
    );
  }
  async function refresh(show = true) {
    if (!state.session?.authenticated) return;
    const gen = ++generation;
    if (show) {
      state.busy = true;
      render();
    }
    const result = await Promise.allSettled([
      api("/status"),
      api("/sites"),
      api("/providers"),
      api("/jobs"),
    ]);
    if (gen !== generation || !state.session?.authenticated) return;
    ["status", "sites", "providers", "jobs"].forEach((key, i) => {
      if (result[i].status === "fulfilled")
        state[key] = result[i].value || (key === "status" ? {} : []);
    });
    state.error = result
      .filter((r) => r.status === "rejected")
      .map((r) => errorMessage(r.reason))
      .filter((v, i, a) => a.indexOf(v) === i)
      .join(" ");
    state.busy = false;
    render();
    schedulePoll();
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!state.session?.authenticated) return;
    pollTimer = setTimeout(
      async () => {
        try {
          state.jobs = (await api("/jobs")) || [];
          if (state.jobs.some((j) => ["queued", "running"].includes(j.state))) {
            if (["overview", "sites"].includes(state.page)) render();
          } else if (["overview", "sites"].includes(state.page)) {
            await refresh(false);
            return;
          }
        } catch (err) {
          if (state.session?.authenticated) toast(errorMessage(err), "error");
        }
        schedulePoll();
      },
      state.jobs.some((j) => ["queued", "running"].includes(j.state))
        ? 2000
        : 15000,
    );
  }
  function siteEditor(id) {
    const s = state.sites.find((x) => x.id === id) || {
      name: "",
      domains: [],
      template: "generic",
      upstream: "http://127.0.0.1:8080",
      providerId: "",
      ipv4: "",
      ipv6: "",
      enabled: true,
      streaming: false,
    };
    const body =
      '<div class="form-grid">' +
      field("网站名称", "name", s.name, {
        required: true,
        placeholder: "例如：我的业务系统",
      }) +
      field("上游服务地址", "upstream", s.upstream, {
        required: true,
        placeholder: "http://127.0.0.1:8080",
        help: "填写 Caddy 能访问到的服务，不填外部域名。",
      }) +
      '<div class="field full"><label for="field-domains">域名 <span aria-label="必填">*</span></label><textarea id="field-domains" name="domains" rows="2" required placeholder="app.example.com">' +
      e(s.domains.join("\n")) +
      '</textarea><small>每行一个完整域名，不含 https://、路径或通配符。</small></div><fieldset class="template-options full"><legend>网站模板</legend><label class="template-option"><input type="radio" name="template" value="generic" ' +
      (s.template === "generic" ? "checked" : "") +
      '><span><strong>通用网站</strong><small>常规 HTTP 服务、WebSocket 与 API</small></span></label><label class="template-option"><input type="radio" name="template" value="yoga" ' +
      (s.template === "yoga" ? "checked" : "") +
      '><span><strong>瑜伽系统</strong><small>后台、API、上传与敏感路径保护</small></span></label></fieldset><div class="field full"><label for="field-providerId">域名解析</label><select id="field-providerId" name="providerId"><option value="">手动 DNS · 我自行配置解析</option>' +
      state.providers
        .map(
          (p) =>
            '<option value="' +
            e(p.id) +
            '" ' +
            (s.providerId === p.id ? "selected" : "") +
            ">" +
            e(p.name) +
            " · " +
            e(p.zone) +
            "</option>",
        )
        .join("") +
      "</select><small>选择连接后，“应用”会更新 A / AAAA 记录。仅填写要管理的服务器地址。</small></div>" +
      field("服务器 IPv4", "ipv4", s.ipv4, {
        placeholder: "例如 203.0.113.10",
        help: "手动 DNS 时可留空。",
      }) +
      field("服务器 IPv6", "ipv6", s.ipv6, { placeholder: "可选" }) +
      '<label class="checkbox-field full"><input type="checkbox" name="streaming" ' +
      (s.streaming ? "checked" : "") +
      '><span><strong>启用流式响应</strong><small>适用于 SSE、AI 流式输出等长连接业务。</small></span></label><label class="checkbox-field full"><input type="checkbox" name="enabled" ' +
      (s.enabled ? "checked" : "") +
      '><span>启用这个网站</span></label></div><div class="notice compact">保存后再点击“应用”部署。首次签发证书需要正确 DNS 解析和可达的 80 / 443 端口。瑜伽系统的 APP_URL 和微信域名仍需在对应系统设置。</div>';
    openDialog(
      id ? "编辑网站" : "添加网站",
      modalForm(body, "保存配置", "site", id),
      true,
    );
  }
  function providerEditor(id) {
    const p = state.providers.find((x) => x.id === id) || {
      name: "",
      type: "cloudflare",
      zone: "",
      zoneId: "",
    };
    const body =
      '<div class="form-grid">' +
      field("连接名称", "name", p.name, {
        required: true,
        placeholder: "例如：主域名 DNS",
      }) +
      '<div class="field"><label for="field-type">DNS 服务商</label><select id="field-type" name="type" ' +
      (id ? "disabled" : "") +
      '><option value="cloudflare" ' +
      (p.type === "cloudflare" ? "selected" : "") +
      '>Cloudflare</option><option value="alidns" ' +
      (p.type === "alidns" ? "selected" : "") +
      ">阿里云 DNS</option></select>" +
      (id
        ? '<input type="hidden" name="type" value="' + e(p.type) + '">'
        : "") +
      "</div>" +
      field("域名区域", "zone", p.zone, {
        required: true,
        placeholder: "example.com",
        help: "填写服务商中管理的根域名区域。",
      }) +
      field("区域 ID（Cloudflare 可选）", "zoneId", p.zoneId || "", {
        help: "留空时服务端按域名查询。",
      }) +
      '<div class="credential-fields full" data-provider-fields="cloudflare" ' +
      (p.type !== "cloudflare" ? "hidden" : "") +
      ">" +
      field("API Token", "apiToken", "", {
        type: "password",
        autocomplete: "new-password",
        placeholder: id ? "留空保留已保存凭据" : "填写区域 DNS 编辑 Token",
        help: "需对应区域的 Zone:Read 和 DNS:Edit 权限。",
      }) +
      '</div><div class="credential-fields full" data-provider-fields="alidns" ' +
      (p.type !== "alidns" ? "hidden" : "") +
      ">" +
      field("AccessKey ID", "accessKeyId", "", {
        type: "password",
        autocomplete: "new-password",
        placeholder: id ? "留空保留已保存凭据" : "填写 AccessKey ID",
      }) +
      field("AccessKey Secret", "accessKeySecret", "", {
        type: "password",
        autocomplete: "new-password",
        placeholder: id ? "留空保留已保存凭据" : "填写 AccessKey Secret",
      }) +
      '</div></div><div class="notice compact">凭据保存后不会回显。' +
      (id ? "留空可保留原凭据。" : "保存后可点击“测试连接”验证授权。") +
      "</div>";
    openDialog(
      id ? "编辑 DNS 连接" : "添加 DNS 连接",
      modalForm(body, "保存连接", "provider", id),
      true,
    );
    dialog
      .querySelectorAll("[data-provider-fields]")
      .forEach((box) =>
        box
          .querySelectorAll("input")
          .forEach((input) => (input.disabled = box.hidden)),
      );
  }
  async function checkSite(control, id) {
    await action(control, async () => {
      const r = await api("/sites/" + encodeURIComponent(id) + "/check", {
          method: "POST",
          body: {},
        }),
        s = state.sites.find((x) => x.id === id);
      openDialog(
        "网站检查 · " + (s ? s.name : ""),
        '<div class="dialog-body"><div class="diagnostic-list">' +
          [
            ["dns", "域名解析"],
            ["upstream", "上游服务"],
            ["tls", "HTTPS 证书"],
          ]
            .map(([key, title]) => {
              const check = r[key] || {};
              return (
                '<div class="diagnostic-item"><span class="check-symbol ' +
                (check.ok ? "ok" : "warning") +
                '">' +
                (check.ok ? "✓" : "!") +
                "</span><div><h3>" +
                title +
                "</h3><p>" +
                e(check.message || "未返回检查结果") +
                "</p></div></div>"
              );
            })
            .join("") +
          "</div>" +
          (r.warnings || [])
            .map(
              (w) => '<div class="notice warning compact">' + e(w) + "</div>",
            )
            .join("") +
          '</div><div class="dialog-footer">' +
          button("close-dialog", "知道了", "primary") +
          "</div>",
        true,
      );
      await refresh(false);
    });
  }
  function confirmDelete(kind, id) {
    const site = kind === "site",
      item = (site ? state.sites : state.providers).find((x) => x.id === id);
    if (!item) return;
    openDialog(
      site ? "删除网站配置" : "删除 DNS 连接",
      modalForm(
        "<p>确认删除 <strong>" +
          e(item.name) +
          '</strong>？</p><p class="muted">' +
          (site
            ? "将删除网站的网关路由，保留后端服务、DNS 记录和已有证书。"
            : "已被网站引用的连接不能删除，请先调整对应网站。") +
          "</p>",
        "确认删除",
        "delete-" + kind,
        id,
      ),
    );
  }
  app.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (el) handleAction(el);
  });
  dialog.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (el) handleAction(el);
  });
  async function handleAction(el) {
    const name = el.dataset.action,
      id = el.dataset.id;
    if (name === "close-dialog") return closeDialog();
    if (name === "toggle-nav") {
      const workspace = document.querySelector(".workspace");
      workspace.classList.toggle("nav-open");
      document
        .querySelector(".mobile-menu")
        .setAttribute(
          "aria-expanded",
          String(workspace.classList.contains("nav-open")),
        );
      return;
    }
    if (name === "new-site") return siteEditor();
    if (name === "edit-site") return siteEditor(id);
    if (name === "new-provider") return providerEditor();
    if (name === "edit-provider") return providerEditor(id);
    if (name === "delete-site") return confirmDelete("site", id);
    if (name === "delete-provider") return confirmDelete("provider", id);
    if (name === "check-site") return checkSite(el, id);
    if (name === "refresh") return refresh();
    if (name === "reconnect") return start();
    if (name === "apply-site")
      return action(el, async () => {
        const job = await api("/sites/" + encodeURIComponent(id) + "/apply", {
          method: "POST",
          body: {},
        });
        toast(job.message || "应用任务已提交，请查看任务进度。");
        await refresh(false);
      });
    if (name === "test-provider")
      return action(el, async () => {
        const r = await api("/providers/" + encodeURIComponent(id) + "/test", {
          method: "POST",
          body: {},
        });
        toast(
          r.message || (r.ok ? "DNS 连接可用。" : "DNS 连接验证未通过。"),
          r.ok ? "success" : "error",
        );
      });
    if (name === "run-diagnostics")
      return action(el, async () => {
        const r = await api("/diagnostics");
        state.diagnostics = r.checks || [];
        render();
      });
    if (name === "logout")
      return action(el, async () => {
        await api("/logout", { method: "POST", body: {} });
        clearTimeout(pollTimer);
        generation++;
        state.session = { initialized: true, authenticated: false };
        state.sites = [];
        state.providers = [];
        state.jobs = [];
        state.backup = null;
        state.error = "";
        render();
      });
    if (name === "change-password")
      return openDialog(
        "修改管理员密码",
        modalForm(
          field("当前密码", "currentPassword", "", {
            required: true,
            type: "password",
            autocomplete: "current-password",
          }) +
            field("新密码", "newPassword", "", {
              required: true,
              type: "password",
              autocomplete: "new-password",
              extra: 'minlength="12"',
              help: "使用至少 12 位密码。",
            }) +
            field("再次输入新密码", "confirmPassword", "", {
              required: true,
              type: "password",
              autocomplete: "new-password",
            }),
          "更新密码",
          "password",
        ),
      );
    if (name === "download-backup")
      return action(el, async () => {
        const blob = await api("/backup", { download: true }),
          url = URL.createObjectURL(blob),
          a = document.createElement("a");
        a.href = url;
        a.download =
          "https-assistant-" +
          new Date().toISOString().replace(/[:.]/g, "-") +
          ".zip";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast("备份文件已准备下载，请确认保存在安全位置。");
      });
  }
  app.addEventListener("submit", handleSubmit);
  dialog.addEventListener("submit", handleSubmit);
  async function handleSubmit(event) {
    const form = event.target.closest("form[data-form]");
    if (!form) return;
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const data = new FormData(form),
      kind = form.dataset.form,
      id = form.dataset.id;
    if (kind === "login") {
      await action(submit, async () => {
        try {
          state.session = await api("/login", {
            method: "POST",
            body: {
              username: String(data.get("username")).trim(),
              password: String(data.get("password")),
            },
          });
          if (!state.session?.authenticated)
            state.session = await api("/session");
          if (!state.session.authenticated)
            throw new Error("登录未成功，请核对账号和密码。");
          render();
          await refresh();
        } catch (err) {
          const box = document.getElementById("login-error");
          if (box) {
            box.textContent = errorMessage(err);
            box.hidden = false;
          } else throw err;
        }
      });
      return;
    }
    if (kind === "inspect-backup") {
      await action(submit, async () => {
        const file = data.get("file");
        if (!file?.size) throw new Error("请先选择一个 ZIP 备份文件。");
        state.backup = await api("/backup/inspect", {
          method: "POST",
          body: data,
        });
        render();
        toast("已读取备份摘要，当前配置未改变。");
      });
      return;
    }
    let payload,
      path,
      method = "POST";
    if (kind === "site") {
      payload = C.sitePayload(data);
      const err = C.validateSite(payload);
      if (err) return formError(err);
      path = "/sites" + (id ? "/" + encodeURIComponent(id) : "");
      method = id ? "PUT" : "POST";
    }
    if (kind === "provider") {
      payload = C.providerPayload(data);
      if (!payload.name || !payload.zone)
        return formError("请填写连接名称和域名区域。");
      if (
        !id &&
        (payload.type === "cloudflare"
          ? !payload.credentials.apiToken
          : !payload.credentials.accessKeyId ||
            !payload.credentials.accessKeySecret)
      )
        return formError("请填写完整 DNS 凭据。");
      path = "/providers" + (id ? "/" + encodeURIComponent(id) : "");
      method = id ? "PUT" : "POST";
    }
    if (kind === "delete-site" || kind === "delete-provider") {
      path =
        (kind === "delete-site" ? "/sites/" : "/providers/") +
        encodeURIComponent(id);
      method = "DELETE";
    }
    if (kind === "password") {
      if (data.get("newPassword") !== data.get("confirmPassword"))
        return formError("两次输入的新密码不一致。");
      payload = {
        currentPassword: String(data.get("currentPassword")),
        newPassword: String(data.get("newPassword")),
      };
      path = "/password";
    }
    if (!path) return;
    busy(submit, true);
    try {
      await api(path, { method, body: payload || {} });
      closeDialog();
      toast(
        kind === "delete-site"
          ? "删除任务已提交，请在应用任务中查看结果。"
          : kind === "site"
            ? "网站配置已保存，点击“应用”开始部署。"
            : kind === "provider"
              ? "DNS 连接已保存。"
              : kind === "password"
                ? "管理员密码已更新。"
                : "已删除。",
      );
      await refresh(false);
    } catch (err) {
      formError(errorMessage(err));
    } finally {
      if (submit.isConnected) busy(submit, false);
    }
  }
  dialog.addEventListener("change", (event) => {
    if (event.target.name === "type")
      dialog.querySelectorAll("[data-provider-fields]").forEach((box) => {
        box.hidden = box.dataset.providerFields !== event.target.value;
        box
          .querySelectorAll("input")
          .forEach((input) => (input.disabled = box.hidden));
      });
  });
  window.addEventListener("hashchange", () => {
    state.page = navs.some((n) => n[0] === location.hash.slice(1))
      ? location.hash.slice(1)
      : "overview";
    render();
    if (
      state.page === "diagnostics" &&
      !state.diagnostics.length &&
      state.session?.authenticated
    )
      api("/diagnostics")
        .then((r) => {
          state.diagnostics = r.checks || [];
          if (state.page === "diagnostics") render();
        })
        .catch((err) => toast(errorMessage(err), "error"));
  });
  async function start() {
    try {
      state.session = await api("/session");
      state.page = navs.some((n) => n[0] === location.hash.slice(1))
        ? location.hash.slice(1)
        : "overview";
      render();
      if (state.session.authenticated) {
        await refresh();
        if (state.page === "diagnostics") {
          const r = await api("/diagnostics");
          state.diagnostics = r.checks || [];
          render();
        }
      }
    } catch (err) {
      app.innerHTML =
        '<main id="main" class="connection-error"><div class="auth-symbol">⌁</div><h1>暂时无法连接</h1><p>' +
        e(errorMessage(err)) +
        "</p>" +
        button("reconnect", "重新连接", "primary") +
        "</main>";
    }
  }
  document.querySelector(".skip-link").addEventListener("click", (event) => {
    event.preventDefault();
    const main = document.getElementById("main");
    if (main) {
      main.tabIndex = -1;
      main.focus();
    }
  });
  start();
})();
