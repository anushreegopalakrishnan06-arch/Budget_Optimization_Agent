'use strict';

/**
 * Quick diagnostics for the supplied pack: row counts, family mix, coverage of
 * completed comparisons and creative requests. Useful before a scored run.
 */

const path = require('node:path');
const { resolvePaths, loadAll } = require('../lib/data');
const { summarizeQuestion } = require('../lib/questions');
const { candidatesFor } = require('../lib/metrics');
const { allocate } = require('../lib/allocate');

function main() {
  const root = path.resolve(__dirname, '..', '..');
  const ds = loadAll(resolvePaths({ root }));
  console.log('requests', ds.requests.length, 'sample requests', ds.sampleRequests.length);
  console.log('scopes', ds.scopes.length, 'deliveries', ds.deliveries.length, 'outcome rows', ds.outcomesByDelivery.size, 'secondary rows', ds.secondaryByDelivery.size);
  console.log('ads', ds.ads.length, 'limits', ds.limits.length, 'comparisons', ds.comparisons.size, 'video segments', ds.videoByDelivery.size);
  console.log('campaign briefs', ds.campaignBriefs.size);
  const families = {};
  const objectives = {};
  const secondary = {};
  let withCreative = 0;
  let withCompleted = 0;
  let withProposal = 0;
  let empty = 0;
  for (const req of ds.requests) {
    const summary = summarizeQuestion(req);
    families[summary.family] = (families[summary.family] || 0) + 1;
    objectives[req.objective] = (objectives[req.objective] || 0) + 1;
    secondary[req.secondary_metric] = (secondary[req.secondary_metric] || 0) + 1;
    if (summary.mentionsCreative || summary.mentionsVideo || summary.mentionsImage) withCreative += 1;
    if (summary.asksForTest) withProposal += 1;
    const plan = allocate(ds, req, candidatesFor(ds, req), summary);
    if (!plan.allocations.length) empty += 1;
  }
  console.log('families', families);
  console.log('objectives', objectives);
  console.log('creative asks', withCreative, 'test asks', withProposal, 'empty plans', empty);
  console.log('secondary metrics', Object.keys(secondary).length);
}

try {
  main();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
