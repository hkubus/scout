import { z } from 'zod';
import type { ListingDescriptionVerificationContext, ListingRelevanceContext, VerificationCheck } from './ai';
import { normalizeModelConfidence, normalizeModelDecision } from './ai';
import { PROVIDER_MAX_ATTEMPTS, isRetryableProviderStatus, isTransientFetchError, providerBackoffMs, sleep } from './openrouter';

/**
 * Jev (TypeSafe System One) through OpenRouter's Decisions endpoint.
 *
 * Unlike the chat-completions calls in ai.ts, Jev does not generate text: it
 * returns typed judgments (probabilities + confidence) over caller-supplied
 * state. Code owns the workflow and thresholds; Jev supplies the semantic
 * judgment. See skills/typesafe-ai/SKILL.md and https://docs.typesafe.ai.
 *
 * Verified endpoint: POST https://openrouter.ai/api/alpha/decisions
 * (unauthenticated probes return 401 there; the /api/v1/api/alpha/decisions
 * variant 404s — the OpenAPI `servers` field double-counts `/api`).
 */

export const JEV_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
export const DEFAULT_JEV_MODEL = '~typesafe/jev-latest';

const JEV_RELEVANCE_SESSION_ID = 'scout:jev-relevance:v2';
const JEV_VERIFICATION_SESSION_ID = 'scout:jev-verification:v4';
const JEV_TERM_MATCH_SESSION_ID = 'scout:jev-term-match:v1';
const JEV_NEGOTIABILITY_SESSION_ID = 'scout:jev-negotiability:v1';
const JEV_CONDITION_SESSION_ID = 'scout:jev-condition:v1';
const JEV_VARIANT_SESSION_ID = 'scout:jev-variant:v1';
const JEV_CHECKS_SESSION_ID = 'scout:jev-checks:v1';

/** Model is configurable: explicit config wins, then env, then the alias. */
export function resolveJevModel(configured?: string | null): string {
  const value = configured?.trim() || process.env.SCOUT_JEV_MODEL?.trim() || DEFAULT_JEV_MODEL;
  if (value.startsWith('~') || value.includes('/')) return value;
  return `typesafe/${value}`;
}

/**
 * Unsure band for the relevance noul judgment. Narrow by design: filter-only
 * relevance follows the Jev lean without vision escalation, so only genuinely
 * borderline probabilities stay unsure. Calibrated against local shadow data
 * (see jev_shadow_log). Noul carries no separate confidence — the
 * probability itself is the uncertainty signal.
 */
export const RELEVANCE_UNSURE_LOW = 0.4;
export const RELEVANCE_UNSURE_HIGH = 0.6;

/** Minimum Choice confidence for a verification verdict to stand without escalation. */
export const VERIFICATION_MIN_CONFIDENCE = 0.6;

/**
 * Minimum Choice confidence for an unsure `reject` lean to skip vision escalation
 * when gallery photos exist. Below 0.5 a 3-way choice is worse than a coin flip,
 * so vision inspects the photos instead of blindly rejecting.
 */
export const VERIFICATION_REJECT_SKIP_VISION_CONFIDENCE = 0.5;

/**
 * Watch verification checks. An exclude check rejects only when Jev is
 * near-certain the listing matches it; a require check needs an ordinary
 * confident yes to pass and an equally confident no to reject.
 */
export const EXCLUDE_CHECK_MIN_CONFIDENCE = 0.95;
export const REQUIRE_CHECK_MIN_CONFIDENCE = VERIFICATION_MIN_CONFIDENCE;

/** Minimum Choice confidence to rescue a deterministic term/condition miss. Conservative: only a confident pass widens results. */
export const FUZZY_MATCH_MIN_CONFIDENCE = 0.75;

/** Minimum Choice confidence to upgrade unknown negotiability to negotiable. Never flips an explicit fixed signal. */
export const NEGOTIABILITY_MIN_CONFIDENCE = 0.8;

export function isRelevanceUnsure(p: number): boolean {
  return p > RELEVANCE_UNSURE_LOW && p < RELEVANCE_UNSURE_HIGH;
}

export function isVerificationUnsure(decision: string, confidence: number | null): boolean {
  if (decision === 'unknown') return true;
  return confidence === null || !Number.isFinite(confidence) || confidence < VERIFICATION_MIN_CONFIDENCE;
}

