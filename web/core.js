(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HTTPSCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const labels = {
    draft: "待应用",
    applied: "已应用",
    error: "异常",
    unchecked: "尚未检查",
    pending: "签发中",
    ready: "证书可用",
    active: "证书有效",
    inactive: "尚未上线",
    valid: "证书有效",
    expired: "已到期",
    expiring: "即将到期",
    managed: "平台托管",
    unavailable: "未能读取",
    unknown: "尚无结果",
    queued: "等待执行",
    running: "执行中",
    succeeded: "已完成",
    failed: "失败",
    ok: "正常",
    warning: "需留意",
    cloudflare: "Cloudflare",
    alidns: "阿里云 DNS",
    generic: "通用网站",
    yoga: "瑜伽系统",
  };
  function escape(value) {
    return String(value == null ? "" : value).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  }
  function label(value) {
    return labels[value] || "未知状态";
  }
  function date(value) {
    if (!value) return "—";
    const d = new Date(value);
    return Number.isNaN(d.getTime())
      ? "—"
      : new Intl.DateTimeFormat("zh-CN", {
          timeZone: "Asia/Shanghai",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }).format(d);
  }
  function domains(value) {
    return Array.from(
      new Set(
        String(value)
          .split(/[\s,，]+/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
  }
  function validateSite(site, mode) {
    if (!site.name.trim()) return "请填写站点名称。";
    if (!site.domains.length) return "请填写至少一个域名。";
    const domain =
      /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    if (site.domains.some((d) => !domain.test(d)))
      return "请输入完整域名，例如 app.example.com；无需填写 https://、端口或路径。";
    let url;
    try {
      url = new URL(site.upstream);
    } catch (_) {
      return "请填写有效的上游地址，例如 http://127.0.0.1:8080。";
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "" && url.pathname !== "/")
    )
      return "上游地址只支持 HTTP 或 HTTPS 主机和端口，不包含账号、路径或参数。";
    if (mode !== "cloudflare" && site.providerId && !site.ipv4 && !site.ipv6)
      return "选择自动 DNS 后，请填写要解析到的服务器 IPv4 或 IPv6。";
    for (const rule of site.routes || []) {
      if (!rule.pathPrefix.startsWith("/") || /[?#]/.test(rule.pathPrefix))
        return "路径前缀应以 / 开头，不含参数。";
      try {
        const u = new URL(rule.upstream);
        if (
          !["http:", "https:"].includes(u.protocol) ||
          u.username ||
          u.password ||
          u.search ||
          u.hash ||
          u.pathname !== "/"
        )
          throw Error();
      } catch {
        return "请填写有效的规则上游地址。";
      }
    }
    return "";
  }
  function sitePayload(form) {
    return {
      name: String(form.get("name") || "").trim(),
      domains: domains(form.get("domains") || ""),
      template: form.get("template") || "generic",
      upstream: String(form.get("upstream") || "").trim(),
      providerId: form.get("providerId") || "",
      ipv4: String(form.get("ipv4") || "").trim(),
      ipv6: String(form.get("ipv6") || "").trim(),
      enabled: form.has("enabled"),
      streaming: form.has("streaming"),
      routes: form
        .getAll("routePrefix")
        .map((pathPrefix, i) => ({
          id: form.getAll("routeId")[i] || "",
          pathPrefix: String(pathPrefix).trim(),
          upstream: String(form.getAll("routeUpstream")[i] || "").trim(),
          enabled: form.getAll("routeEnabled")[i] !== "false",
          stripPrefix: form.getAll("routeStrip")[i] === "true",
        })),
    };
  }
  function providerPayload(form) {
    const p = {
      name: String(form.get("name") || "").trim(),
      type: form.get("type"),
      zone: String(form.get("zone") || "").trim(),
      zoneId: String(form.get("zoneId") || "").trim(),
      credentials: {},
    };
    const keys = form.getAll("credentialKey");
    const fields = keys.length
      ? keys
      : p.type === "cloudflare"
        ? ["apiToken"]
        : ["accessKeyId", "accessKeySecret"];
    fields.forEach((key) => {
      if (form.get(key)) p.credentials[key] = String(form.get(key));
    });
    if (!Object.keys(p.credentials).length) delete p.credentials;
    return p;
  }
  function migrationTargetSummary(site, mode) {
    if (mode === "cloudflare") return "当前配置目标：绑定到当前 Worker，由 Cloudflare 自动管理解析；不写入服务器 IP。";
    return "当前配置目标：A → " + (site.ipv4 || "不配置") + "；AAAA → " + (site.ipv6 || "不配置");
  }
  function restoreResultMatches(result, taskId) {
    return !!result && result.id === taskId && typeof result.state === "string";
  }
  function restoreFinished(previous, next) {
    return previous === "pending" && next !== "pending";
  }
  function restoreControls(task, pending, now = Date.now()) {
    const idle = Number(task?.lease || 0) <= now;
    return {
      resume:
        task?.state === "pending" && idle && Number(pending?.lease || 0) <= now,
      cancel:
        ["pending", "failed", "needs_edit"].includes(task?.state) &&
        idle &&
        !pending,
    };
  }
  return {
    escape,
    label,
    date,
    domains,
    validateSite,
    sitePayload,
    providerPayload,
    restoreControls,
    restoreFinished,
    restoreResultMatches,
    migrationTargetSummary,
  };
});
