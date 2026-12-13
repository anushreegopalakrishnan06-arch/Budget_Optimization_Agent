'use strict';

/**
 * Evidence writer.
 *
 * Every claim in the CSV must be traceable to a record ID. The refs below are
 * assembled from the rows the planner actually read: the request, eligible
 * scopes, delivery rows, outcome and secondary reports, ad limits, completed
 * comparisons, and video-segment reports.
 */

const { num, round2 } = require('./metrics');

function label(metric) {
  return String(metric || '').replace(/_/g, ' ');
}

function money(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'no cap';
  const n = Number(value);
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

function objectivePhrase(req) {
  if (req.objective === 'net_value') return 'net contribution';
  if (req.objective === 'max_confirmed_outcomes') return 'maximum confirmed outcomes';
  return 'lower cost per outcome';
}

function add(refs, seen, sourceId, detail) {
  if (!sourceId || !detail) return;
  const key = `${sourceId}`;
  if (seen.has(key)) return;
  seen.add(key);
  refs.push({ source_id: sourceId, detail });
}

function outcomeDetail(candidate, row) {
  const region = candidate.scope.region || candidate.scope.country || candidate.scopeId;
  const snap = row.snapshot;
  if (!snap) return null;
  if (snap.count === null || snap.count === undefined) {
    return `${region} qualifying outcome report for ${candidate.adId} is pending${snap.settles_on ? `; expected ${snap.settles_on}` : ''}.`;
  }
  return `${region} qualifying outcome report for ${candidate.adId}: ${snap.count} ${label(snap.event)} counted on ${snap.reported_on}.`;
}

function secondaryDetail(candidate, row) {
  const snap = row.snapshot;
  if (!snap) return null;
  const name = label(snap.metric);
  if (snap.numerator === null || snap.numerator === undefined) {
    return `${name} is pending${snap.settles_on ? `; expected ${snap.settles_on}` : ''}.`;
  }
  const window = snap.window_days ? ` over ${snap.window_days} days` : '';
  return `${name} was ${snap.numerator} of ${snap.denominator}${window}.`;
}

function deliveryDetail(candidate) {
  const delivery = candidate.deliveries[candidate.deliveries.length - 1];
  if (!delivery) return null;
  const region = candidate.scope.region || candidate.scope.country || candidate.scopeId;
  return `${candidate.adId} ran in ${region} on ${delivery.delivery_date}. ${money(num(delivery.spend_usd))} spent, ${delivery.impressions} impressions, ${delivery.clicks} clicks.`;
}

function buildEvidence(ds, req, plan, candidates, creative, comparisonBundle, summary) {
  const refs = [];
  const seen = new Set();
  add(
    refs,
    seen,
    req.case_id,
    `${money(num(req.budget_usd))} budget, ${objectivePhrase(req)} objective, ${label(req.secondary_metric)} ${req.secondary_operator} ${req.secondary_limit_pct}%, evidence cutoff ${req.as_of}.`,
  );

  const byPair = new Map(candidates.map((c) => [`${c.adId}|${c.scopeId}`, c]));
  const funded = plan.allocations
    .map((a) => ({ allocation: a, candidate: a.candidate || byPair.get(`${a.adId}|${a.scopeId}`) }))
    .filter((x) => x.candidate);

  // Eligible scope caps that constrain the plan.
  for (const scope of (ds.scopesByCase.get(req.case_id) || []).filter((s) => s.eligible === 1)) {
    add(refs, seen, scope.scope_id, `Eligible placement in ${scope.region || scope.country}. Spend cap ${money(scope.max_spend_usd === null ? null : num(scope.max_spend_usd))}.`);
  }

  // Fixed bookings (option questions) have no single historical pair behind
  // them, so cite the scope and approved limit named by the booking.
  for (const allocation of plan.allocations) {
    if (allocation.candidate) continue;
    const scope = ds.scopesById.get(allocation.scopeId);
    const limit = (ds.limitsByAdScope.get(`${allocation.adId}|${allocation.scopeId}`) || [])
      .filter((l) => String(l.effective_on) <= req.as_of && String(l.reported_on) <= req.as_of)
      .sort((a, b) => String(a.reported_on).localeCompare(String(b.reported_on)))
      .pop();
    add(
      refs,
      seen,
      allocation.scopeId,
      `${allocation.adId} is booked in ${scope ? scope.region || scope.country : allocation.scopeId} for ${money(allocation.amount)}${scope && scope.max_spend_usd !== null ? ` against a ${money(num(scope.max_spend_usd))} scope cap` : ''}.`,
    );
    if (limit) add(refs, seen, limit.limit_id, `${allocation.adId} approved spend is ${money(num(limit.max_spend_usd))}. ${limit.reason}`);
  }

  // Every funded pair's supporting records.
  for (const { allocation, candidate } of funded) {
    for (const row of candidate.outcomeRows) add(refs, seen, row.snapshot.report_id, outcomeDetail(candidate, row));
    for (const row of candidate.secondaryRows) add(refs, seen, row.snapshot.report_id, secondaryDetail(candidate, row));
    if (candidate.limit) {
      const reason = String(candidate.limit.reason || '');
      add(refs, seen, candidate.limit.limit_id, `${candidate.adId} in ${candidate.scope.region} has approved spend of ${money(num(candidate.limit.max_spend_usd))}. ${reason}`);
    }
    add(refs, seen, candidate.deliveries[candidate.deliveries.length - 1]?.delivery_id, deliveryDetail(candidate));
    if (allocation.projectedCount !== undefined) {
      const extra =
        plan.family === 'BLOCK'
          ? `The ${money(allocation.amount)} block is projected from ${candidate.count} historical outcomes on ${money(candidate.spend)} of spend to ${allocation.projectedCount} whole outcomes.`
          : plan.family === 'RESERVATION'
            ? `The ${money(allocation.amount)} reservation projects ${allocation.projectedCount} whole outcomes; contribution ${money(allocation.contribution)} less the per-order incentive leaves ${money(allocation.projectedNet)} after media.`
            : `The fixed option projects ${allocation.projectedCount} qualifying outcomes.`;
      add(refs, seen, candidate.limit?.limit_id || candidate.adId, extra);
    }
  }

  // The most relevant rejected or pending alternative explains the tradeoff.
  const alternatives = (plan.rejected || [])
    .filter((c) => c.secondaryValue !== null || c.secondaryRows.length)
    .sort((a, b) => (a.primaryValue ?? Infinity) - (b.primaryValue ?? Infinity))
    .slice(0, 2);
  for (const candidate of alternatives) {
    for (const row of candidate.outcomeRows.slice(-1)) add(refs, seen, row.snapshot.report_id, outcomeDetail(candidate, row));
    for (const row of candidate.secondaryRows.slice(-1)) add(refs, seen, row.snapshot.report_id, secondaryDetail(candidate, row));
  }

  // Special-shape facts.
  if (plan.family === 'WORST') {
    const fundedWorst = funded.find((f) => f.candidate.worstCase);
    if (fundedWorst) {
      const w = fundedWorst.candidate.worstCase;
      add(
        refs,
        seen,
        fundedWorst.candidate.secondaryRows[0]?.snapshot?.report_id || fundedWorst.candidate.adId,
        `Routing audit for ${fundedWorst.candidate.adId}: ${w.knownMisroutes} known misroutes, ${w.unresolved} unresolved, denominator ${w.denominator}. Best ${w.best}%, worst ${w.worst}%.`,
      );
    }
  }
  if (plan.family === 'AUDIT') {
    add(
      refs,
      seen,
      req.case_id,
      `Audited-rate floor is ${summary.audit.thresholdPct ?? req.secondary_limit_pct}% on ${label(req.secondary_metric)}${summary.audit.requiresCleanLiveMode ? ', with a separate zero live-mode misroute requirement' : ''}.`,
    );
  }
  if (plan.family === 'OPTIONS' && plan.choice) {
    add(
      refs,
      seen,
      req.case_id,
      `The feasible fixed bookings were ${plan.choice.chosen.map((o) => o.label).join(' plus ')} for ${plan.choice.outcomes} outcomes and ${money(plan.choice.spend)}; combined secondary ${plan.choice.overallRate}%.`,
    );
  }

  // Completed comparisons and proposed test cost.
  for (const comparison of comparisonBundle.completed.slice(0, 2)) {
    add(refs, seen, comparison.comparison_id, `Completed comparison ${comparison.comparison_id} across ${comparison.arms.join(' and ')}.`);
  }
  if (comparisonBundle.proposed) {
    const p = comparisonBundle.proposed;
    const costText =
      p.estimated_cost_usd !== undefined
        ? ` Estimated test cost ${money(p.estimated_cost_usd)} against ${money(p.available_for_test_usd)} left after rollout.`
        : '';
    const timingText =
      p.estimated_result_date && p.fits_deadline === false
        ? ` Projected settlement ${p.estimated_result_date} misses the stated deadline.`
        : p.estimated_result_date && p.fits_deadline === true
          ? ` Projected settlement ${p.estimated_result_date} meets the stated deadline.`
          : '';
    add(refs, seen, req.case_id, `Proposed test varies ${p.varied.join(', ')}.${costText}${timingText}`);
  }

  // Creative sources.
  for (const rec of creative) {
    const candidate =
      funded.find((f) => f.candidate.adId === rec.ad_variant_id)?.candidate ||
      (plan.candidates || []).find((c) => c.adId === rec.ad_variant_id);
    const segmentId = rec.source_id;
    if (segmentId && /^video-segment_/.test(segmentId)) {
      add(refs, seen, segmentId, `Video segment ${rec.reference} supported the ${rec.element} recommendation.`);
    } else if (candidate) {
      const delivery = candidate.deliveries[candidate.deliveries.length - 1];
      add(refs, seen, delivery?.delivery_id, `Creative reference for ${rec.ad_variant_id}: ${rec.reference}.`);
    }
  }

  return refs;
}

module.exports = { buildEvidence, label, money };
