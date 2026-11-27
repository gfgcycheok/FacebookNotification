// Meta Monitor collector
// Pulls ad-account payment status, last Page post, and unread Messenger
// conversations from the Meta Graph API, writes data.json for the dashboard,
// and (when SEND_ALERTS=true) posts an alert digest to a Make webhook that
// emails it via Gmail.
//
// Env:
//   META_TOKEN        System-user access token (required)
//   ALERT_WEBHOOK     Make webhook URL for email alerts (optional)
//   SEND_ALERTS       "true" to send the digest this run
//   GRAPH_VERSION     default v23.0
//   UNREAD_ALERT_DAYS default 3
//   POST_WARN_DAYS    default 3
//   POST_ALERT_DAYS   default 7
//   DASHBOARD_URL     optional link included in the email

import { writeFile } from "node:fs/promises";

const TOKEN = process.env.META_TOKEN;
if (!TOKEN) {
  console.error("META_TOKEN is not set. Add it under repo Settings → Secrets → Actions.");
  process.exit(1);
}
const V = process.env.GRAPH_VERSION || "v23.0";
const BASE = `https://graph.facebook.com/${V}`;
const UNREAD_DAYS = Number(process.env.UNREAD_ALERT_DAYS || 3);
const POST_WARN = Number(process.env.POST_WARN_DAYS || 3);
const POST_ALERT = Number(process.env.POST_ALERT_DAYS || 7);
const NOW = Date.now();
const DAY = 86400000;
const errors = [];

// Meta account_status codes → label + severity
const ACCOUNT_STATUS = {
  1: ["Active", "good"],
  2: ["Disabled", "critical"],
  3: ["Unsettled (payment failed)", "critical"],
  7: ["Pending risk review", "serious"],
  8: ["Pending settlement", "serious"],
  9: ["In grace period (payment due)", "serious"],
  100: ["Pending closure", "serious"],
  101: ["Closed", "warning"],
  201: ["Any active", "good"],
  202: ["Any closed", "warning"],
};
const DISABLE_REASON = {
  0: "", 1: "Ads integrity policy", 2: "Ads IP review", 3: "Risk – payment",
  4: "Gray account shut down", 5: "Ads AFC review", 6: "Business integrity RAR",
  7: "Permanent close", 8: "Unused reseller account", 9: "Unused account",
  10: "Umbrella ad account", 11: "Business manager integrity policy",
  12: "Misrepresented ad account", 13: "AOAB deshare legal entity",
  14: "Ctx thread review", 15: "Compromised ad account",
};

async function graph(path, params = {}, token = TOKEN) {
  const url = path.startsWith("http") ? new URL(path) : new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (!url.searchParams.has("access_token")) url.searchParams.set("access_token", token);
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const msg = body.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return body;
}

async function graphAll(path, params, token, maxPages = 10) {
  const out = [];
  let page = await graph(path, params, token);
  for (let i = 0; i < maxPages; i++) {
    out.push(...(page.data || []));
    const next = page.paging?.next;
    if (!next) break;
    page = await graph(next, {}, token);
  }
  return out;
}

const daysSince = (iso) => (iso ? (NOW - new Date(iso).getTime()) / DAY : null);
const minor = (v) => (v == null ? null : Number(v) / 100); // Graph returns minor units

