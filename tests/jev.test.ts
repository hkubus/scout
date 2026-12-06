import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_JEV_MODEL, EXCLUDE_CHECK_MIN_CONFIDENCE, FUZZY_MATCH_MIN_CONFIDENCE, JEV_DECISIONS_URL, NEGOTIABILITY_MIN_CONFIDENCE, RELEVANCE_UNSURE_HIGH, RELEVANCE_UNSURE_LOW, VERIFICATION_MIN_CONFIDENCE, VERIFICATION_REJECT_SKIP_VISION_CONFIDENCE, classifyConditionMatchWithJev, classifyListingRelevanceWithJev, classifyNegotiabilityWithJev, classifyTermMatchWithJev, classifyWatchVariantWithJev, isFuzzyMatchUnsure, isNegotiabilityUnsure, isRelevanceUnsure, isVerificationUnsure, resolveJevModel, verifyListingDescriptionWithJev, classifyChecksWithJev, summarizeCheckResults } from '../server/jev';
import { DEFAULT_VISION_MODEL, VISION_MAX_IMAGES, classifyListingRelevanceWithVision, isPackagingOrWarrantyOnlyReject, isParanoidNonIssueOnly, resolveVisionModel, verifyListingDescriptionWithVision } from '../server/vision';

const relevanceContext = {
  marketplace: 'OLX' as const,
  title: 'LEGO Technic 42115 Lamborghini Sian',
  condition: 'very-good',
  location: 'Warszawa',
  query: 'LEGO Technic 42115',
  includedTerms: '',
  excludedTerms: '',
};

const verificationContext = {
  marketplace: 'OLX' as const,
  title: 'LEGO Technic 42115 Lamborghini Sian',
  condition: 'very-good',
  description: 'Kompletny zestaw, zbudowany raz, wszystkie klocki.',
};

test('resolves Jev and vision models with env fallback to defaults', () => {
  assert.equal(DEFAULT_JEV_MODEL, '~typesafe/jev-latest');
  assert.equal(DEFAULT_VISION_MODEL, 'deepseek/deepseek-v4.1-flash');
  assert.equal(resolveJevModel('typesafe/jev-1.13'), 'typesafe/jev-1.13');
  assert.equal(resolveJevModel('jev-1.13'), 'typesafe/jev-1.13');
  assert.equal(resolveJevModel('~typesafe/jev-latest'), '~typesafe/jev-latest');
  assert.equal(resolveVisionModel('  '), 'deepseek/deepseek-v4.1-flash');
});

test('classifies relevance through Jev Decisions via OpenRouter', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const result = await classifyListingRelevanceWithJev(
    relevanceContext,
    { apiKey: 'sk-or-v1-test', model: '~typesafe/jev-latest' },
    (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return Promise.resolve(Response.json({
        model: '~typesafe/jev-latest',
        answers: { relevant: { type: 'noul', noul: 0.91 } },
        usage: { input_tokens: 100, output_tokens: 5 },
      }));
    },
  );

  assert.deepEqual(result, { relevant: true, p: 0.91, unsure: false });
  assert.equal(requestUrl, JEV_DECISIONS_URL);
  assert.equal(new Headers(requestInit?.headers).get('authorization'), 'Bearer sk-or-v1-test');
  const body = JSON.parse(String(requestInit?.body)) as Record<string, any>;
  assert.equal(body.model, '~typesafe/jev-latest');
  assert.equal(body.session_id, 'scout:jev-relevance:v2');
  assert.deepEqual(body.state.listing, {
    marketplace: 'OLX',
    title: 'LEGO Technic 42115 Lamborghini Sian',
    condition: 'very-good',
    location: 'Warszawa',
    description: null,
  });
  assert.equal(body.questions.relevant.type, 'noul');
  assert.ok(body.questions.relevant.criteria.true);
  assert.ok(body.questions.relevant.criteria.false);
  assert.match(body.questions.relevant.instructions, /different component or device that merely mentions/i);
  assert.match(body.questions.relevant.instructions, /uszkodzona/i);
  assert.match(body.questions.relevant.criteria.false, /in any language/i);
});

test('marks borderline relevance probabilities as unsure', () => {
  assert.equal(isRelevanceUnsure(0.1), false);
  assert.equal(isRelevanceUnsure(0.35), false);
  assert.equal(isRelevanceUnsure(RELEVANCE_UNSURE_LOW), false);
  assert.equal(isRelevanceUnsure(0.5), true);
  assert.equal(isRelevanceUnsure(RELEVANCE_UNSURE_HIGH), false);
  assert.equal(isRelevanceUnsure(0.65), false);
  assert.equal(isRelevanceUnsure(0.9), false);
});

