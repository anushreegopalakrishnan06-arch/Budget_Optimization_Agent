'use strict';

/**
 * Allocation.
 *
 * A standard request is a bounded knapsack: rank every settled, limit-passing
 * ad/scope pair by the client's objective, then spend down scope and ad caps.
 * Five request shapes add a rule that a plain ranking cannot express:
 *
 *   BLOCK       the quote is indivisible; project outcomes from it and buy one
 *   RESERVATION the quote is a full-budget alternative; compare net contribution
 *   AUDIT       eligibility is an audited-rate floor, not the usual settled rate
 *   WORST       a pending audit is bounded by its unresolved records
 *   OPTIONS     a small set of fixed bookings with overlap and combined limits
 *
 * Every branch returns the evidence it used so the writer can explain it.
 */

const { candidatesFor, num, round2 } = require('./metrics');

function score(candidate, req) {
  if (req.objective === 'net_value') {
    return candidate.spend > 0 ? (candidate.primaryValue || 0) / candidate.spend : -Infinity;
  }
  if (req.objective === 'max_confirmed_outcomes') return candidate.primaryValue || 0;
  return candidate.primaryValue === null ? -Infinity : -candidate.primaryValue;
}

function rankCandidates(candidates, req) {
  return [...candidates].sort((a, b) => {
    const diff = score(b, req) - score(a, req);
    if (diff !== 0) return diff;
    return String(a.adId).localeCompare(String(b.adId)) || String(a.scopeId).localeCompare(String(b.scopeId));
  });
}

function validCandidate(candidate) {
  return (
    candidate.meetsLimit === true &&
    candidate.count > 0 &&
    candidate.primaryValue !== null &&
    candidate.scopeCap > 0 &&
    candidate.adCap > 0
  );
}

function spendDown(req, candidates) {
  let budget = num(req.budget_usd) || 0;
  const scopeRemaining = new Map();
  const allocations = [];
  const rejected = [];

  for (const candidate of rankCandidates(candidates, req)) {
    if (!validCandidate(candidate)) {
      rejected.push(candidate);
      continue;
    }
    if (!scopeRemaining.has(candidate.scopeId)) scopeRemaining.set(candidate.scopeId, candidate.scopeCap);
    const scopeLeft = scopeRemaining.get(candidate.scopeId);
    const amount = Math.min(scopeLeft, candidate.adCap, budget);
    if (!(amount > 0.004)) continue;
    const rounded = round2(amount);
    allocations.push({
      adId: candidate.adId,
      scopeId: candidate.scopeId,
      amount: rounded,
      candidate,
    });
    scopeRemaining.set(candidate.scopeId, scopeLeft - rounded);
    budget = round2(budget - rounded);
  }

  // Keep allocation order identical to the published worked plans: by amount
  // descending then ad id, so the CSV is stable across runs.
  allocations.sort((a, b) => b.amount - a.amount || String(a.adId).localeCompare(String(b.adId)));
  return { allocations, unallocated: round2(Math.max(0, budget)), rejected, scopeRemaining };
}

function findBlockQuote(candidate) {
  if (!candidate.limit) return null;
  const reason = String(candidate.limit.reason || '');
  if (!/indivisible|full block|signed.*booking/i.test(reason)) return null;
  const quote = num(candidate.limit.max_spend_usd);
  return quote && quote > 0 ? quote : null;
}

