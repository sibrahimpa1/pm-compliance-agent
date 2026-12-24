/* The interface. Everything it decides comes from Engine; text reaches the page only as text nodes. */
(function () {
"use strict";
const E = window.Engine, $ = s => document.querySelector(s);
const block = document.getElementById("data");
const demo = block ? JSON.parse(block.textContent) : null;
const REPO = "https://github.com/sibrahimpa1/pm-compliance-agent";
const KEEP = "compliance-desk-2";
let base, state, ctx, me, csrf = "", version = 0, pages = {}, etag = null;
const ui = {forms: {}, picked: null, only: "", log: "", zoom: false, busy: false, draft: null};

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
const button = (label, onclick, more) => h("button", Object.assign({type: "button", onclick}, more), label);
const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const list = names => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
const day = iso => iso ? E.niceDate(iso) : "";
const shortDay = iso => E.niceDate(iso).replace(/, \d+$/, "");
const WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const weekday = iso => WEEK[new Date(iso + "T00:00:00Z").getUTCDay()];
const stamp = (key, text) => h("span", {class: "stamp " + STATUS[key][0]}, text || STATUS[key][2]);
const STATUS = {ok: ["ok", "●", "In order"], clear: ["ok", "●", "Clear"], override: ["warn", "◆", "Override"],
  held: ["bad", "■", "On hold"], paused: ["bad", "■", "No cover"], gaps: ["bad", "■", "Gaps"],
  review: ["warn", "◆", "To review"], expiring: ["warn", "◆", "Expiring"], released: ["ok", "✓", "Released"]};
function mark(key, text) {
  const [cls, glyph, label] = STATUS[key];
  return h("span", {class: cls + " nowrap"}, h("span", {"aria-hidden": "true"}, glyph + " "), text || label);
}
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
let toastTimer = 0;
function toast(text, undo) {
  clearTimeout(toastTimer);
  const box = h("div", {}, h("span", {}, text), undo && button("Undo", () => { $("#toast").replaceChildren(); undo(); }));
  $("#toast").replaceChildren(box);
  const hide = () => { if (!box.matches(":hover, :focus-within")) $("#toast").replaceChildren(); else toastTimer = setTimeout(hide, 2000); };
  toastTimer = setTimeout(hide, undo ? 9000 : 6000);
}

// ------------------------------------------------------------------ work items
const entityLink = id => {
  const who = E.entity(base, id);
  return who ? h("a", {href: E.byId(base.vendors, id) ? "#vendors/" + id : "#properties/" + (who.property_ids[0] || "")}, who.name) : id;
};
function heldFor(id) {
  return E.openJobs(base, state, ctx.today).filter(j => j.vendor_id === id && E.decide(base, state, ctx, j).state === "held");
}
function soonest(id) {
  const jobs = heldFor(id).map(j => j.start).sort();
  return jobs[0] || "9999";
}
function workItems() {
  const items = [];
  E.openReplies(base, state, ctx.today).forEach(m => {
    const match = E.matchReply(base, state, ctx, m), docs = base.docs.filter(d => d.message_id === m.id);
    const fx = match.entity_id && match.level !== "low" ? E.preview(base, state, ctx, {replies: {[m.id]: {status: "filed", entity_id: match.entity_id}}}) : {clears: []};
    items.push({id: m.id, group: "Replies", title: match.entity_id ? E.nameOf(base, match.entity_id) : m.from,
      sub: docs.length ? docs.map(d => E.DOC_LABEL[d.doc_type]).join(", ") : m.text.replace(/\s+/g, " "),
      tag: match.warnings.includes("verify_by_phone") ? h("span", {class: "bad"}, "Verify") : fx.clears.length ? h("span", {class: "ok"}, "Clears " + fx.clears.length) : null,
      sort: m.received});
  });
  state.queue.filter(r => r.status === "pending").forEach(r => {
    const held = heldFor(r.entity_id), tag = held.length ? h("span", {class: "bad"}, plural(held.length, "job") + " held") : null;
    if (r.kind === "review_task") items.push({id: r.payload.doc_id, group: "Documents to check", title: r.entity_name,
      sub: E.DOC_LABEL[r.doc_type], tag, sort: soonest(r.entity_id)});
    else if (r.kind === "buildium_change") items.push({id: "q" + r.id, group: "Buildium changes", title: r.entity_name, sub: r.subject, tag: null, sort: "" + r.id});
    else items.push({id: "q" + r.id, group: "Messages to approve", title: r.entity_name,
      sub: r.subject.replace(/ \[.*\]$/, ""), tag, sort: soonest(r.entity_id), row: r.id, call: r.kind === "escalation"});
  });
  const order = ["Replies", "Documents to check", "Messages to approve", "Buildium changes"];
  return items.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
}
function approveMany(ids, what) {
  run("approve", {ids}, plural(ids.length, what) + " approved", () => run("reopen_draft", {ids}, "Back in the queue"));
}
function viewWork(id) {
  const items = workItems();
  if (!items.length) return h("div", {class: "empty"}, h("h1", {tabindex: "-1"}, "Nothing is waiting"), h("p", {}, "New replies, documents and drafts appear here."));
  const narrow = matchMedia("(max-width:900px)").matches;
  let current = items.find(i => i.id === id);
  if (!current && !narrow) current = items[ui.at && ui.at < items.length ? ui.at : 0];
  if (current) ui.at = items.indexOf(current);
  const groups = [...new Set(items.map(i => i.group))];
  const nav = h("nav", {class: "pane list", "aria-label": "Work"}, h("h1", {class: "sr", tabindex: "-1"}, "Work"), groups.map(g => {
    const mine = items.filter(i => i.group === g), ids = mine.filter(i => i.row).map(i => i.row);
    return h("section", {}, h("div", {class: "group"}, h("h2", {}, g + " ", h("span", {class: "soft"}, String(mine.length))),
      g === "Messages to approve" && can(1) && ids.length > 1 && button("Approve all", () => approveMany(ids, "message"), {class: "text"})),
    h("ul", {}, mine.map(i => h("li", {}, h("a", {href: "#work/" + i.id, "aria-current": i === current ? "true" : null},
      h("span", {class: "t"}, h("span", {}, i.title), i.tag || h("span", {})), h("span", {class: "s", css: {display: "block"}}, (i.call ? "Call: " : "") + i.sub))))));
  }));
  nav.addEventListener("keydown", e => {
    const step = {ArrowDown: 1, ArrowUp: -1}[e.key], links = [...nav.querySelectorAll("a")], at = links.indexOf(document.activeElement);
    if (step && at >= 0 && links[at + step]) { e.preventDefault(); links[at + step].focus(); }
  });
  const detail = h("section", {class: "pane detail", "aria-label": "Selected item"}, current && back("#work", "Work"), current && workDetail(current.id));
  return h("div", {class: "split" + (id && current ? " has-detail" : "")}, nav, detail);
}
const back = (href, label) => h("a", {class: "back btn", href}, "Back");
function workDetail(id) {
  if (id[0] === "M") return replyDetail(E.byId(base.inbox, id));
  if (id[0] === "D") return docDetail(E.byId(base.docs, id));
  return draftDetail(E.byId(state.queue, +id.slice(1)));
}
const jobNames = ids => list(ids.map(j => { const x = E.byId(base.jobs, j); return x.title + " (" + shortDay(x.start) + ")"; }));
function effect(changed, verb) {
  const fx = E.preview(base, state, ctx, changed), out = [];
  if (fx.clears.length) out.push(h("p", {class: "ok"}, verb + " clears " + jobNames(fx.clears) + "."));
  if (fx.holds.length) out.push(h("p", {class: "bad"}, verb + " puts " + jobNames(fx.holds) + " on hold."));
  if (!out.length) out.push(h("p", {class: "soft"}, "No job changes."));
  return out;
}

// ---- a reply
const REASON = {reference: "reference", sender: "sender", domain: "sender's domain", name: "name on the document",
  similar_name: "similar name", asked_for: "a document we asked for"};
function replyDetail(m) {
  const match = E.matchReply(base, state, ctx, m), docs = base.docs.filter(d => d.message_id === m.id);
  const form = ui.forms[m.id] = ui.forms[m.id] || {to: match.level === "low" ? "" : match.entity_id || "", called: false};
  const people = base.vendors.concat(base.owners), info = h("div", {class: "effect", "aria-live": "polite"});
  const go = button("File", () => {
    run("file_reply", {message_id: m.id, entity_id: form.to, phone_verified: form.called}, "Filed under " + E.nameOf(base, form.to),
      () => run("reopen_reply", {message_id: m.id}, "Back in the queue"), () => { location.hash = "#work"; });
  }, {class: "go"});
  const phone = h("label", {class: "c"}, h("input", {type: "checkbox", checked: form.called, onchange: e => { form.called = e.target.checked; live(); }}),
    h("span", {}, "I called the number on file and they confirmed it"));
  function live() {
    const who = E.entity(base, form.to), sensitive = docs.some(d => E.SENSITIVE.includes(d.doc_type));
    const call = who && sensitive && who.email.toLowerCase() !== m.from.toLowerCase();
    phone.hidden = !call;
    go.disabled = !who || (call && !form.called);
    info.replaceChildren(...(who ? effect({replies: {[m.id]: {status: "filed", entity_id: who.id}}}, "Filing") : []));
  }
  const fr = h("div", {class: "stack"},
    h("dl", {class: "kv"}, h("dt", {}, "From"), h("dd", {}, m.from), h("dt", {}, "Received"), h("dd", {}, day(m.received.slice(0, 10)) + ", " + m.received.slice(11, 16))),
    h("p", {class: "mail"}, m.text),
    match.warnings.includes("verify_by_phone") && h("p", {class: "note b"}, "Tax or bank details from an address that is not on file. Call before accepting."),
    match.warnings.includes("sender_not_on_file") && !match.warnings.includes("verify_by_phone") && h("p", {class: "note w"}, "This sender is not on file for " + E.nameOf(base, match.entity_id) + "."),
    match.warnings.includes("already_on_file") && h("p", {class: "note"}, "The same file is already here."),
    can(1) && [h("label", {class: "f"}, h("span", {}, "Belongs to"), h("select", {onchange: e => { form.to = e.target.value; live(); }},
      h("option", {value: ""}, "Choose"), people.map(w => h("option", {value: w.id, selected: w.id === form.to}, w.name + (w.id === match.entity_id ? " (best match)" : ""))))),
    match.entity_id && h("p", {class: "soft small"}, "Matched by " + list(match.reasons.map(r => REASON[r])) + "."),
    phone, info,
    h("div", {class: "acts"}, go, button("Dismiss", () => run("dismiss_reply", {message_id: m.id}, "Dismissed",
      () => run("reopen_reply", {message_id: m.id}, "Back in the queue"), () => { location.hash = "#work"; })))]);
  live();
  const head = h("header", {}, h("h1", {tabindex: "-1"}, m.subject.replace(/ \[CD-.*\]$/, "")));
  return docs.length ? [head, h("div", {class: "docwork"}, h("div", {class: "stack"}, docs.map(d => viewer(d))), h("div", {class: "stack2"}, fr,
    docs.map(d => Object.keys(d.values).length > 0 && h("div", {}, h("h2", {}, "On the document"), readValues(d)))))] : [head, h("div", {css: {maxWidth: "560px"}}, fr)];
}
function show(kind, v) {
  if (v === null || v === undefined) return h("span", {class: "soft"}, "Not found");
  return kind === "date" ? day(v) : kind === "money" ? "$" + E.commas(v) : v ? "Yes" : h("span", {class: "bad"}, "No");
}
function readValues(d) {
  const kinds = E.FIELDS[d.doc_type] || {};
  return h("dl", {class: "rows"}, Object.keys(kinds).filter(f => f !== "name_ok").map(f =>
    h("div", {onmouseenter: () => point(d.id, f), onmouseleave: () => point(d.id, null)}, h("dt", {class: "soft"}, FIELD[f]), h("dd", {}, show(kinds[f], d.values[f])))));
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
      if (p.withheld || (p.image && secret)) return h("p", {class: "none"}, "Only a manager can open tax and bank forms");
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
  const zoom = button(ui.zoom ? "Fit" : "Zoom", () => { ui.zoom = !ui.zoom; area.classList.toggle("big", ui.zoom); zoom.textContent = ui.zoom ? "Fit" : "Zoom"; }, {class: "text"});
  const open = demo ? demo.files[d.id] && button("Download", () => download(d.file, bytes(demo.files[d.id]), "application/pdf"), {class: "text"})
    : can(1) && !secret && h("a", {class: "btn text", href: "/api/documents/" + d.id + "/file"}, "Download");
  return h("figure", {class: "viewer", "data-doc": d.id}, h("figcaption", {class: "bar"}, h("span", {class: "tab"}, d.file), zoom, open), area);
}
const typeOf = d => { const r = state.docs[d.id]; return r && r.status === "confirmed" ? r.doc_type : d.doc_type; };

// ---- checking a document
function docDetail(d, bare) {
  const eid = E.ownerOf(d, state), rv = state.docs[d.id], who = E.entity(base, eid);
  const seen = E.effectiveDoc(d, state, eid);
  const head = h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, E.DOC_LABEL[seen.doc_type]), eid && !bare && h("p", {}, entityLink(eid))));
  if (!who) return [head, viewer(d)];
  if (rv) {
    const kinds = E.FIELDS[rv.doc_type] || {};
    return [head, h("div", {class: "docwork"}, viewer(d), h("div", {class: "stack"},
      h("p", {}, (rv.status === "confirmed" ? "Confirmed by " : "Rejected by ") + rv.by + ", " + day(rv.at.slice(0, 10))), rv.reason && h("p", {class: "soft"}, rv.reason),
      rv.values && h("dl", {class: "rows"}, Object.keys(kinds).map(f => h("div", {}, h("dt", {class: "soft"}, FIELD[f]), h("dd", {}, show(kinds[f], rv.values[f]))))),
      can(1) && h("div", {class: "acts"}, button("Review again", () => run("reopen_doc", {doc_id: d.id}, "Open for review again")))))];
  }
  const form = ui.forms[d.id] = ui.forms[d.id] || {type: seen.doc_type, values: Object.assign({}, seen.values), reject: false, reason: ""};
  const right = h("div", {}), locked = !can(1);
  const scanned = seen.doubts.some(x => x.why === "scan"), doubt = f => seen.doubts.find(x => x.field === f);
  function body() {
    const kinds = E.FIELDS[form.type] || {}, info = h("div", {class: "effect", "aria-live": "polite"}), error = h("p", {class: "err", role: "alert"});
    const values = () => Object.fromEntries(Object.keys(kinds).map(f => [f, form.values[f] === undefined ? null : form.values[f]]));
    const go = button("Confirm", () => {
      if (kinds.expiry && !form.values.expiry) { error.textContent = "Enter the end date."; const x = right.querySelector('[data-f="expiry"]'); if (x) x.focus(); return; }
      run("review_doc", {doc_id: d.id, doc_type: form.type, values: values()}, E.DOC_LABEL[form.type] + " confirmed", () => run("reopen_doc", {doc_id: d.id}, "Open for review again"),
        () => { delete ui.forms[d.id]; });
    }, {class: "go"});
    function live() {
      error.textContent = kinds.name_ok && form.values.name_ok === false ? "The name does not match. Reject it and ask for a corrected copy." : "";
      go.disabled = form.type === "unknown" || (!!kinds.name_ok && !form.values.name_ok);
      info.replaceChildren(...(go.disabled ? [] : effect({docs: {[d.id]: {status: "confirmed", doc_type: form.type, values: values()}}}, "Confirming")));
    }
    const set = (f, v) => { form.values[f] = v; live(); };
    const rows = Object.keys(kinds).map(f => {
      const v = form.values[f], raw = d.raw[f], dt = doubt(f), id = "f-" + f, on = {onfocus: () => point(d.id, f), "data-f": f, disabled: locked};
      let input;
      if (kinds[f] === "date") input = h("input", Object.assign({type: "date", id, value: v || "", onchange: e => set(f, e.target.value || null)}, on));
      else if (kinds[f] === "money") input = h("input", Object.assign({type: "text", inputmode: "numeric", id, class: "num", value: v ? E.commas(v) : "", placeholder: "None", autocomplete: "off",
        oninput: e => { const n = e.target.value.replace(/[^0-9]/g, "").slice(0, 9); set(f, n ? +n : null); },
        onblur: e => { e.target.value = form.values[f] ? E.commas(form.values[f]) : ""; }}, on));
      else input = h("div", {class: "yn", role: "radiogroup", "aria-labelledby": id}, [["Yes", true], ["No", false]].map(([t, x]) =>
        h("label", {}, h("input", Object.assign({type: "radio", name: id, checked: v === x, onchange: () => set(f, x)}, on)), h("span", {}, t))));
      const odd = dt && !(scanned && dt.why === "scan");
      return h("div", {class: "cell" + (odd ? " odd" : "") + (f === "name_ok" ? " full" : ""), onmouseenter: () => point(d.id, f)},
        kinds[f] === "flag" ? h("span", {class: "cap", id}, FIELD[f]) : h("label", {class: "cap", for: id}, FIELD[f]), input,
        kinds[f] === "flag" && raw && raw.text && h("div", {class: "read"}, raw.text), odd && h("div", {class: "warn small"}, WHY[dt.why] || "Check this"));
    });
    const scanNote = scanned && h("p", {class: "note w", css: {marginBottom: "12px"}}, "Read from a scan. Check each value against the page.");
    const reason = h("input", {type: "text", maxlength: 300, value: form.reason, oninput: e => { form.reason = e.target.value; }});
    right.replaceChildren(scanNote || "",
      h("label", {class: "f", css: {paddingBottom: "12px"}}, h("span", {}, "Document"), h("select", {disabled: locked, onchange: e => { form.type = e.target.value; body(); }},
        form.type === "unknown" && h("option", {value: "unknown"}, "Choose"), Object.keys(E.FIELDS).map(t => h("option", {value: t, selected: t === form.type}, E.DOC_LABEL[t])))),
      rows.length ? h("div", {class: "form"}, rows) : "", h("div", {class: "foot"}, info, error,
      locked ? "" : form.reject ? h("form", {class: "stack", css: {paddingTop: "16px"}, onsubmit: e => {
        e.preventDefault();
        run("reject_doc", {doc_id: d.id, reason: form.reason}, "Document rejected", () => run("reopen_doc", {doc_id: d.id}, "Open for review again"), () => { delete ui.forms[d.id]; });
      }}, h("label", {class: "f"}, h("span", {}, "Why is it rejected?"), reason), h("div", {class: "row"}, h("button", {class: "go"}, "Reject"), button("Cancel", () => { form.reject = false; body(); })))
        : h("div", {class: "acts"}, go, button("Reject", () => { form.reject = true; body(); right.querySelector("form input").focus(); }))));
    live();
  }
  body();
  return [head, h("div", {class: "docwork"}, viewer(d), right)];
}

