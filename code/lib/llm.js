'use strict';

/**
 * Model layer.
 *
 * The planner is deterministic, so a run is reproducible without a network. The
 * model adds the language work that a table lookup cannot: reading the brief,
 * the copy and the recorded comparison designs, then writing concrete creative
 * guidance. Every response is validated against the payload before it is used,
 * and every response is cached by content hash. A missing, slow, malformed or
 * hallucinated response falls back to the deterministic writer instead of
 * failing the run.
 *
 * Provider: the local `opencode run --format json` CLI. It reports token counts
 * and cost on the `step_finish` event, which is what the usage report needs.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const DEFAULT_MODEL = 'opencode/big-pickle';
const DEFAULT_AGENT = 'plan';
const PROMPT_VERSION = 'campaign-creative-v1';
const MAX_CALL_MS = 180000;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readPromptTemplate(codeDir) {
  return fs.readFileSync(path.join(codeDir, 'prompts', 'campaign_creative.md'), 'utf8');
}

function compact(value, max) {
  const clean = String(value === null || value === undefined ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** Aggregate the video-segment evidence for one ad into the payload shape. */
function videoFacts(ds, adId) {
  const windows = [];
  const seen = new Set();
  for (const delivery of ds.deliveries) {
    if (delivery.ad_id !== adId) continue;
    for (const segment of ds.videoByDelivery.get(delivery.delivery_id) || []) {
      const key = `${segment.segment_start_ms}|${segment.segment_end_ms}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const starts = Number(segment.playbacks_at_start) || 0;
      const clicks = Number(segment.cta_clicks) || 0;
      windows.push({
        window: `${Math.round(Number(segment.segment_start_ms) / 100) / 10}s-${Math.round(Number(segment.segment_end_ms) / 100) / 10}s`,
        playbacks_at_start: starts,
        cta_clicks: clicks,
        cta_rate_pct: starts > 0 ? Math.round((clicks / starts) * 10000) / 100 : null,
      });
    }
  }
  windows.sort((a, b) => (b.cta_rate_pct || 0) - (a.cta_rate_pct || 0));
  return windows.slice(0, 6);
}

function campaignComparisons(ds, campaignId) {
  const byComparison = new Map();
  for (const row of ds.abTests) {
    const delivery = ds.deliveriesById.get(row.delivery_id);
    if (!delivery) continue;
    const ad = ds.adsById.get(delivery.ad_id);
    if (!ad || ad.campaign_id !== campaignId) continue;
    if (!byComparison.has(row.comparison_id)) byComparison.set(row.comparison_id, []);
    byComparison.get(row.comparison_id).push(row);
  }
  const out = [];
  for (const [comparisonId, rows] of [...byComparison.entries()].sort()) {
    const arms = rows.map((row) => {
      const delivery = ds.deliveriesById.get(row.delivery_id);
      const ad = delivery ? ds.adsById.get(delivery.ad_id) : null;
      return {
        arm_id: row.arm_id,
        ad_id: delivery ? delivery.ad_id : null,
        copy: ad ? compact(ad.ad_copy, 180) : null,
        cta: ad ? ad.cta : null,
      };
    });
    out.push({
      comparison_id: comparisonId,
      changed_element: compact(rows[0].changed_element, 220),
      held_fixed: compact(rows[0].held_fixed, 160),
      arms,
    });
    if (out.length >= 10) break;
  }
  return out;
}

/** Build the per-campaign payload. This is the only input the model sees. */
function campaignPayload(ds, req) {
  const brief = ds.campaignBriefs.get(req.campaign_id) || {};
  const ads = (ds.adsByCampaign.get(req.campaign_id) || [])
    .filter((ad) => ad.ad_source === 'campaign')
    .map((ad) => ({
      ad_id: ad.ad_id,
      copy: compact(ad.ad_copy, 320),
      cta: ad.cta,
      media_path: ad.media_path,
      is_video: /\.mp4$/i.test(String(ad.media_path || '')),
      video_segments: /\.mp4$/i.test(String(ad.media_path || '')) ? videoFacts(ds, ad.ad_id) : [],
    }));
  return {
    campaign_id: req.campaign_id,
    brand: ds.brandByCampaign.get(req.campaign_id) || brief.title || null,
    brief: {
      title: brief.title || null,
      goals: compact(brief['what the campaign is about'] || brief.goal || '', 700),
      primary_metric: compact(brief['primary metric'] || '', 200),
      qualifying_outcome: compact(brief['qualifying outcome'] || '', 240),
      budget: compact(brief.budget || '', 200),
      deadline: compact(brief['decision deadline'] || brief.deadline || '', 200),
      excerpt: compact(brief.raw || '', 1600),
    },
    objective: req.objective,
    secondary_metric: req.secondary_metric,
    secondary_operator: req.secondary_operator,
    secondary_limit_pct: Number(req.secondary_limit_pct),
    ads,
    comparisons: campaignComparisons(ds, req.campaign_id),
  };
}

function cacheKeyFor(payload, model) {
  return sha256(`${PROMPT_VERSION}|${model}|${JSON.stringify(payload)}`);
}

function buildPrompt(template, payload) {
  return template.replace('<!-- PAYLOAD -->', '```json\n' + JSON.stringify(payload, null, 2) + '\n```');
}

function extractJson(text) {
  if (!text) return null;
  let clean = String(text).trim();
  clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

function parseProviderOutput(stdout) {
  let text = '';
  let finish = null;
  let sessionId = null;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.sessionID) sessionId = event.sessionID;
    if (event.type === 'text' && event.part && typeof event.part.text === 'string') text += event.part.text;
    if (event.type === 'step_finish' && event.part) finish = event.part;
  }
  const tokens = (finish && finish.tokens) || {};
  return {
    text,
    sessionId,
    costUsd: Number((finish && finish.cost) || 0),
    tokens: {
      input: Number(tokens.input || 0),
      output: Number(tokens.output || 0),
      reasoning: Number(tokens.reasoning || 0),
      cache_read: Number((tokens.cache && tokens.cache.read) || 0),
      cache_write: Number((tokens.cache && tokens.cache.write) || 0),
    },
  };
}

function callProvider(promptText, opts) {
  const tmpDir = path.join(os.tmpdir(), 'orchestrate-llm');
  fs.mkdirSync(tmpDir, { recursive: true });
  const promptFile = path.join(tmpDir, `prompt-${sha256(promptText).slice(0, 16)}.md`);
  fs.writeFileSync(promptFile, promptText, 'utf8');
  const message = 'Follow the attached prompt and reply with only the JSON object.';
  const parts = [
    'opencode run --format json',
    `--model ${opts.model}`,
    `--agent ${opts.agent}`,
    '--archived',
    `--file "${promptFile}"`,
    `"${message}"`,
  ];
  const started = Date.now();
  const result = spawnSync(parts.join(' '), {
    encoding: 'utf8',
    shell: true,
    timeout: opts.timeoutMs || MAX_CALL_MS,
    maxBuffer: 32 * 1024 * 1024,
    cwd: opts.cwd,
  });
  const parsed = parseProviderOutput(result.stdout);
  parsed.durationMs = Date.now() - started;
  parsed.ok = result.status === 0 && Boolean(parsed.text);
  parsed.error = result.error ? result.error.message : result.status === 0 ? null : String(result.stderr || '').slice(0, 400);
  return parsed;
}

function stringField(value, max) {
  if (typeof value !== 'string') return null;
  const clean = compact(value.replace(/[\u0000-\u001f]/g, ' '), max);
  return clean.length >= 8 ? clean : null;
}

/** Keep only creative notes that name ads in the payload. */
function validateResponse(parsed, payload) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.campaign_id && parsed.campaign_id !== payload.campaign_id) return null;
  const allowedAds = new Set(payload.ads.map((a) => a.ad_id));
  const allowedComparisons = new Set(payload.comparisons.map((c) => c.comparison_id));
  const creative = {};
  for (const [adId, entry] of Object.entries(parsed.creative || {})) {
    if (!allowedAds.has(adId) || !entry || typeof entry !== 'object') continue;
    const element = stringField(entry.element, 60);
    const change = stringField(entry.change, 320);
    const reason = stringField(entry.reason, 360);
    if (!change || !reason) continue;
    creative[adId] = { element: element || null, change, reason };
  }
  const comparisonNotes = {};
  for (const [comparisonId, entry] of Object.entries(parsed.comparison_notes || {})) {
    if (!allowedComparisons.has(comparisonId) || !entry || typeof entry !== 'object') continue;
    const varied = stringField(entry.varied, 220);
    const note = stringField(entry.note, 320);
    if (!varied && !note) continue;
    comparisonNotes[comparisonId] = { varied: varied || null, note: note || null };
  }
  const principle = stringField(parsed.decision_principle, 320);
  if (!Object.keys(creative).length && !Object.keys(comparisonNotes).length && !principle) return null;
  return { campaign_id: payload.campaign_id, decision_principle: principle, creative, comparison_notes: comparisonNotes };
}

function appendUsage(usagePath, record) {
  if (!usagePath) return;
  fs.mkdirSync(path.dirname(usagePath), { recursive: true });
  fs.appendFileSync(usagePath, JSON.stringify(record) + '\n', 'utf8');
}

/**
 * Ask the model for one campaign's creative notes, using the content cache when
 * it is available. Returns null when the model is unavailable or unusable.
 */
function campaignNotes(ds, req, options = {}) {
  const codeDir = options.codeDir || path.join(__dirname, '..');
  const model = options.model || DEFAULT_MODEL;
  const cacheDir = options.cacheDir || path.join(codeDir, 'llm_responses');
  const usagePath = options.usagePath || null;
  const payload = campaignPayload(ds, req);
  const template = readPromptTemplate(codeDir);
  const prompt = buildPrompt(template, payload);
  const key = cacheKeyFor(payload, model);
  const cacheFile = path.join(cacheDir, `${key}.json`);
  const started = Date.now();

  if (!options.refresh && fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const validated = validateResponse(cached.response, payload);
      if (validated) {
        appendUsage(usagePath, {
          timestamp: new Date().toISOString(),
          campaign_id: req.campaign_id,
          cache_key: key.slice(0, 16),
          cached: true,
          model,
          duration_ms: Date.now() - started,
          tokens: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 },
          cost_usd: 0,
          session_id: cached.session_id || null,
          ok: true,
          error: null,
        });
        return validated;
      }
    } catch {
      // fall through to a fresh call
    }
  }

  if (options.offline) return null;

  // A local CLI call can occasionally return no assistant text (provider hiccup
  // or a dropped stream). One retry makes a full refresh reliable without
  // changing the validation contract; every attempt is recorded in the usage
  // log so the token report reflects what actually ran.
  let result = null;
  let validated = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    result = callProvider(prompt, {
      model,
      agent: options.agent || DEFAULT_AGENT,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
    });
    const parsed = result.ok ? extractJson(result.text) : null;
    validated = validateResponse(parsed, payload);
    appendUsage(usagePath, {
      timestamp: new Date().toISOString(),
      campaign_id: req.campaign_id,
      cache_key: key.slice(0, 16),
      cached: false,
      attempt,
      model,
      duration_ms: result.durationMs,
      tokens: result.tokens,
      cost_usd: result.costUsd,
      session_id: result.sessionId || null,
      ok: Boolean(validated),
      error: validated ? null : result.error || 'response did not match the output contract',
    });
    if (validated) break;
  }
  if (!validated) return null;

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    cacheFile,
    JSON.stringify(
      {
        key,
        model,
        prompt_version: PROMPT_VERSION,
        created_at: new Date().toISOString(),
        session_id: result.sessionId || null,
        payload,
        response: validated,
      },
      null,
      2,
    ),
    'utf8',
  );
  return validated;
}

/**
 * Load every cached campaign note without calling the provider. Used by the
 * default (offline) generation path so the submitted CSV still gets the model's
 * prose when a cache is present.
 */
function cachedCampaignNotes(ds, req, options = {}) {
  return campaignNotes(ds, req, { ...options, offline: true });
}

module.exports = {
  DEFAULT_MODEL,
  PROMPT_VERSION,
  campaignPayload,
  campaignNotes,
  cachedCampaignNotes,
  validateResponse,
  extractJson,
  parseProviderOutput,
  cacheKeyFor,
  videoFacts,
  campaignComparisons,
};