test('verifies a description through a Jev Choice with confidence', async () => {
  let requestInit: RequestInit | undefined;
  const result = await verifyListingDescriptionWithJev(
    verificationContext,
    { apiKey: 'sk-or-v1-test', model: null },
    (input, init) => {
      requestInit = init;
      assert.equal(String(input), JEV_DECISIONS_URL);
      return Promise.resolve(Response.json({
        model: 'typesafe/jev-1.13',
        answers: {
          verification: {
            type: 'choice', choice: 'pass', confidence: 0.82,
            probabilities: { pass: 0.8, reject: 0.05, unknown: 0.15 },
          },
        },
        usage: { input_tokens: 200, output_tokens: 8 },
      }));
    },
  );

  assert.deepEqual(result, { decision: 'pass', confidence: 0.82, unsure: false });
  const body = JSON.parse(String(requestInit?.body)) as Record<string, any>;
  assert.equal(body.model, '~typesafe/jev-latest');
  assert.equal(body.session_id, 'scout:jev-verification:v4');
  assert.deepEqual(Object.keys(body.questions.verification.criteria).sort(), ['pass', 'reject', 'unknown']);
  assert.match(body.questions.verification.instructions, /does NOT need an explicit magic word like `sprawny`/i);
  assert.match(body.questions.verification.instructions, /descriptions of normal use/i);
  assert.match(body.questions.verification.instructions, /missing original box.*retail packaging.*receipt.*invoice.*warranty.*never/i);
  assert.match(body.questions.verification.criteria.pass, /normal use/i);
  assert.match(body.questions.verification.criteria.reject, /empty box/i);
  assert.match(body.questions.verification.criteria.reject, /bent pins/i);
  assert.match(body.questions.verification.criteria.reject, /bait pricing/i);
  assert.equal(VERIFICATION_REJECT_SKIP_VISION_CONFIDENCE, 0.5);
});

test('treats unknown verdicts and low confidence as unsure', () => {
  assert.equal(isVerificationUnsure('unknown', 0.99), true);
  assert.equal(isVerificationUnsure('pass', 0.9), false);
  assert.equal(isVerificationUnsure('pass', VERIFICATION_MIN_CONFIDENCE), false);
  assert.equal(isVerificationUnsure('reject', 0.2), true);
  assert.equal(isVerificationUnsure('pass', null), true);
});