// ---- a draft
function stepsOf(request, id) {
  const seq = E.sequence(base, state, ctx, request), last = seq.steps.length - 1, unread = E.awaitingAnswer(base, state, ctx)[id];
  const word = {sent: "sent", sending: "sending", approved: "approved", pending: "waiting for you", rejected: "skipped", planned: ""};
  const pauseTo = E.addDays(ctx.today, 7);
  return h("div", {class: "stack"}, h("div", {class: "row", css: {justifyContent: "space-between"}}, h("h2", {}, "Reminders"), can(1) && (seq.snoozed
    ? button("Resume, paused until " + shortDay(seq.snoozed), () => run("snooze", {entity_id: id, until: null}, "Reminders resumed", () => run("snooze", {entity_id: id, until: seq.snoozed}, "Paused again")), {class: "text"})
    : button("Pause for a week", () => run("snooze", {entity_id: id, until: pauseTo}, "Paused until " + shortDay(pauseTo), () => run("snooze", {entity_id: id, until: null}, "Reminders resumed")), {class: "text"}))),
  unread && h("p", {class: "note w"}, "On hold while ", h("a", {href: "#work/" + unread}, "a reply"), " is unread."),
  h("ol", {class: "rows", css: {margin: 0, padding: 0, listStyle: "none"}}, seq.steps.map(s => h("li", {}, h("span", {}, s.step === last ? "Call by " + base.policy.escalate_to : s.step ? "Reminder " + s.step : "First message"),
    h("span", {class: "r " + (s.status === "pending" ? "warn" : "soft")}, (s.status === "planned" ? "" : word[s.status] + ", ") + shortDay(rowDate(request.id, s) || s.on))))));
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
    return [h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, E.CHANGE_LABEL[c.field]), h("p", {}, entityLink(r.entity_id)))),
      h("div", {class: "docwork"}, h("div", {class: "stack"}, h("dl", {class: "rows"},
        [["In Buildium now", E.changeText(c.current)], ["Change to", h("strong", {}, E.changeText(c.new))], ["Reason", c.reason], ["How", CHANNEL[r.channel]]].map(([a, b]) => h("div", {}, h("dt", {class: "soft"}, a), h("dd", {class: "r"}, b)))),
      can(1) && h("div", {class: "acts"}, button("Approve", () => run("approve", {ids: [r.id]}, "Change approved", undo([r.id])), {class: "go"}), skip)), src && viewer(E.byId(base.docs, src.id)))];
  }
  const form = ui.forms["q" + r.id] = ui.forms["q" + r.id] || {body: r.body, from: r.body};
  if (form.from !== r.body) Object.assign(form, {body: r.body, from: r.body});
  const request = E.requestsFor(base, state, ctx, r.entity_id).find(q => q.id === r.payload.request);
  const box = h("textarea", {rows: 16, readonly: !can(1), value: form.body, maxlength: 5000, oninput: e => { form.body = e.target.value; }});
  return [h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, r.subject.replace(/ \[CD-.*\]$/, "")), h("p", {}, entityLink(r.entity_id)))),
    h("div", {class: "docwork"}, h("div", {class: "stack"},
      h("dl", {class: "kv"}, h("dt", {}, r.channel === "email" ? "To" : "For"), h("dd", {}, r.recipient), h("dt", {}, "Subject"), h("dd", {}, r.subject)),
      h("label", {class: "f"}, h("span", {}, r.channel === "email" ? "Message" : "Note"), box),
      can(1) && h("div", {class: "acts"}, button("Approve", () => run("approve", Object.assign({ids: [r.id]}, form.body !== r.body ? {body: form.body} : {}), "Approved", undo([r.id])), {class: "go"}), skip)),
    request && stepsOf(request, r.entity_id))];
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
function jobTable(jobs, current, tick) {
  const days = [...new Set(jobs.map(j => j.start))].sort();
  return h("div", {class: "scroll"}, h("table", {class: "cards"}, h("thead", {}, h("tr", {}, tick && h("th", {}, h("span", {class: "sr"}, "Select")), ["Job", "Vendor", "Property"].map(t => h("th", {scope: "col"}, t)), h("th", {scope: "col", class: "num"}, "Value"), h("th", {scope: "col"}, "Decision"))),
    h("tbody", {}, days.map(d => [h("tr", {class: "day"}, h("th", {colspan: tick ? 6 : 5, scope: "rowgroup"}, weekday(d) + ", " + shortDay(d))), jobs.filter(j => j.start === d).map(j => {
      const v = E.decide(base, state, ctx, j), rel = state.released[j.id], prop = E.byId(base.properties, j.property_id);
      return h("tr", {class: "pick", "aria-selected": j.id === current ? "true" : null},
        tick && h("td", {class: "tick"}, !rel && v.state !== "held" && can(1) ? h("input", {type: "checkbox", "aria-label": "Select " + j.title, checked: ui.picked.has(j.id),
          onchange: e => { ui.picked[e.target.checked ? "add" : "delete"](j.id); tick(); }}) : ""),
        h("td", {}, h("a", {href: "#dispatch/" + j.id}, j.title), j.end !== j.start && h("div", {class: "soft"}, "until " + shortDay(j.end))),
        h("td", {}, E.nameOf(base, j.vendor_id)), h("td", {class: "soft"}, prop.address), h("td", {class: "num"}, "$" + E.commas(j.value)),
        h("td", {}, rel ? mark("released") : mark(v.state), (v.state === "held" ? v.gaps : []).map(g => h("div", {class: rel ? "bad" : "soft"}, E.gapText(g)))));
    })]))));
}
function viewDispatch(id) {
  const jobs = E.openJobs(base, state, ctx.today).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : a.id < b.id ? -1 : 1);
  const free = jobs.filter(j => !state.released[j.id] && E.decide(base, state, ctx, j).state !== "held").map(j => j.id);
  if (!ui.picked) ui.picked = new Set(free);
  [...ui.picked].forEach(j => { if (!free.includes(j)) ui.picked.delete(j); });
  const bulk = button("", () => {
    const ids = [...ui.picked];
    run("release", {job_ids: ids}, r => plural(r.released.length, "job") + " released", async r => { for (const j of r.released) await run("recall", {job_id: j}); toast("Recalled"); });
  }, {class: "go"});
  const tick = () => { bulk.disabled = !ui.picked.size; bulk.textContent = "Release " + (ui.picked.size ? plural(ui.picked.size, "job") : "jobs"); };
  tick();
  const narrow = matchMedia("(max-width:900px)").matches;
  let job = jobs.find(j => j.id === id);
  if (!job && !narrow) job = jobs.find(j => E.decide(base, state, ctx, j).state === "held") || jobs[0];
  const held = jobs.filter(j => !state.released[j.id] && E.decide(base, state, ctx, j).state === "held").length;
  return h("div", {class: "split wide" + (id && job ? " has-detail" : "")}, h("div", {class: "pane page over"}, h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, "Dispatch"),
    h("p", {class: "soft"}, plural(jobs.length, "job") + ", " + held + " on hold")), can(1) && bulk), jobs.length ? jobTable(jobs, job && job.id, tick) : h("p", {class: "empty"}, "No jobs are booked.")),
  h("aside", {class: "pane side", "aria-label": "Selected job"}, job && back("#dispatch", "Dispatch"), job && jobDetail(job)));
}
function jobDetail(j) {
  const v = E.decide(base, state, ctx, j), rel = state.released[j.id], prop = E.byId(base.properties, j.property_id), docs = E.docsOf(base, state, j.vendor_id);
  const rs = state.rulesets.find(r => r.version === v.rules), on = j.start > ctx.today ? j.start : ctx.today;
  const alts = v.state === "held" && !rel ? E.alternatives(base, state, ctx, j) : [];
  const needs = E.KEYS.filter(k => v.need[k]), cover = v.gaps.filter(g => !needs.some(k => codesFor(k).test(g.code)));
  const past = state.overrides.filter(o => o.job_id === j.id);
  const names = c => E.gapText(v.gaps.find(g => g.code === c) || {code: c, doc_type: "coi", have: null, need: 0});
  return h("div", {class: "stack2"},
    h("div", {}, h("h2", {css: {fontSize: "16px", lineHeight: "24px"}}, j.title), h("p", {css: {marginTop: "8px"}}, stamp(rel ? "released" : v.state)),
      h("dl", {class: "kv", css: {marginTop: "12px"}}, [["Job", j.id], ["When", day(j.start) + (j.end !== j.start ? " to " + day(j.end) : "")], ["Vendor", entityLink(j.vendor_id)],
        ["Property", h("a", {href: "#properties/" + prop.id}, prop.address)], ["Value", "$" + E.commas(j.value)], ["Rules", h("a", {href: "#rules"}, "Version " + v.rules)]].map(([a, b]) => [h("dt", {}, a), h("dd", {}, b)]))),
    rel && h("div", {class: "stack"}, v.state === "held" && h("p", {class: "note b"}, "The cover changed after this job was released."),
      h("p", {class: "soft"}, "Released by " + rel.by + ", " + day(rel.at.slice(0, 10)) + (rel.override ? ", under " + rel.override : "")), can(1) && button("Recall", () => run("recall", {job_id: j.id}, "Job recalled", () => run("release", {job_ids: [j.id]}, "Released again")))),
    cover.length > 0 && h("div", {}, h("h2", {}, "Holding this job"), h("ul", {class: "rows"}, cover.map(g => h("li", {}, h("span", {class: "bad"}, E.gapText(g)), g.doc_id && h("a", {href: "#vendors/" + j.vendor_id + "/" + g.doc_id}, "Open"))))),
    h("div", {}, h("h2", {css: {marginBottom: "8px"}}, "Requirements on " + shortDay(on)), h("div", {class: "scroll"}, h("table", {}, h("thead", {}, h("tr", {}, ["Requirement", "Needs", "Has"].map(t => h("th", {scope: "col"}, t)))),
      h("tbody", {}, needs.map(k => {
        const bad = v.gaps.concat(v.warnings).find(g => codesFor(k).test(g.code)), has = haveNow(docs, k, on), rule = rs.rules.find(r => r.id === v.need[k].rule);
        return h("tr", {}, h("td", {}, SHORT[k], h("div", {class: "soft small"}, rule ? rule.label : "")), h("td", {}, E.MONEY.includes(k) ? E.money(v.need[k].value) : "Yes"),
          h("td", {class: bad ? bad.hold ? "bad" : "warn" : has ? "" : "bad"}, has || (E.MONEY.includes(k) ? "None" : "No")));
      }))))),
    alts.length > 0 && can(1) && h("div", {class: "stack"}, h("h2", {}, "Cleared for this job"), alts.map(a => h("div", {class: "row", css: {justifyContent: "space-between"}}, h("a", {href: "#vendors/" + a}, E.nameOf(base, a)),
      button("Assign", () => run("reassign", {job_id: j.id, vendor_id: a}, "Assigned to " + E.nameOf(base, a), () => run("reassign", {job_id: j.id, vendor_id: j.vendor_id}, "Assigned back")))))),
    v.state !== "held" && !rel && can(1) && h("div", {}, button("Release", () => run("release", {job_ids: [j.id]}, "Job released", () => run("recall", {job_id: j.id}, "Recalled")), {class: "go"})),
    v.state === "held" && !rel && overrideForm(j, v),
    past.length > 0 && h("div", {}, h("h2", {}, "Overrides"), h("ul", {class: "rows"}, past.map(o => h("li", {}, h("div", {}, h("div", {}, base.policy.override.reasons[o.reason] + ", " + o.by), h("div", {class: "soft"}, o.note), h("div", {class: "soft small"}, o.codes.map(names).join("; ")),
      h("div", {class: "small " + (v.override === o.id ? "warn" : "soft")}, o.revoked_at ? "Ended by " + o.revoked_by : (o.expires_at <= ctx.now ? "Ended " : "Ends ") + shortDay(o.expires_at.slice(0, 10)) + ", " + o.expires_at.slice(11, 16) + " UTC")),
      v.override === o.id && can(2) && button("End now", () => run("revoke_override", {override_id: o.id}, "Override ended")))))));
}
function overrideForm(j, v) {
  const p = base.policy.override, never = v.gaps.filter(g => p.never.includes(g.code) || g.code === "vendor_unknown");
  if (never.length) return h("p", {class: "note b"}, E.gapText(never[0]) + ". This cannot be overridden.");
  if (!can(2)) return h("p", {class: "soft"}, "A manager can override this hold.");
  const key = "o" + j.id, f = ui.forms[key];
  if (!f) return h("div", {}, button("Override", () => { ui.forms[key] = {reason: "", hours: 24, note: ""}; draw(); const s = $(".side form select"); if (s) s.focus(); }));
  const error = h("p", {class: "err", role: "alert"});
  return h("form", {class: "stack", onsubmit: e => {
    e.preventDefault();
    if (!f.reason) { error.textContent = "Choose a reason."; return; }
    if (f.note.trim().length < p.min_note) { error.textContent = "Say why, in at least " + p.min_note + " characters."; return; }
    run("override", {job_id: j.id, codes: v.gaps.map(g => g.code), reason: f.reason, hours: +f.hours, note: f.note}, "Override recorded for " + f.hours + " hours",
      r => run("revoke_override", {override_id: r.override}, "Override ended"), () => { delete ui.forms[key]; });
  }}, h("h2", {}, "Override"), h("p", {class: "soft"}, "Covers: " + v.gaps.map(E.gapText).join("; ")),
  h("label", {class: "f"}, h("span", {}, "Reason"), h("select", {onchange: e => { f.reason = e.target.value; }}, h("option", {value: ""}, "Choose"), Object.entries(p.reasons).map(([k, t]) => h("option", {value: k, selected: k === f.reason}, t)))),
  h("label", {class: "f"}, h("span", {}, "Ends after"), h("select", {onchange: e => { f.hours = e.target.value; }}, [4, 8, 24, 48, 72].filter(n => n <= p.max_hours).map(n => h("option", {value: n, selected: +f.hours === n}, n + " hours")))),
  h("label", {class: "f"}, h("span", {}, "Note for the audit log"), h("textarea", {rows: 3, maxlength: 500, value: f.note, oninput: e => { f.note = e.target.value; error.textContent = ""; }})), error,
  h("div", {class: "row"}, h("button", {class: "go"}, "Override"), button("Cancel", () => { delete ui.forms[key]; draw(); })));
}

