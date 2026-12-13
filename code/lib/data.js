'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseCsvObjects } = require('./csv');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function resolvePaths(opts = {}) {
  const root = path.resolve(opts.root || DEFAULT_ROOT);
  const datasetDir = path.resolve(opts.dataset || path.join(root, 'dataset'));
  const outputPath = path.resolve(opts.output || path.join(root, 'output.csv'));
  return { root, datasetDir, outputPath };
}

function table(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const name = db
    .prepare("select name from sqlite_master where type='table' order by name limit 1")
    .get().name;
  const rows = db.prepare(`select * from ${name}`).all().map((r) => ({ ...r }));
  db.close();
  return rows;
}

/** Sort ascending by a date-like string, treating missing values as earliest. */
function byDate(a, b, key) {
  return String(a[key] || '') < String(b[key] || '') ? -1 : String(a[key] || '') > String(b[key] || '') ? 1 : 0;
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

function parseBrief(text, file) {
  const lines = text.split(/\r?\n/);
  const out = { file: path.basename(file), raw: text };
  let current = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(/^#\s+(.*)$/);
    if (h) {
      if (!out.title) out.title = h[1];
      continue;
    }
    const m = line.match(/^[-*]?\s*\*\*([^*]+)\*\*\s*:?\s*(.*)$/);
    if (m) {
      current = m[1].trim().toLowerCase();
      out[current] = m[2].trim();
      continue;
    }
    const m2 = line.match(/^[-*]?\s*([A-Za-z][A-Za-z /]+):\s*(.*)$/);
    if (m2) {
      current = m2[1].trim().toLowerCase();
      out[current] = m2[2].trim();
      continue;
    }
    if (current && !out[current]) out[current] = line;
  }
  // The briefs spell this as "- **Campaign ID** `campaign_04`". Normalize it
  // so the loader can key briefs by the request's campaign_id.
  const campaignId = out['campaign id'] || out.campaign_id;
  if (campaignId) {
    out.campaign_id = String(campaignId).replace(/[`'"]/g, '').trim();
  }
  return out;
}

function loadAll(paths) {
  const { datasetDir } = paths;
  const requests = parseCsvObjects(fs.readFileSync(path.join(datasetDir, 'marketing_requests.csv'), 'utf8'));
  const sampleRequests = parseCsvObjects(fs.readFileSync(path.join(datasetDir, 'sample_marketing_requests.csv'), 'utf8'));
  const sampleOutputs = parseCsvObjects(fs.readFileSync(path.join(datasetDir, 'sample_output.csv'), 'utf8'));

  const scopes = table(path.join(datasetDir, 'case_scopes.sqlite'));
  const deliveries = table(path.join(datasetDir, 'delivery_report.sqlite'));
  const outcomes = table(path.join(datasetDir, 'outcome_reports.sqlite'));
  const secondary = table(path.join(datasetDir, 'secondary_reports.sqlite'));
  const ads = table(path.join(datasetDir, 'ads.sqlite'));
  const limits = table(path.join(datasetDir, 'ad_limits.sqlite'));
  const abTests = table(path.join(datasetDir, 'ab_tests.sqlite'));
  const videoSegments = table(path.join(datasetDir, 'video_segment_metrics.sqlite'));

  const campaigns = new Map();
  const briefDir = path.join(datasetDir, 'campaign_briefs');
  if (fs.existsSync(briefDir)) {
    const files = fs.readdirSync(briefDir).filter((f) => f.endsWith('.md'));
    for (const f of files) {
      const brief = parseBrief(fs.readFileSync(path.join(briefDir, f), 'utf8'), f);
      campaigns.set(brief.campaign_id || brief.file.replace(/\.md$/, ''), brief);
    }
  }

  const scopesById = new Map(scopes.map((s) => [s.scope_id, s]));
  const scopesByCase = groupBy(scopes.filter((s) => s.case_id), (s) => s.case_id);
  const deliveriesById = new Map(deliveries.map((d) => [d.delivery_id, d]));
  const deliveriesByScope = groupBy(deliveries, (d) => d.scope_id);
  const deliveriesByAdScope = groupBy(deliveries, (d) => `${d.ad_id}|${d.scope_id}`);
  const outcomesByDelivery = groupBy(outcomes, (o) => o.delivery_id);
  const secondaryByDelivery = groupBy(secondary, (s) => s.delivery_id);
  const adsByCampaign = groupBy(ads, (a) => a.campaign_id);
  const adsById = new Map(ads.map((a) => [a.ad_id, a]));
  const limitsByAdScope = groupBy(limits, (l) => `${l.ad_id}|${l.scope_id}`);
  const limitsByScope = groupBy(limits, (l) => l.scope_id);
  const videoByDelivery = groupBy(videoSegments, (v) => v.delivery_id);

  const comparisons = new Map();
  for (const row of abTests) {
    if (!comparisons.has(row.comparison_id)) comparisons.set(row.comparison_id, []);
    comparisons.get(row.comparison_id).push(row);
  }
  for (const rows of comparisons.values()) rows.sort((a, b) => String(a.arm_id).localeCompare(String(b.arm_id)));
  const comparisonsByDelivery = new Map();
  for (const row of abTests) comparisonsByDelivery.set(row.delivery_id, row.comparison_id);

  // Campaign brand and scope label lookup used by narration.
  const brandByCampaign = new Map();
  for (const a of ads) if (a.brand && !brandByCampaign.has(a.campaign_id)) brandByCampaign.set(a.campaign_id, a.brand);

  return {
    paths,
    requests,
    sampleRequests,
    sampleOutputs,
    scopes,
    scopesById,
    scopesByCase,
    deliveries,
    deliveriesById,
    deliveriesByScope,
    deliveriesByAdScope,
    outcomesByDelivery,
    secondaryByDelivery,
    ads,
    adsById,
    adsByCampaign,
    limits,
    limitsByAdScope,
    limitsByScope,
    abTests,
    comparisons,
    comparisonsByDelivery,
    videoByDelivery,
    campaignBriefs: campaigns,
    brandByCampaign,
  };
}

/** Latest report visible by a cutoff date (reported_on <= cutoff). */
function latestOnOrBefore(rows, cutoff, key = 'reported_on') {
  let best = null;
  for (const row of rows || []) {
    const date = String(row[key] || '');
    if (date && date <= cutoff && (!best || date >= String(best[key] || ''))) best = row;
  }
  return best;
}

function deliveriesForPair(ds, adId, scopeId, cutoff) {
  return (ds.deliveriesByAdScope.get(`${adId}|${scopeId}`) || []).filter(
    (d) => String(d.delivery_date) <= cutoff,
  );
}

function allDeliveriesForScope(ds, scopeId, cutoff) {
  return (ds.deliveriesByScope.get(scopeId) || []).filter((d) => String(d.delivery_date) <= cutoff);
}

function campaignAds(ds, campaignId) {
  return (ds.adsByCampaign.get(campaignId) || []).filter((a) => a.ad_source === 'campaign');
}

function peerAds(ds, campaignId) {
  return (ds.adsByCampaign.get(campaignId) || []).filter((a) => a.ad_source === 'peer');
}

module.exports = {
  resolvePaths,
  loadAll,
  latestOnOrBefore,
  deliveriesForPair,
  allDeliveriesForScope,
  campaignAds,
  peerAds,
  groupBy,
  byDate,
  parseBrief,
};