export function isFuzzyMatchUnsure(decision: string, confidence: number | null): boolean {
  if (decision === 'unknown') return true;
  return confidence === null || !Number.isFinite(confidence) || confidence < FUZZY_MATCH_MIN_CONFIDENCE;
}

export function isNegotiabilityUnsure(decision: string, confidence: number | null): boolean {
  if (decision === 'unknown') return true;
  return confidence === null || !Number.isFinite(confidence) || confidence < NEGOTIABILITY_MIN_CONFIDENCE;
}

export class JevError extends Error {
  status: number;
  kind: 'provider' | 'format';

  constructor(message: string, status = 502, kind: 'provider' | 'format' = 'provider') {
    super(message);
    this.name = 'JevError';
    this.status = status;
    this.kind = kind;
  }
}

function safeProviderMessage(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 500) || 'OpenRouter Decisions request failed';
}

const noulAnswerSchema = z.object({
  type: z.literal('noul'),
  noul: z.number().min(0).max(1),
}).strict().catchall(z.unknown());

const choiceAnswerSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const record = raw as Record<string, unknown>;
    const hasChoice = 'choice' in record;
    return {
      ...record,
      // A missing `type` is treated as the keyed choice answer only when a
      // `choice` is present (answers are already namespaced per question); a
      // present but different type, or an object with neither, still fails
      // validation so a wrong answer kind is never trusted.
      type: normalizeModelDecision(record.type) ?? (hasChoice ? 'choice' : undefined),
      // An unrecognized choice maps to `unknown` downstream (safe hold),
      // never to a trusted pass/reject.
      choice: normalizeModelDecision(record.choice) ?? '',
      // Unparseable or out-of-range confidence becomes null, which the
      // `unsure` thresholds treat as "escalate", instead of failing the
      // whole judgment with an invalid shape.
      confidence: normalizeModelConfidence(record.confidence) ?? null,
    };
  },
  z.object({
    type: z.literal('choice'),
    choice: z.string(),
    confidence: z.number().min(0).max(1).nullish(),
    // Unused downstream; accept anything so stray provider metadata never
    // fails validation.
    probabilities: z.unknown().nullish(),
  }),
);

export interface JevRelevanceJudgment {
  relevant: boolean;
  p: number;
  unsure: boolean;
}

export interface JevVerificationJudgment {
  decision: 'pass' | 'reject' | 'unknown';
  confidence: number | null;
  unsure: boolean;
  /** Per-check answers; absent when the watch has no checks. */
  checks?: JevCheckResult[];
  /** Failed or unconfirmed checks, ready for the stored verification's issues. */
  issues?: string[];
}

export interface JevCheckResult {
  text: string;
  mode: VerificationCheck['mode'];
  answer: 'yes' | 'no' | 'unknown';
  confidence: number | null;
  /** exclude: hit/clear; require: satisfied/failed/unconfirmed. */
  outcome: 'hit' | 'clear' | 'satisfied' | 'failed' | 'unconfirmed';
}

export function checkOutcome(mode: VerificationCheck['mode'], answer: JevCheckResult['answer'], confidence: number | null): JevCheckResult['outcome'] {
  const sure = (min: number) => confidence !== null && Number.isFinite(confidence) && confidence >= min;
  if (mode === 'exclude') return answer === 'yes' && sure(EXCLUDE_CHECK_MIN_CONFIDENCE) ? 'hit' : 'clear';
  if (answer === 'yes' && sure(REQUIRE_CHECK_MIN_CONFIDENCE)) return 'satisfied';
  if (answer === 'no' && sure(REQUIRE_CHECK_MIN_CONFIDENCE)) return 'failed';
  return 'unconfirmed';
}

export function checkIssue(result: JevCheckResult): string | null {
  if (result.outcome === 'hit') return `Excluded: ${result.text}`;
  if (result.outcome === 'failed') return `Missing required: ${result.text}`;
  if (result.outcome === 'unconfirmed') return `Could not confirm: ${result.text}`;
  return null;
}

/**
 * One neutral question per check (is it true?); code applies the mode and its
 * threshold. `statePath` names where the check texts sit in the request state.
 */
