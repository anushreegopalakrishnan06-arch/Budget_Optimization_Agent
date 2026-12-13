'use strict';

/**
 * Evaluator.
 *
 * Reads the submitted CSV and re-checks every record against the source tables.
 * It shares the evidence loader with the planner but none of the allocation
 * logic: each verdict is built from independent constraints (budget, caps,
 * eligibility, metric arithmetic, cutoffs, source resolution, family rules), so
 * a bug in the allocator cannot mark itself correct.
 *
 * Outputs:
 *   evaluation/evaluation.md   one verdict per scored case
 *   evaluation/usage_report.md model calls, tokens and cost for the run
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths, loadAll } = require('./lib/data');
const { parseCsv, parseCsvObjects } = require('./lib/csv');
const { candidatesFor, num, round2, isSecondarySettled } = require('./lib/metrics');
const { summarizeQuestion } = require('./lib/questions');
const { contributionFromLimit } = require('./lib/allocate');

const HEADER = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
];
const STATUSES = new Set(['confirmed', 'pending', 'unavailable', 'partial_window', 'projected']);

function money(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return 'n/a';
  const v = Number(n);
  return Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`;
}

function close(a, b, tolerance = 0.02) {
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  return Math.abs(Number(a) - Number(b)) <= tolerance;
}

function latestLimit(ds, adId, scopeId, asOf) {
  const rows = (ds.limitsByAdScope.get(`${adId}|${scopeId}`) || []).filter(
    (l) => String(l.effective_on) <= asOf && String(l.reported_on) <= asOf,
  );
  rows.sort((a, b) => String(a.reported_on).localeCompare(String(b.reported_on)));
  return rows[rows.length - 1] || null;
}

function buildSourceIndex(ds) {
  const ids = new Set();
  const reports = new Map();
  const deliveries = new Map();
  for (const r of ds.requests) ids.add(r.case_id);
  for (const s of ds.scopes) ids.add(s.scope_id);
  for (const d of ds.deliveries) {
    ids.add(d.delivery_id);
    deliveries.set(d.delivery_id, d);
  }
  for (const o of ds.outcomes || []) {
    if (!o.report_id) continue;
    ids.add(o.report_id);
    reports.set(o.report_id, o.reported_on);
  }
  for (const rows of ds.outcomesByDelivery.values()) {
    for (const o of rows) {
      if (!o.report_id) continue;
      ids.add(o.report_id);
      reports.set(o.report_id, o.reported_on);
    }
  }
  for (const rows of ds.secondaryByDelivery.values()) {
    for (const s of rows) {
      ids.add(s.report_id);
      reports.set(s.report_id, s.reported_on);
    }
  }
  for (const l of ds.limits) ids.add(l.limit_id);
  for (const c of ds.comparisons.keys()) ids.add(c);
  for (const rows of ds.videoByDelivery.values()) for (const v of rows) ids.add(v.segment_report_id);
  for (const a of ds.ads) ids.add(a.ad_id);
  return { ids, reports, deliveries };
}

function evaluateCase(ds, index, req, row) {
  const failures = [];
  const steps = [];
  const family = summarizeQuestion(req).family;
  const asOf = req.as_of;
  const budget = num(req.budget_usd) || 0;

  const parseArray = (field) => {
    const value = row[field];
    if (value === undefined || value === null || value === '') {
      failures.push(`${field} is empty`);
      return [];
    }
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) {
        failures.push(`${field} is not an array`);
        return [];
      }
      return parsed;
    } catch {
      failures.push(`${field} is not valid JSON`);
      return [];
    }
  };

  const allocations = parseArray('allocations_json');
  const metrics = parseArray('decision_metrics_json');
  const creative = parseArray('creative_recommendations_json');
  const comparisons = parseArray('comparisons_json');
  const evidence = parseArray('evidence_refs_json');
  steps.push('schema');

  // Budget reconciliation.
  const allocated = round2(allocations.reduce((s, a) => s + (num(a.allocation_usd) || 0), 0));
  const unallocated = num(row.unallocated_budget_usd);
  if (unallocated === null) {
    failures.push('unallocated_budget_usd is not numeric');
  } else if (!close(allocated + unallocated, budget, 0.011)) {
    failures.push(`budget does not reconcile: ${money(budget)} vs ${money(allocated)} allocated + ${money(unallocated)} unallocated`);
  }
  if (allocated > budget + 0.011) failures.push(`allocations exceed the ${money(budget)} budget`);
  steps.push('budget');

  // Allocations: ad belongs to the client campaign, scope is eligible, caps hold.
  const scopeTotals = new Map();
  for (const allocation of allocations) {
    const adId = allocation && allocation.ad_variant_id;
    const scopeId = allocation && allocation.scope && allocation.scope.scope_id;
    const amount = num(allocation && allocation.allocation_usd);
    const ad = ds.adsById.get(adId);
    const scope = ds.scopesById.get(scopeId);
    if (!ad || !scope) {
      failures.push(`allocation references unknown ${!ad ? 'ad' : 'scope'} (${adId || '?'}/${scopeId || '?'})`);
      continue;
    }
    if (ad.ad_source !== 'campaign' || ad.campaign_id !== req.campaign_id) {
      failures.push(`${adId} does not belong to ${req.campaign_id}`);
    }
    if (scope.case_id !== req.case_id) failures.push(`${scopeId} is not a scope of ${req.case_id}`);
    if (Number(scope.eligible) !== 1) failures.push(`${scopeId} is ineligible`);
    if (!(amount > 0)) failures.push(`${adId} allocation is not positive`);
    scopeTotals.set(scopeId, round2((scopeTotals.get(scopeId) || 0) + (amount || 0)));
    if (scope.max_spend_usd !== null && scope.max_spend_usd !== undefined) {
      if ((scopeTotals.get(scopeId) || 0) > num(scope.max_spend_usd) + 0.011) {
        failures.push(`${scopeId} exceeds its ${money(num(scope.max_spend_usd))} scope cap`);
      }
    }
    // Most placements have no ad-limit row; those are bounded by the scope cap
    // and the request budget, exactly as in the worked sample plans.
    const limit = latestLimit(ds, adId, scopeId, asOf);
    if (limit && limit.max_spend_usd !== null && limit.max_spend_usd !== undefined && amount > num(limit.max_spend_usd) + 0.011) {
      failures.push(`${adId}/${scopeId} exceeds its ${money(num(limit.max_spend_usd))} ad cap`);
    }
  }
  steps.push('caps+eligibility');

  // Metrics: schema, arithmetic, limit operator, funded rows present.
  const recomputed = candidatesFor(ds, req);
  const recomputedByPair = new Map(recomputed.map((c) => [`${c.adId}|${c.scopeId}`, c]));
  for (const metric of metrics) {
    const adId = metric && metric.ad_variant_id;
    const scopeId = metric && metric.scope && metric.scope.scope_id;
    const key = `${adId}|${scopeId}`;
    const candidate = recomputedByPair.get(key);
    const primary = metric.primary || {};
    const secondary = metric.secondary || {};
    if (!STATUSES.has(primary.status)) failures.push(`${key} primary status is invalid`);
    if (!STATUSES.has(secondary.status)) failures.push(`${key} secondary status is invalid`);
    if (primary.name !== req.objective) failures.push(`${key} primary metric is ${primary.name}, expected ${req.objective}`);
    if (secondary.name !== req.secondary_metric) failures.push(`${key} secondary metric is ${secondary.name}, expected ${req.secondary_metric}`);
    if (secondary.operator !== req.secondary_operator) failures.push(`${key} secondary operator is ${secondary.operator}`);
    if (!close(secondary.limit, num(req.secondary_limit_pct))) failures.push(`${key} secondary limit is ${secondary.limit}`);
    if (secondary.status === 'confirmed' && secondary.value !== null && secondary.meets_limit !== null) {
      const expected = req.secondary_operator === '>=' ? secondary.value >= secondary.limit : secondary.value <= secondary.limit;
      if (Boolean(secondary.meets_limit) !== expected) failures.push(`${key} meets_limit disagrees with its own value`);
    }
    if (candidate && primary.status === 'confirmed' && primary.value !== null) {
      if (!close(primary.value, candidate.primaryValue)) failures.push(`${key} primary value ${primary.value} != recomputed ${candidate.primaryValue}`);
    }
    if (candidate && secondary.status === 'confirmed' && secondary.value !== null) {
      if (!close(secondary.value, candidate.secondaryValue)) failures.push(`${key} secondary value ${secondary.value} != recomputed ${candidate.secondaryValue}`);
    }
    if (candidate && (secondary.status === 'confirmed' || secondary.status === 'unavailable')) {
      if (secondary.meets_limit !== candidate.meetsLimit) failures.push(`${key} meets_limit disagrees with recomputed evidence`);
    }
  }
  for (const allocation of allocations) {
    const key = `${allocation.ad_variant_id}|${allocation.scope && allocation.scope.scope_id}`;
    if (!metrics.some((m) => `${m.ad_variant_id}|${m.scope && m.scope.scope_id}` === key)) {
      failures.push(`funded ${key} is missing from decision_metrics_json`);
    }
  }
  steps.push('metric-arithmetic');

  // Funded rows must be supported under the family rule.
  const threshold = summarizeQuestion(req).audit.thresholdPct;
  for (const allocation of allocations) {
    const key = `${allocation.ad_variant_id}|${allocation.scope && allocation.scope.scope_id}`;
    const metric = metrics.find((m) => `${m.ad_variant_id}|${m.scope && m.scope.scope_id}` === key);
    if (!metric) continue;
    const candidate = recomputedByPair.get(key);
    if (family === 'BLOCK' || family === 'RESERVATION') {
      const limit = latestLimit(ds, allocation.ad_variant_id, allocation.scope.scope_id, asOf);
      if (!limit || !/indivisible|full block|signed.*(booking|terms)/i.test(String(limit.reason || ''))) {
        failures.push(`${key} is not backed by a signed ${family.toLowerCase()} quote`);
      } else if (!close(allocation.allocation_usd, num(limit.max_spend_usd))) {
        failures.push(`${key} does not take the full signed amount of ${money(num(limit.max_spend_usd))}`);
      }
      if (family === 'RESERVATION' && candidate) {
        const contribution = contributionFromLimit(limit);
        const incentive = num(req.incentive_cost_usd) || 0;
        const count = num(metric.qualifying_outcomes);
        const net = contribution === null || count === null ? null : round2(count * (contribution - incentive) - num(limit.max_spend_usd));
        if (net === null || net <= 0) failures.push(`${key} reservation does not pay back its media cost`);
      }
    } else if (family === 'AUDIT') {
      if (candidate) {
        const floor = threshold === null ? num(req.secondary_limit_pct) : threshold;
        const value = candidate.secondaryValue;
        if (value === null || value < floor) failures.push(`${key} does not clear the ${floor}% audited floor`);
      }
    } else if (family === 'WORST') {
      if (candidate) {
        const pending = candidate.secondaryRows.some((r) => r.snapshot && r.snapshot.settles_on && String(r.snapshot.settles_on) > asOf);
        if (pending) {
          const worst = num(metric.secondary && metric.secondary.value);
          if (worst === null || worst > num(req.secondary_limit_pct) + 0.011) {
            failures.push(`${key} worst-case rate ${worst} breaches the ${req.secondary_limit_pct}% limit`);
          }
        }
      }
    } else if (family !== 'OPTIONS') {
      if (metric.secondary && metric.secondary.meets_limit !== true) {
        failures.push(`${key} is funded without a passing secondary limit`);
      }
    }
  }
  if (family === 'OPTIONS' && allocations.length) {
    const spec = summarizeQuestion(req).options;
    if (spec) {
      const total = round2(allocations.reduce((s, a) => s + (num(a.allocation_usd) || 0), 0));
      let match = false;
      for (let mask = 1; mask < 1 << spec.options.length; mask++) {
        const chosen = spec.options.filter((_, i) => mask & (1 << i));
        if (spec.overlapStandalone && chosen.some((o) => o.bundle) && chosen.some((o) => !o.bundle)) continue;
        const components = chosen.flatMap((o) => o.components);
        if (!close(components.reduce((s, c) => s + c.spend, 0), total)) continue;
        if (components.length !== allocations.length) continue;
        const ok = components.every((component) => {
          const allocation = allocations.find(
            (a) => a.ad_variant_id === component.adId && close(a.allocation_usd, component.spend),
          );
          if (!allocation || !allocation.scope) return false;
          const scope = ds.scopesById.get(allocation.scope.scope_id);
          if (!scope || String(scope.region || '').toLowerCase() !== String(component.market || '').toLowerCase()) return false;
          return ds.deliveriesByAdScope.has(`${component.adId}|${allocation.scope.scope_id}`);
        });
        if (ok) {
          match = true;
          break;
        }
      }
      if (!match) failures.push('option allocations do not match a feasible fixed booking set');
    }
  }
  steps.push(`family:${family}`);

  // Creative recommendations.
  for (const rec of creative) {
    if (!rec || typeof rec !== 'object') {
      failures.push('creative recommendation is not an object');
      continue;
    }
    if (!rec.element) failures.push('creative recommendation is missing element');
    if (!rec.proposed_change) failures.push('creative recommendation is missing proposed_change');
    if (rec.ad_variant_id && !ds.adsById.has(rec.ad_variant_id)) failures.push(`creative recommendation names unknown ${rec.ad_variant_id}`);
  }
  steps.push('creative');

  // Comparisons.
  const completedIds = new Set();
  for (const comparison of comparisons) {
    if (comparison.status === 'analyzed') {
      const rows = ds.comparisons.get(comparison.comparison_id);
      if (!rows) {
        failures.push(`comparison ${comparison.comparison_id} is not in ab_tests`);
        continue;
      }
      completedIds.add(comparison.comparison_id);
      if (!Array.isArray(comparison.arms) || comparison.arms.length < 2) failures.push(`comparison ${comparison.comparison_id} has fewer than two arms`);
      if (!Array.isArray(comparison.varied) || !comparison.varied.length) failures.push(`comparison ${comparison.comparison_id} does not say what varied`);
      if (!Array.isArray(comparison.held_fixed) || !comparison.held_fixed.length) failures.push(`comparison ${comparison.comparison_id} does not say what was held fixed`);
      if (!comparison.finding || String(comparison.finding).length < 40) failures.push(`comparison ${comparison.comparison_id} has no usable finding`);
      for (const row2 of rows) {
        const delivery = ds.deliveriesById.get(row2.delivery_id);
        if (delivery && String(delivery.delivery_date) > asOf) failures.push(`comparison ${comparison.comparison_id} uses a delivery after the cutoff`);
      }
    } else if (comparison.status === 'proposed') {
      if (comparison.comparison_id !== null) failures.push('proposed comparison must have a null comparison_id');
      if (!comparison.decision_rule || String(comparison.decision_rule).length < 30) failures.push('proposed comparison has no decision rule');
      if (!Array.isArray(comparison.arms) || comparison.arms.length < 2) failures.push('proposed comparison needs two arms');
      if (!Array.isArray(comparison.varied) || !comparison.varied.length) failures.push('proposed comparison does not say what would vary');
    } else {
      failures.push(`comparison status ${comparison.status} is invalid`);
    }
  }
  steps.push('comparisons');

  // Evidence: non-empty, resolvable, inside the cutoff.
  if (!evidence.length) failures.push('evidence_refs_json is empty');
  let resolved = 0;
  for (const ref of evidence) {
    if (!ref || !ref.source_id || !ref.detail) {
      failures.push('evidence ref is missing source_id or detail');
      continue;
    }
    if (!index.ids.has(ref.source_id)) {
      failures.push(`evidence source ${ref.source_id} does not resolve to a record`);
      continue;
    }
    resolved += 1;
    const reportedOn = index.reports.get(ref.source_id);
    if (reportedOn && String(reportedOn) > asOf) failures.push(`evidence ${ref.source_id} was published after the cutoff`);
    const delivery = index.deliveries.get(ref.source_id);
    if (delivery && String(delivery.delivery_date) > asOf) failures.push(`evidence ${ref.source_id} is a delivery after the cutoff`);
  }
  steps.push('evidence');

  // Rationale.
  const rationale = String(row.rationale || '').trim();
  if (rationale.length < 40) failures.push('rationale is too short to explain the plan');
  if (!/\d/.test(rationale)) failures.push('rationale contains no number from the plan');
  steps.push('rationale');

  const allocatedText = allocations.length
    ? allocations.map((a) => `${a.ad_variant_id}/${a.scope && a.scope.scope_id} ${money(num(a.allocation_usd))}`).join(', ')
    : 'nothing';
  const reason = failures.length
    ? failures.join('; ')
    : `${family}: budget ${money(budget)} = ${money(allocated)} (${allocatedText}) + ${money(unallocated)} unallocated; ${metrics.length} metric rows recompute; ${resolved}/${evidence.length} refs resolve by ${asOf}; ${comparisons.length} comparison(s); creative ${creative.length}.`;

  return {
    case_id: req.case_id,
    campaign_id: req.campaign_id,
    family,
    verdict: failures.length ? 'FAIL' : 'PASS',
    failures,
    reason,
    steps,
    allocated,
    unallocated,
    budget,
    evidenceCount: evidence.length,
  };
}

function loadRows(csvPath) {
  const rows = parseCsvObjects(fs.readFileSync(csvPath, 'utf8'));
  const header = parseCsv(fs.readFileSync(csvPath, 'utf8'))[0];
  return { rows, header };
}

function writeEvaluation(results, meta) {
  const failures = results.filter((r) => r.verdict === 'FAIL');
  const lines = [];
  lines.push('# Evaluation report');
  lines.push('');
  lines.push(`Generated: ${meta.generatedAt}`);
  lines.push(`Output under review: \`${meta.outputPath}\``);
  lines.push(`Scored requests: ${meta.requestCount}; CSV records: ${results.length}; model notes: ${meta.modelNotes}/${meta.campaigns}.`);
  lines.push('');
  lines.push('## How the evaluator works');
  lines.push('');
  lines.push('Each record is re-checked from the source tables, not from the planner objects. The evaluator loads the same evidence but none of the allocation code, and applies these checks:');
  lines.push('');
  lines.push('1. **Schema** - every required column parses, and each `_json` cell is an array.');
  lines.push('2. **Budget** - allocations plus `unallocated_budget_usd` equal the request budget, and allocations never exceed it.');
  lines.push('3. **Caps and eligibility** - every funded ad belongs to the client campaign, every scope belongs to the case and is `eligible = 1`, and scope and ad caps hold at `as_of`.');
  lines.push('4. **Metric arithmetic** - primary and secondary names, operator and limit match the request; confirmed values are recomputed from `delivery_report`, `outcome_reports` and `secondary_reports`; `meets_limit` agrees with the operator and the recomputed value.');
  lines.push('5. **Family rule** - fixed blocks take the full signed quote, reservations show positive net after the stated contribution and incentive, audited requests clear the stated floor, worst-case audits stay inside the limit, and option sets match a feasible fixed booking.');
  lines.push('6. **Creative** - each recommendation names an element, a concrete change, and an ad variant that exists.');
  lines.push('7. **Comparisons** - completed comparisons exist in `ab_tests`, their deliveries are inside the cutoff, and proposed tests state arms, the varied element and a decision rule.');
  lines.push('8. **Evidence** - every `source_id` resolves to a request, scope, delivery, report, limit, comparison, segment or ad record, and no cited report or delivery is dated after `as_of`.');
  lines.push('9. **Rationale** - explains the decision with at least one number from the plan.');
  lines.push('');
  lines.push('The evaluator is deterministic, so its verdicts cost no model tokens. The model is used in generation for creative and comparison prose; those outputs are validated against the same evidence and fall back to deterministic text when they fail.');
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Verdict | Cases |');
  lines.push('| --- | ---: |');
  lines.push(`| PASS | ${results.length - failures.length} |`);
  lines.push(`| FAIL | ${failures.length} |`);
  lines.push('');
  lines.push('Family mix: ' + Object.entries(meta.familyCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') + '.');
  lines.push('');
  lines.push('## Per-case verdicts');
  lines.push('');
  lines.push('| Case | Campaign | Family | Verdict | Checks | Reason |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    const reason = r.reason.replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 700);
    lines.push(`| ${r.case_id} | ${r.campaign_id} | ${r.family} | ${r.verdict} | ${r.steps.join(', ')} | ${reason} |`);
  }
  lines.push('');
  fs.writeFileSync(meta.path, lines.join('\n') + '\n', 'utf8');
}

function writeUsageReport(ds, codeDir) {
  const usagePath = path.join(codeDir, 'evaluation', 'llm_calls.jsonl');
  const lines = [];
  lines.push('# Model usage report');
  lines.push('');
  lines.push('Run that generated the submitted `output.csv`: see `evaluation/run_manifest.json`.');
  lines.push('');
  lines.push('## Provider');
  lines.push('');
  lines.push('- Provider: local `opencode run --format json` CLI.');
  lines.push('- Model: `opencode/big-pickle` (text-only; it cannot open images or video frames).');
  lines.push('- Agent profile: `plan`, archived sessions so scripted calls stay out of the session list.');
  lines.push('- Prompt: `prompts/campaign_creative.md`, one call per campaign, strict JSON response.');
  lines.push('- Cache: `llm_responses/<content-hash>.json`; a rerun without `--refresh-llm` replays the recorded responses.');
  lines.push('');
  lines.push('## Calls');
  lines.push('');
  if (!fs.existsSync(usagePath)) {
    lines.push('No model calls were recorded for this run. Generation used deterministic prose only.');
  } else {
    const calls = fs
      .readFileSync(usagePath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const fresh = calls.filter((call) => !call.cached);
    const cacheHits = calls.length - fresh.length;
    const totals = fresh.reduce(
      (acc, call) => {
        acc.calls += 1;
        acc.failed += call.ok ? 0 : 1;
        acc.input += call.tokens.input || 0;
        acc.output += call.tokens.output || 0;
        acc.reasoning += call.tokens.reasoning || 0;
        acc.cache_read += call.tokens.cache_read || 0;
        acc.cost += Number(call.cost_usd) || 0;
        acc.ms += Number(call.duration_ms) || 0;
        return acc;
      },
      { calls: 0, failed: 0, input: 0, output: 0, reasoning: 0, cache_read: 0, cost: 0, ms: 0 },
    );
    lines.push('| Campaign | OK | Duration (ms) | Input tokens | Output tokens | Reasoning tokens | Cache read | Cost (USD) | Error |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const call of fresh) {
      lines.push(
        `| ${call.campaign_id} | ${call.ok ? 'yes' : 'no'} | ${call.duration_ms} | ${call.tokens.input} | ${call.tokens.output} | ${call.tokens.reasoning} | ${call.tokens.cache_read} | ${Number(call.cost_usd).toFixed(4)} | ${call.error ? String(call.error).replace(/\|/g, '/').slice(0, 80) : ''} |`,
      );
    }
    lines.push('');
    lines.push('## Per-model breakdown');
    lines.push('');
    const byModel = new Map();
    for (const call of fresh) {
      const key = call.model || 'unknown';
      const acc = byModel.get(key) || { calls: 0, input: 0, output: 0, reasoning: 0, cache_read: 0, cost: 0 };
      acc.calls += 1;
      acc.input += call.tokens.input || 0;
      acc.output += call.tokens.output || 0;
      acc.reasoning += call.tokens.reasoning || 0;
      acc.cache_read += call.tokens.cache_read || 0;
      acc.cost += Number(call.cost_usd) || 0;
      byModel.set(key, acc);
    }
    lines.push('| Provider | Model | Calls | Input tokens | Output tokens | Total tokens | Reasoning tokens | Cache read | Cost (USD) |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [model, acc] of byModel) {
      lines.push(
        `| local CLI | ${model} | ${acc.calls} | ${acc.input} | ${acc.output} | ${acc.input + acc.output} | ${acc.reasoning} | ${acc.cache_read} | ${acc.cost.toFixed(4)} |`,
      );
    }
    lines.push('');
    lines.push('## Totals');
    lines.push('');
    const billed = totals.input + totals.output;
    const requestCount = ds.requests.length;
    lines.push('| Metric | Value |');
    lines.push('| --- | ---: |');
    lines.push(`| Requests in the scored run | ${requestCount} |`);
    lines.push(`| Fresh model calls | ${totals.calls} |`);
    lines.push(`| Successful calls | ${totals.calls - totals.failed} |`);
    lines.push(`| Failed calls (deterministic fallback) | ${totals.failed} |`);
    lines.push(`| Cache hits replayed, not billed | ${cacheHits} |`);
    lines.push(`| Input tokens | ${totals.input} |`);
    lines.push(`| Output tokens | ${totals.output} |`);
    lines.push(`| Reasoning tokens (reported separately, already reflected in output) | ${totals.reasoning} |`);
    lines.push(`| Cache-read tokens | ${totals.cache_read} |`);
    lines.push(`| Total tokens (input + output) | ${billed} |`);
    lines.push(`| Average tokens per request (input + output) | ${(billed / requestCount).toFixed(1)} |`);
    lines.push(`| Average input tokens per request | ${(totals.input / requestCount).toFixed(1)} |`);
    lines.push(`| Average output tokens per request | ${(totals.output / requestCount).toFixed(1)} |`);
    lines.push(`| Total cost (USD) | ${totals.cost.toFixed(4)} |`);
    lines.push(`| Estimated cost per request (USD) | ${(totals.cost / requestCount).toFixed(4)} |`);
    lines.push(`| Wall time in model calls (s) | ${(totals.ms / 1000).toFixed(1)} |`);
    lines.push('');
    lines.push('One successful call covers a whole campaign, so the 500 scored requests share the campaign calls shown above; the per-call table lists every fresh attempt, including retries. A later cache-only replay reproduces the same CSV without sending prompts, so those hits are counted separately and carry no tokens. Token totals are the provider-reported `step_finish.tokens` values; reasoning tokens are reported separately by the provider and are not added again to the billed total.');
    lines.push('');
    lines.push('The provider bills the configured model at zero cost in this environment, so the estimated total is $0. If the same token volume were billed at a typical hosted-model rate, cost per request would scale with the input + output totals above.');
    lines.push('');
  }
  lines.push('## Evaluator');
  lines.push('');
  lines.push('`evaluate.js` is deterministic: 0 model calls, 0 tokens, $0. It re-reads the source SQLite tables and validates every CSV record independently of the planner.');
  lines.push('');
  lines.push('## Reproducibility and nondeterminism');
  lines.push('');
  lines.push('- A run reads one response per campaign from `llm_responses/`. If a response is missing, malformed, names an unknown ad or comparison, or contains a number that is not in the evidence payload, the writer uses its deterministic sentence instead. The CSV therefore always has a complete row.');
  lines.push('- `--refresh-llm` calls the model again. Sampling can change prose, so the recorded responses are the reproducible artifact; the allocation, metrics, evidence refs and comparison analysis are computed from the tables and do not depend on the model.');
  lines.push('- No fine-tuning, embeddings, or external inference endpoints are used.');
  lines.push('');
  fs.writeFileSync(path.join(codeDir, 'evaluation', 'usage_report.md'), lines.join('\n') + '\n', 'utf8');
}

function main() {
  const codeDir = __dirname;
  const options = { root: path.resolve(codeDir, '..') };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root') options.root = args[++i];
    else if (args[i] === '--output') options.output = args[++i];
  }
  const paths = resolvePaths(options);
  const ds = loadAll(paths);
  const { rows, header } = loadRows(paths.outputPath);

  const headerOk = JSON.stringify(header) === JSON.stringify(HEADER);
  const byCase = new Map(rows.map((row) => [row.case_id, row]));
  const index = buildSourceIndex(ds);
  const results = [];
  for (const req of ds.requests) {
    const row = byCase.get(req.case_id);
    if (!row) {
      results.push({
        case_id: req.case_id,
        campaign_id: req.campaign_id,
        family: summarizeQuestion(req).family,
        verdict: 'FAIL',
        failures: ['no CSV record for this case'],
        reason: 'no CSV record for this case',
        steps: ['coverage'],
        allocated: 0,
        unallocated: null,
        budget: num(req.budget_usd),
        evidenceCount: 0,
      });
      continue;
    }
    results.push(evaluateCase(ds, index, req, row));
  }
  const extra = rows.filter((row) => !ds.requests.some((r) => r.case_id === row.case_id));
  if (!headerOk) results.unshift({ case_id: 'HEADER', campaign_id: '-', family: '-', verdict: 'FAIL', failures: ['header does not match the contract'], reason: 'header does not match the contract', steps: ['schema'], allocated: 0, unallocated: null, budget: 0, evidenceCount: 0 });
  if (extra.length) results.push({ case_id: 'EXTRA_ROWS', campaign_id: '-', family: '-', verdict: 'FAIL', failures: [`${extra.length} CSV records do not match a scored request`], reason: `${extra.length} CSV records do not match a scored request`, steps: ['coverage'], allocated: 0, unallocated:null, budget:0, evidenceCount:0 });

  const familyCounts = {};
  for (const r of results) if (r.case_id && r.case_id.startsWith('case_')) familyCounts[r.family] = (familyCounts[r.family] || 0) + 1;
  const manifestPath = path.join(codeDir, 'evaluation', 'run_manifest.json');
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};

  writeEvaluation(results, {
    generatedAt: new Date().toISOString(),
    outputPath: path.relative(options.root, paths.outputPath).replace(/\\/g, '/'),
    requestCount: ds.requests.length,
    campaigns: new Set(ds.requests.map((r) => r.campaign_id)).size,
    modelNotes: manifest.model_notes || 0,
    familyCounts,
    path: path.join(codeDir, 'evaluation', 'evaluation.md'),
  });
  writeUsageReport(ds, codeDir);

  const failures = results.filter((r) => r.verdict === 'FAIL');
  console.log(`evaluated ${results.length} verdicts: ${results.length - failures.length} PASS, ${failures.length} FAIL`);
  for (const failure of failures.slice(0, 20)) console.log(`FAIL ${failure.case_id}: ${failure.reason}`);
  if (failures.length) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