// ------------------------------------------------------------------ vendors
function viewVendors(id, docId) {
  if (id) return viewVendor(id, docId);
  const rows = base.vendors.map(v => ({v, view: E.vendorView(base, state, ctx, v), docs: E.docsOf(base, state, v.id)}));
  const order = ["paused", "gaps", "review", "expiring", "ok"], trades = [...new Set(base.vendors.map(v => v.trade))].sort();
  rows.sort((a, b) => order.indexOf(a.view.status) - order.indexOf(b.view.status) || (a.v.name < b.v.name ? -1 : 1));
  const shown = rows.filter(r => !ui.only || r.v.trade === ui.only);
  const cell = (r, k) => {
    const need = r.view.need[k], gap = r.view.booked_gaps.find(g => codesFor(k).test(g.code)), has = haveNow(r.docs, k, ctx.today);
    if (!need) return h("td", {class: "idle"}, h("span", {"aria-label": "Not required"}, "–"));
    const want = E.MONEY.includes(k) ? E.money(need.value) : "";
    if (gap || !has) return h("td", {class: "gap"}, h("strong", {class: "bad"}, has || (E.MONEY.includes(k) ? "None" : "No")), want && h("div", {class: "soft"}, "of " + want));
    return h("td", {}, has);
  };
  return h("div", {class: "page"}, h("header", {}, h("h1", {tabindex: "-1"}, "Vendors"),
    h("label", {class: "row"}, h("span", {class: "soft"}, "Trade"), h("select", {onchange: e => { ui.only = e.target.value; draw(); }}, h("option", {value: ""}, "All"), trades.map(t => h("option", {value: t, selected: t === ui.only}, cap(t)))))),
  h("div", {class: "scroll", tabindex: "0", role: "region", "aria-label": "Requirements by vendor"}, h("table", {class: "grid"}, h("thead", {}, h("tr", {}, h("th", {scope: "col", class: "stick"}, "Vendor"), h("th", {scope: "col"}, "Status"), h("th", {scope: "col"}, "Covered until"), E.KEYS.map(k => h("th", {scope: "col"}, SHORT[k])), h("th", {scope: "col"}, "Jobs"))),
    h("tbody", {}, shown.map(r => {
      const held = heldFor(r.v.id).length, late = r.view.status === "expiring";
      return h("tr", {class: "pick"}, h("th", {scope: "row", class: "stick"}, h("a", {href: "#vendors/" + r.v.id}, r.v.name), h("div", {class: "soft", css: {fontWeight: 400}}, cap(r.v.trade))), h("td", {}, mark(r.view.status)),
        h("td", {class: r.view.covered_until ? late ? "exp nowrap" : "nowrap" : "gap"}, r.view.covered_until ? day(r.view.covered_until) : h("strong", {class: "bad"}, r.view.status === "review" ? "To review" : "Not covered")), E.KEYS.map(k => cell(r, k)),
        h("td", {class: "nowrap"}, r.view.jobs.length ? String(r.view.jobs.length) : "–", held ? h("div", {class: "bad"}, held + " held") : ""));
    })))));
}
const cap = s => s === "hvac" ? "HVAC" : s[0].toUpperCase() + s.slice(1);
function timeline(id) {
  const docs = E.docsOf(base, state, id).filter(d => d.values.effective && d.values.expiry), jobs = base.jobs.map(j => E.jobView(base, state, j)).filter(j => j.vendor_id === id);
  if (!docs.length) return h("p", {class: "soft"}, "No dated document on file.");
  const from = E.addDays(ctx.today, -400), to = E.addDays(ctx.today, 400), span = E.daysBetween(from, to);
  const x = d => Math.max(0, Math.min(100, E.daysBetween(from, d) / span * 100)) + "%";
  const w = (a, b) => (Math.min(100, E.daysBetween(from, b) / span * 100) - Math.max(0, E.daysBetween(from, a) / span * 100)) + "%";
  const months = [];
  for (let n = 0, y = +from.slice(0, 4), m = +from.slice(5, 7); n < 27; n++) {
    m++; if (m > 12) { m = 1; y++; }
    const d = y + "-" + ("0" + m).slice(-2) + "-01";
    if (d < to && (m - 1) % 6 === 0) months.push(d);
  }
  const lane = (type, label) => {
    const mine = docs.filter(d => d.doc_type === type && d.values.expiry > from);
    return mine.length > 0 && h("div", {class: "lane"}, h("span", {class: "name"}, label), h("div", {},
      mine.map(d => h("a", {class: "bar", href: "#vendors/" + id + "/" + d.id, title: label + ", " + day(d.values.effective) + " to " + day(d.values.expiry), css: {left: x(d.values.effective), width: w(d.values.effective, d.values.expiry), textDecoration: "none"}}, "to " + day(d.values.expiry))),
      type === "coi" && E.lapses(base, state, id, ctx.today).map(l => h("span", {class: "hole", title: plural(l.days, "day") + " without cover", css: {left: x(l.from), width: w(l.from, E.addDays(l.to, 1))}}))));
  };
  return h("div", {class: "line"}, h("div", {class: "scale", "aria-hidden": "true"}, months.map(m => h("span", {class: "month", css: {left: x(m)}}, E.niceDate(m).replace(" 1,", ""))),
    h("span", {class: "now", title: "Today", css: {left: x(ctx.today)}})), lane("coi", "Certificate"), lane("trade_license", "Licence"),
    jobs.length > 0 && h("div", {class: "lane"}, h("span", {class: "name"}, "Jobs"), h("div", {}, jobs.map(j => h("a", {class: "job", href: j.done ? null : "#dispatch/" + j.id, title: j.title + ", " + day(j.start), "aria-label": j.title + ", " + day(j.start), css: {left: x(j.start)}})))));
}
function docRows(id, href) {
  const all = base.docs.filter(d => E.ownerOf(d, state) === id);
  return h("ul", {class: "rows"}, all.map(d => {
    const s = E.effectiveDoc(d, state, id), v = s.values, over = v.expiry && v.expiry < ctx.today;
    return h("li", {}, h("div", {}, h("a", {href: href + "/" + d.id}, E.DOC_LABEL[s.doc_type]), h("div", {class: "soft"}, v.expiry ? (v.effective ? day(v.effective) + " to " : "Until ") + day(v.expiry) : d.file)),
      h("span", {class: "r"}, s.review === "rejected" ? h("span", {class: "bad"}, "Rejected") : s.doubts.length || s.doc_type === "unknown" ? mark("review") : over ? h("span", {class: "soft"}, "Ended") : s.review ? "Confirmed" : ""));
  }));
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
  return [input, button("Add document", () => input.click())];
}
function chaseOf(id) {
  return E.requestsFor(base, state, ctx, id).map(q => h("section", {class: "stack"}, stepsOf(q, id), h("div", {}, h("h3", {}, "Asking for"), h("ul", {}, q.asks.map(a => h("li", {}, a))))));
}
function viewVendor(id, docId) {
  const v = E.byId(base.vendors, id);
  if (!v) return missing("#vendors", "Vendors");
  if (docId) return docPage(docId, "#vendors/" + id, v.name);
  const view = E.vendorView(base, state, ctx, v), jobs = E.openJobs(base, state, ctx.today).filter(j => j.vendor_id === id), gone = E.lapses(base, state, id, ctx.today);
  return h("div", {class: "page stack2"}, h("header", {css: {marginBottom: 0}}, h("div", {}, h("a", {href: "#vendors", class: "small"}, "Vendors"), h("h1", {tabindex: "-1"}, v.name),
    h("p", {class: "row", css: {marginTop: "8px"}}, stamp(view.status), h("span", {class: "soft"},  cap(v.trade) + ", " + v.email))), addFile(id)),
  h("section", {class: "stack"}, h("h2", {}, "Cover"), timeline(id),
    gone.map(l => h("p", {class: l.open ? "bad" : ""}, day(l.from) + (l.open ? " to today" : " to " + day(l.to)) + ": " + plural(l.days, "day") + " without cover" + (l.jobs.length ? ", with " + jobNames(l.jobs) : "") + "."))),
  h("div", {class: "cols"}, h("div", {class: "stack2"},
    h("section", {}, h("h2", {}, "Gaps"), view.booked_gaps.length ? h("ul", {class: "rows"}, view.booked_gaps.map(g => h("li", {}, h("span", {class: g.hold ? "bad" : "warn"}, E.gapText(g)), g.doc_id && h("a", {href: "#vendors/" + id + "/" + g.doc_id}, "Open")))) : h("p", {class: "soft"}, "Nothing is missing.")),
    h("section", {}, h("h2", {}, "Jobs"), jobs.length ? h("ul", {class: "rows"}, jobs.map(j => h("li", {}, h("div", {}, h("a", {href: "#dispatch/" + j.id}, j.title), h("div", {class: "soft"}, shortDay(j.start) + ", " + E.byId(base.properties, j.property_id).address)), state.released[j.id] ? mark("released") : mark(E.decide(base, state, ctx, j).state)))) : h("p", {class: "soft"}, "No open jobs."))),
  h("div", {class: "stack2"}, h("section", {}, h("h2", {}, "Documents"), docRows(id, "#vendors/" + id)), chaseOf(id))));
}
function docPage(docId, href, name) {
  const d = E.byId(base.docs, docId);
  if (!d || !E.ownerOf(d, state)) return missing(href, name);
  return h("div", {class: "page"}, h("p", {}, h("a", {href, class: "small"}, name)), docDetail(d, true));
}
const missing = (href, label) => h("div", {class: "empty"}, h("h1", {tabindex: "-1"}, "Not found"), h("p", {}, h("a", {href}, "Back to " + label)));