function checkQuestions(checks: VerificationCheck[], statePath: string) {
  const questions: Record<string, unknown> = {};
  checks.forEach((check, index) => {
    questions[`check${index + 1}`] = {
      type: 'choice',
      instructions: `Judging only from \`listing.title\`, \`listing.condition\`, and \`listing.description\` (\`${statePath}[${index}]\`), is this true of the listed item: "${check.text}"? Read any language and tolerate misspellings or missing diacritics. Do not infer from price, photos you cannot see, or general product knowledge.`,
      criteria: {
        yes: 'The listing states or plainly shows this is true.',
        no: 'The listing states or plainly shows this is false.',
        unknown: 'The listing does not say, or is ambiguous or contradictory about it.',
      },
    };
  });
  return questions;
}

/**
 * A missing or malformed check answer counts as unknown: an exclude check
 * stays clear and a require check stays unconfirmed, never a trusted pass.
 */
function parseCheckResults(answers: Record<string, unknown>, checks: VerificationCheck[]): JevCheckResult[] {
  return checks.map((check, index): JevCheckResult => {
    const answer = choiceAnswerSchema.safeParse(answers[`check${index + 1}`]);
    const choice = answer.success && (answer.data.choice === 'yes' || answer.data.choice === 'no') ? answer.data.choice : 'unknown';
    const confidence = answer.success && typeof answer.data.confidence === 'number' && Number.isFinite(answer.data.confidence) ? answer.data.confidence : null;
    return { text: check.text, mode: check.mode, answer: choice, confidence, outcome: checkOutcome(check.mode, choice, confidence) };
  });
}

/** Overall result of a check list: any hit or failure rejects; any unconfirmed require check is unconfirmed. */
export function summarizeCheckResults(results: JevCheckResult[]): 'passed' | 'rejected' | 'unconfirmed' {
  if (results.some((result) => result.outcome === 'hit' || result.outcome === 'failed')) return 'rejected';
  if (results.some((result) => result.outcome === 'unconfirmed')) return 'unconfirmed';
  return 'passed';
}

/**
 * Folds check outcomes into the base verdict. A hit or failed check rejects
 * outright (its own threshold already demanded confidence); an unconfirmed
 * require check downgrades a pass to an unsure unknown so live mode escalates
 * to vision, which sees the same checks.
 */
export function combineVerificationChecks(base: JevVerificationJudgment, checks: JevCheckResult[]): JevVerificationJudgment {
  if (!checks.length) return base;
  const issues = checks.map(checkIssue).filter((issue): issue is string => issue !== null);
  const blocking = checks.filter((check) => check.outcome === 'hit' || check.outcome === 'failed');
  if (blocking.length) {
    const confidence = Math.min(...blocking.map((check) => check.confidence ?? 0));
    return { decision: 'reject', confidence, unsure: false, checks, issues };
  }
  if (base.decision !== 'reject' && checks.some((check) => check.outcome === 'unconfirmed')) {
    return { decision: 'unknown', confidence: base.confidence, unsure: true, checks, issues };
  }
  return { ...base, checks, issues };
}

export interface JevTermMatchContext {
  query: string;
  includedTerms: string;
  excludedTerms: string;
  title: string;
  condition?: string | null;
}

export interface JevTermMatchJudgment {
  decision: 'pass' | 'reject' | 'unknown';
  confidence: number | null;
  unsure: boolean;
}

export interface JevNegotiabilityContext {
  marketplace: string;
  title: string;
  condition?: string | null;
  description: string | null;
}

export interface JevNegotiabilityJudgment {
  decision: 'negotiable' | 'fixed' | 'unknown';
  confidence: number | null;
  unsure: boolean;
}

export interface JevConditionMatchContext {
  requestedCondition: string;
  listingCondition?: string | null;
  title: string;
}

export interface JevConditionMatchJudgment {
  decision: 'match' | 'mismatch' | 'unknown';
  confidence: number | null;
  unsure: boolean;
}

export interface JevVariantContext {
  query: string;
  title: string;
  condition?: string | null;
  variants: Array<{ id: string; label: string; terms: string }>;
}

export interface JevVariantJudgment {
  /** The chosen variant's id, or null for `none`/`unknown`. */
  variantId: string | null;
  decision: 'variant' | 'none' | 'unknown';
  confidence: number | null;
  unsure: boolean;
}

