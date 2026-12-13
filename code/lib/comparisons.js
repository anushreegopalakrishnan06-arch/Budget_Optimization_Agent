'use strict';

/**
 * Comparison writer.
 *
 * Completed tests are reconstructed from ab_tests plus the same delivery,
 * outcome and secondary records the planner uses. Proposed tests are only
 * emitted when the request asks for one; their cost and timing fields are
 * filled from the prices in the request and the budget left after rollout.
 */

const { num, round2, outcomeSnapshot, secondarySnapshot, isSecondarySettled } = require('./metrics');
const { firstCopyLine } = require('./creative');
const { parseTestPricing } = require('./questions');

function fmtMoney(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a';
  const n = Number(value);
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

function fmtPct(value) {
  if (value === null || value === undefined) return 'pending';
  const n = Number(value);
  return `${Number.isInteger(n) ? n : n.toFixed(2)}%`;
}

function compact(text, max = 220) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const BOILERPLATE = /^(this is the .*? (control|treatment)|the caption opens with|the button reads|the ad has no cta|arm [ab] (contains|received)|the incumbent retains)/i;

/**
 * The design record packs the change into the last sentence or two after a
 * block of boilerplate about the control. Pull out only the sentences that
 * describe what actually differs, so `varied` is readable.
 */
function describeChanges(change) {
  const text = String(change || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  if (/incumbent retains the original first sentence/i.test(text)) {
    return ['copy held the incumbent\'s original first sentence (no change)'];
  }
  const sentences = text
    .split(/(?<=\.)\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !BOILERPLATE.test(s));
  const changes = sentences.filter((s) =>
    /changed|added|removed|introduc|replaced|versus|from .+ to /i.test(s),
  );
  const pick = (changes.length ? changes : sentences).slice(0, 2);
  return pick.map((s) => compact(s.replace(/^arm [ab] contains the change\.\s*/i, ''), 180));
}

/** Turn "Both arms shared audience, platform, ... and total arm spend." into a list. */
function parseHeldFixed(text) {
  const match = String(text || '').match(/shared ([^.]+)\./i);
  if (!match) return ['audience', 'placement', 'offer', 'spend', 'copy', 'CTA'];
  const parts = match[1]
    .split(/,\s*(?:and\s+)?|\s+and\s+/i)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 3 && s.length <= 40);
  return parts.slice(0, 9);
}

function armResult(ds, req, row) {
  const delivery = ds.deliveriesById.get(row.delivery_id);
  if (!delivery) return null;
  const ad = ds.adsById.get(delivery.ad_id);
  const outcome = outcomeSnapshot(ds, req, delivery);
  const secondary = secondarySnapshot(ds, req, delivery);
  const spend = num(delivery.spend_usd) || 0;
  const count = outcome && outcome.count !== null ? num(outcome.count) : null;
  const cost = count && count > 0 ? spend / count : null;
  let secondaryValue = null;
  let pending = false;
  let settles = null;
  if (secondary && secondary.numerator !== null && secondary.denominator) {
    secondaryValue = round2((num(secondary.numerator) / num(secondary.denominator)) * 100);
    if (secondary.settles_on && String(secondary.settles_on) > req.as_of) pending = true;
    settles = secondary.settles_on || null;
  } else if (secondary) {
    pending = true;
    settles = secondary.settles_on || null;
  } else {
    pending = true;
  }
  const meets =
    !pending && secondaryValue !== null
      ? req.secondary_operator === '>='
        ? secondaryValue >= num(req.secondary_limit_pct)
        : secondaryValue <= num(req.secondary_limit_pct)
      : null;
  return {
    row,
    delivery,
    ad,
    spend,
    count,
    cost: cost === null ? null : round2(cost),
    secondaryValue,
    secondaryPending: pending,
    settles,
    meets,
  };
}

function completedComparisons(ds, req) {
  const scopes = new Set((ds.scopesByCase.get(req.case_id) || []).filter((s) => s.eligible === 1).map((s) => s.scope_id));
  const ids = new Set();
  for (const scopeId of scopes) {
    for (const delivery of ds.deliveriesByScope.get(scopeId) || []) {
      if (String(delivery.delivery_date) > req.as_of) continue;
      const comparisonId = ds.comparisonsByDelivery.get(delivery.delivery_id);
      if (comparisonId) ids.add(comparisonId);
    }
  }
  const out = [];
  for (const comparisonId of [...ids].sort()) {
    const rows = (ds.comparisons.get(comparisonId) || []).filter(
      (r) => String(r.reported_on || '') <= req.as_of,
    );
    if (rows.length < 2) continue;
    const arms = rows.map((row) => armResult(ds, req, row)).filter(Boolean);
    if (arms.length < 2) continue;
    const pieces = arms.map((arm, i) => {
      const label = arms.length === 2 ? (i === 0 ? 'Arm A' : 'Arm B') : `Arm ${String.fromCharCode(65 + i)}`;
      const costText = arm.cost === null ? 'no settled outcome count' : `${fmtMoney(arm.cost)} per outcome`;
      const secText =
        arm.secondaryPending
          ? `${req.secondary_metric} pending${arm.settles ? ` until ${arm.settles}` : ''}`
          : `${req.secondary_metric} ${fmtPct(arm.secondaryValue)} (${arm.meets ? 'passes' : 'misses'} the ${req.secondary_limit_pct}% limit)`;
      return `${label} spent ${fmtMoney(arm.spend)} for ${arm.count ?? 'pending'} outcomes, ${costText}; ${secText}.`;
    });
    const settled = arms.filter((a) => a.count !== null && a.meets !== null);
    let conclusion = '';
    if (settled.length === 2) {
      const best = [...settled].sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity))[0];
      const cheapest = settled.sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity))[0];
      const passing = settled.filter((a) => a.meets);
      conclusion = passing.length
        ? ` ${passing.length === 1 ? 'Only the passing arm' : 'The passing arms'} can be funded under the ${req.secondary_limit_pct}% limit; ${cheapest === passing[0] ? 'it is also the cheaper pass' : 'the cheaper arm does not pass'}.`
        : ` Neither arm passes the ${req.secondary_limit_pct}% limit, so the comparison does not support an increase.`;
      if (best.cost !== null) conclusion += ` The lowest settled cost is ${fmtMoney(best.cost)} per outcome.`;
    } else {
      conclusion = ' At least one arm is still pending at the cutoff, so the result cannot change today’s allocation.';
    }
    out.push({
      status: 'analyzed',
      comparison_id: comparisonId,
      arms: arms.map((a) => a.row.arm_id),
      varied: describeChanges(rows[0].changed_element),
      held_fixed: parseHeldFixed(rows[0].held_fixed),
      finding: compact(pieces.join(' ') + conclusion, 700),
      _arms: arms,
    });
  }
  return out;
}

