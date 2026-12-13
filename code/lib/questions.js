'use strict';

/**
 * Question understanding.
 *
 * Requests come from a small set of campaign brief templates. Rather than
 * matching case IDs, this module reads the request text and classifies the
 * decision shape (fixed block, full-budget reservation, audited-rate floor,
 * explicit booking options, worst-case audit, or a standard ranking) and
 * extracts the extra constraints those shapes add. An LLM review step in
 * lib/llm.js can confirm the family, but the deterministic read below is
 * always available so a run never depends on a network call.
 */

const FAMILY_PATTERNS = [
  ['OPTIONS', /booking options|fixed booking options|buy each option|the bundle overlaps|fixed and cannot be prorated/i],
  ['BLOCK', /no partial block|complete block|at its signed amount|fixed media booking|indivisible|full block/i],
  ['RESERVATION', /reservations are full-budget alternatives|reservation price|signed contribution per qualifying order/i],
  ['WORST', /unresolved|worst-case|adjudicated/i],
  ['AUDIT', /audited rate must be at least|quality floor|first-attempt|zero live-mode|practice-organization audit|source audit|audience audit|booking audit|audited first workflow|audited bookings|audited qr|audited successful/i],
];

function classifyFamily(question) {
  for (const [family, pattern] of FAMILY_PATTERNS) {
    if (pattern.test(question)) return family;
  }
  return 'STANDARD';
}

function parseAudit(question) {
  const threshold = question.match(/audited rate must be at least\s+(\d+(?:\.\d+)?)\s*%/i);
  const requiresCleanLiveMode = /zero live-mode misroutes|clean live-mode audit/i.test(question);
  const defersPending = /if the latest audit is pending, defer that ad/i.test(question);
  return {
    thresholdPct: threshold ? Number(threshold[1]) : null,
    requiresCleanLiveMode,
    defersPending,
  };
}

const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function toNumber(value) {
  if (value === null || value === undefined) return null;
  const key = String(value).trim().toLowerCase();
  return key in NUMBER_WORDS ? NUMBER_WORDS[key] : Number(key);
}

function parseWorstCase(question) {
  const adj = question.match(/(\d+)\s+have been adjudicated and\s+(?:(\d+)|([a-z]+))\s+are unresolved/i);
  const misroutes = question.match(/(\d+)\s+misroutes?\s+among the\s+(\d+)\s+adjudicated/i);
  const denominator = question.match(/denominator stays\s+(\d+)/i);
  if (!adj && !misroutes) return null;
  return {
    adjudicated: adj ? Number(adj[1]) : misroutes ? Number(misroutes[2]) : null,
    unresolved: adj ? toNumber(adj[2] || adj[3]) : null,
    knownMisroutes: misroutes ? Number(misroutes[1]) : 0,
    denominator: denominator ? Number(denominator[1]) : null,
  };
}

function parseIncentive(question) {
  const patterns = [
    /per-order incentive(?: in this request)?[^.$]{0,40}\$?(\d+(?:\.\d+)?)/i,
    /offer credit[^.$]{0,40}\$(\d+(?:\.\d+)?)/i,
    /incentive(?:_cost_usd)?\s*(?:of|=|is)?\s*\$?(\d+(?:\.\d+)?)/i,
  ];
  for (const p of patterns) {
    const m = question.match(p);
    if (m) return Number(m[1]);
  }
  return null;
}

