/* The interface. Everything it decides comes from Engine; text reaches the page only as text nodes. */
(function () {
"use strict";
const E = window.Engine, $ = s => document.querySelector(s);
const block = document.getElementById("data");
const demo = block ? JSON.parse(block.textContent) : null;
const REPO = "https://github.com/sibrahimpa1/pm-compliance-agent";
const KEEP = "compliance-desk-2";
let base, state, ctx, me, csrf = "", version = 0, pages = {}, etag = null;
const ui = {forms: {}, picked: null, only: "", status: "", log: "", zoom: false, busy: false, draft: null, show: "all", month: null, off: [], deadlines: "all", vendors: "summary", props: "all"};

// ------------------------------------------------------------------ dom
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value" || k === "checked" || k === "disabled") el[k] = v;
    else if (k === "css") Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(9).filter(x => x !== null && x !== undefined && x !== false));
  return el;
}
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS("http:" + "//www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
}
const icon = name => svg("svg", {class: "i", viewBox: "0 0 24 24", "aria-hidden": "true"}, ...ICONS[name].map(p => typeof p === "string" ? svg("path", {d: p}) : svg(p[0], p[1])));
const button = (label, onclick, more) => { const m = Object.assign({type: "button", onclick}, more); m.class = "btn" + (m.class ? " " + m.class : ""); return h("button", m, label); };
const chip = (ic, label) => h("span", {class: "chip"}, h("span", {class: "ico"}, icon(ic)), label);
const cardHead = (ic, label, ...end) => h("div", {class: "card-head"}, h("h2", {css: {display: "contents"}}, chip(ic, label)), end);
const flush = (ic, label, body, ...end) => h("section", {class: "card flush"}, cardHead(ic, label, ...end), body);
const tile = (ic, kind) => h("span", {class: "tile" + (kind ? " " + kind : "")}, icon(ic));
const badge = (kind, text, ic) => h("span", {class: "badge" + (kind ? " " + kind : "")}, ic && icon(ic), text);
const dot = kind => h("i", {class: "dot " + kind});
const parts = list => h("div", {class: "parts", "aria-hidden": "true"}, list.map(k => h("i", {class: k})));
const seg = (label, options, on, pick) => h("div", {class: "seg", role: "group", "aria-label": label}, options.map(([k, text, n]) =>
  h("button", {type: "button", "aria-pressed": String(k === on), onclick: () => pick(k)}, text, n !== undefined && h("span", {class: "n"}, String(n)))));
const empty = (ic, title, more) => h("div", {class: "empty" + (more ? "" : " small-empty")}, tile(ic), h("h2", {}, title), more);
const initials = name => name.replace(/&/g, " ").split(/\s+/).filter(w => w && !/^(llc|inc\.?|co\.?|lp|and|the)$/i.test(w)).slice(0, 2).map(w => [...w][0].toUpperCase()).join("");
const avatar = name => h("span", {class: "avatar", "aria-hidden": "true"}, initials(name));
const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const list = names => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
const day = iso => iso ? E.niceDate(iso) : "";
const shortDay = iso => E.niceDate(iso).replace(/, \d+$/, "");
const WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekday = iso => WEEK[new Date(iso + "T00:00:00Z").getUTCDay()];
const usd = n => "$" + E.commas(n);
const narrow = () => matchMedia("(max-width:900px)").matches;
const STATUS = {ok: ["good", "check", "In order"], clear: ["good", "check", "Clear"], override: ["warn", "clock", "Override"],
  held: ["bad", "x", "On hold"], paused: ["bad", "shield-off", "No cover"], gaps: ["bad", "circle-alert", "Gaps"],
  review: ["warn", "search", "To review"], expiring: ["warn", "clock", "Expiring"], released: ["accent", "send", "Released"], done: ["", "check", "Done"]};
const mark = (key, text) => badge(STATUS[key][0], text || STATUS[key][2], STATUS[key][1]);
const SHORT = {gl_occurrence: "Liability, each", gl_aggregate: "Liability, total", auto: "Auto", umbrella: "Umbrella",
  workers_comp: "Workers comp", additional_insured: "Add. insured", waiver: "Waiver", license: "Licence", w9: "W-9"};
const FIELD = Object.assign({}, E.LABEL, {name_ok: "Name matches", effective: "Starts", expiry: "Ends", tin: "Tax ID present",
  signature: "Signed"});
const WHY = {scan: "Read from a scan", hard_to_read: "Hard to read", close: "Similar, not the same name", different: "Different name",
  missing: "Not found on the page", unread: "Not recognised"};
const CHANNEL = {email: "Email", internal: "Internal", buildium_api: "Buildium API", browser_step: "By hand in Buildium"};
const EVENT = {review_undone: "Review undone", document_rejected: "Document rejected", document_confirmed: "Document confirmed",
  reply_filed: "Reply filed", reply_dismissed: "Reply dismissed", reply_reopened: "Reply reopened", released: "Job released",
  recalled: "Job recalled", reassigned: "Vendor changed", override: "Override", override_revoked: "Override ended",
  approved: "Approved", rejected: "Skipped", skipped: "Skipped", draft_reopened: "Draft reopened", queued: "Draft written",
  draft_closed: "Draft closed", draft_changed: "Draft changed", change_verified: "Change verified", chase_paused: "Chasing paused",
  chase_resumed: "Chasing resumed", rules_published: "Rules published", clock_moved: "Date moved", sent: "Sent",
  send_refused: "Send refused", send_failed: "Send failed", send_recovered: "Send recovered", status_change: "Status changed",
  dispatch_paused: "Dispatch paused", dispatch_resumed: "Dispatch resumed", run_started: "Audit started",
  run_finished: "Audit finished", pack_exported: "Audit pack exported", original_opened: "Original opened", uploaded: "File added",
  signed_in: "Signed in", user_saved: "User saved", user_disabled: "User disabled"};

// ------------------------------------------------------------------ data
const can = level => E.ROLES[me.role] >= level;
function refreshContext() {
  if (!demo) return;
  const last = state.log.length ? state.log[state.log.length - 1].ts : "";
  const now = state.clock + new Date().toISOString().slice(10, 19) + "Z";
  ctx = {today: state.clock, now: now > last ? now : last};
}
function adopt(d) {
  base = d.base; state = d.state; ctx = d.ctx; csrf = d.csrf; version = d.version;
  me = d.user;
}
async function call(method, path, body, type) {
  const headers = {"X-CSRF-Token": csrf};
  if (body !== undefined) headers["Content-Type"] = type || "application/json";
  if (method === "GET" && path === "/api/state" && etag) headers["If-None-Match"] = etag;
  let r;
  try {
    r = await fetch(path, {method, headers, body: type || body === undefined ? body : JSON.stringify(body)});
  } catch (_) { throw new Error("The server did not answer. Nothing was changed."); }
  if (r.status === 304) return null;
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== "/api/login") { me = null; signIn(); throw new Error("Sign in to continue"); }
  if (!r.ok) throw Object.assign(new Error(data.error || "Something went wrong"), {code: data.code});
  if (path === "/api/state") etag = r.headers.get("ETag");
  return data;
}
function kept() {
  try {
    const k = JSON.parse(localStorage.getItem(KEEP) || "null");
    return k && k.key === demo.key && k.state && ["queue", "log", "rulesets", "overrides"].every(x => Array.isArray(k.state[x])) ? k : null;
  } catch (_) { return null; }
}
function save() {
  try { localStorage.setItem(KEEP, JSON.stringify({as_of: demo.as_of, key: demo.key, state, role: me.role})); } catch (_) { /* private window */ }
}
function commandId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, x => ("0" + x.toString(16)).slice(-2)).join("");
}
/* Run one command, redraw, and offer to take it back. Returns the result, or null when refused. */
async function run(name, payload, said, undo, after) {
  if (ui.busy) return null;
  ui.busy = true;
  let result = null;
  try {
    if (demo) {
      const other = kept(); // the desk may be open in another tab
      if (other) state = other.state;
      refreshContext();
      const next = E.clone(state);
      result = E.apply(base, next, ctx, me, name, payload);
      state = next;
      refreshContext();
      save();
    } else {
      const d = await call("POST", "/api/command", {id: commandId(), name, payload});
      result = d.result; adopt(d); etag = null;
    }
  } catch (e) {
    ui.busy = false;
    toast(e.message || "Something went wrong");
    if (!demo && e.code === "conflict") reload();
    return null;
  }
  ui.busy = false;
  if (after) after(result);
  draw();
  if (said) toast(typeof said === "function" ? said(result) : said, undo ? () => undo(result) : null);
  return result;
}
async function reload() {
  try {
    const d = await call("GET", "/api/state");
    if (d) { adopt(d); draw(); }
  } catch (_) { /* the next action reports it */ }
}
async function fetchFile(path, name) {
  try {
    const r = await fetch(path);
    if (r.status === 401) { me = null; signIn(); throw new Error("Sign in to continue"); }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "The file could not be made");
    download(name, await r.blob());
    return true;
  } catch (e) { toast(e instanceof TypeError ? "The server did not answer" : e.message); return false; }
}
let toastTimer = 0;
function toast(text, undo) {
  clearTimeout(toastTimer);
  const box = h("div", {}, h("span", {}, text), undo && button("Undo", () => { $("#toast").replaceChildren(); undo(); }));
  $("#toast").replaceChildren(box);
  const hide = () => { if (!box.matches(":hover, :focus-within")) $("#toast").replaceChildren(); else toastTimer = setTimeout(hide, 2000); };
  toastTimer = setTimeout(hide, undo ? 9000 : 6000);
}

// ------------------------------------------------------------------ facts used by several views
const kindOf = id => E.byId(base.vendors, id) ? "vendor" : "owner";
const hrefOf = id => kindOf(id) === "vendor" ? "#vendors/" + id : "#properties/" + (E.byId(base.owners, id).property_ids[0] || "");
const entityLink = id => {
  const who = E.entity(base, id);
  return who ? h("a", {class: "link", href: hrefOf(id)}, who.name) : id;
};
const vendorName = id => id ? E.nameOf(base, id) : "No vendor";
const address = j => E.byId(base.properties, j.property_id).address;
const bookedJobs = () => E.openJobs(base, state, ctx.today).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.id < b.id ? -1 : 1);
/* A job as people see it: released, or the decision of the rules. `lost` means released, but the cover changed since. */
function standing(j) {
  const v = E.decide(base, state, ctx, j), rel = state.released[j.id];
  const o = rel && rel.override && state.overrides.find(x => x.id === rel.override); // it went out with these gaps known
  return {v, rel, key: rel ? "released" : v.state, lost: !!rel && v.state === "held" && v.gaps.some(g => !o || !o.codes.includes(g.code))};
}
const tone = s => s.lost ? "bad" : {held: "bad", override: "warn", released: "accent", clear: "good"}[s.key];
const jobMark = j => { const s = standing(j); return s.lost ? badge("bad", "Released, cover lost", "triangle-alert") : mark(s.key); };
function heldFor(id) {
  return E.openJobs(base, state, ctx.today).filter(j => j.vendor_id === id && E.decide(base, state, ctx, j).state === "held");
}
function soonest(id) {
  const jobs = heldFor(id).map(j => j.start).sort();
  return jobs[0] || "9999";
}
const GROUP = {"Replies": "mail", "Documents to check": "file-text", "Messages": "send", "Buildium changes": "refresh-cw"};
function workItems() {
  const items = [];
  E.openReplies(base, state, ctx).forEach(m => {
    const match = E.matchReply(base, state, ctx, m), docs = base.docs.filter(d => d.message_id === m.id);
    const fx = match.entity_id && match.level !== "low" ? E.preview(base, state, ctx, {replies: {[m.id]: {status: "filed", entity_id: match.entity_id}}}) : {clears: []};
    items.push({id: m.id, group: "Replies", title: match.entity_id ? E.nameOf(base, match.entity_id) : m.from,
      sub: docs.length ? docs.map(d => E.DOC_LABEL[d.doc_type]).join(", ") : m.text.replace(/\s+/g, " "),
      tag: match.warnings.includes("verify_by_phone") ? ["warn", "Verify"] : fx.clears.length ? ["good", "Clears " + fx.clears.length] : null,
      sort: m.received});
  });
  state.queue.filter(r => r.status === "pending").forEach(r => {
    const held = heldFor(r.entity_id), tag = held.length ? ["bad", held.length + " held"] : null;
    if (r.kind === "review_task") items.push({id: r.payload.doc_id, group: "Documents to check", title: r.entity_name,
      sub: E.DOC_LABEL[r.doc_type], tag, sort: soonest(r.entity_id)});
    else if (r.kind === "buildium_change") items.push({id: "q" + r.id, group: "Buildium changes", title: r.entity_name, sub: r.subject, tag: null, sort: "" + r.id});
    else items.push({id: "q" + r.id, group: "Messages", title: r.entity_name,
      sub: r.subject.replace(/ \[.*\]$/, ""), tag, sort: soonest(r.entity_id), row: r.id, call: r.kind === "escalation"});
  });
  const order = Object.keys(GROUP);
  return items.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
}