function wantsProposedTest(req) {
  const q = req.question;
  // A test proposal is an explicit request to design, price, run or revise a
  // comparison. Test-mode tracking language ("assigned test-mode checkout",
  // "test link", "passing test result") describes the success event instead and
  // is deliberately excluded from these patterns.
  return /a\/b (?:test|design)|design (?:a|an|the)? [^.]{0,60}(?:comparison|test)|recommend (?:a|an|the)? [^.]{0,80}?(?:test|comparison)|(?:suggest|give|price|run|finance|buy|reserve|revise|sketch) (?:a|an|the)? [^.]{0,60}(?:test|experiment|comparison)|meaningful [^.]{0,40}(?:test|experiment)|two-arm [^.]{0,60}test|follow-up (?:that|to) |what [^.]{0,60}?\btest\b|propose|follow-up (?:creative )?(?:a\/b )?(?:test|comparison)|which result would change|how would you test|\btest (?:a|an|the|whether|two)/i.test(q);
}

function daysBetween(a, b) {
  return Math.round((b - a) / 86400000);
}

function dateFromParts(year, month, day) {
  return Date.UTC(year, month, day);
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function yearFor(req) {
  return Number(String(req.decision_deadline || req.as_of || '').slice(0, 4)) || new Date().getUTCFullYear();
}

/** Build an absolute date from a month/day pair, rolling into next year if it
 * would otherwise sit far in the past relative to the request cutoff. */
function absoluteDate(parts, req) {
  if (!parts) return null;
  const base = dateFromParts(yearFor(req), parts.month, parts.day);
  const asOf = Date.parse(`${req.as_of}T00:00:00Z`);
  return Number.isFinite(asOf) && base < asOf - 180 * 86400000 ? dateFromParts(yearFor(req) + 1, parts.month, parts.day) : base;
}

function monthDay(text) {
  const m = String(text || '').match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b/i,
  );
  if (!m) return null;
  const months = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  return { month: months.indexOf(m[1].toLowerCase()), day: Number(m[2]) };
}

