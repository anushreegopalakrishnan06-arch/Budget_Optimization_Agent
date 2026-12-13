'use strict';

/**
 * Rationale writer.
 *
 * The rationale is composed from the numbers that actually drove the plan, so
 * it cannot drift from the allocations. lib/llm.js may rewrite the prose, but
 * the deterministic version below is always grounded in the plan object.
 */

const { num, round2 } = require('./metrics');
const { label, money } = require('./evidence');

function pct(value) {
  if (value === null || value === undefined) return 'pending';
  const n = Number(value);
  return `${Number.isInteger(n) ? n : n.toFixed(2)}%`;
}

function regionOf(candidate) {
  return candidate.scope.region || candidate.scope.country || candidate.scopeId;
}

function objectiveText(req) {
  if (req.objective === 'net_value') return 'net contribution';
  if (req.objective === 'max_confirmed_outcomes') return 'confirmed outcomes';
  return 'cost per qualifying outcome';
}

function standardRationale(req, plan, summary) {
  const funded = plan.allocations
    .map((a) => ({ allocation: a, candidate: a.candidate }))
    .filter((x) => x.candidate);
  const metric = label(req.secondary_metric);

  if (!funded.length) {
    const pending = plan.rejected.filter((c) => c.secondaryValue === null).length;
    const failing = plan.rejected.filter((c) => c.meetsLimit === false).length;
    const why = pending
      ? `${pending} pair${pending === 1 ? ' has' : 's have'} only pending ${metric} evidence at the cutoff`
      : failing
        ? `every settled pair misses the ${metric} limit of ${req.secondary_limit_pct}%`
        : 'no eligible pair has both scope and ad capacity';
    return `No spend is supported today: ${why}, so the full ${money(num(req.budget_usd))} stays unallocated. The plan would change if a missing or pending ${metric} report settles inside the limit, or if an eligible scope or ad cap increases.`;
  }

  const first = funded[0];
  const c = first.candidate;
  const bits = [];
  if (req.objective === 'cost_per_outcome') {
    bits.push(`Fund ${c.adId} in ${regionOf(c)} at ${money(first.allocation.amount)}: it costs ${money(c.primaryValue)} per qualifying outcome`);
  } else if (req.objective === 'net_value') {
    bits.push(`Fund ${c.adId} in ${regionOf(c)} at ${money(first.allocation.amount)}: the historical cohort produced ${money(c.primaryValue)} of net contribution on ${money(c.spend)} of spend`);
  } else {
    bits.push(`Fund ${c.adId} in ${regionOf(c)} at ${money(first.allocation.amount)}: it produced the largest confirmed count, ${c.count} outcomes on ${money(c.spend)} of spend`);
  }
  bits.push(
    c.meetsLimit === true
      ? `and its ${metric} is ${pct(c.secondaryValue)}, inside the ${req.secondary_operator} ${req.secondary_limit_pct}% limit.`
      : `with ${metric} still pending at the cutoff.`,
  );

  if (funded.length > 1) {
    const rest = funded.slice(1).map((f) => `${f.candidate.adId} in ${regionOf(f.candidate)} at ${money(f.allocation.amount)}`).join(', ');
    bits.push(`The remaining budget goes to ${rest}.`);
  }

  const cheaperFail = plan.rejected
    .filter((c2) => c2.meetsLimit === false && c2.primaryValue !== null)
    .sort((a, b) => (a.primaryValue ?? Infinity) - (b.primaryValue ?? Infinity))[0];
  if (cheaperFail) {
    bits.push(
      cheaperFail.adId === c.adId
        ? ''
        : `${cheaperFail.adId} in ${regionOf(cheaperFail)} looks cheaper at ${money(cheaperFail.primaryValue)} per outcome but fails the ${metric} limit at ${pct(cheaperFail.secondaryValue)}.`,
    );
  }

  const pending = plan.rejected
    .filter((c2) => c2.secondaryValue === null)
    .sort((a, b) => (a.primaryValue ?? Infinity) - (b.primaryValue ?? Infinity))[0];
  if (pending) {
    const settle = pending.secondaryRows.map((r) => r.snapshot.settles_on).filter(Boolean).sort()[0];
    bits.push(
      `The pending ${pending.adId} in ${regionOf(pending)} could enter the ranking if its ${metric} settles inside ${req.secondary_limit_pct}%${settle ? ` on ${settle}` : ''}.`,
    );
  }

  if (plan.unallocated > 0.004) {
    const scopeBound = plan.rejected.some((c2) => c2.scopeCap !== Infinity && c2.scopeCap <= 0);
    const why = scopeBound
      ? 'the remaining eligible scopes have no spend capacity'
      : plan.rejected.some((c2) => c2.meetsLimit === false)
        ? `the remaining settled pairs fail the ${metric} limit`
        : pending
          ? `the only remaining evidence is pending`
          : 'the remaining pairs have no scope or ad capacity';
    bits.push(`${money(plan.unallocated)} stays unallocated because ${why}.`);
  }

  return bits.filter(Boolean).join(' ');
}