// ------------------------------------------------------------------ properties
const OWNER_DOCS = ["w9", "landlord_insurance", "management_agreement", "direct_deposit", "hoa_rules"];
const OWNER_SHORT = {w9: "W-9", landlord_insurance: "Insurance", management_agreement: "Agreement", direct_deposit: "Direct deposit", hoa_rules: "HOA rules"};
function itemState(i) {
  if (i.gaps.length) return i.gaps[0].code === "unconfirmed" ? ["exp", h("span", {class: "warn"}, "To review")] : ["gap", h("strong", {class: "bad"}, /_missing$/.test(i.gaps[0].code) ? "Missing" : /_expired$/.test(i.gaps[0].code) ? "Expired" : /_unsigned$/.test(i.gaps[0].code) ? "Not signed" : "Incomplete")];
  if (i.covered_until) return [E.daysBetween(ctx.today, i.covered_until) <= base.window_days ? "exp" : "", day(i.covered_until)];
  return ["", "On file"];
}
function viewProperties(id, docId) {
  if (id) return viewProperty(id, docId);
  return h("div", {class: "page"}, h("header", {}, h("h1", {tabindex: "-1"}, "Properties")), h("div", {class: "scroll", tabindex: "0", role: "region", "aria-label": "Owner documents by property"}, h("table", {class: "grid"},
    h("thead", {}, h("tr", {}, h("th", {scope: "col", class: "stick"}, "Property"), h("th", {scope: "col"}, "Owner"), OWNER_DOCS.map(t => h("th", {scope: "col"}, OWNER_SHORT[t])), h("th", {scope: "col"}, "Jobs"))),
    h("tbody", {}, base.properties.map(p => {
      const o = E.byId(base.owners, p.owner_id), view = o && E.ownerView(base, state, ctx, o), jobs = E.openJobs(base, state, ctx.today).filter(j => j.property_id === p.id), held = jobs.filter(j => E.decide(base, state, ctx, j).state === "held").length;
      return h("tr", {class: "pick"}, h("th", {scope: "row", class: "stick"}, h("a", {href: "#properties/" + p.id}, p.address), h("div", {class: "soft", css: {fontWeight: 400}}, p.type + (p.units > 1 ? ", " + p.units + " units" : "") + (p.hoa ? ", HOA" : ""))), h("td", {}, o ? o.name : ""),
        OWNER_DOCS.map(t => { const i = view && view.items.find(x => x.doc_type === t); if (!i || (t === "hoa_rules" && !p.hoa)) return h("td", {class: "idle"}, h("span", {"aria-label": "Not required"}, "–")); const [c, x] = itemState(i); return h("td", {class: c}, x); }),
        h("td", {class: "nowrap"}, jobs.length ? String(jobs.length) : "–", held ? h("div", {class: "bad"}, held + " held") : ""));
    })))));
}
function viewProperty(id, docId) {
  const p = E.byId(base.properties, id), o = p && E.byId(base.owners, p.owner_id);
  if (!p) return missing("#properties", "Properties");
  if (docId) return docPage(docId, "#properties/" + id, p.address);
  const view = o && E.ownerView(base, state, ctx, o), all = base.jobs.filter(j => j.property_id === id).map(j => E.jobView(base, state, j)), model = E.packModel(base, state, ctx, id);
  const inPack = model.documents.filter(d => d.included).length;
  return h("div", {class: "page"}, h("header", {}, h("div", {}, h("a", {href: "#properties", class: "small"}, "Properties"), h("h1", {tabindex: "-1"}, p.address),
    h("p", {class: "soft"}, p.type + (p.units > 1 ? ", " + p.units + " units" : "") + (p.hoa ? ", " + (p.hoa_name || "HOA") : "") + (o ? ". Owner: " + o.name : ""))),
  h("div", {class: "row"}, o && addFile(o.id), can(1) && button("Export audit pack", () => exportPack(id), {class: "go"}))),
  h("div", {class: "cols"}, h("div", {class: "stack2"},
    o && h("section", {}, h("h2", {}, "Owner file"), h("ul", {class: "rows"}, view.items.map(i => h("li", {}, i.doc_id ? h("a", {href: "#properties/" + id + "/" + i.doc_id}, E.DOC_LABEL[i.doc_type]) : h("span", {}, E.DOC_LABEL[i.doc_type]), h("span", {class: "r"}, itemState(i)[1]))))),
    h("section", {}, h("h2", {}, "Jobs"), h("ul", {class: "rows"}, all.sort((a, b) => a.start < b.start ? 1 : -1).map(j => h("li", {}, h("div", {}, j.done ? h("span", {}, j.title) : h("a", {href: "#dispatch/" + j.id}, j.title), h("div", {class: "soft"}, shortDay(j.start) + ", " + E.nameOf(base, j.vendor_id))),
      j.done ? h("span", {class: "soft"}, "Done") : state.released[j.id] ? mark("released") : mark(E.decide(base, state, ctx, j).state))))),
    model.lapses.length > 0 && h("section", {}, h("h2", {}, "Days without cover"), h("ul", {class: "rows"}, model.lapses.map(l => h("li", {}, h("div", {}, h("a", {href: "#vendors/" + l.vendor_id}, l.vendor), h("div", {class: "soft"}, day(l.from) + " to " + day(l.to))), h("span", {class: "r"}, plural(l.days, "day"))))))),
  h("div", {class: "stack2"}, h("section", {}, h("h2", {}, "In the audit pack"), h("dl", {class: "rows"}, [["Jobs with decision and rules", all.length], ["Overrides", model.overrides.length], ["Documents", inPack], ["Listed but withheld", model.documents.length - inPack], ["Log entries", model.events.length]].map(([a, b]) => h("div", {}, h("dt", {}, a), h("dd", {}, String(b)))))),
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
  if (!demo) { location.href = "/api/packs/" + id + ".zip"; toast("Audit pack exported"); return; }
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
  const versions = h("section", {}, h("h2", {}, "Versions"), h("ul", {class: "rows"}, state.rulesets.slice().reverse().map(r => h("li", {}, h("div", {}, h("div", {}, "Version " + r.version + (r === live ? ", in force" : r.effective_from > ctx.today ? ", scheduled" : "")), h("div", {class: "soft"}, "From " + day(r.effective_from) + ", " + r.by), h("div", {class: "soft"}, r.note)),
    !ui.draft && (r === chosen ? h("span", {class: "soft"}, "Shown") : button("Show", () => { ui.version = r.version; draw(); }, {class: "text"}))))));
  const head = h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, "Rules"), h("p", {class: "soft"}, ui.draft ? "Draft of version " + (latest.version + 1) : "Version " + chosen.version + ", from " + day(chosen.effective_from))),
    !ui.draft && can(2) && button("Edit rules", () => { ui.draft = {base: latest.version, rules: E.clone(latest.rules), tops: latest.umbrella_tops_up, from: ctx.today > latest.effective_from ? ctx.today : latest.effective_from, note: ""}; draw(); }, {class: "go"}));
  const impact = h("section", {"aria-live": "polite"});
  const table = rulesTable(ui.draft ? ui.draft.rules : chosen.rules, !!ui.draft, () => fillImpact(impact, latest));
  if (!ui.draft) return h("div", {class: "page stack2"}, head, table, h("p", {class: "soft"}, "Where several rules apply, the strictest one counts. " + (chosen.umbrella_tops_up ? "Umbrella cover tops up liability and auto limits." : "Umbrella cover does not top up other limits.")), h("div", {class: "cols"}, versions));
  const d = ui.draft, error = h("p", {class: "err", role: "alert"});
  fillImpact(impact, latest);
  const publish = h("form", {class: "stack", onsubmit: e => {
    e.preventDefault();
    if (d.note.trim().length < 3) { error.textContent = "Say what changed."; return; }
    run("publish_rules", {base_version: d.base, rules: d.rules, umbrella_tops_up: d.tops, effective_from: d.from, note: d.note}, r => "Version " + r.version + " published", null, r => { ui.draft = null; ui.version = r.version; });
  }}, h("h2", {}, "Publish"), h("label", {class: "f"}, h("span", {}, "Applies to jobs starting from"), h("input", {type: "date", value: d.from, min: ctx.today, onchange: e => { d.from = e.target.value; fillImpact(impact, latest); }})),
  h("label", {class: "f"}, h("span", {}, "What changed"), h("input", {type: "text", maxlength: 200, value: d.note, oninput: e => { d.note = e.target.value; }})),
  h("label", {class: "c"}, h("input", {type: "checkbox", checked: d.tops, onchange: e => { d.tops = e.target.checked; fillImpact(impact, latest); }}), h("span", {}, "Umbrella cover tops up liability and auto limits")), error,
  h("div", {class: "row"}, h("button", {class: "go"}, "Publish"), button("Discard", () => { ui.draft = null; draw(); })));
  return h("div", {class: "page stack2"}, head, table, h("div", {}, button("Add rule", () => {
    let n = 1; while (d.rules.some(r => r.id === "rule-" + n)) n++;
    d.rules.push({id: "rule-" + n, label: "New rule", when: {}, require: {gl_occurrence: 1000000}}); draw();
  })), h("div", {class: "cols"}, impact, publish));
}
function fillImpact(el, latest) {
  const d = ui.draft;
  let r;
  try {
    if (!E.isDate(d.from) || d.from < ctx.today) throw new E.Refused("invalid", "Rules cannot start in the past");
    r = E.rulesImpact(base, state, ctx, E.checkRules(base, d.rules), d.tops, d.from);
  } catch (e) { el.replaceChildren(h("h2", {}, "Impact"), h("p", {class: "err"}, e.message + ".")); return; }
  const same = JSON.stringify(d.rules) === JSON.stringify(latest.rules) && d.tops === latest.umbrella_tops_up;
  const part = (title, cls, ids) => ids.length > 0 && h("div", {}, h("h3", {}, title), h("ul", {class: "rows"}, ids.map(id => {
    const j = E.byId(E.openJobs(base, state, ctx.today), id), x = r.jobs.find(y => y.job_id === id);
    return h("li", {}, h("div", {}, h("div", {}, j.title + ", " + shortDay(j.start)), h("div", {class: "soft"}, E.nameOf(base, j.vendor_id))), h("div", {class: "r " + cls}, (x.added.length ? x.added.map(E.gapText) : ["Clear"]).map(t => h("div", {}, t))));
  })));
  el.replaceChildren(h("h2", {}, "Impact"), r.jobs.length || r.vendors.length ? h("div", {class: "stack"}, h("p", {}, plural(r.newly_held.length, "job") + " put on hold, " + r.newly_clear.length + " cleared, " + plural(r.vendors.length, "vendor") + " affected."),
    part("Put on hold", "bad", r.newly_held), part("Cleared", "ok", r.newly_clear),
    r.vendors.length > 0 && h("div", {}, h("h3", {}, "Vendors"), h("ul", {class: "rows"}, r.vendors.map(v => h("li", {}, h("a", {href: "#vendors/" + v.vendor_id}, E.nameOf(base, v.vendor_id)), h("div", {class: "r"}, v.added.map(g => h("div", {class: "bad"}, E.gapText(g))), v.removed.map(c => h("div", {class: "ok"}, "No longer needed: " + (E.LABEL[c] || c.replace(/_/g, " ")))))))))) : h("p", {class: "soft"}, same ? "Nothing changed yet." : "No booked job or vendor is affected."));
}
function whenText(w) {
  const t = [];
  if (w.trades && w.trades.length) t.push(list(w.trades.map(cap)));
  if (w.property_types && w.property_types.length) t.push(list(w.property_types));
  if (w.hoa) t.push("HOA properties");
  if (w.min_value) t.push("jobs from $" + E.commas(w.min_value));
  return t.length ? cap(t.join(", ")) : "Every job";
}
function rulesTable(rules, edit, changed) {
  const amount = (r, k) => h("input", {type: "text", inputmode: "numeric", class: "num", css: {width: "86px"}, "aria-label": r.label + ": " + E.LABEL[k], placeholder: "–", value: r.require[k] ? E.commas(r.require[k]) : "",
    oninput: e => { const n = +e.target.value.replace(/[^0-9]/g, "").slice(0, 9); if (n) r.require[k] = n; else delete r.require[k]; changed(); }, onblur: e => { e.target.value = r.require[k] ? E.commas(r.require[k]) : ""; }});
  const tickbox = (on, label, set) => h("label", {class: "c"}, h("input", {type: "checkbox", checked: on, onchange: e => { set(e.target.checked); changed(); }}), h("span", {}, label));
  const toggle = (w, key, x) => on => { const s = new Set(w[key] || []); s[on ? "add" : "delete"](x); if (s.size) w[key] = [...s].sort(); else delete w[key]; };
  return h("div", {class: "scroll", tabindex: "0", role: "region", "aria-label": "Rules"}, h("table", {class: "grid"}, h("thead", {}, h("tr", {}, h("th", {scope: "col", class: "stick"}, "Rule"), h("th", {scope: "col"}, "Applies to"), E.KEYS.map(k => h("th", {scope: "col"}, SHORT[k])), edit && h("th", {}, h("span", {class: "sr"}, "Remove")))),
    h("tbody", {}, rules.map(r => h("tr", {}, h("th", {scope: "row", class: "stick"}, edit ? h("input", {type: "text", maxlength: 60, "aria-label": "Rule name", css: {width: "128px"}, value: r.label, oninput: e => { r.label = e.target.value; changed(); }}) : r.label),
      h("td", {css: {minWidth: "150px", whiteSpace: "normal"}}, edit ? h("details", {open: ui.opened === r.id, ontoggle: e => { if (e.target.open) ui.opened = r.id; }}, h("summary", {}, whenText(r.when)), h("div", {class: "stack", css: {paddingTop: "8px"}},
        h("div", {}, h("h3", {}, "Trades"), base.trades.map(t => tickbox((r.when.trades || []).includes(t), cap(t), toggle(r.when, "trades", t)))), h("div", {}, h("h3", {}, "Property types"), base.property_types.map(t => tickbox((r.when.property_types || []).includes(t), t, toggle(r.when, "property_types", t)))),
        tickbox(!!r.when.hoa, "Only HOA properties", on => { if (on) r.when.hoa = true; else delete r.when.hoa; }),
        h("label", {class: "f"}, h("span", {}, "Job value from"), h("input", {type: "text", inputmode: "numeric", value: r.when.min_value ? E.commas(r.when.min_value) : "", oninput: e => { const n = +e.target.value.replace(/[^0-9]/g, "").slice(0, 9); if (n) r.when.min_value = n; else delete r.when.min_value; changed(); }})))) : whenText(r.when)),
      E.KEYS.map(k => { const v = r.require[k]; return edit ? h("td", {}, E.MONEY.includes(k) ? amount(r, k) : h("input", {type: "checkbox", "aria-label": r.label + ": " + E.LABEL[k], checked: !!v, onchange: e => { if (e.target.checked) r.require[k] = true; else delete r.require[k]; changed(); }})) : h("td", {class: v ? "" : "idle"}, v ? E.MONEY.includes(k) ? E.money(v) : "Required" : "–"); }),
      edit && h("td", {}, button("Remove", () => { rules.splice(rules.indexOf(r), 1); draw(); }, {class: "text", "aria-label": "Remove " + r.label, disabled: rules.length < 2})))))));
}