function isoOrMonthDay(text) {
  const iso = String(text || '').match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  return null;
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function smallNumber(value) {
  if (value === null || value === undefined) return null;
  const key = String(value).trim().toLowerCase();
  return key in NUMBER_WORDS ? NUMBER_WORDS[key] : Number(key);
}

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Pick the market named for the test, falling back to the first funded one. */
function testScopeFor(ds, req, plan) {
  const scopes = ds.scopesByCase.get(req.case_id) || [];
  const q = String(req.question || '');
  const patterns = [
    /\btest(?:ing)? (?:slot )?in ([A-Z][A-Za-zÀ-ÿ .&'’\-]{2,40}?)(?:\s+using|\s+after|\s+to|\s+and|\s+for|[.,;]|$)/,
    /\b(?:experiment|test|slot) in ([A-Z][A-Za-zÀ-ÿ .&'’\-]{2,40}?)(?:\s+using|\s+after|\s+to|\s+and|\s+for|[.,;]|$)/,
    /\b(?:a|an|the|separate) ([A-Z][A-Za-zÀ-ÿ .&'’\-]{2,30}?) (?:test|video experiment|experiment)\b/,
    /\b([A-Z][A-Za-zÀ-ÿ .&'’\-]{2,30}?) video experiment\b/,
    /\b([A-Z][A-Za-zÀ-ÿ .&'’\-]{2,30}?) test\b/,
  ];
  let named = null;
  for (const pattern of patterns) {
    const m = q.match(pattern);
    if (!m) continue;
    const candidate = m[1].replace(/\b(?:video|model-check|opening|text-only)\s+/i, '').trim();
    if (/^(?:the|a|an|one|two|separate|meaningful)$/i.test(candidate)) continue;
    named = candidate;
    break;
  }
  if (named) {
    const target = normalize(named);
    const hit = scopes.find((s) => {
      const region = normalize(s.region);
      return region === target || region.includes(target) || target.includes(region);
    });
    if (hit) return hit;
  }
  return plan.allocations[0]?.candidate?.scope || scopes[0] || null;
}

/** Latest signed limit note that carries test prices for this case. */
function signedTestNote(ds, req, scopeId) {
  const scopes = ds.scopesByCase.get(req.case_id) || [];
  const wanted = new Set(
    (scopeId ? scopes.filter((s) => s.scope_id === scopeId) : scopes).map((s) => s.scope_id),
  );
  let best = null;
  for (const limit of ds.limits) {
    if (!wanted.has(limit.scope_id)) continue;
    if (String(limit.reported_on || '') > req.as_of) continue;
    const reason = String(limit.reason || '');
    if (!/\$\d/.test(reason)) continue;
    if (!/(per arm|each arm|media floor|setup|readout|slot)/i.test(reason)) continue;
    const key = `${limit.reported_on || ''}|${limit.effective_on || ''}`;
    if (!best || key >= best.key) best = { key, limit };
  }
  return best ? best.limit : null;
}

function parseSlot(segment, label, req, shared) {
  const pricing = parseTestPricing(segment, req);
  const sample =
    segment.match(/(?:must book|slot takes|needs) (\d+) (?:distinct |unique )?(?:eligible )?(?:assigned )?(?:recipients|people|users)/i) ||
    segment.match(/needs (\d+) per arm/i);
  const available =
    segment.match(/(?:with |has )?(\d+) available per arm/i) ||
    segment.match(/(\d+) approved unique users per arm/i);
  const perDay =
    segment.match(/(\d+) assigned per arm per day/i) ||
    segment.match(/(?:delivers|can deliver|assign) (\d+) per arm (?:per|each) day/i) ||
    segment.match(/room to assign (\d+) per arm each day/i);
  const approved = segment.match(/(\d+) approved unique users per arm/i);
  const review =
    segment.match(/allow (\w+) (?:more )?days? after delivery/i) ||
    String(shared || '').match(/allow (\w+) (?:more )?days? after delivery/i);
  const start =
    segment.match(/test slot is ([A-Z][a-z]+ \d{1,2})/i) ||
    segment.match(/start(?:ing)?(?: on)? ([A-Z][a-z]+ \d{1,2})/i) ||
    segment.match(/begins ([A-Z][a-z]+ \d{1,2})/i) ||
    segment.match(/start(?:ing)?(?: on)? (\d{4}-\d{2}-\d{2})/i) ||
    segment.match(/begins (\d{4}-\d{2}-\d{2})/i) ||
    String(shared || '').match(/test slot is ([A-Z][a-z]+ \d{1,2})/i) ||
    String(shared || '').match(/start(?:ing)?(?: on)? ([A-Z][a-z]+ \d{1,2})/i) ||
    String(shared || '').match(/begins ([A-Z][a-z]+ \d{1,2})/i) ||
    String(shared || '').match(/begins (\d{4}-\d{2}-\d{2})/i);
  let startDate = null;
  if (start) {
    startDate = monthDay(start[1]) ? absoluteDate(monthDay(start[1]), req) : isoOrMonthDay(start[1]);
  }
  if (startDate === null) startDate = isoOrMonthDay(segment) || isoOrMonthDay(shared);
  const cost =
    pricing.total !== null && pricing.total !== undefined
      ? pricing.total
      : pricing.perArm !== null && pricing.perArm !== undefined
        ? pricing.perArm * 2 + (pricing.setupFee || 0)
        : null;
  return {
    label,
    cost,
    perArm: pricing.perArm,
    setupFee: pricing.setupFee,
    samplePerArm: sample ? Number(sample[1]) : null,
    availablePerArm: available ? Number(available[1]) : null,
    approvedPerArm: approved ? Number(approved[1]) : null,
    perDay: perDay ? Number(perDay[1]) : null,
    reviewDays: review ? smallNumber(review[1]) : null,
    startDate,
  };
}

function testPlan(ds, req, plan, summary) {
  const scope = testScopeFor(ds, req, plan);
  const pricing = summary.testPricing || {};
  const questionCost =
    pricing.total !== null && pricing.total !== undefined
      ? pricing.total
      : pricing.perArm !== null && pricing.perArm !== undefined
        ? pricing.perArm * 2 + (pricing.setupFee || 0)
        : null;
  const note = questionCost === null ? signedTestNote(ds, req, scope?.scope_id) : null;
  let options = [];
  if (note) {
    const reason = String(note.reason || '');
    const standard = /Standard (?:costs|slot)/i.exec(reason);
    const accelerated = /Accelerated (?:costs|slot)/i.exec(reason);
    if (standard && accelerated && accelerated.index > standard.index) {
      options = [
        parseSlot(reason.slice(standard.index, accelerated.index), 'standard', req, reason),
        parseSlot(reason.slice(accelerated.index), 'accelerated', req, reason),
      ];
    } else {
      options = [parseSlot(reason, 'test', req, reason)];
    }
  } else if (questionCost !== null) {
    options = [{
      label: 'test',
      cost: questionCost,
      perArm: pricing.perArm,
      setupFee: pricing.setupFee,
      samplePerArm: null,
      availablePerArm: null,
      approvedPerArm: null,
      perDay: null,
      reviewDays: null,
      startDate: null,
    }];
  }
  options = options.filter((option) => option.cost !== null && option.cost !== undefined);
  if (!options.length) return null;

  const spent = plan.allocations.reduce((s, a) => s + a.amount, 0);
  const available = round2((num(req.budget_usd) || 0) - spent);
  const deadline = absoluteDate(pricing.deadline, req);
  for (const option of options) {
    option.fitsBudget = option.cost <= available;
    option.sampleFeasible =
      option.samplePerArm === null
        ? null
        : option.samplePerArm <= (option.availablePerArm ?? Infinity) &&
          option.samplePerArm <= (option.approvedPerArm ?? Infinity);
    if (option.startDate !== null && option.perDay && option.samplePerArm !== null) {
      option.deliveryDays = Math.ceil(option.samplePerArm / option.perDay);
      if (option.reviewDays !== null) {
        option.resultDate = option.startDate + (option.deliveryDays + option.reviewDays) * 86400000;
      }
    }
    option.fitsDeadline = deadline && option.resultDate ? option.resultDate <= deadline : null;
  }

  const fullyFeasible = options.filter(
    (o) => o.fitsBudget && o.sampleFeasible !== false && o.fitsDeadline !== false,
  );
  const bySample = (a, b) => (b.samplePerArm || 0) - (a.samplePerArm || 0) || a.cost - b.cost;
  let selected;
  if (fullyFeasible.length) selected = fullyFeasible.sort(bySample)[0];
  else {
    const sampleFeasible = options.filter((o) => o.fitsBudget && o.sampleFeasible !== false);
    const timeFeasible = options.filter((o) => o.fitsBudget && o.fitsDeadline !== false);
    const budgetFeasible = options.filter((o) => o.fitsBudget);
    selected = (sampleFeasible.length ? sampleFeasible : timeFeasible.length ? timeFeasible : budgetFeasible.length ? budgetFeasible : options)
      .sort(bySample)[0];
  }
  return {
    options,
    selected,
    available,
    deadline,
    allFeasible: fullyFeasible.length > 0,
    noFeasibleSlot: fullyFeasible.length === 0 && options.length > 1,
  };
}

function proposedComparison(req, plan, creative, summary, ds) {
  if (!wantsProposedTest(req)) return null;
  const scope = testScopeFor(ds, req, plan);
  const region = scope?.region || 'the approved market';
  const scopeAdIds = new Set(
    plan.allocations.filter((a) => scope && a.scopeId === scope.scope_id).map((a) => a.adId),
  );
  const creativeHit = creative.find((c) => scopeAdIds.has(c.ad_variant_id)) || creative[0];
  const scopedAlloc = plan.allocations.find((a) => scope && a.scopeId === scope.scope_id);
  const adId = creativeHit?.ad_variant_id || scopedAlloc?.adId || plan.allocations[0]?.adId || null;
  const element = creativeHit?.element || (summary.mentionsVideo ? 'video opening' : 'opening / headline');
  const change = creativeHit?.proposed_change || `Test a revised ${element} against the current creative.`;
  const objective = req.objective;
  const decisionRule =
    objective === 'net_value'
      ? `Switch if the test raises net contribution per dollar of spend and ${req.secondary_metric} stays ${req.secondary_operator} ${req.secondary_limit_pct}% after both arms settle.`
      : objective === 'max_confirmed_outcomes'
        ? `Switch if the test raises confirmed outcomes and ${req.secondary_metric} stays ${req.secondary_operator} ${req.secondary_limit_pct}% after both arms settle.`
        : `Switch if the test lowers cost per qualifying outcome and ${req.secondary_metric} stays ${req.secondary_operator} ${req.secondary_limit_pct}% after both arms settle.`;

  // Some requests quote the exact creative question to answer. When they do,
  // mirror that question in the arms instead of proposing an unrelated edit.
  const draft = String(req.question || '').match(/draft creative question is\s*[‘'"]([^’'"]+)[’'"]/i);
  const quoted = draft ? draft[1].replace(/\?$/, '').trim() : null;
  const shouldMatch = quoted ? quoted.match(/^should\s+(.+?)\s+be\s+(.+)$/i) : null;

  // Price and timing come from the request or the signed limit note it points
  // to. They are attached to either shape so a quoted draft question and an
  // open creative edit report the same test economics.
  const test = testPlan(ds, req, plan, summary);
  const fields = {};
  let note = null;
  if (test) {
    const selected = test.selected;
    fields.estimated_cost_usd = round2(selected.cost);
    fields.available_for_test_usd = test.available;
    fields.fits_budget = selected.fitsBudget;
    if (selected.samplePerArm !== null) fields.sample_size_per_arm = selected.samplePerArm;
    if (selected.availablePerArm !== null) fields.available_per_arm = selected.availablePerArm;
    if (selected.resultDate) fields.estimated_result_date = isoDate(selected.resultDate);
    if (test.deadline) fields.fits_deadline = selected.fitsDeadline;
    if (test.options.length > 1) fields.slot = selected.label;

    if (!test.allFeasible && test.options.length > 1) {
      const alternative = test.options.find((o) => o !== selected);
      const reasons = [];
      if (selected.sampleFeasible === false) reasons.push(`the ${selected.label} slot needs ${selected.samplePerArm} people per arm but only ${selected.approvedPerArm ?? selected.availablePerArm} are approved`);
      if (selected.fitsDeadline === false) reasons.push(`the ${selected.label} slot would settle ${isoDate(selected.resultDate)}, after the ${isoDate(test.deadline)} readout`);
      if (alternative && alternative.sampleFeasible === false) reasons.push(`the ${alternative.label} slot needs ${alternative.samplePerArm} per arm but only ${alternative.approvedPerArm ?? alternative.availablePerArm} are approved`);
      if (alternative && alternative.fitsDeadline === false) reasons.push(`the ${alternative.label} slot would settle ${isoDate(alternative.resultDate)}, after the ${isoDate(test.deadline)} readout`);
      if (reasons.length) note = `No slot clears both limits: ${reasons.join('; ')}.`;
    }
  }

  if (shouldMatch) {
    const subject = shouldMatch[1].trim();
    const predicate = shouldMatch[2].trim();
    return {
      status: 'proposed',
      comparison_id: null,
      arms: [`${subject} not ${predicate}`, `${subject} ${predicate}`],
      varied: [`whether ${subject} is ${predicate}`],
      held_fixed: [`${region} audience`, 'copy', 'CTA', 'offer', 'placement', 'spend per arm'],
      decision_rule: decisionRule,
      _change: quoted,
      _test: test,
      _note: note,
      ...fields,
    };
  }

  return {
    status: 'proposed',
    comparison_id: null,
    arms: adId
      ? [`A: ${adId} with its current ${element}`, `B: ${adId} with the proposed ${element} change`]
      : ['A: current creative', `B: current creative with the proposed ${element} change`],
    varied: [element],
    held_fixed: [`${region} audience`, 'copy', 'CTA', 'offer', 'placement', 'spend per arm'],
    decision_rule: decisionRule,
    _change: change,
    _test: test,
    _note: note,
    ...fields,
  };
}

function comparisonsFor(ds, req, plan, candidates, creative, summary) {
  const completed = completedComparisons(ds, req);
  const proposed = proposedComparison(req, plan, creative, summary, ds);
  const list = completed.slice(0, 2);
  if (proposed) list.push(proposed);
  return {
    list: list.map(({ _arms, _change, _test, _note, ...rest }) => rest),
    completed,
    proposed,
  };
}

module.exports = {
  comparisonsFor,
  completedComparisons,
  proposedComparison,
  describeChanges,
  parseHeldFixed,
  fmtMoney,
  fmtPct,
};