// ------------------------------------------------------------------ deadline calendar
/* Everything with a date: booked jobs, the last day of cover and the next reminder. */
function deadlines(property) {
  const out = [], add = (date, kind, ic, text, sub, href) => out.push({date, kind, icon: ic, text, sub, href});
  base.jobs.map(j => E.jobView(base, state, j)).filter(j => !property || j.property_id === property).forEach(j => {
    const open = !j.done && j.end >= ctx.today, s = open ? standing(j) : null;
    if (!open && !j.done) return;
    const kind = !open ? "done" : s.lost ? "held" : s.key;
    for (let d = j.start, n = 0; d <= j.end && n < 60; d = E.addDays(d, 1), n++)
      add(d, "job " + kind, {held: "x", override: "clock", released: "send"}[kind] || "check", j.title, address(j) + ", " + vendorName(j.vendor_id), open ? "#dispatch/" + j.id : null);
  });
  const mine = property ? new Set(base.jobs.map(j => E.jobView(base, state, j)).filter(j => j.property_id === property && !j.done).map(j => j.vendor_id)) : null;
  const prop = property && E.byId(base.properties, property);
  const people = base.vendors.filter(v => !mine || mine.has(v.id)).concat(base.owners.filter(o => !prop || o.id === prop.owner_id));
  people.forEach(w => {
    const docs = E.docsOf(base, state, w.id);
    (kindOf(w.id) === "vendor" ? ["coi", "trade_license"] : ["landlord_insurance"]).forEach(t => {
      const until = E.coveredUntil(docs, t, ctx.today);
      if (until) add(until, "ends", "umbrella", w.name, E.DOC_LABEL[t] + " ends", hrefOf(w.id));
    });
    E.requestsFor(base, state, ctx, w.id).forEach(q => {
      const seq = E.sequence(base, state, ctx, q), next = seq.steps.find(s => s.status === "planned" || s.status === "pending");
      if (next) add(next.on, "remind", next.step === seq.steps.length - 1 ? "phone-call" : "mail", w.name, next.step === seq.steps.length - 1 ? "Call" : next.step ? "Reminder " + next.step : "First message", hrefOf(w.id));
    });
  });
  const rank = e => ["job held", "ends", "job override", "job clear", "job released", "remind", "job done"].indexOf(e.kind);
  return out.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : rank(a) - rank(b));
}
const evDot = e => dot({"job held": "bad", ends: "warn", "job override": "warn", remind: "none", "job done": "none", "job released": "accent"}[e.kind] || "good");
function openDay(date, events) {
  const box = $("#dialog"), close = h("button", {type: "button", class: "btn icon sm end", "aria-label": "Close", onclick: () => box.close()}, icon("x"));
  box.replaceChildren(h("div", {class: "card-head"}, h("h2", {id: "dialog-title"}, weekday(date) + ", " + shortDay(date)), close),
    events.length ? h("div", {class: "items"}, events.map(e => h(e.href ? "a" : "div", {href: e.href, onclick: e.href ? () => box.close() : null},
      tile(e.icon, {"job held": "bad", ends: "warn", "job override": "warn", remind: "none", "job done": "none"}[e.kind] || "good"),
      h("span", {class: "txt"}, h("b", {}, e.text), h("span", {class: "sub"}, e.sub)), e.href && icon("chevron-right")))) : empty("calendar-days", "Nothing on this day"));
  box.showModal();
}
function calendar(property) {
  const month = ui.month || ctx.today.slice(0, 7), first = month + "-01", all = deadlines(property);
  const step = n => { const m = +month.slice(5) - 1 + n, y = +month.slice(0, 4) + Math.floor(m / 12); ui.month = y + "-" + ("0" + ((m + 12) % 12 + 1)).slice(-2); draw(); };
  const events = all.filter(e => ui.deadlines === "all" || (ui.deadlines === "jobs" ? e.kind.startsWith("job") : e.kind === (ui.deadlines === "cover" ? "ends" : "remind")));
  const start = E.addDays(first, -new Date(first + "T00:00:00Z").getUTCDay()), days = [];
  for (let n = 0; n < 42; n++) { const d = E.addDays(start, n); if (n % 7 === 0 && n && d.slice(0, 7) > month) break; days.push(d); }
  return h("section", {class: "card flush tall", "aria-label": "Deadline calendar"}, h("div", {class: "card-head"}, h("div", {css: {display: "contents"}}, chip("calendar-days", "Deadlines")),
    h("div", {class: "cal-head end"}, button(icon("chevron-left"), () => step(-1), {id: "cal-back", class: "icon sm ghost", "aria-label": "Month before"}), h("h2", {"aria-live": "polite"}, MONTH[+month.slice(5) - 1] + " " + month.slice(0, 4)),
      button(icon("chevron-right"), () => step(1), {id: "cal-next", class: "icon sm ghost", "aria-label": "Month after"})),
    seg("Show", [["all", "All"], ["jobs", "Jobs"], ["cover", "Cover"], ["reminders", "Reminders"]], ui.deadlines, k => { ui.deadlines = k; draw(); })),
  h("div", {class: "cal"}, WEEK.map(w => h("div", {class: "wd"}, h("span", {"aria-hidden": "true"}, w.slice(0, 3)), h("span", {class: "sr"}, w))), days.map((d, n) => {
    const mine = events.filter(e => e.date === d), most = mine.length > 3 ? 2 : 3;
    return h("div", {class: "d" + (d.slice(0, 7) !== month ? " out" : "") + (d === ctx.today ? " today" : "") + (n >= days.length - 7 ? " last" : "")},
      h("button", {type: "button", class: "no", "aria-label": weekday(d) + ", " + day(d) + ", " + plural(mine.length, "entry", "entries"), onclick: () => openDay(d, mine)}, String(+d.slice(8))),
      mine.slice(0, most).map(e => h(e.href ? "a" : "span", {class: "ev " + e.kind.replace("job ", ""), href: e.href, title: e.text + ", " + e.sub}, icon(e.icon), h("span", {}, e.text))),
      mine.length > most && h("button", {type: "button", class: "more", onclick: () => openDay(d, mine)}, (mine.length - most) + " more"),
      h("div", {class: "dots", "aria-hidden": "true"}, mine.slice(0, 4).map(evDot)));
  })));
}
const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ------------------------------------------------------------------ charts
/* A step area drawn at any width: the lines stretch, the text does not. `points` are [date, value]. */
function areaChart(points, top, name, words) {
  const n = points.length - 1, x = i => i / n * 100, y = v => 100 - v / top * 100;
  let line = "M0 " + y(points[0][1]);
  points.forEach((p, i) => { if (i) line += "H" + x(i) + "V" + y(p[1]); });
  const s = svg("svg", {viewBox: "0 0 100 100", preserveAspectRatio: "none", role: "img", "aria-label": name});
  const grad = svg("linearGradient", {id: "fade", x1: 0, x2: 0, y1: 0, y2: 1}, svg("stop", {"stop-color": "#4d7c0f", "stop-opacity": ".34"}), svg("stop", {offset: 1, "stop-color": "#4d7c0f", "stop-opacity": ".02"}));
  s.append(svg("defs", {}, grad));
  const ticks = [0, Math.round(top / 3), Math.round(top * 2 / 3), top];
  ticks.forEach(t => s.append(svg("path", {d: "M0 " + y(t) + "H100", stroke: "#e3e8df", "vector-effect": "non-scaling-stroke"})));
  s.append(svg("path", {d: line + "V100H0Z", fill: "url(#fade)"}), svg("path", {d: line, fill: "none", stroke: "#166534", "stroke-width": 2.5, "stroke-linejoin": "round", "vector-effect": "non-scaling-stroke"}));
  const months = [];
  points.forEach((p, i) => { if (i && p[0].slice(0, 7) !== points[i - 1][0].slice(0, 7)) months.push([i, MONTH[+p[0].slice(5, 7) - 1].slice(0, 3)]); });
  const every = innerWidth < 640 ? 3 : 1, cursor = h("i", {class: "cursor", hidden: true}), pin = h("i", {class: "pin", hidden: true}), tip = h("div", {class: "tip", hidden: true});
  const plot = h("div", {class: "plot", tabindex: "0", role: "group", "aria-label": name}, s, ticks.map(t => h("span", {class: "y", css: {top: y(t) + "%"}}, String(t))),
    months.filter((m, k) => k % every === 0 && x(m[0]) < 98).map(([i, t]) => h("span", {class: "x", css: {left: x(i) + "%"}}, t)), cursor, pin, tip);
  let at = 0;
  const point = i => {
    at = Math.max(0, Math.min(n, i));
    const [d, v] = points[at], shift = x(at) < 14 ? "-12px" : x(at) > 86 ? "calc(-100% + 12px)" : "-50%";
    [cursor, pin, tip].forEach(e => { e.hidden = false; e.style.left = x(at) + "%"; });
    pin.style.top = tip.style.top = y(v) + "%";
    tip.style.transform = "translate(" + shift + "," + (y(v) < 30 ? "14px" : "calc(-100% - 14px)") + ")";
    tip.replaceChildren(h("b", {}, words(v)), day(d));
  };
  const hide = () => [cursor, pin, tip].forEach(e => { e.hidden = true; });
  plot.addEventListener("pointermove", e => { const b = plot.getBoundingClientRect(); point(Math.round((e.clientX - b.left) / b.width * n)); });
  plot.addEventListener("pointerleave", hide);
  plot.addEventListener("focus", () => { if (plot.matches(":focus-visible")) point(at); });
  plot.addEventListener("blur", hide);
  plot.addEventListener("keydown", e => { const by = {ArrowRight: 1, ArrowLeft: -1}[e.key]; if (by) { e.preventDefault(); point(at + by); } });
  return plot;
}
function coverChart() {
  const docs = base.vendors.map(v => E.docsOf(base, state, v.id).filter(d => d.doc_type === "coi" && d.values.expiry)), points = [];
  for (let n = 0; n <= 364; n += 7) {
    const d = E.addDays(ctx.today, n);
    points.push([d, docs.filter(mine => mine.some(c => (c.values.effective || "") <= d && d <= c.values.expiry)).length]);
  }
  return h("section", {class: "card tall"}, h("div", {class: "card-head"}, h("h2", {}, "Vendors with cover, if nothing is renewed"), h("span", {class: "end"}, badge("", "Next 12 months"))),
    areaChart(points, Math.max(3, base.vendors.length), "Vendors with cover over the next 12 months", v => v + " of " + base.vendors.length + " vendors"));
}
const TONES = [["ok", "In order", "#166534", "good"], ["expiring", "Expiring", "#e0a02c", "warn"], ["review", "To review", "#a3b18a", "none"], ["gaps", "Gaps", "#f08ea3", "bad"], ["paused", "No cover", "#c92b4e", "bad"]];
function vendorDonut(views) {
  const total = views.length, ring = svg("svg", {viewBox: "0 0 42 42", role: "img", "aria-label": "Vendors by status"});
  ring.append(svg("circle", {cx: 21, cy: 21, r: 16, fill: "none", stroke: "#e9eee6", "stroke-width": 5.5}));
  let at = 0;
  const rows = TONES.map(([k, label, color]) => { const n = views.filter(v => v.status === k).length; return {label, color, n}; }).filter(r => r.n);
  rows.forEach(r => {
    const size = r.n / total * 100.53, gap = rows.length > 1 ? 1.2 : 0;
    ring.append(svg("circle", {cx: 21, cy: 21, r: 16, fill: "none", stroke: r.color, "stroke-width": 5.5, "stroke-dasharray": Math.max(.4, size - gap) + " 200", "stroke-dashoffset": -at}));
    at += size;
  });
  return h("section", {class: "card"}, h("div", {class: "card-head"}, h("h2", {}, "Vendor files")), h("div", {class: "donut"}, h("div", {class: "ring"}, ring, h("div", {}, h("b", {}, String(views.filter(v => v.status === "ok").length)), "of " + total)),
    h("ul", {}, rows.map(r => h("li", {}, h("i", {class: "dot", css: {background: r.color}}), r.label, h("b", {}, String(r.n)))))));
}

// ------------------------------------------------------------------ overview
const line = (ic, label, value, small, tag, bar, href) => h("a", {class: "card kpi", href}, h("div", {class: "label"}, icon(ic), label),
  h("div", {class: "line"}, h("div", {class: "value"}, String(value), small && h("small", {}, " " + small)), tag), bar);