test('maps unexpected Choice values to unknown instead of trusting them', async () => {
  const result = await verifyListingDescriptionWithJev(
    verificationContext,
    { apiKey: 'sk-or-v1-test' },
    () => Promise.resolve(Response.json({
      model: 'm', answers: { verification: { type: 'choice', choice: 'maybe', confidence: 0.9 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    })),
  );
  assert.deepEqual(result, { decision: 'unknown', confidence: 0.9, unsure: true });
});

test('retries a transient 520 from Decisions then succeeds', async () => {
  let calls = 0;
  const result = await classifyListingRelevanceWithJev(
    relevanceContext,
    { apiKey: 'sk-or-v1-test' },
    () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Upstream error' } }), { status: 520 }));
      return Promise.resolve(Response.json({
        model: '~typesafe/jev-latest',
        answers: { relevant: { type: 'noul', noul: 0.2 } },
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    },
  );
  assert.deepEqual(result, { relevant: false, p: 0.2, unsure: false });
  assert.equal(calls, 2);
});

test('does not retry a 400 from Decisions', async () => {
  let calls = 0;
  await assert.rejects(
    () => classifyListingRelevanceWithJev(
      relevanceContext,
      { apiKey: 'sk-or-v1-test' },
      () => {
        calls += 1;
        return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Bad request' } }), { status: 400 }));
      },
    ),
    /Bad request/,
  );
  assert.equal(calls, 1);
});

test('retries a transient 502 from vision then succeeds', async () => {
  let calls = 0;
  const result = await verifyListingDescriptionWithVision(
    { marketplace: 'OLX', title: 't', condition: null, description: null, imageUrls: [] },
    { apiKey: 'sk-or-v1-test' },
    () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response(JSON.stringify({ error: 'Provider error' }), { status: 502 }));
      return Promise.resolve(Response.json({
        choices: [{ message: { content: JSON.stringify({ verdict: 'unknown', confidence: 0.5, issues: [] }) } }],
      }));
    },
  );
  assert.deepEqual(result, { decision: 'unknown', confidence: 0.5, issues: [], imagesSeen: 0 });
  assert.equal(calls, 2);
});

test('rejects malformed Decisions answers instead of deciding', async () => {
  await assert.rejects(
    () => classifyListingRelevanceWithJev(
      relevanceContext,
      { apiKey: 'sk-or-v1-test' },
      () => Promise.resolve(Response.json({ model: 'm', answers: { relevant: { type: 'noul' } }, usage: { input_tokens: 1, output_tokens: 1 } })),
    ),
    /invalid shape/,
  );
  await assert.rejects(
    () => classifyListingRelevanceWithJev(
      relevanceContext,
      { apiKey: 'sk-or-v1-test' },
      () => Promise.resolve(Response.json(null)),
    ),
    /without answers/,
  );
  await assert.rejects(
    () => verifyListingDescriptionWithVision(
      { marketplace: 'OLX', title: 't', condition: null, description: null, imageUrls: [] },
      { apiKey: 'sk-or-v1-test' },
      () => Promise.resolve(Response.json(null)),
    ),
    /without answers/,
  );
});

test('escalates verification to vision with gallery photos as image parts', async () => {
  let requestInit: RequestInit | undefined;
  const result = await verifyListingDescriptionWithVision(
    { marketplace: 'OLX', title: 'Rower', condition: 'good', description: 'Sprawny.', imageUrls: ['https://img.example/a.jpg', 'http://insecure.example/b.jpg', 'https://img.example/a.jpg', 'https://img.example/c.jpg', 'https://img.example/d.jpg'] },
    { apiKey: 'sk-or-v1-test', model: 'openai/gpt-4o-mini' },
    (input, init) => {
      requestInit = init;
      assert.equal(String(input), 'https://openrouter.ai/api/v1/chat/completions');
      return Promise.resolve(Response.json({
        choices: [{ message: { content: JSON.stringify({ verdict: 'pass', confidence: 0.77, issues: [] }) } }],
      }));
    },
  );

  assert.deepEqual(result, { decision: 'pass', confidence: 0.77, issues: [], imagesSeen: VISION_MAX_IMAGES });
  const body = JSON.parse(String(requestInit?.body)) as Record<string, any>;
  assert.equal(body.model, 'openai/gpt-4o-mini');
  assert.equal(body.session_id, 'scout:vision-verification:v3');
  assert.equal(body.response_format.json_schema.strict, true);
  assert.deepEqual(body.reasoning, { effort: 'none' });
  assert.deepEqual(body.provider, { require_parameters: true });
  const parts = body.messages[1].content as Array<Record<string, any>>;
  assert.equal(parts[0].type, 'text');
  const images = parts.filter((part) => part.type === 'image_url');
  // http:// dropped, duplicate collapsed, capped at VISION_MAX_IMAGES.
  assert.deepEqual(images.map((part) => part.image_url.url), ['https://img.example/a.jpg', 'https://img.example/c.jpg', 'https://img.example/d.jpg']);
});

test('tiebreaks unsure relevance through vision with the thumbnail', async () => {
  let requestInit: RequestInit | undefined;
  const result = await classifyListingRelevanceWithVision(
    { query: 'q', title: 't', condition: null, imageUrl: 'https://img.example/thumb.jpg' },
    { apiKey: 'sk-or-v1-test' },
    (_input, init) => {
      requestInit = init;
      return Promise.resolve(Response.json({
        choices: [{ message: { content: JSON.stringify({ relevant: false, confidence: 0.62 }) } }],
      }));
    },
  );
  assert.deepEqual(result, { relevant: false, confidence: 0.62, imagesSeen: 1 });
  const body = JSON.parse(String(requestInit?.body)) as Record<string, any>;
  assert.deepEqual(body.reasoning, { effort: 'none' });
});

test('rescues term near-misses only on confident pass', async () => {
  const pass = await classifyTermMatchWithJev(
    { query: 'ladowarka', includedTerms: '', excludedTerms: '', title: 'Ładowarki do laptopa', condition: null },
    { apiKey: 'sk-or-v1-test' },
    (input, init) => {
      assert.equal(String(input), JEV_DECISIONS_URL);
      const body = JSON.parse(String((init as RequestInit)?.body)) as Record<string, any>;
      assert.equal(body.session_id, 'scout:jev-term-match:v1');
      assert.equal(body.questions.termMatch.type, 'choice');
      return Promise.resolve(Response.json({
        model: 'm', answers: { termMatch: { type: 'choice', choice: 'pass', confidence: 0.85 } },
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    },
  );
  assert.deepEqual(pass, { decision: 'pass', confidence: 0.85, unsure: false });

  const weak = await classifyTermMatchWithJev(
    { query: 'ps5', includedTerms: '', excludedTerms: '', title: 'PS5', condition: null },
    { apiKey: 'sk-or-v1-test' },
    () => Promise.resolve(Response.json({
      model: 'm', answers: { termMatch: { type: 'choice', choice: 'pass', confidence: 0.5 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    })),
  );
  assert.equal(weak.unsure, true);
  assert.equal(isFuzzyMatchUnsure('pass', 0.5), true);
  assert.equal(isFuzzyMatchUnsure('pass', FUZZY_MATCH_MIN_CONFIDENCE), false);
  assert.equal(isFuzzyMatchUnsure('unknown', 0.99), true);
});

test('upgrades negotiability only on confident negotiable', async () => {
  const result = await classifyNegotiabilityWithJev(
    { marketplace: 'OLX', title: 'Rower', condition: null, description: 'Cena do uzgodnienia, zapraszam.' },
    { apiKey: 'sk-or-v1-test' },
    (input, init) => {
      const body = JSON.parse(String((init as RequestInit)?.body)) as Record<string, any>;
      assert.equal(body.session_id, 'scout:jev-negotiability:v1');
      return Promise.resolve(Response.json({
        model: 'm', answers: { negotiability: { type: 'choice', choice: 'negotiable', confidence: 0.9 } },
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    },
  );
  assert.deepEqual(result, { decision: 'negotiable', confidence: 0.9, unsure: false });
  assert.equal(isNegotiabilityUnsure('negotiable', 0.5), true);
  assert.equal(isNegotiabilityUnsure('negotiable', NEGOTIABILITY_MIN_CONFIDENCE), false);
  assert.equal(isNegotiabilityUnsure('unknown', 0.99), true);
});

test('matches condition labels only on confident match', async () => {
  const result = await classifyConditionMatchWithJev(
    { requestedCondition: 'New', listingCondition: 'Jak nowy', title: 'Telefon jak nowy' },
    { apiKey: 'sk-or-v1-test' },
    (input, init) => {
      const body = JSON.parse(String((init as RequestInit)?.body)) as Record<string, any>;
      assert.equal(body.session_id, 'scout:jev-condition:v1');
      return Promise.resolve(Response.json({
        model: 'm', answers: { conditionMatch: { type: 'choice', choice: 'match', confidence: 0.8 } },
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    },
  );
  assert.deepEqual(result, { decision: 'match', confidence: 0.8, unsure: false });
});

test('tolerates Decisions shape drift in verification answers', async () => {
  const run = (answer: unknown) => verifyListingDescriptionWithJev(
    verificationContext,
    { apiKey: 'sk-or-v1-test' },
    () => Promise.resolve(Response.json({ model: 'm', answers: { verification: answer } })),
  );

  assert.deepEqual(await run({ type: 'choice', choice: 'pass', confidence: '0.82' }), { decision: 'pass', confidence: 0.82, unsure: false });
  assert.deepEqual(await run({ type: 'choice', choice: 'pass', confidence: 82 }), { decision: 'pass', confidence: 0.82, unsure: false });
  assert.deepEqual(await run({ type: 'choice', choice: 'Pass', confidence: 0.9 }), { decision: 'pass', confidence: 0.9, unsure: false });
  // Missing type/confidence degrades to a usable judgment or escalation, not an invalid shape.
  assert.deepEqual(await run({ choice: 'pass', confidence: 0.9 }), { decision: 'pass', confidence: 0.9, unsure: false });
  const noConfidence = await run({ type: 'choice', choice: 'reject' });
  assert.equal(noConfidence.decision, 'reject');
  assert.equal(noConfidence.unsure, true);
  // Out-of-range confidence escalates instead of failing: decision kept, unsure set.
  const outOfRange = await run({ type: 'choice', choice: 'pass', confidence: 150 });
  assert.equal(outOfRange.decision, 'pass');
  assert.equal(outOfRange.confidence, null);
  assert.equal(outOfRange.unsure, true);
  // A wrong answer kind still throws instead of being trusted.
  await assert.rejects(() => run({ type: 'noul', noul: 0.5 }), /invalid shape/);
  await assert.rejects(() => run({ foo: 1 }), /invalid shape/);
});

test('sends the watch query and accessory criteria with verification', async () => {
  let requestInit: RequestInit | undefined;
  await verifyListingDescriptionWithJev(
    { ...verificationContext, query: 'LEGO Technic 42115', includedTerms: '', excludedTerms: '' },
    { apiKey: 'sk-or-v1-test' },
    (_input, init) => {
      requestInit = init;
      return Promise.resolve(Response.json({ model: 'm', answers: { verification: { type: 'choice', choice: 'pass', confidence: 0.9 } } }));
    },
  );

  const body = JSON.parse(String(requestInit?.body)) as Record<string, any>;
  assert.equal(body.state.watch.query, 'LEGO Technic 42115');
  assert.match(body.questions.verification.criteria.reject, /accessory/i);
});

test('tolerates provider schema drift in vision verification', async () => {
  const run = (payload: unknown) => verifyListingDescriptionWithVision(
    { marketplace: 'OLX', title: 't', condition: null, description: 'd', imageUrls: [] },
    { apiKey: 'sk-or-v1-test' },
    () => Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })),
  );

  const drifted = await run({ verdict: 'Pass', confidence: 82, issues: ['', 'scratch'], extra: 1 });
  assert.deepEqual(drifted, { decision: 'pass', confidence: 0.82, issues: ['scratch'], imagesSeen: 0 });
  const garbage = await run({ foo: 1 });
  assert.equal(garbage.decision, 'unknown');
  const badConf = await run({ verdict: 'pass', confidence: 1.5, issues: [] });
  assert.equal(badConf.decision, 'pass');
  assert.equal(badConf.confidence, 0.5);
});

test('maps positional variant choices back to the watch variant ids', async () => {
  const variants = [
    { id: '13-mini', label: '13 mini', terms: '13, mini' },
    { id: '13-pro', label: '13 Pro', terms: '13 pro' },
  ];
  let sentBody: Record<string, any> = {};
  const run = (answer: unknown) => classifyWatchVariantWithJev(
    { query: 'iphone 13', title: 'iPhone trzynastka Pro 128', condition: 'Używane', variants },
    { apiKey: 'sk-or-v1-test' },
    (_input, init) => {
      sentBody = JSON.parse(String((init as RequestInit)?.body)) as Record<string, any>;
      return Promise.resolve(Response.json({ model: 'm', answers: { variant: answer } }));
    },
  );

  assert.deepEqual(await run({ type: 'choice', choice: 'v2', confidence: 0.9 }), { variantId: '13-pro', decision: 'variant', confidence: 0.9, unsure: false });
  assert.equal(sentBody.session_id, 'scout:jev-variant:v1');
  assert.deepEqual(Object.keys(sentBody.questions.variant.criteria), ['v1', 'v2', 'none', 'unknown']);
  assert.deepEqual(sentBody.state.variants, [{ id: 'v1', label: '13 mini', terms: '13, mini' }, { id: 'v2', label: '13 Pro', terms: '13 pro' }]);
  assert.deepEqual(await run({ type: 'choice', choice: 'V1', confidence: 0.6 }), { variantId: '13-mini', decision: 'variant', confidence: 0.6, unsure: true }, 'low confidence stays unsure');
  assert.deepEqual(await run({ type: 'choice', choice: 'none', confidence: 0.95 }), { variantId: null, decision: 'none', confidence: 0.95, unsure: false });
  assert.deepEqual(await run({ type: 'choice', choice: 'v9', confidence: 0.95 }), { variantId: null, decision: 'unknown', confidence: 0.95, unsure: true }, 'unknown ids never assign');
});

test('asks one question per watch check and applies require/exclude thresholds in code', async () => {
  const checks = [
    { text: 'includes original charger', mode: 'require' as const },
    { text: 'iCloud locked', mode: 'exclude' as const },
  ];
  const run = async (answers: Record<string, unknown>) => {
    let body: Record<string, any> = {};
    const result = await verifyListingDescriptionWithJev(
      { ...verificationContext, checks },
      { apiKey: 'sk-or-v1-test' },
      (_input, init) => {
        body = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json({ model: 'm', answers: { verification: { type: 'choice', choice: 'pass', confidence: 0.9 }, ...answers } }));
      },
    );
    return { result, body };
  };

  // Both checks satisfied/clear: the base pass stands.
  const clean = await run({ check1: { type: 'choice', choice: 'yes', confidence: 0.8 }, check2: { type: 'choice', choice: 'no', confidence: 0.9 } });
  assert.deepEqual(Object.keys(clean.body.questions).sort(), ['check1', 'check2', 'verification']);
  assert.match(clean.body.questions.check1.instructions, /includes original charger/);
  assert.deepEqual(clean.body.state.watch.checks, ['includes original charger', 'iCloud locked']);
  assert.equal(clean.result.decision, 'pass');
  assert.deepEqual(clean.result.issues, []);

  // An exclude match below the near-certain bar does not reject.
  const likely = await run({ check1: { type: 'choice', choice: 'yes', confidence: 0.8 }, check2: { type: 'choice', choice: 'yes', confidence: EXCLUDE_CHECK_MIN_CONFIDENCE - 0.01 } });
  assert.equal(likely.result.decision, 'pass');

  // A near-certain exclude match rejects without escalation.
  const hit = await run({ check1: { type: 'choice', choice: 'yes', confidence: 0.8 }, check2: { type: 'choice', choice: 'yes', confidence: 0.97 } });
  assert.equal(hit.result.decision, 'reject');
  assert.equal(hit.result.unsure, false);
  assert.deepEqual(hit.result.issues, ['Excluded: iCloud locked']);

  // A confident "no" on a require check rejects.
  const missing = await run({ check1: { type: 'choice', choice: 'no', confidence: 0.85 } });
  assert.equal(missing.result.decision, 'reject');
  assert.deepEqual(missing.result.issues, ['Missing required: includes original charger']);

  // An unanswered require check holds the pass as an unsure unknown (vision escalates).
  const unconfirmed = await run({});
  assert.equal(unconfirmed.result.decision, 'unknown');
  assert.equal(unconfirmed.result.unsure, true);
  assert.deepEqual(unconfirmed.result.issues, ['Could not confirm: includes original charger']);
});

test('sends watch checks to vision verification only when set', async () => {
  const bodies: Array<Record<string, any>> = [];
  const fetcher = (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify({ verdict: 'pass', confidence: 0.8, issues: [] }) } }] }));
  };
  const input = { marketplace: 'OLX', title: 'iPhone 13', description: 'Sprawny.', imageUrls: [] };
  await verifyListingDescriptionWithVision(input, { apiKey: 'k', model: 'm' }, fetcher as typeof fetch);
  await verifyListingDescriptionWithVision({ ...input, checks: [{ text: 'iCloud locked', mode: 'exclude' }] }, { apiKey: 'k', model: 'm' }, fetcher as typeof fetch);
  assert.doesNotMatch(bodies[0].messages[0].content, /checks/);
  assert.equal(JSON.parse(bodies[0].messages[1].content[0].text).checks, undefined);
  assert.match(bodies[1].messages[0].content, /mode=exclude/);
  assert.deepEqual(JSON.parse(bodies[1].messages[1].content[0].text).checks, [{ mode: 'exclude', check: 'iCloud locked' }]);
});

test('classifies manual-search checks without a deal-safety question', async () => {
  let body: Record<string, any> = {};
  const results = await classifyChecksWithJev(
    { marketplace: 'OLX', title: 'iPhone 13', description: 'Blokada iCloud.', checks: [{ text: 'iCloud locked', mode: 'exclude' }, { text: 'includes charger', mode: 'require' }] },
    { apiKey: 'k' },
    (_input, init) => {
      body = JSON.parse(String(init?.body));
      return Promise.resolve(Response.json({ model: 'm', answers: { check1: { type: 'choice', choice: 'yes', confidence: 0.99 }, check2: { type: 'choice', choice: 'unknown', confidence: 0.5 } } }));
    },
  );
  assert.equal(body.session_id, 'scout:jev-checks:v1');
  assert.deepEqual(Object.keys(body.questions).sort(), ['check1', 'check2']);
  assert.deepEqual(body.state.checks, ['iCloud locked', 'includes charger']);
  assert.deepEqual(results.map((result) => result.outcome), ['hit', 'unconfirmed']);
  assert.equal(summarizeCheckResults(results), 'rejected');
  assert.equal(summarizeCheckResults([results[1]]), 'unconfirmed');
});

test('vision verification prompt forbids rejecting for missing box/warranty and only rejects genuine deal-breakers', async () => {
  let systemPrompt = '';
  const result = await verifyListingDescriptionWithVision(
    {
      marketplace: 'OLX',
      title: 'AMD Ryzen 7 7800X3D',
      condition: 'Używane',
      description: 'Procesor w 100% sprawny, sprzedaję w blistrze, brak oryginalnego pudełka i gwarancji.',
      query: 'Ryzen 7 7800X3D',
      imageUrls: ['https://img.example/cpu1.jpg', 'https://img.example/cpu2.jpg', 'https://img.example/cpu3.jpg'],
    },
    { apiKey: 'sk-or-v1-test' },
    (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      systemPrompt = String(body.messages[0].content);
      return Promise.resolve(Response.json({
        choices: [{ message: { content: JSON.stringify({ verdict: 'pass', confidence: 0.92, issues: [] }) } }],
      }));
    },
  );

  assert.equal(result.decision, 'pass');
  assert.equal(result.imagesSeen, 3);
  assert.match(systemPrompt, /missing original box.*retail packaging.*receipt.*invoice.*warranty.*never a reason to reject/i);
  assert.match(systemPrompt, /absence of photos showing the item installed, powered on, running/i);
  assert.match(systemPrompt, /LGA\/AM5.*no pins/i);
  assert.match(systemPrompt, /iCloud\/activation\/carrier lock/i);
  assert.match(systemPrompt, /blister\/tray/i);
  assert.match(systemPrompt, /reject only for genuine deal-breakers/i);
  assert.match(systemPrompt, /bent pins/i);
  assert.match(systemPrompt, /artifacts/i);
  assert.match(systemPrompt, /empty box only/i);
  assert.match(systemPrompt, /bait pricing/i);
  assert.match(systemPrompt, /counterfeit/i);
});

test('vision tiebreak upgrades paranoid non-issue verdicts to pass, while strictly preserving genuine deal-breakers and watch checks', async () => {
  const baseInput = {
    marketplace: 'OLX',
    title: 'AMD Ryzen 7 7800X3D',
    condition: 'Używane',
    description: 'Procesor AMD Ryzen 7 7800X3D, używany przez pół roku w idealnie chłodzonym zestawie. Używany wyłącznie do gier, temperatura nigdy nie przekroczyła 62 stopni.',
    query: 'Ryzen 7 7800X3D',
    imageUrls: ['https://img.example/1.jpg', 'https://img.example/2.jpg', 'https://img.example/3.jpg'],
  };
  const runWithPayload = (
    payload: { verdict: 'pass' | 'reject' | 'unknown'; confidence: number; issues: string[] },
    options?: { checks?: Array<{ text: string; mode: 'require' | 'exclude' }>; imageUrls?: string[]; title?: string; description?: string | null },
  ) => verifyListingDescriptionWithVision(
    {
      ...baseInput,
      ...(options?.title !== undefined ? { title: options.title } : {}),
      ...(options?.description !== undefined ? { description: options.description } : {}),
      ...(options?.imageUrls !== undefined ? { imageUrls: options.imageUrls } : {}),
      ...(options?.checks ? { checks: options.checks } : {}),
    },
    { apiKey: 'sk-or-v1-test' },
    () => Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })),
  );

  // Production incident OLX:1116400532 (blister CPU without box/warranty) upgrades cleanly to pass.
  const incident = await runWithPayload({
    verdict: 'reject',
    confidence: 0.95,
    issues: [
      'text discloses no original box and no warranty',
      'listing is for a CPU but the query is for a full item; however the item itself is the CPU, so this is not an accessory issue',
      'photos show the CPU in a plastic blister pack without original box, consistent with text',
      'no visible damage but missing essential original packaging and warranty reduces deal quality',
    ],
  });
  assert.equal(incident.decision, 'pass');
  assert.deepEqual(incident.issues, []);
  assert.equal(incident.imagesSeen, 3);

  // Polish no-box/no-warranty reasoning upgrades cleanly to pass.
  const polish = await runWithPayload({
    verdict: 'reject',
    confidence: 0.85,
    issues: ['brak oryginalnego pudełka i gwarancji, procesor w blistrze'],
  });
  assert.equal(polish.decision, 'pass');
  assert.deepEqual(polish.issues, []);

  // Production case 1: normal-use Ryzen 7800X3D where Vision demands installed photo, warranty/return policy, and AM5 pins.
  const ryzenNormalUse = await runWithPayload({
    verdict: 'unknown',
    confidence: 0.65,
    issues: [
      'No photo of the CPU installed or running; cannot confirm it is functional',
      'No mention of testing, warranty, or return policy',
      'Pins are not clearly visible in the second photo to confirm they are intact and undamaged',
    ],
  });
  assert.equal(ryzenNormalUse.decision, 'pass');
  assert.deepEqual(ryzenNormalUse.issues, []);

  // Production case 2: Ryzen 7800X3D where Vision sees CPU and no damage, only complains functionality isn't demonstrated.
  const ryzenNoDemo = await runWithPayload({
    verdict: 'unknown',
    confidence: 0.6,
    issues: [
      'Photos show the CPU and pins, but functionality is not demonstrated (no test, no system photo).',
      'No clear evidence of damage or defect, but also no proof of working condition.',
    ],
  });
  assert.equal(ryzenNoDemo.decision, 'pass');
  assert.deepEqual(ryzenNoDemo.issues, []);

  // Production case 3: OEM/tray CPU listed as 'nowy' in a plastic tray without original box.
  const ryzenNewTray = await runWithPayload(
    {
      verdict: 'unknown',
      confidence: 0.62,
      issues: ["'nowy' (new) in a plastic tray without original box is inconsistent"],
    },
    { title: 'AMD Ryzen 7 7800X3D – nowy procesor', description: 'Nowy procesor OEM w tacce.' },
  );
  assert.equal(ryzenNewTray.decision, 'pass');
  assert.deepEqual(ryzenNewTray.issues, []);

  // Production case 4: Vision returns unknown with empty issues after seeing photos -> upgrades to pass.
  const i5EmptyIssues = await runWithPayload(
    { verdict: 'unknown', confidence: 0.55, issues: [] },
    { title: 'Procesor i5 12400f', description: 'Sprzedam procesor i5 12400f.', imageUrls: ['https://img.example/i5.jpg'] },
  );
  assert.equal(i5EmptyIssues.decision, 'pass');
  assert.deepEqual(i5EmptyIssues.issues, []);

  // Without photos (imagesSeen === 0), unknown with empty issues MUST stay unknown.
  const unknownNoPhotos = await runWithPayload(
    { verdict: 'unknown', confidence: 0.55, issues: [] },
    { imageUrls: [] },
  );
  assert.equal(unknownNoPhotos.decision, 'unknown');

  // Production case 5: iPhone 15 Pro without screen-on photo or visual proof of no iCloud lock.
  const iphoneParanoid = await runWithPayload(
    {
      verdict: 'unknown',
      confidence: 0.6,
      issues: [
        'No photo of screen on or device functionality shown',
        'Cannot confirm no iCloud/activation lock from photos',
      ],
    },
    { title: 'iPhone 15 pro 128gb', description: 'Stan idealny, używany w etui.' },
  );
  assert.equal(iphoneParanoid.decision, 'pass');
  assert.deepEqual(iphoneParanoid.issues, []);

  // If the watch explicitly requires a check, NEVER override reject or unknown.
  const requiredBox = await runWithPayload(
    { verdict: 'reject', confidence: 0.9, issues: ['text discloses no original box'] },
    { checks: [{ text: 'includes original box', mode: 'require' }] },
  );
  assert.equal(requiredBox.decision, 'reject');

  const requiredUnlocked = await runWithPayload(
    { verdict: 'unknown', confidence: 0.6, issues: ['Cannot confirm no iCloud/activation lock from photos'] },
    { checks: [{ text: 'iCloud unlocked confirmed', mode: 'require' }] },
  );
  assert.equal(requiredUnlocked.decision, 'unknown');

  const excludeCheck = await runWithPayload(
    { verdict: 'reject', confidence: 0.95, issues: ['no original box'] },
    { checks: [{ text: 'OEM tray version', mode: 'exclude' }] },
  );
  assert.equal(excludeCheck.decision, 'reject');

  // Genuine deal-breakers MUST still be rejected and never trigger either guard.
  for (const issues of [
    ['empty box only, no CPU included'],
    ['empty plastic tray only, no CPU included'],
    ['samo pudełko bez procesora'],
    ['empty box, no warranty'],
    ['photos show bent pins on the CPU'],
    ['no original box and bent pins visible in photo 2'],
    ['no original box', 'visible bent pins on bottom'],
    ['untested CPU without original box'],
    ['seller states CPU is untested and sold without box'],
    ['cooler only, not the CPU'],
    ['price is bait for a cheaper item in the bundle'],
    ['no box, missing backplate'],
    ['no warranty', 'GPU shows artifacts in screenshot'],
    ['no receipt', 'suspected counterfeit'],
    ['no original box', 'coil whine under load'],
    ['shattered glass on display', 'no photo of screen on'],
    ['cracked glass on back of iPhone; cannot confirm no iCloud lock'],
    ['iCloud activation lock visible on screen'],
    ['screen does not turn on'],
    ['for parts or repair'],
    ['wrong item: listing is for RTX 3060, watch asks for RTX 4070'],
    [],
  ]) {
    const res = await runWithPayload({ verdict: 'reject', confidence: 0.95, issues });
    assert.equal(res.decision, 'reject', `expected reject for issues: ${JSON.stringify(issues)}`);
    assert.equal(isPackagingOrWarrantyOnlyReject(issues), false, `packaging guard must not fire for: ${JSON.stringify(issues)}`);
    assert.equal(isParanoidNonIssueOnly(issues), false, `paranoid guard must not fire for: ${JSON.stringify(issues)}`);
  }

  // Genuine ambiguity / contradiction unknowns MUST remain unknown.
  for (const issues of [
    ['description contradicts photos: title says 7800X3D but photo shows 5800X'],
    ['photos are too blurry to identify the item'],
    ['listing only has stock photos and no description'],
    ['seller states item is untested'],
  ]) {
    const res = await runWithPayload({ verdict: 'unknown', confidence: 0.5, issues });
    assert.equal(res.decision, 'unknown', `expected unknown for issues: ${JSON.stringify(issues)}`);
    assert.equal(isParanoidNonIssueOnly(issues), false, `paranoid guard must not fire for: ${JSON.stringify(issues)}`);
  }
});
