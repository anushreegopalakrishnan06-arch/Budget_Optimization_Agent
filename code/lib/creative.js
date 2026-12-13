'use strict';

/**
 * Creative interpretation.
 *
 * Video deliveries carry per-segment playback and CTA counts. When a request
 * depends on a video opening, timestamp, or a creative edit, this module picks
 * the segment the evidence favours and turns it into a concrete recommendation.
 * For still image work it falls back to the exact line of copy and CTA, which
 * are the parts of the creative the reporting tables actually expose.
 */

const { num } = require('./metrics');

function msToTimestamp(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function windowLabel(startMs, endMs) {
  return `${msToTimestamp(startMs)}–${msToTimestamp(endMs)}`;
}

function segmentScore(segment) {
  const starts = num(segment.playbacks_at_start) || 0;
  const clicks = num(segment.cta_clicks) || 0;
  return starts > 0 ? clicks / starts : clicks;
}

function bestSegment(ds, delivery) {
  const rows = ds.videoByDelivery.get(delivery.delivery_id) || [];
  if (!rows.length) return null;
  return [...rows].sort((a, b) => segmentScore(b) - segmentScore(a) || (num(b.cta_clicks) || 0) - (num(a.cta_clicks) || 0))[0];
}

function firstCopyLine(ad) {
  const line = String(ad.ad_copy || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  return line.replace(/\.$/, '');
}

function quoteLine(text) {
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function videoRecommendation(ds, req, candidate, summary) {
  const deliveries = candidate.deliveries.filter((d) => (ds.videoByDelivery.get(d.delivery_id) || []).length);
  let chosen = null;
  let delivery = null;
  for (const d of deliveries) {
    const segment = bestSegment(ds, d);
    if (segment && (!chosen || segmentScore(segment) > segmentScore(chosen))) {
      chosen = segment;
      delivery = d;
    }
  }
  if (!chosen) return null;
  const label = windowLabel(chosen.segment_start_ms, chosen.segment_end_ms);
  const clicks = num(chosen.cta_clicks) || 0;
  const starts = num(chosen.playbacks_at_start) || 0;
  const opening = /opening|open|first|timestamp|segment|cut/i.test(req.question);
  const cta = candidate.ad.cta || 'the current call to action';
  const copy = firstCopyLine(candidate.ad);
  const isOpening = chosen.segment_start_ms === 0;
  let proposed;
  let element;
  if (opening) {
    element = 'video opening';
    proposed = `Open with the ${label} scene and keep the ${cta} call to action.`;
  } else {
    element = 'video pacing';
    proposed = `Keep the ${label} segment and its ${cta} call to action; trim the lead-in around it.`;
  }
  return {
    ad_variant_id: candidate.adId,
    element,
    reference: label,
    proposed_change: proposed,
    reason: `The ${label} window held ${starts} playbacks with ${clicks} CTA clicks, the strongest CTA response in the linked video. Test it as the opening so the ${cta} action arrives sooner.`,
    source_id: chosen.segment_report_id,
    _delivery: delivery.delivery_id,
    _copy: quoteLine(copy),
  };
}

function imageOrCopyRecommendation(req, candidate, summary) {
  const copy = firstCopyLine(candidate.ad);
  const cta = candidate.ad.cta || '';
  if (!copy && !cta) return null;
  const newCreative = /new creative|brief|make a new|create a new|new spot|new cut/i.test(req.question);
  const element = newCreative ? 'new creative brief' : /call to action|cta/i.test(req.question) ? 'call to action' : 'headline';
  const reference = cta && /cta|call to action/i.test(element) ? cta : copy;
  if (!reference) return null;
  const proposed = newCreative
    ? `Make a ${candidate.scope.channel || 'feed'} cut that leads with “${quoteLine(copy)}” and closes on ${cta || 'the approved CTA'}, keeping the approved offer and audience.`
    : `Keep “${quoteLine(copy)}” and make the ${cta || 'approved'} call to action the first thing viewers read.`;
  const delivery = candidate.deliveries[candidate.deliveries.length - 1];
  return {
    ad_variant_id: candidate.adId,
    element,
    reference,
    proposed_change: proposed,
    reason: `The copy is the clearest creative signal in the delivery record; the ${cta || 'approved'} action is what the qualifying outcome depends on.`,
    source_id: delivery ? delivery.delivery_id : null,
    _delivery: delivery ? delivery.delivery_id : null,
    _copy: quoteLine(copy),
  };
}

function recommendationsFor(ds, req, plan, candidates, summary) {
  if (!summary.mentionsCreative && !summary.mentionsVideo && !summary.mentionsImage) return [];
  if (plan.family === 'OPTIONS') return [];

  // Prefer the funded placements. For a worst-case audit the bounded delivery
  // is the subject even when it cannot be funded, so keep that ad in view.
  const byPair = new Map(candidates.map((c) => [`${c.adId}|${c.scopeId}`, c]));
  const preferred = [];
  if (plan.family === 'WORST') {
    const bounded = (plan.candidates || [])
      .filter((c) => c.worstCase)
      .sort((a, b) => (a.primaryValue ?? Infinity) - (b.primaryValue ?? Infinity));
    preferred.push(...bounded.slice(0, 2));
  }
  if (!preferred.length) {
    for (const allocation of plan.allocations) {
      const candidate = byPair.get(`${allocation.adId}|${allocation.scopeId}`);
      if (candidate) preferred.push(candidate);
    }
  }
  if (!preferred.length) {
    const pool = (plan.candidates || candidates).filter((c) => c.count > 0);
    if (pool.length) preferred.push(pool[0]);
  }

  const out = [];
  for (const candidate of preferred.slice(0, 2)) {
    let recommendation = null;
    if (summary.mentionsVideo && /\.mp4$/i.test(String(candidate.ad.media_path || ''))) {
      recommendation = videoRecommendation(ds, req, candidate, summary);
    }
    if (!recommendation) recommendation = imageOrCopyRecommendation(req, candidate, summary);
    if (recommendation) out.push(recommendation);
  }
  return out.map(({ _delivery, _copy, ...rest }) => rest);
}

module.exports = { recommendationsFor, bestSegment, msToTimestamp, windowLabel, firstCopyLine };