function releaseMany(ids, after) {
  return run("release", {job_ids: ids}, r => plural(r.released.length, "job") + " released", async r => { for (const j of r.released) await run("recall", {job_id: j}); toast("Recalled"); }, after);
}
function hero(jobs) {
  const p = E.plan(base, state, ctx), gone = p.before.filter(j => !p.after.includes(j));
  if (gone.length) return h("section", {class: "card hero"}, badge("", "Clear the week", "calendar-check"), h("h2", {}, gone.length + " of " + plural(p.before.length, "held job") + " can go"),
    h("p", {class: "muted"}, "In " + plural(p.steps.length, "step") + ", without an override"), h("div", {class: "big"}, usd(gone.reduce((a, j) => a + E.byId(base.jobs, j).value, 0))),
    h("a", {class: "btn", href: "#plan"}, "See the plan", icon("arrow-right")));
  const ready = jobs.filter(j => { const s = standing(j); return !s.rel && s.key !== "held"; }), worth = ready.reduce((a, j) => a + j.value, 0);
  if (!ready.length) return h("section", {class: "card hero"}, badge("", "Dispatch", "truck"), h("h2", {}, "Every clear job is out"), h("p", {class: "muted"}, plural(jobs.length, "job") + " booked"),
    h("a", {class: "btn", href: "#dispatch", css: {marginTop: "18px"}}, "Open dispatch", icon("arrow-right")));
  return h("section", {class: "card hero"}, badge("", "Ready to release", "circle-check"), h("h2", {}, plural(ready.length, "job is", "jobs are") + " clear to go"),
    h("p", {class: "muted"}, list(ready.slice(0, 3).map(j => j.title)) + (ready.length > 3 ? " and more" : "")), h("div", {class: "big"}, usd(worth)),
    can(1) ? button(["Release " + (ready.length > 1 ? "all " + ready.length : "it"), icon("arrow-right")], () => releaseMany(ready.map(j => j.id))) : h("a", {class: "btn", href: "#dispatch"}, "Open dispatch", icon("arrow-right")));
}
function viewOverview() {
  const jobs = bookedJobs(), all = jobs.map(standing), items = workItems(), views = base.vendors.map(v => E.vendorView(base, state, ctx, v)), owners = base.owners.map(o => E.ownerView(base, state, ctx, o));
  const held = jobs.filter((j, i) => all[i].key === "held"), lost = jobs.filter((j, i) => all[i].lost), covered = views.filter(v => v.covered_until).length;
  const soon = views.filter(v => v.covered_until && E.daysBetween(ctx.today, v.covered_until) <= base.window_days).length, whole = owners.filter(o => !o.gaps.length).length;
  const needs = base.properties.filter(p => trouble(p)).sort((a, b) => trouble(b) - trouble(a)).slice(0, 3);
  return h("div", {class: "page"}, h("header", {class: "head"}, h("div", {class: "grow"}, h("h1", {class: "title", tabindex: "-1"}, "Overview"), h("p", {}, weekday(ctx.today) + ", " + day(ctx.today)))),
    lost.length > 0 && h("div", {class: "note b"}, icon("triangle-alert"), h("p", {}, "Released, and the cover has changed since: ", lost.map((j, i) => [i ? ", " : "", h("a", {href: "#dispatch/" + j.id}, j.title)]))),
    h("div", {class: "grid g4"},
      line("truck", "Jobs on hold", held.length, "of " + jobs.length, held.length ? badge("bad", usd(held.reduce((a, j) => a + j.value, 0))) : badge("good", "All clear"), parts(all.map(s => ({bad: "bad", warn: "warn"})[tone(s)] || "good").sort((a, b) => "bad warn good".indexOf(a) - "bad warn good".indexOf(b))), "#dispatch"),
      line("umbrella", "Vendors covered today", covered, "of " + views.length, soon ? badge("warn", soon + " ending soon") : null, parts(views.map(v => v.covered_until ? "good" : "").sort().reverse()), "#vendors"),
      line("building-2", "Owner files complete", whole, "of " + owners.length, null, parts(owners.map(o => o.gaps.length ? "" : "good").sort().reverse()), "#properties"),
      line("inbox", "Waiting for you", items.length, "", badge("accent", plural(items.filter(i => i.group === "Replies").length, "reply", "replies")), parts(items.map(() => "good")), "#work")),
    h("div", {class: "grid g-side"}, calendar(), h("div", {class: "stack pair", css: {gap: "20px"}}, hero(jobs),
      flush("list-checks", "Needs you", items.length ? h("div", {class: "items"}, pickFew(items).map(i => h("a", {href: "#work/" + i.id}, tile(i.call ? "phone-call" : GROUP[i.group]), h("span", {class: "txt"}, h("b", {class: "cut", css: {display: "block"}}, i.title), h("span", {class: "sub cut"}, i.sub)), i.tag && badge(...i.tag)))) : empty("circle-check", "Nothing is waiting"),
        items.length > 0 && h("a", {class: "btn sm end", href: "#work"}, "All " + items.length)))),
    h("div", {class: "grid g-side keep"}, coverChart(), vendorDonut(views)),
    needs.length > 0 && h("div", {class: "grid g3"}, needs.map(propertyCard)));
}
// ------------------------------------------------------------------ clear the week
const stepKey = s => s.kind + s.id + s.entity_id;
function viewPlan() {
  const p = E.plan(base, state, ctx), jobs = Object.fromEntries(bookedJobs().map(j => [j.id, j])), value = ids => ids.reduce((a, j) => a + jobs[j].value, 0);
  const head = h("header", {class: "head"}, h("div", {class: "grow"}, crumb("#overview", "Overview"), h("h1", {class: "title", tabindex: "-1"}, "Clear the week")));
  const jobRow = (id, sub, end, href) => h("a", {href}, h("span", {class: "txt"}, h("b", {}, jobs[id].title), h("span", {class: "sub"}, sub)), end, icon("chevron-right"));
  const left = p.left.length > 0 && flush("inbox", "Needs a person", h("div", {class: "items"}, p.left.map(x => {
    const open = x.next === "check" ? state.queue.some(r => r.status === "pending" && r.payload.doc_id === x.ref) : x.next === "read", j = jobs[x.job_id];
    return h("a", {href: open ? "#work/" + x.ref : "#dispatch/" + x.job_id}, tile({check: "file-text", read: "mail"}[x.next] || "clock", x.next === "wait" ? "" : "warn"),
      h("span", {class: "txt"}, h("b", {}, j.title), h("span", {class: "sub"}, {check: "Check a document from ", read: "Read a reply from ", wait: "Waiting on "}[x.next] + vendorName(j.vendor_id)), h("span", {class: "sub"}, shortDay(j.start) + ", " + usd(j.value))), icon("chevron-right"));
  })));
  if (!p.steps.length) {
    const ready = Object.values(jobs).filter(j => { const s = standing(j); return !s.rel && s.key !== "held"; });
    return h("div", {class: "page"}, head, h("div", {class: "grid " + (left ? "g-side" : "")}, h("section", {class: "card"}, h("div", {class: "empty"}, tile("circle-check", "good"), h("h2", {}, p.before.length ? "The rest needs a person" : "No job is on hold"),
      ready.length > 0 && (can(1) ? button([icon("send"), "Release " + plural(ready.length, "clear job")], () => releaseMany(ready.map(j => j.id)), {class: "primary"}) : h("a", {class: "btn", href: "#dispatch"}, "Open dispatch")))), left));
  }
  const top = h("section", {class: "card hero planbar", "aria-live": "polite"}), rows = {}, on = s => !ui.off.includes(stepKey(s));
  const live = () => {
    const picked = p.steps.filter(on), held = E.tryPlan(base, state, ctx, picked), gone = p.before.filter(j => !held.includes(j));
    // a new vendor can depend on a reply above it: a step that would not free its job is not taken
    const works = picked.filter(s => s.clears.some(j => gone.includes(j)));
    p.steps.forEach(s => { rows[stepKey(s)].className = on(s) ? works.includes(s) ? "" : "idle" : "off"; });
    const was = works.map(s => Object.assign({from: s.kind === "assign" ? jobs[s.id].vendor_id : null}, s));
    top.replaceChildren(h("div", {class: "fromto"}, h("div", {}, h("b", {}, String(p.before.length)), "on hold now"), icon("arrow-right"), h("div", {}, h("b", {}, String(held.length)), "after the plan")),
      h("div", {class: "grow"}, h("div", {class: "big"}, usd(value(gone))), h("p", {class: "muted"}, gone.length ? "of work can go ahead" : "No step is chosen"), h("div", {class: "lights", "aria-hidden": "true"}, p.before.slice().sort((a, b) => gone.includes(b) - gone.includes(a)).map(j => h("i", {class: gone.includes(j) ? "on" : ""})))),
      can(1) && button(["Take " + plural(works.length, "step"), icon("arrow-right")], () => run("clear_week", {steps: works.map(s => ({kind: s.kind, id: s.id, entity_id: s.entity_id}))}, plural(gone.length, "job") + " cleared", () => undoPlan(was), () => { ui.off = []; }), {disabled: !works.length}));
  };
  const row = s => {
    const file = s.kind === "file", job = !file && jobs[s.id], m = file && E.byId(base.inbox, s.id), id = "step-" + s.id;
    const li = h("li", {}, can(1) && h("input", {type: "checkbox", id, checked: on(s), "aria-label": file ? "File the reply from " + E.nameOf(base, s.entity_id) : "Give " + job.title + " to " + E.nameOf(base, s.entity_id), onchange: e => { ui.off = ui.off.filter(k => k !== stepKey(s)); if (!e.target.checked) ui.off.push(stepKey(s)); live(); }}),
      tile(file ? "mail" : "repeat"), h("div", {class: "txt"}, h("b", {}, file ? "File the reply from " + E.nameOf(base, s.entity_id) : "Give " + job.title + " to " + E.nameOf(base, s.entity_id)),
        h("span", {class: "sub"}, file ? base.docs.filter(d => d.message_id === m.id).map(d => E.DOC_LABEL[d.doc_type]).join(", ") + ", received " + shortDay(m.received.slice(0, 10)) : "Instead of " + E.nameOf(base, job.vendor_id) + (s.busy ? ", with " + plural(s.busy, "other job") + " that day" : ", free that day")),
        !file && h("span", {class: "why sub warn"}, "Needs the reply above"),
        file && h("div", {class: "frees"}, s.clears.map(j => h("a", {href: "#dispatch/" + j}, h("span", {}, jobs[j].title), h("span", {class: "sub"}, shortDay(jobs[j].start) + ", " + usd(jobs[j].value)))))),
      !file && h("span", {class: "worth"}, h("b", {}, usd(job.value)), h("span", {class: "sub"}, shortDay(job.start))),
      h("a", {class: "btn sm", href: file ? "#work/" + s.id : "#dispatch/" + s.id}, "Open"));
    rows[stepKey(s)] = li;
    return li;
  };
  const files = p.steps.filter(s => s.kind === "file"), moves = p.steps.filter(s => s.kind === "assign");
  const part = (ic, title, list) => list.length > 0 && flush(ic, title, h("ol", {class: "plan"}, list.map(row)), h("span", {class: "end"}, badge("", plural(list.length, "step"))));
  const page = h("div", {class: "page"}, head, top, h("div", {class: "grid " + (left ? "g-side" : "")}, h("div", {class: "stack", css: {gap: "20px"}}, part("mail", "File what already arrived", files), part("repeat", "Give to a cleared vendor", moves)), left));
  live();
  return page;
}
async function undoPlan(steps) {
  for (const s of steps.slice().reverse()) {
    const back = s.kind === "file" ? await run("reopen_reply", {message_id: s.id}) : await run("reassign", {job_id: s.id, vendor_id: s.from});
    if (!back) return;
  }
  toast("Plan taken back");
}
function pickFew(items) { // the ones that move a job first
  const weight = i => i.tag ? {good: 0, bad: 1, warn: 2}[i.tag[0]] : 3;
  return items.map((i, n) => [weight(i), n, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 5).map(x => x[2]);
}

// ------------------------------------------------------------------ work
const back = href => h("a", {class: "back btn sm", href}, icon("arrow-left"), "Back");
function approveMany(ids, what) {
  run("approve", {ids}, plural(ids.length, what) + " approved", () => run("reopen_draft", {ids}, "Back in the queue"));
}
function viewWork(id) {
  const items = workItems();
  if (!items.length) return h("div", {class: "page"}, h("header", {class: "head"}, h("h1", {class: "title", tabindex: "-1"}, "Work")), h("section", {class: "card"}, empty("circle-check", "Nothing is waiting")));
  let current = items.find(i => i.id === id);
  if (!current && !narrow()) current = items[ui.at && ui.at < items.length ? ui.at : 0];
  if (current) ui.at = items.indexOf(current);
  const groups = [...new Set(items.map(i => i.group))];
  const nav = h("nav", {class: "pane list card flush", "aria-label": "Work"}, h("div", {class: "card-head"}, h("h1", {class: "title", tabindex: "-1"}, "Work"), h("span", {class: "badge accent end"}, plural(items.length, "item"))), groups.map(g => {
    const mine = items.filter(i => i.group === g), ids = mine.filter(i => i.row).map(i => i.row);
    return h("section", {}, h("div", {class: "group"}, h("h2", {css: {fontSize: "13px"}}, g), h("span", {class: "count"}, String(mine.length)),
      g === "Messages" && can(1) && ids.length > 1 && button("Approve all", () => approveMany(ids, "message"), {class: "ghost sm"})),
    h("ul", {}, mine.map(i => h("li", {}, h("a", {href: "#work/" + i.id, "aria-current": i === current ? "true" : null}, tile(i.call ? "phone-call" : GROUP[g]),
      h("span", {class: "txt"}, h("b", {class: "cut"}, i.title), h("span", {class: "sub cut"}, i.sub)), i.tag && badge(...i.tag))))));
  }));
  nav.addEventListener("keydown", e => {
    const step = {ArrowDown: 1, ArrowUp: -1}[e.key], links = [...nav.querySelectorAll("li a")], at = links.indexOf(document.activeElement);
    if (step && at >= 0 && links[at + step]) { e.preventDefault(); links[at + step].focus(); }
  });
  return h("div", {class: "split" + (id && current ? " has-detail" : "")}, nav, h("section", {class: "pane detail card", "aria-label": "Selected item"}, current && back("#work"), current && workDetail(current.id)));
}
function workDetail(id) {
  if (id[0] === "M") return replyDetail(E.byId(base.inbox, id));
  if (id[0] === "D") return docDetail(E.byId(base.docs, id));
  return draftDetail(E.byId(state.queue, +id.slice(1)));
}
const detailHead = (title, under, end) => h("header", {}, h("div", {}, h("h2", {class: "title", tabindex: "-1"}, title), under && h("p", {class: "muted"}, under)), end);
const jobNames = ids => list(ids.map(j => { const x = E.byId(base.jobs, j); return x.title + " (" + shortDay(x.start) + ")"; }));
function effect(changed, verb) {
  const fx = E.preview(base, state, ctx, changed), out = [];
  if (fx.clears.length) out.push(h("p", {class: "note g"}, icon("circle-check"), h("span", {}, verb + " clears " + jobNames(fx.clears) + ".")));
  if (fx.holds.length) out.push(h("p", {class: "note b"}, icon("triangle-alert"), h("span", {}, verb + " puts " + jobNames(fx.holds) + " on hold.")));
  if (!out.length) out.push(h("p", {class: "muted small"}, "No job changes."));
  return out;
}

// ---- a reply
const REASON = {reference: "reference", sender: "sender", domain: "sender's domain", name: "name on the document",
  similar_name: "similar name", asked_for: "a document we asked for"};
function replyDetail(m) {
  const match = E.matchReply(base, state, ctx, m), docs = base.docs.filter(d => d.message_id === m.id);
  const form = ui.forms[m.id] = ui.forms[m.id] || {to: match.level === "low" ? "" : match.entity_id || "", called: false};
  const people = base.vendors.concat(base.owners), info = h("div", {class: "stack", "aria-live": "polite"});
  const go = button("File", () => {
    run("file_reply", {message_id: m.id, entity_id: form.to, phone_verified: form.called}, "Filed under " + E.nameOf(base, form.to),
      () => run("reopen_reply", {message_id: m.id}, "Back in the queue"), () => { location.hash = "#work"; });
  }, {class: "primary"});
  const phone = h("label", {class: "c note"}, h("input", {type: "checkbox", checked: form.called, onchange: e => { form.called = e.target.checked; live(); }}),
    h("span", {}, "I called the number on file and they confirmed it"));
  function live() {
    const who = E.entity(base, form.to), sensitive = docs.some(d => E.SENSITIVE.includes(d.doc_type));
    const call = who && sensitive && who.email.toLowerCase() !== m.from.toLowerCase();
    phone.hidden = !call;
    go.disabled = !who || (call && !form.called);
    info.replaceChildren(...(who ? effect({replies: {[m.id]: {status: "filed", entity_id: who.id}}}, "Filing") : []));
  }
  const verify = match.warnings.includes("verify_by_phone");
  const fr = h("div", {class: "stack"},
    h("div", {class: "from"}, avatar(match.entity_id ? E.nameOf(base, match.entity_id) : m.from), h("div", {css: {minWidth: 0}}, h("b", {css: {overflowWrap: "anywhere"}}, m.from), h("span", {class: "sub"}, day(m.received.slice(0, 10)) + ", " + m.received.slice(11, 16)))),
    h("p", {class: "mail"}, m.text),
    verify && h("p", {class: "note b"}, icon("phone-call"), h("span", {}, "Tax or bank details from an address that is not on file. Call before accepting.")),
    match.warnings.includes("sender_not_on_file") && !verify && h("p", {class: "note w"}, icon("triangle-alert"), h("span", {}, "This sender is not on file for " + E.nameOf(base, match.entity_id) + ".")),
    match.warnings.includes("already_on_file") && h("p", {class: "note"}, icon("file-check"), h("span", {}, "The same file is already here.")),
    can(1) && [h("label", {class: "f"}, h("span", {}, "Belongs to"), h("select", {class: "field", onchange: e => { form.to = e.target.value; live(); }},
      h("option", {value: ""}, "Choose"), people.map(w => h("option", {value: w.id, selected: w.id === form.to}, w.name + (w.id === match.entity_id ? " (best match)" : ""))))),
    match.entity_id && h("p", {class: "muted small"}, "Matched by " + list(match.reasons.map(r => REASON[r])) + "."),
    phone, info,
    h("div", {class: "acts"}, go, button("Dismiss", () => run("dismiss_reply", {message_id: m.id}, "Dismissed",
      () => run("reopen_reply", {message_id: m.id}, "Back in the queue"), () => { location.hash = "#work"; })))]);
  live();
  const head = detailHead(m.subject.replace(/ \[CD-.*\]$/, ""));
  return docs.length ? [head, h("div", {class: "docwork"}, h("div", {class: "stack"}, docs.map(d => viewer(d))), h("div", {class: "stack", css: {gap: "22px"}}, fr,
    docs.map(d => Object.keys(d.values).length > 0 && h("div", {class: "stack"}, h("h3", {}, "On the document"), readValues(d)))))] : [head, h("div", {css: {maxWidth: "580px"}}, fr)];
}
function show(kind, v) {
  if (v === null || v === undefined) return h("span", {class: "muted"}, "Not found");
  return kind === "date" ? day(v) : kind === "money" ? h("span", {class: "nowrap"}, usd(v)) : v ? "Yes" : h("span", {class: "bad"}, "No");
}
function readValues(d) {
  const kinds = E.FIELDS[d.doc_type] || {};
  return h("dl", {class: "kv"}, Object.keys(kinds).filter(f => f !== "name_ok").map(f =>
    h("div", {onmouseenter: () => point(d.id, f), onmouseleave: () => point(d.id, null)}, h("dt", {}, FIELD[f]), h("dd", {}, show(kinds[f], d.values[f])))));
}

// ---- the page of a document
function point(docId, field) {
  document.querySelectorAll('[data-doc="' + docId + '"] rect.hit').forEach(r => r.classList.toggle("on", r.dataset.f === field));
  const hit = field && document.querySelector('[data-doc="' + docId + '"] rect.hit[data-f="' + field + '"]');
  if (hit) {
    const box = hit.closest(".pages"), a = hit.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (a.top < b.top || a.bottom > b.bottom) box.scrollTop += a.top - b.top - b.height / 2;
  }
}
function viewer(d) {
  const secret = E.SENSITIVE.includes(typeOf(d)) && me.role !== "manager";
  const area = h("div", {class: "pages" + (ui.zoom ? " big" : ""), tabindex: "0", role: "region", "aria-label": "Page of " + d.file});
  function fill() {
    const got = pages[d.id];
    if (!got) { area.replaceChildren(h("p", {class: "none"}, "Opening")); return; }
    if (got.error) { area.replaceChildren(h("p", {class: "none"}, got.error)); return; }
    area.replaceChildren(...got.map((p, n) => {
      if (p.withheld || (p.image && secret)) return h("p", {class: "none"}, icon("lock"), "Only a manager can open tax and bank forms");
      let view = [0, 0, p.w, p.h];
      if (!p.image && p.lines.length) { // trim the margins so the text is larger
        const ends = p.lines.map(l => l.x + l.text.length * l.size * (l.bold ? .72 : .5)), x = Math.max(0, Math.min(...p.lines.map(l => l.x)) - 28);
        const y = Math.max(0, p.h - Math.max(...p.lines.map(l => l.y + l.size)) - 28);
        view = [x, y, Math.max(Math.min(p.w, Math.max(...ends) + 28) - x, p.w * .6), Math.min(p.h, p.h - Math.min(...p.lines.map(l => l.y)) + 28) - y];
      }
      const s = svg("svg", {viewBox: view.join(" "), role: "img", "aria-label": "Page " + (n + 1)});
      if (p.image) s.append(svg("image", {href: p.image, width: p.w, height: p.h}));
      Object.entries(d.raw).forEach(([f, r]) => {
        if ((r.page || 1) !== n + 1 || !r.line) return;
        const l = p.lines.find(x => x.text === r.line) || p.lines.find(x => x.text.includes(r.line) || r.line.includes(x.text));
        if (!l) return;
        const rect = svg("rect", {class: "hit", x: l.x - 3, y: p.h - l.y - l.size, width: Math.min(l.text.length * l.size * .52 + 8, p.w - l.x), height: l.size * 1.4, "data-f": f});
        s.append(rect);
      });
      p.lines.forEach(l => s.append(svg("text", {x: l.x, y: p.h - l.y, "font-size": l.size, "font-weight": l.bold ? 700 : 400}, l.text)));
      if (!p.image && !p.lines.length) return h("p", {class: "none"}, "This page cannot be shown here");
      return s;
    }));
  }
  fill();
  if (!pages[d.id]) call("GET", "/api/documents/" + d.id + "/page").then(p => { pages[d.id] = p; fill(); }, e => { pages[d.id] = {error: e.message}; fill(); delete pages[d.id]; });
  const zoomFace = () => [icon(ui.zoom ? "zoom-out" : "zoom-in"), ui.zoom ? "Fit" : "Zoom"], zoom = button(zoomFace(), () => { ui.zoom = !ui.zoom; area.classList.toggle("big", ui.zoom); zoom.replaceChildren(...zoomFace()); }, {class: "ghost sm"});
  const open = demo ? demo.files[d.id] && button(icon("download"), () => download(d.file, bytes(demo.files[d.id]), "application/pdf"), {class: "ghost sm icon", "aria-label": "Download " + d.file})
    : can(1) && !secret && h("a", {class: "btn ghost sm icon", href: "/api/documents/" + d.id + "/file", "aria-label": "Download " + d.file}, icon("download"));
  return h("figure", {class: "viewer", "data-doc": d.id}, h("figcaption", {}, icon("file-text"), h("span", {class: "cut", css: {flex: 1}}, d.file), zoom, open), area);
}
const typeOf = d => { const r = state.docs[d.id]; return r && r.status === "confirmed" ? r.doc_type : d.doc_type; };

// ---- checking a document
function docDetail(d, bare) {
  const eid = E.ownerOf(d, state), rv = state.docs[d.id], who = E.entity(base, eid);
  const seen = E.effectiveDoc(d, state, eid);
  const head = detailHead(E.DOC_LABEL[seen.doc_type], eid && !bare && entityLink(eid));
  if (!who) return [head, viewer(d)];
  if (rv) {
    const kinds = E.FIELDS[rv.doc_type] || {};
    return [head, h("div", {class: "docwork"}, viewer(d), h("div", {class: "stack"},
      h("div", {class: "note " + (rv.status === "confirmed" ? "g" : "b")}, icon(rv.status === "confirmed" ? "circle-check" : "x"), h("div", {}, (rv.status === "confirmed" ? "Confirmed by " : "Rejected by ") + rv.by + ", " + day(rv.at.slice(0, 10)), rv.reason && h("div", {}, rv.reason))),
      rv.values && h("dl", {class: "kv"}, Object.keys(kinds).map(f => h("div", {onmouseenter: () => point(d.id, f), onmouseleave: () => point(d.id, null)}, h("dt", {}, FIELD[f]), h("dd", {}, show(kinds[f], rv.values[f]))))),
      can(1) && h("div", {class: "acts"}, button([icon("rotate-ccw"), "Review again"], () => run("reopen_doc", {doc_id: d.id}, "Open for review again")))))];
  }
  const form = ui.forms[d.id] = ui.forms[d.id] || {type: seen.doc_type, values: Object.assign({}, seen.values), reject: false, reason: ""};
  const right = h("div", {class: "stack"}), locked = !can(1);
  const scanned = seen.doubts.some(x => x.why === "scan"), doubt = f => seen.doubts.find(x => x.field === f);
  function body() {
    const kinds = E.FIELDS[form.type] || {}, info = h("div", {class: "stack", "aria-live": "polite"}), error = h("p", {class: "err", role: "alert"});
    const values = () => Object.fromEntries(Object.keys(kinds).map(f => [f, form.values[f] === undefined ? null : form.values[f]]));
    const go = button("Confirm", () => {
      if (["coi", "landlord_insurance"].includes(form.type) && !form.values.effective) { error.textContent = "Enter the start date."; const x = right.querySelector('[data-f="effective"]'); if (x) x.focus(); return; }
      if (kinds.expiry && !form.values.expiry) { error.textContent = "Enter the end date."; const x = right.querySelector('[data-f="expiry"]'); if (x) x.focus(); return; }
      run("review_doc", {doc_id: d.id, doc_type: form.type, values: values()}, E.DOC_LABEL[form.type] + " confirmed", () => run("reopen_doc", {doc_id: d.id}, "Open for review again"),
        () => { delete ui.forms[d.id]; });
    }, {class: "primary"});
    function live() {
      const odd = Object.keys(kinds).some(f => form.values[f] === -1);
      error.textContent = odd ? "Write amounts as a number, such as 1,000,000 or 1M." : kinds.name_ok && form.values.name_ok === false ? "The name does not match. Reject it and ask for a corrected copy." : "";
      go.disabled = odd || form.type === "unknown" || (!!kinds.name_ok && !form.values.name_ok);
      info.replaceChildren(...(go.disabled ? [] : effect({docs: {[d.id]: {status: "confirmed", doc_type: form.type, values: values()}}}, "Confirming")));
    }
    const set = (f, v) => { form.values[f] = v; live(); };
    const rows = Object.keys(kinds).map(f => {
      const v = form.values[f], raw = d.raw[f], dt = doubt(f), id = "f-" + f, on = {onfocus: () => point(d.id, f), "data-f": f, disabled: locked};
      let input;
      if (kinds[f] === "date") input = h("input", Object.assign({type: "date", id, class: "field", value: v || "", onchange: e => set(f, e.target.value || null)}, on));
      else if (kinds[f] === "money") input = h("input", Object.assign({type: "text", inputmode: "numeric", id, class: "field num", value: v > 0 ? E.commas(v) : "", placeholder: "None", autocomplete: "off",
        oninput: e => { const n = E.parseAmount(e.target.value); set(f, n === null ? -1 : n || null); },
        onblur: e => { const bad = form.values[f] === -1; e.target.setAttribute("aria-invalid", bad); if (!bad) e.target.value = form.values[f] ? E.commas(form.values[f]) : ""; }}, on));
      else input = h("div", {class: "yn", role: "radiogroup", "aria-labelledby": id}, [["Yes", true], ["No", false]].map(([t, x]) =>
        h("label", {}, h("input", Object.assign({type: "radio", name: id, checked: v === x, onchange: () => set(f, x)}, on)), h("span", {}, t))));
      const odd = dt && !(scanned && dt.why === "scan");
      return h("div", {class: "cell" + (odd ? " odd" : "") + (f === "name_ok" ? " full" : ""), onmouseenter: () => point(d.id, f)},
        kinds[f] === "flag" ? h("span", {class: "cap", id}, FIELD[f]) : h("label", {class: "cap", for: id}, FIELD[f]), input,
        kinds[f] === "flag" && raw && raw.text && h("div", {class: "read"}, raw.text), odd && h("div", {class: "warn small"}, WHY[dt.why] || "Check this"));
    });
    const reason = h("input", {type: "text", class: "field", maxlength: 300, value: form.reason, oninput: e => { form.reason = e.target.value; }});
    right.replaceChildren(...[scanned && h("p", {class: "note w"}, icon("search"), h("span", {}, "Read from a scan. Check each value against the page.")),
      h("label", {class: "f"}, h("span", {}, "Document"), h("select", {class: "field", disabled: locked, onchange: e => { form.type = e.target.value; body(); }},
        form.type === "unknown" && h("option", {value: "unknown"}, "Choose"), Object.keys(E.FIELDS).map(t => h("option", {value: t, selected: t === form.type}, E.DOC_LABEL[t])))),
      rows.length > 0 && h("div", {class: "form"}, rows), h("div", {class: "sticky"}, info, error,
      !locked && (form.reject ? h("form", {class: "stack", onsubmit: e => {
        e.preventDefault();
        run("reject_doc", {doc_id: d.id, reason: form.reason}, "Document rejected", () => run("reopen_doc", {doc_id: d.id}, "Open for review again"), () => { delete ui.forms[d.id]; });
      }}, h("label", {class: "f"}, h("span", {}, "Why is it rejected?"), reason), h("div", {class: "acts"}, h("button", {class: "btn primary"}, "Reject"), button("Cancel", () => { form.reject = false; body(); })))
        : h("div", {class: "acts"}, go, button("Reject", () => { form.reject = true; body(); right.querySelector("form input").focus(); }))))].filter(Boolean));
    live();
  }
  body();
  return [head, h("div", {class: "docwork"}, viewer(d), right)];
}

// ---- a draft
function stepsOf(request, id) {
  const seq = E.sequence(base, state, ctx, request), last = seq.steps.length - 1, unread = E.awaitingAnswer(base, state, ctx)[id];
  const word = {sent: "Sent", sending: "Sending", approved: "Approved", pending: "Waiting for you", rejected: "Skipped", planned: ""};
  const pauseTo = E.addDays(ctx.today, 7);
  return [unread && h("p", {class: "note w"}, icon("mail"), h("span", {}, "On hold while ", h("a", {href: "#work/" + unread}, "a reply"), " is unread.")),
    h("ol", {class: "steps"}, seq.steps.map(s => h("li", {class: s.status}, h("span", {class: "at"}, icon({sent: "check", approved: "check", sending: "check", pending: "clock", rejected: "x"}[s.status] || (s.step === last ? "phone-call" : "mail"))),
      h("span", {}, s.step === last ? "Call by " + base.policy.escalate_to : s.step ? "Reminder " + s.step : "First message"),
      h("span", {class: "when"}, word[s.status] && h("span", {class: "sub"}, word[s.status]), shortDay(rowDate(request.id, s) || s.on))))),
    can(1) && h("div", {}, seq.snoozed
      ? button([icon("play"), "Resume, paused until " + shortDay(seq.snoozed)], () => run("snooze", {entity_id: id, until: null}, "Reminders resumed", () => run("snooze", {entity_id: id, until: seq.snoozed}, "Paused again")), {class: "sm"})
      : button([icon("pause"), "Pause for a week"], () => run("snooze", {entity_id: id, until: pauseTo}, "Paused until " + shortDay(pauseTo), () => run("snooze", {entity_id: id, until: null}, "Reminders resumed")), {class: "sm"}))];
}
function rowDate(request, s) {
  const r = state.queue.find(q => q.payload.request === request && q.payload.step === s.step && q.status !== "closed");
  return r && r.status !== "pending" && r.decided_at ? r.decided_at.slice(0, 10) : null;
}
function draftDetail(r) {
  const undo = ids => () => run("reopen_draft", {ids}, "Back in the queue");
  const skip = button("Skip", () => run("skip", {ids: [r.id]}, "Skipped", undo([r.id])));
  if (r.kind === "buildium_change") {
    const c = r.payload, type = {insurance_expiration: "coi", trade_license_expiration: "trade_license"}[c.field];
    const src = E.docsOf(base, state, r.entity_id).filter(d => type && d.doc_type === type && d.values.expiry === c.new)[0];
    return [detailHead(E.CHANGE_LABEL[c.field], entityLink(r.entity_id)),
      h("div", {class: "docwork"}, h("div", {class: "stack"}, h("div", {class: "swap"}, h("div", {}, h("span", {class: "sub"}, "In Buildium now"), h("b", {}, E.changeText(c.current))), icon("arrow-right"), h("div", {class: "new"}, h("span", {class: "sub"}, "Change to"), h("b", {}, E.changeText(c.new)))),
        h("dl", {class: "kv"}, [["Reason", c.reason], ["How", CHANNEL[r.channel]]].map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b)))),
      can(1) && h("div", {class: "acts"}, button("Approve", () => run("approve", {ids: [r.id]}, "Change approved", undo([r.id])), {class: "primary"}), skip)), src && viewer(E.byId(base.docs, src.id)))];
  }
  const form = ui.forms["q" + r.id] = ui.forms["q" + r.id] || {body: r.body, from: r.body};
  if (form.from !== r.body) Object.assign(form, {body: r.body, from: r.body});
  const request = E.requestsFor(base, state, ctx, r.entity_id).find(q => q.id === r.payload.request);
  const box = h("textarea", {class: "field", rows: 16, readonly: !can(1), value: form.body, maxlength: 5000, oninput: e => { form.body = e.target.value; }});
  return [detailHead(r.subject.replace(/ \[CD-.*\]$/, ""), entityLink(r.entity_id)),
    h("div", {class: "docwork"}, h("div", {class: "stack"},
      h("div", {class: "from"}, h("span", {class: "tile"}, icon(r.channel === "email" ? "mail" : "phone-call")), h("div", {css: {minWidth: 0}}, h("b", {css: {overflowWrap: "anywhere"}}, r.recipient), h("span", {class: "sub"}, r.subject))),
      h("label", {class: "f"}, h("span", {}, r.channel === "email" ? "Message" : "Note"), box),
      can(1) && h("div", {class: "acts"}, button("Approve", () => run("approve", Object.assign({ids: [r.id]}, form.body !== r.body ? {body: form.body} : {}), "Approved", undo([r.id])), {class: "primary"}), skip)),
    request && h("div", {class: "card stack", css: {boxShadow: "none"}}, h("h3", {}, "Reminders"), stepsOf(request, r.entity_id)))];
}