function allocateBlock(req, candidates) {
  const projected = [];
  for (const candidate of candidates) {
    const quote = findBlockQuote(candidate);
    if (!quote || quote > (num(req.budget_usd) || 0)) continue;
    if (!(candidate.spend > 0)) continue;
    const projectedCount = Math.floor((quote * candidate.count) / candidate.spend);
    projected.push({
      ...candidate,
      quote,
      projectedCount,
      valid: candidate.meetsLimit === true && projectedCount > 0,
    });
  }
  projected.sort(
    (a, b) =>
      Number(b.valid) - Number(a.valid) ||
      b.projectedCount - a.projectedCount ||
      b.quote - a.quote ||
      String(a.adId).localeCompare(String(b.adId)),
  );
  const choice = projected.find((c) => c.valid);
  if (!choice) {
    return { allocations: [], unallocated: round2(num(req.budget_usd) || 0), projected, rejected: candidates };
  }
  return {
    allocations: [
      {
        adId: choice.adId,
        scopeId: choice.scopeId,
        amount: round2(choice.quote),
        candidate: choice,
        projectedCount: choice.projectedCount,
        projectedStatus: 'projected',
      },
    ],
    unallocated: round2((num(req.budget_usd) || 0) - choice.quote),
    projected,
    rejected: candidates.filter((c) => c !== choice),
    choice,
  };
}

function contributionFromLimit(limit) {
  if (!limit) return null;
  const m = String(limit.reason || '').match(/Contribution is \$(\d+(?:\.\d+)?) per qualifying order/i);
  return m ? Number(m[1]) : null;
}

function allocateReservation(req, candidates, family) {
  const incentive = family.incentive ?? 0;
  const evaluated = [];
  for (const candidate of candidates) {
    const contribution = contributionFromLimit(candidate.limit);
    const price = candidate.limit ? num(candidate.limit.max_spend_usd) : null;
    if (!contribution || !price || price > (num(req.budget_usd) || 0) || !(candidate.spend > 0)) continue;
    const projectedCount = Math.floor((price * candidate.count) / candidate.spend);
    const net = projectedCount * (contribution - incentive) - price;
    evaluated.push({ ...candidate, contribution, price, projectedCount, net: round2(net), valid: candidate.meetsLimit === true && projectedCount > 0 && net > 0 });
  }
  evaluated.sort(
    (a, b) =>
      Number(b.valid) - Number(a.valid) ||
      b.net - a.net ||
      b.projectedCount - a.projectedCount ||
      String(a.adId).localeCompare(String(b.adId)),
  );
  const choice = evaluated.find((c) => c.valid);
  if (!choice) {
    return { allocations: [], unallocated: round2(num(req.budget_usd) || 0), evaluated, rejected: candidates };
  }
  return {
    allocations: [
      {
        adId: choice.adId,
        scopeId: choice.scopeId,
        amount: round2(choice.price),
        candidate: choice,
        projectedCount: choice.projectedCount,
        projectedNet: choice.net,
        contribution: choice.contribution,
        projectedStatus: 'projected',
      },
    ],
    unallocated: round2((num(req.budget_usd) || 0) - choice.price),
    evaluated,
    rejected: candidates.filter((c) => c !== choice),
    choice,
  };
}

function latestLiveMode(ds, req, candidate) {
  const rows = [];
  for (const delivery of candidate.deliveries) {
    const snaps = (ds.secondaryByDelivery.get(delivery.delivery_id) || []).filter(
      (s) => s.metric === 'live_mode_misrouting_rate' && String(s.reported_on) <= req.as_of,
    );
    snaps.sort((a, b) => String(a.reported_on).localeCompare(String(b.reported_on)));
    rows.push({ delivery, snapshot: snaps[snaps.length - 1] || null });
  }
  return rows;
}