function blockRationale(req, plan) {
  const choice = plan.allocations[0];
  if (!choice) {
    return `None of the signed blocks is supported: the projected counts or the settled ${label(req.secondary_metric)} check do not clear the limit, so the full ${money(num(req.budget_usd))} stays unallocated.`;
  }
  const c = choice.candidate;
  const other = (plan.projected || []).filter((p) => p !== c && p.valid).sort((a, b) => b.projectedCount - a.projectedCount)[0];
  const bits = [
    `Reserve the ${money(choice.amount)} complete block for ${c.adId} in ${regionOf(c)}. Dividing the signed quote by ${money(c.spend)} of historical spend and applying the ${c.count} qualifying outcomes projects ${choice.projectedCount} whole outcomes, more than any other eligible block.`,
    `Its settled ${label(req.secondary_metric)} is ${pct(c.secondaryValue)}, inside the ${req.secondary_operator} ${req.secondary_limit_pct}% limit.`,
  ];
  if (other) bits.push(`The alternative ${other.adId} block projects only ${other.projectedCount} outcomes.`);
  if (plan.unallocated > 0.004) bits.push(`${money(plan.unallocated)} stays unallocated because the block is indivisible and only one block may be booked.`);
  return bits.join(' ');
}

function reservationRationale(req, plan, summary) {
  const choice = plan.allocations[0];
  if (!choice) {
    const best = (plan.evaluated || []).sort((a, b) => b.net - a.net)[0];
    return `Neither reservation pays back its media cost${best ? ` (the best net is ${money(best.net)} on ${best.adId})` : ''}, so the full ${money(num(req.budget_usd))} stays unallocated. A reservation becomes fundable if its projected outcomes or signed contribution rise enough to produce positive net value.`;
  }
  const c = choice.candidate;
  const other = (plan.evaluated || []).filter((p) => p !== c).sort((a, b) => b.net - a.net)[0];
  const bits = [
    `Use the ${money(choice.amount)} reservation for ${c.adId} in ${regionOf(c)}. It projects ${choice.projectedCount} whole outcomes from ${money(c.spend)} of historical spend.`,
    `At ${money(choice.contribution)} contribution less the ${money(summary.incentive ?? 0)} per-order incentive, the projected net after media is ${money(choice.projectedNet)}.`,
    `The settled ${label(req.secondary_metric)} is ${pct(c.secondaryValue)}, inside the ${req.secondary_operator} ${req.secondary_limit_pct}% limit.`,
  ];
  if (other) bits.push(`The alternative ${other.adId} nets ${money(other.net)}.`);
  if (plan.unallocated > 0.004) bits.push(`${money(plan.unallocated)} stays unallocated because the reservations are full-budget alternatives and at most one is used.`);
  return bits.join(' ');
}

function auditRationale(req, plan, summary) {
  const funded = plan.allocations
    .map((a) => ({ allocation: a, candidate: a.candidate }))
    .filter((x) => x.candidate);
  const threshold = plan.auditThresholdPct ?? summary.audit.thresholdPct ?? req.secondary_limit_pct;
  if (!funded.length) {
    return `No ad clears the ${threshold}% audited ${label(req.secondary_metric)} floor${summary.audit.requiresCleanLiveMode ? ' with zero live-mode misroutes' : ''}, so the ${money(num(req.budget_usd))} stays unallocated. The plan changes if a published audit reaches ${threshold}%${summary.audit.requiresCleanLiveMode ? ' and the separate live-mode review records zero misroutes' : ''}.`;
  }
  const first = funded[0];
  const c = first.candidate;
  const bits = [
    `Fund ${c.adId} in ${regionOf(c)} at ${money(first.allocation.amount)}. Its published audit is ${pct(c.secondaryValue)}, clearing the ${threshold}% floor${summary.audit.requiresCleanLiveMode ? ', and the separate live-mode review records zero misroutes.' : '.'}`,
  ];
  bits.push(
    req.objective === 'cost_per_outcome'
      ? `Among audit-passing ads it has the lowest cost at ${money(c.primaryValue)} per qualifying outcome.`
      : `It ranks first among audit-passing ads on ${objectiveText(req)}.`,
  );
  const rejected = plan.rejected.filter((c2) => c2.auditMeets === false)[0];
  if (rejected) bits.push(`${rejected.adId} is deferred because its audit is ${pct(rejected.secondaryValue)} against the ${threshold}% floor.`);
  if (plan.unallocated > 0.004) bits.push(`${money(plan.unallocated)} stays unallocated because no remaining audit-passing pair has spend capacity.`);
  return bits.join(' ');
}