async function postDecisions(body: Record<string, unknown>, apiKey: string, label: string, fetcher: typeof fetch) {
  for (let attempt = 0; attempt < PROVIDER_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await attemptDecisions(body, apiKey, label, fetcher);
    } catch (error) {
      const retryable = error instanceof JevError
        ? error.kind === 'provider' && isRetryableProviderStatus(error.status)
        : isTransientFetchError(error);
      if (!retryable || attempt === PROVIDER_MAX_ATTEMPTS - 1) throw error;
      await sleep(providerBackoffMs(attempt));
    }
  }
  throw new JevError(`OpenRouter Decisions returned ${label} without answers`, 502, 'format');
}

async function attemptDecisions(body: Record<string, unknown>, apiKey: string, label: string, fetcher: typeof fetch) {
  const response = await fetcher(JEV_DECISIONS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });

  const rawBody = await response.text();
  let parsed: { error?: { message?: unknown } | string; answers?: unknown } | null;
  try {
    parsed = JSON.parse(rawBody) as typeof parsed;
  } catch {
    throw new JevError(`OpenRouter Decisions returned an invalid response (${response.status})`, response.status >= 400 ? response.status : 502);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new JevError(`OpenRouter Decisions returned ${label} without answers`, 502, 'format');
  }
  if (!response.ok) {
    const providerError = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    throw new JevError(safeProviderMessage(typeof providerError === 'string' ? providerError : `OpenRouter Decisions returned ${response.status}`), response.status);
  }
  if (!parsed.answers || typeof parsed.answers !== 'object') {
    throw new JevError(`OpenRouter Decisions returned ${label} without answers`, 502, 'format');
  }
  return parsed.answers as Record<string, unknown>;
}

/** Shadow-capable Jev relevance judgment. Mirrors classifyListingRelevanceWithDeepSeek's policy. */
export async function classifyListingRelevanceWithJev(
  context: ListingRelevanceContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevRelevanceJudgment> {
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_RELEVANCE_SESSION_ID,
    state: {
      query: context.query,
      includedTerms: context.includedTerms || null,
      excludedTerms: context.excludedTerms || null,
      listing: {
        marketplace: context.marketplace,
        title: context.title,
        condition: context.condition ?? null,
        location: context.location ?? null,
        description: context.description ?? null,
      },
    },
    questions: {
      relevant: {
        type: 'noul',
        instructions: 'Is the listing for the sought item itself, rather than an accessory, part, or unrelated good merely mentioning or compatible with the sought item (`query`)? Answer yes only when the sought item is the primary subject of the listing (`listing.title`). A different component or device that merely mentions the sought item as a specification, included chip, or compatibility (e.g. a motherboard from a laptop that has the sought GPU, a laptop containing it, a cooler or case for it) is not the sought item, even when the model numbers look close. Use `listing.title` and `listing.condition` as evidence: a title or condition stating the item is broken, damaged, non-working, defective, incomplete, for repair, or for parts — in any language (e.g. Polish `uszkodzony`, `uszkodzona`, `niesprawny`, `na czesci`, `dawca czesci`, `do naprawy`) — means no, even without a description.',
        criteria: {
          // OpenRouter requires both keys when criteria is present on a noul.
          true: 'The sought item itself is the primary subject of the listing (legitimate variants or bundles centered on it count), with no indication it is broken or for parts.',
          false: 'Accessories/parts for it, other goods that merely include, mention, or feature it (including a different component or device that only cites it as a spec, chip, or compatibility), services, wanted ads, unrelated items, compatibility-only mentions, or items explicitly broken, damaged, non-working, defective, incomplete, for repair, or for parts in any language.',
        },
      },
    },
  }, config.apiKey, 'listing relevance', fetcher);

  const parsed = noulAnswerSchema.safeParse(answers.relevant);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing relevance with an invalid shape', 502, 'format');
  const p = parsed.data.noul;
  return { relevant: p >= 0.5, p, unsure: isRelevanceUnsure(p) };
}