// ------------------------------------------------------------------ dispatch
function haveNow(docs, key, on) {
  const type = key === "license" ? "trade_license" : key === "w9" ? "w9" : "coi";
  const mine = docs.filter(d => d.doc_type === type);
  if (type !== "coi") {
    const d = mine[mine.length - 1];
    return d ? type === "w9" ? (d.values.signature && d.values.tin ? "On file" : "Incomplete") : day(E.coveredUntil(docs, type, on)) || "Expired" : null;
  }
  const live = mine.filter(d => d.values.expiry && (d.values.effective || "") <= on && on <= d.values.expiry).sort((a, b) => a.values.expiry < b.values.expiry ? 1 : -1)[0];
  if (!live) return null;
  const v = live.values[key];
  return E.MONEY.includes(key) ? E.money(v) === "none" ? null : E.money(v) : v ? "Yes" : null;
}
const codesFor = key => key === "license" ? /^license_/ : key === "w9" ? /^w9_/ : new RegExp("^" + key + "$");
/* A row opens its link wherever it is clicked; the link itself stays the way in for a keyboard. */
const pickRow = (href, attrs, ...cells) => h("tr", Object.assign({class: "pick", onclick: e => { if (!e.target.closest("a,button,input,label,select")) location.hash = href; }}, attrs), cells);
function jobTable(jobs, current, tick) {
  const days = [...new Set(jobs.map(j => j.start))].sort();
  return h("table", {class: "cards jobs"}, h("thead", {}, h("tr", {}, tick && h("th", {}, h("span", {class: "sr"}, "Select")), h("th", {scope: "col"}, "Job"), h("th", {scope: "col", class: "mid-hide"}, "Vendor"), h("th", {scope: "col", class: "r"}, "Value"), h("th", {scope: "col"}, "Decision"))),
    h("tbody", {}, days.map(d => [h("tr", {class: "day"}, h("th", {colspan: 5, scope: "rowgroup"}, weekday(d) + ", " + shortDay(d))), jobs.filter(j => j.start === d).map(j => {
      const s = standing(j);
      return pickRow("#dispatch/" + j.id, {"aria-selected": j.id === current ? "true" : null},
        tick && h("td", {class: "tickbox"}, !s.rel && s.key !== "held" && can(1) ? h("input", {type: "checkbox", "aria-label": "Select " + j.title, checked: ui.picked.has(j.id),
          onchange: e => { ui.picked[e.target.checked ? "add" : "delete"](j.id); tick(); }}) : ""),
        h("td", {}, h("a", {href: "#dispatch/" + j.id}, h("b", {}, j.title)), h("span", {class: "sub"}, address(j) + (j.end !== j.start ? ", until " + shortDay(j.end) : "")), h("span", {class: "sub mid-only"}, vendorName(j.vendor_id))),
        h("td", {class: "mid-hide"}, vendorName(j.vendor_id)), h("td", {class: "r"}, usd(j.value)),
        h("td", {}, jobMark(j), (s.v.state === "held" ? s.v.gaps : []).map(g => h("span", {class: "sub", css: {marginTop: "3px"}}, E.gapText(g)))));
    })])));
}
function viewDispatch(id) {
  const jobs = bookedJobs(), where = Object.fromEntries(jobs.map(j => [j.id, standing(j)]));
  const free = jobs.filter(j => !where[j.id].rel && where[j.id].key !== "held").map(j => j.id);
  if (!ui.picked) ui.picked = new Set(free);
  [...ui.picked].forEach(j => { if (!free.includes(j)) ui.picked.delete(j); });
  const inside = {all: () => true, held: j => where[j.id].key === "held" || where[j.id].lost, ready: j => free.includes(j.id), released: j => !!where[j.id].rel};
  const shown = jobs.filter(inside[ui.show]), count = k => jobs.filter(inside[k]).length;
  const chosen = () => shown.map(j => j.id).filter(j => ui.picked.has(j));
  const bulk = button("", () => releaseMany(chosen()), {class: "primary"});
  const tick = () => { const n = chosen().length; bulk.disabled = !n; bulk.replaceChildren(icon("send"), "Release " + (n ? plural(n, "job") : "jobs")); };
  tick();
  let job = jobs.find(j => j.id === id);
  if (!job && !narrow()) job = shown.find(j => where[j.id].key === "held") || shown[0];
  return h("div", {class: "split wide" + (id && job ? " has-detail" : "")}, h("div", {class: "pane card flush over"},
    h("div", {class: "card-head"}, h("h1", {class: "title", tabindex: "-1", css: {fontSize: "20px"}}, "Dispatch"),
      h("div", {class: "end"}, can(1) && bulk), seg("Show", [["all", "All", jobs.length], ["held", "On hold", count("held")], ["ready", "Ready", count("ready")], ["released", "Released", count("released")]], ui.show, k => { ui.show = k; draw(); })),
    shown.length ? jobTable(shown, job && job.id, tick) : empty("truck", jobs.length ? "No jobs here" : "No jobs are booked")),
  h("aside", {class: "pane detail card", "aria-label": "Selected job"}, job && back("#dispatch"), job && jobDetail(job)));
}
function jobDetail(j) {
  const s = standing(j), v = s.v, rel = s.rel, prop = E.byId(base.properties, j.property_id), docs = E.docsOf(base, state, j.vendor_id);
  const rs = state.rulesets.find(r => r.version === v.rules), on = j.start > ctx.today ? j.start : ctx.today;
  const alts = v.state === "held" && !rel ? E.alternatives(base, state, ctx, j) : [];
  const needs = E.KEYS.filter(k => v.need[k]), cover = v.gaps.filter(g => !needs.some(k => codesFor(k).test(g.code)));
  const past = state.overrides.filter(o => o.job_id === j.id);
  const names = c => E.gapText(v.gaps.find(g => g.code === c) || {code: c, doc_type: "coi", have: null, need: 0});
  return h("div", {class: "stack", css: {gap: "22px"}},
    h("div", {}, h("div", {css: {marginBottom: "8px"}}, jobMark(j)), h("h2", {class: "title", tabindex: "-1"}, j.title),
      h("dl", {class: "kv", css: {marginTop: "14px"}}, [["When", day(j.start) + (j.end !== j.start ? " to " + shortDay(j.end) : "")], ["Vendor", j.vendor_id ? entityLink(j.vendor_id) : "No vendor"],
        ["Property", h("a", {class: "link", href: "#properties/" + prop.id}, prop.address)], ["Value", usd(j.value)], ["Rules", h("a", {class: "link", href: "#rules"}, "Version " + v.rules)]].map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, b))))),
    rel && h("div", {class: "stack"}, s.lost && h("p", {class: "note b"}, icon("triangle-alert"), h("span", {}, "The cover changed after this job was released.")),
      h("p", {class: "muted"}, "Released by " + rel.by + ", " + day(rel.at.slice(0, 10)) + (rel.override ? ", under " + rel.override : "")), can(1) && h("div", {}, button([icon("rotate-ccw"), "Recall"], () => run("recall", {job_id: j.id}, "Job recalled", () => run("release", {job_ids: [j.id]}, "Released again"))))),
    cover.length > 0 && h("div", {class: "note b"}, icon("shield-off"), h("div", {class: "stack", css: {gap: "4px"}}, cover.map(g => h("div", {}, E.gapText(g), " ", g.doc_id && h("a", {href: "#vendors/" + j.vendor_id + "/" + g.doc_id}, "Open"))))),
    v.state !== "held" && !rel && can(1) && h("div", {}, button([icon("send"), "Release"], () => run("release", {job_ids: [j.id]}, "Job released", () => run("recall", {job_id: j.id}, "Recalled")), {class: "primary"})),
    needs.length > 0 && h("div", {}, h("h3", {css: {marginBottom: "6px"}}, "Requirements on " + shortDay(on)), h("ul", {class: "reqs"}, needs.map(k => {
      const bad = v.gaps.concat(v.warnings).find(g => codesFor(k).test(g.code)), has = haveNow(docs, k, on), rule = rs.rules.find(r => r.id === v.need[k].rule), money = E.MONEY.includes(k);
      const kind = bad ? bad.hold ? "bad" : "warn" : has ? "good" : "bad";
      return h("li", {}, tile(kind === "good" ? "check" : kind === "warn" ? "clock" : "x", kind), h("span", {class: "txt"}, h("b", {}, SHORT[k]), h("span", {class: "sub"}, rule ? rule.label : "")),
        h("span", {class: "r"}, h("b", {class: kind === "good" ? "" : kind}, has || (money ? "None" : "No")), money && h("span", {class: "sub"}, "needs " + E.money(v.need[k].value))));
    }))),
    alts.length > 0 && can(1) && h("div", {class: "stack"}, h("h3", {}, "Cleared for this job"), alts.map(a => h("div", {class: "row between well"}, h("a", {class: "who2", href: "#vendors/" + a}, avatar(E.nameOf(base, a)), h("span", {}, h("b", {}, E.nameOf(base, a)), !j.vendor_id && h("span", {class: "sub"}, cap(E.byId(base.vendors, a).trade)))),
      button("Assign", () => run("reassign", {job_id: j.id, vendor_id: a}, "Assigned to " + E.nameOf(base, a), j.vendor_id && (() => run("reassign", {job_id: j.id, vendor_id: j.vendor_id}, "Assigned back"))), {class: "sm"})))),
    v.state === "held" && !rel && overrideForm(j, v),
    past.length > 0 && h("div", {class: "stack"}, h("h3", {}, "Overrides"), past.map(o => h("div", {class: "well"}, h("div", {class: "row between"}, h("b", {}, base.policy.override.reasons[o.reason]), v.override === o.id && can(2) && button("End now", () => run("revoke_override", {override_id: o.id}, "Override ended"), {class: "sm"})),
      h("p", {}, o.note), h("p", {class: "sub"}, o.codes.map(names).join("; ")), h("p", {class: "sub"}, o.by + ". " + (o.revoked_at ? "Ended by " + o.revoked_by : (o.expires_at <= ctx.now ? "Ended " : "Ends ") + shortDay(o.expires_at.slice(0, 10)) + ", " + o.expires_at.slice(11, 16) + " UTC"))))));
}
function overrideForm(j, v) {
  const p = base.policy.override, never = v.gaps.filter(g => p.never.includes(g.code) || g.code === "vendor_unknown");
  if (never.length) return h("p", {class: "note"}, icon("lock"), h("span", {}, E.gapText(never[0]) + ". This cannot be overridden."));
  if (!can(2)) return h("p", {class: "muted"}, "A manager can override this hold.");
  const key = "o" + j.id, f = ui.forms[key];
  if (!f) return h("div", {}, button([icon("key-round"), "Override"], () => { ui.forms[key] = {reason: "", hours: 24, note: ""}; draw(); const s = $(".detail form select"); if (s) s.focus(); }));
  const error = h("p", {class: "err", role: "alert"});
  return h("form", {class: "stack well", onsubmit: e => {
    e.preventDefault();
    if (!f.reason) { error.textContent = "Choose a reason."; return; }
    if (f.note.trim().length < p.min_note) { error.textContent = "Say why, in at least " + p.min_note + " characters."; return; }
    run("override", {job_id: j.id, codes: v.gaps.map(g => g.code), reason: f.reason, hours: +f.hours, note: f.note}, "Override recorded for " + f.hours + " hours",
      r => run("revoke_override", {override_id: r.override}, "Override ended"), () => { delete ui.forms[key]; });
  }}, h("h3", {}, "Override"), h("p", {class: "small muted"}, "Covers: " + v.gaps.map(E.gapText).join("; ")),
  h("label", {class: "f"}, h("span", {}, "Reason"), h("select", {class: "field", onchange: e => { f.reason = e.target.value; }}, h("option", {value: ""}, "Choose"), Object.entries(p.reasons).map(([k, t]) => h("option", {value: k, selected: k === f.reason}, t)))),
  h("label", {class: "f"}, h("span", {}, "Ends after"), h("select", {class: "field", onchange: e => { f.hours = e.target.value; }}, [4, 8, 24, 48, 72].filter(n => n <= p.max_hours).map(n => h("option", {value: n, selected: +f.hours === n}, n + " hours")))),
  h("label", {class: "f"}, h("span", {}, "Note for the audit log"), h("textarea", {class: "field", rows: 3, maxlength: 500, value: f.note, oninput: e => { f.note = e.target.value; error.textContent = ""; }})), error,
  h("div", {class: "acts"}, h("button", {class: "btn primary"}, "Override"), button("Cancel", () => { delete ui.forms[key]; draw(); })));
}

