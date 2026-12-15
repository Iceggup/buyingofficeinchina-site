/**
 * Buying Office in China — Worker entry point
 * ------------------------------------------------------------------
 * This site runs as a Cloudflare Worker with Static Assets (not Pages).
 * One script therefore handles both jobs:
 *
 *   1. /api/inquiry  POST  — receive an inquiry, store it in D1, email a copy
 *   2. /api/leads    GET   — export all inquiries as CSV (key-protected)
 *   3. /admin        GET   — the same leads as a readable inbox page, plus
 *                            POST to mark each one new / contacted / archived
 *                            (key-protected, same secret as /api/leads)
 *   4. everything else     — serve the static site through the ASSETS binding,
 *                            adding the security / cache headers that used to
 *                            live in the Pages-only _headers file.
 *
 * Bindings (declared in wrangler.jsonc):
 *   DB               D1 database binding  (required to store leads)
 *   ASSETS           static assets binding (auto-created)
 *   EMAIL            Cloudflare Email Sending binding (optional mail provider)
 *
 * Environment variables (Worker settings, not in this file):
 *   NOTIFY_TO        where the inquiry notification and daily digest go
 *   RESEND_API_KEY   optional alternate provider — if set, used when EMAIL is absent
 *   RESEND_FROM      optional sender override; default inquiries@buyingofficeinchina.com
 *   LEAD_EXPORT_KEY  shared secret for /api/leads and /api/digest; without it the endpoint is 404
 *
 * Dependency-free on purpose: no build step, no npm packages.
 */

const MAX = {
  company: 160,
  name: 120,
  email: 200,
  whatsapp: 60,
  country: 80,
  category: 60,
  specification: 4000,
  quantity: 300,
  destination_port: 160,
  delivery_window: 160,
  order_frequency: 60,
  inspection_needed: 40,
  notes: 4000
};