/** Shadow-capable Jev verification judgment. Mirrors verifyListingDescriptionWithDeepSeek's policy. */
export async function verifyListingDescriptionWithJev(
  context: ListingDescriptionVerificationContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevVerificationJudgment> {
  const checks = context.checks ?? [];
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_VERIFICATION_SESSION_ID,
    state: {
      listing: {
        marketplace: context.marketplace,
        title: context.title,
        condition: context.condition ?? null,
        description: context.description,
      },
      watch: {
        query: context.query?.trim() || null,
        includedTerms: context.includedTerms?.trim() || null,
        excludedTerms: context.excludedTerms?.trim() || null,
        ...(checks.length ? { checks: checks.map((check) => check.text) } : {}),
      },
    },
    questions: {
      ...checkQuestions(checks, 'watch.checks'),
      verification: {
        type: 'choice',
        instructions: 'Given `listing.title`, `listing.condition`, `listing.description`, and the sought item named by `watch.query`, is this second-hand listing safe to surface as a very strong or exceptional deal? Be pragmatic about normal Polish/EU marketplace listings (OLX, Allegro Lokalnie, Vinted): a listing does NOT need an explicit magic word like `sprawny` or `tested` to pass. Descriptions of normal use (e.g. used for gaming/work, low temperatures, upgrading or switching to a newer model), positive condition (good, very good, ideal, like new, new/unused), or standard OEM/tray hardware in a plastic blister/tray — with no disclosed defects or deal-breakers — are enough evidence to pass. Read any language and tolerate missing diacritics or misspellings (e.g. Polish `sprawny`, `w pelni sprawny`, `dziala bez zarzutu`, `stan idealny`, `bardzo dobry`, `uzywany do gier`, `nowy`; Romanian `perfect functional`, `functioneaza perfect`; German `voll funktionsfähig`). Pickup, shipping, payment, or thank-you lines are neutral and neither add nor remove evidence. Ordinary minor cosmetic wear on used items is normal. Missing original box, retail packaging, receipt, invoice, proof of purchase, warranty, or return policy on second-hand, OEM, or tray hardware (e.g. a CPU in a plastic blister/tray or a loose GPU) is normal and is NEVER a material problem or a reason to reject or mark unsure unless explicitly required by a watch check.',
        criteria: {
          pass: 'The listing identifies the sought item (not an accessory, empty box, or part), describes normal use, working operation, or good/very good/ideal/like-new/new/unused condition (including OEM/tray items in a blister/tray) in any language, and discloses no material defect or deal-breaker. No explicit word like "sprawny" or mention of testing, box, receipt, warranty, or return policy is required.',
          reject: 'Only for genuine deal-breakers: explicit broken, damaged, defective, non-working, untested, bent pins, display artifacts, repair/for-parts, missing an essential functional component, account or carrier lock, water damage, misleading or bait pricing (e.g. price is for a different item in a bundle/list or per-piece bait), clear scam or fake/counterfeit/replica — or the listing is for a wrong item, accessory, empty box, manual, sticker, part, or replacement component (fan, cooler, cooling, case, cable, adapter, battery) rather than the sought item itself, even when functional. Do not reject for ordinary minor cosmetic wear or missing box/packaging/receipt/warranty.',
          unknown: 'Only when the description is genuinely missing, uninformative (e.g. only pickup, price, shipping, or contact details with no information about the item or its condition/use), ambiguous, or contradictory, or when an explicit watch require check cannot be confirmed. Do not infer safety solely from a low price or general product knowledge.',
        },
      },
    },
  }, config.apiKey, 'listing description verification', fetcher);

  const parsed = choiceAnswerSchema.safeParse(answers.verification);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing description verification with an invalid shape', 502, 'format');
  const decision = parsed.data.choice === 'pass' || parsed.data.choice === 'reject' ? parsed.data.choice : 'unknown';
  const confidence = typeof parsed.data.confidence === 'number' && Number.isFinite(parsed.data.confidence)
    ? parsed.data.confidence
    : null;
  const base: JevVerificationJudgment = { decision, confidence, unsure: isVerificationUnsure(decision, confidence) };
  const results = parseCheckResults(answers, checks);
  return combineVerificationChecks(base, results);
}

/**
 * Manual-search checks: the same per-check questions as deal verification,
 * without the deal-safety verdict, over whatever description is at hand.
 */