// ---------- 1. Ad accounts / payments ----------
async function collectAdAccounts() {
  let accounts = [];
  try {
    accounts = await graphAll("me/adaccounts", {
      fields: [
        "name", "account_id", "account_status", "disable_reason", "currency",
        "balance", "amount_spent", "spend_cap", "funding_source_details",
        "business{name}", "insights.date_preset(yesterday){spend}",
      ].join(","),
      limit: "100",
    });
  } catch (e) {
    errors.push(`Ad accounts: ${e.message}`);
    return [];
  }
  return accounts.map((a) => {
    const [label, sev] = ACCOUNT_STATUS[a.account_status] || [`Status ${a.account_status}`, "warning"];
    const reason = DISABLE_REASON[a.disable_reason] ?? `Reason ${a.disable_reason}`;
    const spendYday = Number(a.insights?.data?.[0]?.spend || 0);
    const capLeft = a.spend_cap && Number(a.spend_cap) > 0
      ? minor(Number(a.spend_cap) - Number(a.amount_spent || 0)) : null;
    let severity = sev;
    const flags = [];
    if (sev !== "good") flags.push(label + (reason ? ` – ${reason}` : ""));
    if (capLeft != null && capLeft <= 0) { flags.push("Spend cap reached"); severity = "critical"; }
    if (sev === "good" && spendYday === 0) flags.push("No spend yesterday");
    if (severity === "good" && flags.length) severity = "warning";
    return {
      id: a.account_id,
      name: a.name,
      business: a.business?.name || "",
      currency: a.currency,
      status: label,
      disable_reason: reason,
      severity,
      flags,
      balance_due: minor(a.balance),
      spend_yesterday: spendYday,
      spend_cap_left: capLeft,
      funding: a.funding_source_details?.display_string || "",
      link: `https://adsmanager.facebook.com/adsmanager/manage/billing?act=${a.account_id}`,
    };
  });
}

// ---------- 2 & 3. Pages: last post + unread inbox ----------
async function collectPages() {
  let pages = [];
  try {
    pages = await graphAll("me/accounts", { fields: "id,name,access_token,link", limit: "100" });
  } catch (e) {
    errors.push(`Pages: ${e.message}`);
    return [];
  }

  const results = [];
  for (const p of pages) {
    const row = {
      id: p.id, name: p.name,
      page_link: p.link || `https://facebook.com/${p.id}`,
      inbox_link: `https://business.facebook.com/latest/inbox/all?asset_id=${p.id}`,
      last_post_at: null, last_post_link: null, last_post_text: "", days_since_post: null,
      post_severity: "unknown",
      unread_threads: 0, unread_over_limit: 0, oldest_unread_days: null,
      inbox_severity: "good", errors: [],
    };
    const ptoken = p.access_token || TOKEN;

    try {
      const posts = await graph(`${p.id}/published_posts`, {
        fields: "created_time,permalink_url,message", limit: "1",
      }, ptoken);
      const last = posts.data?.[0];
      if (last) {
        row.last_post_at = last.created_time;
        row.last_post_link = last.permalink_url;
        row.last_post_text = (last.message || "").slice(0, 90);
        row.days_since_post = Math.floor(daysSince(last.created_time) + 0.01);
      }
      const d = row.days_since_post;
      row.post_severity = d == null ? "critical" : d >= POST_ALERT ? "critical" : d >= POST_WARN ? "warning" : "good";
    } catch (e) {
      row.errors.push(`Posts: ${e.message}`);
    }

    try {
      // Conversations are returned newest-first; stop after ~60 days of history.
      let page = await graph(`${p.id}/conversations`, {
        fields: "updated_time,unread_count", limit: "100",
      }, ptoken);
      for (let i = 0; i < 5; i++) {
        let stop = false;
        for (const c of page.data || []) {
          const age = daysSince(c.updated_time);
          if (age > 60) { stop = true; break; }
          if (c.unread_count > 0) {
            row.unread_threads++;
            if (age >= UNREAD_DAYS) row.unread_over_limit++;
            if (row.oldest_unread_days == null || age > row.oldest_unread_days) row.oldest_unread_days = age;
          }
        }
        if (stop || !page.paging?.next) break;
        page = await graph(page.paging.next, {}, ptoken);
      }
      if (row.oldest_unread_days != null) row.oldest_unread_days = Math.floor(row.oldest_unread_days + 0.01);
      row.inbox_severity = row.unread_over_limit > 0 ? "critical" : row.unread_threads > 0 ? "warning" : "good";
    } catch (e) {
      row.errors.push(`Inbox: ${e.message}`);
      row.inbox_severity = "unknown";
    }
    results.push(row);
  }
  return results;
}