// ------------------------------------------------------------------ vendors
const cap = s => s === "hvac" ? "HVAC" : s[0].toUpperCase() + s.slice(1);
function viewVendors(id, docId) {
  if (id) return viewVendor(id, docId);
  const rows = base.vendors.map(v => ({v, view: E.vendorView(base, state, ctx, v), docs: E.docsOf(base, state, v.id)}));
  const order = ["paused", "gaps", "review", "expiring", "ok"], trades = [...new Set(base.vendors.map(v => v.trade))].sort();
  rows.sort((a, b) => order.indexOf(a.view.status) - order.indexOf(b.view.status) || (a.v.name < b.v.name ? -1 : 1));
  const shown = rows.filter(r => (!ui.only || r.v.trade === ui.only) && (!ui.status || r.view.status === ui.status));
  const look = (r, k) => ({need: r.view.need[k], gap: r.view.booked_gaps.find(g => codesFor(k).test(g.code)), has: haveNow(r.docs, k, ctx.today)});
  const cell = (r, k) => {
    const {need, gap, has} = look(r, k);
    if (!need) return h("td", {class: "idle"}, h("span", {"aria-label": "Not required"}, "–"));
    const want = E.MONEY.includes(k) ? E.money(need.value) : "";
    if (gap || !has) return h("td", {}, badge("bad", has || (E.MONEY.includes(k) ? "None" : "No")), want && h("span", {class: "sub"}, "of " + want));
    return h("td", {}, has);
  };
  const until = r => r.view.covered_until ? h("span", {class: r.view.status === "expiring" ? "warn" : ""}, day(r.view.covered_until)) : h("span", {class: r.view.status === "review" ? "warn" : "bad"}, r.view.status === "review" ? "To review" : "Not covered");
  const jobs = r => { const held = heldFor(r.v.id).length; return h("td", {class: "nowrap"}, r.view.jobs.length ? plural(r.view.jobs.length, "job") : "–", held ? h("span", {class: "sub bad"}, held + " held") : ""); };
  const name = r => h("div", {class: "who2"}, avatar(r.v.name), h("div", {css: {minWidth: 0}}, h("a", {href: "#vendors/" + r.v.id}, h("b", {}, r.v.name)), h("span", {class: "sub"}, cap(r.v.trade))));
  const summary = () => h("table", {class: "cards vend"}, h("thead", {}, h("tr", {}, ["Vendor", "Status", "Covered until", "Requirements", "Jobs"].map(t => h("th", {scope: "col"}, t)))), h("tbody", {}, shown.map(r => {
    const keys = E.KEYS.filter(k => r.view.need[k]), good = keys.filter(k => { const x = look(r, k); return x.has && !x.gap; });
    return pickRow("#vendors/" + r.v.id, {}, h("td", {}, name(r)), h("td", {}, mark(r.view.status)), h("td", {class: "nowrap"}, until(r)),
      h("td", {}, h("div", {css: {minWidth: "150px", maxWidth: "220px"}}, h("span", {class: "small muted"}, good.length + " of " + keys.length + " met"), h("div", {class: "parts", css: {margin: "5px 0 0"}, title: keys.filter(k => !good.includes(k)).map(k => SHORT[k]).join(", ")}, keys.map(k => h("i", {class: good.includes(k) ? "good" : "bad"}))))), jobs(r));
  })));
  const matrix = () => h("table", {class: "matrix"}, h("thead", {}, h("tr", {}, h("th", {scope: "col", class: "stick"}, "Vendor"), h("th", {scope: "col"}, "Status"), E.KEYS.map(k => h("th", {scope: "col"}, SHORT[k])), h("th", {scope: "col"}, "Jobs"))),
    h("tbody", {}, shown.map(r => pickRow("#vendors/" + r.v.id, {}, h("th", {scope: "row", class: "stick"}, name(r)), h("td", {}, mark(r.view.status)), E.KEYS.map(k => cell(r, k)), jobs(r)))));
  return h("div", {class: "page"}, h("header", {class: "head"}, h("h1", {class: "title grow", tabindex: "-1"}, "Vendors")),
    h("div", {class: "grid tiles", role: "group", "aria-label": "Status"}, order.slice().reverse().map(k => {
      const n = rows.filter(r => r.view.status === k).length, on = ui.status === k;
      return h("button", {type: "button", id: "status-" + k, class: "card", "aria-pressed": String(on), onclick: () => { ui.status = on ? "" : k; draw(); }}, tile(STATUS[k][1], STATUS[k][0]), h("span", {}, h("b", {}, String(n)), STATUS[k][2]));
    })),
    h("section", {class: "card flush"}, h("div", {class: "card-head"}, chip("hard-hat", "Vendor files"), h("div", {class: "row end"}, seg("View", [["summary", "Summary"], ["matrix", "Requirements"], ["timeline", "Timeline"]], ui.vendors, k => { ui.vendors = k; draw(); }),
      h("select", {class: "field fit", "aria-label": "Trade", onchange: e => { ui.only = e.target.value; draw(); }}, h("option", {value: ""}, "All trades"), trades.map(t => h("option", {value: t, selected: t === ui.only}, cap(t)))))),
    h("div", {class: "scroll", tabindex: "0", role: "region", "aria-label": "Vendor files"}, !shown.length ? empty("hard-hat", "No vendors here") : ui.vendors === "matrix" ? matrix() : ui.vendors === "timeline" ? h("div", {class: "tl"}, coverLanes(shown.map(r => r.v))) : summary())));
}
/* Dates placed on one scale, `back` days before today to `ahead` days after it. */
function scaleOf(back, ahead) {
  const from = E.addDays(ctx.today, -back), to = E.addDays(ctx.today, ahead), span = E.daysBetween(from, to);
  const x = d => Math.max(0, Math.min(100, E.daysBetween(from, d) / span * 100)) + "%";
  const w = (a, b) => (Math.min(100, E.daysBetween(from, b) / span * 100) - Math.max(0, E.daysBetween(from, a) / span * 100)) + "%";
  const months = [];
  for (let n = 0, y = +from.slice(0, 4), m = +from.slice(5, 7); n < 27; n++) {
    m++; if (m > 12) { m = 1; y++; }
    const d = y + "-" + ("0" + m).slice(-2) + "-01";
    if (d < E.addDays(to, -50) && (m - 1) % (narrow() ? 12 : 3) === 0) months.push(d);
  }
  const inside = d => d.values.effective && d.values.expiry > from && d.values.effective < to;
  const bar = (d, id, label) => h("a", {class: "bar" + (d.values.expiry < ctx.today ? " old" : ""), href: "#vendors/" + id + "/" + d.id, title: label + ", " + day(d.values.effective) + " to " + day(d.values.expiry), css: {left: x(d.values.effective), width: w(d.values.effective, d.values.expiry)}}, "to " + day(d.values.expiry));
  const holes = id => E.lapses(base, state, id, ctx.today).filter(l => l.to >= from).map(l => h("span", {class: "hole", title: plural(l.days, "day") + " without cover", css: {left: x(l.from), width: w(l.from, E.addDays(l.to, 1))}}));
  const head = h("div", {class: "scale", "aria-hidden": "true"}, months.map(m => h("span", {class: "month", css: {left: x(m)}}, E.niceDate(m).replace(" 1,", ""))), h("span", {class: "now", title: "Today", css: {left: x(ctx.today)}}));
  return {x, inside, bar, holes, head};
}
function coverLanes(vendors) {
  const s = scaleOf(120, 400);
  return h("div", {class: "line many"}, s.head, vendors.map(v => h("div", {class: "lane"}, h("a", {class: "name", href: "#vendors/" + v.id}, v.name),
    h("div", {}, E.docsOf(base, state, v.id).filter(d => d.doc_type === "coi" && s.inside(d)).map(d => s.bar(d, v.id, "Certificate")), s.holes(v.id)))));
}
function timeline(id) {
  const docs = E.docsOf(base, state, id).filter(d => d.values.effective && d.values.expiry), jobs = base.jobs.map(j => E.jobView(base, state, j)).filter(j => j.vendor_id === id);
  if (!docs.length) return h("p", {class: "muted"}, "No dated document on file.");
  const {x, inside, bar, holes, head} = scaleOf(400, 400);
  const lane = (type, label) => {
    const mine = docs.filter(d => d.doc_type === type && inside(d));
    return mine.length > 0 && h("div", {class: "lane"}, h("span", {class: "name"}, label), h("div", {}, mine.map(d => bar(d, id, label)), type === "coi" && holes(id)));
  };
  return h("div", {class: "line"}, head, lane("coi", "Certificate"), lane("trade_license", "Licence"),
    jobs.length > 0 && h("div", {class: "lane"}, h("span", {class: "name"}, "Jobs"), h("div", {}, jobs.map(j => h(j.done ? "span" : "a", {class: "job " + (j.done ? "none" : tone(standing(j)) === "bad" ? "bad" : ""), role: j.done ? "img" : null, href: j.done ? null : "#dispatch/" + j.id, title: j.title + ", " + day(j.start), "aria-label": j.title + ", " + day(j.start), css: {left: x(j.start)}})))));
}
function docRows(id, href) {
  const all = base.docs.filter(d => E.ownerOf(d, state) === id);
  return all.length ? h("div", {class: "items"}, all.map(d => {
    const s = E.effectiveDoc(d, state, id), v = s.values, over = v.expiry && v.expiry < ctx.today, review = s.doubts.length || s.doc_type === "unknown";
    return h("a", {href: href + "/" + d.id}, tile("file-text", s.review === "rejected" ? "bad" : review ? "warn" : over ? "none" : ""), h("span", {class: "txt"}, h("b", {}, E.DOC_LABEL[s.doc_type]), h("span", {class: "sub"}, v.expiry ? (v.effective ? day(v.effective) + " to " : "Until ") + day(v.expiry) : d.file)),
      s.review === "rejected" ? badge("bad", "Rejected", "x") : review ? mark("review") : over ? badge("", "Ended") : s.review ? badge("good", "Confirmed", "check") : null, icon("chevron-right"));
  })) : empty("file-text", "No documents yet");
}
function addFile(id) {
  if (demo || !can(1)) return null;
  const input = h("input", {type: "file", accept: "application/pdf,.pdf", hidden: true, onchange: async () => {
    const f = input.files[0];
    if (!f) return;
    toast("Reading " + f.name);
    try {
      adopt(await call("POST", "/api/upload?entity=" + encodeURIComponent(id) + "&name=" + encodeURIComponent(f.name), f, "application/pdf"));
      etag = null; draw(); toast("Document added");
    } catch (e) { toast(e.message); }
  }});
  return [input, button([icon("upload"), "Add document"], () => input.click())];
}
function chaseOf(id) {
  return E.requestsFor(base, state, ctx, id).map(q => h("section", {class: "card stack"}, h("div", {class: "card-head", css: {margin: 0}}, h("h2", {css: {display: "contents"}}, chip("send", "Reminders"))),
    h("ul", {class: "asks"}, q.asks.map(a => h("li", {}, a))), stepsOf(q, id)));
}
const gapRow = (g, href) => h(g.doc_id ? "a" : "div", {href: g.doc_id ? href + "/" + g.doc_id : null}, tile(g.hold ? "circle-alert" : "clock", g.hold ? "bad" : "warn"), h("span", {class: "txt"}, E.gapText(g)), g.doc_id && icon("chevron-right"));
const crumb = (href, label) => h("a", {class: "crumb", href}, icon("chevron-left"), label);
function viewVendor(id, docId) {
  const v = E.byId(base.vendors, id);
  if (!v) return missing("#vendors", "Vendors");
  if (docId) return docPage(docId, "#vendors/" + id, v.name);
  const view = E.vendorView(base, state, ctx, v), jobs = bookedJobs().filter(j => j.vendor_id === id), gone = E.lapses(base, state, id, ctx.today);
  return h("div", {class: "page"}, h("header", {class: "head"}, h("div", {class: "grow"}, crumb("#vendors", "Vendors"), h("div", {class: "who2"}, h("span", {class: "avatar", css: {width: "48px", height: "48px", fontSize: "15px"}, "aria-hidden": "true"}, initials(v.name)),
    h("div", {}, h("h1", {class: "title", tabindex: "-1"}, v.name), h("p", {}, cap(v.trade) + ", " + v.email)))), mark(view.status), addFile(id)),
  h("section", {class: "card"}, h("div", {class: "card-head"}, h("h2", {}, "Cover"), h("span", {class: "end"}, view.covered_until && badge("", "Until " + day(view.covered_until), "umbrella"))), timeline(id),
    gone.length > 0 && h("div", {class: "stack", css: {gap: "8px", marginTop: "18px"}}, gone.map(l => h("p", {class: "note" + (l.open ? " b" : " w")}, icon("shield-off"), h("span", {}, day(l.from) + (l.open ? " to today" : " to " + day(l.to)) + ": " + plural(l.days, "day") + " without cover" + (l.jobs.length ? ", with " + jobNames(l.jobs) : "") + "."))))),
  h("div", {class: "grid g2", css: {alignItems: "start"}}, h("div", {class: "stack", css: {gap: "20px"}},
    flush("circle-alert", "Gaps", view.booked_gaps.length ? h("div", {class: "items"}, view.booked_gaps.map(g => gapRow(g, "#vendors/" + id))) : empty("circle-check", "Nothing is missing")),
    flush("truck", "Jobs", jobs.length ? h("div", {class: "items"}, jobs.map(j => h("a", {href: "#dispatch/" + j.id}, h("span", {class: "txt"}, h("b", {}, j.title), h("span", {class: "sub"}, shortDay(j.start) + ", " + address(j))), jobMark(j), icon("chevron-right")))) : empty("truck", "No open jobs"))),
  h("div", {class: "stack", css: {gap: "20px"}}, flush("file-text", "Documents", docRows(id, "#vendors/" + id)), chaseOf(id))));
}
function docPage(docId, href, name) {
  const d = E.byId(base.docs, docId);
  if (!d || !E.ownerOf(d, state)) return missing(href, name);
  return h("div", {class: "page docpage"}, h("div", {}, crumb(href, name)), h("section", {class: "card detail"}, docDetail(d, true)));
}
const missing = (href, label) => h("div", {class: "page"}, h("section", {class: "card"}, h("div", {class: "empty"}, tile("search"), h("h1", {class: "title", tabindex: "-1"}, "Not found"), h("a", {class: "btn", href}, "Back to " + label))));