export async function classifyChecksWithJev(
  context: { marketplace: string; title: string; condition?: string | null; description?: string | null; checks: VerificationCheck[] },
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevCheckResult[]> {
  if (!context.checks.length) return [];
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_CHECKS_SESSION_ID,
    state: {
      listing: {
        marketplace: context.marketplace,
        title: context.title,
        condition: context.condition ?? null,
        description: context.description ?? null,
      },
      checks: context.checks.map((check) => check.text),
    },
    questions: checkQuestions(context.checks, 'checks'),
  }, config.apiKey, 'listing checks', fetcher);
  return parseCheckResults(answers, context.checks);
}

/** P1: near-miss rescue for deterministic term filtering. Only a confident pass widens results; unknown/reject keeps the drop. */
export async function classifyTermMatchWithJev(
  context: JevTermMatchContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevTermMatchJudgment> {
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_TERM_MATCH_SESSION_ID,
    state: {
      query: context.query,
      includedTerms: context.includedTerms || null,
      excludedTerms: context.excludedTerms || null,
      listing: {
        title: context.title,
        condition: context.condition ?? null,
      },
    },
    questions: {
      termMatch: {
        type: 'choice',
        instructions: 'Given `query`, `includedTerms`, `excludedTerms`, and `listing.title`, does the listing title denote the sought item honoring the include/exclude intent? Accept inflections, synonyms, abbreviations, and word-order variants (e.g. Polish declensions, `PS5` vs `Playstation 5`). Reject only when the title is a different item or clearly hits an excluded meaning.',
        criteria: {
          pass: 'The title denotes the sought item and honors include/exclude intent despite wording differences.',
          reject: 'The title is a different item, an accessory/part, or clearly matches an excluded meaning.',
          unknown: 'Title too short, ambiguous, or not enough evidence to decide. Do not guess from price or general product knowledge.',
        },
      },
    },
  }, config.apiKey, 'listing term match', fetcher);

  const parsed = choiceAnswerSchema.safeParse(answers.termMatch);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing term match with an invalid shape', 502, 'format');
  const decision = parsed.data.choice === 'pass' || parsed.data.choice === 'reject' ? parsed.data.choice : 'unknown';
  const confidence = typeof parsed.data.confidence === 'number' && Number.isFinite(parsed.data.confidence)
    ? parsed.data.confidence
    : null;
  return { decision, confidence, unsure: isFuzzyMatchUnsure(decision, confidence) };
}

/** P2: negotiability judgment over already-fetched description text. Only upgrades unknown; never overrides explicit fixed. */
export async function classifyNegotiabilityWithJev(
  context: JevNegotiabilityContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevNegotiabilityJudgment> {
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_NEGOTIABILITY_SESSION_ID,
    state: {
      listing: {
        marketplace: context.marketplace,
        title: context.title,
        condition: context.condition ?? null,
        description: context.description,
      },
    },
    questions: {
      negotiability: {
        type: 'choice',
        instructions: 'Given `listing.title` and `listing.description`, does the seller invite price negotiation or an offer? Accept explicit and clearly implied invitations in any language (e.g. `do negocjacji`, `cena do uzgodnienia`, `mozna sie dogadac`, `negotiable`, `open to offers`). Fixed means an explicit firm-price or no-negotiation statement.',
        criteria: {
          negotiable: 'Explicit or clearly implied invitation to negotiate, make an offer, or agree on price.',
          fixed: 'Explicit fixed, firm, non-negotiable price, or refusal to negotiate.',
          unknown: 'No negotiation signal either way, ambiguous, or not enough evidence. Do not infer from a low price or title alone.',
        },
      },
    },
  }, config.apiKey, 'listing negotiability', fetcher);

  const parsed = choiceAnswerSchema.safeParse(answers.negotiability);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing negotiability with an invalid shape', 502, 'format');
  const decision = parsed.data.choice === 'negotiable' || parsed.data.choice === 'fixed' ? parsed.data.choice : 'unknown';
  const confidence = typeof parsed.data.confidence === 'number' && Number.isFinite(parsed.data.confidence)
    ? parsed.data.confidence
    : null;
  return { decision, confidence, unsure: isNegotiabilityUnsure(decision, confidence) };
}