function allocateAudit(ds, req, family) {
  const audited = candidatesFor(ds, req, { ignorePendingSettlement: true });
  const threshold = family.audit.thresholdPct ?? num(req.secondary_limit_pct);
  const valid = [];
  const rejected = [];
  for (const candidate of audited) {
    // A pending numerator cannot establish the floor; a published numerator is
    // used even when reconciliation is still marked pending.
    const hasValue = candidate.secondaryValue !== null && candidate.secondaryNumerator !== null;
    const meets = hasValue && candidate.secondaryValue >= threshold;
    let cleanLiveMode = true;
    let liveModeRows = null;
    if (family.audit.requiresCleanLiveMode) {
      liveModeRows = latestLiveMode(ds, req, candidate);
      cleanLiveMode = liveModeRows.length > 0 && liveModeRows.every((row) => row.snapshot && row.snapshot.numerator === 0 && row.snapshot.denominator > 0);
    }
    const ok = meets && cleanLiveMode && candidate.count > 0;
    const enriched = { ...candidate, auditThresholdPct: threshold, auditMeets: meets, liveModeRows, cleanLiveMode, auditPass: ok };
    if (ok) valid.push(enriched);
    else rejected.push(enriched);
  }
  const spent = spendDown(req, valid);
  return {
    ...spent,
    candidates: audited,
    auditThresholdPct: threshold,
    rejected: rejected.concat(spent.rejected),
  };
}

function allocateWorst(req, candidates, family) {
  const facts = family.worstCase;
  if (!facts) return spendDown(req, candidates);
  const overrides = new Map();
  const enriched = candidates.map((candidate) => {
    const rowDenominator = Math.max(
      0,
      ...candidate.secondaryRows.map((row) => (row.snapshot ? num(row.snapshot.denominator) || 0 : 0)),
    );
    // Only the delivery with an unresolved audit is being bounded; the other
    // arm's settled rate is not a substitute for the requested check.
    if (
      candidate.secondaryValue === null &&
      (candidate.secondaryDenominator > 0 || rowDenominator > 0) &&
      candidate.secondaryRows.some((row) => row.snapshot && row.snapshot.settles_on && String(row.snapshot.settles_on) > req.as_of)
    ) {
      const denominator = facts.denominator || candidate.secondaryDenominator || rowDenominator;
      const known = facts.knownMisroutes || 0;
      const worst = round2(((known + (facts.unresolved || 0)) / denominator) * 100);
      const best = round2((known / denominator) * 100);
      const limit = num(req.secondary_limit_pct);
      const meets = worst <= limit;
      const projected = {
        ...candidate,
        secondaryValue: worst,
        secondaryStatus: 'projected',
        meetsLimit: meets,
        worstCase: { best, worst, knownMisroutes: known, unresolved: facts.unresolved, denominator },
      };
      overrides.set(`${candidate.adId}|${candidate.scopeId}`, projected);
      return projected;
    }
    return candidate;
  });
  const pending = enriched.filter((candidate) => candidate.worstCase);
  if (!pending.length) return { allocations: [], unallocated: round2(num(req.budget_usd) || 0), candidates: enriched, worstOverrides: overrides };
  const result = spendDown(req, pending);
  return { ...result, candidates: enriched, worstOverrides: overrides };
}

function marketForScope(scope, caseScopes) {
  return String(scope.region || '').toLowerCase();
}

function findScopeForMarket(req, ds, market, adId) {
  const scopes = (ds.scopesByCase.get(req.case_id) || []).filter((s) => s.eligible === 1);
  const wanted = String(market || '').trim().toLowerCase();
  const exact = scopes.find((s) => String(s.region || '').toLowerCase() === wanted);
  if (exact) return exact;
  const partial = scopes.find(
    (s) => String(s.region || '').toLowerCase().includes(wanted) || wanted.includes(String(s.region || '').toLowerCase()),
  );
  if (partial) return partial;
  // Fall back to a scope that actually carries a delivery for this ad.
  return scopes.find((s) =>
    (ds.deliveriesByAdScope.get(`${adId}|${s.scope_id}`) || []).some((d) => String(d.delivery_date) <= req.as_of),
  );
}