// ------------------------------------------------------------------ properties
const OWNER_DOCS = ["w9", "landlord_insurance", "management_agreement", "direct_deposit", "hoa_rules"];
const OWNER_SHORT = {w9: "W-9", landlord_insurance: "Insurance", management_agreement: "Agreement", direct_deposit: "Direct deposit", hoa_rules: "HOA rules"};
/* A small drawing of the building: houses, a block or two towers, varied by its id. */
function building(p) {
  const seed = [...p.id].reduce((a, c) => a * 31 + c.charCodeAt(0) >>> 0, 7), pick = (n, m) => (seed >>> n) % m;
  const s = svg("svg", {viewBox: "0 0 320 132", preserveAspectRatio: "xMidYMax slice", "aria-hidden": "true"}), box = (x, y, w, t, fill, more) => s.append(svg("rect", Object.assign({x, y, width: w, height: t, fill}, more)));
  const path = (d, fill) => s.append(svg("path", {d, fill})), ring = (cx, cy, r, fill) => s.append(svg("circle", {cx, cy, r, fill}));
  const tree = (x, r) => { box(x - 1.5, 118 - r, 3, r, "#7a9a6a"); ring(x, 116 - r * 1.5, r, "#6fa35a"); ring(x + r * .5, 118 - r, r * .7, "#85b56c"); };
  box(0, 0, 320, 132, ["#dcefdc", "#e6f0d0", "#d8ecdf"][pick(3, 3)]);
  ring(250 - pick(2, 3) * 70, 34, 15, "#fbf3c8");
  path("M0 104C60 78 120 92 180 84S290 70 320 86V132H0Z", "#c4dfbb");
  box(0, 117, 320, 15, "#a9cd9d");
  const windows = (x, y, cols, rows, dx, dy, w, t) => { for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) box(x + c * dx, y + r * dy, w, t, (r * 7 + c * 5 + seed) % 3 ? "#eaf7e4" : "#fde9a9", {rx: 1.5}); };
  if (p.type === "Single family") {
    const x = 106 + pick(1, 3) * 10;
    box(x + 70, 82, 46, 36, "#f7faf4"); path("M" + (x + 64) + " 83L" + (x + 93) + " 64L" + (x + 122) + " 83Z", "#4d7c0f"); box(x + 79, 94, 28, 24, "#cfe0c8", {rx: 2});
    box(x, 68, 76, 50, "#ffffff"); path("M" + (x - 9) + " 70L" + (x + 38) + " 34L" + (x + 85) + " 70Z", "#166534"); box(x + 56, 38, 9, 20, "#14532d");
    box(x + 31, 90, 15, 28, "#65a30d", {rx: 2}); windows(x + 9, 80, 2, 1, 44, 0, 14, 14);
    tree(x - 28, 13); tree(x + 142, 10);
  } else if (p.type === "Condo") {
    box(94, 36, 58, 82, "#ffffff", {rx: 3}); box(94, 30, 58, 9, "#166534", {rx: 3}); windows(103, 47, 3, 5, 15, 13, 9, 8);
    box(162, 54, 66, 64, "#f3f8ef", {rx: 3}); box(162, 48, 66, 9, "#4d7c0f", {rx: 3}); windows(171, 65, 4, 3, 14, 13, 8, 8);
    box(117, 108, 12, 10, "#65a30d"); box(188, 104, 14, 14, "#166534", {rx: 2}); tree(72, 13); tree(250, 14); tree(274, 9);
  } else {
    box(86, 56, 148, 62, "#ffffff", {rx: 3}); box(82, 49, 156, 10, "#166534", {rx: 3}); windows(97, 67, 8, 3, 17, 15, 10, 9);
    box(150, 98, 20, 20, "#4d7c0f", {rx: 2}); tree(62, 13); tree(262, 14); tree(36, 9);
  }
  return s;
}
function itemState(i) { // [tone, words]
  const g = i.gaps[0];
  if (g) return g.code === "unconfirmed" ? ["warn", "To review"] : ["bad", /_missing$/.test(g.code) ? "Missing" : /_expired$/.test(g.code) ? "Expired" : /_unsigned$/.test(g.code) ? "Not signed" : "Incomplete"];
  if (i.covered_until) return [E.daysBetween(ctx.today, i.covered_until) <= base.window_days ? "warn" : "good", "Until " + day(i.covered_until)];
  return ["good", "On file"];
}
function factsOf(p) {
  const o = E.byId(base.owners, p.owner_id), view = o && E.ownerView(base, state, ctx, o);
  const items = view ? view.items.filter(i => i.doc_type !== "hoa_rules" || p.hoa) : [], jobs = bookedJobs().filter(j => j.property_id === p.id);
  return {o, items, jobs, held: jobs.filter(j => { const s = standing(j); return s.key === "held" || s.lost; }), gaps: items.filter(i => i.gaps.length)};
}
const trouble = p => { const f = factsOf(p); return f.held.length * 2 + f.gaps.length; };
const kindLine = p => p.type + (p.units > 1 ? ", " + p.units + " units" : "") + (p.hoa ? ", " + (p.hoa_name || "HOA") : "");
const placeMark = f => f.held.length ? badge("bad", f.held.length + " on hold", "x") : f.gaps.length ? badge("warn", plural(f.gaps.length, "document") + " open", "file-text") : badge("good", "In order", "check");
const docBar = f => h("div", {class: "docbar"}, h("div", {class: "row between"}, h("span", {class: "muted"}, "Owner file"), h("b", {}, f.items.length - f.gaps.length + " of " + f.items.length)), parts(f.items.map(i => itemState(i)[0])));
function propertyCard(p) {
  const f = factsOf(p), next = deadlines(p.id).find(e => e.date >= ctx.today && e.kind !== "remind" && e.kind !== "job done");
  return h("a", {class: "card prop", href: "#properties/" + p.id}, h("div", {class: "art"}, building(p), placeMark(f)), h("div", {class: "in"},
    h("div", {}, h("h2", {}, p.address), h("span", {class: "sub"}, kindLine(p)), f.o && h("span", {class: "sub"}, f.o.name)), f.items.length > 0 && docBar(f),
    h("div", {class: "next"}, next ? [tile(next.kind === "ends" ? "umbrella" : "truck", {"job held": "bad", ends: "warn", "job override": "warn"}[next.kind] || "good"), h("div", {css: {minWidth: 0, flex: 1}}, h("b", {class: "cut", css: {display: "block"}}, next.text), h("span", {class: "sub"}, next.kind === "ends" ? next.sub : "Next job")), h("b", {class: "nowrap small"}, next.date === ctx.today ? "Today" : shortDay(next.date))]
      : [tile("calendar-check", "none"), h("span", {class: "muted"}, "Nothing scheduled")])));
}
function viewProperties(id, docId) {
  if (id) return viewProperty(id, docId);
  const all = base.properties.map(p => [p, trouble(p)]), open = all.filter(x => x[1]).length;
  const shown = all.filter(x => ui.props === "all" || !!x[1] === (ui.props === "open")).map(x => x[0]);
  const table = () => h("section", {class: "card flush"}, h("div", {class: "scroll", tabindex: "0", role: "region", "aria-label": "Owner documents by property"}, h("table", {class: "matrix"},
    h("thead", {}, h("tr", {}, h("th", {scope: "col", class: "stick"}, "Property"), OWNER_DOCS.map(t => h("th", {scope: "col"}, OWNER_SHORT[t])), h("th", {scope: "col"}, "Jobs"))),
    h("tbody", {}, shown.map(p => {
      const f = factsOf(p);
      return pickRow("#properties/" + p.id, {}, h("th", {scope: "row", class: "stick"}, h("a", {href: "#properties/" + p.id}, h("b", {}, p.address)), h("span", {class: "sub"}, f.o ? f.o.name : p.type)),
        OWNER_DOCS.map(t => { const i = f.items.find(x => x.doc_type === t); if (!i) return h("td", {class: "idle"}, h("span", {"aria-label": "Not required"}, "–")); const [c, x] = itemState(i); return h("td", {}, badge(c, x.replace("Until ", ""))); }),
        h("td", {class: "nowrap"}, f.jobs.length ? plural(f.jobs.length, "job") : "–", f.held.length ? h("span", {class: "sub bad"}, f.held.length + " held") : ""));
    })))));
  return h("div", {class: "page"}, h("header", {class: "head"}, h("h1", {class: "title grow", tabindex: "-1"}, "Properties"), seg("Show", [["all", "All", all.length], ["open", "Open", open], ["done", "In order", all.length - open]], ui.props, k => { ui.props = k; draw(); }),
    seg("View", [["cards", "Cards"], ["table", "Documents"]], ui.places || "cards", k => { ui.places = k; draw(); })),
    !shown.length ? h("section", {class: "card"}, empty("building-2", ui.props === "open" ? "Every property is in order" : "No properties here")) : ui.places === "table" ? table() : h("div", {class: "grid props"}, shown.map(propertyCard)));
}
function viewProperty(id, docId) {
  const p = E.byId(base.properties, id);
  if (!p) return missing("#properties", "Properties");
  if (docId) return docPage(docId, "#properties/" + id, p.address);
  const f = factsOf(p), o = f.o, all = base.jobs.filter(j => j.property_id === id).map(j => E.jobView(base, state, j)), model = E.packModel(base, state, ctx, id);
  const inPack = model.documents.filter(d => d.included).length, fact = (label, value) => h("div", {class: "fact"}, h("span", {class: "sub"}, label), h("b", {}, value));
  return h("div", {class: "page"}, h("header", {class: "head"}, h("div", {class: "grow"}, crumb("#properties", "Properties"), h("h1", {class: "title", tabindex: "-1"}, p.address)), o && addFile(o.id)),
  h("section", {class: "card place"}, h("div", {class: "art"}, building(p)), h("div", {class: "in"}, fact("Property", kindLine(p)), o && fact("Owner", o.name), fact("Booked", plural(f.jobs.length, "job") + (f.jobs.length ? ", " + usd(f.jobs.reduce((a, j) => a + j.value, 0)) : "")), placeMark(f))),
  h("div", {class: "grid g-side"}, h("div", {class: "stack", css: {gap: "20px"}}, calendar(id),
    flush("truck", "Jobs", all.length ? h("div", {class: "items"}, all.sort((a, b) => a.start < b.start ? 1 : -1).map(j => h(j.done ? "div" : "a", {href: j.done ? null : "#dispatch/" + j.id}, h("span", {class: "txt"}, h("b", {}, j.title), h("span", {class: "sub"}, shortDay(j.start) + ", " + vendorName(j.vendor_id))), j.done ? mark("done") : jobMark(j)))) : empty("truck", "No jobs yet")),
    model.lapses.length > 0 && flush("shield-off", "Days without cover", h("div", {class: "items"}, model.lapses.map(l => h("a", {href: "#vendors/" + l.vendor_id}, h("span", {class: "txt"}, h("b", {}, l.vendor), h("span", {class: "sub"}, day(l.from) + " to " + day(l.to))), badge("bad", plural(l.days, "day"))))))),
  h("div", {class: "stack pair", css: {gap: "20px"}}, h("section", {class: "card hero"}, badge("", "Audit pack", "archive"), h("h2", {}, plural(inPack, "document") + ", " + plural(all.length, "job")),
      h("p", {class: "muted"}, [plural(model.overrides.length, "override"), plural(model.events.length, "log entry", "log entries"), model.documents.length - inPack + " withheld"].join(", ")), can(1) && button([icon("download"), "Export"], () => exportPack(id), {css: {marginTop: "18px"}})),
    o && flush("file-text", "Owner file", h("div", {class: "items"}, f.items.map(i => { const [c, t] = itemState(i); return h(i.doc_id ? "a" : "div", {href: i.doc_id ? "#properties/" + id + "/" + i.doc_id : null}, h("span", {class: "txt"}, E.DOC_LABEL[i.doc_type]), badge(c, t.replace("Until ", ""))); }))),
    o && chaseOf(o.id))));
}

// ---- the pack, built in the browser for the demo
function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], {type})), a = h("a", {href: url, download: name});
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
function crc(data) {
  let c = -1;
  for (const b of data) { c ^= b; for (let k = 0; k < 8; k++) c = c >>> 1 ^ (c & 1 ? 0xEDB88320 : 0); }
  return (c ^ -1) >>> 0;
}
function zip(files) {
  const parts = [], dir = [], enc = new TextEncoder();
  let at = 0;
  const num = (n, size) => Array.from({length: size}, (_, i) => n >>> 8 * i & 255);
  Object.keys(files).sort().forEach(name => {
    const data = files[name], n = enc.encode(name), common = [20, 0, 0, 8, 0, 0, 0, 0, 33, 0, ...num(crc(data), 4), ...num(data.length, 4), ...num(data.length, 4), ...num(n.length, 2), 0, 0];
    parts.push(new Uint8Array([80, 75, 3, 4, ...common]), n, data);
    dir.push(new Uint8Array([80, 75, 1, 2, 20, 0, ...common, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...num(at, 4)]), n);
    at += 30 + n.length + data.length;
  });
  const size = dir.reduce((a, b) => a + b.length, 0), count = Object.keys(files).length;
  return new Blob([...parts, ...dir, new Uint8Array([80, 75, 5, 6, 0, 0, 0, 0, ...num(count, 2), ...num(count, 2), ...num(size, 4), ...num(at, 4), 0, 0])]);
}
async function exportPack(id) {
  const name = "audit-pack-" + id + ".zip";
  if (!demo) { if (await fetchFile("/api/packs/" + id + ".zip", name)) toast("Audit pack exported"); return; }
  const enc = new TextEncoder(), model = E.packModel(base, state, ctx, id), files = {}, hashes = {};
  Object.entries(E.packFiles(base, model)).forEach(([k, v]) => { files[k] = enc.encode(v); });
  model.documents.filter(d => d.included && demo.files[d.id]).forEach(d => { files["documents/" + d.entity_id + "_" + d.doc_type + "_" + d.sha256.slice(0, 8) + ".pdf"] = bytes(demo.files[d.id]); });
  for (const k of Object.keys(files).sort()) hashes[k] = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", files[k])), b => ("0" + b.toString(16)).slice(-2)).join("");
  files["manifest.json"] = enc.encode(JSON.stringify({property: id, as_of: model.as_of, files: hashes}, null, 2) + "\n");
  refreshContext();
  state.log.push({ts: ctx.now, actor: me.name, event: "pack_exported", entity_id: id, detail: model.property.address});
  save(); draw();
  download(name, zip(files), "application/zip");
  toast("Audit pack exported");
}