/** P3: condition-filter judgment for Polish marketplace labels. Only a confident match rescues a deterministic miss. */
export async function classifyConditionMatchWithJev(
  context: JevConditionMatchContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevConditionMatchJudgment> {
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_CONDITION_SESSION_ID,
    state: {
      requestedCondition: context.requestedCondition,
      listing: {
        condition: context.listingCondition ?? null,
        title: context.title,
      },
    },
    questions: {
      conditionMatch: {
        type: 'choice',
        instructions: 'Given `requestedCondition` and `listing.condition` (with `listing.title` as fallback), does the listing satisfy the requested condition? `new` means factory-new only (`Nowe`, `new`); `used` means any stated non-new condition. Accept Polish labels and synonyms (`Jak nowy`, `Idealny`, `Bardzo dobry`, `Uzywane`). Missing condition cannot satisfy a specific request.',
        criteria: {
          match: 'The listing condition clearly satisfies the requested condition.',
          mismatch: 'The listing condition clearly does not satisfy the requested condition.',
          unknown: 'Condition missing, ambiguous, or not enough evidence. Do not guess from price or title alone.',
        },
      },
    },
  }, config.apiKey, 'listing condition match', fetcher);

  const parsed = choiceAnswerSchema.safeParse(answers.conditionMatch);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing condition match with an invalid shape', 502, 'format');
  const decision = parsed.data.choice === 'match' || parsed.data.choice === 'mismatch' ? parsed.data.choice : 'unknown';
  const confidence = typeof parsed.data.confidence === 'number' && Number.isFinite(parsed.data.confidence)
    ? parsed.data.confidence
    : null;
  return { decision, confidence, unsure: isFuzzyMatchUnsure(decision, confidence) };
}

/**
 * Model-variant fallback for watch listings no variant rule matched (they
 * would otherwise land in Other / unclassified). Variant ids are user-defined,
 * so choices use positional ids (`v1`, `v2`, …) mapped back here. Only a
 * confident pick assigns a variant; `none` and `unknown` keep it in Other.
 */
export async function classifyWatchVariantWithJev(
  context: JevVariantContext,
  config: { apiKey: string; model?: string | null },
  fetcher: typeof fetch = fetch,
): Promise<JevVariantJudgment> {
  const choiceIds = context.variants.map((_, index) => `v${index + 1}`);
  const criteria: Record<string, string> = {};
  context.variants.forEach((variant, index) => {
    criteria[choiceIds[index]] = `The listing is the "${variant.label}" model (its titles usually contain: ${variant.terms}).`;
  });
  criteria.none = 'The listing is a model not in the list, a bundle of several models, an accessory, or a part.';
  criteria.unknown = 'The title is too short or ambiguous to tell which model it is. Do not guess from price.';
  const answers = await postDecisions({
    model: resolveJevModel(config.model),
    session_id: JEV_VARIANT_SESSION_ID,
    state: {
      query: context.query,
      variants: context.variants.map((variant, index) => ({ id: choiceIds[index], label: variant.label, terms: variant.terms })),
      listing: {
        title: context.title,
        condition: context.condition ?? null,
      },
    },
    questions: {
      variant: {
        type: 'choice',
        instructions: 'Given `query` (the watch search), `variants` (the models this watch tells apart), and `listing.title`, which single variant is the listing for? Match on model identity, accepting abbreviations, Polish inflections, missing spaces, and word-order variants (e.g. `13pro`, `trzynastka pro`). Pick the most specific variant that fits; choose `none` for another model, a bundle, or an accessory.',
        criteria,
      },
    },
  }, config.apiKey, 'listing variant', fetcher);

  const parsed = choiceAnswerSchema.safeParse(answers.variant);
  if (!parsed.success) throw new JevError('OpenRouter Decisions returned listing variant with an invalid shape', 502, 'format');
  const index = choiceIds.indexOf(parsed.data.choice);
  const decision = index >= 0 ? 'variant' : parsed.data.choice === 'none' ? 'none' : 'unknown';
  const confidence = typeof parsed.data.confidence === 'number' && Number.isFinite(parsed.data.confidence)
    ? parsed.data.confidence
    : null;
  return {
    variantId: index >= 0 ? context.variants[index].id : null,
    decision,
    confidence,
    unsure: isFuzzyMatchUnsure(decision, confidence),
  };
}
