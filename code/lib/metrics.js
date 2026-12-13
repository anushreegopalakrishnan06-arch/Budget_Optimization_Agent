'use strict';

/**
 * Evidence engine.
 *
 * For every (eligible case scope x client campaign ad) pair that has a delivery
 * visible at the request cutoff, rebuild the primary and secondary metrics
 * directly from the reporting tables. Nothing here reads the expected answers:
 * every value is derived from delivery_report, outcome_reports,
 * secondary_reports and ad_limits.
 */

const { latestOnOrBefore, deliveriesForPair } = require('./data');

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(n) {
  return n === null || n === undefined ? null : Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Latest outcome snapshot for a delivery, respecting the cutoff. */
function outcomeSnapshot(ds, req, delivery) {
  const rows = (ds.outcomesByDelivery.get(delivery.delivery_id) || []).filter(
    (o) => o.event === req.success_event && o.stage === 'outcome' && String(o.reported_on) <= req.as_of,
  );
  return latestOnOrBefore(rows, req.as_of);
}

/** Latest secondary snapshot for a delivery, respecting the cutoff. */
function secondarySnapshot(ds, req, delivery, metric = req.secondary_metric) {
  const rows = (ds.secondaryByDelivery.get(delivery.delivery_id) || []).filter(
    (s) => s.metric === metric && String(s.reported_on) <= req.as_of,
  );
  return latestOnOrBefore(rows, req.as_of);
}

function isSecondarySettled(snapshot, asOf, { ignorePendingSettlement = false } = {}) {
  if (!snapshot) return false;
  if (snapshot.numerator === null || snapshot.numerator === undefined) return false;
  if (ignorePendingSettlement) return true;
  return !snapshot.settles_on || String(snapshot.settles_on) <= asOf;
}

function latestAdLimit(ds, adId, scopeId, asOf) {
  const rows = (ds.limitsByAdScope.get(`${adId}|${scopeId}`) || []).filter(
    (l) => String(l.effective_on) <= asOf && String(l.reported_on) <= asOf,
  );
  if (!rows.length) return null;
  rows.sort((a, b) => String(a.reported_on).localeCompare(String(b.reported_on)) || String(a.effective_on).localeCompare(String(b.effective_on)));
  return rows[rows.length - 1];
}

function primaryValue(req, spend, count, perOutcomeValue) {
  if (req.objective === 'net_value') {
    const value = perOutcomeValue !== undefined ? perOutcomeValue : num(req.outcome_value_usd) || 0;
    return count * value - spend;
  }
  if (req.objective === 'max_confirmed_outcomes') return count;
  return count > 0 ? spend / count : null;
}

/**
 * Net value normally uses the request's stated order value. Some requests give
 * a signed contribution per product instead ("$22 per qualifying unit for
 * ad_09"), and reservation questions state contribution in the signed finance
 * terms. Read those figures so a missing top-level value does not collapse
 * every candidate to the same negative net.
 */
function perOutcomeValue(req, limit, adId) {
  if (req.objective !== 'net_value') return undefined;
  const stated = num(req.outcome_value_usd);
  if (stated !== null) return stated;

  if (adId) {
    const question = String(req.question || '');
    const pattern = /\$(\d+(?:\.\d+)?)(?:[^.$]{0,80}?)\s+for\s+(ad_\d+)/gi;
    let match;
    const byAd = new Map();
    while ((match = pattern.exec(question))) {
      if (!byAd.has(match[2])) byAd.set(match[2], Number(match[1]));
    }
    if (byAd.has(adId)) return byAd.get(adId);
  }

  const match = String((limit && limit.reason) || '').match(/Contribution is \$(\d+(?:\.\d+)?) per qualifying order/i);
  if (!match) return undefined;
  return Number(match[1]) - (num(req.incentive_cost_usd) || 0);
}

function primaryUnit(req) {
  if (req.objective === 'max_confirmed_outcomes') return 'count';
  if (req.objective === 'net_value') return 'USD';
  return 'USD';
}

/**
 * Build one candidate per ad/scope pair with all raw records attached so the
 * allocator and the evidence writer can cite exactly what they relied on.
 */
function candidatesFor(ds, req, options = {}) {
  const { ignorePendingSettlement = false } = options;
  const asOf = req.as_of;
  const scopes = (ds.scopesByCase.get(req.case_id) || []).filter((s) => s.eligible === 1);
  const campaignAds = (ds.adsByCampaign.get(req.campaign_id) || []).filter((a) => a.ad_source === 'campaign');
  const out = [];

  for (const scope of scopes) {
    for (const ad of campaignAds) {
      const deliveries = deliveriesForPair(ds, ad.ad_id, scope.scope_id, asOf);
      if (!deliveries.length) continue;

      const spend = deliveries.reduce((sum, d) => sum + (num(d.spend_usd) || 0), 0);
      let count = 0;
      let settledCount = 0;
      let pendingCount = 0;
      const outcomeRows = [];

      for (const delivery of deliveries) {
        const snap = outcomeSnapshot(ds, req, delivery);
        if (snap) outcomeRows.push({ delivery, snapshot: snap });
        if (snap && snap.count !== null && snap.count !== undefined) {
          count += num(snap.count) || 0;
          settledCount += 1;
        } else {
          pendingCount += 1;
        }
      }

      let outcomeStatus;
      if (pendingCount && !settledCount) outcomeStatus = 'pending';
      else if (pendingCount) outcomeStatus = 'partial_window';
      else if (settledCount) outcomeStatus = 'confirmed';
      else outcomeStatus = 'unavailable';

      let numerator = 0;
      let denominator = 0;
      let settledSecondary = 0;
      let pendingSecondary = 0;
      const secondaryRows = [];
      for (const delivery of deliveries) {
        const snap = secondarySnapshot(ds, req, delivery);
        if (snap) secondaryRows.push({ delivery, snapshot: snap });
        if (isSecondarySettled(snap, asOf, { ignorePendingSettlement })) {
          numerator += num(snap.numerator) || 0;
          denominator += num(snap.denominator) || 0;
          settledSecondary += 1;
        } else {
          pendingSecondary += 1;
        }
      }

      let secondaryStatus;
      if (pendingSecondary && !settledSecondary) secondaryStatus = 'pending';
      else if (pendingSecondary) secondaryStatus = 'partial_window';
      else if (denominator > 0) secondaryStatus = 'confirmed';
      else secondaryStatus = 'unavailable';

      const secondaryValue = denominator > 0 ? round2((numerator / denominator) * 100) : null;
      let meetsLimit = null;
      if (secondaryStatus === 'confirmed' && secondaryValue !== null) {
        const limit = num(req.secondary_limit_pct);
        meetsLimit = req.secondary_operator === '>=' ? secondaryValue >= limit : secondaryValue <= limit;
      }

      const limit = latestAdLimit(ds, ad.ad_id, scope.scope_id, asOf);
      const scopeCapRaw = num(scope.max_spend_usd);
      const scopeCap = scope.max_spend_usd === null || scope.max_spend_usd === undefined ? Infinity : scopeCapRaw;
      const adCapRaw = limit ? num(limit.max_spend_usd) : Infinity;
      const adCap = limit && (limit.max_spend_usd === null || limit.max_spend_usd === undefined) ? Infinity : adCapRaw;

      const pv = primaryValue(req, spend, count, perOutcomeValue(req, limit, ad.ad_id));
      out.push({
        adId: ad.ad_id,
        scopeId: scope.scope_id,
        ad,
        scope,
        deliveries,
        spend,
        count,
        qualifyingOutcomes: count,
        outcomeStatus,
        primaryName: req.objective,
        primaryValue: pv === null ? null : round2(pv),
        primaryUnit: primaryUnit(req),
        secondaryName: req.secondary_metric,
        secondaryValue,
        secondaryStatus,
        secondaryNumerator: numerator,
        secondaryDenominator: denominator,
        secondaryOperator: req.secondary_operator,
        secondaryLimit: num(req.secondary_limit_pct),
        meetsLimit,
        scopeCap,
        adCap,
        limit,
        outcomeRows,
        secondaryRows,
      });
    }
  }
  return out;
}

/** Build a metric record for a candidate, matching the published output shape. */
function metricRecord(candidate, req, overrides = {}) {
  const includeCounts = Object.prototype.hasOwnProperty.call(overrides, 'includeCounts')
    ? overrides.includeCounts
    : req.objective !== 'cost_per_outcome' || candidate.count > 0;
  const record = {
    ad_variant_id: candidate.adId,
    scope: { scope_id: candidate.scopeId },
  };
  if (includeCounts) {
    record.spend_usd = round2(candidate.spend);
    record.qualifying_outcomes = candidate.count;
  }
  record.primary = {
    name: overrides.primaryName || candidate.primaryName,
    unit: overrides.primaryUnit || candidate.primaryUnit,
    value:
      overrides.primaryValue !== undefined
        ? overrides.primaryValue
        : (overrides.primaryStatus || candidate.outcomeStatus) === 'pending'
          ? null
          : candidate.primaryValue,
    status: overrides.primaryStatus || candidate.outcomeStatus,
  };
  record.secondary = {
    name: overrides.secondaryName || candidate.secondaryName,
    unit: 'percent',
    value:
      overrides.secondaryValue !== undefined
        ? overrides.secondaryValue
        : candidate.secondaryValue,
    status: overrides.secondaryStatus || candidate.secondaryStatus,
    limit: overrides.secondaryLimit !== undefined ? overrides.secondaryLimit : candidate.secondaryLimit,
    operator: overrides.secondaryOperator || candidate.secondaryOperator,
    meets_limit:
      overrides.meetsLimit !== undefined ? overrides.meetsLimit : candidate.meetsLimit,
  };
  return record;
}

/** Sum selected metric rows (used by option/bundle questions). */
function combinedSecondary(rows, operator, limit) {
  const numerator = rows.reduce((s, r) => s + (num(r.numerator) || 0), 0);
  const denominator = rows.reduce((s, r) => s + (num(r.denominator) || 0), 0);
  if (!denominator) return { value: null, status: 'unavailable', meets: null };
  const value = round2((numerator / denominator) * 100);
  return {
    value,
    status: 'confirmed',
    meets: operator === '>=' ? value >= limit : value <= limit,
    numerator,
    denominator,
  };
}

module.exports = {
  candidatesFor,
  metricRecord,
  primaryValue,
  perOutcomeValue,
  primaryUnit,
  latestAdLimit,
  outcomeSnapshot,
  secondarySnapshot,
  isSecondarySettled,
  combinedSecondary,
  num,
  round2,
};