// ------------------------------------------------------------------ rules
function viewRules() {
  const latest = state.rulesets.reduce((a, b) => b.version > a.version ? b : a), live = E.rulesetFor(state, ctx.today);
  if (ui.draft && ui.draft.base !== latest.version) ui.draft = null;
  const chosen = state.rulesets.find(r => r.version === ui.version) || live;
  const head = h("header", {class: "head"}, h("div", {class: "grow"}, h("h1", {class: "title", tabindex: "-1"}, "Rules"), h("p", {}, ui.draft ? "Draft of version " + (latest.version + 1) : "Version " + chosen.version + ", from " + day(chosen.effective_from))),
    !ui.draft && can(2) && button([icon("pencil"), "Edit rules"], () => { ui.draft = {base: latest.version, rules: E.clone(latest.rules), tops: latest.umbrella_tops_up, from: ctx.today > latest.effective_from ? ctx.today : latest.effective_from, note: ""}; draw(); }, {class: "primary"}));
  if (!ui.draft) return h("div", {class: "page"}, head, h("div", {class: "grid g-side"}, h("div", {class: "grid g2"}, chosen.rules.map(ruleCard)),
    h("div", {class: "stack", css: {gap: "20px"}}, flush("history", "Versions", h("div", {class: "items"}, state.rulesets.slice().reverse().map(r => h("div", {}, h("span", {class: "txt"}, h("span", {class: "row", css: {gap: "8px"}}, h("b", {}, "Version " + r.version), r === live ? badge("good", "In force") : r.effective_from > ctx.today ? badge("warn", "Scheduled") : null), h("span", {class: "sub"}, "From " + day(r.effective_from) + ", " + r.by), h("span", {class: "sub"}, r.note)),
      r === chosen ? h("span", {class: "badge accent"}, "Shown") : button("Show", () => { ui.version = r.version; draw(); }, {class: "sm"}))))),
      h("p", {class: "note"}, icon("umbrella"), h("span", {}, chosen.umbrella_tops_up ? "Umbrella cover tops up liability and auto limits." : "Umbrella cover does not top up other limits.")))));
  const d = ui.draft, error = h("p", {class: "err", role: "alert"}), impact = h("section", {class: "card stack", "aria-live": "polite"}), changed = () => fillImpact(impact, latest);
  fillImpact(impact, latest);
  const publish = h("form", {class: "card stack", onsubmit: e => {
    e.preventDefault();
    if (d.note.trim().length < 3) { error.textContent = "Say what changed."; return; }
    run("publish_rules", {base_version: d.base, rules: d.rules, umbrella_tops_up: d.tops, effective_from: d.from, note: d.note}, r => "Version " + r.version + " published", null, r => { ui.draft = null; ui.version = r.version; });
  }}, h("div", {}, h("h2", {css: {display: "contents"}}, chip("send", "Publish"))), h("label", {class: "f"}, h("span", {}, "Applies to jobs starting from"), h("input", {type: "date", class: "field", value: d.from, min: ctx.today, onchange: e => { d.from = e.target.value; changed(); }})),
  h("label", {class: "f"}, h("span", {}, "What changed"), h("input", {type: "text", class: "field", maxlength: 200, value: d.note, oninput: e => { d.note = e.target.value; }})),
  h("label", {class: "c"}, h("input", {type: "checkbox", checked: d.tops, onchange: e => { d.tops = e.target.checked; changed(); }}), h("span", {}, "Umbrella cover tops up liability and auto limits")), error,
  h("div", {class: "acts"}, h("button", {class: "btn primary"}, "Publish"), button("Discard", () => { ui.draft = null; draw(); })));
  return h("div", {class: "page"}, head, h("div", {class: "grid g-side"}, h("div", {class: "grid g2"}, d.rules.map(r => ruleForm(r, d.rules, changed)),
    h("button", {type: "button", class: "card adder", onclick: () => {
      let n = 1; while (d.rules.some(r => r.id === "rule-" + n)) n++;
      d.rules.push({id: "rule-" + n, label: "New rule", when: {}, require: {gl_occurrence: 1000000}}); draw();
    }}, tile("plus"), "Add rule")), h("div", {class: "stack", css: {gap: "20px"}}, impact, publish)));
}
function fillImpact(el, latest) {
  const d = ui.draft, title = h("div", {}, h("h2", {css: {display: "contents"}}, chip("truck", "Impact")));
  let r;
  try {
    if (!E.isDate(d.from) || d.from < ctx.today) throw new E.Refused("invalid", "Rules cannot start in the past");
    r = E.rulesImpact(base, state, ctx, E.checkRules(base, d.rules), d.tops, d.from);
  } catch (e) { el.replaceChildren(title, h("p", {class: "err"}, e.message + ".")); return; }
  const same = JSON.stringify(d.rules) === JSON.stringify(latest.rules) && d.tops === latest.umbrella_tops_up;
  if (!r.jobs.length && !r.vendors.length) { el.replaceChildren(title, h("p", {class: "muted"}, same ? "Nothing changed yet." : "No booked job or vendor is affected.")); return; }
  const big = (n, words, tone) => h("div", {class: "well"}, h("b", {class: "num " + (n ? tone : "")}, String(n)), h("span", {class: "sub"}, words));
  const row = (href, name, sub, notes, tone) => h("li", {}, h("a", {href}, h("b", {}, name)), h("span", {class: "sub"}, sub), notes.map(t => h("span", {class: "sub " + tone}, t)));
  const jobs = E.openJobs(base, state, ctx.today), part = (head, tone, ids) => ids.length > 0 && h("div", {}, h("h3", {}, head), h("ul", {class: "impact"}, ids.map(id => {
    const j = E.byId(jobs, id), x = r.jobs.find(y => y.job_id === id);
    return row("#dispatch/" + id, j.title, shortDay(j.start) + ", " + vendorName(j.vendor_id), x.added.length ? x.added.map(E.gapText) : ["Clear"], tone);
  })));
  el.replaceChildren(...[title, h("div", {class: "three"}, big(r.newly_held.length, "put on hold", "bad"), big(r.newly_clear.length, "cleared", "good"), big(r.vendors.length, "vendors", "")),
    part("Put on hold", "bad", r.newly_held), part("Cleared", "good", r.newly_clear),
    r.vendors.length > 0 && h("div", {}, h("h3", {}, "Vendors"), h("ul", {class: "impact"}, r.vendors.map(v => h("li", {}, h("a", {href: "#vendors/" + v.vendor_id}, h("b", {}, E.nameOf(base, v.vendor_id))), v.added.map(g => h("span", {class: "sub bad"}, E.gapText(g))), v.removed.map(c => h("span", {class: "sub good"}, "No longer needed: " + (E.LABEL[c] || c.replace(/_/g, " "))))))))].filter(Boolean));
}
function whenText(w) {
  const t = [];
  if (w.trades && w.trades.length) t.push(list(w.trades.map(cap)));
  if (w.property_types && w.property_types.length) t.push(list(w.property_types));
  if (w.hoa) t.push("HOA properties");
  if (w.min_value) t.push("jobs from $" + E.commas(w.min_value));
  return t.length ? cap(t.join(", ")) : "Every job";
}
const RULE_ICON = {license: "shield-check", w9: "file-text", workers_comp: "hard-hat", additional_insured: "users", waiver: "file-check"};
function ruleCard(r) {
  return h("section", {class: "card rule"}, h("div", {}, h("h2", {}, r.label), whenText(r.when) !== r.label && h("p", {class: "muted"}, whenText(r.when))),
    h("div", {class: "lim"}, E.KEYS.filter(k => r.require[k]).map(k => h("span", {}, icon(RULE_ICON[k] || "umbrella"), SHORT[k], E.MONEY.includes(k) && h("b", {}, E.money(r.require[k]))))));
}
function ruleForm(r, rules, changed) {
  const number = (label, get, set) => h("label", {class: "f"}, h("span", {}, label), h("input", {type: "text", inputmode: "numeric", class: "field", "aria-label": r.label + ": " + label, placeholder: "None", value: get() > 0 ? E.commas(get()) : "",
    oninput: e => { const n = E.parseAmount(e.target.value); set(n === null ? -1 : n); changed(); }, onblur: e => { const bad = get() === -1; e.target.setAttribute("aria-invalid", bad); if (!bad) e.target.value = get() ? E.commas(get()) : ""; }}));
  const tick = (on, label, set) => h("label", {class: "tick"}, h("input", {type: "checkbox", checked: on, onchange: e => { set(e.target.checked); changed(); }}), icon("check"), label);
  const toggle = (w, key, x) => on => { const s = new Set(w[key] || []); s[on ? "add" : "delete"](x); if (s.size) w[key] = [...s].sort(); else delete w[key]; };
  const put = (o, k) => n => { if (n) o[k] = n; else delete o[k]; };
  return h("section", {class: "card rule"}, h("div", {class: "row", css: {flexWrap: "nowrap"}}, h("input", {type: "text", class: "field", maxlength: 60, "aria-label": "Rule name", value: r.label, oninput: e => { r.label = e.target.value; changed(); }}),
      button(icon("trash-2"), () => { rules.splice(rules.indexOf(r), 1); draw(); }, {class: "icon ghost", "aria-label": "Remove " + r.label, disabled: rules.length < 2})),
    h("div", {}, h("span", {class: "cap"}, "Trades"), h("div", {class: "ticks"}, base.trades.map(t => tick((r.when.trades || []).includes(t), cap(t), toggle(r.when, "trades", t))))),
    h("div", {}, h("span", {class: "cap"}, "Properties"), h("div", {class: "ticks"}, base.property_types.map(t => tick((r.when.property_types || []).includes(t), t, toggle(r.when, "property_types", t))), tick(!!r.when.hoa, "HOA only", on => { if (on) r.when.hoa = true; else delete r.when.hoa; }))),
    number("Job value from", () => r.when.min_value, put(r.when, "min_value")),
    h("div", {class: "amounts"}, E.MONEY.map(k => number(SHORT[k], () => r.require[k], put(r.require, k)))),
    h("div", {}, h("span", {class: "cap"}, "Also required"), h("div", {class: "ticks"}, E.KEYS.filter(k => !E.MONEY.includes(k)).map(k => tick(!!r.require[k], SHORT[k], on => { if (on) r.require[k] = true; else delete r.require[k]; })))));
}

// ------------------------------------------------------------------ activity
function refName(id) {
  if (!id) return "";
  const j = E.byId(base.jobs, id), p = E.byId(base.properties, id);
  return j ? h("a", {class: "link", href: "#dispatch/" + id}, j.title) : p ? h("a", {class: "link", href: "#properties/" + id}, p.address) : E.entity(base, id) ? entityLink(id) : "";
}
const EVENT_ICON = {released: "send", recalled: "rotate-ccw", reassigned: "repeat", override: "key-round", override_revoked: "key-round", approved: "check", rejected: "x", skipped: "x", sent: "mail", queued: "pencil",
  document_confirmed: "file-check", document_rejected: "x", reply_filed: "inbox", reply_dismissed: "inbox", rules_published: "list-checks", signed_in: "users", pack_exported: "archive", uploaded: "upload", run_started: "refresh-cw", run_finished: "refresh-cw",
  clock_moved: "clock", dispatch_paused: "shield-off", dispatch_resumed: "shield-check", change_verified: "circle-check"};
