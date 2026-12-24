// Runs a scenario from stdin through the browser engine and prints what tests/test_parity.py compares.
const E = require("../pmcompliance/web/engine.js");
let text = "";
process.stdin.on("data", c => { text += c; }).on("end", () => {
  const job = JSON.parse(text), base = job.base;
  let state = job.state;
  const out = [];
  for (const s of job.steps) {
    const now = state.clock + "T10:00:00Z", ctx = {today: state.clock, now: s.now ? state.clock + s.now : now};
    const next = E.clone(state);
    const r = {};
    try { r.result = E.apply(base, next, ctx, s.user, s.name, s.payload); state = next; }
    catch (e) { if (!(e instanceof E.Refused)) throw e; r.refused = [e.code, e.message]; }
    r.state = E.clone(state);
    out.push(r);
  }
  const ctx = {today: state.clock, now: state.clock + "T10:00:00Z"};
  const views = {
    vendors: base.vendors.map(v => E.vendorView(base, state, ctx, v)),
    lapses: base.vendors.map(v => E.lapses(base, state, v.id, ctx.today)),
    owners: base.owners.map(o => E.ownerView(base, state, ctx, o)),
    decisions: E.decisions(base, state, ctx),
    alternatives: E.openJobs(base, state, ctx.today).map(j => E.alternatives(base, state, ctx, j)),
    matches: base.inbox.map(m => E.matchReply(base, state, ctx, m)),
    sequences: base.vendors.concat(base.owners).map(w => E.requestsFor(base, state, ctx, w.id).map(q => [q, E.sequence(base, state, ctx, q)])),
    packs: base.properties.map(p => E.packFiles(base, E.packModel(base, state, ctx, p.id))),
    impacts: job.impacts.map(i => E.rulesImpact(base, state, ctx, i.rules, i.tops_up, i.from)),
    previews: base.inbox.map(m => E.preview(base, state, ctx, {replies: {[m.id]: {status: "filed", entity_id: E.matchReply(base, state, ctx, m).entity_id}}})),
    plan: E.plan(base, state, ctx), tried: E.tryPlan(base, state, ctx, E.plan(base, state, ctx).steps.slice(1)),
    masks: job.masks.map(E.mask), cells: job.cells.map(E.csvCell), money: job.money.map(E.money)
  };
  process.stdout.write(JSON.stringify({steps: out, views}));
});