// ------------------------------------------------------------------ activity
function refName(id) {
  if (!id) return "";
  const j = E.byId(base.jobs, id), p = E.byId(base.properties, id);
  return j ? h("a", {href: "#dispatch/" + id}, j.title) : p ? h("a", {href: "#properties/" + id}, p.address) : E.entity(base, id) ? entityLink(id) : "";
}
function viewActivity(tab) {
  const changes = tab === "buildium", input = h("input", {type: "search", "aria-label": "Search activity", placeholder: "Search", value: ui.log, oninput: e => { ui.log = e.target.value; ui.more = 0; fill(); }}), box = h("div", {});
  const text = e => [EVENT[e.event] || e.event, e.actor, e.detail, e.entity_id, E.nameOf(base, e.entity_id)].join(" ").toLowerCase();
  function fill() {
    const rows = state.log.slice().reverse().filter(e => !ui.log || text(e).includes(ui.log.toLowerCase())), most = 50 * (1 + (ui.more || 0));
    box.replaceChildren(rows.length ? h("div", {class: "scroll"}, h("table", {class: "cards"}, h("thead", {}, h("tr", {}, ["Time", "Who", "What", "Where", "Detail"].map(t => h("th", {scope: "col"}, t)))), h("tbody", {}, rows.slice(0, most).map(e =>
      h("tr", {}, h("td", {class: "nowrap soft"}, shortDay(e.ts.slice(0, 10)) + ", " + e.ts.slice(11, 16)), h("td", {class: "nowrap"}, cap(e.actor)), h("td", {class: "nowrap"}, EVENT[e.event] || e.event), h("td", {}, refName(e.entity_id)), h("td", {class: "soft", css: {overflowWrap: "anywhere"}}, e.detail)))))) : h("p", {class: "empty"}, "Nothing matches."),
    rows.length > most ? h("p", {css: {paddingTop: "12px"}}, button("Show more", () => { ui.more = (ui.more || 0) + 1; fill(); })) : "");
  }
  const word = {pending: "Waiting for approval", approved: "Approved, to be entered", sending: "Sending", sent: "Sent, not seen yet", verified: "Verified in Buildium", rejected: "Skipped", closed: "No longer needed"};
  const rows = state.queue.filter(r => r.kind === "buildium_change").reverse();
  if (!changes) fill();
  else box.replaceChildren(rows.length ? h("div", {class: "scroll"}, h("table", {class: "cards"}, h("thead", {}, h("tr", {}, ["Vendor", "Field", "From", "To", "How", "Status"].map(t => h("th", {scope: "col"}, t)))), h("tbody", {}, rows.map(r => h("tr", {}, h("td", {}, entityLink(r.entity_id)), h("td", {}, E.CHANGE_LABEL[r.payload.field]), h("td", {class: "soft"}, E.changeText(r.payload.current)), h("td", {}, E.changeText(r.payload.new)), h("td", {class: "soft"}, CHANNEL[r.channel]),
    h("td", {class: {verified: "ok", pending: "warn"}[r.status] || ""}, r.status === "pending" ? h("a", {href: "#work/q" + r.id}, word.pending) : word[r.status])))))) : h("p", {class: "empty"}, "No changes."));
  return h("div", {class: "page"}, h("header", {}, h("div", {}, h("h1", {tabindex: "-1"}, "Activity"), h("p", {class: "row"}, h("a", {href: "#activity", "aria-current": changes ? null : "page"}, "Log"), h("a", {href: "#activity/buildium", "aria-current": changes ? "page" : null}, "Buildium changes"))),
    !changes && h("div", {class: "row"}, input, button("Export CSV", () => download("activity.csv", [["Time", "Who", "Event", "Record", "Detail"]].concat(state.log.map(e => [e.ts, e.actor, e.event, e.entity_id, e.detail])).map(r => r.map(E.csvCell).join(",")).join("\r\n") + "\r\n", "text/csv")))),
  box, base.notes.map(n => h("p", {class: "soft", css: {paddingTop: "12px"}}, cap(n))));
}