function parsePerMarketCap(question) {
  const patterns = [
    /(\d+(?:\.\d+)?)\s*%\s*(?:uninstall\s+)?cap in every funded market/i,
    /(\d+(?:\.\d+)?)\s*%\s*(?:limit|cap)\s+(?:in|for)\s+each funded market/i,
  ];
  for (const p of patterns) {
    const m = question.match(p);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseOptions(question) {
  // Option labels introduce each fixed booking, e.g. "Seattle video:" or
  // "Two-market bundle:".
  const labelRe = /(?:^|[.!?]\s+)([A-Z][A-Za-z’' -]{2,40}):\s*/g;
  const labels = [];
  let m;
  while ((m = labelRe.exec(question))) labels.push({ label: m[1].trim(), index: m.index + m[0].length });
  if (!labels.length) return null;

  const componentRe = /(?:spend\s+)?\$(\d+(?:\.\d+)?)\s+on\s+(?:(ad_\d+)\s+in\s+([A-Za-zÀ-ÿ .&'’\-]+?)|([A-Za-zÀ-ÿ .&'’\-]+?)\s+(ad_\d+))\s+for\s+(\d+)(?:\s+(?:qualifying\s+)?orders?)?/gi;
  const components = [];
  while ((m = componentRe.exec(question))) {
    const market = (m[3] || m[4] || '').trim().replace(/\s+/g, ' ');
    components.push({
      index: m.index,
      spend: Number(m[1]),
      adId: m[2] || m[5],
      market,
      outcomes: Number(m[6]),
    });
  }
  if (!components.length) return null;

  // Standalone installs/uninstalls declared inside each option sentence.
  for (const label of labels) {
    const next = labels.find((l) => l.index > label.index);
    const segment = question.slice(label.index, next ? next.index : question.length);
    const stand = segment.match(/from\s+(\d+)\s+installs?\s+with\s+(\d+)\s+expected\s+uninstalls?/i);
    if (stand) {
      label.installs = Number(stand[1]);
      label.uninstalls = Number(stand[2]);
    }
  }

  // Bundle projections are usually stated in the following sentence.
  const bundleFacts = [];
  const bundleRe = /(\d+)\s+(?:uninstalls?\s+)?from\s+(\d+)\s+([A-Za-zÀ-ÿ .&'’\-]+?)\s+installs?/gi;
  while ((m = bundleRe.exec(question))) {
    bundleFacts.push({ uninstalls: Number(m[1]), installs: Number(m[2]), market: m[3].trim() });
  }

  const options = labels.map((label, i) => {
    const end = labels[i + 1] ? labels[i + 1].index : Infinity;
    const own = components.filter((c) => c.index >= label.index && c.index < end);
    const isBundle = /bundle/i.test(label.label);
    const markets = own.map((c) => c.market);
    let installs = label.installs || 0;
    let uninstalls = label.uninstalls || 0;
    let marketFacts = [];
    if (isBundle) {
      installs = 0;
      uninstalls = 0;
      for (const market of markets) {
        const fact = bundleFacts.find((f) => f.market.toLowerCase() === market.toLowerCase());
        if (fact) {
          installs += fact.installs;
          uninstalls += fact.uninstalls;
          marketFacts.push({ market, installs: fact.installs, uninstalls: fact.uninstalls });
        }
      }
    } else if (markets.length === 1) {
      marketFacts = [{ market: markets[0], installs, uninstalls }];
    }
    return {
      label: label.label,
      bundle: isBundle,
      components: own,
      outcomes: own.reduce((s, c) => s + c.outcomes, 0),
      spend: own.reduce((s, c) => s + c.spend, 0),
      installs,
      uninstalls,
      markets,
      marketFacts,
    };
  }).filter((o) => o.components.length);

  const overlapStandalone = /bundle overlaps both standalone buys/i.test(question);
  return { options, overlapStandalone, perMarketCapPct: parsePerMarketCap(question) };
}

const MONTHS = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

function parseMonthDay(text, fallbackYear) {
  const m = String(text || '').match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b/i,
  );
  if (!m) return null;
  return { month: MONTHS[m[1].toLowerCase()], day: Number(m[2]), year: fallbackYear };
}

/**
 * Pull the price and stated result date out of a request or a signed limit
 * note. The same phrasing appears in both places ("$22 for each arm", "no
 * setup charge", "by January 31"), so callers can reuse this for either.
 */
function parseTestPricing(text, req) {
  const out = { perArm: null, total: null, setupFee: null, available: null, weeks: null, deadline: null };
  const question = String(text || '');
  let m;
  if ((m = question.match(/\$(\d+(?:\.\d+)?)[\s-]*(?:of media )?(?:for[\s-]+each[\s-]+arm|per[\s-]+arm|each[\s-]+arm|an[\s-]+arm)/i))) out.perArm = Number(m[1]);
  if ((m = question.match(/(?:both|two)\s+arms?[^.$]{0,24}\$(\d+(?:\.\d+)?)/i))) out.total = Number(m[1]);
  if ((m = question.match(/(?:costs?|priced at|price is|total(?:s)?)\s*\$(\d+(?:\.\d+)?)\s*(?:total|for both arms)/i))) out.total = Number(m[1]);
  if ((m = question.match(/one-time \$(\d+(?:\.\d+)?) setup fee/i))) out.setupFee = Number(m[1]);
  else if ((m = question.match(/setup (?:fee )?(?:is |of )?\$(\d+(?:\.\d+)?)/i))) out.setupFee = Number(m[1]);
  else if (/no setup (?:charge|fee)/i.test(question)) out.setupFee = 0;
  if ((m = question.match(/\$(\d+(?:\.\d+)?)\s+(?:left|available|remaining)[^.]{0,30}test/i))) out.available = Number(m[1]);
  if ((m = question.match(/(\d+)\s+weeks?/i))) out.weeks = Number(m[1]);
  if (req) {
    const deadline = question.match(
      /(?:by|deadline(?: of| is)?|readout by)\s+(?:(?:the|a)\s+)?(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})/i,
    ) || question.match(
      /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s+(?:result deadline|readout)/i,
    );
    if (deadline) out.deadline = { month: MONTHS[deadline[1].toLowerCase()], day: Number(deadline[2]) };
  }
  return out;
}

function summarizeQuestion(req) {
  const q = req.question;
  return {
    family: classifyFamily(q),
    audit: parseAudit(q),
    worstCase: parseWorstCase(q),
    incentive: parseIncentive(q) ?? (req.incentive_cost_usd === '' ? null : Number(req.incentive_cost_usd)),
    perMarketCapPct: parsePerMarketCap(q),
    options: parseOptions(q),
    testPricing: parseTestPricing(q, req),
    asksForTest: /propose|test|a\/b|experiment|follow-up/i.test(q),
    mentionsVideo: /video|footage|timestamp|segment|cut/i.test(q),
    mentionsImage: /image|photo|still|artwork|render|jpeg|jpg/i.test(q),
    mentionsCreative: /creative|copy|headline|call to action|cta|opening|placement note|sign-off|handoff|clearance|sentence|wording|opening line|first line|verification[- ]message/i.test(q),
    asksWhy: /asks why|disagree|reconcile|why/i.test(q),
  };
}

module.exports = {
  classifyFamily,
  summarizeQuestion,
  parseAudit,
  parseWorstCase,
  parseIncentive,
  parsePerMarketCap,
  parseOptions,
  parseTestPricing,
  parseMonthDay,
  MONTHS,
};