function worstRationale(req, plan) {
  const choice = plan.allocations[0];
  if (!choice) {
    const pending = (plan.candidates || [])
      .filter((candidate) => candidate.worstCase)
      .sort((a, b) => a.worstCase.worst - b.worstCase.worst)[0];
    if (pending) {
      const w = pending.worstCase;
      const open = w.unresolved || 0;
      const tolerable = Math.max(0, Math.floor((num(req.secondary_limit_pct) / 100) * (w.denominator || 0)) - (w.knownMisroutes || 0));
      const needClear = Math.max(0, open - tolerable);
      const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
      return `The unresolved ${pending.adId} audit records ${plural(w.knownMisroutes || 0, 'known misroute')} among the adjudicated checkouts and ${open} still open, so the best rate is ${pct(w.best)} and the worst is ${pct(w.worst)}. That breaches the ${req.secondary_limit_pct}% limit, so the ${money(num(req.budget_usd))} stays unallocated today. The option can tolerate at most ${tolerable} additional misroute${tolerable === 1 ? '' : 's'}, so it can be released only if at least ${needClear} of the ${open} open checkout${open === 1 ? '' : 's'} settle${needClear === 1 ? 's' : ''} without a misroute.`;
    }
    return `The unresolved audit exceeds the ${req.secondary_limit_pct}% limit, so the ${money(num(req.budget_usd))} stays unallocated today. It can be released if the unresolved checkouts settle without adding enough misroutes to breach the limit.`;
  }
  const c = choice.candidate;
  const w = c.worstCase || {};
  const bits = [
    `Fund ${c.adId} in ${regionOf(c)} at ${money(choice.amount)}.`,
    `Its routing audit has ${w.knownMisroutes ?? 0} known misroutes among the adjudicated checkouts and ${w.unresolved ?? 0} unresolved, so the best rate is ${pct(w.best)} and the worst is ${pct(w.worst)}.`,
    `Because the worst case is at or below the ${req.secondary_limit_pct}% limit, it is safe to commit today; it can tolerate ${Math.max(0, Math.floor((num(req.secondary_limit_pct) / 100) * (w.denominator || 0)) - (w.knownMisroutes || 0))} more misroutes.`,
    `It also has the lower cost per outcome at ${money(c.primaryValue)}.`,
  ];
  return bits.join(' ');
}

function optionsRationale(req, plan, summary) {
  const choice = plan.choice;
  if (!choice) {
    return `No fixed booking set clears the combined ${label(req.secondary_metric)} limit${summary.perMarketCapPct !== null ? ` and the ${summary.perMarketCapPct}% per-market cap` : ''} within ${money(num(req.budget_usd))}, so the budget stays unallocated.`;
  }
  const bits = [
    `Book ${choice.chosen.map((o) => o.label).join(' plus ')} for ${choice.outcomes} projected first fulfilled orders and ${money(choice.spend)}.`,
    `The combined rate is ${pct(choice.overallRate)} against the ${req.secondary_limit_pct}% rollout limit${summary.perMarketCapPct !== null ? `, and each funded market stays inside its ${summary.perMarketCapPct}% cap` : ''}.`,
  ];
  if (plan.unallocated > 0.004) bits.push(`${money(plan.unallocated)} stays unallocated because the options are fixed and cannot be prorated.`);
  const runnerUp = (plan.feasible || []).find((f) => f !== choice);
  if (runnerUp) {
    bits.push(
      `The next best feasible set (${runnerUp.chosen.map((o) => o.label).join(' plus ')}) projects ${runnerUp.outcomes} orders for ${money(runnerUp.spend)}.`,
    );
  }
  const bundle = (plan.feasible || []).find((f) => f.chosen.length === 1 && f.chosen[0].bundle);
  if (bundle && choice.chosen.some((o) => o.bundle)) bits.push(`The bundle is not combined with the standalone buys because it overlaps both.`);
  return bits.join(' ');
}

function buildRationale(req, plan, summary) {
  switch (plan.family) {
    case 'BLOCK':
      return blockRationale(req, plan);
    case 'RESERVATION':
      return reservationRationale(req, plan, summary);
    case 'AUDIT':
      return auditRationale(req, plan, summary);
    case 'WORST':
      return worstRationale(req, plan);
    case 'OPTIONS':
      return optionsRationale(req, plan, summary);
    default:
      return standardRationale(req, plan, summary);
  }
}

module.exports = { buildRationale };