const REQUIRED = [
  "company", "name", "email", "country",
  "category", "specification", "quantity", "destination_port"
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RATE_LIMIT_PER_HOUR = 5;

/* ------------------------------ helpers ------------------------------ */

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Same as esc(), plus quotes. Required for anything interpolated into an
 * attribute value: a lead's company name is attacker-controlled text, and a
 * single `"` would otherwise close the attribute and let the rest of the
 * value be parsed as markup.
 */
function attr(s) {
  return esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function csvCell(v) {
  const s = String(v == null ? "" : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/**
 * Outbound mail: prefers the Cloudflare Email Sending binding when present,
 * falls back to Resend when its API key is configured. Throws if neither
 * provider is available, so callers can store the lead anyway and report it.
 */
async function sendMail(env, { to, subject, html, text, replyTo }) {
  const from = env.RESEND_FROM || "Inquiries <inquiries@buyingofficeinchina.com>";
  const plain = text || html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  if (env.EMAIL && typeof env.EMAIL.send === "function") {
    const msg = { to, from, subject, html, text: plain };
    if (replyTo) msg.replyTo = replyTo;
    await env.EMAIL.send(msg);
    return { provider: "cf-email" };
  }

  if (env.RESEND_API_KEY) {
    const body = { from, to: [to], subject, html };
    if (replyTo) body.reply_to = replyTo;
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (!resp.ok) throw new Error("resend-" + resp.status);
    return { provider: "resend" };
  }

  throw new Error("no-mail-provider");
}

function hasMailProvider(env) {
  return !!(env.EMAIL && typeof env.EMAIL.send === "function") || !!env.RESEND_API_KEY;
}

/** Security + cache headers, replacing the old Pages `_headers` file. */
function polish(response, pathname) {  const h = new Headers(response.headers);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");

  if (pathname.startsWith("/assets/")) {
    h.set("Cache-Control", "public, max-age=3600");
  } else if (pathname.endsWith(".html") || !pathname.split("/").pop().includes(".")) {
    h.set("Cache-Control", "public, max-age=0, must-revalidate");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h
  });
}

/* ------------------------------ endpoints ------------------------------ */

async function handleInquiry(request, env) {
  let raw;
  try {
    raw = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid request." }, 400);
  }

  // honeypot: bots fill every field — accept silently, store nothing
  if (String(raw.company_website || "").trim() !== "") {
    return json({ ok: true });
  }

  const data = {};
  for (const key of Object.keys(MAX)) {
    data[key] = String(raw[key] == null ? "" : raw[key]).trim().slice(0, MAX[key]);
  }

  const missing = REQUIRED.filter((k) => !data[k]);
  if (missing.length) {
    return json({ ok: false, error: "Please complete the required fields: " + missing.join(", ") + "." }, 422);
  }
  if (!EMAIL_RE.test(data.email)) {
    return json({ ok: false, error: "That email address does not look valid." }, 422);
  }
  if (String(raw.consent || "") !== "yes") {
    return json({ ok: false, error: "Please tick the confirmation box before sending." }, 422);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ipCountry = request.headers.get("CF-IPCountry") || "";
  const ua = (request.headers.get("User-Agent") || "").slice(0, 300);

  if (!env.DB) {
    return json({ ok: false, error: "Could not save your inquiry. Please message me on WhatsApp instead." }, 500);
  }

  try {
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM inquiries
        WHERE created_at > datetime('now', '-1 hour')
          AND (email = ?1 OR (ip <> '' AND ip = ?2))`
    ).bind(data.email, ip).first();

    if (recent && recent.n >= RATE_LIMIT_PER_HOUR) {
      return json({ ok: false, error: "Too many submissions from this address. Please message me on WhatsApp instead." }, 429);
    }

    await env.DB.prepare(
      `INSERT INTO inquiries
        (company, name, email, whatsapp, country, category, specification, quantity,
         destination_port, delivery_window, order_frequency, inspection_needed, notes,
         ip, ip_country, user_agent)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`
    ).bind(
      data.company, data.name, data.email, data.whatsapp, data.country, data.category,
      data.specification, data.quantity, data.destination_port, data.delivery_window,
      data.order_frequency, data.inspection_needed, data.notes, ip, ipCountry, ua
    ).run();
  } catch {
    return json({ ok: false, error: "Could not save your inquiry. Please try again, or message me on WhatsApp." }, 500);
  }

  // ---------- email notification (optional) ----------
  if (env.NOTIFY_TO) {
    const rows = [
      ["Company", data.company],
      ["Name", data.name],
      ["Email", data.email],
      ["WhatsApp", data.whatsapp || "—"],
      ["Country", data.country],
      ["Category", data.category],
      ["Quantity", data.quantity],
      ["Destination port", data.destination_port],
      ["Delivery window", data.delivery_window || "—"],
      ["Order frequency", data.order_frequency || "—"],
      ["Inspection needed", data.inspection_needed || "—"]
    ];

    const html =
      "<h2>New inquiry</h2><table cellpadding='6' style='border-collapse:collapse'>" +
      rows.map(([k, v]) =>
        `<tr><td style="border-bottom:1px solid #eee"><strong>${esc(k)}</strong></td><td style="border-bottom:1px solid #eee">${esc(v)}</td></tr>`
      ).join("") +
      "</table><h3>Specification</h3><pre style='white-space:pre-wrap;font-family:inherit'>" +
      esc(data.specification) + "</pre>" +
      (data.notes ? "<h3>Notes</h3><pre style='white-space:pre-wrap;font-family:inherit'>" + esc(data.notes) + "</pre>" : "") +
      `<p style="color:#777;font-size:12px">From ${esc(ip)} (${esc(ipCountry)})</p>`;

    try {
      await sendMail(env, {
        to: env.NOTIFY_TO,
        replyTo: data.email,
        subject: `Inquiry — ${data.company} (${data.country}) — ${data.category}`,
        html
      });
    } catch {
      // the lead is already stored; a failed notification must not fail the request
    }
  }

  return json({ ok: true });
}

async function handleLeads(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get("key");

  if (!env.LEAD_EXPORT_KEY || key !== env.LEAD_EXPORT_KEY) {
    return new Response("Not found", { status: 404 });
  }
  if (!env.DB) {
    return new Response("D1 binding DB is not configured", { status: 500 });
  }

  const status = url.searchParams.get("status");
  const stmt = status
    ? env.DB.prepare("SELECT * FROM inquiries WHERE status = ?1 ORDER BY created_at DESC").bind(status)
    : env.DB.prepare("SELECT * FROM inquiries ORDER BY created_at DESC");

  const { results } = await stmt.all();
  if (!results) return new Response("No data", { status: 500 });

  const cols = results.length
    ? Object.keys(results[0])
    : ["id", "created_at", "status", "company", "name", "email", "whatsapp", "country",
       "category", "specification", "quantity", "destination_port", "delivery_window",
       "order_frequency", "inspection_needed", "notes", "ip", "ip_country", "user_agent"];

  const csv = [cols.join(",")]
    .concat(results.map((r) => cols.map((c) => csvCell(r[c])).join(",")))
    .join("\r\n");

  return new Response("\uFEFF" + csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="inquiries.csv"',
      "Cache-Control": "no-store"
    }
  });
}

/* --------------------------- pageview log + daily digest --------------------------- */

/** Cookieless visitor approximation: djb2 over IP + UA, hex string. */
function hashVisitor(ip, ua) {
  const str = String(ip || "") + "|" + String(ua || "");
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

/** Only public HTML pages are logged; API, admin, assets and files are skipped. */
function isPublicPage(pathname) {
  if (pathname.startsWith("/api/") || pathname.startsWith("/admin") || pathname.startsWith("/assets/")) return false;
  const seg = pathname.split("/").pop() || "";
  if (seg.includes(".")) return false; // static assets, robots, sitemap, favicon
  return true;
}

async function logPageview(request, env) {
  if (!env.DB) return;
  const url = new URL(request.url);
  if (!isPublicPage(url.pathname)) return;
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ua = (request.headers.get("User-Agent") || "").slice(0, 300);
  const country = request.headers.get("CF-IPCountry") || "";
  const referrer = (request.headers.get("Referer") || "").slice(0, 300);
  try {
    await env.DB.prepare(
      `INSERT INTO pageviews (path, country, referrer, visitor_hash) VALUES (?1,?2,?3,?4)`
    ).bind(url.pathname, country, referrer, hashVisitor(ip, ua)).run();
  } catch { /* table missing or write failed — must not break the page */ }
}

async function oneRow(env, sql, binds) {
  const r = await env.DB.prepare(sql).bind(...(binds || [])).first();
  return r || {};
}

function digestCard(label, value) {
  return `<td style="padding:12px 16px;background:#faf7f1;border-radius:10px"><div style="font-size:12px;color:#7a7266">${label}</div><div style="font-size:22px;font-weight:700">${value}</div></td>`;
}

function digestTable(arr, label) {
  if (!arr.length) return "<p style='color:#777;font-size:13px'>过去 24 小时暂无数据</p>";
  return "<table cellpadding='6' style='border-collapse:collapse;margin:6px 0'>" +
    arr.map((r) =>
      `<tr><td style="border-bottom:1px solid #eee">${esc(label === "country" ? (r.country || "?") : r.path)}</td>` +
      `<td style="border-bottom:1px solid #eee;text-align:right">${r.n}</td></tr>`
    ).join("") + "</table>";
}

function buildDigestHtml(c, source) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#fff;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1b1815">
  <div style="max-width:640px;margin:0 auto;padding:24px 18px">
    <h2 style="margin:0 0 4px">站点日报 · buyingofficeinchina.com</h2>
    <p style="color:#777;font-size:13px;margin:0 0 18px">过去 24 小时${source === "manual" ? "（手动触发）" : ""} · UV 为无 Cookie 粗略估算（IP+UA）</p>
    <table cellpadding="10" style="border-collapse:separate;border-spacing:8px 0;margin:0 0 18px">
      <tr>${digestCard("页面浏览 PV", c.pv)}${digestCard("访客 UV", c.uv)}${digestCard("新增询盘", c.leads)}${digestCard("未处理询盘", c.outstanding)}</tr>
    </table>
    <p style="font-size:13px;color:#4a443c;margin:0 0 4px">近 7 天询盘：<strong>${c.weekLeads}</strong> 条</p>
    <h3 style="font-size:15px;margin:18px 0 6px">主要来源国</h3>
    ${digestTable(c.countries, "country")}
    <h3 style="font-size:15px;margin:18px 0 6px">热门页面</h3>
    ${digestTable(c.paths, "path")}
    <p style="color:#777;font-size:12px;margin-top:22px">收件箱：https://buyingofficeinchina.com/admin</p>
  </div></body></html>`;
}

async function runDigest(env, source) {
  if (!env.DB) return { ok: false, reason: "no-db" };

  const pv = await oneRow(env,
    `SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv FROM pageviews WHERE ts > datetime('now','-1 day')`);
  const leads = await oneRow(env,
    `SELECT COUNT(*) AS n, SUM(CASE WHEN status='new' THEN 1 ELSE 0 END) AS new FROM inquiries WHERE created_at > datetime('now','-1 day')`);
  const outstanding = await oneRow(env, `SELECT COUNT(*) AS n FROM inquiries WHERE status='new'`);
  const week = await oneRow(env, `SELECT COUNT(*) AS n FROM inquiries WHERE created_at > datetime('now','-7 days')`);

  const countries = (await env.DB.prepare(
    `SELECT country, COUNT(*) AS n FROM pageviews WHERE ts > datetime('now','-1 day') AND country <> '' GROUP BY country ORDER BY n DESC LIMIT 5`
  ).all()).results || [];
  const paths = (await env.DB.prepare(
    `SELECT path, COUNT(*) AS n FROM pageviews WHERE ts > datetime('now','-1 day') GROUP BY path ORDER BY n DESC LIMIT 5`
  ).all()).results || [];

  const counts = {
    pv: pv.pv || 0, uv: pv.uv || 0,
    leads: leads.n || 0, newLeads: leads.new || 0,
    outstanding: outstanding.n || 0, weekLeads: week.n || 0,
    countries, paths
  };

  if (!hasMailProvider(env) || !env.NOTIFY_TO) return { ok: false, reason: "no-mail-config", counts };

  try {
    await sendMail(env, {
      to: env.NOTIFY_TO,
      subject: `站点日报 · ${counts.pv} 次浏览 / ${counts.leads} 条询盘`,
      html: buildDigestHtml(counts, source)
    });
    return { ok: true, counts };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), counts };
  }
}

/* --------------------------- admin inbox (/admin) ---------------------------
 * A server-rendered lead inbox, protected by the same LEAD_EXPORT_KEY that
 * guards /api/leads. No email service, no third party, no extra cost: the
 * Worker already runs on every request, it just formats the D1 rows as a
 * readable page instead of a CSV download.
 *
 *   /admin?key=<LEAD_EXPORT_KEY>     first visit — sets a cookie so the
 *                                    bookmark can then be just /admin
 *   POST /admin  id + status         mark a lead new / contacted / archived
 *
 * Rows are rendered on the server, so the key never has to be echoed into
 * client-side JavaScript.
 * ------------------------------------------------------------------------- */

const ADMIN_COOKIE = "boic_admin";
const ADMIN_LIMIT = 300;
const STATUSES = ["new", "contacted", "archived"];
const STATUS_TEXT = { new: "新", contacted: "已联系", archived: "已归档" };

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

/** Public site palette, inlined so the page has zero external requests. */
const ADMIN_CSS = `
:root{--bg:#faf7f1;--card:#fff;--ink:#1b1815;--ink2:#4a443c;--muted:#7a7266;--line:#e7dfd2;
--accent:#a8562b;--accent-soft:#fbf1e8;--green:#2f6b4f;--red:#a3372a;
--mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,"Liberation Mono",Menlo,monospace}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
a{color:var(--accent)}
.wrap{max-width:980px;margin:0 auto;padding:28px 18px 80px}
.top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;
padding-bottom:16px;border-bottom:2px solid var(--ink);margin-bottom:18px}
h1{font-size:20px;margin:0;letter-spacing:-.01em}
h1 small{display:block;font-size:12px;font-weight:400;color:var(--muted);letter-spacing:.08em;text-transform:uppercase}
.actions{display:flex;gap:8px}
.btn{font-size:13px;font-weight:600;text-decoration:none;border:1px solid var(--line);
background:var(--card);color:var(--ink);border-radius:8px;padding:8px 13px;cursor:pointer}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.btn.p{background:var(--ink);border-color:var(--ink);color:#fff}
.btn.p:hover{background:var(--accent);border-color:var(--accent);color:#fff}
.stats{display:flex;flex-wrap:wrap;gap:18px;font-size:13px;color:var(--muted);margin:0 0 14px}
.stats b{font-family:var(--mono);color:var(--ink);font-size:15px}
#q{width:100%;font:inherit;font-size:14px;padding:11px 13px;border:1px solid var(--line);
border-radius:9px;background:var(--card);margin-bottom:16px}
#q:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:var(--accent)}
.row{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:12px}
.row[data-status=contacted]{border-left:3px solid var(--green)}
.row[data-status=archived]{opacity:.62}
.rh{display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;justify-content:space-between}
.row h3{margin:0;font-size:16.5px}
.when{font-family:var(--mono);font-size:12px;color:var(--muted);white-space:nowrap}
.meta{margin:4px 0 0;font-size:13px;color:var(--muted)}
.tag{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;
border-radius:99px;padding:3px 9px;background:#f0e9dd;color:var(--ink2)}
.tag.new{background:var(--accent-soft);color:var(--accent)}
.tag.contacted{background:#e6f0e9;color:var(--green)}
.contact{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 0}
.contact a,.contact span{font-family:var(--mono);font-size:12.5px;text-decoration:none;
border:1px solid var(--line);border-radius:7px;padding:5px 9px;background:var(--bg)}
.contact a:hover{border-color:var(--accent)}
details{margin-top:12px;border-top:1px dashed var(--line);padding-top:11px}
summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--ink2)}
pre{white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:12.5px;
background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:11px;margin:9px 0 0}
.mark{display:flex;gap:7px;margin-top:12px}
.mark button{font-size:11.5px;font-weight:600;border:1px solid var(--line);background:var(--bg);
border-radius:7px;padding:4px 10px;cursor:pointer;color:var(--ink2)}
.mark button:hover{border-color:var(--accent);color:var(--accent)}
.empty{text-align:center;color:var(--muted);padding:60px 20px;background:var(--card);
border:1px dashed var(--line-2,#d6cbb9);border-radius:12px;font-size:14.5px}
.login{max-width:420px;margin:60px auto}
.login input[type=password]{width:100%;font:inherit;font-size:14px;padding:11px 13px;
border:1px solid var(--line);border-radius:9px;margin:6px 0 14px}
.foot{margin-top:26px;font-size:12.5px;color:var(--muted);text-align:center}
@media print{body{background:#fff}.actions,#q,.mark{display:none}
.row{break-inside:avoid;border-color:#bbb}.tag{border:1px solid #999}}
`;

function adminHead(extra) {
  return [
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<meta name=\"robots\" content=\"noindex, nofollow\">",
    "<title>询盘收件箱 · Buying Office in China</title>",
    "<style>" + ADMIN_CSS + "</style>",
    extra || "",
    "</head><body><div class=\"wrap\">"
  ].join("");
}

const ADMIN_FOOT =
  "<p class=\"foot\">Buying Office in China · D1 直读，无第三方服务</p></div></body></html>";

function adminLogin(errorText) {
  return (
    adminHead("") +
    "<div class=\"login\">" +
    "<h1>询盘收件箱<small>Buying Office in China</small></h1>" +
    (errorText ? "<p style=\"color:#a3372a;font-size:13.5px\">" + esc(errorText) + "</p>" : "") +
    "<form method=\"get\" action=\"/admin\">" +
    "<label style=\"font-size:13px;font-weight:600\">导出密钥</label>" +
    "<input type=\"password\" name=\"key\" autofocus autocomplete=\"current-password\" placeholder=\"粘贴密钥后回车\">" +
    "<button class=\"btn p\" type=\"submit\" style=\"width:100%\">进入</button>" +
    "</form>" +
    "<p style=\"font-size:12.5px;color:#7a7266\">与 <code>/api/leads</code> 导出用的是同一个密钥（Cloudflare 里的 LEAD_EXPORT_KEY）。第一次输入正确后会记住 30 天，之后书签直接存 <code>/admin</code> 即可。</p>" +
    "</div>" + ADMIN_FOOT
  );
}

function waLink(raw) {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  return digits.length >= 7 ? "https://wa.me/" + digits : "";
}

/** "2026-09-29 01:42:18" (UTC, from datetime('now')) → ISO for client-side display */
function isoUtc(value) {
  const s = String(value || "").trim().replace(" ", "T");
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? s + "Z" : "";
}

function renderInquiry(r, key) {
  const iso = isoUtc(r.created_at);
  const status = STATUSES.includes(r.status) ? r.status : "new";
  const wa = waLink(r.whatsapp);

  const facts = [
    r.country, r.category, r.quantity, r.destination_port,
    r.delivery_window, r.order_frequency,
    r.inspection_needed ? "inspection: " + r.inspection_needed : ""
  ].filter(Boolean).map(esc).join(" · ");

  const detail = [];
  if (r.specification) detail.push("<strong>规格</strong><pre>" + esc(r.specification) + "</pre>");
  if (r.notes) detail.push("<strong>备注</strong><pre>" + esc(r.notes) + "</pre>");
  if (r.ip || r.ip_country) {
    detail.push("<pre style=\"background:none;border:0;padding:0;color:#7a7266\">来源 " +
      esc(r.ip || "?") + " (" + esc(r.ip_country || "?") + ")</pre>");
  }

  return [
    "<article class=\"row\" data-status=\"" + attr(status) + "\" data-search=\"" +
      attr([r.company, r.name, r.email, r.whatsapp, r.country, r.category,
            r.destination_port, r.specification, r.notes].join(" ").toLowerCase()) + "\">",
    "<div class=\"rh\"><div><h3>" + esc(r.company) + "</h3>",
    "<p class=\"meta\">" + facts + "</p></div>",
    "<div style=\"text-align:right\">",
    "<span class=\"tag " + attr(status) + "\">" + esc(STATUS_TEXT[status] || status) + "</span> ",
    "<span class=\"when\" data-utc=\"" + attr(iso) + "\">" + esc(r.created_at) + " UTC</span>",
    "</div></div>",
    "<div class=\"contact\">",
    "<a href=\"mailto:" + attr(r.email) + "\">" + esc(r.email) + "</a>",
    wa ? "<a href=\"" + attr(wa) + "\" target=\"_blank\" rel=\"noopener noreferrer\">WhatsApp " + esc(r.whatsapp) + "</a>"
       : (r.whatsapp ? "<span>" + esc(r.whatsapp) + "</span>" : ""),
    "<span>联系人 " + esc(r.name) + "</span>",
    "</div>",
    detail.length ? "<details><summary>规格 / 备注 / 来源</summary>" + detail.join("") + "</details>" : "",
    "<form class=\"mark\" method=\"post\" action=\"/admin\">",
    "<input type=\"hidden\" name=\"key\" value=\"" + attr(key) + "\">",
    "<input type=\"hidden\" name=\"id\" value=\"" + attr(r.id) + "\">",
    STATUSES.filter((s) => s !== status).map((s) =>
      "<button name=\"status\" value=\"" + attr(s) + "\">标记为" + esc(STATUS_TEXT[s]) + "</button>"
    ).join(""),
    "</form>",
    "</article>"
  ].join("");
}

function renderInbox(rows, key) {
  const nu = rows.filter((r) => (r.status || "new") === "new").length;

  const head =
    "<div class=\"top\"><h1>询盘收件箱<small>Buying Office in China</small></h1>" +
    "<div class=\"actions\">" +
    "<a class=\"btn\" href=\"/admin?key=" + encodeURIComponent(key) + "\">刷新</a>" +
    "<a class=\"btn p\" href=\"/api/leads?key=" + encodeURIComponent(key) + "\">下载 CSV</a>" +
    "<button class=\"btn\" type=\"button\" id=\"pb\">打印</button>" +
    "</div></div>" +
    "<div class=\"stats\"><span>共 <b>" + rows.length + "</b> 条</span>" +
    "<span>未处理 <b>" + nu + "</b> 条</span>" +
    (rows.length ? "<span>最近一条 <b>" + esc(rows[0].created_at) + " UTC</b></span>" : "") +
    "</div>";

  const body = rows.length
    ? "<input id=\"q\" type=\"search\" placeholder=\"搜索公司 / 国家 / 邮箱 / 关键词…\">" +
      "<div id=\"list\">" + rows.map((r) => renderInquiry(r, key)).join("") + "</div>"
    : "<div class=\"empty\">还没有询盘。<br>访客在 <code>/inquiry</code> 提交后，这里会立刻出现。</div>";

  const script =
    "<script>" +
    "(function(){var t=document.querySelectorAll('time[data-utc],[data-utc]');" +
    "for(var i=0;i<t.length;i++){var u=t[i].getAttribute('data-utc');if(!u)continue;" +
    "var d=new Date(u);if(isNaN(d))continue;" +
    "t[i].textContent=d.toLocaleString(undefined,{year:'numeric',month:'2-digit',day:'2-digit'," +
    "hour:'2-digit',minute:'2-digit'});}" +
    "var q=document.getElementById('q');" +
    "if(q){q.addEventListener('input',function(){var v=q.value.trim().toLowerCase();" +
    "var rows=document.querySelectorAll('#list .row');var n=0;" +
    "for(var i=0;i<rows.length;i++){var hit=!v||rows[i].getAttribute('data-search').indexOf(v)>-1;" +
    "rows[i].style.display=hit?'':'none';if(hit)n++;}" +
    "document.title=(n?n+' / ':'')+'询盘收件箱';});}" +
    // Print: the CSS already hides the chrome. Details are opened first so the
    // spec / notes text makes it onto the paper too.
    "var pb=document.getElementById('pb');" +
    "if(pb){pb.addEventListener('click',function(){" +
    "var d=document.querySelectorAll('#list details');" +
    "for(var i=0;i<d.length;i++){d[i].open=true;}" +
    "window.print();});}" +
    "})();" +
    "</script>";

  return adminHead("") + head + body + ADMIN_FOOT.replace("</div></body>", script + "</div></body>");
}

async function handleAdmin(request, env) {
  const url = new URL(request.url);

  // A POST carries the key in its body (that is how the status buttons work),
  // so the body has to be read before the key can be checked.
  let form = null;
  if (request.method === "POST") {
    try {
      form = await request.formData();
    } catch {
      return new Response("Bad form body.", { status: 400 });
    }
  }

  const key = url.searchParams.get("key")
    || getCookie(request, ADMIN_COOKIE)
    || (form ? String(form.get("key") || "") : "");

  if (!env.LEAD_EXPORT_KEY || key !== env.LEAD_EXPORT_KEY) {
    const wrong = url.searchParams.has("key") || form;
    return new Response(adminLogin(wrong ? "密钥不对，再试一次。" : ""), {
      status: wrong ? 401 : 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex, nofollow" }
    });
  }

  if (!env.DB) {
    return new Response("D1 binding DB is not configured", { status: 500 });
  }

  // ---- mark a lead's status ----
  if (form) {
    const id = parseInt(String(form.get("id") || ""), 10);
    const status = String(form.get("status") || "");
    if (Number.isInteger(id) && STATUSES.includes(status)) {
      try {
        await env.DB.prepare("UPDATE inquiries SET status = ?1 WHERE id = ?2").bind(status, id).run();
      } catch {
        // fall through — the redirect below re-renders whatever the table holds
      }
    }
    const back = new URL(request.url);
    back.searchParams.set("key", key);
    return Response.redirect(back.toString(), 303);
  }

  if (request.method !== "GET") {
    return new Response("Method not allowed.", { status: 405 });
  }

  let rows = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT * FROM inquiries ORDER BY created_at DESC, id DESC LIMIT " + ADMIN_LIMIT
    ).all();
    rows = results || [];
  } catch {
    return new Response("Could not read the inquiries table.", { status: 500 });
  }

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer"
  });
  headers.append(
    "Set-Cookie",
    ADMIN_COOKIE + "=" + encodeURIComponent(key) +
      "; Path=/admin; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax"
  );
  return new Response(renderInbox(rows, key), { headers });
}

