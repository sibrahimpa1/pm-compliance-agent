/* The desk engine for the browser: a port of pmcompliance/desk.py, function by function.
   tests/test_parity.py runs both over the same scenarios. Change them together. */
(function (root) {
"use strict";
var E = {};
var MONEY = ["gl_occurrence", "gl_aggregate", "auto", "umbrella"];
var KEYS = MONEY.concat(["workers_comp", "additional_insured", "waiver", "license", "w9"]);
var LABEL = {
  gl_occurrence: "General liability, each occurrence", gl_aggregate: "General liability, aggregate",
  auto: "Automobile liability", umbrella: "Umbrella liability", workers_comp: "Workers compensation",
  additional_insured: "Additional insured", waiver: "Waiver of subrogation", license: "Trade licence",
  w9: "W-9"
};
var DOC_LABEL = {
  coi: "Certificate of insurance", w9: "W-9", trade_license: "Trade licence",
  landlord_insurance: "Landlord insurance", management_agreement: "Management agreement",
  direct_deposit: "Direct deposit form", hoa_rules: "HOA rules", unknown: "Unrecognised file"
};
var FIELDS = {
  coi: {name_ok: "flag", effective: "date", expiry: "date", gl_occurrence: "money", gl_aggregate: "money",
    auto: "money", umbrella: "money", workers_comp: "flag", additional_insured: "flag", waiver: "flag"},
  w9: {name_ok: "flag", tin: "flag", signature: "flag"},
  trade_license: {name_ok: "flag", effective: "date", expiry: "date"},
  landlord_insurance: {name_ok: "flag", effective: "date", expiry: "date"},
  management_agreement: {name_ok: "flag", signature: "flag"},
  direct_deposit: {name_ok: "flag", signature: "flag"},
  hoa_rules: {}
};
var ROLES = {viewer: 0, coordinator: 1, manager: 2};
var COMMANDS = {review_doc: 1, reject_doc: 1, reopen_doc: 1, file_reply: 1, dismiss_reply: 1, reopen_reply: 1,
  release: 1, recall: 1, reassign: 1, approve: 1, skip: 1, reopen_draft: 1, snooze: 1, override: 2,
  revoke_override: 2, publish_rules: 2, advance: 1, clear_week: 1};
var SENSITIVE = ["w9", "direct_deposit"];
var MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
E.MONEY = MONEY; E.KEYS = KEYS; E.LABEL = LABEL; E.DOC_LABEL = DOC_LABEL; E.FIELDS = FIELDS;
E.COMMANDS = COMMANDS; E.ROLES = ROLES; E.SENSITIVE = SENSITIVE;

function Refused(code, message) { this.code = code; this.message = message; }
Refused.prototype = Object.create(Error.prototype);
E.Refused = Refused;
function refuse(code, message) { throw new Refused(code, message); }

function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function own(o, k) { return has(o, k) ? o[k] : undefined; }
function copy(o) { return Object.assign({}, o); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
E.clone = clone;
function ends(s, t) { return s.slice(-t.length) === t; }
function inside(list, x) { return list.indexOf(x) >= 0; }
function maxOf(list) { return list.reduce(function (a, b) { return b > a ? b : a; }); }
function minOf(list) { return list.reduce(function (a, b) { return b < a ? b : a; }); }

// ---- tax ids and account numbers, as pii.py
var TIN = [/(?<![\d-])\d{2}-\d{7}(?![\d-])/g, /(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/g,
  /\b(?:TIN|EIN|SSN|ITIN|Tax(?:payer)?\s*ID(?:entification)?(?:\s*(?:number|no\.?))?)\b[^0-9\n]{0,12}(?:\d[ -]?){8}\d(?![\d])/gi];
var ACCOUNT = /(\b(?:account|acct\.?|routing|iban|aba)\s*(?:number|no\.?|#)?\s*[:#]?\s*)(\d[\d -]{3,20}\d)/gi;
function maskDigits(s) {
  var total = (s.match(/\d/g) || []).length, seen = 0;
  return s.replace(/\d/g, function (c) { seen++; return total <= 4 || seen <= total - 4 ? "*" : c; });
}
function mask(text) {
  if (!text) return text;
  TIN.forEach(function (re) { text = text.replace(re, maskDigits); });
  return text.replace(ACCOUNT, function (_, a, b) { return a + maskDigits(b); });
}
E.mask = mask;

// ---- small helpers
function ms(iso) { return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)); }
function addDays(iso, n) { return new Date(ms(iso) + n * 864e5).toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((ms(b) - ms(a)) / 864e5); }
function commas(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
function money(n) {
  if (!n) return "none";
  if (n % 1000000 === 0) return "$" + n / 1000000 + "M";
  if (n % 100000 === 0 && n > 1000000) return "$" + Math.floor(n / 1000000) + "." + n % 1000000 / 100000 + "M";
  if (n % 1000 === 0 && n < 1000000) return "$" + n / 1000 + "K";
  return "$" + commas(n);
}
function niceDate(iso) { return MONTHS[+iso.slice(5, 7) - 1] + " " + (+iso.slice(8, 10)) + ", " + iso.slice(0, 4); }
E.addDays = addDays; E.daysBetween = daysBetween; E.money = money; E.niceDate = niceDate; E.commas = commas;

function byId(rows, key) {
  for (var i = 0; i < rows.length; i++) if (rows[i].id === key) return rows[i];
  return null;
}
function entity(base, id) { return byId(base.vendors, id) || byId(base.owners, id); }
function nameOf(base, id) { var who = entity(base, id); return who ? who.name : id; }
E.byId = byId; E.entity = entity; E.nameOf = nameOf;

// ---- rules
function rulesetFor(state, day) {
  var current = state.rulesets[0];
  state.rulesets.forEach(function (r) {
    if (r.effective_from <= day && r.version >= current.version) current = r;
  });
  return current;
}
function resolve(ruleset, trade, prop, value) {
  var need = {};
  ruleset.rules.forEach(function (rule) {
    var w = rule.when;
    if (w.trades && w.trades.length && !inside(w.trades, trade)) return;
    if (w.property_types && w.property_types.length && (!prop || !inside(w.property_types, prop.type))) return;
    if (w.hoa && (!prop || !prop.hoa)) return;
    if (w.min_value && value < w.min_value) return;
    KEYS.forEach(function (k) {
      var v = rule.require[k];
      if (v && (!need[k] || (inside(MONEY, k) && v > need[k].value))) need[k] = {value: v, rule: rule.id};
    });
  });
  return need;
}
function mergeNeeds(needs) {
  var out = {};
  needs.forEach(function (need) {
    KEYS.forEach(function (k) {
      if (need[k] && (!out[k] || (inside(MONEY, k) && need[k].value > out[k].value))) out[k] = need[k];
    });
  });
  return out;
}
E.rulesetFor = rulesetFor; E.resolve = resolve;

// ---- documents
function effectiveDoc(d, state, entityId) {
  var rv = own(state.docs, d.id), values = copy(d.values), doubts = d.doubts.map(copy), type = d.doc_type;
  if (rv && rv.status === "confirmed") {
    type = rv.doc_type;
    Object.assign(values, rv.values);
    doubts = [];
  } else if (type !== "unknown" && has(FIELDS[type] || {}, "name_ok") && entityId) {
    var verdict = own(d.names, entityId) || "mismatch";
    values.name_ok = verdict === "match";
    if (verdict !== "match" && has(d.raw, "name_ok")) {
      doubts = doubts.filter(function (x) { return x.field !== "name_ok"; });
      doubts.push({field: "name_ok", why: verdict === "review" ? "close" : "different"});
    }
  }
  return {id: d.id, doc_type: type, file: d.file, values: values, doubts: doubts, entity_id: entityId,
    raw: d.raw, review: rv ? rv.status : null};
}
function ownerOf(d, state) {
  if (!d.message_id) return d.entity_id;
  var reply = own(state.replies, d.message_id);
  return reply && reply.status === "filed" ? reply.entity_id : null;
}
function docsOf(base, state, entityId) {
  var out = [];
  base.docs.forEach(function (d) {
    if (ownerOf(d, state) !== entityId) return;
    var seen = effectiveDoc(d, state, entityId);
    if (seen.review !== "rejected") out.push(seen);
  });
  return out;
}
E.docsOf = docsOf; E.effectiveDoc = effectiveDoc; E.ownerOf = ownerOf;

function inForce(d, day) {
  return d.values.expiry && (d.values.effective || "") <= day && day <= d.values.expiry;
}
function uncovered(docs, start, end, judge) {
  var used = [], day = start;
  while (day <= end) {
    var live = docs.filter(function (d) { return inForce(d, day); });
    if (!live.length) return [used, day];
    var fewest = Math.min.apply(null, live.map(function (d) { return judge(d).length; }));
    live = live.filter(function (d) { return judge(d).length === fewest; });
    var latest = maxOf(live.map(function (d) { return d.values.expiry; }));
    live = live.filter(function (d) { return d.values.expiry === latest; });
    used.push(live.reduce(function (a, b) { return b.id < a.id ? b : a; }));
    day = addDays(latest, 1);
  }
  return [used, null];
}
function gap(code, type, o) {
  o = o || {};
  return {code: code, doc_type: type, have: o.have === undefined ? null : o.have,
    need: o.need === undefined ? null : o.need, rule: o.rule || null, doc_id: o.doc ? o.doc.id : null,
    hold: o.hold !== false, fields: o.fields || []};
}
function doubtGap(doc, hold) {
  if (!doc.doubts.length) return [];
  return [gap("unconfirmed", doc.doc_type, {doc: doc, hold: hold,
    fields: doc.doubts.map(function (x) { return x.field; })})];
}
function contentGaps(doc, need, topsUp) {
  var v = doc.values, out = doubtGap(doc);
  var spare = topsUp ? Math.max(0, (v.umbrella || 0) - (need.umbrella ? need.umbrella.value : 0)) : 0;
  MONEY.forEach(function (k) {
    if (!need[k]) return;
    var have = v[k] || 0;
    if (have + (k === "umbrella" ? 0 : spare) < need[k].value)
      out.push(gap(k, "coi", {have: have, need: need[k].value, rule: need[k].rule, doc: doc}));
  });
  ["workers_comp", "additional_insured", "waiver"].forEach(function (k) {
    if (need[k] && !v[k]) out.push(gap(k, "coi", {rule: need[k].rule, doc: doc}));
  });
  return out;
}
function termGaps(prefix, type, docs, start, end, rule, judge) {
  if (!docs.length) return [gap(prefix + "_missing", type, {rule: rule})];
  var walked = uncovered(docs, start, end, judge), day = walked[1], out = [], codes = {};
  walked[0].forEach(function (d) {
    judge(d).forEach(function (g) { if (!codes[g.code]) { codes[g.code] = 1; out.push(g); } });
  });
  if (day === null) return out;
  var dated = docs.filter(function (d) { return d.values.expiry; });
  var before = dated.filter(function (d) { return d.values.expiry < day; });
  var latest = before.length ? maxOf(before.map(function (d) { return d.values.expiry; })) : null;
  if (day > start) out.push(gap(prefix + "_lapses", type, {have: latest, need: end, rule: rule}));
  else if (before.length) {
    var doc = before.filter(function (d) { return d.values.expiry === latest; })
      .reduce(function (a, b) { return b.id < a.id ? b : a; });
    out = out.concat([gap(prefix + "_expired", type, {have: latest, need: start, rule: rule, doc: doc})], doubtGap(doc));
  } else if (dated.length) {
    out.push(gap(prefix + "_later", type, {have: minOf(dated.map(function (d) { return d.values.effective || ""; })),
      need: start, rule: rule}));
  } else {
    var d0 = doubtGap(docs[0]);
    out = out.concat(d0.length ? d0 : [gap(prefix + "_missing", type, {rule: rule})]);
  }
  return out;
}
function ofType(docs, t) { return docs.filter(function (d) { return d.doc_type === t; }); }
function w9Ok(d) { return !d.doubts.length && !!d.values.signature && !!d.values.tin; }
function gapsBetween(docs, need, start, end, topsUp) {
  var out = [];
  if (KEYS.some(function (k) { return k !== "license" && k !== "w9" && need[k]; }))
    out = out.concat(termGaps("coi", "coi", ofType(docs, "coi"), start, end, null,
      function (d) { return contentGaps(d, need, topsUp); }));
  if (need.license)
    out = out.concat(termGaps("license", "trade_license", ofType(docs, "trade_license"), start, end,
      need.license.rule, function (d) { return doubtGap(d); }));
  if (need.w9) {
    var forms = ofType(docs, "w9");
    if (!forms.length) out.push(gap("w9_missing", "w9", {rule: need.w9.rule, hold: false}));
    else if (!forms.some(w9Ok)) {
      var g = doubtGap(forms[0], false);
      out = out.concat(g.length ? g : [gap("w9_incomplete", "w9", {rule: need.w9.rule, doc: forms[0], hold: false})]);
    }
  }
  return out;
}

// ---- jobs
function jobView(base, state, job) {
  var out = copy(job);
  out.vendor_id = own(state.assigned, job.id) || job.vendor_id;
  return out;
}
function openJobs(base, state, today) {
  return base.jobs.filter(function (j) { return !j.done && j.end >= today; })
    .map(function (j) { return jobView(base, state, j); });
}
function decide(base, state, ctx, job, ruleset, vendorId) {
  var rs = ruleset || rulesetFor(state, job.start), vid = vendorId || job.vendor_id;
  var vendor = byId(base.vendors, vid), prop = byId(base.properties, job.property_id);
  if (!vendor) return {state: "held", gaps: [gap("vendor_unknown", "unknown", vid || null)], warnings: [], need: {},
    rules: rs.version, override: null, past_override: null};
  var need = resolve(rs, vendor.trade, prop, job.value);
  var found = gapsBetween(docsOf(base, state, vid), need, job.start, job.end, rs.umbrella_tops_up);
  var gaps = found.filter(function (g) { return g.hold; }), active = null, past = null;
  state.overrides.forEach(function (o) {
    if (o.job_id !== job.id || o.vendor_id !== vid || o.revoked_at) return;
    if (o.expires_at <= ctx.now) past = {id: o.id, why: "expired"};
    else if (gaps.some(function (g) { return !inside(o.codes, g.code); })) past = {id: o.id, why: "new_gap"};
    else active = o.id;
  });
  var st = !gaps.length ? "clear" : active ? "override" : "held";
  return {state: st, gaps: gaps, warnings: found.filter(function (g) { return !g.hold; }), need: need,
    rules: rs.version, override: gaps.length ? active : null, past_override: st === "held" ? past : null};
}
function alternatives(base, state, ctx, job) {
  var current = byId(base.vendors, job.vendor_id);
  return base.vendors.filter(function (v) {
    return (!current || (v.trade === current.trade && v.id !== current.id)) &&
      decide(base, state, ctx, job, null, v.id).state === "clear";
  }).map(function (v) { return v.id; });
}
E.jobView = jobView; E.openJobs = openJobs; E.decide = decide; E.alternatives = alternatives;

// ---- vendors
function codesOf(gaps) { return gaps.map(function (g) { return g.code; }); }
function vendorView(base, state, ctx, vendor) {
  var today = ctx.today, rs = rulesetFor(state, today), docs = docsOf(base, state, vendor.id);
  var standing = resolve(rs, vendor.trade, null, 0);
  var gaps = gapsBetween(docs, standing, today, today, rs.umbrella_tops_up);
  var jobs = openJobs(base, state, today).filter(function (j) { return j.vendor_id === vendor.id; });
  var booked = mergeNeeds([standing].concat(jobs.map(function (j) { return decide(base, state, ctx, j).need; })));
  var full = gapsBetween(docs, booked, today, today, rs.umbrella_tops_up);
  var codes = codesOf(gaps), until = coveredUntil(docs, "coi", today), status;
  if (inside(codes, "coi_missing") || (inside(codes, "coi_expired") && !inside(codes, "unconfirmed"))) status = "paused";
  else if (full.some(function (g) { return g.code !== "unconfirmed"; })) status = "gaps";
  else if (full.length) status = "review";
  else if (until && daysBetween(today, until) <= base.window_days) status = "expiring";
  else status = "ok";
  return {id: vendor.id, status: status, gaps: gaps, need: booked, booked_gaps: full,
    jobs: jobs.map(function (j) { return j.id; }), covered_until: until};
}
function coveredUntil(docs, type, today) {
  var mine = ofType(docs, type), day = today, last = null;
  for (;;) {
    var live = mine.filter(function (d) { return inForce(d, day); }).map(function (d) { return d.values.expiry; });
    if (!live.length) return last;
    last = maxOf(live);
    day = addDays(last, 1);
  }
}
function lapses(base, state, vendorId, today) {
  var terms = docsOf(base, state, vendorId).filter(function (d) {
    return d.doc_type === "coi" && d.values.effective && d.values.expiry;
  }).map(function (d) { return [d.values.effective, d.values.expiry]; }).sort(function (a, b) {
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  if (!terms.length) return [];
  var out = [], end = terms[0][1];
  terms.slice(1).concat([[addDays(today, 1), ""]]).forEach(function (t) {
    if (t[0] > addDays(end, 1) && end < today) {
      var first = addDays(end, 1), last = addDays(t[0], -1);
      out.push({from: first, to: last, days: daysBetween(first, last) + 1, open: t[1] === "",
        jobs: base.jobs.filter(function (j) {
          return jobView(base, state, j).vendor_id === vendorId && j.start <= last && j.end >= first && (j.done || j.start <= today);
        }).map(function (j) { return j.id; })});
    }
    if (t[1] > end) end = t[1];
  });
  return out;
}
E.vendorView = vendorView; E.coveredUntil = coveredUntil; E.lapses = lapses;

// ---- owners
function ownerView(base, state, ctx, owner) {
  var today = ctx.today, docs = docsOf(base, state, owner.id);
  var items = owner.needed.map(function (t) {
    var mine = ofType(docs, t), gaps, insured = t === "landlord_insurance", d = mine[mine.length - 1];
    if (insured) gaps = termGaps(t, t, mine, today, today, null, function (x) { return doubtGap(x); });
    else if (!mine.length) gaps = [gap(t + "_missing", t)];
    else {
      gaps = doubtGap(d);
      if (!gaps.length && has(FIELDS[t], "signature") && !d.values.signature) gaps = [gap(t + "_unsigned", t, {doc: d})];
    }
    return {doc_type: t, gaps: gaps, covered_until: insured ? coveredUntil(docs, t, today) : null, doc_id: d ? d.id : null};
  });
  var all = [].concat.apply([], items.map(function (i) { return i.gaps; }));
  var soon = items.some(function (i) { return i.covered_until && daysBetween(today, i.covered_until) <= base.window_days; });
  return {id: owner.id, items: items, gaps: all,
    status: all.some(function (g) { return g.code !== "unconfirmed"; }) ? "gaps" : all.length ? "review" : soon ? "expiring" : "ok"};
}
E.ownerView = ownerView;

// ---- chase
function askText(g) {
  var code = g.code, name = DOC_LABEL[g.doc_type];
  if (inside(MONEY, code)) return LABEL[code] + " of at least " + money(g.need) + " (the certificate shows " + money(g.have) + ")";
  if (code === "workers_comp") return "Workers compensation cover shown on the certificate";
  if (code === "additional_insured") return "{company} named as additional insured";
  if (code === "waiver") return "Waiver of subrogation in favor of {company}";
  if (ends(code, "_missing")) return name;
  if (ends(code, "_expired")) return name + " renewal (the one on file ended " + niceDate(g.have) + ")";
  if (ends(code, "_lapses")) return name + " renewal (cover ends " + niceDate(g.have) + ", before a booked job is finished)";
  if (ends(code, "_later")) return name + " in force now (the one on file starts later)";
  if (ends(code, "_unsigned") || code === "w9_incomplete") return name + ", completed and signed";
  return name;
}
function gapText(g) {
  var code = g.code, name = DOC_LABEL[g.doc_type] || "";
  if (inside(MONEY, code)) return LABEL[code] + " " + money(g.have) + ", needs " + money(g.need);
  if (code === "workers_comp" || code === "additional_insured" || code === "waiver") return LABEL[code] + " missing";
  if (code === "unconfirmed") return name + " needs review";
  if (code === "vendor_unknown") return g.have ? "Vendor is not active in Buildium" : "No vendor is assigned";
  if (ends(code, "_missing")) return name + " missing";
  if (ends(code, "_expired")) return name + " expired " + niceDate(g.have);
  if (ends(code, "_lapses")) return name + " ends " + niceDate(g.have) + ", during the job";
  if (ends(code, "_later")) return g.have ? name + " starts " + niceDate(g.have) : name + " has no start date";
  if (ends(code, "_unsigned")) return name + " not signed";
  return name + " incomplete";
}
E.gapText = gapText;
function requestsFor(base, state, ctx, entityId) {
  var today = ctx.today, vendor = byId(base.vendors, entityId), who = vendor || byId(base.owners, entityId);
  var docs = docsOf(base, state, entityId), held = [], found, renewable;
  if (vendor) {
    var view = vendorView(base, state, ctx, vendor);
    found = view.gaps.slice();
    openJobs(base, state, today).forEach(function (j) {
      if (j.vendor_id !== entityId) return;
      var d = decide(base, state, ctx, j);
      found = found.concat(d.gaps);
      if (d.state === "held") held.push(j.id);
    });
    renewable = view.need.license ? [["coi", "coi"], ["trade_license", "license"]] : [["coi", "coi"]];
  } else {
    found = ownerView(base, state, ctx, who).gaps;
    renewable = [["landlord_insurance", "landlord_insurance"]];
  }
  var renewals = [];
  renewable.forEach(function (r) {
    var until = coveredUntil(docs, r[0], today);
    if (until && daysBetween(today, until) <= base.window_days) {
      renewals.push({doc_type: r[0], until: until});
      found = found.filter(function (g) { return g.code !== r[1] + "_lapses"; });
    }
  });
  var asks = {}, order = [];
  found.forEach(function (g) {
    if (g.code === "unconfirmed" || g.code === "vendor_unknown") return;
    if (!asks[g.code]) { asks[g.code] = g; order.push(g.code); }
    else if (inside(MONEY, g.code) && g.need > asks[g.code].need) asks[g.code] = g;
  });
  var lines = order.map(function (c) { return askText(asks[c]).split("{company}").join(base.company); })
    .concat(renewals.map(function (r) { return DOC_LABEL[r.doc_type] + " renewal (current one ends " + niceDate(r.until) + ")"; }));
  if (order.length) {
    var since = own(state.seen, entityId) || today;
    return [{id: entityId + "|fix|" + since, kind: "fix", anchor: since, asks: lines, held: held}];
  }
  if (renewals.length) {
    var first = minOf(renewals.map(function (r) { return r.until; }));
    return [{id: entityId + "|renewal|" + first, kind: "renewal", anchor: first, asks: lines, held: held}];
  }
  return [];
}
function sequence(base, state, ctx, request) {
  var policy = base.policy.chase, rows = {}, sent = [], doneTo = -1;
  state.queue.forEach(function (r) {
    if (r.payload.request === request.id && r.status !== "closed") rows[r.payload.step] = r;
  });
  Object.keys(rows).forEach(function (n) {
    var r = rows[n];
    if (inside(["approved", "sending", "sent"], r.status)) sent.push(r.decided_at.slice(0, 10));
    if (r.status !== "pending" && +n > doneTo) doneTo = +n;
  });
  var snoozed = own(state.snoozed, request.id.split("|")[0]);
  var earliest = sent.length ? addDays(maxOf(sent), policy.min_gap_days) : "";
  if (snoozed && snoozed > earliest) earliest = snoozed;
  var due = null, steps = policy[request.kind].map(function (off, n) {
    var on = addDays(request.anchor, off);
    if (n > doneTo) {
      if (earliest > on) on = earliest;
      if (on < ctx.today) on = ctx.today;
      earliest = addDays(on, policy.min_gap_days);
    }
    if (n === doneTo + 1 && on === ctx.today) due = n;
    return {step: n, on: on, status: rows[n] ? rows[n].status : "planned"};
  });
  return {steps: steps, due: due, snoozed: snoozed && snoozed > ctx.today ? snoozed : null};
}
E.requestsFor = requestsFor; E.sequence = sequence;
function message(base, who, request, step) {
  var isVendor = !!byId(base.vendors, who.id), last = step === base.policy.chase[request.kind].length - 1;
  var asks = request.asks.map(function (a) { return "- " + a; }).join("\n");
  var lines = base.jobs.filter(function (j) { return inside(request.held, j.id); }).map(function (j) {
    return "- " + j.title + ", " + byId(base.properties, j.property_id).address + ", " + niceDate(j.start);
  }).join("\n"), body, opening, subject;
  if (last) {
    body = who.name + " has not answered the earlier messages (" + who.email + ").\n\nStill open:\n" + asks;
    if (lines) body += "\n\nJobs on hold:\n" + lines;
    return {kind: "escalation", channel: "internal", recipient: base.policy.escalate_to,
      subject: "Call " + who.name + " about open documents", body: body};
  }
  if (request.kind === "renewal") {
    opening = "Please send the renewal before the date below, so there is no break in cover.";
    subject = "Renewal due " + niceDate(request.anchor);
  } else if (isVendor) {
    opening = "We need the following to keep your file current.";
    subject = "Documents needed for your vendor file";
  } else {
    opening = "We need the following to finish setting up management of your property.";
    subject = "Documents needed for your owner file";
  }
  if (step > 0) subject = (step === 1 ? "Reminder: " : "Final reminder: ") + subject[0].toLowerCase() + subject.slice(1);
  body = "Hello " + who.name + ",\n\n" + opening + "\n\n" + asks;
  if (lines) body += "\n\nThese jobs are on hold until then:\n" + lines;
  body += "\n\nReply to this message with the documents attached.\n\n" + base.company;
  return {kind: request.kind === "renewal" ? "renewal_reminder" : isVendor ? "document_request" : "owner_followup",
    channel: "email", recipient: who.email, subject: subject + " [" + who.ref + "]", body: body};
}
var CHANGE_LABEL = {dispatch_hold: "Do not dispatch", insurance_expiration: "Insurance expiration",
  trade_license_expiration: "Licence expiration"};
function changeText(v) { return !v ? "empty" : isDate(v) ? niceDate(v) : v; }
E.CHANGE_LABEL = CHANGE_LABEL; E.changeText = changeText;
function changes(base, state, ctx, vendor, view) {
  var out = [], paused = view.status === "paused", docs = docsOf(base, state, vendor.id);
  function add(f, c, n, t, r) { out.push({field: f, current: c, "new": n, tier: t, reason: r}); }
  if (paused && !vendor.hold_in_buildium) add("dispatch_hold", "no", "yes", "browser", "No certificate is in force");
  if (!paused && vendor.hold_in_buildium && !view.gaps.some(function (g) { return g.hold; }))
    add("dispatch_hold", "yes", "no", "browser", "Documents are valid again");
  [["coi", "insurance_expiration", vendor.insurance_expiration, "api"],
   ["trade_license", "trade_license_expiration", vendor.license_expiration, "browser"]].forEach(function (x) {
    if (docs.some(function (d) { return d.doc_type === x[0] && d.doubts.length; })) return;
    var until = coveredUntil(docs, x[0], ctx.today);
    if (until && until !== x[2]) add(x[1], x[2], until, x[3], "The document on file says otherwise");
  });
  return out;
}
function awaitingAnswer(base, state, ctx) {
  var out = {};
  openReplies(base, state, ctx).forEach(function (m) {
    var f = matchReply(base, state, ctx, m);
    if ((f.level === "high" || f.level === "medium") && !out[f.entity_id]) out[f.entity_id] = m.id;
  });
  return out;
}
E.awaitingAnswer = awaitingAnswer;
function readsBack(base, row) {
  var v = byId(base.vendors, row.entity_id);
  if (!v) return false;
  var now = {dispatch_hold: v.hold_in_buildium ? "yes" : "no", insurance_expiration: v.insurance_expiration,
    trade_license_expiration: v.license_expiration};
  return now[row.payload.field] === row.payload["new"];
}
function log(state, ctx, actor, event, ref, detail) {
  state.log.push({ts: ctx.now, actor: actor, event: event, entity_id: ref, detail: mask(detail)});
}
function changeKey(state, key) {
  var mine = state.queue.filter(function (r) { return r.idem_key.split("~")[0] === key; }), last = mine[mine.length - 1];
  if (!last) return key;
  return last.status === "verified" || (last.status === "rejected" && last.payload.over) ? key + "~" + (mine.length + 1) : last.idem_key;
}
function sync(base, state, ctx) {
  base.jobs.forEach(function (j) {
    var rel = own(state.released, j.id);
    if (!rel || j.done || rel.vendor_id === jobView(base, state, j).vendor_id) return;
    delete state.released[j.id];
    log(state, ctx, "desk", "recalled", j.id, j.title + ": the vendor was changed in Buildium");
  });
  var wanted = {}, order = [], alive = {}, replied = awaitingAnswer(base, state, ctx);
  function want(key, w) { if (!wanted[key]) order.push(key); wanted[key] = w; }
  state.queue.forEach(function (r) {
    if (r.status !== "approved" || !r.payload.request) return;
    requestsFor(base, state, ctx, r.entity_id).forEach(function (req) {
      if (req.id === r.payload.request && JSON.stringify(req.asks) !== JSON.stringify(r.payload.asks)) {
        r.status = "pending"; r.decided_by = null; r.decided_at = null;
        log(state, ctx, "desk", "draft_changed", r.entity_id, "#" + r.id);
      }
    });
  });
  base.vendors.concat(base.owners).forEach(function (who) {
    var eid = who.id, vendor = byId(base.vendors, eid), reqs = requestsFor(base, state, ctx, eid);
    if (reqs.some(function (r) { return r.kind === "fix"; })) {
      if (!has(state.seen, eid)) state.seen[eid] = ctx.today;
    } else delete state.seen[eid];
    reqs.forEach(function (req) {
      alive[req.id] = 1;
      var due = sequence(base, state, ctx, req).due;
      if (due === null || replied[eid]) return;
      var row = message(base, who, req, due);
      row.payload = {request: req.id, step: due, asks: req.asks};
      row.doc_type = null; row.entity = who;
      want(req.id + "|" + due, row);
    });
    docsOf(base, state, eid).forEach(function (d) {
      if (!d.doubts.length && d.doc_type !== "unknown") return;
      want(eid + "|" + d.doc_type + "|needs_review|" + d.id, {kind: "review_task", channel: "internal",
        recipient: "compliance team", subject: "Review " + DOC_LABEL[d.doc_type] + " for " + who.name,
        body: "Check: " + (d.doubts.map(function (x) { return x.field; }).join(", ") || "document type"),
        payload: {doc_id: d.id}, doc_type: d.doc_type, entity: who});
    });
    if (vendor) changes(base, state, ctx, vendor, vendorView(base, state, ctx, vendor)).forEach(function (c) {
      want(changeKey(state, eid + "|" + c.field + "|" + c["new"]), {kind: "buildium_change", recipient: "Buildium",
        channel: c.tier === "api" ? "buildium_api" : "browser_step",
        subject: CHANGE_LABEL[c.field] + ": " + changeText(c["new"]),
        body: c.reason + ".\nNow: " + changeText(c.current) + "\nNew: " + changeText(c["new"]),
        payload: c, doc_type: null, entity: who});
    });
  });
  var created = [], rows = {};
  state.queue.forEach(function (r) { rows[r.idem_key] = r; });
  state.queue.forEach(function (r) {
    if (r.kind === "buildium_change" && (r.status === "approved" || r.status === "sent") && readsBack(base, r)) {
      r.status = "verified";
      log(state, ctx, "desk", "change_verified", r.entity_id, "#" + r.id + " " + r.subject);
    }
    if (r.kind === "buildium_change" && r.status === "rejected" && !wanted[r.idem_key]) r.payload.over = true;
    if ((r.status !== "pending" && r.status !== "approved") || wanted[r.idem_key]) return;
    if (r.status === "approved" && (!r.payload.request || alive[r.payload.request])) return;
    r.status = "closed";
    log(state, ctx, "desk", "draft_closed", r.entity_id, "#" + r.id + " " + r.subject);
  });
  order.forEach(function (key) {
    var w = wanted[key], who = w.entity, r = rows[key], subject = mask(w.subject), body = mask(w.body);
    if (!r) {
      r = {id: state.queue.reduce(function (a, x) { return Math.max(a, x.id); }, 0) + 1, idem_key: key,
        kind: w.kind, channel: w.channel, entity_id: who.id, entity_name: who.name, doc_type: w.doc_type,
        recipient: w.recipient, subject: subject, body: body, payload: Object.assign({}, w.payload, {source: body}),
        status: "pending", created_at: ctx.now, decided_by: null, decided_at: null, sent_at: null};
      state.queue.push(r);
      created.push(r.id);
      log(state, ctx, "desk", "queued", who.id, "#" + r.id + " " + r.subject);
    } else if (r.status === "closed" || (r.status === "pending" && r.payload.source !== body)) {
      Object.assign(r, {status: "pending", subject: subject, body: body, recipient: w.recipient, decided_by: null,
        decided_at: null, payload: Object.assign({}, w.payload, {source: body})});
    }
  });
  return created;
}
E.sync = sync;

// ---- inbox
var SHARED_MAIL = ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com",
  "aol.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "comcast.net", "att.net", "verizon.net",
  "sbcglobal.net", "gmx.com", "mail.com"];
function openTypes(base, state, ctx, who) {
  var vendor = byId(base.vendors, who.id);
  return (vendor ? vendorView(base, state, ctx, vendor).booked_gaps : ownerView(base, state, ctx, who).gaps)
    .map(function (g) { return g.doc_type; });
}
function matchReply(base, state, ctx, msg) {
  var docs = base.docs.filter(function (d) { return d.message_id === msg.id; });
  var sender = msg.from.toLowerCase(), domain = sender.split("@").pop(), scored = [];
  base.vendors.concat(base.owners).forEach(function (who) {
    var reasons = [], score = 0, email = who.email.toLowerCase();
    if (msg.subject.indexOf(who.ref) >= 0) { score += 50; reasons.push("reference"); }
    if (sender === email) { score += 45; reasons.push("sender"); }
    else if (domain === email.split("@").pop() && !inside(SHARED_MAIL, domain) && byId(base.vendors, who.id)) { score += 15; reasons.push("domain"); }
    var verdicts = docs.map(function (d) { return own(d.names, who.id); });
    if (inside(verdicts, "match")) { score += 25; reasons.push("name"); }
    else if (inside(verdicts, "review")) { score += 10; reasons.push("similar_name"); }
    if (score && docs.some(function (d) { return inside(openTypes(base, state, ctx, who), d.doc_type); })) {
      score += 15; reasons.push("asked_for");
    }
    if (score) scored.push({entity_id: who.id, score: score, reasons: reasons});
  });
  scored.sort(function (a, b) { return b.score - a.score || (a.entity_id < b.entity_id ? -1 : 1); });
  var best = scored[0] || null, lead = best && (scored.length === 1 || best.score - scored[1].score >= 15);
  var level = !best ? "none" : best.score >= 65 && lead ? "high" : best.score >= 40 && lead ? "medium" : "low";
  var warnings = [], who = best ? entity(base, best.entity_id) : null;
  var known = !!who && sender === who.email.toLowerCase();
  if (who && !known) warnings.push("sender_not_on_file");
  if (!known && docs.some(function (d) { return inside(SENSITIVE, d.doc_type); })) warnings.push("verify_by_phone");
  if (docs.some(function (d) { return base.docs.some(function (o) { return o.sha256 === d.sha256 && o.id !== d.id; }); }))
    warnings.push("already_on_file");
  if (inside(warnings, "verify_by_phone") && level !== "none") level = "low";
  return {entity_id: best ? best.entity_id : null, level: level, reasons: best ? best.reasons : [],
    score: best ? best.score : 0, warnings: warnings, others: scored.slice(1, 4).map(function (s) { return s.entity_id; })};
}
function openReplies(base, state, ctx) {
  var day = ctx.now.slice(0, 10), upto = day > ctx.today ? day : ctx.today;
  return base.inbox.filter(function (m) { return !has(state.replies, m.id) && m.received.slice(0, 10) <= upto; });
}
E.matchReply = matchReply; E.openReplies = openReplies;

// ---- what-if
function decisions(base, state, ctx, rulesets) {
  var st = rulesets ? Object.assign({}, state, {rulesets: rulesets}) : state, out = {};
  openJobs(base, st, ctx.today).forEach(function (j) { out[j.id] = decide(base, st, ctx, j); });
  return out;
}
function rulesImpact(base, state, ctx, rules, topsUp, from) {
  var version = Math.max.apply(null, state.rulesets.map(function (r) { return r.version; })) + 1;
  var trial = state.rulesets.concat([{version: version, effective_from: from, rules: rules, umbrella_tops_up: topsUp,
    by: "", at: "", note: ""}]);
  var after = decisions(base, state, ctx, trial), before = decisions(base, state, ctx), jobs = [];
  Object.keys(before).forEach(function (id) {
    var was = codesOf(before[id].gaps), now = codesOf(after[id].gaps);
    if (JSON.stringify(was) !== JSON.stringify(now)) jobs.push({job_id: id, was: before[id].state, now: after[id].state,
      added: after[id].gaps.filter(function (g) { return !inside(was, g.code); }),
      removed: before[id].gaps.filter(function (g) { return !inside(now, g.code); })});
  });
  var day = Object.assign({}, ctx, {today: from > ctx.today ? from : ctx.today}), vendors = [];
  base.vendors.forEach(function (v) {
    var a = codesOf(vendorView(base, state, day, v).gaps);
    var b = vendorView(base, Object.assign({}, state, {rulesets: trial}), day, v).gaps;
    var added = b.filter(function (g) { return !inside(a, g.code); });
    var removed = a.filter(function (c) { return !inside(codesOf(b), c); });
    if (added.length || removed.length) vendors.push({vendor_id: v.id, added: added, removed: removed});
  });
  function ids(f) { return jobs.filter(f).map(function (j) { return j.job_id; }); }
  return {version: version, jobs: jobs, vendors: vendors,
    newly_held: ids(function (j) { return j.was !== "held" && j.now === "held"; }),
    newly_clear: ids(function (j) { return j.was === "held" && j.now !== "held"; })};
}
function preview(base, state, ctx, changed) {
  var trial = copy(state);
  Object.keys(changed).forEach(function (k) { trial[k] = Object.assign({}, state[k], changed[k]); });
  var before = decisions(base, state, ctx), after = decisions(base, trial, ctx);
  function ids(a, b) {
    return Object.keys(before).filter(function (j) { return (a[j].state === "held") && (b[j].state !== "held"); });
  }
  return {clears: ids(before, after), holds: ids(after, before)};
}
E.decisions = decisions; E.rulesImpact = rulesImpact; E.preview = preview;

// ---- clear the week
function heldJobs(base, state, ctx) {
  var found = decisions(base, state, ctx);
  return Object.keys(found).filter(function (j) { return found[j].state === "held" && !has(state.released, j); });
}
function withStep(state, step) {
  var out = copy(state), one = {};
  one[step.id] = step.kind === "file" ? {status: "filed", entity_id: step.entity_id} : step.entity_id;
  var part = step.kind === "file" ? "replies" : "assigned";
  out[part] = Object.assign({}, state[part], one);
  return out;
}
function sure(match) { return inside(["high", "medium"], match.level) && !inside(match.warnings, "verify_by_phone"); }
/* The same plan as desk.plan: replies to file first, then cleared vendors of the same trade. */
function plan(base, state, ctx) {
  var before = heldJobs(base, state, ctx), trial = state, held = before, steps = [], waiting = [], value = {}, jobs = {};
  base.jobs.forEach(function (j) { value[j.id] = j.value; });
  openReplies(base, state, ctx).forEach(function (m) {
    var match = matchReply(base, state, ctx, m);
    if (sure(match)) waiting.push({kind: "file", id: m.id, entity_id: match.entity_id});
  });
  while (waiting.length) {
    var best = null;
    waiting.forEach(function (step) {
      var after = heldJobs(base, withStep(trial, step), ctx);
      var clears = held.filter(function (j) { return !inside(after, j); });
      if (!clears.length || after.some(function (j) { return !inside(held, j); })) return;
      var worth = clears.reduce(function (a, j) { return a + value[j]; }, 0);
      if (!best || clears.length > best.clears.length || (clears.length === best.clears.length && worth > best.worth))
        best = {step: step, clears: clears, after: after, worth: worth};
    });
    if (!best) break;
    waiting = waiting.filter(function (w) { return w !== best.step; });
    steps.push(Object.assign({}, best.step, {clears: best.clears}));
    trial = withStep(trial, best.step); held = best.after;
  }
  openJobs(base, state, ctx.today).forEach(function (j) { jobs[j.id] = j; });
  held.slice().sort(function (a, b) {
    return jobs[a].start < jobs[b].start ? -1 : jobs[a].start > jobs[b].start ? 1 : a < b ? -1 : 1;
  }).forEach(function (id) {
    var job = jobs[id];
    if (!byId(base.vendors, job.vendor_id)) return;
    var booked = openJobs(base, trial, ctx.today).filter(function (j) {
      return j.id !== id && j.start <= job.end && j.end >= job.start;
    });
    var choice = alternatives(base, trial, ctx, job).map(function (v) {
      return [booked.filter(function (j) { return j.vendor_id === v; }).length, v];
    }).sort(function (a, b) { return a[0] - b[0] || (a[1] < b[1] ? -1 : 1); });
    if (!choice.length) return;
    var step = {kind: "assign", id: id, entity_id: choice[0][1], clears: [id], busy: choice[0][0]};
    steps.push(step);
    trial = withStep(trial, step);
  });
  var after = heldJobs(base, trial, ctx);
  return {steps: steps, before: before, after: after, left: after.map(function (id) {
    var docs = decide(base, trial, ctx, jobs[id]).gaps.filter(function (g) { return g.code === "unconfirmed"; })
      .map(function (g) { return g.doc_id; });
    var mail = openReplies(base, trial, ctx).filter(function (m) {
      return matchReply(base, state, ctx, m).entity_id === jobs[id].vendor_id;
    }).map(function (m) { return m.id; });
    return {job_id: id, next: docs.length ? "check" : mail.length ? "read" : "wait", ref: docs.concat(mail)[0] || null};
  })};
}
E.plan = plan;
E.tryPlan = function (base, state, ctx, steps) { return heldJobs(base, steps.reduce(withStep, state), ctx); };

// ---- commands
function text(p, key, most, least) {
  var v = p[key] === undefined ? "" : p[key];
  if (typeof v !== "string" || Array.from(v).length > most) refuse("invalid", key + " is not valid");
  v = mask(v.trim());
  if (Array.from(v).length < (least || 0)) refuse("invalid", key + " needs at least " + least + " characters");
  return v;
}
function isDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  var t = ms(v);
  return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === v && v >= "1990-01-01" && v <= "2100-01-01";
}
function isInt(v, most) { return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= most; }
E.isDate = isDate;
/* An amount as people type it: 0 when empty, null when it cannot be read. */
E.parseAmount = function (typed) {
  var t = String(typed).trim().replace(/^\$\s*/, "").toLowerCase();
  if (!t) return 0;
  var m = /^(\d+|\d{1,3}(?:[, ]\d{3})+)(\.\d+)?\s*([km]?)$/.exec(t);
  if (!m) return null;
  return Math.round(parseFloat(m[1].replace(/[, ]/g, "") + (m[2] || "")) * {"": 1, k: 1000, m: 1000000}[m[3]]);
};
function find(rows, key, what) {
  var row = typeof key === "string" || typeof key === "number" ? byId(rows, key) : null;
  if (!row) refuse("invalid", "Unknown " + what);
  return row;
}
function plain(o) { return !!o && typeof o === "object" && !Array.isArray(o); }
function checkRules(base, rules) {
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > 40) refuse("invalid", "A rule set needs 1 to 40 rules");
  var ids = {};
  return rules.map(function (r) {
    if (!plain(r) || !plain(r.when) || !plain(r.require)) refuse("invalid", "A rule is incomplete");
    if (typeof r.id !== "string" || !/^[a-z0-9_-]{1,24}$/.test(r.id) || has(ids, r.id)) refuse("invalid", "Rule ids must be unique");
    ids[r.id] = 1;
    var label = text(r, "label", 60, 2), when = {}, need = {}, w = r.when;
    [["trades", base.trades], ["property_types", base.property_types]].forEach(function (x) {
      var v = w[x[0]];
      if (!v || (Array.isArray(v) && !v.length)) return;
      if (!Array.isArray(v) || v.some(function (y) { return !inside(x[1], y); })) refuse("invalid", label + ": unknown value in " + x[0]);
      when[x[0]] = v.filter(function (y, i) { return v.indexOf(y) === i; }).sort();
    });
    if (w.hoa) when.hoa = true;
    if (w.min_value) {
      if (!isInt(w.min_value, 100000000)) refuse("invalid", label + ": job value must be a whole amount");
      when.min_value = w.min_value;
    }
    KEYS.forEach(function (k) {
      var v = r.require[k];
      if (!v) return;
      if (inside(MONEY, k) && !isInt(v, 100000000)) refuse("invalid", label + ": " + LABEL[k] + " must be a whole amount");
      need[k] = inside(MONEY, k) ? v : true;
    });
    if (!Object.keys(need).length) refuse("invalid", label + " requires nothing");
    return {id: r.id, label: label, when: when, require: need};
  });
}
E.checkRules = checkRules;
function plusHours(now, hours) {
  var h = +now.slice(11, 13) + hours;
  return addDays(now.slice(0, 10), Math.floor(h / 24)) + "T" + ("0" + h % 24).slice(-2) + now.slice(13);
}

var RUN = {
  doc: function (base, state, ctx, user, name, p, note) {
    var d = find(base.docs, p.doc_id, "document"), eid = ownerOf(d, state), now = ctx.now;
    if (!eid) refuse("invalid", "File the message first");
    var old = own(state.docs, d.id);
    if (name === "reopen_doc") {
      if (!old) refuse("conflict", "Nothing to undo");
      delete state.docs[d.id];
      note("review_undone", eid, d.file);
    } else if (old) refuse("conflict", old.by + " already reviewed this document");
    else if (name === "reject_doc") {
      var reason = text(p, "reason", 300, 3);
      state.docs[d.id] = {status: "rejected", reason: reason, by: user.name, at: now};
      note("document_rejected", eid, d.file + ": " + reason);
    } else {
      if (typeof p.doc_type !== "string" || !has(FIELDS, p.doc_type)) refuse("invalid", "Choose the document type");
      if (!plain(p.values)) refuse("invalid", "Values are missing");
      var values = {}, kinds = FIELDS[p.doc_type];
      Object.keys(kinds).forEach(function (f) {
        var v = p.values[f] === undefined ? null : p.values[f], k = kinds[f];
        if (!(v === null || (k === "date" ? isDate(v) : k === "money" ? isInt(v, 1000000000) : typeof v === "boolean")))
          refuse("invalid", f + " is not valid");
        values[f] = v;
      });
      if (has(values, "expiry") && !values.expiry) refuse("invalid", "Enter the expiry date");
      if (inside(["coi", "landlord_insurance"], p.doc_type) && !values.effective) refuse("invalid", "Enter the start date");
      if (values.effective && values.effective > values.expiry) refuse("invalid", "The policy ends before it starts");
      if (has(values, "name_ok") && !values.name_ok) refuse("invalid", "The name does not match. Ask for a corrected copy instead");
      state.docs[d.id] = {status: "confirmed", doc_type: p.doc_type, values: values, by: user.name, at: now};
      var diff = Object.keys(values).sort().filter(function (f) {
        return f !== "name_ok" && values[f] !== (d.values[f] === undefined ? null : d.values[f]);
      });
      note("document_confirmed", eid, d.file + (diff.length ? "; changed " + diff.join(", ") : ""));
    }
  },
  reply: function (base, state, ctx, user, name, p, note) {
    var m = find(base.inbox, p.message_id, "message"), old = own(state.replies, m.id);
    if (name === "reopen_reply") {
      if (!old) refuse("conflict", "Nothing to undo");
      delete state.replies[m.id];
      base.docs.forEach(function (d) { if (d.message_id === m.id) delete state.docs[d.id]; });
      note("reply_reopened", old.entity_id, m.subject);
    } else if (old) refuse("conflict", old.by + " already handled this message");
    else if (name === "dismiss_reply") {
      state.replies[m.id] = {status: "dismissed", entity_id: null, by: user.name, at: ctx.now};
      note("reply_dismissed", null, m.subject + " from " + m.from);
    } else {
      var target = entity(base, p.entity_id), called = p.phone_verified === true;
      if (!target) refuse("invalid", "Choose who this belongs to");
      if (m.from.toLowerCase() !== target.email.toLowerCase() && !called && base.docs.some(function (d) {
        return d.message_id === m.id && inside(SENSITIVE, d.doc_type);
      })) refuse("invalid", "Call the number on file before accepting tax or bank details from an unknown sender");
      state.replies[m.id] = {status: "filed", entity_id: target.id, by: user.name, at: ctx.now, phone_verified: called};
      note("reply_filed", target.id, m.subject + " from " + m.from + (called ? ", confirmed by phone" : ""));
    }
  },
  release: function (base, state, ctx, user, name, p, note) {
    if (!Array.isArray(p.job_ids) || !p.job_ids.length || p.job_ids.length > 200) refuse("invalid", "Choose at least one job");
    var done = [], refused = [];
    p.job_ids.forEach(function (id) {
      var job = find(base.jobs, id, "job"), view = jobView(base, state, job), d = decide(base, state, ctx, view);
      if (job.done || job.end < ctx.today || has(state.released, id) || d.state === "held") { refused.push(id); return; }
      state.released[id] = {by: user.name, at: ctx.now, vendor_id: view.vendor_id, rules: d.rules, override: d.override};
      done.push(id);
      note("released", id, job.title + " to " + nameOf(base, view.vendor_id) + ", rules v" + d.rules +
        (d.override ? ", under an override" : ""));
    });
    if (!done.length) refuse("conflict", "Nothing was released: every job is on hold or already released");
    return {released: done, refused: refused};
  },
  recall: function (base, state, ctx, user, name, p, note) {
    var job = find(base.jobs, p.job_id, "job");
    if (!has(state.released, job.id)) refuse("conflict", "This job is not released");
    delete state.released[job.id];
    note("recalled", job.id, job.title);
  },
  reassign: function (base, state, ctx, user, name, p, note) {
    var job = find(base.jobs, p.job_id, "job"), view = jobView(base, state, job);
    var target = find(base.vendors, p.vendor_id, "vendor"), current = byId(base.vendors, view.vendor_id);
    if (job.done || has(state.released, job.id)) refuse("conflict", "Recall the job before changing the vendor");
    if (current && target.trade !== current.trade) refuse("invalid", target.name + " does not do this trade");
    if (target.id === job.vendor_id) delete state.assigned[job.id];
    else state.assigned[job.id] = target.id;
    note("reassigned", job.id, job.title + " to " + target.name);
  },
  override: function (base, state, ctx, user, name, p, note) {
    var job = find(base.jobs, p.job_id, "job"), view = jobView(base, state, job), policy = base.policy.override;
    var d = decide(base, state, ctx, view), codes = codesOf(d.gaps);
    if (job.done || d.state !== "held") refuse("conflict", "This job is not on hold");
    if (JSON.stringify(codes.slice().sort()) !== JSON.stringify((Array.isArray(p.codes) ? p.codes.slice() : []).sort()))
      refuse("conflict", "The gaps changed. Check them again");
    var blocked = codes.filter(function (c) { return inside(policy.never, c) || c === "vendor_unknown"; });
    if (blocked.length) refuse("invalid", "This cannot be overridden: " + blocked.join(", "));
    if (typeof p.reason !== "string" || !has(policy.reasons, p.reason)) refuse("invalid", "Choose a reason");
    if (!isInt(p.hours, policy.max_hours) || p.hours < 1) refuse("invalid", "An override lasts 1 to " + policy.max_hours + " hours");
    var why = text(p, "note", 500, policy.min_note), oid = "OV-" + (state.overrides.length + 1);
    state.overrides.push({id: oid, job_id: job.id, vendor_id: view.vendor_id, codes: codes, reason: p.reason, note: why,
      by: user.name, at: ctx.now, expires_at: plusHours(ctx.now, p.hours), revoked_at: null, revoked_by: null});
    note("override", job.id, oid + " for " + p.hours + " h: " + codes.join(", ") + ". " + why);
    return {override: oid};
  },
  revoke_override: function (base, state, ctx, user, name, p, note) {
    var o = find(state.overrides, p.override_id, "override");
    if (o.revoked_at || o.expires_at <= ctx.now) refuse("conflict", "This override has already ended");
    o.revoked_at = ctx.now; o.revoked_by = user.name;
    note("override_revoked", o.job_id, o.id);
  },
  draft: function (base, state, ctx, user, name, p, note) {
    if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > 200) refuse("invalid", "Choose at least one draft");
    p.ids.forEach(function (i) {
      var row = find(state.queue, i, "draft");
      if (!inside(name === "reopen_draft" ? ["approved", "rejected"] : ["pending"], row.status))
        refuse("conflict", "Draft #" + row.id + " is already " + row.status);
      if (name !== "reopen_draft" && row.kind === "review_task") refuse("invalid", "Review the document instead");
      if (name === "reopen_draft") Object.assign(row, {status: "pending", decided_by: null, decided_at: null});
      else {
        if (name === "approve" && p.ids.length === 1 && p.body !== undefined && p.body !== null) row.body = text(p, "body", 5000, 10);
        Object.assign(row, {status: name === "approve" ? "approved" : "rejected", decided_by: user.name, decided_at: ctx.now});
      }
      note({approve: "approved", skip: "skipped", reopen_draft: "draft_reopened"}[name], row.entity_id,
        "#" + row.id + " " + row.subject);
    });
  },
  snooze: function (base, state, ctx, user, name, p, note) {
    var target = entity(base, p.entity_id), most = base.policy.chase.max_snooze_days;
    if (!target) refuse("invalid", "Choose who to pause");
    if (p.until === undefined || p.until === null) {
      delete state.snoozed[target.id];
      note("chase_resumed", target.id, target.name);
    } else if (!isDate(p.until) || daysBetween(ctx.today, p.until) < 1 || daysBetween(ctx.today, p.until) > most)
      refuse("invalid", "Choose a date within " + most + " days");
    else {
      state.snoozed[target.id] = p.until;
      note("chase_paused", target.id, "until " + p.until);
    }
  },
  publish_rules: function (base, state, ctx, user, name, p, note) {
    var latest = Math.max.apply(null, state.rulesets.map(function (r) { return r.version; }));
    if (p.base_version !== latest) refuse("conflict", "Version " + latest + " was published in the meantime");
    var rules = checkRules(base, p.rules);
    if (!isDate(p.effective_from) || p.effective_from < ctx.today) refuse("invalid", "Rules cannot start in the past");
    var why = text(p, "note", 200, 3);
    state.rulesets = state.rulesets.concat([{version: latest + 1, effective_from: p.effective_from, by: user.name,
      at: ctx.now, note: why, umbrella_tops_up: p.umbrella_tops_up !== false, rules: rules}]);
    note("rules_published", "rules", "v" + (latest + 1) + " from " + p.effective_from + ": " + why);
    return {version: latest + 1};
  },
  clear_week: function (base, state, ctx, user, name, p, note) {
    var steps = p.steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > 200 || steps.some(function (s) {
      return !plain(s) || !inside(["file", "assign"], s.kind);
    })) refuse("invalid", "Choose at least one step");
    function moved() { refuse("conflict", "The desk changed in the meantime. Check the plan again"); }
    function of(kind) { return steps.filter(function (s) { return s.kind === kind; }); }
    of("file").forEach(function (s) {
      var m = find(base.inbox, s.id, "message"), match = matchReply(base, state, ctx, m);
      if (has(state.replies, m.id) || !sure(match) || match.entity_id !== s.entity_id) moved();
      state.replies[m.id] = {status: "filed", entity_id: match.entity_id, by: user.name, at: ctx.now, phone_verified: false};
      note("reply_filed", match.entity_id, m.subject + " from " + m.from);
    });
    of("assign").forEach(function (s) {
      var job = find(base.jobs, s.id, "job"), view = jobView(base, state, job), target = find(base.vendors, s.entity_id, "vendor");
      if (job.done || job.end < ctx.today || has(state.released, job.id) || !byId(base.vendors, view.vendor_id) ||
        decide(base, state, ctx, view).state !== "held" || !inside(alternatives(base, state, ctx, view), target.id)) moved();
      if (target.id === job.vendor_id) delete state.assigned[job.id];
      else state.assigned[job.id] = target.id;
      note("reassigned", job.id, job.title + " to " + target.name);
    });
    return {held: heldJobs(base, state, ctx)};
  },
  advance: function (base, state, ctx, user, name, p, note) {
    if (!state.clock) refuse("invalid", "The date can only be moved in the demo");
    if (!isInt(p.days, 60) || p.days < 1) refuse("invalid", "Move by 1 to 60 days");
    state.queue.forEach(function (r) {
      if (r.status === "approved" && r.channel !== "browser_step") { r.status = "sent"; r.sent_at = ctx.now; }
    });
    state.clock = addDays(state.clock, p.days);
    note("clock_moved", null, state.clock);
    ctx.next = {today: state.clock, now: state.clock + ctx.now.slice(10)};
  }
};
["review_doc", "reject_doc", "reopen_doc"].forEach(function (n) { RUN[n] = RUN.doc; });
["file_reply", "dismiss_reply", "reopen_reply"].forEach(function (n) { RUN[n] = RUN.reply; });
["approve", "skip", "reopen_draft"].forEach(function (n) { RUN[n] = RUN.draft; });

/* Runs one command on `state` in place. On Refused the caller drops the state it passed. */
E.apply = function (base, state, ctx, user, name, p) {
  if (!has(COMMANDS, name) || !plain(p)) refuse("invalid", "Unknown action");
  if ((own(ROLES, user.role) || 0) < COMMANDS[name])
    refuse("forbidden", COMMANDS[name] === 2 ? "Only a manager can do this" : "Your role can only view");
  var c = {today: ctx.today, now: ctx.now};
  var result = RUN[name](base, state, c, user, name, p, function (event, ref, detail) {
    log(state, ctx, user.name, event, ref, detail);
  });
  sync(base, state, c.next || ctx);
  return result || {};
};

// ---- audit pack
E.packModel = function (base, state, ctx, propertyId) {
  var prop = find(base.properties, propertyId, "property"), owner = byId(base.owners, prop.owner_id), vendorIds = [];
  var jobs = base.jobs.filter(function (j) { return j.property_id === propertyId; }).map(function (j) {
    var view = jobView(base, state, j), d = decide(base, state, ctx, view), rel = own(state.released, j.id);
    if (!inside(vendorIds, view.vendor_id)) vendorIds.push(view.vendor_id);
    return {id: j.id, title: j.title, vendor_id: view.vendor_id, vendor: nameOf(base, view.vendor_id), start: j.start,
      end: j.end, value: j.value, done: j.done, state: d.state, rules: d.rules, gaps: d.gaps.map(gapText),
      released_by: rel ? rel.by : null, released_at: rel ? rel.at : null};
  });
  var parties = vendorIds.concat(owner ? [owner.id] : []), documents = [];
  parties.forEach(function (eid) {
    docsOf(base, state, eid).forEach(function (d) {
      documents.push({entity_id: eid, entity: nameOf(base, eid), id: d.id, doc_type: d.doc_type, file: d.file,
        sha256: byId(base.docs, d.id).sha256, effective: d.values.effective || null, expiry: d.values.expiry || null,
        review: d.review || (d.doubts.length ? "open" : "checked"),
        included: inside(["coi", "trade_license", "landlord_insurance", "hoa_rules"], d.doc_type)});
    });
  });
  var refs = jobs.map(function (j) { return j.id; }).concat(parties);
  return {property: prop, owner: owner ? owner.name : null, as_of: ctx.today, jobs: jobs,
    overrides: state.overrides.filter(function (o) { return jobs.some(function (j) { return j.id === o.job_id; }); }),
    documents: documents, lapses: [].concat.apply([], vendorIds.map(function (v) {
      return lapses(base, state, v, ctx.today).map(function (x) {
        return Object.assign({}, x, {vendor_id: v, vendor: nameOf(base, v)});
      });
    })), events: state.log.filter(function (e) { return inside(refs, e.entity_id); })};
};
function csvCell(v) {
  var t = v === null || v === undefined ? "" : v === true ? "yes" : v === false ? "no" : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return '"' + t.replace(/"/g, '""') + '"';
}
E.csvCell = csvCell;
function csv(header, rows) {
  return [header].concat(rows).map(function (r) { return r.map(csvCell).join(",") + "\r\n"; }).join("");
}
function esc(v) {
  return (v === null || v === undefined ? "" : String(v)).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function table(header, rows) {
  if (!rows.length) return "<p>None.</p>";
  return "<table><tr>" + header.map(function (h) { return "<th>" + esc(h) + "</th>"; }).join("") + "</tr>" +
    rows.map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + esc(c) + "</td>"; }).join("") + "</tr>"; }).join("") + "</table>";
}
var STATE_LABEL = {clear: "Clear", override: "Override", held: "On hold"};
E.packFiles = function (base, m) {
  var p = m.property;
  function d8(x) { return x ? niceDate(x) : ""; }
  var jobs = m.jobs.map(function (j) {
    return [j.id, j.title, j.vendor, niceDate(j.start), niceDate(j.end), "$" + commas(j.value), j.done ? "Done" : "Booked",
      STATE_LABEL[j.state], j.gaps.join("; "), "v" + j.rules, j.released_by, j.released_at];
  });
  var docs = m.documents.map(function (d) {
    return [d.entity, DOC_LABEL[d.doc_type], d.file, d8(d.effective), d8(d.expiry),
      {confirmed: "Confirmed by a person", checked: "Matched to the page", open: "Not reviewed yet"}[d.review],
      d.included ? "Yes" : "Withheld", d.sha256];
  });
  var overrides = m.overrides.map(function (o) {
    return [o.id, o.job_id, nameOf(base, o.vendor_id), o.codes.join(", "), base.policy.override.reasons[o.reason], o.note,
      o.by, o.at, o.revoked_at || o.expires_at];
  });
  var lapsed = m.lapses.map(function (x) { return [x.vendor, niceDate(x.from), niceDate(x.to), x.days, x.jobs.join(", ")]; });
  var events = m.events.map(function (e) { return [e.ts, e.actor, e.event, e.entity_id, e.detail]; });
  var jobHead = ["Job", "Title", "Vendor", "Start", "End", "Value", "Stage", "Decision", "Gaps", "Rules", "Released by", "Released at"];
  var docHead = ["Party", "Document", "File", "From", "To", "Check", "In pack", "SHA-256"];
  var overHead = ["Override", "Job", "Vendor", "Gaps", "Reason", "Note", "By", "At", "Ended"];
  var lapseHead = ["Vendor", "From", "To", "Days", "Jobs in that time"];
  var html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + esc(p.address) + "</title><style>" +
    "body{font:13px/1.5 'DM Sans',system-ui,sans-serif;color:#16231a;margin:36px;background:#fff}h1{font-size:24px;letter-spacing:-.02em;margin:0}" +
    "h2{font-size:15px;margin:26px 0 10px}p{color:#5b675d}table{border-collapse:separate;border-spacing:0;width:100%;border:1px solid #dfe5da;border-radius:12px}" +
    "th,td{border-bottom:1px solid #e6ebe2;padding:7px 10px;text-align:left;vertical-align:top;" +
    "overflow-wrap:anywhere}tr:last-child td{border-bottom:0}th{color:#5b675d;font-weight:500}@page{size:landscape;margin:12mm}</style></head><body>" +
    "<h1>" + esc(p.address) + "</h1><p>" + esc(base.company) + ". Owner: " + esc(m.owner) + ". As of " + niceDate(m.as_of) +
    ".</p><h2>Jobs</h2>" + table(jobHead, jobs) + "<h2>Overrides</h2>" + table(overHead, overrides) +
    "<h2>Days without cover</h2>" + table(lapseHead, lapsed) + "<h2>Documents</h2>" + table(docHead, docs) + "</body></html>\n";
  return {"index.html": html, "jobs.csv": csv(jobHead, jobs), "documents.csv": csv(docHead, docs),
    "overrides.csv": csv(overHead, overrides), "lapses.csv": csv(lapseHead, lapsed),
    "activity.csv": csv(["Time", "Who", "Event", "Record", "Detail"], events)};
};

if (typeof module !== "undefined" && module.exports) module.exports = E;
else root.Engine = E;
})(typeof self !== "undefined" ? self : this);
