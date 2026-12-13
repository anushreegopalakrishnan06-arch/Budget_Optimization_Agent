'use strict';

/**
 * Entry point.
 *
 *   node main.js                         generate output.csv from cached model notes
 *   node main.js --llm                   fill cache misses with the local model
 *   node main.js --refresh-llm           call the model for every campaign
 *   node main.js --offline               never call the model (deterministic prose)
 *
 * The CSV is written from the records returned by lib/build.js. Nothing in this
 * file looks at the expected sample answers; the only reference to the sample
 * pack is in tools/selftest.js, which is a development check.
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolvePaths, loadAll } = require('./lib/data');
const { writeCsv } = require('./lib/csv');
const { buildRow } = require('./lib/build');
const { campaignNotes, cachedCampaignNotes } = require('./lib/llm');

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

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dataset') opts.dataset = argv[++i];
    else if (arg === '--output') opts.output = argv[++i];
    else if (arg === '--root') opts.root = argv[++i];
    else if (arg === '--llm') opts.llm = true;
    else if (arg === '--refresh-llm') opts.refreshLlm = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--keep-usage') opts.keepUsage = true;
    else if (arg === '--limit') opts.limit = Number(argv[++i]);
    else if (arg === '--cases') opts.cases = String(argv[++i]).split(',').filter(Boolean);
    else if (arg === '--model') opts.model = argv[++i];
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node main.js [--dataset DIR] [--output FILE] [--llm] [--refresh-llm] [--offline] [--limit N] [--cases id1,id2] [--model provider/model]');
    return;
  }

  const codeDir = __dirname;
  const paths = resolvePaths({ root: options.root, dataset: options.dataset, output: options.output });
  const ds = loadAll(paths);

  let requests = ds.requests;
  if (options.cases) {
    const wanted = new Set(options.cases);
    requests = requests.filter((r) => wanted.has(r.case_id));
  }
  if (options.limit) requests = requests.slice(0, options.limit);

  const usagePath = path.join(codeDir, 'evaluation', 'llm_calls.jsonl');
  if (options.refreshLlm && !options.keepUsage) fs.rmSync(usagePath, { force: true });

  const makeNotes = options.refreshLlm || options.llm ? campaignNotes : cachedCampaignNotes;
  const notesByCampaign = new Map();
  const campaignIds = [...new Set(requests.map((r) => r.campaign_id))].sort();
  for (const campaignId of campaignIds) {
    const request = requests.find((r) => r.campaign_id === campaignId);
    const notes = makeNotes(ds, request, {
      codeDir,
      cwd: paths.root,
      usagePath,
      model: options.model,
    });
    notesByCampaign.set(campaignId, notes);
    console.log(`${campaignId}: ${notes ? 'model notes loaded' : 'deterministic prose'}`);
  }

  const records = [];
  const started = Date.now();
  let index = 0;
  for (const request of requests) {
    const { record, plan } = buildRow(ds, request, { notes: notesByCampaign.get(request.campaign_id) || null });
    records.push(record);
    index += 1;
    if (index % 100 === 0) console.log(`  built ${index}/${requests.length}`);
    if (!plan.allocations.length) {
      // keep the run visible without spamming one line per case
      continue;
    }
  }

  fs.mkdirSync(path.dirname(paths.outputPath), { recursive: true });
  fs.writeFileSync(paths.outputPath, writeCsv(HEADER, records), 'utf8');

  const manifest = {
    generated_at: new Date().toISOString(),
    output: path.relative(paths.root, paths.outputPath).replace(/\\/g, '/'),
    cases: records.length,
    campaigns: campaignIds.length,
    model: options.model || 'opencode/big-pickle',
    mode: options.refreshLlm ? 'refresh-llm' : options.llm ? 'llm-on-miss' : options.offline ? 'offline' : 'cache',
    model_notes: [...notesByCampaign.values()].filter(Boolean).length,
    duration_ms: Date.now() - started,
  };
  const manifestPath = path.join(codeDir, 'evaluation', 'run_manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`wrote ${records.length} records to ${paths.outputPath} in ${manifest.duration_ms} ms`);
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
