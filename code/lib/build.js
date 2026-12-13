'use strict';

/**
 * Row composition.
 *
 * One request in, one contract-shaped record out:
 *   request -> question read -> evidence candidates -> allocation -> creative
 *   -> comparisons -> evidence refs -> rationale
 *
 * The plan is deterministic. Model-written prose is merged in only after it has
 * been checked against the same payload the planner used, and every merge has a
 * deterministic fallback. That keeps `output.csv` reproducible: the same inputs
 * plus the same cache give the same bytes.
 */

const { num, primaryValue, metricRecord, candidatesFor } = require('./metrics');
const { summarizeQuestion } = require('./questions');
const { allocate } = require('./allocate');
const { recommendationsFor } = require('./creative');
const { comparisonsFor, fmtMoney } = require('./comparisons');
const { buildEvidence } = require('./evidence');
const { buildRationale } = require('./rationale');
const { cachedCampaignNotes } = require('./llm');

const OBJECTIVE_UNIT = {
  cost_per_outcome: 'USD',
  net_value: 'USD',
  max_confirmed_outcomes: 'count',
};

function fmtNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function numericTokens(text) {
  return String(text || '').match(/\d+(?:\.\d+)?/g) || [];
}

/**
 * Accept model prose only when every number in it already appears in the
 * evidence payload or the deterministic sentence. This blocks invented prices,
 * dates and rates without needing a second model call.
 */
function grounded(text, haystack, max) {
  if (!text) return null;
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length < 8) return null;
  const allowed = new Set(numericTokens(haystack));
  for (const token of numericTokens(clean)) {
    if (!allowed.has(token)) return null;
  }
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function projectedRow(req, allocation, candidate, opts = {}) {
  const spend = fmtNumber(allocation.amount);
  const count = allocation.projectedCount;
  let primary;
  if (opts.netValue !== undefined) {
    primary = { name: req.objective, unit: 'USD', value: fmtNumber(opts.netValue), status: 'projected' };
  } else {
    primary = {
      name: req.objective,
      unit: OBJECTIVE_UNIT[req.objective] || 'USD',
      value: fmtNumber(primaryValue({ ...req, objective: req.objective }, spend, count)),
      status: 'projected',
    };
  }
  return {
    ad_variant_id: allocation.adId,
    scope: { scope_id: allocation.scopeId },
    spend_usd: spend,
    qualifying_outcomes: count,
    primary,
    secondary: {
      name: req.secondary_metric,
      unit: 'percent',
      value: fmtNumber(opts.secondaryValue !== undefined ? opts.secondaryValue : candidate.secondaryValue),
      status: opts.secondaryStatus || 'confirmed',
      limit: fmtNumber(req.secondary_limit_pct),
      operator: req.secondary_operator,
      meets_limit: opts.meetsLimit !== undefined ? opts.meetsLimit : candidate.meetsLimit,
    },
  };
}

function decisionMetrics(req, plan, candidates) {
  const base = candidates.map((candidate) => metricRecord(candidate, req));

  if (plan.family === 'OPTIONS') {
    if (!plan.allocations.length) return base;
    const combined = {
      value: plan.choice.overallRate,
      status: 'projected',
      meets: true,
    };
    return plan.allocations.map((allocation) => ({
      ad_variant_id: allocation.adId,
      scope: { scope_id: allocation.scopeId },
      spend_usd: fmtNumber(allocation.amount),
      qualifying_outcomes: allocation.projectedCount,
      primary: {
        name: req.objective,
        unit: OBJECTIVE_UNIT[req.objective] || 'count',
        value: fmtNumber(primaryValue(req, allocation.amount, allocation.projectedCount)),
        status: 'projected',
      },
      secondary: {
        name: req.secondary_metric,
        unit: 'percent',
        value: fmtNumber(combined.value),
        status: combined.status,
        limit: fmtNumber(req.secondary_limit_pct),
        operator: req.secondary_operator,
        meets_limit: combined.meets,
      },
    }));
  }

  // Block and reservation questions price every option at its signed amount, so
  // the metrics that drive the choice are projected for every candidate, not
  // only the funded one. The historical reports stay in evidence_refs_json.
  if (plan.family === 'BLOCK' || plan.family === 'RESERVATION') {
    const priced = plan.family === 'BLOCK' ? plan.projected : plan.evaluated;
    if (!priced || !priced.length) return base;
    return priced.map((candidate) =>
      projectedRow(
        req,
        {
          adId: candidate.adId,
          scopeId: candidate.scopeId,
          amount: plan.family === 'BLOCK' ? candidate.quote : candidate.price,
          projectedCount: candidate.projectedCount,
        },
        candidate,
        plan.family === 'RESERVATION' ? { netValue: candidate.net } : {},
      ),
    );
  }

  if (!plan.allocations.length) {
    if (plan.family === 'WORST' && plan.candidates) {
      // Even when nothing can be funded, the request asks for the audited
      // best and worst rates, so publish the bounded values.
      const rows = base.map((row) => ({ ...row }));
      for (const candidate of plan.candidates) {
        if (!candidate.worstCase) continue;
        const index = rows.findIndex(
          (row) => row.ad_variant_id === candidate.adId && row.scope.scope_id === candidate.scopeId,
        );
        if (index === -1) continue;
        const worst = candidate.worstCase;
        rows[index].secondary = {
          ...rows[index].secondary,
          value: fmtNumber(worst.worst),
          status: 'projected',
          meets_limit: worst.worst <= num(req.secondary_limit_pct),
        };
      }
      return rows;
    }
    return base;
  }

  const rows = base.map((row) => ({ ...row }));
  for (const allocation of plan.allocations) {
    if (plan.family === 'WORST' && allocation.candidate.worstCase) {
      const index = rows.findIndex(
        (row) => row.ad_variant_id === allocation.adId && row.scope.scope_id === allocation.scopeId,
      );
      if (index === -1) continue;
      const worst = allocation.candidate.worstCase;
      rows[index].secondary = {
        ...rows[index].secondary,
        value: fmtNumber(worst.worst),
        status: 'projected',
        meets_limit: worst.worst <= num(req.secondary_limit_pct),
      };
    }
  }
  return rows;
}

