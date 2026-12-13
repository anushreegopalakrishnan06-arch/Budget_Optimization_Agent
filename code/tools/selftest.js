'use strict';

/**
 * Development self-test.
 *
 * The sample pack has 37 worked plans. They are disjoint from the scored 500
 * and are used only here, to prove that the evidence and allocation engines
 * reproduce the published arithmetic. Nothing in lib/ or main.js reads them.
 *
 * Also runs the whole scored set through the row builder and checks that each
 * record parses and reconciles.
 */

const path = require('node:path');
const { resolvePaths, loadAll } = require('../lib/data');
const { candidatesFor, metricRecord, num, round2 } = require('../lib/metrics');
const { summarizeQuestion } = require('../lib/questions');
const { allocate } = require('../lib/allocate');
const { buildRow } = require('../lib/build');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed += 1;
}

function keyOf(metric) {
  return `${metric.ad_variant_id}|${metric.scope && metric.scope.scope_id}`;
}

function main() {
  const root = path.resolve(__dirname, '..', '..');
  const ds = loadAll(resolvePaths({ root }));
  const expected = new Map(ds.sampleOutputs.map((row) => [row.case_id, row]));

  let allocationMatches = 0;
  let metricPairMismatches = 0;
  let valueMismatches = 0;
  let statusMismatches = 0;
  let countPresenceDiffs = 0;
  const allocationFailures = [];

  for (const req of ds.sampleRequests) {
    const fam = summarizeQuestion(req);
    const plan = allocate(ds, req, candidatesFor(ds, req), fam);
    const want = expected.get(req.case_id);
    const gotAlloc = plan.allocations.map((a) => `${a.adId}@${a.scopeId}:${a.amount}`).sort().join('|');
    const wantAlloc = JSON.parse(want.allocations_json)
      .map((a) => `${a.ad_variant_id}@${a.scope.scope_id}:${a.allocation_usd}`)
      .sort()
      .join('|');
    const budgetOk = round2(plan.unallocated) === round2(Number(want.unallocated_budget_usd));
    if (gotAlloc === wantAlloc && budgetOk) allocationMatches += 1;
    else allocationFailures.push(`${req.case_id} got ${gotAlloc} (${plan.unallocated}) want ${wantAlloc} (${want.unallocated_budget_usd})`);

    const gotMetrics = candidatesFor(ds, req).map((c) => metricRecord(c, req));
    const wantMetrics = JSON.parse(want.decision_metrics_json);
    const gotMap = new Map(gotMetrics.map((m) => [keyOf(m), m]));
    const wantMap = new Map(wantMetrics.map((m) => [keyOf(m), m]));
    for (const key of wantMap.keys()) if (!gotMap.has(key)) metricPairMismatches += 1;
    for (const key of gotMap.keys()) if (!wantMap.has(key)) metricPairMismatches += 1;
    for (const [key, wantMetric] of wantMap) {
      const gotMetric = gotMap.get(key);
      if (!gotMetric) continue;
      if ((gotMetric.spend_usd !== undefined) !== (wantMetric.spend_usd !== undefined)) countPresenceDiffs += 1;
      const pairs = [
        [gotMetric.primary.value, wantMetric.primary.value],
        [gotMetric.secondary.value, wantMetric.secondary.value],
      ];
      for (const [got, wanted] of pairs) {
        if ((got === null) !== (wanted === null) || (got !== null && Math.abs(got - wanted) > 0.011)) valueMismatches += 1;
      }
      if (gotMetric.primary.status !== wantMetric.primary.status) statusMismatches += 1;
      if (gotMetric.secondary.status !== wantMetric.secondary.status) statusMismatches += 1;
      if (gotMetric.secondary.meets_limit !== wantMetric.secondary.meets_limit) valueMismatches += 1;
    }
  }

  check('sample allocations and unallocated budget match 37/37', allocationMatches === 37, `${allocationMatches}/37`);
  for (const failure of allocationFailures) console.log(`      ${failure}`);
  check('sample metric pairs have no missing or extra rows', metricPairMismatches === 0, `${metricPairMismatches} diffs`);
  check('sample primary/secondary values and limit checks match', valueMismatches === 0, `${valueMismatches} diffs`);
  check('sample metric statuses match', statusMismatches === 0, `${statusMismatches} diffs`);
  check('sample spend/count presence matches except the compressed case_01 example', countPresenceDiffs <= 4, `${countPresenceDiffs} diffs`);

  // Whole scored set: every row must parse and reconcile.
  let built = 0;
  let parseFailures = 0;
  let budgetFailures = 0;
  const families = {};
  for (const req of ds.requests) {
    let row;
    try {
      row = buildRow(ds, req, { notes: null }).record;
    } catch (error) {
      parseFailures += 1;
      console.log(`      build error ${req.case_id}: ${error.message}`);
      continue;
    }
    families[summarizeQuestion(req).family] = (families[summarizeQuestion(req).family] || 0) + 1;
    built += 1;
    try {
      const allocations = JSON.parse(row.allocations_json);
      JSON.parse(row.decision_metrics_json);
      JSON.parse(row.creative_recommendations_json);
      JSON.parse(row.comparisons_json);
      JSON.parse(row.evidence_refs_json);
      const total = allocations.reduce((s, a) => s + Number(a.allocation_usd), 0) + Number(row.unallocated_budget_usd);
      if (Math.abs(total - Number(req.budget_usd)) > 0.011) budgetFailures += 1;
    } catch {
      parseFailures += 1;
    }
  }
  check('all scored rows build and parse', parseFailures === 0, `${built}/${ds.requests.length} built`);
  check('all scored rows reconcile to the request budget', budgetFailures === 0, `${budgetFailures} diffs`);
  console.log(`      family mix: ${Object.entries(families).map(([k, v]) => `${k}=${v}`).join(', ')}`);

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