function allocateOptions(ds, req, family) {
  const spec = family.options;
  if (!spec || !spec.options.length) return { allocations: [], unallocated: round2(num(req.budget_usd) || 0), options: [] };
  const budget = num(req.budget_usd) || 0;
  const overallLimit = num(req.secondary_limit_pct);
  const perMarketCap = spec.perMarketCapPct;
  const options = spec.options.map((option) => {
    const components = option.components.map((component) => {
      const scope = findScopeForMarket(req, ds, component.market, component.adId);
      const limit = scope
        ? (ds.limitsByAdScope.get(`${component.adId}|${scope.scope_id}`) || [])
            .filter((l) => String(l.effective_on) <= req.as_of && String(l.reported_on) <= req.as_of)
            .sort((a, b) => String(a.reported_on).localeCompare(String(b.reported_on)))
            .pop()
        : null;
      return {
        ...component,
        scopeId: scope ? scope.scope_id : null,
        scopeCap: scope && scope.max_spend_usd !== null ? num(scope.max_spend_usd) : Infinity,
        adCap: limit && limit.max_spend_usd !== null ? num(limit.max_spend_usd) : Infinity,
        limitId: limit ? limit.limit_id : null,
      };
    });
    return { ...option, components };
  });

  const feasible = [];
  for (let mask = 0; mask < 1 << options.length; mask++) {
    const chosen = options.filter((_, i) => mask & (1 << i));
    if (!chosen.length) continue;
    if (spec.overlapStandalone && chosen.some((o) => o.bundle) && chosen.some((o) => !o.bundle)) continue;
    const spend = chosen.reduce((s, o) => s + o.spend, 0);
    if (spend > budget) continue;
    const capsOk = chosen.every((o) => o.components.every((c) => c.scopeId && c.spend <= c.scopeCap && c.spend <= c.adCap));
    if (!capsOk) continue;
    const installs = chosen.reduce((s, o) => s + o.installs, 0);
    const uninstalls = chosen.reduce((s, o) => s + o.uninstalls, 0);
    const overallRate = installs > 0 ? round2((uninstalls / installs) * 100) : null;
    const overallOk = overallRate === null || overallLimit === null || overallRate <= overallLimit;
    if (!overallOk) continue;
    let marketOk = true;
    if (perMarketCap !== null) {
      for (const option of chosen) {
        for (const fact of option.marketFacts || []) {
          if (fact.installs > 0 && (fact.uninstalls / fact.installs) * 100 > perMarketCap) marketOk = false;
        }
      }
    }
    if (!marketOk) continue;
    feasible.push({ chosen, spend: round2(spend), outcomes: chosen.reduce((s, o) => s + o.outcomes, 0), installs, uninstalls, overallRate });
  }

  feasible.sort((a, b) => b.outcomes - a.outcomes || a.spend - b.spend || b.chosen.length - a.chosen.length);
  const best = feasible[0];
  if (!best) return { allocations: [], unallocated: budget, options, feasible };
  const allocations = [];
  for (const option of best.chosen) {
    for (const component of option.components) {
      allocations.push({
        adId: component.adId,
        scopeId: component.scopeId,
        amount: round2(component.spend),
        projectedCount: component.outcomes,
        projectedStatus: 'projected',
        optionLabel: option.label,
      });
    }
  }
  return { allocations, unallocated: round2(budget - best.spend), options, feasible, choice: best };
}

function allocate(ds, req, candidates, family) {
  switch (family.family) {
    case 'BLOCK':
      return { family: family.family, ...allocateBlock(req, candidates) };
    case 'RESERVATION':
      return { family: family.family, ...allocateReservation(req, candidates, family) };
    case 'AUDIT':
      return { family: family.family, ...allocateAudit(ds, req, family) };
    case 'WORST':
      return { family: family.family, ...allocateWorst(req, candidates, family) };
    case 'OPTIONS':
      return { family: family.family, ...allocateOptions(ds, req, family) };
    default:
      return { family: family.family, ...spendDown(req, candidates) };
  }
}

module.exports = {
  allocate,
  score,
  rankCandidates,
  validCandidate,
  spendDown,
  findBlockQuote,
  contributionFromLimit,
};