const logTime = ts => shortDay(ts.slice(0, 10)) + ", " + ts.slice(11, 16);
function viewActivity(tab) {
  const changes = tab === "buildium", input = h("input", {type: "search", id: "log-search", class: "field", "aria-label": "Search activity", placeholder: "Search", value: ui.log, oninput: e => { ui.log = e.target.value; ui.more = 0; fill(); }}), box = h("section", {class: "card flush"});
  const text = e => [EVENT[e.event] || e.event, e.actor, e.detail, e.entity_id, E.nameOf(base, e.entity_id)].join(" ").toLowerCase();
  function fill() {
    const rows = state.log.slice().reverse().filter(e => !ui.log || text(e).includes(ui.log.toLowerCase())), most = 40 * (1 + (ui.more || 0));
    box.replaceChildren(...[rows.length ? h("div", {class: "scroll"}, h("table", {class: "cards logs"}, h("thead", {}, h("tr", {}, ["What", "Where", "Detail", "Who", "Time"].map(t => h("th", {scope: "col"}, t)))), h("tbody", {}, rows.slice(0, most).map(e =>
      h("tr", {}, h("td", {class: "nowrap"}, h("div", {class: "who2"}, tile(EVENT_ICON[e.event] || "history"), h("b", {}, EVENT[e.event] || e.event))), h("td", {}, refName(e.entity_id)), h("td", {class: "muted", css: {overflowWrap: "anywhere"}}, e.detail.replace(/ \[CD-[^\]]*\]/g, "").replace(/^[a-z]+_[a-z_]+ (?=#\d)/, "")), h("td", {class: "nowrap"}, cap(e.actor)), h("td", {class: "nowrap muted"}, logTime(e.ts))))))) : empty("search", "Nothing matches"),
    rows.length > most && h("div", {css: {padding: "14px 20px", borderTop: "1px solid var(--line)"}}, button("Show more", () => { ui.more = (ui.more || 0) + 1; fill(); }))].filter(Boolean));
  }
  const word = {pending: ["warn", "Waiting for approval"], approved: ["accent", "To be entered"], sending: ["accent", "Sending"], sent: ["accent", "Sent, not seen yet"], verified: ["good", "Verified"], rejected: ["", "Skipped"], closed: ["", "No longer needed"]};
  const rows = state.queue.filter(r => r.kind === "buildium_change").reverse();
  if (!changes) fill();
  else box.replaceChildren(rows.length ? h("div", {class: "scroll"}, h("table", {class: "cards moves"}, h("thead", {}, h("tr", {}, ["Vendor", "From", "To", "How", "Status"].map(t => h("th", {scope: "col"}, t)))), h("tbody", {}, rows.map(r => {
    const cells = [h("td", {}, h("a", {href: hrefOf(r.entity_id)}, h("b", {}, E.nameOf(base, r.entity_id))), h("span", {class: "sub"}, E.CHANGE_LABEL[r.payload.field])), h("td", {class: "muted"}, E.changeText(r.payload.current)), h("td", {}, E.changeText(r.payload.new)), h("td", {class: "muted"}, CHANNEL[r.channel]), h("td", {}, badge(...word[r.status]))];
    return r.status === "pending" ? pickRow("#work/q" + r.id, {}, cells) : h("tr", {}, cells);
  })))) : empty("refresh-cw", "No changes"));
  return h("div", {class: "page"}, h("header", {class: "head"}, h("h1", {class: "title grow", tabindex: "-1"}, "Activity"),
    h("nav", {class: "seg", "aria-label": "Activity"}, h("a", {href: "#activity", "aria-current": changes ? null : "page"}, "Log"), h("a", {href: "#activity/buildium", "aria-current": changes ? "page" : null}, "Buildium changes")),
    !changes && h("div", {class: "search foldable"}, icon("search"), input), !changes && button([icon("download"), "Export CSV"], () => !demo ? fetchFile("/api/activity.csv", "activity.csv") : download("activity.csv", [["Time", "Who", "Event", "Record", "Detail"]].concat(state.log.map(e => [e.ts, e.actor, e.event, e.entity_id, e.detail])).map(r => r.map(E.csvCell).join(",")).join("\r\n") + "\r\n", "text/csv"))),
  box, base.notes.map(n => h("p", {class: "muted small"}, cap(n))));
}

// ------------------------------------------------------------------ frame
const VIEWS = {overview: ["Overview", viewOverview, "layout-dashboard"], work: ["Work", viewWork, "inbox"], dispatch: ["Dispatch", viewDispatch, "truck"], vendors: ["Vendors", viewVendors, "hard-hat"],
  properties: ["Properties", viewProperties, "building-2"], rules: ["Rules", viewRules, "list-checks"], activity: ["Activity", viewActivity, "history"], plan: ["Clear the week", viewPlan]};
const OLD = {"": "overview", dashboard: "overview", queue: "work", how: "overview"};
function route() {
  let hash = location.hash.slice(1);
  try { hash = decodeURIComponent(hash); } catch (_) { hash = ""; } // a link cut in the middle
  let [name, a, b] = hash.split("/");
  if (name in OLD) { name = OLD[name]; a = b = undefined; }
  if (name === "owners") {
    name = "properties";
    const o = a && base && E.byId(base.owners, a);
    a = o ? o.property_ids[0] : undefined;
  }
  return Object.prototype.hasOwnProperty.call(VIEWS, name) ? [name, a, b] : ["overview"];
}
function menu(label, face, ...kids) {
  const d = h("details", {class: "menu"}, h("summary", {"aria-label": label}, face), h("div", {class: "pop"}, kids));
  d.addEventListener("keydown", e => { if (e.key === "Escape") { d.open = false; d.firstChild.focus(); } });
  return d;
}
const brand = () => h("a", {class: "logo", href: "#overview", "aria-label": "Compliance Desk"}, h("span", {class: "mark"}, icon("shield-check")), h("span", {}, "Compliance Desk"));
const move = n => run("advance", {days: n}, () => "It is now " + day(state.clock));
function frame(current) {
  const waiting = workItems().length, held = bookedJobs().filter(j => standing(j).key === "held").length;
  const item = (ic, label, fn, on, note) => h("button", {type: "button", class: "item", onclick: fn, "aria-pressed": on === undefined ? null : String(on)}, icon(ic), label, note && h("span", {class: "muted"}, note));
  const more = () => ["rules", "activity"].map(k => h("a", {class: "item", href: "#" + k, "aria-current": k === current ? "page" : null}, icon(VIEWS[k][2]), VIEWS[k][0]));
  const mine = () => demo ? [demo.people.map(p => item("users", p.name, () => { me = p; save(); draw(); }, p.name === me.name, cap(p.role))), h("hr"),
      h("a", {class: "item", href: REPO}, icon("code"), "Source on GitHub"), item("rotate-ccw", "Start over", () => { localStorage.removeItem(KEEP); Object.assign(ui, {forms: {}, picked: null, draft: null, at: 0, month: null}); start(); toast("Demo reset"); }), h("p", {}, "Demo on synthetic data. Not affiliated with Buildium. Nothing is sent.")]
    : [can(1) && item("refresh-cw", "Read documents again", async () => { toast("Reading documents"); try { const r = await call("POST", "/api/audit", {}); etag = null; await reload(); toast(plural(r.new, "new draft")); } catch (e) { toast(e.message); } }),
      item("log-out", "Sign out", async () => { try { await call("POST", "/api/logout", {}); } catch (_) { /* signed out already */ } me = null; etag = null; pages = {}; signIn(); })];
  const steps = size => [button("+1 day", () => move(1), {class: size, "aria-label": "Next day"}), button("+1 week", () => move(7), {class: size, "aria-label": "Next week"})];
  $("#top").replaceChildren(brand(), h("nav", {class: "nav", "aria-label": "Main"}, Object.entries(VIEWS).filter(v => v[1][2]).map(([k, [label, , ic]]) => h("a", {class: k === "rules" || k === "activity" ? "wide" : null, href: "#" + k, "aria-current": k === (current === "plan" ? "overview" : current) ? "page" : null}, h("span", {class: "ico"}, icon(ic)), h("span", {}, label),
      k === "work" && waiting ? h("span", {class: "count"}, String(waiting), h("span", {class: "sr"}, " waiting")) : k === "dispatch" && held ? h("span", {class: "count red"}, String(held), h("span", {class: "sr"}, " held")) : null))),
    h("div", {class: "foot"}, state.clock && h("div", {class: "clock"}, h("div", {}, "Demo date"), h("b", {title: day(state.clock)}, shortDay(state.clock), h("span", {}, state.clock.slice(0, 4))), can(1) && h("div", {class: "two"}, steps("sm"))),
      menu("Account", [avatar(me.name), h("span", {class: "who"}, h("b", {}, me.name), h("span", {}, cap(me.role))), icon("chevron-down")], mine())));
  $("#bar").replaceChildren(...[brand(), state.clock && menu("Demo date", [icon("calendar-days"), shortDay(state.clock)], h("p", {}, "Demo date"), h("div", {class: "row", css: {padding: "0 10px 8px"}}, can(1) ? steps("sm") : day(state.clock))),
    menu("Menu", [avatar(me.name)], more(), h("hr"), mine())].filter(Boolean));
  const d = $("#bar .menu>summary:not(:last-child)");
  if (d && state.clock) d.className = "btn sm";
}
let shown = "";
function draw() {
  if (!me) return;
  refreshContext();
  const [name, a, b] = route(), here = [name, a, b].join("/"), moved = here !== shown, old = [...document.querySelectorAll(".pane")].map(p => p.scrollTop);
  const focus = document.activeElement && document.activeElement.id && document.activeElement.id !== "main" ? document.activeElement.id : null;
  const view = VIEWS[name][1](a, b);
  document.body.className = $("#main") && view.classList.contains("split") ? "fixed" : "";
  frame(name);
  $("#main").replaceChildren(view);
  const titles = [...document.querySelectorAll("#main .title")], title = a && titles.length > 1 ? titles[titles.length - 1] : titles[0];
  document.title = (title ? title.textContent + " - " : "") + "Compliance Desk";
  const same = here.split("/")[0] === shown.split("/")[0];
  document.querySelectorAll(".pane").forEach((p, i) => { if (same && old[i] && (!moved || i === 0)) p.scrollTop = old[i]; });
  if (moved) {
    if (shown && !(same && !narrow() && view.classList.contains("split"))) scrollTo(0, 0);
    if (shown) {
      const link = name === "work" && $(".list a[aria-current]");
      if (link && !narrow()) link.focus({preventScroll: false}); else if (title) title.focus({preventScroll: true});
    }
  } else if (focus && document.getElementById(focus)) document.getElementById(focus).focus({preventScroll: true});
  else if (document.activeElement === document.body) $("#main").focus({preventScroll: true});
  shown = here;
}
function signIn() {
  document.body.className = "out";
  $("#top").replaceChildren(); $("#bar").replaceChildren();
  const error = h("p", {class: "err", role: "alert"}), email = h("input", {type: "email", class: "field", autocomplete: "username", required: true}), pass = h("input", {type: "password", class: "field", autocomplete: "current-password", required: true});
  $("#main").replaceChildren(h("form", {class: "sign card stack", onsubmit: async e => {
    e.preventDefault();
    try { await call("POST", "/api/login", {email: email.value, password: pass.value}); await start(); } catch (x) { error.textContent = x.message + "."; pass.value = ""; pass.focus(); }
  }}, h("div", {class: "logo", css: {padding: "0"}}, h("span", {class: "mark"}, icon("shield-check")), h("span", {}, "Compliance Desk")), h("h1", {css: {marginTop: "8px"}}, "Sign in"), h("label", {class: "f"}, h("span", {}, "Email"), email), h("label", {class: "f"}, h("span", {}, "Password"), pass), error, h("button", {class: "btn primary"}, "Sign in")));
  email.focus();
}
const loading = () => h("div", {class: "page", "aria-busy": "true"}, h("p", {class: "sr"}, "Loading"), h("div", {class: "card wait", css: {height: "44px", width: "220px"}}), h("div", {class: "grid g4"}, [1, 2, 3, 4].map(() => h("div", {class: "card wait", css: {height: "112px"}}))), h("div", {class: "card wait", css: {height: "420px"}}));
async function start() {
  if (demo) {
    base = demo.base; pages = demo.pages; state = E.clone(demo.state); me = demo.people[0];
    const k = kept();
    if (k) { state = k.state; me = demo.people.find(p => p.role === k.role) || me; }
    try { draw(); } catch (e) {
      if (!k) throw e;
      state = E.clone(demo.state); // what was kept cannot be shown: start fresh
      draw();
    }
    return;
  }
  document.body.className = "out";
  $("#main").replaceChildren(loading());
  try { const d = await call("GET", "/api/state"); if (d) adopt(d); draw(); }
  catch (e) { if (me !== null) $("#main").replaceChildren(h("div", {class: "page"}, h("section", {class: "card"}, h("div", {class: "empty"}, tile("triangle-alert", "bad"), h("h1", {}, e.message), button("Try again", start))))); }
}
document.head.append(h("link", {rel: "icon", href: "data:image/svg+xml,%3Csvg xmlns='http:%2F%2Fwww.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='7' fill='%23166534'/%3E%3Cpath d='M7.5 12.5l3 3 6-7' fill='none' stroke='%23fff' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"}));
addEventListener("hashchange", () => { if ($("#dialog").open) $("#dialog").close(); draw(); });
$("#dialog").addEventListener("click", e => { if (e.target === e.currentTarget) e.currentTarget.close(); });
if (demo) addEventListener("storage", e => {
  const k = e.key === KEEP && kept();
  if (k && !ui.busy && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { state = k.state; draw(); }
});
let roomy = innerWidth > 900;
addEventListener("resize", () => { if (roomy !== innerWidth > 900) { roomy = !roomy; draw(); } });
document.addEventListener("click", e => document.querySelectorAll("details.menu[open]").forEach(d => { if (!d.contains(e.target) || e.target.closest(".item")) d.open = false; }));
if (!demo) setInterval(() => { if (me && !document.hidden && !ui.busy && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) reload(); }, 20000);

// ------------------------------------------------------------------ icons
// Icon outlines from Lucide, ISC License. A string is a path.
const ICONS = {
  "layout-dashboard": [["rect",{"width":"7","height":"9","x":"3","y":"3","rx":"1"}], ["rect",{"width":"7","height":"5","x":"14","y":"3","rx":"1"}], ["rect",{"width":"7","height":"9","x":"14","y":"12","rx":"1"}], ["rect",{"width":"7","height":"5","x":"3","y":"16","rx":"1"}]],
  "inbox": [["polyline",{"points":"22 12 16 12 14 15 10 15 8 12 2 12"}], "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11"],
  "truck": ["M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2", "M15 18H9", "M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14", ["circle",{"cx":"17","cy":"18","r":"2"}], ["circle",{"cx":"7","cy":"18","r":"2"}]],
  "hard-hat": ["M10 10V5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v5", "M14 6a6 6 0 0 1 6 6v3", "M4 15v-3a6 6 0 0 1 6-6", ["rect",{"x":"2","y":"15","width":"20","height":"4","rx":"1"}]],
  "building-2": ["M10 12h4", "M10 8h4", "M14 21v-3a2 2 0 0 0-4 0v3", "M6 10H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2", "M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16"],
  "list-checks": ["M13 5h8", "M13 12h8", "M13 19h8", "m3 17 2 2 4-4", "m3 7 2 2 4-4"],
  "history": ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5", "M12 7v5l4 2"],
  "shield-check": ["M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z", "m9 12 2 2 4-4"],
  "calendar-days": ["M8 2v3", "M16 2v3", ["rect",{"x":"3","y":"3","width":"18","height":"18","rx":"2"}], "M3 9h18", "M8 13h.01", "M12 13h.01", "M16 13h.01", "M8 17h.01", "M12 17h.01", "M16 17h.01"],
  "archive": [["rect",{"width":"20","height":"5","x":"2","y":"3","rx":"1"}], "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8", "M10 12h4"],
  "arrow-right": ["M5 12h14", "m12 5 7 7-7 7"],
  "arrow-left": ["m12 19-7-7 7-7", "M19 12H5"],
  "chevron-down": ["m6 9 6 6 6-6"],
  "chevron-left": ["m15 18-6-6 6-6"],
  "chevron-right": ["m9 18 6-6-6-6"],
  "check": ["M20 6 9 17l-5-5"],
  "x": ["M18 6 6 18", "m6 6 12 12"],
  "circle-alert": [["circle",{"cx":"12","cy":"12","r":"10"}], ["line",{"x1":"12","x2":"12","y1":"8","y2":"12"}], ["line",{"x1":"12","x2":"12.01","y1":"16","y2":"16"}]],
  "circle-check": [["circle",{"cx":"12","cy":"12","r":"10"}], "m16 9-5.5 5.5L8 12"],
  "triangle-alert": ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3", "M12 9v4", "M12 17h.01"],
  "clock": [["circle",{"cx":"12","cy":"12","r":"10"}], "M12 6v6l4 2"],
  "file-text": ["M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z", "M14 2v5a1 1 0 0 0 1 1h5", "M10 9H8", "M16 13H8", "M16 17H8"],
  "file-check": ["M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z", "M14 2v5a1 1 0 0 0 1 1h5", "m9 15 2 2 4-4"],
  "mail": ["m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7", ["rect",{"x":"2","y":"4","width":"20","height":"16","rx":"2"}]],
  "phone-call": ["M13 2a9 9 0 0 1 9 9", "M13 6a5 5 0 0 1 5 5", "M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384"],
  "message-square": ["M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"],
  "download": ["M12 15V3", "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5"],
  "upload": ["M12 3v12", "m17 8-5-5-5 5", "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"],
  "search": ["m21 21-4.34-4.34", ["circle",{"cx":"11","cy":"11","r":"8"}]],
  "zoom-in": [["circle",{"cx":"11","cy":"11","r":"8"}], ["line",{"x1":"21","x2":"16.65","y1":"21","y2":"16.65"}], ["line",{"x1":"11","x2":"11","y1":"8","y2":"14"}], ["line",{"x1":"8","x2":"14","y1":"11","y2":"11"}]],
  "zoom-out": [["circle",{"cx":"11","cy":"11","r":"8"}], ["line",{"x1":"21","x2":"16.65","y1":"21","y2":"16.65"}], ["line",{"x1":"8","x2":"14","y1":"11","y2":"11"}]],
  "plus": ["M5 12h14", "M12 5v14"],
  "pencil": ["M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z", "m15 5 4 4"],
  "trash-2": ["M10 11v6", "M14 11v6", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M3 6h18", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
  "refresh-cw": ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16", "M8 16H3v5"],
  "rotate-ccw": ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  "log-out": ["m16 17 5-5-5-5", "M21 12H9", "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"],
  "users": ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M16 3.128a4 4 0 0 1 0 7.744", "M22 21v-2a4 4 0 0 0-3-3.87", ["circle",{"cx":"9","cy":"7","r":"4"}]],
  "house": ["M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8", "M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  "umbrella": ["M12 13v7a2 2 0 0 0 4 0", "M12 2v2", "M20.992 13a1 1 0 0 0 .97-1.274 10.284 10.284 0 0 0-19.923 0A1 1 0 0 0 3 13z"],
  "shield-off": ["m2 2 20 20", "M5 5a1 1 0 0 0-1 1v7c0 5 3.5 7.5 7.67 8.94a1 1 0 0 0 .67.01c2.35-.82 4.48-1.97 5.9-3.71", "M9.309 3.652A12.3 12.3 0 0 0 11.24 2.28a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1v7a10 10 0 0 1-.08 1.264"],
  "lock": [["rect",{"width":"18","height":"11","x":"3","y":"11","rx":"2","ry":"2"}], "M7 11V7a5 5 0 0 1 10 0v4"],
  "pause": [["rect",{"x":"14","y":"3","width":"5","height":"18","rx":"1"}], ["rect",{"x":"5","y":"3","width":"5","height":"18","rx":"1"}]],
  "play": ["M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"],
  "code": ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  "ellipsis": [["circle",{"cx":"12","cy":"12","r":"1"}], ["circle",{"cx":"19","cy":"12","r":"1"}], ["circle",{"cx":"5","cy":"12","r":"1"}]],
  "repeat": ["m17 2 4 4-4 4", "M3 11v-1a4 4 0 0 1 4-4h14", "m7 22-4-4 4-4", "M21 13v1a4 4 0 0 1-4 4H3"],
  "calendar-check": ["M8 2v3", "M16 2v3", ["rect",{"x":"3","y":"3","width":"18","height":"18","rx":"2"}], "M3 9h18", "m9 15 2 2 4-4"],
  "send": ["M10.03 15.76a3 3 0 0 0-1.8-1.8l-5.71-2.08a1 1 0 0 1 .1-1.8l17-7a1 1 0 0 1 1.3 1.3l-7 17a1 1 0 0 1-1.86-.04z", "M20.7 3.3 9.34 14.66"],
  "key-round": ["M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z", ["circle",{"cx":"16.5","cy":"7.5","r":".5","fill":"currentColor"}]],
  "wand-sparkles": ["m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72", "m14 7 3 3", "M5 6v4", "M19 14v4", "M10 2v2", "M7 8H3", "M21 16h-4", "M11 3H9"]
};
start();
})();