// ------------------------------------------------------------------ frame
const VIEWS = {work: ["Work", viewWork], dispatch: ["Dispatch", viewDispatch], vendors: ["Vendors", viewVendors], properties: ["Properties", viewProperties], rules: ["Rules", viewRules], activity: ["Activity", viewActivity]};
const OLD = {"": "work", dashboard: "work", queue: "work", how: "work"};
function route() {
  let [name, a, b] = decodeURIComponent(location.hash.slice(1)).split("/");
  if (name in OLD) { name = OLD[name]; a = b = undefined; }
  if (name === "owners") {
    name = "properties";
    const o = a && base && E.byId(base.owners, a);
    a = o ? o.property_ids[0] : undefined;
  }
  return Object.prototype.hasOwnProperty.call(VIEWS, name) ? [name, a, b] : ["work"];
}
const wide = t => h("span", {class: "wide-only"}, t);
function menu(label, ...kids) {
  const d = h("details", {class: "menu"}, h("summary", {}, label), h("div", {}, kids));
  d.addEventListener("keydown", e => { if (e.key === "Escape") { d.open = false; d.firstChild.focus(); } });
  return d;
}
function header(current) {
  const waiting = workItems().length, held = E.openJobs(base, state, ctx.today).filter(j => !state.released[j.id] && E.decide(base, state, ctx, j).state === "held").length;
  const item = (label, fn, on) => button(label, fn, {class: "item", "aria-pressed": on === undefined ? null : String(on)});
  const move = n => run("advance", {days: n}, r => "It is now " + day(state.clock));
  return [h("a", {class: "brand", href: "#work"}, "Compliance Desk"),
    h("nav", {class: "main", "aria-label": "Main"}, Object.entries(VIEWS).map(([k, [label]]) => h("a", {href: "#" + k, "aria-current": k === current ? "page" : null}, h("span", {}, label, k === "work" && waiting ? h("span", {class: "n"}, String(waiting), h("span", {class: "sr"}, " waiting")) : k === "dispatch" && held ? h("span", {class: "n"}, String(held), h("span", {class: "sr"}, " held")) : null)))),
    h("div", {class: "tools"},
      demo && menu(["Demo", wide(" data")], h("p", {}, "Demo on synthetic data. Not affiliated with Buildium. Nothing is sent."), h("a", {class: "item", href: REPO}, "Source on GitHub"), item("Start over", () => { localStorage.removeItem(KEEP); Object.assign(ui, {forms: {}, picked: null, draft: null, at: 0}); start(); toast("Demo reset"); })),
      state.clock ? menu([shortDay(state.clock), wide(", " + state.clock.slice(0, 4))], can(1) ? [item("Next day", () => move(1)), item("Next week", () => move(7))] : h("p", {}, "Demo date")) : h("span", {class: "soft"}, day(ctx.today)),
      menu([me.name.split(" ")[0], wide(" " + me.name.split(" ").slice(1).join(" "))], demo ? demo.people.map(p => item(p.name + ", " + p.role, () => { me = p; save(); draw(); }, p.name === me.name)) : [h("p", {}, cap(me.role)),
        can(1) && item("Read documents again", async () => { toast("Reading documents"); try { const r = await call("POST", "/api/audit", {}); etag = null; await reload(); toast(plural(r.new, "new draft")); } catch (e) { toast(e.message); } }),
        item("Sign out", async () => { try { await call("POST", "/api/logout", {}); } catch (_) { /* signed out already */ } me = null; etag = null; pages = {}; signIn(); })]))];
}
let shown = "";
function draw() {
  if (!me) return;
  refreshContext();
  const [name, a, b] = route(), here = [name, a, b].join("/"), moved = here !== shown, old = [...document.querySelectorAll(".pane")].map(p => p.scrollTop);
  const focus = document.activeElement && document.activeElement.id && document.activeElement.id !== "main" ? document.activeElement.id : null;
  document.body.className = name === "work" || name === "dispatch" ? "fixed" : "";
  $("#top").replaceChildren(...header(name).filter(Boolean));
  $("#main").replaceChildren(VIEWS[name][1](a, b));
  const title = $("#main h1:not(.sr)") || $("#main h1");
  document.title = (title ? title.textContent + " - " : "") + "Compliance Desk";
  const same = here.split("/")[0] === shown.split("/")[0];
  document.querySelectorAll(".pane").forEach((p, i) => { if (same && old[i] && (!moved || i === 0)) p.scrollTop = old[i]; });
  if (moved) {
    if (shown && !same) scrollTo(0, 0);
    if (shown) {
      const link = name === "work" && $(".list a[aria-current]"), narrow = matchMedia("(max-width:900px)").matches;
      if (link && !narrow) link.focus({preventScroll: false}); else if (title) title.focus({preventScroll: true});
      if (narrow) scrollTo(0, 0);
    }
  } else if (focus && document.getElementById(focus)) document.getElementById(focus).focus();
  else if (document.activeElement === document.body) $("#main").focus({preventScroll: true});
  shown = here;
}
function signIn() {
  document.body.className = "";
  $("#top").replaceChildren(h("span", {class: "brand"}, "Compliance Desk"));
  const error = h("p", {class: "err", role: "alert"}), email = h("input", {type: "email", autocomplete: "username", required: true}), pass = h("input", {type: "password", autocomplete: "current-password", required: true});
  $("#main").replaceChildren(h("form", {class: "sign stack", onsubmit: async e => {
    e.preventDefault();
    try { await call("POST", "/api/login", {email: email.value, password: pass.value}); await start(); } catch (x) { error.textContent = x.message + "."; pass.value = ""; pass.focus(); }
  }}, h("h1", {}, "Sign in"), h("label", {class: "f"}, h("span", {}, "Email"), email), h("label", {class: "f"}, h("span", {}, "Password"), pass), error, h("button", {class: "go"}, "Sign in")));
  email.focus();
}
async function start() {
  if (demo) {
    base = demo.base; pages = demo.pages; state = E.clone(demo.state); me = demo.people[0];
    try {
      const kept = JSON.parse(localStorage.getItem(KEEP) || "null");
      if (kept && kept.key === demo.key) { state = kept.state; me = demo.people.find(p => p.role === kept.role) || me; }
    } catch (_) { /* start fresh */ }
    draw();
    return;
  }
  $("#main").replaceChildren(h("p", {class: "empty"}, "Loading"));
  try { const d = await call("GET", "/api/state"); if (d) adopt(d); draw(); }
  catch (e) { if (me !== null) $("#main").replaceChildren(h("div", {class: "empty"}, h("p", {}, e.message), button("Try again", start))); }
}
document.head.append(h("link", {rel: "icon", href: "data:image/svg+xml,%3Csvg xmlns='http:%2F%2Fwww.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%23394740'/%3E%3Cpath d='M4 8.5l2.5 2.5L12 5.5' fill='none' stroke='%23ffe27a' stroke-width='2'/%3E%3C/svg%3E"}));
addEventListener("hashchange", draw);
let roomy = innerWidth > 900;
addEventListener("resize", () => { if (roomy !== innerWidth > 900) { roomy = !roomy; draw(); } });
document.addEventListener("click", e => document.querySelectorAll("details.menu[open]").forEach(d => { if (!d.contains(e.target) || e.target.closest(".item")) d.open = false; }));
if (!demo) setInterval(() => { if (me && !document.hidden && !ui.busy && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) reload(); }, 20000);
start();
})();