// ---------- Email digest ----------
function buildEmail(data) {
  const pay = data.ad_accounts.filter((a) => a.severity === "critical" || a.severity === "serious");
  const unread = data.pages.filter((p) => p.unread_over_limit > 0);
  const stale = data.pages.filter((p) => p.post_severity === "critical");
  if (!pay.length && !unread.length && !stale.length && !data.errors.length) return null;

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const td = 'style="padding:6px 10px;border-bottom:1px solid #e7e7e7;font-size:13px"';
  const table = (head, rows) => `<table style="border-collapse:collapse;width:100%;font-family:Calibri,Arial,sans-serif">
    <tr>${head.map((h) => `<th align="left" ${td}>${h}</th>`).join("")}</tr>
    ${rows.map((r) => `<tr>${r.map((c) => `<td ${td}>${c}</td>`).join("")}</tr>`).join("")}</table>`;

  let html = `<div style="font-family:Calibri,Arial,sans-serif;color:#191919">
    <h2 style="margin:0 0 4px">Meta Monitor – daily alert</h2>
    <p style="color:#666;margin:0 0 16px">${new Date(data.generated_at).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur" })} (MYT)</p>`;
  if (unread.length) {
    html += `<h3>💬 Unread messages older than ${UNREAD_DAYS} days</h3>` + table(
      ["Page", "Unread > " + UNREAD_DAYS + "d", "Oldest", ""],
      unread.map((p) => [esc(p.name), p.unread_over_limit, `${p.oldest_unread_days} days`, `<a href="${p.inbox_link}">Open inbox</a>`]));
  }
  if (pay.length) {
    html += `<h3>💳 Payment / account issues</h3>` + table(
      ["Ad account", "Status", "Balance due", ""],
      pay.map((a) => [esc(a.name), esc(a.flags.join("; ")), a.balance_due != null ? `${a.currency} ${a.balance_due.toFixed(2)}` : "–", `<a href="${a.link}">Billing</a>`]));
  }
  if (stale.length) {
    html += `<h3>📅 Pages with no post in ${POST_ALERT}+ days</h3>` + table(
      ["Page", "Last post", "Days ago"],
      stale.map((p) => [esc(p.name), p.last_post_at ? p.last_post_at.slice(0, 10) : "None found", p.days_since_post ?? "–"]));
  }
  if (data.errors.length) html += `<h3>⚠️ Collection errors</h3><ul>${data.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`;
  const dash = process.env.DASHBOARD_URL || "https://gfg-fb-monitor-2611.netlify.app";
  html += `<p><a href="${dash}">Open the dashboard →</a></p>`;
  html += `</div>`;

  const bits = [];
  if (unread.length) bits.push(`${unread.reduce((s, p) => s + p.unread_over_limit, 0)} unread >${UNREAD_DAYS}d`);
  if (pay.length) bits.push(`${pay.length} payment issue${pay.length > 1 ? "s" : ""}`);
  if (stale.length) bits.push(`${stale.length} stale Page${stale.length > 1 ? "s" : ""}`);
  return { subject: `[Meta Monitor] ${bits.join(" · ") || "collection errors"}`, html };
}

// ---------- Run ----------
const [ad_accounts, pages] = await Promise.all([collectAdAccounts(), collectPages()]);
for (const p of pages) for (const e of p.errors) errors.push(`${p.name} – ${e}`);

const data = {
  generated_at: new Date(NOW).toISOString(),
  thresholds: { unread_alert_days: UNREAD_DAYS, post_warn_days: POST_WARN, post_alert_days: POST_ALERT },
  ad_accounts, pages, errors,
};
await writeFile(new URL("../data.json", import.meta.url), JSON.stringify(data, null, 2));
console.log(`Wrote data.json: ${ad_accounts.length} ad accounts, ${pages.length} pages, ${errors.length} errors`);

if (process.env.SEND_ALERTS === "true" && process.env.ALERT_WEBHOOK) {
  const mail = buildEmail(data);
  if (mail) {
    const r = await fetch(process.env.ALERT_WEBHOOK, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mail),
    });
    console.log(`Alert sent: ${mail.subject} (webhook ${r.status})`);
  } else {
    console.log("Nothing to alert today.");
  }
}
