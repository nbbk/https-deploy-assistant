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
    logging: null,
    catalog: [],
    storage: [],
    plan: {},
    files: [],
    backupSource: null,
    selectedTarget: "",
    error: "",
    busy: false,
    certificates: [],
    migration: null,
    before: null,
  };
  const navs = [
    ["overview", "总览", "◈"],
    ["sites", "网站与域名", "◎"],
    ["providers", "DNS 连接", "⌘"],
    ["certificates", "证书管理", "◇"],
    ["diagnostics", "运行诊断", "⌁"],
    ["backup", "备份与恢复", "▣"],
    ["settings", "管理设置", "⚙"],
  ];
  let pollTimer = null,
    generation = 0,
    restoreRequestRunning = false;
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
      if (state.session?.authenticated) {
        state.session = {
          ...state.session,
          initialized: true,
          authenticated: false,
        };
        clearTimeout(pollTimer);
        if (dialog.open) closeDialog();
        render();
      }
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
      '<main id="main" class="auth-page"><section class="auth-story"><div class="brand"><span class="brand-mark">H</span><span>HTTPS 部署助手</span></div><div><span class="eyebrow">YOUR SITES. SECURELY CONNECTED.</span><h1>让域名到 HTTPS，<br>简单一点。</h1><p>集中连接 DNS、管理反向代理、查看证书状态。<br>给每个网站一个可靠的入口。</p><div class="auth-pills"><span>自动 DNS</span><span>自动 HTTPS</span><span>多站点管理</span></div></div><small>独立部署 · 配置自主管理</small></section><section class="auth-card">' +
      (state.session?.initialized === false
        ? '<div class="auth-symbol">H</div><h2>先完成本机初始化</h2><p>管理员尚未创建。请在服务器终端运行安装器，按提示设置管理员和管理域名，完成后刷新本页。</p><div class="notice"><strong>手动初始化</strong><p>运行 <code>https-assistant init --help</code> 查看初始化方式。管理密码通过标准输入传入。</p></div>' +
          button("reconnect", "我已初始化，重新连接", "primary stretch")
        : '<div class="auth-symbol">H</div><h2>欢迎回来</h2><p>登录以管理网站、域名和证书。</p><form data-form="login"><div class="form-error" id="login-error" role="alert" hidden></div>' +
          field(
            "管理员账号",
            "username",
            state.session?.authMode === "access-key" || mode() === "cloudflare"
              ? "admin"
              : "",
            {
              required: true,
              autocomplete: "username",
            },
          ) +
          field(
            state.session?.authMode === "access-key" || mode() === "cloudflare"
              ? "管理员访问密钥"
              : "密码",
            "password",
            "",
            {
              required: true,
              type: "password",
              autocomplete: "current-password",
            },
          ) +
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
        certificates: renderCertificates,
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
        "配置已提交至网关",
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
      '</div><div class="gateway-summary"><span aria-hidden="true">⌁</span><h3>HTTPS 网关</h3><p>' +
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
            (!s.enabled ? '<span class="subtle-tag">'+(s.status==='draft'?'草稿未启用':'已停用')+'</span>' : "") +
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
                button("quick-site", "更多操作", "text", s.id) +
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
        "添加网站后可测试连接并直接应用；已有域名可在“更多操作”中预览迁入。",
        button("refresh", "刷新") +
          button("batch-check", "批量检查") +
          button("new-site", "添加网站", "primary"),
      ) +
      '<div class="notice"><strong>应用配置与证书就绪是两种状态。</strong><p>应用成功表示网关已加载配置；首次证书签发可能仍在进行，请点击“检查”确认 DNS、上游与实际 HTTPS。</p></div><section class="panel">' +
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
      '<div class="notice"><strong>按域名区域授权即可</strong><p>支持国内外常用服务商，添加连接时会显示对应必填值和官方获取入口。凭据加密保存在服务器，保存后只显示是否已配置。</p></div><div class="provider-grid">' +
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
                e(providerLabel(p.type)) +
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
  function mode() {
    return (
      state.status.executionMode || state.session?.executionMode || "selfhost"
    );
  }
  function providerLabel(type) {
    return state.catalog.find((c) => c.id === type)?.label || C.label(type);
  }
  function download(blob, name) {
    const u = URL.createObjectURL(blob),
      a = document.createElement("a");
    a.href = u;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 1000);
  }
  function renderBackup() {
    const b = state.backup,
      p = state.plan,
      cf = mode() === "cloudflare";
    const choices = state.storage
      .map(
        (t) =>
          '<label class="check-row"><input type="checkbox" name="targetIds" value="' +
          e(t.id) +
          '" ' +
          ((p.targetIds || []).includes(t.id) ? "checked" : "") +
          " " +
          (cf && t.type === "local" ? "disabled" : "") +
          ">" +
          e(t.name) +
          " · " +
          e(t.type) +
          "</label>",
      )
      .join("");
    return (
      heading(
        "备份、恢复与迁移",
        "配置存储位置，自动备份，或选择文件恢复。",
        button("refresh-backup", "刷新") +
          button("recovery-before", "恢复前副本"),
      ) +
      '<div class="notice"><strong>' +
      (cf ? "Cloudflare 云端版" : "自有服务器版") +
      "</strong><p>备份包含网关配置及私密凭据，不包含被代理网站的业务数据库。" +
      (cf
        ? "证书由 Cloudflare 托管；本机表示下载到电脑，定时备份请选择远程存储。"
        : "完整备份包含 Caddy 证书；跨模式迁移使用配置迁移文件。") +
      '</p></div><div class="backup-grid"><section class="panel"><h2>手动备份</h2><p>下载到电脑或保存到已配置的位置。</p>' +
      button(
        "download-backup",
        cf ? "下载配置备份" : "下载完整备份",
        "primary",
      ) +
      " " +
      button("download-portable", "导出迁移配置") +
      '<form data-form="create-backup">' +
      choices +
      '<button class="button secondary" type="submit">备份到所选位置</button></form></section><section class="panel"><h2>上传恢复或迁移</h2><p>先读取摘要，确认后执行，不需要手填校验码。</p><form data-form="inspect-backup"><label class="file-label" for="backup-file">选择备份 ZIP 或迁移 JSON<input id="backup-file" name="file" type="file" accept=".zip,.json,application/zip,application/json" required></label><button class="button secondary" type="submit">上传并查看摘要</button></form></section></div>' +
      (b
        ? '<section class="panel"><h2>备份摘要</h2><dl class="summary-grid"><div><dt>格式</dt><dd>' +
          e(b.format || b.summary?.format) +
          "</dd></div><div><dt>创建时间（上海）</dt><dd>" +
          e(C.date(b.createdAt || b.summary?.createdAt)) +
          "</dd></div><div><dt>网站</dt><dd>" +
          e(b.siteCount ?? b.summary?.siteCount ?? "—") +
          "</dd></div><div><dt>DNS 连接</dt><dd>" +
          e(b.providerCount ?? b.summary?.providerCount ?? "—") +
          "</dd></div></dl><p>" +
          e(
            b.message ||
              "恢复前保留当前配置；迁移配置需要在目标环境重新应用站点。",
          ) +
          "</p>" +
          button("confirm-restore", "确认恢复 / 导入", "primary") +
          "</section>"
        : "") +
      '<section class="panel"><div class="panel-heading"><h2>存储位置</h2>' +
      button("new-storage", "添加位置", "primary") +
      '</div><div class="provider-grid">' +
      state.storage
        .map(
          (t) =>
            '<article class="provider-card"><h3>' +
            e(t.name) +
            "</h3><p>" +
            e(t.type) +
            " · " +
            e(t.bucket || "本机") +
            "</p><p>" +
            e(t.endpoint || "") +
            "</p>" +
            button("test-storage", "测试连接", "secondary", t.id) +
            " " +
            button("edit-storage", "编辑", "secondary", t.id) +
            " " +
            button("list-backups", "查看备份", "secondary", t.id) +
            " " +
            button("delete-storage", "删除", "text danger", t.id) +
            "</article>",
        )
        .join("") +
      '</div></section><section class="panel"><h2>自动备份</h2><form data-form="backup-plan"><div class="form-grid"><label class="check-row"><input type="checkbox" name="enabled" ' +
      (p.enabled ? "checked" : "") +
      '>启用自动备份</label><div class="field"><label>频率<select name="frequency"><option value="daily">每天</option><option value="weekly" ' +
      (p.frequency === "weekly" ? "selected" : "") +
      ">每周</option></select></label></div>" +
      field("上海时间", "time", p.time || "04:00", {
        type: "time",
        required: true,
      }) +
      '<div class="field"><label>每周执行日<select name="weekday">' +
      ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        .map(
          (d, i) =>
            '<option value="' +
            i +
            '" ' +
            (p.weekday === i ? "selected" : "") +
            ">" +
            d +
            "</option>",
        )
        .join("") +
      "</select></label></div>" +
      field("每个位置保留数量", "keep", p.keep || 30, {
        type: "number",
        required: true,
      }) +
      "</div>" +
      choices +
      '<button class="button primary" type="submit">保存自动备份</button></form><p>最近执行：' +
      e(C.date(p.lastRun?.at)) +
      '</p><pre class="backup-result">' +
      e(
        p.lastRun
          ? JSON.stringify(p.lastRun.results || p.lastRun, null, 2)
          : "尚无执行记录",
      ) +
      "</pre></section>" +
      renderRestoreTask() +
      '<section class="panel"><h2>位置中的备份</h2>' +
      '<div id="backup-files" aria-live="polite" aria-busy="false" data-target-id="' +
      e(state.selectedTarget) +
      '">' +
      renderBackupFiles() +
      "</div>" +
      "</section>"
    );
  }
  function renderBackupFiles() {
    return state.files
      .map(
        (f) =>
          '<div class="backup-file-row"><span>' +
          e(C.date(f.createdAt)) +
          " · " +
          e(f.key || f.name || f.id) +
          "</span>" +
          button("download-remote", "下载", "secondary", f.id) +
          " " +
          button("inspect-remote", "查看并恢复", "secondary", f.id) +
          "</div>",
      )
      .join("");
  }
  function renderRestoreTask() {
    const t = state.status.restoreTask || state.restoreTask;
    if (!t?.state) return "";
    return (
      '<section class="panel"><h2>恢复进度</h2>' +
      badge(
        t.state,
        {
          pending: "应用中",
          completed: "已完成",
          needs_edit: "需要调整迁移配置",
          succeeded: "已完成",
          cancelled: "已停止（保留当前进度）",
        }[t.state] || C.label(t.state),
      ) +
      "<p>" +
      e(t.message || t.error || "") +
      "</p>" +
      (t.state === "needs_edit"
        ? "<p>先检查目标环境的上游和域名，再应用导入的网站。</p>" +
          button("apply-restored", "应用迁移的网站", "primary")
        : "") +
      (t.state === "failed" ? button("resume-restore", "继续恢复") : "") +
      (mode() === "cloudflare" &&
      !restoreRequestRunning &&
      C.restoreControls(t, state.status.pending).cancel
        ? button("cancel-restore", "停止恢复（保留当前进度）", "secondary")
        : "") +
      "</section>"
    );
  }
  function storageEditor(id) {
    const t = state.storage.find((x) => x.id === id) || {
      name: "",
      type: "s3",
      prefix: "backups",
      region: "",
    };
    const body =
      '<div class="form-grid">' +
      field("位置名称", "name", t.name, { required: true }) +
      '<div class="field"><label>存储类型<select name="storageType">' +
      [
        ["local", "本机"],
        ["kodo", "七牛 Kodo"],
        ["r2", "Cloudflare R2"],
        ["s3", "通用 S3"],
      ]
        .map(
          ([v, n]) =>
            '<option value="' +
            v +
            '" ' +
            (t.type === v ? "selected" : "") +
            ">" +
            n +
            "</option>",
        )
        .join("") +
      "</select></label></div>" +
      field("Endpoint", "endpoint", t.endpoint || "", {
        placeholder: "https://s3.example.com",
        help: "填写 S3 API 地址，不是网页控制台或文件下载域名。",
      }) +
      field("Region", "region", t.region || "", {
        help: "R2 填 auto；七牛和 S3 按桶所属区域填写。",
      }) +
      field("Bucket", "bucket", t.bucket || "", {
        help: "本机位置无需填写远程桶。",
      }) +
      field("对象前缀", "prefix", t.prefix || "backups") +
      field("Access Key ID", "accessKeyId", "", {
        type: "password",
        placeholder: id ? "留空保留" : "",
      }) +
      field("Secret Access Key", "secretAccessKey", "", {
        type: "password",
        placeholder: id ? "留空保留" : "",
      }) +
      field("Session Token（可选）", "sessionToken", "", { type: "password" }) +
      '</div><div class="notice compact"><p>本机位置只需名称，文件保存在本工具的数据目录；Cloudflare 版本机表示下载到电脑，不支持定时落盘。远程位置使用私有桶，需读、写、列举和删除权限。</p><p><a href="https://developer.qiniu.com/kodo/4088/s3-access-domainname" target="_blank" rel="noopener">七牛区域地址 ↗</a> · <a href="https://developers.cloudflare.com/r2/api/s3/tokens/" target="_blank" rel="noopener">R2 凭据教程 ↗</a> · <a href="https://docs.aws.amazon.com/AmazonS3/latest/userguide/security-iam.html" target="_blank" rel="noopener">S3 权限说明 ↗</a></p></div>';
    openDialog(
      id ? "编辑存储位置" : "添加存储位置",
      modalForm(body, "保存位置", "storage", id),
      true,
    );
  }
  async function backupAction(name, id, el) {
    const known = [
      "refresh-backup",
      "new-storage",
      "edit-storage",
      "test-storage",
      "delete-storage",
      "list-backups",
      "download-remote",
      "inspect-remote",
      "download-portable",
      "confirm-restore",
      "apply-restored",
      "resume-restore",
      "cancel-restore",
    ];
    if (!known.includes(name)) return false;
    if (name === "new-storage" || name === "edit-storage") {
      storageEditor(id);
      return true;
    }
    await action(el, async () => {
      if (name === "refresh-backup") {
        await refresh(false);
        return;
      }
      if (name === "test-storage") {
        const r = await api("/storage/" + encodeURIComponent(id) + "/test", {
          method: "POST",
          body: {},
        });
        toast(r.message || "测试通过");
        return;
      }
      if (name === "delete-storage") {
        openDialog(
          "删除存储位置",
          modalForm(
            "<p>仅删除位置配置，不删除桶中的备份文件。确认删除？</p>",
            "删除位置",
            "delete-storage",
            id,
          ),
        );
        return;
      }
      if (name === "list-backups") {
        state.selectedTarget = id;
        const list = document.getElementById("backup-files");
        if (list) list.setAttribute("aria-busy", "true");
        try {
          state.files = await api(
            "/backups?targetId=" + encodeURIComponent(id),
          );
          if (list?.isConnected) {
            list.innerHTML = renderBackupFiles();
            list.dataset.targetId = id;
          }
        } finally {
          if (list?.isConnected) list.setAttribute("aria-busy", "false");
        }
        return;
      }
      if (name === "download-remote") {
        download(
          await api("/backups/" + encodeURIComponent(id) + "/download", {
            download: true,
          }),
          "https-assistant-backup." +
            (mode() === "cloudflare" ? "json" : "zip"),
        );
        return;
      }
      if (name === "inspect-remote") {
        state.backup = await api(
          "/backups/" + encodeURIComponent(id) + "/inspect",
          { method: "POST", body: {} },
        );
        state.backupSource = { remoteId: id };
        render();
        return;
      }
      if (name === "download-portable") {
        download(
          await api(
            mode() === "cloudflare" ? "/backup?portable=1" : "/backup/portable",
            { download: true },
          ),
          "https-assistant-migration.json",
        );
        return;
      }
      if (
        ["apply-restored", "resume-restore", "cancel-restore"].includes(name)
      ) {
        if (restoreRequestRunning) {
          toast("当前恢复步骤正在执行，请稍后。");
          return;
        }
        restoreRequestRunning = true;
        try {
          const verb =
            name === "apply-restored"
              ? "apply"
              : name === "cancel-restore"
                ? "cancel"
                : "resume";
          const task = await api("/backup/restore/" + verb, {
            method: "POST",
            body: {},
          });
          state.restoreTask = task;
          state.status.restoreTask = task;
          if (name === "cancel-restore")
            toast("已停止后续恢复，当前进度已保留。");
        } finally {
          restoreRequestRunning = false;
        }
        await refresh(false);
        return;
      }
      if (name === "confirm-restore") {
        openDialog(
          "确认恢复 / 迁移",
          modalForm(
            "<p>" +
              e(
                state.backup.message ||
                  "将恢复网关配置；系统先保留当前配置。迁移文件导入后需在目标环境应用网站。",
              ) +
              "</p><p>备份中的业务网站配置及凭据将被导入，目标管理入口保持不变。恢复后可能需要重新登录。</p>",
            "确认执行",
            "confirm-restore",
          ),
        );
      }
    });
    return true;
  }
  async function backupSubmit(kind, data, id, submit) {
    if (
      ![
        "storage",
        "delete-storage",
        "backup-plan",
        "create-backup",
        "confirm-restore",
      ].includes(kind)
    )
      return false;
    await action(submit, async () => {
      if (kind === "storage") {
        const credentials = {
          accessKeyId: String(data.get("accessKeyId") || ""),
          secretAccessKey: String(data.get("secretAccessKey") || ""),
          sessionToken: String(data.get("sessionToken") || ""),
        };
        const payload = {
          name: data.get("name"),
          type: data.get("storageType"),
          endpoint: data.get("endpoint"),
          region: data.get("region"),
          bucket: data.get("bucket"),
          prefix: data.get("prefix"),
        };
        if (credentials.accessKeyId || credentials.secretAccessKey)
          payload.credentials = credentials;
        await api("/storage" + (id ? "/" + encodeURIComponent(id) : ""), {
          method: id ? "PUT" : "POST",
          body: payload,
        });
        closeDialog();
        await refresh(false);
        toast("存储位置已保存");
      }
      if (kind === "delete-storage") {
        await api("/storage/" + encodeURIComponent(id), { method: "DELETE" });
        closeDialog();
        await refresh(false);
      }
      if (kind === "backup-plan") {
        await api("/backup/plan", {
          method: "PUT",
          body: {
            enabled: data.has("enabled"),
            frequency: data.get("frequency"),
            time: data.get("time"),
            weekday: Number(data.get("weekday")),
            targetIds: data.getAll("targetIds"),
            keep: Number(data.get("keep")),
          },
        });
        await refresh(false);
        toast("自动备份已保存");
      }
      if (kind === "create-backup") {
        const results = await api("/backups", {
          method: "POST",
          body: { targetIds: data.getAll("targetIds") },
        });
        const failed = (
          Array.isArray(results) ? results : results.results || []
        ).filter((x) => x.state === "failed");
        toast(
          failed.length
            ? failed.map((x) => x.message).join("；")
            : "备份已创建",
          failed.length ? "error" : "success",
        );
        await refresh(false);
      }
      if (kind === "confirm-restore") {
        const b = state.backup,
          source = state.backupSource;
        let path = "/backup/restore",
          body,
          headers = { "X-Backup-Checksum": b.checksum || "" };
        if (source?.remoteId) {
          path = "/backups/" + encodeURIComponent(source.remoteId) + "/restore";
          body = {};
        } else if (mode() === "cloudflare") {
          body = new FormData();
          body.set("file", source.file);
        } else
          body = {
            id: b.id || b.taskId,
            taskId: b.taskId || b.id,
            checksum: b.checksum,
          };
        state.restoreTask = await api(path, { method: "POST", headers, body });
        closeDialog();
        state.backup = null;
        render();
        toast("恢复已提交，可查看任务状态；完成后请重新登录。");
        if (mode() !== "cloudflare") pollRestore(state.restoreTask.id);
        else await refresh(false);
      }
    });
    return true;
  }
  async function pollRestore(taskId) {
    if (!state.session?.authenticated) return;
    try {
      const r = await api("/backup/restore/status");
      // The accepted task may not have written its first status yet; an older
      // restore result must not complete this task either.
      if (!C.restoreResultMatches(r, taskId)) {
        setTimeout(() => pollRestore(taskId), 1500);
        return;
      }
      state.restoreTask = r;
      if (state.page === "backup") render();
      if (["running", "pending", "queued"].includes(r.state))
        setTimeout(() => pollRestore(taskId), 1500);
      else
        toast(
          r.message ||
            (r.state === "succeeded"
              ? "恢复完成，请重新登录。"
              : "恢复任务已结束。"),
          r.state === "failed" ? "error" : "success",
        );
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  }
  function renderLogging() {
    const l = state.logging;
    if (!l)
      return '<section class="panel"><h2>日志与空间</h2><p>日志信息尚未读取，请刷新后重试。</p></section>';
    const cf = l.mode === "cloudflare";
    return (
      '<section class="panel"><div class="panel-heading"><h2>日志与空间</h2></div><p>' +
      (cf
        ? "Cloudflare 不使用本机日志磁盘；平台详细日志默认关闭。"
        : "标准 Linux 安装模板限制系统日志容量与保留时间。") +
      '</p><dl class="summary-grid">' +
      (cf
        ? "<div><dt>平台详细日志</dt><dd>" +
          (l.detailedPlatformLogs ? "已开启" : "关闭") +
          "</dd></div>"
        : "<div><dt>系统日志容量上限</dt><dd>约 " +
          e(Math.round(Number(l.systemLogMaxBytes || 0) / 1048576)) +
          " MB</dd></div><div><dt>系统日志保留</dt><dd>" +
          e(l.systemLogRetentionDays) +
          " 天</dd></div>") +
      "<div><dt>任务记录</dt><dd>" +
      e(l.taskCount) +
      " / " +
      e(l.taskLimit) +
      "</dd></div></dl>" +
      (!cf
        ? '<p class="muted">以上为标准服务模板配置；Windows 或自定义安装需以实际运行环境为准。</p>'
        : "") +
      button("clear-jobs", "清理已完成任务记录", "secondary") +
      '<p class="muted">保留运行中和排队任务，不删除证书、备份或网站配置。</p></section>'
    );
  }
  function renderSettings() {
    const s = state.status;
    return (
      heading("管理设置", "管理管理员凭据与当前网关信息。") +
      '<div class="settings-grid"><section class="panel"><div class="panel-heading"><h2>账号安全</h2></div><dl class="detail-list"><div><dt>当前账号</dt><dd>' +
      e(state.session.username) +
      "</dd></div><div><dt>登录方式</dt><dd>" +
      (state.session?.authMode === "access-key" || mode() === "cloudflare"
        ? "管理员访问密钥"
        : "管理员密码") +
      "</dd></div></dl>" +
      button(
        "change-password",
        state.session?.authMode === "access-key" || mode() === "cloudflare"
          ? "轮换管理员访问密钥"
          : "修改管理员密码",
      ) +
      '</section><section class="panel"><div class="panel-heading"><h2>部署信息</h2></div><dl class="detail-list"><div><dt>管理域名</dt><dd>' +
      e(s.managementDomain || "未设置") +
      "</dd></div><div><dt>程序版本</dt><dd>" +
      e(s.version || state.session.version || "—") +
      '</dd></div><div><dt>显示时区</dt><dd>Asia/Shanghai · UTC+8</dd></div></dl><p class="muted">管理域名、服务监听和数据目录在安装器及服务器服务配置中维护。</p></section></div>' +
      renderLogging()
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
      api("/provider-catalog"),
      api("/storage"),
      api("/backup/plan"),
      api("/logging"),
      api("/certificates"),
    ]);
    if (gen !== generation || !state.session?.authenticated) return;
    ["status", "sites", "providers", "jobs"].forEach((key, i) => {
      if (result[i].status === "fulfilled")
        state[key] = result[i].value || (key === "status" ? {} : []);
    });
    if (result[4].status === "fulfilled")
      state.catalog = result[4].value.providers || [];
    if (result[5].status === "fulfilled") state.storage = result[5].value || [];
    if (result[6].status === "fulfilled") state.plan = result[6].value || {};
    if (result[7].status === "fulfilled") state.logging = result[7].value;
    if (result[8].status === "fulfilled")
      state.certificates = result[8].value || [];
    if (mode() === "selfhost") {
      try {
        const restored = await api("/backup/restore/status");
        if (restored?.state) state.restoreTask = restored;
      } catch (_) {
        /* Optional status is absent before the first restore. */
      }
    }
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
    const activeJobs = state.jobs.some((j) =>
      ["queued", "running"].includes(j.state),
    );
    const activeRestore =
      mode() === "cloudflare" &&
      state.page === "backup" &&
      state.status.restoreTask?.state === "pending";
    // Idle screens do not poll. A task uses only its own status endpoint.
    if (!activeJobs && !activeRestore) return;
    pollTimer = setTimeout(async () => {
      try {
        if (activeRestore && state.page === "backup") {
          const previousRestoreState = state.status.restoreTask?.state;
          state.status = await api("/status");
          if (
            !restoreRequestRunning &&
            C.restoreControls(state.status.restoreTask, state.status.pending)
              .resume
          ) {
            restoreRequestRunning = true;
            try {
              const task = await api("/backup/restore/resume", {
                method: "POST",
                body: {},
              });
              state.status.restoreTask = task;
              state.restoreTask = task;
            } finally {
              restoreRequestRunning = false;
            }
          }
          if (
            C.restoreFinished(
              previousRestoreState,
              state.status.restoreTask?.state,
            )
          ) {
            // Refresh domain/provider caches once at the transition, then stop idle polling.
            await refresh(false);
            return;
          }
          render();
        } else if (activeJobs) {
          state.jobs = (await api("/jobs")) || [];
          if (
            !state.jobs.some((j) => ["queued", "running"].includes(j.state))
          ) {
            await refresh(false);
            return;
          }
          if (["overview", "sites"].includes(state.page)) render();
        }
      } catch (err) {
        if (state.session?.authenticated) toast(errorMessage(err), "error");
      }
      schedulePoll();
    }, 2500);
  }

  function renderRoutes(routes) {
    return (
      '<section class="route-editor"><h3>按路径分流（可选）</h3><p class="muted">最长路径段前缀优先；同长度按列表顺序。/api 匹配 /api 和 /api/…，不匹配 /apix。默认保留路径和参数。</p><div id="route-list">' +
      routes.map(routeRow).join("") +
      "</div>" +
      button("add-route", "添加路径规则") +
      "</section>"
    );
  }
  function routeRow(r = {}) {
    return (
      '<div class="route-row"><input type="hidden" name="routeId" value="' +
      e(r.id || "") +
      '">' +
      field("路径前缀", "routePrefix", r.pathPrefix || "/api", {
        required: true,
      }) +
      field("规则上游", "routeUpstream", r.upstream || "", {
        required: true,
        placeholder: "http://127.0.0.1:8081",
      }) +
      '<label>状态<select name="routeEnabled"><option value="true">启用</option><option value="false" ' +
      (r.enabled === false ? "selected" : "") +
      '>停用</option></select></label><label>转发路径<select name="routeStrip"><option value="false">保留完整路径</option><option value="true" ' +
      (r.stripPrefix ? "selected" : "") +
      '>移除匹配前缀</option></select></label><div class="row-actions">' +
      button("route-up", "上移", "text") +
      button("route-down", "下移", "text") +
      button("remove-route", "移除", "text danger") +
      "</div></div>"
    );
  }
  function renderCertificates() {
    const certs = state.certificates,
      warnings = certs.filter(
        (x) => typeof x.daysRemaining === "number" && x.daysRemaining <= 30,
      );
    return (
      heading(
        "证书管理",
        "查看检查结果与实际有效期；平台未提供期限时明确显示未知。",
        button("refresh", "刷新"),
      ) +
      (warnings.length
        ? '<div class="notice"><strong>' +
          warnings.length +
          " 个域名的证书已到期或将在30天内到期</strong><p>请检查解析和签发结果；这里不会发送外部邮件。</p></div>"
        : "") +
      '<section class="panel">' +
      (certs.length
        ? '<div class="table-scroll"><table><thead><tr><th>域名</th><th>状态</th><th>有效期</th><th>说明</th><th>操作</th></tr></thead><tbody>' +
          certs
            .map(
              (c) =>
                "<tr><td>" +
                e(c.domain) + ((c.active||c.applied)?"<small>当前运行</small>":c.draft?"<small>未应用草稿</small>":"") +
                "</td><td>" +
                badge(c.status) +
                "</td><td>" +
                (c.expiresAt ? C.date(c.expiresAt) : (mode()==="cloudflare"?"平台托管／尚无期限":"尚无可读取期限")) +
                (typeof c.daysRemaining === "number"
                  ? "<small>剩余 " + e(c.daysRemaining) + " 天</small>"
                  : "") +
                "</td><td>" +
                e(c.message || "") +
                (c.manualRenewReason || c.reason
                  ? "<small>" + e(c.manualRenewReason || c.reason) + "</small>"
                  : "") +
                (c.autoRenew
                  ? "<small>自动续期已由网关／平台管理</small>"
                  : "") +
                (mode() === "cloudflare"
                  ? '<a href="https://dash.cloudflare.com/" target="_blank" rel="noopener noreferrer">打开 Cloudflare 控制台 ↗</a>'
                  : "") +
                "<small>最近检查 " +
                C.date(c.checkedAt) +
                '</small></td><td><div class="row-actions">' +
                button("check-site", "重新检查", "text", c.siteId) +
                (c.retryable === false
                  ? ""
                  : button("retry-cert", mode() === "cloudflare" ? "重试验证" : "重试申请", "text", c.siteId)) +
                (c.manualRenewSupported
                  ? button(
                      "manual-renew",
                      "提前手动续期",
                      "text",
                      c.siteId + "|" + c.domain,
                    )
                  : "") +
                "</div></td></tr>",
            )
            .join("") +
          "</tbody></table></div>"
        : empty(
            "尚无证书检查记录",
            "添加网站并应用后，点击检查读取实际 HTTPS 状态。",
          )) +
      "</section>"
    );
  }
  async function featureAction(name, id, el) {
    if (name === "manual-renew") {
      const [siteId, domain] = id.split("|");
      openDialog(
        "提前手动续期",
        modalForm(
          "<p>为 " +
            e(domain) +
            ' 提交真实续期任务。签发结果和有效期以任务及重新检查为准。</p><input type="hidden" name="domain" value="' +
            e(domain) +
            '">',
          "确认提交续期",
          "manual-renew",
          siteId,
        ),
      );
      return true;
    }
    if (name === "add-route") {
      document
        .getElementById("route-list")
        .insertAdjacentHTML("beforeend", routeRow());
      return true;
    }
    if (["route-up", "route-down", "remove-route"].includes(name)) {
      const row = el.closest(".route-row");
      if (name === "remove-route") row.remove();
      else if (name === "route-up" && row.previousElementSibling)
        row.previousElementSibling.before(row);
      else if (name === "route-down" && row.nextElementSibling)
        row.nextElementSibling.after(row);
      return true;
    }
    if (name === "preview-site") {
      await action(el, async () => {
        const form = dialog.querySelector("form");
        const site = C.sitePayload(new FormData(form)),
          error = C.validateSite(site, mode());
        if (error) return formError(error);
        if (form.dataset.id) site.id = form.dataset.id;
        const r = await api("/sites/preview", {
          method: "POST",
          body: { site },
        });
        document.getElementById("site-preview").innerHTML =
          '<div class="notice"><strong>' +
          (r.valid ? "配置检查完成" : "请修正配置") +
          "</strong>" +
          (r.upstreams || [])
            .map(
              (x) =>
                "<p>" +
                e(x.url) +
                " · " +
                e(x.message || (x.ok ? "连接正常" : "连接失败")) +
                "</p>",
            )
            .join("") +
          (r.warnings || []).map((x) => "<p>" + e(x) + "</p>").join("") +
          "</div>";
      });
      return true;
    }
    if (name === "quick-site") {
      const s = state.sites.find((x) => x.id === id);
      openDialog(
        "维护 · " + s.name,
        '<div class="dialog-body"><div class="quick-actions">' +
          button("pause-site", "暂停并应用", "secondary", id) + button("resume-site", "恢复并应用", "secondary", id) +
          button("copy-site", "复制为新草稿", "secondary", id) +
          button("change-upstream", "更换后端并应用", "secondary", id) +
          button("migration-preview", "已有域名迁入", "secondary", id) +
          button("migration-undo", "撤回最近迁入", "secondary", id) +
          '</div><p class="muted">启停和更换后端会提交应用任务；任务成功后才代表生效。</p></div>',
      );
      return true;
    }
    if (["pause-site", "resume-site", "retry-cert"].includes(name)) {
      await action(el, async () => {
        const path =
          name === "retry-cert"
            ? "/certificates/" + encodeURIComponent(id) + "/retry"
            : "/sites/" +
              encodeURIComponent(id) +
              "/" +
              (name === "pause-site" ? "pause" : "resume");
        const job = await api(path, { method: "POST", body: {} });
        closeDialog();
        toast(job.message || "任务已提交，请查看执行结果。");
        await refresh(false);
      });
      return true;
    }
    if (name === "copy-site" || name === "change-upstream") {
      const s = state.sites.find((x) => x.id === id);
      openDialog(
        name === "copy-site" ? "复制网站为草稿" : "更换后端",
        modalForm(
          name === "copy-site"
            ? field("新网站名称", "name", s.name + " 副本", {
                required: true,
              }) +
                field("新域名", "domains", "", {
                  required: true,
                  help: "必须使用新域名；原域名绑定不会复制。",
                })
            : field("新上游地址", "upstream", s.upstream, { required: true }),
          name === "copy-site" ? "创建草稿" : "保存并应用",
          name,
          id,
        ),
      );
      return true;
    }
    if (name === "batch-check") {
      openDialog(
        "批量检查",
        modalForm(
          "<p>每批最多选择5个网站，逐项显示结果。</p>" +
            state.sites
              .map(
                (x) =>
                  '<label class="check-row"><input type="checkbox" name="ids" value="' +
                  e(x.id) +
                  '">' +
                  e(x.name) +
                  "</label>",
              )
              .join(""),
          "开始检查",
          "batch-check",
        ),
      );
      return true;
    }
    if (name === "migration-preview") {
      await action(el, async () => {
        const target = state.sites.find(site => site.id === id);
        if (!target) throw Error("网站已变更，请刷新后重新预览。");
        const r = await api(
          "/sites/" + encodeURIComponent(id) + "/migration/preview",
          { method: "POST", body: {} },
        );
        state.migration = { ...r, siteId: id };
        openDialog(
          "预览域名迁入",
          modalForm(
            "<p>" +
              e(r.message || "以下旧解析将按本网站配置迁入。确认前请核对。") +
              '</p><div class="table-scroll"><table><thead><tr><th>名称</th><th>类型</th><th>当前值</th></tr></thead><tbody>' +
              (r.records || [])
                .map(
                  (x) =>
                    "<tr><td>" +
                    e(x.name || x.domain) +
                    "</td><td>" +
                    e(x.type) +
                    "</td><td>" +
                    e(x.content || x.value) +
                    "</td></tr>",
                )
                .join("") +
              "</tbody></table></div>" +
              '<div class="notice compact"><strong>' + e(C.migrationTargetSummary(target, mode())) + '</strong></div>' +
              (r.canMigrate
                ? ""
                : '<p class="error-text">当前不能迁入，请先处理上述问题。</p>'),
            "确认替换并迁入",
            "migration-confirm",
            id,
          ),
        );
        if (!r.canMigrate)
          dialog.querySelector("[type=submit]").disabled = true;
      });
      return true;
    }
    if (name === "migration-undo") {
      openDialog(
        "撤回最近迁入",
        modalForm(
          "<p>恢复最近迁入前保存的解析值。若解析已被其他操作修改，系统会提示重新核对。</p>",
          "确认撤回",
          "migration-undo",
          id,
        ),
      );
      return true;
    }
    if (name === "recovery-before") {
      await action(el, async () => {
        state.before = await api("/backup/recovery-before");
        openDialog(
          "恢复前副本",
          '<div class="dialog-body">' +
            (state.before.available
              ? "<p>保存于 " +
                C.date(state.before.createdAt) +
                '，包含配置和敏感恢复材料，请妥善保管。</p><div class="row-actions">' +
                button("download-before", "下载副本") +
                button("inspect-before", "查看摘要并回退", "primary") +
                "</div>"
              : "<p>尚无恢复前副本。执行恢复前，系统会先准备当前配置副本。</p>") +
            "</div>",
        );
      });
      return true;
    }
    if (name === "download-before") {
      await action(el, async () =>
        download(
          await api("/backup/recovery-before/download", { download: true }),
          "https-assistant-before." +
            (mode() === "cloudflare" ? "json" : "zip"),
        ),
      );
      return true;
    }
    if (name === "inspect-before") {
      await action(el, async () => {
        const b = await api("/backup/recovery-before/download", {
          download: true,
        });
        state.backupSource = {
          file: new File(
            [b],
            "recovery-before." + (mode() === "cloudflare" ? "json" : "zip"),
          ),
        };
        state.backup = await api("/backup/recovery-before/inspect", {
          method: "POST",
          body: {},
        });
        closeDialog();
        location.hash = "backup";
        state.page = "backup";
        render();
      });
      return true;
    }
    return false;
  }
  async function featureSubmit(kind, data, id, submit) {
    if (
      ![
        "manual-renew",
        "copy-site",
        "change-upstream",
        "batch-check",
        "migration-confirm",
        "migration-undo",
      ].includes(kind)
    )
      return false;
    busy(submit, true);
    try {
      let r;
      if (kind === "manual-renew")
        r = await api("/certificates/renew", {
          method: "POST",
          body: { siteId: id, domain: String(data.get("domain")) },
        });
      if (kind === "copy-site")
        r = await api("/sites/" + encodeURIComponent(id) + "/copy", {
          method: "POST",
          body: {
            name: String(data.get("name") || ""),
            domains: C.domains(data.get("domains")),
          },
        });
      if (kind === "change-upstream")
        r = await api("/sites/" + encodeURIComponent(id) + "/upstream", {
          method: "POST",
          body: { upstream: String(data.get("upstream") || "").trim() },
        });
      if (kind === "migration-confirm" || kind === "migration-undo") {
        r = await api(
          "/sites/" +
            encodeURIComponent(id) +
            "/migration/" +
            (kind === "migration-confirm" ? "confirm" : "undo"),
          {
            method: "POST",
            body: {
              confirm: true,
              ...(kind === "migration-confirm"
                ? { token: state.migration.token }
                : {}),
            },
          },
        );
        if (r.ok === false) throw Error(r.message || "操作尚未完成，请重试");
      }
      if (kind === "batch-check") {
        const ids = data.getAll("ids");
        if (!ids.length || ids.length > 5)
          return formError("请选择1至5个网站。");
        r = await api("/sites/batch-check", { method: "POST", body: { ids } });
        openDialog(
          "批量检查结果",
          '<div class="dialog-body">' +
            (r.results || [])
              .map(
                (x) =>
                  '<div class="notice"><strong>' +
                  e(
                    state.sites.find((s) => s.id === x.siteId)?.name ||
                      x.siteId,
                  ) +
                  " · " +
                  (x.ok ? "通过" : "需处理") +
                  "</strong><p>" +
                  e(x.message || "") +
                  "</p>" +
                  e(JSON.stringify(x.checks || {})) +
                  "</div>",
              )
              .join("") +
            "</div>",
        );
        return true;
      }
      closeDialog();
      toast(
        r.message ||
          (kind === "copy-site"
            ? "已创建草稿，请检查后应用。"
            : "操作已提交，请查看实际任务结果。"),
      );
      await refresh(false);
    } catch (err) {
      formError(errorMessage(err));
    } finally {
      if (submit.isConnected) busy(submit, false);
    }
    return true;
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
      '<ol class="wizard-steps"><li>1 · 填写网站</li><li>2 · 测试连接</li><li>3 · 保存并应用</li></ol><div class="form-grid">' +
      field("网站名称", "name", s.name, {
        required: true,
        placeholder: "例如：我的业务系统",
      }) +
      field("上游服务地址", "upstream", s.upstream, {
        required: true,
        placeholder:
          mode() === "cloudflare"
            ? "https://origin.example.com"
            : "http://127.0.0.1:8080",
        help:
          mode() === "cloudflare"
            ? "填写独立公网 HTTPS 上游域名；内网服务需先配置 Tunnel。"
            : "填写网关能访问的业务服务地址。",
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
      "</select><small>选择对应域名区域的连接；Cloudflare 云端绑定要求此账户中的活动区域。自有服务器自动解析需填写 IP。</small></div>" +
      field("服务器 IPv4", "ipv4", s.ipv4, {
        placeholder: "例如 203.0.113.10",
        help: "手动 DNS 时可留空。",
      }) +
      field("服务器 IPv6", "ipv6", s.ipv6, { placeholder: "可选" }) +
      '<label class="checkbox-field full"><input type="checkbox" name="streaming" ' +
      (s.streaming ? "checked" : "") +
      '><span><strong>启用流式响应</strong><small>适用于 SSE、AI 流式输出等长连接业务。</small></span></label><label class="checkbox-field full"><input type="checkbox" name="enabled" ' +
      (s.enabled ? "checked" : "") +
      "><span>启用这个网站</span></label></div>" +
      renderRoutes(s.routes || []) +
      '<div id="site-preview" aria-live="polite"></div><div class="notice compact">保存并应用会启动部署任务；仅保存草稿不会改变线上配置。自有服务器签发证书需要 DNS 正确及 80 / 443 可达；Cloudflare 云端证书由平台托管。瑜伽系统的 APP_URL 和微信域名仍需在对应系统设置。</div>';
    openDialog(
      id ? "编辑网站" : "添加网站",
      modalForm(body, "保存并应用", "site", id).replace(
        '<button class="button primary" type="submit">',
        '<button type="button" class="button secondary" data-action="preview-site">测试连接</button><button type="submit" class="button secondary" name="intent" value="draft">仅保存草稿</button><button class="button primary" type="submit">',
      ),
      true,
    );
  }
  function providerEditor(id, selectedType) {
    const p = state.providers.find((x) => x.id === id) || {
      name: "",
      type: selectedType || "cloudflare",
      zone: "",
      zoneId: "",
    };
    const cat = state.catalog.find((x) => x.id === (selectedType || p.type));
    if (!cat) return toast("服务商目录尚未加载，请刷新后重试。", "error");
    const body =
      '<div class="form-grid">' +
      field("连接名称", "name", p.name, { required: true }) +
      '<div class="field"><label for="field-type">DNS 服务商</label><select id="field-type" name="type">' +
      state.catalog
        .map(
          (c) =>
            '<option value="' +
            e(c.id) +
            '" ' +
            (c.id === cat.id ? "selected" : "") +
            ">" +
            e(c.label) +
            "</option>",
        )
        .join("") +
      "</select></div>" +
      field("域名区域", "zone", p.zone, {
        required: true,
        placeholder: "example.com",
        help: "填写此服务商管理的域名区域。",
      }) +
      field("区域 ID", "zoneId", p.zoneId, {
        required: cat.zoneIdRequired,
        help: cat.zoneIdRequired
          ? "填写服务商控制台中的区域 ID。"
          : "可选；留空时按域名查询。",
      }) +
      cat.fields
        .map(
          (f) =>
            '<input type="hidden" name="credentialKey" value="' +
            e(f.key) +
            '">' +
            field(f.label, f.key, "", {
              type: f.secret ? "password" : "text",
              required: !id && f.required,
              autocomplete: "new-password",
              placeholder: id ? "留空保留已保存凭据" : "",
              help: f.help,
            }),
        )
        .join("") +
      '</div><div class="notice compact"><strong>获取凭据与权限</strong><p>' +
      e(cat.permissionHelp) +
      '</p><p><a href="' +
      e(cat.consoleUrl) +
      '" target="_blank" rel="noopener noreferrer">打开官方凭据控制台 ↗</a> · <a href="' +
      e(cat.docsUrl) +
      '" target="_blank" rel="noopener noreferrer">官方接口教程 ↗</a> · <a href="https://github.com/nbbk/https-deploy-assistant/blob/main/docs/providers.md#' +
      e(cat.id) +
      '" target="_blank" rel="noopener noreferrer">填写步骤 ↗</a></p>' +
      cat.limitations.map((x) => "<p>" + e(x) + "</p>").join("") +
      "<p>凭据保存后不会回显；编辑时全部留空可保留。</p></div>";
    openDialog(
      id ? "编辑 DNS 连接" : "添加 DNS 连接",
      modalForm(body, "保存连接", "provider", id),
      true,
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
    if (await featureAction(name, id, el)) return;
    if (name === "clear-jobs") {
      return action(el, async () => {
        await api("/jobs/clear", { method: "POST", body: {} });
        toast("已清理完成的任务记录；运行中任务保持不变。");
        await refresh(false);
      });
    }
    if (await backupAction(name, id, el)) return;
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
    if (name === "check-site") {
      await checkSite(el, id);
      state.certificates = await api("/certificates");
      if (state.page === "certificates" && !dialog.open) render();
      return;
    }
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
          field(
            state.session?.authMode === "access-key" || mode() === "cloudflare"
              ? "当前访问密钥"
              : "当前密码",
            "currentPassword",
            "",
            {
              required: true,
              type: "password",
              autocomplete: "current-password",
            },
          ) +
            field(
              state.session?.authMode === "access-key" ||
                mode() === "cloudflare"
                ? "新访问密钥（至少 43 位）"
                : "新密码",
              "newPassword",
              "",
              {
                required: true,
                type: "password",
                autocomplete: "new-password",
                extra: 'minlength="12"',
                help: "使用至少 12 位密码。",
              },
            ) +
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
          (mode() === "cloudflare" ? ".json" : ".zip");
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
    if (await featureSubmit(kind, data, id, submit)) return;
    if (await backupSubmit(kind, data, id, submit)) return;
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
        if (!file?.size) throw new Error("请先选择一个备份文件。");
        state.backupSource = { file };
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
      const err = C.validateSite(payload, mode());
      if (err) return formError(err);
      path = "/sites" + (id ? "/" + encodeURIComponent(id) : "");
      method = id ? "PUT" : "POST";
      if (event.submitter?.value !== "draft") {
        path = "/sites/save-apply";
        method = "POST";
        payload = { site: { ...payload, ...(id ? { id } : {}) } };
      }
    }
    if (kind === "provider") {
      payload = C.providerPayload(data);
      if (!payload.name || !payload.zone)
        return formError("请填写连接名称和域名区域。");
      const cat = state.catalog.find((c) => c.id === payload.type);
      if (!cat) return formError("请选择可用服务商。");
      if (
        (!id || payload.credentials) &&
        cat.fields.some((f) => f.required && !payload.credentials?.[f.key])
      )
        return formError("请填写完整 DNS 凭据；编辑时全部留空可保留原凭据。");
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
            ? event.submitter?.value === "draft"
              ? "网站草稿已保存。"
              : "部署任务已提交，请查看实际任务结果。"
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
    if (
      event.target.name === "type" &&
      dialog.querySelector('form[data-form="provider"]')
    ) {
      const form = dialog.querySelector("form"),
        id = form.dataset.id;
      const values = Object.fromEntries(new FormData(form));
      providerEditor(id, event.target.value);
      for (const name of ["name", "zone", "zoneId"])
        if (dialog.querySelector('[name="' + name + '"]'))
          dialog.querySelector('[name="' + name + '"]').value =
            values[name] || "";
    }
  });
  window.addEventListener("hashchange", () => {
    state.page = navs.some((n) => n[0] === location.hash.slice(1))
      ? location.hash.slice(1)
      : "overview";
    render();
    schedulePoll();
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