/* ------------------------------ router ------------------------------ */

const APEX_HOST = "buyingofficeinchina.com";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Any sub-domain (www.…) redirects permanently to the apex host, so the
    // site is reachable at one canonical address only — no duplicate content,
    // no split links. Path and query string are preserved.
    if (url.hostname !== APEX_HOST && url.hostname.endsWith("." + APEX_HOST)) {
      const target = new URL(url.toString());
      target.hostname = APEX_HOST;
      target.protocol = "https:";
      target.port = "";
      return Response.redirect(target.toString(), 301);
    }

    if (path === "/admin") {
      return handleAdmin(request, env);
    }

    if (path === "/api/inquiry") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);
      return handleInquiry(request, env);
    }

    if (path === "/api/leads") {
      if (request.method !== "GET") return json({ ok: false, error: "Method not allowed." }, 405);
      return handleLeads(request, env);
    }

    if (path === "/api/digest") {
      if (request.method !== "GET") return json({ ok: false, error: "Method not allowed." }, 405);
      if (!env.LEAD_EXPORT_KEY || url.searchParams.get("key") !== env.LEAD_EXPORT_KEY) {
        return new Response("Not found", { status: 404 });
      }
      const res = await runDigest(env, "manual");
      return json(res, res.ok ? 200 : 500);
    }

    if (path.startsWith("/api/")) {
      return json({ ok: false, error: "Not found." }, 404);
    }

    // static site
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed.", { status: 405 });
    }

    if (request.method === "GET") await logPageview(request, env);

    const asset = await env.ASSETS.fetch(request);
    return polish(asset, path);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDigest(env, "cron"));
  }
};
