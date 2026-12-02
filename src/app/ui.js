(() => {
const E = Engine;
const DEFAULTS = {
  cap: 18, floors: { sunWed: 6, thuSat: 10 },
  gordon: { windows: [{ label: "10 AM to 2 PM", cutoff: "09:30" }, { label: "2 to 5 PM", cutoff: "13:00" }], minimum: 75, fee: 10 },
  supplies: { topUpBelow: 10, coverTo: 14, samsMinimum: 50 },
  exclusive: { active: false, name: "", since: null },   // before flavors were a list
  exclusives: [],   // [{ name, serving, since }] exclusive flavors in the freezer
  yields: { vanilla: 21, chocolate: 25, exclusive: 22 }, adjust: {}, closedDates: [], learnLog: [],
  team: []   // [{ name, phone }] who gets pickup texts
};
// Business nights from Square's posted hours, Sunday first
const HOURS = ["8 to 11 PM", "8 to 11 PM", "8 to 11 PM", "8 to 11 PM", "8 PM to 2 AM", "8 PM to 2 AM", "8 PM to 2 AM"];
const S = { data: { settingsDoc: null, counts: [], deliveries: [], orders: [] }, canSave: false, daily: null, hourly: null,
  sq: { state: "loading" }, lastSync: null, syncing: false, booted: false, epoch: 0, confirmCancel: null, tab: "today", keep: {} };
const $ = id => document.getElementById(id);
// The app's markup. On the website it ships inside a <template>, so nothing of the app
// is on screen until the server has accepted the passcode.
const SHELL = (() => { const t = $("shellTpl"); return t ? t.innerHTML : $("root").innerHTML; })();
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = n => "$" + n.toFixed(2);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmtQ = E.fmtQ;
const SUP = E.SUPPLIER;

function settings() {
  const d = S.data.settingsDoc || {};
  const s = JSON.parse(JSON.stringify(DEFAULTS));
  for (const k in d) {
    if (!(k in s)) continue;
    if (d[k] && typeof d[k] === "object" && !Array.isArray(d[k]) && s[k] && typeof s[k] === "object" && !Array.isArray(s[k])) Object.assign(s[k], d[k]);
    else s[k] = d[k];
  }
  if (!Array.isArray(s.gordon.windows) || !s.gordon.windows.length) s.gordon.windows = DEFAULTS.gordon.windows;
  if (!Array.isArray(s.exclusives)) s.exclusives = [];
  if (!Array.isArray(d.exclusives) && d.exclusive && d.exclusive.active && d.exclusive.name) s.exclusives = [{ name: d.exclusive.name, serving: true, since: d.exclusive.since || null }];
  return s;
}
// Order lines are catalog keys, or "ex:<flavor>" for an exclusive flavor (bought by hand from Gordon's).
const isEx = k => typeof k === "string" && k.startsWith("ex:");
const catOf = k => (isEx(k) ? E.BY_KEY.exclusive : E.BY_KEY[k]);
const exOpt = name => { const w = String(name).toLowerCase().split(" ")[0]; return E.EXCLUSIVE_OPTIONS.find(x => x.name.toLowerCase().split(" ")[0] === w) || null; };
function nameOf(key, st) { return isEx(key) ? key.slice(3) : key === "exclusive" ? "Exclusive" : E.BY_KEY[key] ? E.BY_KEY[key].name : key; }
// The exclusive is restocked by hand, so it carries no item code or price here.
function codeOf(key, st) { if (isEx(key)) { const o = exOpt(key.slice(3)); return o ? o.code : ""; } return key === "exclusive" || !E.BY_KEY[key] ? "" : (E.BY_KEY[key].code || ""); }
function priceOf(key, st) { if (isEx(key)) { const o = exOpt(key.slice(3)); return o ? o.price : 0; } return key === "exclusive" || !E.BY_KEY[key] ? 0 : E.BY_KEY[key].price; }
// Exclusive flavors are tracked per flavor (see Engine.exclusiveStocks), not as one item.
function countsFor(st) { return S.data.counts.filter(c => c.item !== "exclusive"); }
// Latest count of each exclusive flavor since it was added, for before sales load.
function exLatest(st) {
  const out = {};
  for (const f of E.exList(st)) {
    let c = null; const nm = f.name.toLowerCase();
    for (const x of S.data.counts) if (x.item === "exclusive" && String(x.name || "").toLowerCase() === nm && (!f.since || x.at >= f.since) && (!c || x.at > c.at)) c = x;
    out[f.name] = c;
  }
  return out;
}
function exValue(m, name, lcx) { const s = m.ex && m.ex[name]; return s ? Math.max(0, s.value) : lcx[name] ? lcx[name].value : null; }
// Gordon's item code for a flavor we know, for reordering it by hand
function exCode(name) { const w = String(name).toLowerCase().split(" ")[0]; const o = E.EXCLUSIVE_OPTIONS.find(x => x.name.toLowerCase().split(" ")[0] === w); return o ? o.code : ""; }
// Hand-counted items: amount now and when it last changed (a count or a delivery)
function manualState(key, m) {
  const s = m.stock && m.stock[key], lc = latestCounts()[key];
  const dels = S.data.deliveries.filter(d => d.item === key && (!lc || d.at > lc.at));
  const v = s ? Math.max(0, s.value) : lc ? lc.value + dels.reduce((t, d) => t + d.qty, 0) : dels.length ? dels.reduce((t, d) => t + d.qty, 0) : null;
  const at = [lc && lc.at].concat(dels.map(d => d.at)).filter(Boolean).sort().pop() || null;
  return { v, at, counted: !!lc };
}
const incomingOf = key => S.data.orders.filter(o => o.status === "placed").reduce((t, o) => t + ((o.lines || {})[key] || 0), 0);
function when(iso) { return new Date(iso).toLocaleString("en-US", { timeZone: E.TZ, weekday: "short", hour: "numeric", minute: "2-digit" }); }
function nowStamp() { return E.localStamp(new Date()); }
function calToday() { return nowStamp().slice(0, 10); }
function dayWord(ds, today) { return ds === today ? "today" : ds === E.addDays(today, 1) ? "tomorrow" : E.DOW_LONG[E.weekday(ds)]; }
function clock(hhmm) { let [h, m] = hhmm.split(":").map(Number); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return m ? `${h}:${String(m).padStart(2, "0")} ${ap}` : `${h} ${ap}`; }
function toast(msg, action) {
  $("toastRoot").innerHTML = `<div class="toast" role="status"><span>${esc(msg)}</span>${action ? `<button class="toast-act" data-act="${esc(action.act)}" data-id="${esc(action.id || "")}">${esc(action.label)}</button>` : ""}</div>`;
  clearTimeout(toast.t); toast.t = setTimeout(() => { $("toastRoot").innerHTML = ""; }, action ? 8000 : 3400);
}
// One save at a time: a double tap must never save an order or a delivery twice.
let saving = false;
async function guarded(fn) {
  if (saving) return;
  saving = true;
  document.querySelectorAll(".sheet footer .btn, [data-act=confirm-cancel]").forEach(b => { b.disabled = true; });
  try { await fn(); } finally { saving = false; document.querySelectorAll(".sheet footer .btn").forEach(b => { b.disabled = false; }); }
}
// ---------- pickup ----------
const ME_KEY = "cc-inventory-me";
function myName() { try { return localStorage.getItem(ME_KEY) || ""; } catch (_) { return ""; } }
function setMyName(n) { try { localStorage.setItem(ME_KEY, n); } catch (_) {} }
const teamOf = st => (st.team || []).filter(p => p && p.name && p.phone);
// "14:00","16:00" -> "2 to 4 PM"; "11:00","13:30" -> "11 AM to 1:30 PM"
function windowLabel(from, to) {
  const part = hm => { let [h, m] = hm.split(":").map(Number); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12; return { t: m ? `${h}:${String(m).padStart(2, "0")}` : String(h), ap }; };
  if (!from) return null;
  const a = part(from); if (!to) return `after ${a.t} ${a.ap}`;
  const b = part(to); return a.ap === b.ap ? `${a.t} to ${b.t} ${b.ap}` : `${a.t} ${a.ap} to ${b.t} ${b.ap}`;
}
// Start time of a Gordon's window label like "10 AM to 2 PM" or "2 to 5 PM"
function labelStart(label) {
  const r = /^(\d{1,2})(?::(\d\d))?\s*(AM|PM)?\s*to\s*\d{1,2}(?::\d\d)?\s*(AM|PM)/i.exec(label || ""); if (!r) return null;
  let h = +r[1] % 12; if (((r[3] || r[4]) || "").toUpperCase() === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${r[2] || "00"}`;
}
// US numbers become +1XXXXXXXXXX; anything else must already be +country...
function normPhone(raw) {
  const d = String(raw || "").replace(/[^\d+]/g, "");
  if (/^\+\d{10,15}$/.test(d)) return d;
  const n = d.replace(/\D/g, "");
  if (n.length === 10) return "+1" + n;
  if (n.length === 11 && n[0] === "1") return "+" + n;
  return null;
}
function pickupHTML(o) {
  const p = o.pickup; if (!p || !p.text) return "";
  const me = myName();
  if (p.by) return `<div class="flag ok"><strong>${esc(p.by)} is picking it up.</strong>${me && me === p.by && o.status === "placed" ? `<div class="actions"><button class="btn small" data-act="unclaim" data-id="${esc(o.id)}">I can't anymore</button></div>` : ""}</div>`;
  if (o.status !== "placed") return "";
  return `<div class="flag soon"><strong>Nobody is picking it up yet.</strong><span>${p.alertedAt ? "Everyone got a text." : "Texts go out in about a minute."}</span><div class="actions"><button class="btn primary" data-act="claim" data-id="${esc(o.id)}">I'll pick it up</button></div></div>`;
}
async function doClaim(id, name) {
  try {
    const by = await Store.claim(id, name);
    toast(by === name ? "You're picking it up. Everyone got a text." : `${by} already claimed it.`);
  } catch (e) { toast(dbMsg(e)); }
}
// Sam's orders placed late in the day show up tomorrow, not "due today".
function defaultArrival(supplier) { const ns = nowStamp(), cal = ns.slice(0, 10); return supplier === "sams" && +ns.slice(11, 13) >= 16 ? E.addDays(cal, 1) : cal; }
function latestCounts(list) { const l = {}; for (const c of (list || S.data.counts)) if (!l[c.item] || c.at > l[c.item].at) l[c.item] = c; return l; }
function lineLabel(key, qty, st) {
  const c = catOf(key); if (!c) return `${qty} × ${key}`;
  return c.group === "ice" ? `${qty} ${nameOf(key, st)} tub${qty === 1 ? "" : "s"}` : `${qty} × ${c.buy || c.name}`;
}

// ---------- Square ----------
function sqError(e) {
  const code = e && e.code;
  const m = {
    needs_reauth: "Square needs to be reconnected. Reconnect it in claude.ai Settings, Connectors, then tap Update.",
    server_not_connected: "The Square connector isn't added for you. Add it in claude.ai Settings, Connectors, then tap Update.",
    selection_required: "You have more than one Square connector. Pick one when Claude asks, then tap Update.",
    not_in_manifest: "Square is turned off for this page. Turn it on from the page's Permissions menu, then tap Update.",
    blocked_by_policy: "Your organization blocks this Square tool.",
    approval_required: "Square needs your OK before this page can read sales.",
    not_granted: "This view can't reach Square. Open it in claude.ai or the Claude app.",
    capability_disabled: "This view can't reach Square. Open it in claude.ai or the Claude app.",
    no_host: "Open this page in claude.ai or the Claude app to connect Square.",
    tool_error: "Square reported an error: " + ((e && e.message) || "no details"),
    square_error: "Square reported an error: " + ((e && e.message) || "no details"),
    bad_payload: "Square sent back something unexpected. Tap Update to try again.",
    network: "Can't reach the server. Check your connection, then tap Update.",
    not_configured: "The server isn't set up yet.",
    server: "The server had a problem. Tap Update to try again."
  };
  return { code, msg: m[code] || `Couldn't read Square (${code || "unknown"}). Tap Update to try again.` };
}
const DIMS = ["ModifierSales.modifier_list_name", "ModifierSales.modifier_name", "ModifierSales.item_name"];
async function syncSquare(force) {
  if (S.syncing || !S.booted) return;
  const ep = S.epoch;
  S.syncing = true; renderStatus();
  try {
    const now = new Date(), today = E.businessDate(now);
    let start = today + "T04:00:00";
    for (const c of Object.values(latestCounts())) { const st = E.localStamp(new Date(c.at)); if (st < start) start = st; }
    const floor = E.addDays(today, -45) + "T04:00:00"; if (start < floor) start = floor;
    const end = E.localStamp(new Date(now.getTime() + 3600e3));
    const [d, h] = await Promise.all([
      Store.sales({ query: { measures: ["ModifierSales.net_quantity"], dimensions: DIMS, timeDimensions: [{ dimension: "ModifierSales.reporting_day", dateRange: [E.addDays(today, -35), today], granularity: "day" }], limit: 10000, timezone: E.TZ } }, force),
      Store.sales({ query: { measures: ["ModifierSales.net_quantity"], dimensions: DIMS, timeDimensions: [{ dimension: "ModifierSales.local_reporting_timestamp", dateRange: [start.slice(0, 13) + ":00:00", end], granularity: "hour" }], limit: 10000 } }, force)
    ]);
    if (ep !== S.epoch) return; // signed out while Square was answering
    const pick = (r, k) => ({ list: r["ModifierSales.modifier_list_name"] || "", mod: r["ModifierSales.modifier_name"] || "", item: r["ModifierSales.item_name"] || "", t: String(r[k] || ""), qty: +r["ModifierSales.net_quantity"] || 0 });
    S.daily = d.rows.map(r => { const x = pick(r, "ModifierSales.reporting_day.day"); x.day = x.t.slice(0, 10); return x; }).filter(r => r.day);
    S.hourly = h.rows.map(r => { const x = pick(r, "ModifierSales.local_reporting_timestamp.hour"); x.hour = x.t.slice(0, 19); return x; }).filter(r => r.hour);
    S.truncated = d.rows.length >= 10000 || h.rows.length >= 10000;
    S.lastSync = Math.min(d.at, h.at);
    S.sq = { state: "ok" };
  } catch (e) {
    if (ep !== S.epoch) return;
    if (e && (e.code === "wrong_passcode" || e.code === "too_many_attempts")) return lockOut(gateMsg(e, true));
    const er = sqError(e); S.sq = { state: "error", code: er.code, msg: er.msg };
  } finally { if (ep === S.epoch) { S.syncing = false; render(); } }
}

// ---------- model ----------
function model() {
  const st = settings(), ns = nowStamp(), today = E.stampBusinessDate(ns), cal = ns.slice(0, 10);
  const m = { st, today, cal, ns, ready: false };
  if (!S.daily || !S.hourly) return m;
  const flavors = E.exList(st), exNames = new Set(flavors.map(f => f.name.toLowerCase()));
  const { base, usage } = E.dailyTables(S.daily, exNames);
  const est = E.estimates(countsFor(st), S.data.deliveries, S.hourly, st);
  // Exclusive flavors are tracked one by one; the freezer and planner see their total.
  m.ex = E.exclusiveStocks(S.data.counts, S.data.deliveries, S.hourly, st);
  const exKnown = Object.values(m.ex).filter(Boolean);
  est.stock.exclusive = exKnown.length ? { value: exKnown.reduce((t, x) => t + Math.max(0, x.value), 0) } : null;
  Object.assign(m, { base, usage, stock: est.stock, unmapped: est.unmapped.filter(u => !exNames.has(String(u).toLowerCase())) });
  const sold = {}, start = today + "T04:00:00";
  for (const r of S.hourly) if (r.hour >= start && r.list === "Ice Cream Base") {
    const k = { Vanilla: "vanilla", Chocolate: "chocolate", Exclusive: "exclusive" }[r.mod] || (exNames.has(String(r.mod).toLowerCase()) ? "exclusive" : null); if (k) sold[k] = (sold[k] || 0) + r.qty;
  }
  m.soldTonight = sold;
  const placed = S.data.orders.filter(o => o.status === "placed");
  m.due = placed.filter(o => o.arrivesOn <= cal);
  // A Gordon's order that was due before today and never confirmed isn't counted as stock;
  // its banner asks whether it arrived.
  m.pendingGordon = placed.filter(o => o.supplier === "gordon" && o.arrivesOn >= cal);
  m.iceKnown = ["vanilla", "chocolate"].every(k => m.stock[k]);
  if (m.iceKnown) {
    const now0 = {}; for (const f of E.ICE) now0[f] = m.stock[f] ? Math.max(0, m.stock[f].value) : 0;
    m.stockNow = now0;
    m.plan = E.planGordon({ stock: now0, soldTonight: sold, pending: m.pendingGordon, base, settings: st, nowStamp: ns });
    m.week = E.simulateWeek({ stock: now0, soldTonight: sold, pending: m.pendingGordon, todayPlan: m.plan, base, settings: st, nowStamp: ns });
  }
  // Nights each flavor on the menu lasts at an average pace (never reordered by the app).
  // Square's one Exclusive button is shared evenly by the flavors on the menu.
  m.exNights = {};
  const nServing = flavors.filter(f => f.serving).length;
  for (const f of flavors) {
    const s = m.ex[f.name]; if (!s || !f.serving) continue;
    let left = Math.max(0, s.value), k = 0;
    for (; k < 28 && left > 0.05; k++) {
      const ds = E.addDays(today, k), per = E.forecastNight(ds, base, st, today).mean.exclusive / nServing;
      left -= k === 0 ? Math.max(0, per - (sold.exclusive || 0) / st.yields.exclusive / nServing) : per;
    }
    m.exNights[f.name] = k;
  }
  m.pendingSams = placed.filter(o => o.supplier === "sams");
  m.sup = E.planSupplies({ stock: m.stock, base, usage, settings: st, nowStamp: ns, pending: placed });
  m.floorTonight = E.nightFloor(today, st);
  m.ready = true;
  return m;
}

// ---------- render ----------
// Three tabs: Today (what to do), Stock (what's here), Activity (what happened).
function applyTab() {
  document.querySelectorAll("[data-tabpane]").forEach(p => { p.hidden = p.dataset.tabpane !== S.tab; });
  document.querySelectorAll(".tabbtn").forEach(b => { const on = b.dataset.tab === S.tab; b.classList.toggle("on", on); if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
}
function setTab(t) { if (!["today", "stock", "activity"].includes(t)) return; S.tab = t; applyTab(); window.scrollTo(0, 0); }
function renderStatus() {
  if (!$("status")) return;
  const st = settings(), today = E.businessDate(new Date()), ns = nowStamp();
  const closed = (st.closedDates || []).includes(today);
  // Hours run past midnight on Thursday to Saturday, so time is measured from the business day's start
  const h = +ns.slice(11, 13) + +ns.slice(14, 16) / 60, t = h < 4 ? h + 24 : h, wd = E.weekday(today);
  const closeAt = wd >= 4 ? 26 : 23, untilTxt = wd >= 4 ? "2 AM" : "11 PM", next = E.addDays(today, 1);
  const open = closed ? "Closed tonight"
    : t < 20 ? `Open tonight ${HOURS[wd]}`
    : t < closeAt ? `Open now until ${untilTxt}`
    : (st.closedDates || []).includes(next) ? "Closed for the night" : `Closed for the night. Open ${E.DOW_LONG[E.weekday(next)]} ${HOURS[E.weekday(next)]}`;
  let sync;
  if (S.syncing) sync = `<span><span class="dot wait"></span>Updating sales…</span>`;
  else if (S.sq.state === "ok") { const ago = Math.max(0, Math.round((Date.now() - S.lastSync) / 60000)); sync = `<span><span class="dot ok"></span>Sales updated ${ago < 1 ? "just now" : ago + " min ago"}</span>`; }
  else if (S.sq.state === "error") sync = `<span><span class="dot bad"></span>Sales not updated</span>`;
  else sync = `<span><span class="dot wait"></span>Loading sales…</span>`;
  $("status").innerHTML = `<span>${open}</span>${sync}<button class="btn quiet small" data-act="refresh">Update</button>`;
}
function render() {
  if (!$("shell")) return;
  renderStatus();
  const m = model();
  let a = "";
  if (S.booted && !S.canSave) a += `<div class="flag now"><strong>Counts can't be saved here.</strong><span>Open the app from its link.</span></div>`;
  if (S.sq.state === "error") a += `<div class="flag now"><strong>Sales aren't updating.</strong><span>${esc(S.sq.msg)}</span>${S.sq.code === "approval_required" ? `<div class="actions"><button class="btn primary" data-act="refresh">Allow Square</button></div>` : ""}</div>`;
  if (m.ready && m.unmapped && m.unmapped.length) a += `<div class="flag soon"><strong>New items in Square</strong><span>Not tracked yet: ${m.unmapped.map(esc).join(", ")}. Ask Claude to add them.</span></div>`;
  if (S.truncated) a += `<div class="flag soon"><span>Some items haven't been counted in a long time. Recount them so their numbers stay accurate.</span></div>`;
  $("alerts").innerHTML = a;
  renderToday(m); renderFreezer(m); renderPantry(m); renderExclusive(m); renderWeek(m); renderActivity(m); applyTab();
}

const LID = { v: ["var(--van)", "var(--van-rim)"], c: ["var(--choc)", "var(--choc-rim)"], e: ["var(--mint)", "var(--mint-rim)"] };
function lidSVG(kind, frac, over) {
  if (!kind) return `<svg class="lid" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="43" fill="none" stroke="var(--rule-strong)" stroke-width="3" stroke-dasharray="6 7"/></svg>`;
  const [fill, rim0] = LID[kind], rim = over ? "var(--now)" : rim0;
  let inner;
  if (frac >= 0.999) inner = `<circle cx="50" cy="50" r="39" fill="${fill}"/>`;
  else {
    const a = frac * 2 * Math.PI, x = 50 + 39 * Math.sin(a), y = 50 - 39 * Math.cos(a);
    inner = `<circle cx="50" cy="50" r="39" fill="var(--tub-empty)"/><path d="M50 50 L50 11 A39 39 0 ${frac > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)} Z" fill="${fill}"/>`;
  }
  return `<svg class="lid" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46" fill="var(--surface)" stroke="${rim}" stroke-width="${over ? 6 : 4}"/>${inner}<circle cx="50" cy="50" r="39" fill="none" stroke="${rim}" stroke-opacity="0.35" stroke-width="1.5"/></svg>`;
}
function renderFreezer(m) {
  const el = $("freezer"), st = m.st, lc = latestCounts(countsFor(m.st));
  if (!lc.vanilla || !lc.chocolate) {
    el.innerHTML = `<div class="section-head"><h2>Freezer</h2></div><div class="empty">No ice cream count yet. Tap <strong>Count</strong> and enter the tubs of each flavor, in quarters.</div>`;
    return;
  }
  const lcx = exLatest(st), exVals = E.exList(st).map(f => [f.name, exValue(m, f.name, lcx)]).filter(([, x]) => x != null);
  const val = k => k === "exclusive" ? exVals.reduce((t, [, x]) => t + x, 0) : m.stock && m.stock[k] ? Math.max(0, m.stock[k].value) : (lc[k] ? lc[k].value : 0);
  const v = val("vanilla"), c = val("chocolate"), e = val("exclusive");
  const total = v + c + e, cap = st.cap, slots = Math.max(cap, Math.ceil(total - 1e-9));
  const floor = E.nightFloor(m.today, st);
  const cells = [];
  for (const [k, n] of [["v", v], ["c", c], ["e", e]]) { let r = E.quarter(n); while (r > 0.01) { const f = Math.min(1, r); cells.push({ k, f }); r -= f; } }
  let lids = "";
  for (let i = 0; i < slots; i++) lids += cells[i] ? lidSVG(cells[i].k, cells[i].f, i >= cap) : lidSVG(null);
  let segs = "";
  for (let i = 0; i < cap; i++) { const f = Math.max(0, Math.min(1, total - i)); segs += `<span class="seg"><i style="width:${Math.round(f * 100)}%"></i></span>`; }
  const state = total > cap ? `<span class="pill now">Over by ${fmtQ(total - cap)}</span>` : total < floor ? `<span class="pill soon">Below ${fmtQ(floor)}</span>` : `<span class="pill ok">Room for ${fmtQ(cap - total)}</span>`;
  const tally = (k, kind) => {
    if (k === "exclusive") return `<div class="tally"><span class="name"><span class="swatch" style="background:${LID[kind][0]};border-color:${LID[kind][1]}"></span>Exclusive</span><span class="n">${fmtQ(val(k))}<small>tubs</small></span><span class="sub">${esc(exVals.map(([n, x]) => `${n} ${fmtQ(x)}`).join(", "))}. Details under Exclusive.</span></div>`;
    const s = m.stock && m.stock[k], cnt = lc[k];
    let sub = "Not counted";
    if (s) {
      const bits = [`Counted ${fmtQ(s.counted)} ${when(s.countedAt)}`];
      if (s.delivered) bits.push(`${fmtQ(s.delivered)} delivered`);
      if (s.used > 0.05) bits.push(`${fmtQ(s.used)} sold since`);
      sub = bits.join(", ");
    } else if (cnt) sub = `Counted ${when(cnt.at)}`;
    return `<div class="tally"><span class="name"><span class="swatch" style="background:${LID[kind][0]};border-color:${LID[kind][1]}"></span>${esc(nameOf(k, st))}</span><span class="n">${fmtQ(val(k))}<small>tubs</small></span><span class="sub">${sub}</span></div>`;
  };
  const showE = exVals.length > 0;
  el.innerHTML = `
    <div class="section-head"><h2>Freezer</h2>${state}</div>
    <div class="freezer"><div class="freezer-well" role="img" aria-label="${fmtQ(total)} of ${cap} tubs: ${fmtQ(v)} vanilla, ${fmtQ(c)} chocolate${showE ? ", " + fmtQ(e) + " exclusive" : ""}">${lids}</div></div>
    <div class="readout"><span class="big">${fmtQ(total)}<span>of ${cap} tubs</span></span></div>
    <div class="meter" style="--cap:${cap}" aria-hidden="true"><span class="floormark ${floor / cap > 0.7 ? "end" : floor / cap < 0.2 ? "start" : ""}" style="left:${Math.min(100, (floor / cap) * 100)}%">Floor ${fmtQ(floor)} tonight</span>${segs}</div>
    <div class="tallies">${tally("vanilla", "v")}${tally("chocolate", "c")}${showE ? tally("exclusive", "e") : ""}</div>`;
}

// ---------- exclusive ----------
// Flavors count down from Square's Exclusive button; toppings change only when counted or
// delivered. Nothing here is ever reordered by the app.
function goodIcons(c, units) {
  let icons = ""; const full = Math.floor(units + 1e-9), part = units - full, show = Math.min(full, 5);
  for (let i = 0; i < show; i++) icons += pkgSVG(c, 1);
  if (full > 5) icons += `<span class="more">+${full - 5}</span>`;
  if (part > 0.06 || units < 0.06) icons += pkgSVG(c, part);
  return icons;
}
function manualGood(c, m, pill) {
  const ms = manualState(c.key, m), v = ms.v;
  const meta = v == null ? "Not counted yet" : !ms.at ? E.fmtUnits(c.key, v) : ms.counted ? `${E.fmtUnits(c.key, v)}, updated ${when(ms.at)}` : `${E.fmtUnits(c.key, v)} delivered ${when(ms.at)}, not counted yet`;
  return `<div class="good"><div class="pkgs">${goodIcons(c, v || 0)}</div><div><div class="nm">${esc(c.name)}</div><div class="meta">${esc(meta)}</div></div><div class="right">${pill || ""}</div></div>`;
}
function renderExclusive(m) {
  const el = $("exclusive"); if (!el) return;
  const st = m.st, flavors = E.exList(st), lcx = exLatest(st), on = flavors.filter(f => f.serving).length;
  const flav = flavors.map(f => {
    const s = m.ex && m.ex[f.name], cnt = lcx[f.name], v = exValue(m, f.name, lcx), code = exCode(f.name), n = m.exNights && m.exNights[f.name];
    let sub;
    if (v == null) sub = "Not counted yet.";
    else if (v <= 0.05) sub = `Out. Reorder it by hand when you're ready${code ? ", Gordon's item " + code : ""}.`;
    else {
      sub = s ? `Counted ${fmtQ(s.counted)} ${when(s.countedAt)}${s.used > 0.05 ? ", " + fmtQ(s.used) + " sold since" : ""}.` : `Counted ${when(cnt.at)}.`;
      if (f.serving && n != null) sub += ` About ${n >= 28 ? "4+ weeks" : n + " night" + (n === 1 ? "" : "s")} left.`;
    }
    return `<div class="tally"><span class="name"><span class="swatch" style="background:var(--mint);border-color:var(--mint-rim)"></span>${esc(f.name)}</span><span class="n">${v == null ? "–" : fmtQ(v)}<small>tubs</small></span><span class="sub">${f.serving ? "On the menu" : "Not on the menu"}. ${esc(sub)}</span></div>`;
  }).join("");
  const tops = E.CATALOG.filter(c => c.group === "excl").map(c => {
    const ms = manualState(c.key, m), inc = incomingOf(c.key);
    const pill = inc > 0 ? `<span class="pill ok">Ordered</span>` : ms.v != null && ms.v <= 0.05 ? `<span class="pill now">Out</span>` : "";
    return manualGood(c, m, pill);
  }).join("");
  el.innerHTML = `<div class="section-head"><h2>Exclusive</h2><span class="small muted">Used until it runs out. Never reordered by the app.</span></div>
    ${flavors.length ? `<div class="tallies">${flav}</div>` : `<div class="empty">No exclusive flavor yet. Add one from Update exclusive.</div>`}
    ${on > 1 ? `<p class="note">Square has one Exclusive button, so its sales are split evenly between the flavors on the menu. Counting fixes any drift.</p>` : ""}
    <div class="shelf"><div class="shelf-name">Toppings</div><div class="goods">${tops}</div></div>
    <div class="actions"><button class="btn" data-act="open-exclusive">Update exclusive</button></div>`;
}

function lineHTML(key, qty, st, note) {
  const c = catOf(key), code = codeOf(key, st), price = priceOf(key, st);
  if (!c) return "";
  const label = c.group === "ice" ? `${nameOf(key, st)} tub${qty === 1 ? "" : "s"}` : (c.buy || c.name);
  // The card already names the store; only items bought anywhere say so.
  const sub = [c.supplier === "any" ? "any store" : "", code ? `item ${code}` : "", note || ""].filter(Boolean).join(", ");
  return `<div class="line"><span class="q">${qty}</span><span class="what">${esc(label)}${sub ? `<br><span class="code">${esc(sub)}</span>` : ""}</span><span class="cost">${price ? money(qty * price) : ""}</span></div>`;
}
function orderText(lines, st, supplier, extra) {
  return `${SUP[supplier]} order${extra ? ", " + extra : ""}\n` + Object.entries(lines).filter(([, q]) => q > 0).map(([k, q]) => {
    const code = codeOf(k, st); return `${lineLabel(k, q, st)}${code ? " (item " + code + ")" : ""}`;
  }).join("\n");
}
function cancelBox(o) {
  return `<div class="flag now"><strong>Cancel this order?</strong><span>Do this if you didn't actually place it, or it isn't coming. The app will plan the order again.</span><div class="actions"><button class="btn primary" data-act="confirm-cancel" data-id="${esc(o.id)}">Yes, cancel it</button><button class="btn" data-act="keep-order">Keep it</button></div></div>`;
}
const capFirst = t => t.charAt(0).toUpperCase() + t.slice(1);
const andList = a => a.length <= 2 ? a.join(" and ") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
const chipsHTML = (lines, st) => `<div class="chips">${lines.map(([k, q]) => `<span class="chip"><b>${q}</b>${esc(nameOf(k, st))}</span>`).join("")}</div>`;
// A placed order, short: what's in it, when, who's picking it up, and what to do.
function orderCard(o, m, extra) {
  const st = m.st, late = o.arrivesOn < m.cal, due = o.arrivesOn <= m.cal;
  const lines = Object.entries(o.lines || {}).filter(([k, q]) => q > 0 && catOf(k));
  const whenTxt = late ? `Was due ${E.DOW_LONG[E.weekday(o.arrivesOn)]}` : `${capFirst(dayWord(o.arrivesOn, m.cal))}${o.window ? ", " + o.window : ""}`;
  const actions = S.confirmCancel === o.id ? cancelBox(o) : `<div class="actions"><button class="btn ${due ? "primary" : ""}" data-act="arrived" data-id="${esc(o.id)}">It arrived</button><button class="btn" data-act="edit-order" data-id="${esc(o.id)}">Change</button>${late ? `<button class="btn quiet" data-act="notcoming" data-id="${esc(o.id)}">It didn't come</button>` : `<button class="btn quiet" data-act="cancel-order" data-id="${esc(o.id)}">Cancel order</button>`}</div>`;
  return `<article class="panel ${due ? "act" : ""}" data-sup="${esc(o.supplier)}" data-order="${esc(o.id)}">
    <div class="card-head"><h2>${SUP[o.supplier]} delivery</h2><span class="${late ? "pill soon" : due ? "when-chip" : "pill ok"}">${esc(whenTxt)}</span></div>
    ${chipsHTML(lines, st)}${o.restOf ? `<p class="note">The rest of an earlier order, still on its way.</p>` : ""}
    ${pickupHTML(o)}${extra || ""}${actions}</article>`;
}
function windowsText(p, cal) {
  const day = p.arriveOn === cal ? "today" : "tomorrow";
  return p.windows.map(w => `by ${clock(w.cutoff)} ${day} for ${w.label}`).join(", or ");
}
// Cards for the Today tab. pri 0 = do it now, 1 = soon, 2 = nothing to do (shown under Coming up).
function gordonCards(m) {
  const st = m.st, out = [];
  const pend = S.data.orders.filter(o => o.status === "placed" && o.supplier === "gordon");
  S.lastGordon = null;
  if (!m.iceKnown) {
    pend.forEach(o => out.push({ pri: o.arrivesOn <= m.cal ? 0 : 2, html: orderCard(o, m) }));
    out.push({ pri: 1, html: `<article class="panel act" data-sup="gordon"><div class="card-head"><h2>Count vanilla and chocolate</h2></div><p>Gordon's orders are planned from the freezer count.</p><div class="actions"><button class="btn primary" data-act="open-count">Count</button></div></article>` });
    return out;
  }
  const p = m.plan, gplan = m.sup.plans.gordon;
  const urgent = p.urgent.length ? `<div class="flag soon"><span>A busy night could take ${andList(p.urgent.map(f => nameOf(f, st).toLowerCase()))} under tonight's floor. The next Gordon's delivery can't arrive until ${dayWord(p.arriveOn, m.cal)} afternoon.</span></div>` : "";
  let extraUsed = false;
  for (const o of pend) {
    let extra = "";
    if (p.mode === "ordered" && o.arrivesOn === p.arriveOn && !extraUsed) {
      extraUsed = true;
      extra = (p.trim ? `<div class="flag now"><strong>Cut ${p.trim.over} ${esc(nameOf(p.trim.flavor, st).toLowerCase())} from this order.</strong><span>As ordered, the freezer would hit about ${fmtQ(p.atArrival)} tubs, over the ${st.cap} limit. Change it in Gordon Ordering, then update it here.</span><div class="actions"><button class="btn primary" data-act="edit-order" data-id="${esc(o.id)}">Update the order</button></div></div>`
        : `<p class="note">The freezer should hold about ${fmtQ(p.atArrival)} of ${st.cap} tubs after it arrives.</p>`) + urgent;
    }
    out.push({ pri: o.arrivesOn <= m.cal || (extra && p.trim) ? 0 : 2, html: orderCard(o, m, extra) });
  }
  if (p.mode === "order") {
    const ice = Object.entries(p.order).filter(([, q]) => q > 0);
    const addons = (gplan.basket || []).filter(x => x.cover < 21);
    const lines = Object.fromEntries(ice); addons.forEach(x => { lines[x.key] = x.packs; });
    const total = Object.entries(lines).reduce((t, [k, q]) => t + q * priceOf(k, st), 0);
    const fee = total < st.gordon.minimum;
    S.lastGordon = { lines, arriveOn: p.arriveOn, window: (p.windows[0] || st.gordon.windows[st.gordon.windows.length - 1]).label };
    out.push({ pri: 0, html: `<article class="panel act" data-sup="gordon">
      <div class="card-head"><h2>${p.arriveOn === m.cal ? "Order from Gordon's this morning" : "Order from Gordon's tomorrow morning"}</h2><span class="when-chip">Arrives ${dayWord(p.arriveOn, m.cal)}</span></div>
      <p class="lead">${andList(ice.map(([k, q]) => lineLabel(k, q, st)))}${addons.length ? ", plus " + andList(addons.map(x => nameOf(x.key, st).toLowerCase())) : ""}</p>
      <p class="note">Order ${windowsText(p, m.cal)} delivery. ${esc(p.reasons.join(". "))} without it.</p>
      <div class="lines">${Object.entries(lines).map(([k, q]) => lineHTML(k, q, st, E.BY_KEY[k].group !== "ice" ? "running low, added to save a delivery" : "")).join("")}</div>
      <div class="sum"><span>Total</span><span class="tnum">${money(total)}</span></div>
      ${fee ? `<div class="flag soon"><span>Under ${money(st.gordon.minimum)}, Gordon's adds a ${money(st.gordon.fee)} delivery fee.</span></div>` : ""}
      <p class="note">When it arrives the freezer will hold about ${fmtQ(p.atArrival)} of ${st.cap} tubs.</p>
      ${urgent}
      <div class="actions"><button class="btn primary" data-act="place-gordon">I placed this order</button><button class="btn" data-act="copy-gordon">Copy order</button></div></article>` });
  } else if (p.mode !== "ordered") {
    if (gplan.orderToday) {
      const n = Math.min(...m.sup.rows.filter(r => gplan.due.includes(r.key)).map(r => r.cover));
      out.push({ pri: 0, html: `<article class="panel act" data-sup="gordon"><div class="card-head"><h2>${andList(gplan.due.map(k => nameOf(k, st)))} ${gplan.due.length > 1 ? "are" : "is"} almost out</h2><span class="when-chip">${n <= 0 ? "Out tonight" : `${n} night${n === 1 ? "" : "s"} left`}</span></div>
        <p>Nothing else from Gordon's is due, so either order ${andList(gplan.basket.filter(x => gplan.due.includes(x.key)).map(x => lineLabel(x.key, x.packs, st)))} from Gordon's now (under ${money(st.gordon.minimum)} adds the ${money(st.gordon.fee)} fee) or pick some up and add it as a delivery.</p>
        <div class="actions"><button class="btn primary" data-act="place-gordon-addons">Order from Gordon's</button><button class="btn" data-act="bought-any" data-key="${esc(gplan.due[0])}" data-qty="1" data-src="other">I picked some up</button></div></article>` });
    }
    const next = (m.week || []).find((n, k) => k > 0 && n.ordered);
    const nextTxt = next ? `Next order is likely ${E.DOW_LONG[E.weekday(next.ds)]} morning, about ${andList(Object.entries(next.ordered).filter(([, q]) => q > 0).map(([k, q]) => lineLabel(k, q, st).toLowerCase()))}.` : "No Gordon's order looks needed this week.";
    const fl = p.floorA0 ? `${fmtQ(p.floorA0.vanilla)} vanilla and ${fmtQ(p.floorA0.chocolate)} chocolate` : "";
    const why = p.mode === "full" ? `There's no room to add tubs without going over ${st.cap}.` : p.smallSkipped ? `Only a small top-up would fit, which would cost the ${money(st.gordon.fee)} fee, so it waits for the next order.` : `Even a busy ${E.DOW_LONG[E.weekday(p.arriveOn)]} night leaves you above the floor of ${fl}.`;
    out.push({ pri: urgent ? 1 : 2, html: `<article class="panel ${urgent ? "act" : ""}" data-sup="gordon">
      <div class="card-head"><h2>No Gordon's order ${p.arriveOn === m.cal ? "today" : "needed tomorrow"}</h2><span class="pill ok">Stocked</span></div>
      <p>${nextTxt}</p><p class="note">${why}</p>${urgent}</article>` });
  }
  return out;
}
function samsCards(m) {
  const st = m.st, out = [], plan = m.sup.plans.sams;
  const anyPlan = m.sup.plans.any || { basket: [], due: [], orderToday: false };
  S.lastSams = null;
  const pend = S.data.orders.filter(o => o.status === "placed" && o.supplier === "sams");
  pend.forEach(o => out.push({ pri: o.arrivesOn <= m.cal ? 0 : 2, html: orderCard(o, m) }));
  const left = x => x.low ? `${E.fmtUnits(x.key, Math.max(0, m.stock[x.key].value))} left, buy more` : x.filler ? "added to reach the delivery minimum" : x.cover <= 0 ? "won't last tonight" : `about ${x.cover} night${x.cover === 1 ? "" : "s"} left`;
  const coverOf = keys => Math.min(...m.sup.rows.filter(r => keys.includes(r.key)).map(r => r.cover));
  const byWhen = cover => { const d = E.addDays(m.today, cover); return cover <= 0 ? "right away" : `before ${d === E.addDays(m.today, 1) ? "tomorrow night" : E.DOW_LONG[E.weekday(d)] + " night"}`; };
  // Items bought at any store (Cookie Crisp, Biscoff) ride along with a Sam's order. If one runs low
  // while nothing from Sam's is due, it gets its own short card instead of forcing a Sam's order.
  const anyAlone = anyPlan.orderToday && !plan.orderToday;
  if (anyAlone) out.push({ pri: 1, html: `<article class="panel act" data-sup="any"><div class="card-head"><h2>Buy ${andList(anyPlan.basket.map(x => nameOf(x.key, st)))} ${byWhen(coverOf(anyPlan.due))}</h2><span class="when-chip">Any store</span></div>
    <div class="lines">${anyPlan.basket.map(x => lineHTML(x.key, x.packs, st, left(x))).join("")}</div>
    <div class="actions"><button class="btn" data-act="bought-any" data-key="${esc(anyPlan.basket[0].key)}" data-qty="${anyPlan.basket[0].packs}">I bought it</button></div></article>` });
  // Cleaning at 1 or fewer rides along with the next Sam's order; with none planned it gets
  // its own card. It never makes an order happen by itself.
  const clean = (m.sup.plans.clean || { basket: [] }).basket;
  if (clean.length && !plan.basket.length) out.push({ pri: 1, html: `<article class="panel act" data-sup="sams"><div class="card-head"><h2>Buy more ${andList(clean.map(x => nameOf(x.key, st).toLowerCase()))}</h2><span class="when-chip">Buy soon</span></div>
    <div class="lines">${clean.map(x => lineHTML(x.key, x.packs, st, left(x))).join("")}</div>
    <p class="note">It goes on the next Sam's order by itself. If you pick some up first, add it so the count stays right.</p>
    <div class="actions"><button class="btn" data-act="bought-any" data-key="${esc(clean[0].key)}" data-qty="${clean[0].packs}" data-src="sams">I bought it</button></div></article>` });
  const counted = m.sup.rows.some(r => E.BY_KEY[r.key].supplier === "sams" && r.status !== "uncounted");
  if (!counted) { out.push({ pri: 1, html: `<article class="panel act" data-sup="sams"><div class="card-head"><h2>Count your mix-ins</h2></div><p>Sam's Club orders are planned from your mix-in counts.</p><div class="actions"><button class="btn primary" data-act="open-count">Count</button></div></article>` }); return out; }
  if (!plan.basket.length) {
    if (!pend.length) out.push({ pri: 2, html: `<article class="panel" data-sup="sams"><div class="card-head"><h2>No Sam's Club order needed</h2><span class="pill ok">Stocked</span></div><p>Nothing runs low for at least ${st.supplies.topUpBelow} nights.</p></article>` });
    return out;
  }
  const basket = plan.basket.concat(anyAlone ? [] : anyPlan.basket).concat(clean);
  const lines = Object.fromEntries(basket.map(x => [x.key, x.packs]));
  const total = plan.value, fee = total < st.supplies.samsMinimum;
  const needDay = plan.orderToday ? m.today : plan.needBy;
  const dueKeys = plan.due.concat(anyAlone ? [] : anyPlan.due);
  S.lastSams = { lines };
  const list = `<div class="lines">${basket.map(x => lineHTML(x.key, x.packs, st, left(x))).join("")}</div>
    <div class="sum"><span>Total</span><span class="tnum">${money(total)}</span></div>
    ${fee ? `<div class="flag soon"><span>Still under ${money(st.supplies.samsMinimum)}, so Sam's may add a delivery fee.</span></div>` : ""}`;
  if (plan.orderToday) {
    out.push({ pri: 0, html: `<article class="panel act" data-sup="sams">
      <div class="card-head"><h2>Order from Sam's Club ${byWhen(coverOf(dueKeys))}</h2><span class="when-chip">Order now</span></div>
      <p class="note">${andList(dueKeys.map(k => nameOf(k, st)))} can't wait another day. Everything else running low rides along, with about ${st.supplies.coverTo} nights of each.</p>
      ${list}<div class="actions"><button class="btn primary" data-act="place-sams">I placed this order</button><button class="btn" data-act="copy-sams">Copy list</button></div></article>` });
  } else {
    // Not urgent: a short preview, with the full list one tap away
    const dayTxt = needDay ? (needDay === m.today ? "today" : needDay === E.addDays(m.today, 1) ? "tomorrow" : (needDay >= E.addDays(m.today, 7) ? "next " : "") + E.DOW_LONG[E.weekday(needDay)]) : "in a few weeks";
    out.push({ pri: 2, html: `<article class="panel" data-sup="sams">
      <div class="card-head"><h2>Next Sam's Club order ${dayTxt}</h2><span class="pill soon">Planned</span></div>
      ${chipsHTML(Object.entries(lines), st)}
      <details class="more" ${keep("samslist")}><summary>See the list</summary>${list}<div class="actions"><button class="btn" data-act="copy-sams">Copy list</button><button class="btn" data-act="place-sams">Order it now anyway</button></div></details></article>` });
  }
  return out;
}
function renderToday(m) {
  const el = $("today"); if (!el) return;
  const date = new Date().toLocaleDateString("en-US", { timeZone: E.TZ, weekday: "long", month: "long", day: "numeric" });
  // Placed orders don't need sales, so pickups and arrivals still work if Square is down.
  let cards = m.ready ? gordonCards(m).concat(samsCards(m))
    : S.data.orders.filter(o => o.status === "placed" && SUP[o.supplier]).map(o => ({ pri: o.arrivesOn <= m.cal ? 0 : 2, html: orderCard(o, m) }));
  const acts = cards.filter(c => c.pri < 2).sort((a, b) => a.pri - b.pri), info = cards.filter(c => c.pri === 2);
  const n = acts.length;
  const head = !m.ready && !n ? (S.sq.state === "error" ? "Sales aren't loading" : "Reading today's sales…") : n === 0 ? "Nothing to do right now" : n === 1 ? "1 thing to do" : `${n} things to do`;
  document.querySelectorAll("[data-badge]").forEach(b => { b.textContent = n ? String(n) : ""; });
  el.innerHTML = `<div class="today-head"><span class="muted">${esc(date)}</span><h1 class="headline">${esc(head)}</h1></div>
    ${acts.map(c => c.html).join("")}
    ${info.length ? `<div class="coming"><h2>Coming up</h2>${info.map(c => c.html).join("")}</div>` : ""}
    ${m.ready ? `<div class="logrow"><span class="note">Placed an order the app didn't suggest?</span><div class="actions"><button class="btn quiet" data-act="log-gordon">Log a Gordon's order</button><button class="btn quiet" data-act="log-sams">Log a Sam's order</button></div></div>` : ""}`;
}
function pkgSVG(c, frac) {
  const col = c.color || "var(--accent)";
  const h = Math.max(0, Math.min(1, frac));
  if (c.unit === "bag") {
    return `<svg class="pkg" viewBox="0 0 16 24" aria-hidden="true"><defs><clipPath id="b${c.key}${Math.round(h * 100)}"><path d="M2 3h12l1 17a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3z"/></clipPath></defs><path d="M2 3h12l1 17a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3z" fill="var(--tub-empty)"/><rect x="0" y="${(24 - 21 * h).toFixed(2)}" width="16" height="24" fill="${col}" clip-path="url(#b${c.key}${Math.round(h * 100)})"/><path d="M2 3h12l1 17a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3z" fill="none" stroke="var(--rule-strong)" stroke-width="1"/><path d="M1.5 1.5h13" stroke="var(--rule-strong)" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  return `<svg class="pkg" viewBox="0 0 16 24" aria-hidden="true"><rect x="1" y="3" width="14" height="20" rx="1.5" fill="var(--tub-empty)"/><rect x="1" y="${(3 + 20 * (1 - h)).toFixed(2)}" width="14" height="${(20 * h).toFixed(2)}" fill="${col}"/><rect x="1" y="3" width="14" height="20" rx="1.5" fill="none" stroke="var(--rule-strong)" stroke-width="1"/><path d="M1 3l2-2h10l2 2" fill="none" stroke="var(--rule-strong)" stroke-width="1"/></svg>`;
}
function pantryGood(r) {
  const c = E.BY_KEY[r.key], label = { now: "Order now", soon: "Order soon", ok: "Fine" };
  let units = Math.max(0, r.stock), amt = E.fmtUnits(r.key, r.stock), icons = "";
  if (c.key === "brownies") { units = units / 48; amt = `${Math.round(Math.max(0, r.stock))} servings`; }
  if (c.key === "oreos") amt += `, ${Math.round(Math.max(0, r.stock) * 156)} cookies`;
  if (c.unit === "can") icons = `<span class="amt">${Math.round(units)}</span>`;
  else icons = goodIcons(c, units);
  const pct = c.unit !== "can" && units < 1 ? `${Math.round(units * 100)}% of a ${c.key === "brownies" ? "Little Debbie box" : c.unit} left` : amt;
  const left = r.cover >= 28 ? "4+ weeks" : `${r.cover} night${r.cover === 1 ? "" : "s"}`;
  return `<div class="good"><div class="pkgs">${icons}</div><div><div class="nm">${esc(c.name)}</div><div class="meta">${esc(pct)}</div></div><div class="right"><span class="pill ${r.incoming > 0 ? "ok" : r.status}">${r.incoming > 0 ? "Ordered" : label[r.status]}</span><span class="meta">${left}</span></div></div>`;
}
// Open/closed state of folded parts survives the refresh every 30 seconds
// (on a laptop the pantry starts open, since there's room for it)
const keep = (key, wideOpen) => { const saved = S.keep ? S.keep[key] : undefined; const open = saved === undefined ? !!(wideOpen && window.matchMedia && window.matchMedia("(min-width: 960px)").matches) : saved; return `data-keep="${key}" ${open ? "open" : ""}`; };
function renderPantry(m) {
  const el = $("pantry");
  if (!m.ready) { el.innerHTML = `<div class="section-head"><h2>Pantry</h2></div><div class="empty">${S.sq.state === "error" ? "Needs sales from Square." : "Reading sales from Square…"}</div>`; return; }
  const rows = m.sup.rows.filter(r => r.status !== "uncounted");
  const SHELVES = [["cereal", "Cereal"], ["cookies", "Cookies, brownies and grahams"], ["fruit", "Fruit"], ["other", "Matcha and granola"], ["supply", "Spoons and float sodas"]];
  const cleanPill = { buy: `<span class="pill soon">Buy more</span>`, ordered: `<span class="pill ok">Ordered</span>`, ok: `<span class="pill ok">Fine</span>`, uncounted: "" };
  const cleanRows = (m.sup.clean || []).filter(r => r.status !== "uncounted");
  // Running low first; everything that's fine or already ordered is folded underneath.
  const low = rows.filter(r => r.status !== "ok" && !(r.incoming > 0)).sort((a, b) => a.cover - b.cover);
  const cleanLow = cleanRows.filter(r => r.status === "buy");
  const lowHTML = low.map(pantryGood).join("") + cleanLow.map(r => manualGood(E.BY_KEY[r.key], m, cleanPill[r.status])).join("");
  let rest = "", restN = 0;
  for (const [shelf, title] of SHELVES) {
    const mine = rows.filter(r => E.BY_KEY[r.key].shelf === shelf && !low.includes(r));
    if (!mine.length) continue;
    restN += mine.length;
    rest += `<div class="shelf"><div class="shelf-name">${title}</div><div class="goods">${mine.map(pantryGood).join("")}</div></div>`;
  }
  const cleanRest = cleanRows.filter(r => !cleanLow.includes(r));
  if (cleanRest.length) { restN += cleanRest.length; rest += `<div class="shelf"><div class="shelf-name">Cleaning</div><div class="goods">${cleanRest.map(r => manualGood(E.BY_KEY[r.key], m, cleanPill[r.status])).join("")}</div></div>`; }
  const unc = m.sup.rows.filter(r => r.status === "uncounted").concat((m.sup.clean || []).filter(r => r.status === "uncounted"));
  el.innerHTML = `<div class="section-head"><h2>Pantry</h2><span class="small muted">Nights each item lasts at a busy pace</span></div>
    ${!rows.length && !cleanRows.length ? `<div class="empty">Count your mix-ins once and they show up here, with how full each box or bag is.</div>`
      : lowHTML ? `<div class="shelf"><div class="shelf-name">Running low</div><div class="goods">${lowHTML}</div></div>` : `<p class="allgood">Nothing is running low.</p>`}
    ${rest ? `<details class="more shelves" ${keep("pantry", true)}><summary>${lowHTML ? "Everything else" : "See everything"} (${restN})</summary>${rest}</details>` : ""}
    ${unc.length ? `<details class="more" ${keep("uncounted")}><summary>Not counted yet (${unc.length})</summary><p>${unc.map(r => esc(E.BY_KEY[r.key].name)).join(", ")}. Count them once from the Count button and the app keeps track from then on.</p></details>` : ""}`;
}
function renderWeek(m) {
  const el = $("week"), st = m.st;
  if (!m.ready || !m.week) { el.innerHTML = `<div class="section-head"><h2>Next 7 nights</h2></div><div class="empty">${m.ready ? "Count vanilla and chocolate to see the week." : "Appears once sales load from Square."}</div>`; return; }
  const tot = o => E.ICE.reduce((s, f) => s + (o[f] || 0), 0);
  const maxY = Math.max(st.cap + 1.5, ...m.week.map(n => tot(n.pre)));
  const pct = v => (v / maxY) * 100;
  const bars = m.week.map(n => {
    const pre = tot(n.pre);
    const seg = [["vanilla", "var(--van)"], ["chocolate", "var(--choc)"], ["exclusive", "var(--mint)"]].filter(([f]) => n.pre[f] > 0.01)
      .map(([f, col]) => `<b style="height:${(n.pre[f] / Math.max(pre, 0.01)) * 100}%;background:${col}"></b>`).join("");
    return `<div class="bar"><div class="stack" style="height:${pct(pre)}%">${seg}</div><span class="after" style="bottom:${pct(tot(n.post))}%"></span><span class="fl" style="bottom:${pct(n.floor)}%"></span><span class="lbl" style="bottom:calc(${pct(pre)}% + 4px)">${fmtQ(pre)}</span></div>`;
  }).join("");
  const days = m.week.map((n, k) => {
    const arr = n.arrived ? tot(n.arrived) : 0;
    return `<div><strong>${k === 0 ? "Tonight" : E.DOW[E.weekday(n.ds)]}</strong>${n.closed ? `<span class="muted">Closed</span>` : arr ? `<span class="arr">+${arr} in</span>` : `<span class="muted">&nbsp;</span>`}</div>`;
  }).join("");
  el.innerHTML = `<div class="section-head"><h2>Next 7 nights</h2><span class="small muted">Tubs in the freezer when each night opens</span></div>
    <div class="week"><div class="plot">${bars}<span class="hline cap" style="bottom:${pct(st.cap)}%"><span>Most ${st.cap}</span></span></div><div class="days">${days}</div></div>
    <p class="note">The dark tick shows where an average night leaves you, and the dotted line is that night's floor. Later days assume each suggested Gordon's order gets placed.</p>`;
}
function renderActivity(m) {
  const el = $("activity"), ev = [], byAt = {};
  for (const c of S.data.counts) (byAt[c.at] ||= []).push(c);
  const cname = c => c.item === "exclusive" ? (c.name || "exclusive") : nameOf(c.item, m.st).toLowerCase();
  for (const at in byAt) if (byAt[at].some(c => E.BY_KEY[c.item])) ev.push({ at, t: "Counted " + byAt[at].filter(c => E.BY_KEY[c.item]).map(c => `${cname(c)} ${c.item === "brownies" || E.BY_KEY[c.item].step === 1 ? Math.round(c.value) : fmtQ(c.value)}`).join(", ") });
  for (const d of S.data.deliveries) if (E.BY_KEY[d.item]) ev.push({ at: d.at, t: `Received ${E.BY_KEY[d.item].step === 1 ? d.qty : fmtQ(d.qty)} ${d.item === "exclusive" && d.name ? d.name.toLowerCase() : nameOf(d.item, m.st).toLowerCase()}${SUP[d.source] ? " from " + SUP[d.source] : ""}` });
  const packWord = (k, q) => !catOf(k) ? `${k} ×${q}` : catOf(k).group === "ice" ? `${q} ${nameOf(k, m.st).toLowerCase()}` : `${nameOf(k, m.st).toLowerCase()} ×${q}`;
  for (const o of S.data.orders) if (o.reason !== "undo") ev.push({ at: o.placedAt, t: `Ordered from ${SUP[o.supplier]} for ${dayWord(o.arrivesOn, m.cal)}: ${Object.entries(o.lines || {}).filter(([, q]) => q > 0).map(([k, q]) => packWord(k, q)).join(", ")}${o.status === "cancelled" ? (o.reason === "not_coming" ? " (didn't come)" : " (cancelled)") : o.status === "arrived" ? " (arrived)" : ""}` });
  for (const n of (m.st.learnLog || []).slice(-6)) ev.push({ at: n.at, t: n.note });
  ev.sort((a, b) => (a.at < b.at ? 1 : -1));
  const row = e => `<div><time>${esc(when(e.at))}</time><span>${esc(e.t)}</span></div>`;
  el.innerHTML = `<div class="section-head"><h1 class="headline">Activity</h1></div>${ev.length ? `<div class="log">${ev.slice(0, 15).map(row).join("")}</div>${ev.length > 15 ? `<details class="more" ${keep("older")}><summary>Older (${Math.min(ev.length, 60) - 15})</summary><div class="log">${ev.slice(15, 60).map(row).join("")}</div></details>` : ""}` : `<div class="empty">Counts, orders and deliveries will show up here.</div>`}`;
}

// ---------- sheets ----------
let sheet = null;
function openSheet(kind, data) { sheet = { kind, data }; renderSheet(); }
function closeSheet() { sheet = null; $("sheetRoot").innerHTML = ""; }
const stepper = (id, shown) => `<div class="stepper"><button type="button" data-step="-1" data-id="${id}" aria-label="Less">−</button><span class="v" id="v-${id}">${shown}</span><button type="button" data-step="1" data-id="${id}" aria-label="More">+</button></div>`;
function renderSheet() {
  if (!sheet) return;
  const st = settings(), d = sheet.data;
  let title = "", body = "", foot = "";
  if (sheet.kind === "count") {
    title = "Count";
    const row = k => {
      const c = E.BY_KEY[k], v = d.vals[k], shown = c.step === 1 ? String(Math.round(v)) : fmtQ(v);
      const app = d.est[k] != null ? `App says ${c.step === 1 ? Math.round(d.est[k]) : fmtQ(d.est[k])}` : "Not counted yet";
      return `<div class="crow ${d.touched[k] ? "touched" : ""}"><div><div class="cname">${esc(nameOf(k, st))}</div><div class="csub">${esc(c.unit)}${c.unitNote ? " of " + esc(c.unitNote) : ""}. ${app}</div></div>${stepper(k, shown)}</div>`;
    };
    const brownies = `<div class="crow ${d.touched.brownies ? "touched" : ""}"><div><div class="cname">Brownies</div><div class="csub">${Math.round(d.vals.bLd * 48 + d.vals.bLoose)} servings. Little Debbie box = 48, small brownie = 1</div></div><span></span></div>
      <div class="crow"><div class="csub">Little Debbie boxes</div>${stepper("bLd", fmtQ(d.vals.bLd))}</div>
      <div class="crow"><div class="csub">Loose small brownies</div>${stepper("bLoose", String(Math.round(d.vals.bLoose)))}</div>`;
    const exRow = (f, i) => { const id = "fx" + i; return `<div class="crow ${d.touched[id] ? "touched" : ""}"><div><div class="cname">${esc(f)}</div><div class="csub">Exclusive. ${d.est[id] != null ? "App says " + fmtQ(d.est[id]) : "Not counted yet"}</div></div>${stepper(id, fmtQ(d.vals[id]))}</div>`; };
    const grp = (title, g) => { const rows = E.CATALOG.filter(c => c.group === g); return rows.length ? `<div class="grp">${title}</div>${rows.map(c => c.key === "brownies" ? brownies : row(c.key)).join("")}` : ""; };
    body = `<p class="note" style="margin-top:10px">Tap + or − in quarters. Only rows you change get saved (green dot), and each becomes the new starting point. If a number is already right, tap + then − to confirm it.</p>
      <div class="grp">Ice cream, in tubs</div>${["vanilla", "chocolate"].map(row).join("")}${d.flavors.map(exRow).join("")}
      ${grp("Mix-ins", "mix")}${grp("Exclusive toppings", "excl")}${grp("Supplies", "supply")}${grp("Cleaning, in whole bottles and packs", "clean")}`;
    const n = Object.values(d.touched).filter(Boolean).length;
    foot = `<button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save-count" ${n ? "" : "disabled"}>${n ? `Save ${n} count${n === 1 ? "" : "s"}` : "Save counts"}</button>`;
  } else if (sheet.kind === "order") {
    title = d.edit ? "Change the order" : `Confirm your ${SUP[d.supplier]} order`;
    const cal = calToday();
    // Anything else from the catalog can be added, so an order never has to leave something out.
    // Anything can go on any order. Gordon's also lists ice cream, including each exclusive flavor.
    const GROUPS = [["ice", "Ice cream"], ["mix", "Mix-ins"], ["excl", "Exclusive toppings"], ["supply", "Supplies"], ["clean", "Cleaning"]];
    const opts = {};
    for (const c of E.CATALOG) if (c.key !== "exclusive" && !(c.key in d.lines) && (c.group !== "ice" || d.supplier === "gordon")) (opts[c.group] ||= []).push([c.key, c.name]);
    if (d.supplier === "gordon") for (const f of E.exList(st)) if (!(("ex:" + f.name) in d.lines)) (opts.ice ||= []).push(["ex:" + f.name, f.name + " (exclusive)"]);
    const addable = GROUPS.filter(([g]) => opts[g] && opts[g].length);
    body = `<p class="note" style="margin-top:10px">${d.edit ? "Change what's coming." : `Set what you actually ordered from ${SUP[d.supplier]}. Nothing is saved until you tap Save order.`}</p>` + Object.keys(d.lines).filter(k => catOf(k)).map(k => `<div class="crow"><div><div class="cname">${esc(nameOf(k, st))}</div><div class="csub">${catOf(k).group === "ice" ? (isEx(k) ? "tubs, exclusive" : "tubs") : esc(catOf(k).buy || "")}</div></div>${stepper("o-" + esc(k), String(d.lines[k]))}</div>`).join("") +
      (addable.length ? `<div class="field add-line"><select id="addLine" aria-label="Add an item"><option value="">+ Add ${Object.keys(d.lines).length ? "another" : "an"} item</option>${addable.map(([g, title]) => `<optgroup label="${title}">${opts[g].map(([k, n]) => `<option value="${esc(k)}">${esc(n)}</option>`).join("")}</optgroup>`).join("")}</select></div>` : "") +
      `<div class="field"><span class="cname">Arrives</span><select id="arrivesSel">${d.arrivesOn && d.arrivesOn < cal ? `<option value="${d.arrivesOn}" selected>Was due ${E.DOW_LONG[E.weekday(d.arrivesOn)]}</option>` : ""}<option value="${cal}" ${d.arrivesOn === cal ? "selected" : ""}>Today</option><option value="${E.addDays(cal, 1)}" ${d.arrivesOn === E.addDays(cal, 1) ? "selected" : ""}>Tomorrow</option></select></div>` +
      (d.supplier === "gordon" ? `<div class="field"><span class="cname">Window</span><select id="windowSel">${st.gordon.windows.map(w => `<option ${d.window === w.label ? "selected" : ""}>${esc(w.label)}</option>`).join("")}</select></div>`
        : `<div class="field"><span class="cname">Between</span><span class="times"><input type="time" id="winFrom" value="${esc(d.winFrom || "")}" aria-label="From"><span>and</span><input type="time" id="winTo" value="${esc(d.winTo || "")}" aria-label="To"></span></div>`) +
      (!d.edit && teamOf(st).length ? `<div class="field"><label class="toggle" for="textTeam"><input type="checkbox" id="textTeam" ${d.textTeam !== false ? "checked" : ""}>Text ${esc(teamOf(st).map(p => p.name).join(", "))} to find who picks it up</label><span></span></div>` : "") +
      (!d.edit && !teamOf(st).length ? `<p class="note">Add names and numbers in Settings, Pickup texts, and the app will text everyone to find who picks orders up.</p>` : "");
    foot = `<button class="btn" data-act="close">Go back</button><button class="btn primary" data-act="save-order">${d.edit ? "Save changes" : "Save order"}</button>`;
  } else if (sheet.kind === "arrive") {
    title = "What arrived?";
    const short = Object.keys(d.orig).some(k => (d.lines[k] || 0) < d.orig[k]) && Object.values(d.lines).some(q => q > 0);
    body = `<p class="note" style="margin-top:10px">Lower anything that came short. This adds it to stock.</p>` + Object.keys(d.lines).filter(k => catOf(k)).map(k => `<div class="crow"><div><div class="cname">${esc(nameOf(k, st))}</div>${catOf(k).buy ? `<div class="csub">${esc(catOf(k).buy)}</div>` : ""}</div>${stepper("a-" + esc(k), String(d.lines[k]))}</div>`).join("") +
      (short ? `<div class="field"><label class="toggle" for="restComing"><input type="checkbox" id="restComing" ${d.rest !== false ? "checked" : ""}>The rest is still coming</label><span></span></div><p class="note">${d.rest !== false ? "What didn't come stays on order, so it's added when it shows up." : "What didn't come is dropped from the order."}</p>` : "");
    foot = `<button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save-arrive">Add to stock</button>`;
  } else if (sheet.kind === "delivery") {
    title = "Add a delivery";
    const c = E.BY_KEY[d.item];
    body = `<p class="note" style="margin-top:10px">For anything you picked up or got delivered outside an order saved here.</p>
      <div class="field"><span class="cname">Item</span><select id="delItem">${E.CATALOG.filter(x => x.key !== "exclusive").map(x => `<option value="${x.key}" ${d.item === x.key ? "selected" : ""}>${esc(nameOf(x.key, st))}</option>`).join("")}</select></div>
      ${c.pack > 1 ? `<div class="crow"><div><div class="cname">Full packs</div><div class="csub">${esc(c.buy || "")}</div></div>${stepper("delpk", String(Math.floor(d.qty / c.pack)))}</div>
      <div class="crow"><div><div class="cname">Single ${esc(c.unit)}s</div><div class="csub">${d.qty} ${esc(c.unit)}s in all</div></div>${stepper("del", String(d.qty % c.pack))}</div>`
      : `<div class="crow"><div><div class="cname">Amount</div><div class="csub">${esc(c.unit === "box" ? "boxes" : c.unit + "s")}${c.unitNote ? " of " + esc(c.unitNote) : ""}</div></div>${stepper("del", c.step === 1 ? String(d.qty) : fmtQ(d.qty))}</div>`}
      <div class="field"><span class="cname">From</span>${(() => { const src = d.src || (c.supplier === "any" ? "other" : c.supplier); return `<select id="delSrc"><option value="sams" ${src === "sams" ? "selected" : ""}>Sam's Club</option><option value="gordon" ${src === "gordon" ? "selected" : ""}>Gordon's</option><option value="other" ${src === "other" ? "selected" : ""}>Somewhere else</option></select>`; })()}</div>`;
    foot = `<button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save-delivery" ${d.qty > 0 ? "" : "disabled"}>Add to stock</button>`;
  } else if (sheet.kind === "settings") {
    title = "Settings";
    const num = (id, label, val, step, sub) => `<div class="field"><span><span class="cname">${label}</span>${sub ? `<br><span class="csub">${sub}</span>` : ""}</span><input type="number" inputmode="decimal" id="${id}" value="${val}" step="${step}" min="0"></div>`;
    const time = (id, label, val) => `<div class="field"><span class="cname">${label}</span><input type="time" id="${id}" value="${val}" style="min-height:44px;padding:9px 11px;border-radius:10px;border:1px solid var(--rule-strong);background:var(--ground)"></div>`;
    body = `<div class="grp">Freezer</div>
      ${num("s-cap", "Most tubs ever", d.cap, 1, "No order ever takes the freezer past this")}
      ${num("s-fsw", "Floor, Sunday to Wednesday", d.floors.sunWed, 0.25, "Fewest tubs left at the end of the night")}
      ${num("s-fts", "Floor, Thursday to Saturday", d.floors.thuSat, 0.25, "Split between vanilla and chocolate by how they sell")}
      <div class="grp">Gordon's</div>
      ${time("s-c1", `Order by, for ${esc(d.gordon.windows[0].label)}`, d.gordon.windows[0].cutoff)}
      ${time("s-c2", `Order by, for ${esc(d.gordon.windows[1].label)}`, d.gordon.windows[1].cutoff)}
      ${num("s-gmin", "No fee from", d.gordon.minimum, 1, "Dollars")}
      <div class="grp">Sam's Club</div>
      ${num("s-smin", "Free delivery from", d.supplies.samsMinimum, 1, "Dollars. Orders get filled to this with the next items due")}
      ${num("s-cover", "Stock each order for", d.supplies.coverTo, 1, "Nights")}
      <div class="grp">Pickup texts</div>
      <p class="note">When you save an order with texts on, these people get a text asking who can pick it up. Whoever taps the link and claims it first gets it, and everyone hears who. US numbers can be typed any way.</p>
      ${[0, 1, 2, 3].map(i => { const p = (d.team || [])[i] || {}; return `<div class="field team-row"><input type="text" id="t-name-${i}" maxlength="30" autocomplete="off" placeholder="Name" value="${esc(p.name || "")}" aria-label="Name ${i + 1}"><input type="tel" id="t-phone-${i}" maxlength="20" autocomplete="off" placeholder="Cell number" value="${esc(p.phone || "")}" aria-label="Cell number ${i + 1}"></div>`; }).join("")}
      <div class="field"><span class="cname">This phone is</span><select id="t-me"><option value="">Not set</option>${(d.team || []).filter(p => p && p.name).map(p => `<option ${myName() === p.name ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></div>
      <div class="field"><span class="csub">Sends a test to everyone saved above</span><button class="btn" type="button" data-act="test-texts">Send a test text</button></div>
      <div class="grp">Servings per tub</div>
      ${num("s-yv", "Vanilla", d.yields.vanilla, 0.1, "Adjusts itself from your counts")}
      ${num("s-yc", "Chocolate", d.yields.chocolate, 0.1)}
      ${num("s-ye", "Exclusive", d.yields.exclusive, 0.1, "Same for every exclusive flavor")}
      <div class="grp">Closed nights</div>
      <p class="note">Breaks and nights off. The app plans no sales for these.</p>
      <div class="field"><input type="date" id="s-cdate"><button class="btn" type="button" data-act="add-closed">Add night</button></div>
      ${(d.closedDates || []).slice().sort().map(ds => `<div class="field"><span class="tnum">${esc(new Date(ds + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }))}</span><button class="btn quiet" data-act="rm-closed" data-ds="${esc(ds)}">Remove</button></div>`).join("") || `<p class="note">None added yet.</p>`}
      ${Store.kind === "web" ? `<div class="grp">This phone</div><div class="field"><span class="csub">Forget the passcode on this device</span><button class="btn" type="button" data-act="signout">Sign out</button></div>` : ""}`;
    foot = `<button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save-settings">Save settings</button>`;
  } else if (sheet.kind === "who") {
    title = "Who are you?";
    const names = teamOf(st).map(p => p.name);
    body = `<p class="note" style="margin-top:10px">This phone remembers it, so you only pick once.</p><div class="actions" style="flex-direction:column;align-items:stretch">${names.map(n => `<button class="btn" data-act="pick-me" data-name="${esc(n)}">${esc(n)}</button>`).join("") || `<p class="note">Add names in Settings, Pickup texts first.</p>`}</div>`;
    foot = `<button class="btn" data-act="close">Cancel</button>`;
  } else if (sheet.kind === "claimlink") {
    const o = S.data.orders.find(x => x.id === d.id), p = o && o.pickup;
    title = "Pick up this order?";
    if (!o) body = `<p class="note" style="margin-top:10px">This order isn't in the app anymore.</p>`;
    else {
      const items = Object.entries(o.lines || {}).filter(([, q]) => q > 0).map(([k, q]) => lineHTML(k, q, st)).join("");
      const when = `${dayWord(o.arrivesOn, calToday())}${o.window ? ", " + o.window : ""}`;
      body = `<p class="lead" style="margin-top:10px">${esc(SUP[o.supplier])} order arriving ${esc(when)}.</p><div class="lines">${items}</div>` +
        (o.status !== "placed" ? `<div class="flag soon"><span>This order is ${o.status === "arrived" ? "already in" : "cancelled"}.</span></div>`
          : p && p.by ? `<div class="flag ok"><strong>${esc(p.by)} is picking it up.</strong></div>` : "");
    }
    const open = o && o.status === "placed" && p && !p.by;
    foot = `<button class="btn" data-act="close">${open ? "Not me" : "Close"}</button>${open ? `<button class="btn primary" data-act="claim" data-id="${esc(o.id)}">I'll pick it up</button>` : ""}`;
  } else if (sheet.kind === "exclusive") {
    title = "Update exclusive";
    body = `<p class="note" style="margin-top:10px">Flavors on the menu count down from Square's Exclusive button. Toppings change only when you count them or a delivery comes in. Only what you change gets saved (green dot).</p>
      <div class="grp">Flavors, in tubs</div>` +
      d.flavors.map((f, i) => `<div class="crow ${f.touched ? "touched" : ""}"><div><div class="cname">${esc(f.name)}</div><div class="csub">${f.est != null ? "App says " + fmtQ(f.est) : "Not counted yet"}</div></div>${stepper("xf" + i, fmtQ(f.tubs))}</div>
      <div class="field"><label class="toggle" for="xs-${i}"><input type="checkbox" id="xs-${i}" ${f.serving ? "checked" : ""}>On the menu now</label><button class="btn quiet small" type="button" data-act="rm-flavor" data-i="${i}">Remove</button></div>`).join("") +
      `<div class="field"><input type="text" id="x-new" maxlength="40" autocomplete="off" placeholder="New flavor" value="${esc(d.newName || "")}" aria-label="New flavor name"><button class="btn" type="button" data-act="add-flavor">Add flavor</button></div>
      <div class="grp">Toppings</div>` +
      E.CATALOG.filter(c => c.group === "excl").map(c => `<div class="crow ${d.touched[c.key] ? "touched" : ""}"><div><div class="cname">${esc(c.name)}</div><div class="csub">${esc(c.unit)}s of ${esc(c.unitNote || "")}. ${d.est[c.key] != null ? "App says " + fmtQ(d.est[c.key]) : "Not counted yet"}</div></div>${stepper("xt-" + c.key, fmtQ(d.tops[c.key]))}</div>`).join("");
    foot = `<button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="save-exclusive">Save</button>`;
  } else if (sheet.kind === "copy") {
    title = "Copy this";
    body = `<textarea id="copyBox" rows="8" style="width:100%;margin-top:12px;padding:10px;border-radius:10px;border:1px solid var(--rule-strong);background:var(--ground)">${esc(d.text)}</textarea>`;
    foot = `<button class="btn" data-act="close">Done</button>`;
  }
  $("sheetRoot").innerHTML = `<div class="scrim" data-act="scrim"><div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header><h2>${esc(title)}</h2><button class="btn quiet" data-act="close">Close</button></header><div class="body">${body}</div><footer>${foot}</footer></div></div>`;
  if (sheet.kind === "copy") { const t = $("copyBox"); t.focus(); t.select(); }
}

function openCount() {
  const m = model(), lc = latestCounts(countsFor(settings())), vals = {}, est = {};
  for (const c of E.CATALOG) {
    const s = m.stock && m.stock[c.key];
    const e = s ? Math.max(0, s.value) : (lc[c.key] ? lc[c.key].value : null);
    est[c.key] = e;
    vals[c.key] = e == null ? 0 : (c.step === 1 ? Math.round(e) : E.quarter(e));
  }
  const st = settings(), lcx = exLatest(st), flavors = E.exList(st).map(f => f.name);
  flavors.forEach((f, i) => { const e = exValue(m, f, lcx); est["fx" + i] = e; vals["fx" + i] = e == null ? 0 : E.quarter(e); });
  const bEst = est.brownies, det = lc.brownies && lc.brownies.detail;
  // Keep the last split between Little Debbie boxes and loose brownies (use up boxes last)
  vals.bLd = bEst == null ? 0 : det ? Math.min(det.ld, Math.floor(bEst / 48 * 4) / 4) : Math.floor(bEst / 48 * 4) / 4;
  vals.bLoose = bEst != null ? Math.max(0, Math.round(bEst - vals.bLd * 48)) : 0;
  openSheet("count", { vals, est, touched: {}, flavors });
}
function dbMsg(e) {
  const c = e && e.code;
  if (c === "wrong_passcode") return "The passcode stopped working. Sign in again.";
  if (c === "network") return "Can't reach the server. Check your connection and try again.";
  if (c === "invalid_argument" || c === "no_db") return "This view can't save. Open the app from its link.";
  if (c === "quota_exceeded") return "Storage is full. Ask Claude to clean up old entries.";
  return "Couldn't save. Try again in a moment.";
}
async function saveCount() {
  const d = sheet.data, st = settings(), m = model(), at = new Date().toISOString();
  const keys = Object.keys(d.touched).filter(k => d.touched[k]);
  const learned = { yields: {}, adjust: {} }, notes = [];
  try {
    for (const k of keys) {
      const value = k === "brownies" ? d.vals.bLd * 48 + d.vals.bLoose : d.vals[k];
      const flavor = /^fx\d+$/.test(k) ? d.flavors[+k.slice(2)] : null;
      const L = flavor ? E.learn("exclusive", m.ex && m.ex[flavor], value, st) : E.learn(k, m.stock && m.stock[k], value, st);
      if (L) { if (L.yields) Object.assign(learned.yields, L.yields); if (L.adjust) Object.assign(learned.adjust, L.adjust); if (L.note || L.flag) notes.push({ at, note: (L.note || L.flag).replace(/^Exclusive/, flavor || "Exclusive") }); }
      const doc = flavor ? { item: "exclusive", name: flavor, value, at } : { item: k, value, at };
      if (k === "brownies") doc.detail = { ld: d.vals.bLd, loose: d.vals.bLoose };
      await Store.add("counts", doc);
    }
    if (Object.keys(learned.yields).length || Object.keys(learned.adjust).length || notes.length) {
      const next = settings();
      Object.assign(next.yields, learned.yields); next.adjust = Object.assign({}, next.adjust, learned.adjust);
      next.learnLog = (next.learnLog || []).concat(notes).slice(-12); next.updatedAt = at;
      await Store.set("config/settings", next);
    }
    closeSheet(); toast(`Saved ${keys.length} count${keys.length === 1 ? "" : "s"}`);
    if (notes.length) setTimeout(() => toast(notes[0].note), 3500);
  } catch (e) { toast(dbMsg(e)); }
}
async function saveOrder() {
  const d = sheet.data;
  const arrivesOn = $("arrivesSel") ? $("arrivesSel").value : d.arrivesOn;
  const from = $("winFrom") ? $("winFrom").value : (d.winFrom || ""), to = $("winTo") ? $("winTo").value : (d.winTo || "");
  if (from && to && to <= from) return toast("The arrival window has to end after it starts.");
  const win = $("windowSel") ? $("windowSel").value : d.supplier === "gordon" ? d.window : windowLabel(from, to);
  const windowStart = d.supplier === "gordon" ? labelStart(win) : (from || null);
  const text = $("textTeam") ? $("textTeam").checked : false;
  const lines = {}; for (const k in d.lines) if (d.lines[k] > 0) lines[k] = d.lines[k];
  if (!Object.keys(lines).length && !d.edit) return toast("Add at least one item first.");
  try {
    if (d.edit) {
      // Only the fields this sheet owns are sent, so who's picking it up is never overwritten
      const patch = { lines, arrivesOn, window: win || null, windowStart, winFrom: from || null, winTo: to || null };
      if (!Object.keys(lines).length) Object.assign(patch, { status: "cancelled", cancelledAt: new Date().toISOString(), reason: "emptied" });
      await Store.update("orders/" + d.id, patch, { replace: ["lines"] }); closeSheet(); toast(patch.status === "cancelled" ? "Order cancelled" : "Order changed"); return;
    }
    const now = Date.now();
    const doc = { supplier: d.supplier, lines, placedAt: new Date(now).toISOString(), arrivesOn, window: win || null, windowStart, winFrom: from || null, winTo: to || null, status: "placed" };
    if (text) doc.pickup = { text: true, sendAfter: new Date(now + 60000).toISOString(), by: null };
    const id = await Store.add("orders", doc);
    closeSheet(); toast(text ? "Order saved. Texts go out in a minute." : "Order saved", id ? { label: "Undo", act: "undo-order", id } : null);
  } catch (e) { toast(dbMsg(e)); }
}
function openExclusive() {
  const st = settings(), m = model(), lcx = exLatest(st);
  const flavors = E.exList(st).map(f => { const v = exValue(m, f.name, lcx); return { name: f.name, serving: !!f.serving, since: f.since || null, est: v, tubs: v == null ? 0 : E.quarter(v), touched: false }; });
  const tops = {}, est = {};
  for (const c of E.CATALOG.filter(c => c.group === "excl")) { const v = manualState(c.key, m).v; est[c.key] = v; tops[c.key] = v == null ? 0 : E.quarter(v); }
  openSheet("exclusive", { flavors, tops, est, touched: {}, newName: "" });
}
// Keeps what's typed or ticked in the exclusive sheet across re-renders
function keepExFields(d) {
  d.flavors.forEach((f, i) => { const el = $("xs-" + i); if (el) f.serving = el.checked; });
  const n = $("x-new"); if (n) d.newName = n.value;
}
function addFlavor(d) {
  const name = (d.newName || "").trim().replace(/\s+/g, " ");
  if (!name) return "Type the new flavor's name first.";
  if (d.flavors.some(f => f.name.toLowerCase() === name.toLowerCase())) return `${name} is already on the list.`;
  d.flavors.push({ name, serving: true, since: null, est: null, tubs: 0, touched: false }); d.newName = "";
  return null;
}
async function saveExclusive() {
  const d = sheet.data, at = new Date().toISOString();
  keepExFields(d);
  if ((d.newName || "").trim()) { const err = addFlavor(d); if (err) return toast(err); }
  const next = settings();
  next.exclusives = d.flavors.map(f => ({ name: f.name, serving: !!f.serving, since: f.since || at }));
  next.updatedAt = at;
  try {
    await Store.set("config/settings", next);
    for (const f of d.flavors) if (f.touched) await Store.add("counts", { item: "exclusive", name: f.name, value: f.tubs, at });
    for (const k of Object.keys(d.touched).filter(k => d.touched[k])) await Store.add("counts", { item: k, value: d.tops[k], at });
    closeSheet(); toast("Exclusive saved");
  } catch (e) { toast(dbMsg(e)); }
}
async function cancelOrder(id, reason) {
  try {
    await Store.update("orders/" + id, { status: "cancelled", cancelledAt: new Date().toISOString(), reason });
    S.confirmCancel = null; render();
    toast(reason === "not_coming" ? "Marked as not coming" : reason === "undo" ? "Order removed" : "Order cancelled");
  } catch (e) { toast(dbMsg(e)); }
}
async function saveArrive() {
  const d = sheet.data, at = new Date().toISOString();
  if (!Object.values(d.lines).some(q => q > 0)) return cancelOrder(d.id, "not_coming").then(closeSheet);
  if ($("restComing")) d.rest = $("restComing").checked;
  const rest = {}; for (const k in d.orig) { const left = d.orig[k] - (d.lines[k] || 0); if (left > 0) rest[k] = left; }
  try {
    const o = S.data.orders.find(x => x.id === d.id) || {};
    if (Object.keys(rest).length && d.rest !== false) await Store.add("orders", { supplier: d.supplier, lines: rest, placedAt: o.placedAt || at, arrivesOn: E.addDays(calToday(), 1), window: null, windowStart: null, winFrom: null, winTo: null, status: "placed", restOf: d.id });
    // Order lines are in store packs (a box of 48 brownie servings, a 49.5 oz cereal box);
    // stock is kept in counting units, so convert before adding.
    for (const k in d.lines) if (d.lines[k] > 0) await Store.add("deliveries", isEx(k) ? { item: "exclusive", name: k.slice(3), qty: d.lines[k], at, source: d.supplier, orderId: d.id } : { item: k, qty: +(d.lines[k] * (E.BY_KEY[k].pack || 1)).toFixed(2), at, source: d.supplier, orderId: d.id });
    await Store.update("orders/" + d.id, { status: "arrived", arrivedAt: at, received: d.lines });
    closeSheet(); toast(Object.keys(rest).length && d.rest !== false ? "Added to stock. The rest stays on order." : "Added to stock");
  } catch (e) { toast(dbMsg(e)); }
}
async function saveDelivery() {
  const d = sheet.data, item = $("delItem").value, src = $("delSrc").value;
  try { await Store.add("deliveries", { item, qty: d.qty, at: new Date().toISOString(), source: src }); closeSheet(); toast("Added to stock"); }
  catch (e) { toast(dbMsg(e)); }
}
function draftSettings() {
  // Blank, negative or nonsense entries keep the previous value instead of saving 0
  const d = sheet.data, n = id => { const el = $(id); const v = el ? parseFloat(el.value) : NaN; return isNaN(v) || v < 0 || v > 100000 ? null : v; }, keep = (v, o) => (v == null ? o : v);
  const t = (id, o) => { const el = $(id); return el && /^\d\d:\d\d$/.test(el.value) ? el.value : o; };
  d.cap = keep(n("s-cap"), d.cap);
  d.floors.sunWed = keep(n("s-fsw"), d.floors.sunWed); d.floors.thuSat = keep(n("s-fts"), d.floors.thuSat);
  d.gordon.windows[0].cutoff = t("s-c1", d.gordon.windows[0].cutoff); d.gordon.windows[1].cutoff = t("s-c2", d.gordon.windows[1].cutoff);
  d.gordon.minimum = keep(n("s-gmin"), d.gordon.minimum);
  d.supplies.samsMinimum = keep(n("s-smin"), d.supplies.samsMinimum); d.supplies.coverTo = keep(n("s-cover"), d.supplies.coverTo);
  if ($("t-name-0")) d.team = [0, 1, 2, 3].map(i => ({ name: $("t-name-" + i).value.trim(), phone: $("t-phone-" + i).value.trim() })).filter(p => p.name || p.phone);
  d.yields.vanilla = keep(n("s-yv"), d.yields.vanilla); d.yields.chocolate = keep(n("s-yc"), d.yields.chocolate); d.yields.exclusive = keep(n("s-ye"), d.yields.exclusive);
  d.closedDates = d.closedDates || [];
  return d;
}
// Checks the settings form; returns [message, field id] for the first problem, or null.
function settingsProblem() {
  const raw = id => { const el = $(id); return el ? el.value.trim() : ""; };
  const num = id => raw(id) === "" ? NaN : Number(raw(id));
  const cap = num("s-cap");
  const checks = [
    [!(Number.isInteger(cap) && cap >= 4 && cap <= 40), "Most tubs ever has to be a whole number from 4 to 40.", "s-cap"],
    [!(num("s-fsw") >= 0 && num("s-fsw") <= cap), "The Sunday to Wednesday floor has to be between 0 and the most tubs.", "s-fsw"],
    [!(num("s-fts") >= 0 && num("s-fts") <= cap), "The Thursday to Saturday floor has to be between 0 and the most tubs.", "s-fts"],
    [!/^\d\d:\d\d$/.test(raw("s-c1")) || !/^\d\d:\d\d$/.test(raw("s-c2")) || raw("s-c1") >= raw("s-c2"), "The first Gordon's order-by time has to be earlier than the second.", "s-c1"],
    [!(num("s-gmin") >= 0 && num("s-gmin") <= 1000), "Gordon's no-fee amount has to be between $0 and $1,000.", "s-gmin"],
    [!(num("s-smin") >= 0 && num("s-smin") <= 1000), "Sam's free-delivery amount has to be between $0 and $1,000.", "s-smin"],
    [!(num("s-cover") >= 5 && num("s-cover") <= 28), "Stock each order for has to be between 5 and 28 nights.", "s-cover"],
    [!(num("s-yv") >= 5 && num("s-yv") <= 60), "Servings per vanilla tub has to be between 5 and 60.", "s-yv"],
    [!(num("s-yc") >= 5 && num("s-yc") <= 60), "Servings per chocolate tub has to be between 5 and 60.", "s-yc"],
    [!(num("s-ye") >= 5 && num("s-ye") <= 60), "Servings per exclusive tub has to be between 5 and 60.", "s-ye"],
  ];
  const bad = checks.find(c => c[0]);
  if (bad) return [bad[1], bad[2]];
  const seen = new Set();
  for (let i = 0; i < 4; i++) {
    const nm = raw("t-name-" + i), ph = raw("t-phone-" + i);
    if (!nm && !ph) continue;
    if (!nm) return [`Add a name for ${ph}.`, "t-name-" + i];
    if (!normPhone(ph)) return [`${nm}'s number doesn't look right. Use a 10-digit US cell number.`, "t-phone-" + i];
    if (seen.has(nm.toLowerCase())) return [`${nm} is listed twice.`, "t-name-" + i];
    seen.add(nm.toLowerCase());
  }
  return null;
}
async function saveSettings() {
  const problem = settingsProblem();
  if (problem) { toast(problem[0]); const el = $(problem[1]); if (el) el.focus(); return; }
  const d = draftSettings(), next = settings();
  next.cap = d.cap >= 1 ? Math.round(d.cap) : next.cap;
  next.floors = { sunWed: Math.max(0, d.floors.sunWed), thuSat: Math.max(0, d.floors.thuSat) };
  next.gordon = { windows: d.gordon.windows, minimum: Math.max(0, d.gordon.minimum), fee: next.gordon.fee };
  next.supplies = { topUpBelow: next.supplies.topUpBelow, coverTo: Math.min(28, Math.max(5, Math.round(d.supplies.coverTo))), samsMinimum: Math.max(0, d.supplies.samsMinimum) };
  for (const f of ["vanilla", "chocolate", "exclusive"]) if (d.yields[f] >= 5 && d.yields[f] <= 60) next.yields[f] = d.yields[f];
  next.team = (d.team || []).filter(p => p.name && normPhone(p.phone)).map(p => ({ name: p.name, phone: normPhone(p.phone) }));
  if ($("t-me")) setMyName($("t-me").value);
  next.closedDates = d.closedDates; next.updatedAt = new Date().toISOString();
  try { await Store.set("config/settings", next); closeSheet(); toast("Settings saved"); } catch (e) { toast(dbMsg(e)); }
}
function copyText(text) {
  try { navigator.clipboard.writeText(text).then(() => toast("Copied"), () => openSheet("copy", { text })); } catch (_) { openSheet("copy", { text }); }
}

// ---------- events ----------
document.addEventListener("click", e => {
  const sb = e.target.closest("[data-step]");
  if (sb && sheet) {
    const id = sb.dataset.id, dir = +sb.dataset.step, d = sheet.data;
    if (sheet.kind === "count") {
      if (id === "bLd" || id === "bLoose") { d.vals[id] = Math.max(0, +(d.vals[id] + dir * (id === "bLd" ? 0.25 : 1)).toFixed(2)); d.touched.brownies = true; }
      else { d.vals[id] = Math.max(0, +(d.vals[id] + dir * (/^fx\d+$/.test(id) ? 0.25 : E.BY_KEY[id].step)).toFixed(2)); d.touched[id] = true; }
    } else if (sheet.kind === "order" || sheet.kind === "arrive") {
      const k = id.slice(2); d.lines[k] = Math.max(0, d.lines[k] + dir);
      if (sheet.kind === "order") keepOrderFields(d);
      else if ($("restComing")) d.rest = $("restComing").checked;
    } else if (sheet.kind === "exclusive") {
      keepExFields(d);
      if (id.startsWith("xf")) { const f = d.flavors[+id.slice(2)]; f.tubs = Math.max(0, f.tubs + dir * 0.25); f.touched = true; }
      else { const k = id.slice(3); d.tops[k] = Math.max(0, +(d.tops[k] + dir * 0.25).toFixed(2)); d.touched[k] = true; }
    } else if (sheet.kind === "delivery") {
      d.item = $("delItem").value; d.src = $("delSrc").value;
      const c = E.BY_KEY[d.item], by = id === "delpk" ? c.pack : c.step;
      d.qty = Math.max(0, +(d.qty + dir * by).toFixed(2));
    }
    const body = document.querySelector(".sheet .body"), top = body ? body.scrollTop : 0;
    renderSheet(); const b2 = document.querySelector(".sheet .body"); if (b2) b2.scrollTop = top;
    return;
  }
  const tb = e.target.closest(".tabbtn[data-tab]");
  if (tb) { setTab(tb.dataset.tab); return; }
  const el = e.target.closest("[data-act]"); if (!el) return;
  const act = el.dataset.act;
  if (act === "scrim" && e.target !== el) return;
  switch (act) {
    case "scrim": case "close": closeSheet(); break;
    case "refresh": syncSquare(true); break;
    case "open-count": openCount(); break;
    case "open-delivery": openSheet("delivery", { item: "oreos", qty: 1 }); break;
    case "bought-any": openSheet("delivery", { item: el.dataset.key, qty: +el.dataset.qty || 1, src: el.dataset.src || null }); break;
    case "open-settings": openSheet("settings", JSON.parse(JSON.stringify(settings()))); break;
    case "place-gordon": if (S.lastGordon) openSheet("order", { supplier: "gordon", lines: Object.assign({}, S.lastGordon.lines), arrivesOn: S.lastGordon.arriveOn, window: S.lastGordon.window }); break;
    case "place-sams": if (S.lastSams) openSheet("order", { supplier: "sams", lines: Object.assign({}, S.lastSams.lines), arrivesOn: defaultArrival("sams") }); break;
    case "place-gordon-addons": { const g = model().sup.plans.gordon; const lines = Object.fromEntries(g.basket.map(x => [x.key, x.packs])); const st = settings(), ns = nowStamp(), late = st.gordon.windows[st.gordon.windows.length - 1];
      openSheet("order", { supplier: "gordon", lines, arrivesOn: ns.slice(11, 16) < late.cutoff ? ns.slice(0, 10) : E.addDays(ns.slice(0, 10), 1), window: late.label }); break; }
    case "copy-gordon": if (S.lastGordon) copyText(orderText(S.lastGordon.lines, settings(), "gordon", `deliver ${dayWord(S.lastGordon.arriveOn, calToday())} ${S.lastGordon.window}`)); break;
    case "log-gordon": { const st = settings(), ns = nowStamp(), late = st.gordon.windows[st.gordon.windows.length - 1]; const lines = { vanilla: 0, chocolate: 0, bananas: 0 };
      openSheet("order", { supplier: "gordon", lines, arrivesOn: ns.slice(11, 16) < late.cutoff ? ns.slice(0, 10) : E.addDays(ns.slice(0, 10), 1), window: late.label }); break; }
    case "log-sams": openSheet("order", { supplier: "sams", lines: {}, arrivesOn: defaultArrival("sams") }); break;
    case "copy-sams": if (S.lastSams) copyText(orderText(S.lastSams.lines, settings(), "sams")); break;
    case "edit-order": { const o = S.data.orders.find(x => x.id === el.dataset.id); if (o) openSheet("order", { edit: true, id: o.id, supplier: o.supplier, lines: Object.fromEntries(Object.entries(o.lines || {}).filter(([, q]) => q > 0)), arrivesOn: o.arrivesOn, window: o.window, winFrom: o.winFrom || "", winTo: o.winTo || "" }); break; }
    case "arrived": { const o = S.data.orders.find(x => x.id === el.dataset.id); if (o) { const lines = Object.fromEntries(Object.entries(o.lines || {}).filter(([k, q]) => q > 0 && catOf(k))); openSheet("arrive", { id: o.id, supplier: o.supplier, lines, orig: Object.assign({}, lines) }); } break; }
    case "notcoming": guarded(() => cancelOrder(el.dataset.id, "not_coming")); break;
    case "cancel-order": S.confirmCancel = el.dataset.id; render(); break;
    case "keep-order": S.confirmCancel = null; render(); break;
    case "confirm-cancel": guarded(() => cancelOrder(el.dataset.id, "not_placed")); break;
    case "undo-order": $("toastRoot").innerHTML = ""; guarded(() => cancelOrder(el.dataset.id, "undo")); break;
    case "save-count": guarded(saveCount); break;
    case "save-order": guarded(saveOrder); break;
    case "save-arrive": guarded(saveArrive); break;
    case "save-delivery": guarded(saveDelivery); break;
    case "save-settings": guarded(saveSettings); break;
    case "add-closed": { const v = $("s-cdate").value; if (v) { draftSettings(); if (!sheet.data.closedDates.includes(v)) sheet.data.closedDates.push(v); renderSheet(); } break; }
    case "rm-closed": draftSettings(); sheet.data.closedDates = sheet.data.closedDates.filter(x => x !== el.dataset.ds); renderSheet(); break;
    case "claim": { closeSheet(); const id = el.dataset.id, me = myName(), names = teamOf(settings()).map(p => p.name);
      if (me && names.includes(me)) guarded(() => doClaim(id, me)); else openSheet("who", { id, then: "claim" }); break; }
    case "unclaim": guarded(async () => { try { await Store.unclaim(el.dataset.id, myName()); toast("Everyone got a text that you can't."); } catch (e) { toast(dbMsg(e)); } }); break;
    case "pick-me": { const n = el.dataset.name; setMyName(n); const d = sheet && sheet.data; closeSheet(); if (d && d.then === "claim") guarded(() => doClaim(d.id, n)); else { toast(`This phone is ${n}'s`); } break; }
    case "test-texts": guarded(async () => {
      try { const r = await Store.testTexts(); toast(r.length ? r.map(x => `${x.name} ${x.ok ? "sent" : "failed (" + x.error + ")"}`).join(". ") : "Save names and numbers first."); }
      catch (e) { toast(dbMsg(e)); } }); break;
    case "open-exclusive": openExclusive(); break;
    case "save-exclusive": guarded(saveExclusive); break;
    case "add-flavor": { const d = sheet.data; keepExFields(d); const err = addFlavor(d); if (err) { toast(err); const n = $("x-new"); if (n) n.focus(); } else renderSheet(); break; }
    case "rm-flavor": { const d = sheet.data; keepExFields(d); d.flavors.splice(+el.dataset.i, 1); renderSheet(); break; }
    case "signout": lockOut(); break;
    case "retry-boot": boot(); break;
  }
});
// Keeps what's set in the order sheet across re-renders
function keepOrderFields(d) {
  if ($("arrivesSel")) d.arrivesOn = $("arrivesSel").value; if ($("windowSel")) d.window = $("windowSel").value;
  if ($("winFrom")) d.winFrom = $("winFrom").value; if ($("winTo")) d.winTo = $("winTo").value; if ($("textTeam")) d.textTeam = $("textTeam").checked;
}
document.addEventListener("change", e => {
  if (sheet && sheet.kind === "order" && e.target.id === "addLine" && e.target.value) { keepOrderFields(sheet.data); sheet.data.lines[e.target.value] = 1; renderSheet(); return; }
  if (sheet && sheet.kind === "arrive" && e.target.id === "restComing") { sheet.data.rest = e.target.checked; renderSheet(); return; }
  if (sheet && sheet.kind === "delivery" && e.target.id === "delItem") { sheet.data.item = e.target.value; sheet.data.qty = 1; sheet.data.src = null; renderSheet(); }
  if (sheet && sheet.kind === "delivery" && e.target.id === "delSrc") sheet.data.src = e.target.value;
});
document.addEventListener("toggle", e => { const d = e.target; if (d && d.dataset && d.dataset.keep) S.keep[d.dataset.keep] = d.open; }, true);
document.addEventListener("keydown", e => { if (e.key === "Escape" && sheet) closeSheet(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && S.booted && (!S.lastSync || Date.now() - S.lastSync > 5 * 60e3)) syncSquare(false); });

// ---------- passcode gate (website only) ----------
// The rule: nothing from the app is drawn until the server has accepted the passcode,
// and signing out (or the passcode changing) wipes everything loaded so far.
const MARK = `<svg class="mark" viewBox="0 0 40 40" aria-hidden="true" style="width:52px;height:52px"><circle cx="20" cy="20" r="18" fill="var(--accent)"/><circle cx="20" cy="20" r="12.5" fill="var(--van)"/><path d="M20 20 L20 7.5 A12.5 12.5 0 0 1 32.5 20 Z" fill="var(--choc)"/></svg><div class="wordmark" style="font-size:1.4rem">Campus Creamery</div>`;
const isLock = e => !!e && (e.code === "wrong_passcode" || e.code === "too_many_attempts");
function gateMsg(e, remembered) {
  const c = e && e.code;
  if (c === "wrong_passcode") return remembered ? "That passcode no longer works. Enter the current one." : "That passcode didn't work. Try again.";
  if (c === "too_many_attempts") return "Too many wrong tries from this network. Wait 15 minutes, then try again.";
  if (c === "network") return "Couldn't reach the server. Check your internet, then try again.";
  if (c === "not_configured") return "The server isn't set up yet.";
  return "The server had a problem. Try again in a minute.";
}
function lockScreen(inner) {
  closeSheet(); $("toastRoot").innerHTML = "";
  $("root").innerHTML = `<div class="gate">${inner}</div>`;
}
function wipe() {
  S.epoch++;
  if (Store.signOut) Store.signOut();
  S.data = { settingsDoc: null, counts: [], deliveries: [], orders: [] };
  S.daily = null; S.hourly = null; S.truncated = false; S.lastSync = null;
  S.booted = false; S.canSave = false; S.syncing = false; S.sq = { state: "loading" }; S.confirmCancel = null; S.tab = "today"; S.keep = {};
}
function lockOut(msg) { wipe(); gate(msg); }
function gate(err) {
  lockScreen(`<form id="gateForm" novalidate>${MARK}
    <label for="pass" class="muted">Enter the shop passcode to open the freezer.</label>
    <input id="pass" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" required>
    ${err ? `<div class="flag now" role="alert"><span>${esc(err)}</span></div>` : ""}
    <button class="btn primary" type="submit">Open</button></form>`);
  $("gateForm").addEventListener("submit", async ev => {
    ev.preventDefault();
    const code = $("pass").value.trim();
    if (!code) return $("pass").focus();
    const btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true; btn.textContent = "Checking…"; $("pass").disabled = true;
    const ep = S.epoch;
    let st;
    try { st = await Store.signIn(code); }
    catch (e) { if (ep === S.epoch) gate(gateMsg(e)); return; }
    if (ep !== S.epoch) return;
    S.data = st;
    $("root").innerHTML = SHELL; render();
    boot(true);
  });
  setTimeout(() => { const p = $("pass"); if (p) p.focus(); }, 50);
}

// ---------- boot ----------
let timers = false;
async function boot(justSignedIn) {
  if (Store.kind === "web") {
    if (Store.needsPasscode()) return gate();
    if (!justSignedIn) lockScreen(`<div class="gate-box">${MARK}<p class="muted" role="status">Opening the freezer…</p></div>`);
  } else render();
  const ep = S.epoch;
  let r;
  try {
    r = await Store.init(state => { if (ep === S.epoch) { S.data = state; render(); } },
                         e => { if (ep === S.epoch) lockOut(gateMsg(e, true)); });
  } catch (e) {
    if (ep !== S.epoch) return;
    if (isLock(e)) return lockOut(gateMsg(e, true));
    if (Store.kind === "web") return lockScreen(`<div class="gate-box">${MARK}<div class="flag now" role="alert"><span>${esc(gateMsg(e))}</span></div><button class="btn primary" type="button" data-act="retry-boot">Try again</button></div>`);
    const er = sqError(e); S.sq = { state: "error", code: er.code, msg: er.msg }; S.booted = true; S.canSave = false; render(); return;
  }
  if (ep !== S.epoch) return;
  if (!$("shell")) $("root").innerHTML = SHELL;
  try {
    const q = new URLSearchParams(location.search), claimId = q.get("claim");
    if (claimId) { history.replaceState(null, "", location.pathname); setTimeout(() => openSheet("claimlink", { id: claimId }), 0); }
  } catch (_) {}
  S.booted = true; S.canSave = !!r.canSave;
  if (!r.ok || !r.canSales) { const er = sqError({ code: r.code || r.salesCode }); S.sq = { state: "error", code: er.code, msg: er.msg }; render(); return; }
  render();
  await syncSquare(false);
  if (!timers) { timers = true; setInterval(() => { if (!document.hidden) syncSquare(false); }, 5 * 60e3); setInterval(() => { renderStatus(); }, 60e3); }
}
boot();
})();