function allocationsJson(plan) {
  return plan.allocations.map((allocation) => ({
    ad_variant_id: String(allocation.adId),
    scope: { scope_id: String(allocation.scopeId) },
    allocation_usd: fmtNumber(allocation.amount),
  }));
}

function mergeCreative(recs, notes, evidenceText) {
  if (!notes || !notes.creative) return recs;
  return recs.map((rec) => {
    const entry = notes.creative[rec.ad_variant_id];
    if (!entry) return rec;
    const change = grounded(entry.change, evidenceText, 320);
    const reason = grounded(entry.reason, evidenceText, 360);
    if (!change || !reason) return rec;
    const allowed = new Set(['video opening', 'video pacing', 'headline', 'call to action', 'image crop', 'new creative brief']);
    const element = entry.element && allowed.has(entry.element.toLowerCase()) ? entry.element.toLowerCase() : rec.element;
    return { ...rec, element, proposed_change: change, reason };
  });
}

function mergeComparisons(bundle, notes, evidenceText) {
  if (!notes || !notes.comparison_notes) return bundle;
  const list = bundle.list.map((comparison) => {
    const entry = notes.comparison_notes[comparison.comparison_id];
    if (!entry) return comparison;
    const varied = grounded(entry.varied, evidenceText, 220);
    const note = grounded(entry.note, evidenceText, 320);
    const merged = { ...comparison };
    if (varied) merged.varied = [varied];
    if (note && comparison.status === 'analyzed') {
      merged.finding = `${note} ${comparison.finding}`.slice(0, 900);
    }
    return merged;
  });
  return { ...bundle, list };
}

function mergeRationale(rationale, notes, evidenceText) {
  if (!notes || !notes.decision_principle) return rationale;
  const principle = grounded(notes.decision_principle, evidenceText, 320);
  if (!principle) return rationale;
  return `${principle} ${rationale}`;
}

/** One deterministic sentence about the proposed test's budget and timing. */
function testSentence(proposed) {
  if (!proposed || proposed.estimated_cost_usd === undefined) return '';
  const cost = fmtMoney(proposed.estimated_cost_usd);
  const available = fmtMoney(proposed.available_for_test_usd);
  let text;
  if (!proposed.fits_budget) {
    text = `The proposed two-arm test costs ${cost}, but only ${available} remains after rollout, so it is not affordable today.`;
  } else if (proposed.fits_deadline === false) {
    text = `The proposed two-arm test costs ${cost} against ${available} left after rollout, but it would settle by ${proposed.estimated_result_date}, after the stated readout, so it cannot report in time.`;
  } else if (proposed.fits_deadline === true) {
    text = `The proposed two-arm test costs ${cost} against ${available} left after rollout and can settle by ${proposed.estimated_result_date}, inside the stated readout.`;
  } else {
    text = `The proposed two-arm test costs ${cost} against ${available} left after rollout, so the budget supports it.`;
  }
  if (proposed._note) text += ` ${proposed._note}`;
  return text;
}

/**
 * Build one output record. `options.llm` is the per-campaign note object (or
 * null). `options.offline` skips any provider call.
 */
function buildRow(ds, req, options = {}) {
  const summary = summarizeQuestion(req);
  const candidates = candidatesFor(ds, req);
  const plan = allocate(ds, req, candidates, summary);
  const evidenceText = JSON.stringify(
    candidates.map((c) => ({
      ad: c.adId,
      scope: c.scopeId,
      region: c.scope.region,
      spend: c.spend,
      count: c.count,
      primary: c.primaryValue,
      secondary: c.secondaryValue,
      limit: c.secondaryLimit,
      rows: c.secondaryRows.map((r) => [r.snapshot.numerator, r.snapshot.denominator, r.snapshot.settles_on]),
    })),
  ) + JSON.stringify(req);

  const notes = options.notes || null;
  const creative = mergeCreative(
    recommendationsFor(ds, req, plan, candidates, summary),
    notes,
    evidenceText,
  );
  const comparisonBundle = mergeComparisons(
    comparisonsFor(ds, req, plan, candidates, creative, summary),
    notes,
    evidenceText,
  );
  const evidence = buildEvidence(ds, req, plan, candidates, creative, comparisonBundle, summary);
  const baseRationale = buildRationale(req, plan, summary);
  const testText = testSentence(comparisonBundle.proposed);
  const rationale = mergeRationale(
    testText ? `${baseRationale} ${testText}` : baseRationale,
    notes,
    evidenceText,
  );

  return {
    record: {
      case_id: req.case_id,
      allocations_json: JSON.stringify(allocationsJson(plan)),
      unallocated_budget_usd: fmtNumber(plan.unallocated),
      decision_metrics_json: JSON.stringify(decisionMetrics(req, plan, candidates)),
      creative_recommendations_json: JSON.stringify(creative),
      comparisons_json: JSON.stringify(comparisonBundle.list),
      evidence_refs_json: JSON.stringify(evidence),
      rationale,
    },
    plan,
    candidates,
    creative,
    comparisons: comparisonBundle,
    evidence,
    summary,
  };
}

module.exports = {
  buildRow,
  decisionMetrics,
  allocationsJson,
  mergeCreative,
  mergeComparisons,
  mergeRationale,
  grounded,
  fmtNumber,
};
