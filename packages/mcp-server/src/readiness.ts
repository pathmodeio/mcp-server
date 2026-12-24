import { readGradedOutcomeTexts, readLocallyAnsweredChoices, readOpenChoiceOutcomeClaims, readOpenProductChoices, type ChoiceBackingBody } from '../../intentspec-format/briefChoices';
import { absentHintFor, readingWarnings } from '../../intentspec-format/unreadText';
import {
    FI_ACTOR_RE, FI_ACTOR_STRUCT_RE, FI_CAPABILITY_RE, FI_CONSTRAINT_MARKER_RE, FI_GENERIC_TITLE_WORDS,
    FI_OUTCOME_MEASURABLE_RE, FI_OUTCOME_REFUSAL_CASE_RE, FI_OUTCOME_REFUSAL_RE, FI_OUTCOME_SUBJECTIVE_RE, FI_PROBLEM_RE,
    FI_VAGUE_MARKER_RE,
} from '../../intentspec-format/finnishReadinessVocabulary';
export { readOpenProductChoices } from '../../intentspec-format/briefChoices';

/**
 * Deterministic intent readiness gate — the preflight.
 *
 * This is a PORT of the canonical gate in lib/intentReadiness.ts (the MCP package
 * cannot import app/lib code). Every regex and threshold below must stay
 * byte-identical to the source; lib/preflightReadinessParity.test.ts in the app
 * repo runs both implementations over the calibration corpus and the
 * Preflight demo specs, and fails CI on any divergence. Edit the app lib first,
 * then mirror the change here. The Finnish vocabulary (FI_*) is not copied: both gates import it
 * from packages/intentspec-format/finnishReadinessVocabulary.ts, and only its use is mirrored.
 *
 * Pure functions only: no I/O, no network, no model calls. The same spec gets
 * the same verdict every run — that determinism is the product claim on
 * https://preflight.pathmode.io, so keep it true.
 */

// ── Text/shape coercion (mirrors lib/intentReadiness coerceText/asArray) ───

export function coerceText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        const cand = o.description ?? o.rule ?? o.text ?? o.name ?? o.scenario ?? o.title ?? o.value ?? o.label ?? o.content;
        if (typeof cand === 'string') return cand;
    }
    return '';
}

export function asArray<T>(value: T | T[] | null | undefined): T[] {
    if (Array.isArray(value)) return value;
    if (value === null || value === undefined) return [];
    return [value];
}

/** Mirrors lib/intentSpecHelpers.outcomeText: outcomes arrive as strings or { text }. */
function outcomeText(o: unknown): string {
    if (typeof o === 'string') return o;
    const t = (o as { text?: unknown } | null | undefined)?.text;
    return typeof t === 'string' ? t : '';
}

const PLACEHOLDER_INTENT_TITLES = new Set(['new intent', 'untitled intent']);
const TEMPLATE_PATTERNS = [
    /\[your category\]/i,
    /^template$/i,
    /^placeholder$/i,
    /^todo$/i,
    /^tbd$/i,
];

function isLikelyPlaceholderText(value: string | null | undefined): boolean {
    const text = coerceText(value).trim();
    if (!text) return false;
    if (text.length <= 2) return true;
    return TEMPLATE_PATTERNS.some((pattern) => pattern.test(text));
}

// ── The six calibrated gates ────────────────────────────────────────────────

const GENERIC_TITLE_WORDS = new Set([
    'new', 'my', 'our', 'the', 'a', 'an', 'this', 'that', 'some', 'more', 'better',
    'intent', 'intents', 'feature', 'features', 'idea', 'ideas', 'spec', 'specs',
    'draft', 'drafts', 'test', 'tests', 'todo', 'tbd', 'wip', 'stuff', 'thing', 'things',
    'untitled', 'placeholder', 'misc', 'general', 'various', 'update', 'updates',
    'improvement', 'improvements', 'improve', 'fix', 'fixes', 'change', 'changes',
    'work', 'item', 'items', 'task', 'tasks',
]);

export function isTitleMeaningful(title: string | null | undefined): boolean {
    const t = coerceText(title).trim();
    if (!t) return false;
    if (PLACEHOLDER_INTENT_TITLES.has(t.toLowerCase())) return false;
    if (TEMPLATE_PATTERNS.some((pattern) => pattern.test(t))) return false;
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length < 2) return false;
    // The English lookup strips å, ä and ö exactly as it always did; the Finnish one keeps them.
    return words.some((w) => {
        const word = w.toLowerCase().replace(/[^a-z0-9åäö-]/gi, '');
        return !GENERIC_TITLE_WORDS.has(word.replace(/[åäö]/g, '')) && !FI_GENERIC_TITLE_WORDS.has(word);
    });
}

const CONSTRAINT_MARKER_RE = /\b(never|must|not|no|don'?t|cannot|can'?t|forbidden|prohibit\w*|avoid|without|only|at most|at least|within|under|below|above|max\w*|limit\w*|cap(?:ped|s)?|quota|budget|respect\w*|comply|complian\w*|conform\w*|keep|stays?|remains?|preserve\w*|maintain\w*|require[sd]?|always|read[- ]only|backward[- ]?compatib\w*|p\d{2})\b/i;

export function isConstraintConcrete(value: unknown): boolean {
    const t = coerceText(value).trim();
    if (t.length < 8) return false;
    return CONSTRAINT_MARKER_RE.test(t) || FI_CONSTRAINT_MARKER_RE.test(t) || t.length >= 40;
}

export function isVerificationCheckSubstantive(description: string | null | undefined): boolean {
    const t = coerceText(description).trim();
    if (isLikelyPlaceholderText(t)) return false;
    return t.split(/\s+/).filter(Boolean).length >= 3;
}

const ACTOR_RE = /\b(users?|customers?|clients?|teams?|developers?|admins?|administrators?|visitors?|subscribers?|buyers?|sellers?|operators?|managers?|patients?|agents?|founders?|owners?|leads?|members?|employees?|hires?|applicants?|candidates?|players?|creators?|curators?|seekers?|parents?|students?|teachers?|shoppers?|merchants?|reviewers?|engineers?|designers?|analysts?|marketers?|recruiters?|stakeholders?|people|staff)\b/i;
const ACTOR_STRUCT_RE = /\b(enable|allow|let|help|give|empower|support)\s+[A-Za-z]|\bfor\s+[a-z]+\s+(to|who|so)\b|\b[A-Za-z]+['’]s\b|\b[A-Z][a-z]{2,}\s+(can'?t|cannot|can|could|should|needs?|wants?|struggles?|fails?|miss\w*|lose|loses)\b/;
const PROBLEM_RE = /\b(can'?t|cannot|unable|struggl\w*|fail\w*|drop\w*|abandon\w*|miss\w*|los\w*|break\w*|broken|block\w*|confus\w*|delay\w*|bottleneck|stale|stuck|friction|painful|manual\w*|by hand|error\w*|slow|waste\w*|risk\w*)\b/i;
const CAPABILITY_RE = /\b(enable|allow|let|help|give|empower|provide|support|lift|raise|reduce|cut|eliminat\w*|increase|decrease|improve|streamlin\w*|automat\w*|speed up|accelerat\w*|guarantee|ensure|deliver|complete|clear|maintain|achieve|unlock|simplif\w*|consolidat\w*|surface|track|measure|see|view|access|find|understand|know|preview|schedule|resume|inspect|reorder|publish|reconcile|bulk|able to|act on)\b/i;
const VAGUE_MARKER_RE = /\b(best[- ]in[- ]class|world[- ]class|seamless\w*|cutting[- ]edge|delight\w*|intuitive|robust|holistic|synerg\w*|revolutioniz\w*|next[- ]gen\w*|frictionless|game[- ]chang\w*|state[- ]of[- ]the[- ]art|leverage|do more|happ(y|ier|iness)|smoother|polished|magical|amazing|wow)\b/i;

export function isObjectiveSpecific(objective: string | null | undefined): boolean {
    const t = coerceText(objective).trim();
    if (t.length <= 35) return false;
    if ((VAGUE_MARKER_RE.test(t) || FI_VAGUE_MARKER_RE.test(t)) && !OUTCOME_NUMERIC_RE.test(t)) return false;
    const hasActor = ACTOR_RE.test(t) || ACTOR_STRUCT_RE.test(t) || FI_ACTOR_RE.test(t) || FI_ACTOR_STRUCT_RE.test(t);
    const hasIntent = PROBLEM_RE.test(t) || CAPABILITY_RE.test(t) || FI_PROBLEM_RE.test(t) || FI_CAPABILITY_RE.test(t);
    return hasActor && hasIntent;
}

const OUTCOME_NUMERIC_RE = /\d|%|≥|≤|>=|<=/;
// Spelled-out cardinal thresholds ("target: exactly one", "zero new occurrences", "catches all
// three injected forks"). A literal digit is accepted anywhere, but "one" is also a pronoun and an
// article ("one of the", "no one", "one day"), so a word number counts only in a count context:
// a quantifier in front of it, a stated target, or bare "zero" outside a hyphenated compound
// ("zero regressions" yes, "zero-config" no). Used by isOutcomeMeasurable only; the objective
// vagueness floor keeps requiring a literal digit. Measured 2026-09-15: this gap alone flipped a
// competitor spec's verdict (docs/competitive-intel/spark-spec-teardown.md, "Results").
const WORD_NUMBER = 'zero|one|two|three|four|five|six|seven|eight|nine|ten';
const OUTCOME_WORD_NUMBER_RE = new RegExp(
    `\\b(?:exactly|precisely|only|just|all|at most|up to|down to)\\s+(?:${WORD_NUMBER})\\b(?!-)` +
    `|\\btargets?\\s*(?::|=|\\s+is|\\s+of)\\s*(?:exactly\\s+|precisely\\s+)?(?:${WORD_NUMBER}|none)\\b(?!-)` +
    `|\\bzero\\b(?!-)`,
    'i',
);
// A word number followed by a unit is an amount too ("three days before", "thirty minutes"), read like
// its digits. The unit is required because a bare count is mostly not a measure ("two teams use it").
// "One" needs before or after as well: "one day" alone is an idiom. See
// lib/intentReadiness.ts for the measurement.
const OUTCOME_WORD_AMOUNT_RE = new RegExp(
    `\\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety)\\s+` +
    `(?:(?:business|working|calendar|consecutive|full)\\s+)?(?:(?:seconds|minutes|hours|days|weeks|months|years)\\b(?!\\s+ago\\b)|(?:percent|clicks|taps|attempts)\\b|times\\b(?!\\s+better\\b))` +
    `|\\bone\\s+(?:minute|hour|day|week|month|year)\\s+(?:before|after|in advance)\\b`,
    'i',
);
const OUTCOME_METRIC_RE = /\b(under|within|at least|no more than|fewer than|less than|more than|reach\w*|drop\w*|ris\w*|grow\w*|increas\w*|decreas\w*|reduc\w*|eliminat\w*|stays?\s+(under|below|above|within)|from\s.{1,200}?\sto\s|success rate|completion rate|conversion|retention|adoption|rate\b|score|benchmark|baseline|per\s+\w+|time[- ]to)\b/i;
const OUTCOME_CAPABILITY_RE = /\b([a-z]+s?|they|anyone|everyone)\s+(can|could|sees?|views?|receives?|gets?|is able|are able|able to)\b/i;
const OUTCOME_STATE_RE = /\b(no longer|without\s+\w+|is fully|are fully|displays?|shows?|appears?|visible|notified|confirmed|enabled|disabled|redirected|templated|automated|documented|exists?|persists?|never|always|produces?\s+no\b|results?\s+in\s+no\b|with\s+no\b|free of)\b/i;
// Observable changes can describe a replacement, a filtered set or a user action.
const OUTCOME_TRANSITION_RE = /\b(replaces?\s+(?:the\s+)?(?:previous|old|prior|existing|current)\s+(?:list|results?|rows?|content|values?|entries|items?)|contains?\s+(?:only|exactly)\s+(?:the\s+)?\w+\s+(?:matching|selected|where|with)|lets?\s+(?:the\s+)?\w+\s+(?:request|download|export|open|edit|resend|cancel)\s+\w+)\b/i;
// A set the view defines ("only the filtered rows", "only the rows currently shown"), pointed at by "the"
// or "currently". "Only the needed rows" is a judgment, not a view. See lib/intentReadiness.ts.
const VIEW_SET = 'filtered|selected|matching|shown|displayed';
const OUTCOME_VIEW_SET_RE = new RegExp(
    `\\b(?:contains?|includes?)\\s+(?:only|exactly)\\s+` +
    `(?:(?:\\w+\\s+){0,3}currently\\s+|the\\s+(?:(?!\\w+ly\\b)\\w+\\s+)?)(?:${VIEW_SET})\\b`,
    'i',
);
// A refusal counts only beside a qualifier saying which case is refused or what the refusal names:
// "bad requests are rejected" names nothing a test could send. See lib/intentReadiness.ts.
const OUTCOME_REFUSAL_RE = /\b(?:prevented|blocked)\b|\b(?:is|are|was|were|be|been|being|gets?|got)\s+(?:not\s+|then\s+|also\s+|still\s+|\w+ly\s+)?(?:refused|rejected)\b|\b(?:refuses?|rejects?)\b/i;
const OUTCOME_REFUSAL_CASE_RE = /\b(?:with|that|which|who|whose|where|from|for|while|until|unless|when|whenever|if|before|after|once|than|outside|beyond|missing|containing|lacking|names?|naming|lists?|listing|quotes?|quoting|cites?|citing|identif(?:y|ies|ying)|points?\s+to)\b/i;
const OUTCOME_SUBJECTIVE_RE = /\b(amazing|delight\w*|happ(y|ier|iness)|satisf\w*|quality|love[ds]?|world[- ]class|best[- ]in[- ]class|seamless\w*|intuitive|polished|magical|wow|delightful|engaging|meaningful\w*)\b/i;

export function isOutcomeMeasurable(text: string): boolean {
    const t = coerceText(text).trim();
    if (!t) return false;
    if (OUTCOME_SUBJECTIVE_RE.test(t) || FI_OUTCOME_SUBJECTIVE_RE.test(t)) return false;
    return OUTCOME_NUMERIC_RE.test(t) || OUTCOME_WORD_NUMBER_RE.test(t) || OUTCOME_WORD_AMOUNT_RE.test(t) || OUTCOME_METRIC_RE.test(t) || OUTCOME_CAPABILITY_RE.test(t) || OUTCOME_STATE_RE.test(t)
        || (OUTCOME_REFUSAL_RE.test(t) && OUTCOME_REFUSAL_CASE_RE.test(t))
      || OUTCOME_TRANSITION_RE.test(t) || OUTCOME_VIEW_SET_RE.test(t)
        || FI_OUTCOME_MEASURABLE_RE.test(t)
        || (FI_OUTCOME_REFUSAL_RE.test(t) && FI_OUTCOME_REFUSAL_CASE_RE.test(t));
}

// ── Verdict ─────────────────────────────────────────────────────────────────

export const READINESS_BLOCKER_DESCRIPTIONS: Record<string, string> = {
    objective: 'Objective is too vague — name the actor and the concrete failure they hit today.',
    goal: 'Title is missing or generic — name the intent in a short, specific noun phrase.',
    outcomes: 'Outcomes are not all measurable — at least two-thirds need a testable or observable threshold.',
    constraints: 'No hard constraint — name at least one thing that must never happen.',
    edgeCases: 'No edge case with a defined expected behavior.',
    verification: 'No concrete verification — describe at least one check specific enough to run.',
};

/**
 * MIRROR of `OUTCOMES_TOO_FEW_BLOCKER` in lib/intentReadiness.ts; see its comment for why the
 * outcomes gate needs two messages. The threshold is unchanged.
 */
export const READINESS_OUTCOMES_TOO_FEW_BLOCKER =
    'Fewer than two outcomes. Name at least two, one per list item, so each can be checked on its own.';

/**
 * MIRROR of `OBJECTIVE_ABSENT_BLOCKER` in lib/intentReadiness.ts: "too vague" is a judgment about
 * text, and it was printed when the reader found none. Absent is decided as `detail.objective`
 * decides it, placeholders included, so the message never contradicts the state.
 */
export const READINESS_OBJECTIVE_ABSENT_BLOCKER =
    'No objective found. Name who has the problem and the concrete failure they hit today.';

export function readinessBlockerFor(key: string, spec: ReadinessSpecInput): string {
    if (key === 'objective') {
        const text = coerceText(spec.objective).trim();
        return !text || isLikelyPlaceholderText(text) ? READINESS_OBJECTIVE_ABSENT_BLOCKER : READINESS_BLOCKER_DESCRIPTIONS.objective;
    }
    if (key !== 'outcomes') return READINESS_BLOCKER_DESCRIPTIONS[key];
    return asArray(spec.outcomes).map(o => outcomeText(o).trim()).filter(Boolean).length < 2
        ? READINESS_OUTCOMES_TOO_FEW_BLOCKER
        : READINESS_BLOCKER_DESCRIPTIONS.outcomes;
}

/** Display order for the gate strip (title first, matching the Preflight page). */
// ── Confirmation anchoring ──────────────────────────────────────────────────

/**
 * Remove PAIRED markdown emphasis markers and nothing else.
 *
 * The earlier version replaced every asterisk in the text with nothing. That
 * was wrong in both directions at once: dropping a literal wildcard (`search * patterns` ->
 * `search patterns`) is a substantive edit that kept its confirmation live, while `_italic_` was
 * left alone so a formatting-only edit invalidated one. Emphasis needs an opening marker followed
 * by non-space and a matching closer, so a lone `*` or `_` survives. Looped because markers nest.
 */
function stripEmphasis(text: string): string {
    let prev: string;
    let out = text;
    do {
        prev = out;
        out = stripEmphasisOnce(out);
    } while (out !== prev);
    return out;
}

/**
 * `out.replace(/(\*\*|__|\*|_)(?=\S)([\s\S]*?\S)\1/g, '$2')`, as lib/intentReadiness.ts still writes it,
 * without rescanning the rest of the text for every marker that has no closer: the regex took
 * seconds on 100 KB of `*a ` (security audit 2026-12-23, S1-18). The result must stay identical,
 * because both sides hash it into confirmation anchors.
 */
function stripEmphasisOnce(text: string): string {
    const space = /\s/;
    const exhausted = new Set<string>();
    let out = '';
    let i = 0;
    scan: while (i < text.length) {
        const char = text[i];
        if (char === '*' || char === '_') {
            for (const marker of [char + char, char]) {
                if (!text.startsWith(marker, i) || exhausted.has(marker)) continue;
                const start = i + marker.length;
                if (start >= text.length || space.test(text[start])) continue;
                let close = text.indexOf(marker, start + 1);
                while (close !== -1 && space.test(text[close - 1])) close = text.indexOf(marker, close + 1);
                // No closer after here means none for any later opener of this marker either.
                if (close === -1) { exhausted.add(marker); continue; }
                out += text.slice(start, close);
                i = close + marker.length;
                continue scan;
            }
        }
        out += char;
        i++;
    }
    return out;
}

/**
 * Fold away everything that is a rewrite of the same claim, and nothing that is a change to it.
 * NFC because one glyph has two encodings; soft hyphens because editors inject them invisibly;
 * quote/dash folding and PAIRED markdown emphasis because adding `**` around a word is
 * formatting, not a reword. An unpaired `*` or `_` is left alone: it is content (a wildcard),
 * and deleting it silently kept confirmations alive across a real change to the claim. Lowercased and whitespace-collapsed last.
 */
export function normalizeAnchor(value: unknown): string {
    return stripEmphasis(coerceText(value))
        .normalize('NFC')
        .replace(/­/g, '')
        .replace(/[‘’ʼ]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[–—]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

/**
 * 64-bit FNV-1a over the normalized field text, as 16 lowercase hex chars.
 *
 * NOT sha256, and deliberately not node:crypto. lib/intentReadiness.ts is imported by
 * 'use client' components (PreflightVerdictDemo, SpecPanel, DraftWorkspace), so the app-side
 * half of this parity pair runs in the browser, where node crypto does not exist and
 * crypto.subtle is async while this gate is synchronous and pure. Do not "upgrade" this to
 * sha256 without checking that constraint first.
 *
 * A weak hash is adequate because this is change detection, not a security boundary: anyone
 * who can forge a confirmation can edit the digest beside it. Accidental collision over 64 bits
 * is negligible, and a collision only means a confirmation outlives an edit it should not have.
 */
export function fieldDigest(text: unknown): string {
    const s = normalizeAnchor(text);
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < s.length; i++) {
        h = (h ^ BigInt(s.charCodeAt(i))) * prime & mask;
    }
    return h.toString(16).padStart(16, '0');
}

/** A confirmation or waiver as it arrives, before any structural validation. */
export interface ConfirmationRecord {
    dimension?: unknown; kind?: unknown; by?: unknown;
    anchor?: unknown; actor?: unknown; problem?: unknown;
    outcome?: unknown; observable?: unknown; reason?: unknown;
}

export interface RejectedConfirmation {
    /** Stable machine code; nothing is ever dropped silently. */
    code: 'unknown-dimension' | 'malformed' | 'stale' | 'waiver-requires-human' | 'nothing-to-confirm';
    dimension: string;
}

/** Only these two are waivable or confirmable. goal and verification are unrepresentable here. */
const CONFIRMABLE = ['objective', 'outcomes'] as const;

/**
 * A reviewer's judgment of one claim, which shares the confirmations column with the records this
 * gate reads. It is NOT gate input, so it is skipped rather than reported as rejected: one confirmed
 * outcome must never pass the whole outcome set. MIRROR of `isClaimConfirmationRecord` in
 * lib/intentReadiness.ts; the parity suite pins the two together.
 */
export function isClaimConfirmationRecord(entry: unknown): boolean {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const claim = (entry as { claim?: unknown }).claim;
    return typeof claim === 'string' && claim.trim() !== '';
}

/**
 * Apply confirmations to the dimensions the gate could not confirm lexically.
 *
 * Structural checks ONLY: the gate never reads the prose of `actor`, `problem` or `reason`, it
 * only checks that they are present and that the anchor still matches the field it was made
 * against. Interpreting them is the consumer's job, which is the whole point of the split.
 *
 * The uniform rule is `anchor === fieldDigest(current field text)`. It covers both kinds and
 * both directions: editing a confirmed objective kills the confirmation, and filling in an
 * objective that was waived as absent kills the waiver, because '' and the new text digest
 * differently.
 */
function applyConfirmations(
    detail: Record<string, DimensionDetail>,
    digests: Record<string, string>,
    raw: unknown,
): RejectedConfirmation[] {
    const rejected: RejectedConfirmation[] = [];
    for (const entry of asArray(raw)) {
        if (isClaimConfirmationRecord(entry)) continue;
        const c = (entry ?? {}) as ConfirmationRecord;
        const dim = coerceText(c.dimension).trim();
        const kind = coerceText(c.kind).trim();
        const by = coerceText(c.by).trim();

        if (!(CONFIRMABLE as readonly string[]).includes(dim)) {
            rejected.push({ code: 'unknown-dimension', dimension: dim || '(none)' });
            continue;
        }
        const d = detail[dim];
        if (kind === 'waived') {
            // Amendment A: a waiver is a human decision. An agent may propose one; only a human
            // may make it. Without this an agent's cheapest route to a green gate is one call.
            if (by !== 'human') { rejected.push({ code: 'waiver-requires-human', dimension: dim }); continue; }
            if (!coerceText(c.reason).trim()) { rejected.push({ code: 'malformed', dimension: dim }); continue; }
        } else if (kind === 'confirmed') {
            const filled = dim === 'objective'
                ? coerceText(c.actor).trim() && coerceText(c.problem).trim()
                : coerceText(c.outcome).trim() && coerceText(c.observable).trim();
            if (!filled) { rejected.push({ code: 'malformed', dimension: dim }); continue; }
            // M3: there is no path from a blank spec to a pass. Absent is unconfirmable;
            // waiving it is the honest move and stays available above.
            if (d?.state === 'absent') { rejected.push({ code: 'nothing-to-confirm', dimension: dim }); continue; }
        } else {
            rejected.push({ code: 'malformed', dimension: dim });
            continue;
        }

        if (coerceText(c.anchor).trim() !== digests[dim]) {
            rejected.push({ code: 'stale', dimension: dim });
            continue;
        }
        if (d && d.state !== 'pass') {
            d.state = kind === 'waived' ? 'not_applicable' : 'pass';
            d.confirmedBy = by === 'human' ? 'human' : 'agent';
            // Assurance is never taken from the record: a file cannot vouch for itself. Anything
            // arriving without an authenticated boundary is local-unverified, and renders that way.
            d.assurance = coerceText((c as { assurance?: unknown }).assurance).trim() === 'authenticated'
                ? 'authenticated' : 'local-unverified';
            if (kind === 'waived') d.reason = coerceText(c.reason).trim();
        }
    }
    return rejected;
}

export const READINESS_GATE_ORDER = ['goal', 'objective', 'outcomes', 'constraints', 'edgeCases', 'verification'] as const;

/** Blocker emission order — byte-identical to lib/intentReadiness computeReviewSignals. */
const BLOCKER_ORDER = ['objective', 'goal', 'outcomes', 'constraints', 'edgeCases', 'verification'] as const;

/** Loose spec shape: covers LocalIntent, cloud intent JSON, and hand-built specs. */
export interface ReadinessSpecInput {
    title?: unknown;
    objective?: unknown;
    outcomes?: unknown;
    constraints?: unknown;
    edgeCases?: unknown;
    verification?: unknown;
    /** Confirmations and waivers; see docs/READINESS_CONFIRMATION_CONTRACT.md. */
    confirmations?: unknown;
    /**
     * Spec context. The only key read here is `briefChoices`: durable product choices a brief
     * proposed and a human has not yet resolved. MIRROR of lib/briefChoices.ts
     * `unresolvedBriefChoices`; lib/preflightReadinessParity.test.ts fails if the two drift.
     */
    context?: unknown;
    /** Stand-in headings the parser recorded (packages/intentspec-format/standInHeadings.ts). */
    standInHeadings?: unknown;
    /** What the parser found that is not in effect, one sentence each (packages/intentspec-format/normalize.ts). */
    notInEffect?: unknown;
    /** Text the parser found in a list section that is not an item (packages/intentspec-format/unreadText.ts). */
    unreadText?: unknown;
}

/**
 * Why a dimension is not passing, which is not the same question as whether it passes.
 * MIRROR of DimensionState in lib/intentReadiness.ts; see that file for the full rationale.
 *
 * `absent` means nothing substantive was extracted and the blocker copy is fair.
 * `unconfirmed` means text WAS extracted and the lexical test rejected it, which on real
 * in-the-wild specs is usually OUR error: an audit of 80 changes found ~80% of objective
 * failures and ~94% of outcome failures are false negatives, most of them extracted
 * correctly and then discarded by the word lists (docs/research/openspec-corpus-audit.md).
 */
export type DimensionState = 'pass' | 'unconfirmed' | 'absent' | 'not_applicable';

export interface DimensionDetail {
    state: DimensionState;
    /** What the reader actually read for this dimension, for quoting back. */
    extracted?: string;
    /**
     * Set ONLY when this failure's message overrides the static one. MIRROR of
     * `DimensionDetail.blocker` in lib/intentReadiness.ts: objective fails either as absent or as
     * vague, outcomes either on count or on measurability, and `formatReadinessVerdict` never
     * receives the spec.
     */
    blocker?: string;
    /** MIRROR of `DimensionDetail.hint` in lib/intentReadiness.ts: absent dimensions only, advisory. */
    hint?: string;
    /** Set when a confirmation or waiver moved this dimension: who vouched, and how well we know it. */
    confirmedBy?: 'agent' | 'human';
    assurance?: 'authenticated' | 'local-unverified';
    /** The waiver's stated reason, for rendering the exception rather than hiding it. */
    reason?: string;
}

export interface ReadinessVerdict {
    ready: boolean;
    signals: Record<string, boolean>;
    failingBlockers: string[];
    /** Additive: failingBlockers stays byte-identical, richer messaging is opt-in. */
    detail: Record<string, DimensionDetail>;
    /** Confirmations that did not apply, with a reason. Nothing is ever dropped silently. */
    rejectedConfirmations: RejectedConfirmation[];
    /**
     * Ready once confirmations and waivers are counted. `ready` stays the pure lexical verdict
     * so a surface can distinguish what was earned from what was vouched for.
     */
    confirmedReady: boolean;
    /**
     * Product choices a brief proposed that no human has resolved, by question. Not one of the
     * six format checks: a spec can pass 6/6 and still carry an unresolved choice, and the two
     * are reported separately so neither launders the other.
     */
    openProductChoices: string[];
    /**
     * Resolved choices from an intent.md with no workspace binding that the spec backs up. They
     * count as settled for `executionReady`, and every surface labels them "answered locally
     * (unverified)": no resolution in such a file is verified. `answer` is the person's quoted
     * words when answer_product_choice recorded them. MIRROR of lib/intentReadiness.ts.
     */
    locallyAnsweredChoices: { question: string; answer?: string }[];
    /**
     * Outcome claims of open choices that the outcomes gate cannot read as measurable. Advisory, not
     * a blocker: accepting such a choice adds an outcome that counts against the outcomes check, so
     * the author should reword the claim before a person answers. MIRROR of lib/intentReadiness.ts.
     */
    choiceClaimWarnings: { question: string; text: string }[];
    /** What the file says that is not in effect, one sentence each. Advisory. MIRROR of lib/intentReadiness.ts. */
    readingWarnings: string[];
    /**
     * The one bit a handoff boundary acts on: `confirmedReady` AND no open product choice.
     * MIRROR of lib/intentReadiness.ts `ReviewReadiness.executionReady`; web, MCP server and
     * CLI must agree on it (Pathmode's root intent, outcome 2).
     */
    executionReady: boolean;
}

/** Flatten a verification field (checks[] plus legacy buckets) into check descriptions. */
function verificationDescriptions(verification: unknown): string[] {
    if (!verification || typeof verification !== 'object') return [];
    const v = verification as Record<string, unknown>;
    const out: string[] = [];
    for (const c of asArray(v.checks)) {
        const d = coerceText(c).trim();
        if (d) out.push(d);
    }
    for (const bucket of ['manualChecks', 'unitTests', 'e2eTests']) {
        for (const c of asArray(v[bucket])) {
            const d = coerceText(c).trim();
            if (d) out.push(d);
        }
    }
    return out;
}

/**
 * The preflight: six deterministic gates over an intent spec. Mirrors
 * lib/intentReadiness.computeReviewSignals with conversationFirst semantics
 * (the legacy phase-engagement signal never gates the verdict here).
 */
export function computeReadinessVerdict(spec: ReadinessSpecInput): ReadinessVerdict {
    const nonEmptyOutcomes = readGradedOutcomeTexts(asArray(spec.outcomes).map(o => outcomeText(o).trim()).filter(Boolean), spec.context);
    const testableOutcomeCount = nonEmptyOutcomes.filter(isOutcomeMeasurable).length;
    const signals: Record<string, boolean> = {
        goal: isTitleMeaningful(typeof spec.title === 'string' ? spec.title : coerceText(spec.title)),
        objective: isObjectiveSpecific(typeof spec.objective === 'string' ? spec.objective : coerceText(spec.objective)),
        outcomes: nonEmptyOutcomes.length >= 2 && testableOutcomeCount / Math.max(nonEmptyOutcomes.length, 1) >= 0.66,
        constraints: asArray(spec.constraints).some(isConstraintConcrete),
        edgeCases: asArray(spec.edgeCases as unknown[]).some((ec) => {
            const e = ec as { scenario?: unknown; expectedBehavior?: unknown } | null | undefined;
            return coerceText(e?.scenario).trim().length > 0 && coerceText(e?.expectedBehavior).trim().length > 0;
        }),
        verification: verificationDescriptions(spec.verification).some(isVerificationCheckSubstantive),
    };
    const failingBlockers = BLOCKER_ORDER
        .filter(k => !signals[k])
        .map(k => readinessBlockerFor(k, spec));

    // What the reader read, per dimension, independent of whether the heuristic accepted it.
    // Placeholder text is deliberately not extracted: no path from a blank spec to confirmable.
    const objectiveText = coerceText(spec.objective).trim();
    const titleText = coerceText(spec.title).trim();
    const extractedBy: Record<string, string> = {
        goal: isLikelyPlaceholderText(titleText) ? '' : titleText,
        objective: isLikelyPlaceholderText(objectiveText) ? '' : objectiveText,
        outcomes: nonEmptyOutcomes.join('; '),
        constraints: asArray(spec.constraints).map(c => coerceText(c).trim()).filter(Boolean).join('; '),
        edgeCases: asArray(spec.edgeCases as unknown[])
            .map((ec) => coerceText((ec as { scenario?: unknown } | null)?.scenario).trim())
            .filter(Boolean).join('; '),
        verification: verificationDescriptions(spec.verification).join('; '),
    };

    const detail: Record<string, DimensionDetail> = {};
    for (const key of READINESS_GATE_ORDER) {
        const text = extractedBy[key] ?? '';
        // Only when it OVERRIDES the static message, so the common shape is untouched.
        const resolved = readinessBlockerFor(key, spec);
        const override = resolved && resolved !== READINESS_BLOCKER_DESCRIPTIONS[key] ? { blocker: resolved } : {};
        const hint = absentHintFor(key, spec);
        detail[key] = signals[key]
            ? { state: 'pass', ...(text ? { extracted: text } : {}) }
            : text
                ? { state: 'unconfirmed', extracted: text, ...override }
                : { state: 'absent', ...override, ...(hint ? { hint } : {}) };
    }

    // Confirmations only ever move a dimension the heuristics already failed; `signals` is never
    // mutated, so the lexical verdict stays visible underneath.
    const anchorDigests: Record<string, string> = {
        objective: fieldDigest(extractedBy.objective),
        outcomes: fieldDigest(extractedBy.outcomes),
    };
    const rejectedConfirmations = applyConfirmations(detail, anchorDigests, spec.confirmations);
    const confirmedReady = READINESS_GATE_ORDER.every(
        k => signals[k] || detail[k]?.state === 'pass' || detail[k]?.state === 'not_applicable');
    // The spec is the body a file-read choice must be backed by (readUnbackedProductChoices).
    const openProductChoices = readOpenProductChoices(spec.context, spec as ChoiceBackingBody);
    const locallyAnsweredChoices = readLocallyAnsweredChoices(spec as ChoiceBackingBody & { context?: unknown });
    const choiceClaimWarnings = readOpenChoiceOutcomeClaims(spec.context).filter(claim => !isOutcomeMeasurable(claim.text));

    return {
        ready: failingBlockers.length === 0,
        signals, failingBlockers, detail, rejectedConfirmations, confirmedReady,
        openProductChoices,
        locallyAnsweredChoices,
        choiceClaimWarnings,
        readingWarnings: readingWarnings(spec, READINESS_GATE_ORDER.filter(k => detail[k].hint)),
        executionReady: confirmedReady && openProductChoices.length === 0,
    };
}

const GATE_LABELS: Record<string, string> = {
    goal: 'Title',
    objective: 'Objective',
    outcomes: 'Outcomes',
    constraints: 'Constraints',
    edgeCases: 'Edge cases',
    verification: 'Verification',
};

/** Gate keys → short labels for the frontmatter blocking list. */
const FRONTMATTER_GATE_LABELS: Record<string, string> = {
    goal: 'title',
    objective: 'objective',
    outcomes: 'outcomes',
    constraints: 'constraints',
    edgeCases: 'edge-cases',
    verification: 'verification',
};

/**
 * Whether a frontmatter `readiness` value is one formatReadinessFrontmatter could have written, by
 * this or an earlier version, so other text in that key is never taken for a stamp. Keep the two
 * together.
 */
export function isReadinessStamp(value: string): boolean {
    const label = `(?:${Object.values(FRONTMATTER_GATE_LABELS).join('|')})`;
    const labels = `${label}(?:, ${label})*`;
    const note = '(?:blocked by \\d+ unresolved product choices?|\\d+ product choices? answered locally \\(unverified\\))';
    return new RegExp(`^(?:passed \\d+/\\d+|failed \\d+/\\d+ — blocking: ${labels}`
        + `|ready with exceptions: \\d+ passed, \\d+ waived \\(${labels}\\)`
        + `|product intent preflight not applicable to this change)(?: — ${note}(?:; ${note})*)?$`).test(value);
}

/**
 * Single-line readiness value stamped into intent.md frontmatter, so the verdict travels
 * with the file: "passed 6/6" or "failed 4/6 — blocking: constraints, verification".
 * Deterministic and greppable. Mirrored in lib/intentReadiness.formatReadinessFrontmatter;
 * lib/preflightReadinessParity.test.ts fails CI if the two drift.
 */
export function formatReadinessFrontmatter(verdict: ReadinessVerdict): string {
    const total = READINESS_GATE_ORDER.length;
    // A confirmed dimension counts as passed; a WAIVED one never does (contract amendment D:
    // "passed 6/6 (1 waived)" launders an exception into the score). Waivers are counted
    // separately and named, and a spec with both product dimensions waived is not scored at all.
    const passed = READINESS_GATE_ORDER.filter((k) => verdict.detail?.[k]?.state === 'pass' || verdict.signals[k]).length;
    const waived = READINESS_GATE_ORDER.filter((k) => verdict.detail?.[k]?.state === 'not_applicable');
    const blocking = READINESS_GATE_ORDER.filter(
        (k) => !verdict.signals[k] && verdict.detail?.[k]?.state !== 'pass' && verdict.detail?.[k]?.state !== 'not_applicable',
    ).map((k) => FRONTMATTER_GATE_LABELS[k]);

    // An unresolved product choice is appended, never folded into the score: "passed 6/6" must
    // keep meaning the six format checks, and a reader grepping for the block finds it by name.
    const open = verdict.openProductChoices?.length ?? 0;
    // A local answer is named in the stamp too, so "passed 6/6" never reads as if a person's
    // decision had been verified.
    const answered = verdict.locallyAnsweredChoices?.length ?? 0;
    const parts = [
        ...(open ? [`blocked by ${open} unresolved product choice${open === 1 ? '' : 's'}`] : []),
        ...(answered ? [`${answered} product choice${answered === 1 ? '' : 's'} answered locally (unverified)`] : []),
    ];
    const suffix = parts.length ? ` — ${parts.join('; ')}` : '';
    if (blocking.length) return `failed ${passed}/${total} — blocking: ${blocking.join(', ')}${suffix}`;
    if (waived.length === 2) return `product intent preflight not applicable to this change${suffix}`;
    if (waived.length) return `ready with exceptions: ${passed} passed, ${waived.length} waived (${waived.map(k => FRONTMATTER_GATE_LABELS[k]).join(', ')})${suffix}`;
    return `passed ${passed}/${total}${suffix}`;
}

/**
 * The extra line an `unconfirmed` dimension earns: what was read, and an honest statement of
 * what the check could not find in it.
 *
 * Objective and outcomes get the SOFTENED copy, and that scoping is the finding, not caution:
 * the audit measured that most failures on those two are false negatives from a fixed English
 * vocabulary, so telling those authors the text may be fine is honest.
 *
 * Constraints, edge cases and verification get a hint too, but a plainer one. Their measured
 * misses were extraction failures, and the audit never measured their lexical recall, so the
 * copy states what was read and what is missing from it and stops there. It does not say the
 * check is probably wrong, because for these three there is no evidence that it is. A section
 * with text but no item has nothing extracted to quote: packages/intentspec-format/unreadText.ts
 * names that text.
 */
const UNCONFIRMED_HINT: Record<string, string> = {
    objective: 'Read this, but could not confirm an affected actor and a concrete problem in it. If it already names them, this check reads a fixed English and Finnish vocabulary and may be missing valid phrasing:',
    outcomes: 'Read these, but could not confirm an observable threshold in enough of them. If they are already observable, this check reads a fixed English and Finnish vocabulary and may be missing valid phrasing:',
    constraints: 'Read this, but could not confirm a hard limit in it. A constraint names something that must never happen:',
    edgeCases: 'Read this, but no expected behavior was paired with it. Write the case as "situation: what should happen", one per list item:',
    verification: 'Read this, but could not confirm a check specific enough to run. A check names a command or a stated expected result:',
};

/**
 * The hint has to follow the blocker that was actually chosen. When outcomes failed on COUNT,
 * the measurability hint contradicted the line directly above it and accused wording the
 * detector had accepted.
 */
function unconfirmedHintFor(key: string, d?: { blocker?: string }): string | undefined {
    if (key === 'outcomes' && d?.blocker === READINESS_OUTCOMES_TOO_FEW_BLOCKER) {
        return 'Read this. If it holds more than one outcome, separate them so each can be checked on its own:';
    }
    return UNCONFIRMED_HINT[key];
}

/** Keep a quoted extraction to one readable line; the full text is in verdict.detail. */
function truncateForQuote(text: string, max = 160): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * Ends every passing verdict. The checks read wording and structure, and plans that missed
 * consequential decisions passed 6/6 (docs/research/pre-implementation-review-2026-12-20), so a
 * pass never says "ready". components/PreflightVerdictDemo.tsx shows the same words.
 */
const PASS_LIMIT = "This doesn't check whether the plan is right.";

/** Human/agent-readable verdict block, stable enough to parse by line prefix. */
export function formatReadinessVerdict(
    verdict: ReadinessVerdict,
    specTitle?: string,
    /** Override the closing repair line. The default names MCP tools, which are wrong in a CLI
     *  reading a repo that has never installed Pathmode. */
    repairHint?: string,
): string {
    const lines: string[] = [];
    const name = (specTitle || '').trim();
    // The RESOLVED state is what a reader acts on: `ready`/`signals` stay the pure lexical
    // verdict underneath, so what a spec earned stays distinguishable from what was vouched for,
    // but a confirmed dimension must stop being reported as a blocker or the whole confirmation
    // loop is invisible.
    const resolved = (k: string) => verdict.detail?.[k]?.state ?? (verdict.signals[k] ? 'pass' : 'absent');
    const stillBlocking = BLOCKER_ORDER.filter(k => !verdict.signals[k] && resolved(k) !== 'pass' && resolved(k) !== 'not_applicable');
    const waivedKeys = BLOCKER_ORDER.filter(k => resolved(k) === 'not_applicable');
    const vouched = BLOCKER_ORDER.filter(k => !verdict.signals[k] && resolved(k) === 'pass');
    const open = verdict.openProductChoices ?? [];

    // Lead with the decision the agent must act on, not the passing field score underneath it.
    if (open.length) {
        lines.push(`⛔ NOT READY — ${open.length} unresolved product choice${open.length === 1 ? '' : 's'} require${open.length === 1 ? 's' : ''} human decisions. Do not implement.`);
    }

    if (!stillBlocking.length) {
        if (waivedKeys.length === 2) {
            lines.push(`– Product intent preflight not applicable to this change${name ? ` ("${name}")` : ''}.`);
        } else if (waivedKeys.length) {
            lines.push(`✓ ${open.length ? 'Field checks with exceptions' : 'Passed with exceptions'}${name ? ` for "${name}"` : ''}. ${6 - waivedKeys.length} passed, ${waivedKeys.length} waived.${open.length ? '' : ` ${PASS_LIMIT}`}`);
        } else {
            const answeredCount = verdict.locallyAnsweredChoices?.length ?? 0;
            lines.push(`✓ ${open.length ? 'Field checks passed' : 'Preflight passed'}${name ? ` for "${name}"` : ''}. 6/6 checks.${open.length ? ''
                : answeredCount ? ` ${answeredCount} product choice${answeredCount === 1 ? '' : 's'} answered locally (unverified). ${PASS_LIMIT}`
                : ` No open questions recorded. ${PASS_LIMIT}`}`);
        }
        // Each local answer, with the person's words when the answer tool recorded them, so the
        // reader can see what was decided and that nobody verified who decided it.
        for (const answered of verdict.locallyAnsweredChoices ?? []) {
            lines.push(`  · ${answered.question} ${answered.answer ? `Answered locally: "${answered.answer}"` : 'Resolved in the file, with no recorded answer'} (unverified)`);
        }
        for (const k of vouched) {
            const d = verdict.detail?.[k];
            const who = d?.confirmedBy ?? 'agent';
            lines.push(`  ✓ ${GATE_LABELS[k]} confirmed by ${who}${who === 'human' && d?.assurance !== 'authenticated' ? ' (unverified)' : ''}, not by the check`);
        }
        for (const k of waivedKeys) {
            const d = verdict.detail?.[k];
            const who = d?.confirmedBy ?? 'human';
            lines.push(`  – ${GATE_LABELS[k]} waived by ${who}${who === 'human' && d?.assurance !== 'authenticated' ? ' (unverified)' : ''}: ${d?.reason || 'no reason recorded'}`);
        }
    } else {
        lines.push(`✗ Preflight failed${name ? ` for "${name}"` : ''}. ${stillBlocking.length}/6 checks blocking.`);
        // Blocker lines stay byte-identical and in order; an unconfirmed dimension gets an
        // extra indented line quoting what was actually read. Without it the verdict says
        // "name the actor" to an author who named one in words this vocabulary misses, which
        // an audit of 80 real specs measured as the majority of these failures
        // (docs/research/openspec-corpus-audit.md).
        for (const key of BLOCKER_ORDER) {
            if (verdict.signals[key] || resolved(key) === 'pass' || resolved(key) === 'not_applicable') continue;
            lines.push(`  ✗ ${verdict.detail?.[key]?.blocker ?? READINESS_BLOCKER_DESCRIPTIONS[key]}`);
            const d = verdict.detail?.[key];
            const hint = unconfirmedHintFor(key, d);
            if (d?.state === 'unconfirmed' && d.extracted && hint) {
                lines.push(`    ↳ ${hint}`);
                lines.push(`      "${truncateForQuote(d.extracted)}"`);
            }
            // Nothing was read, but the file has text for this field that does not count.
            if (d?.state === 'absent' && d.hint) lines.push(`    ↳ ${d.hint}`);
        }
    }
    // Questions remain separate from the six field checks: they do not change the score.
    if (open.length) {
        for (const question of open) lines.push(`  ⛔ ${question}`);
        // Before anyone answers: an outcome a choice would add that the gate cannot read as
        // measurable. Accepting it counts against the outcomes check (Fieldnote run 5).
        for (const warning of verdict.choiceClaimWarnings ?? []) {
            lines.push(`  ⚠ Accepting "${warning.question}" would add an outcome the preflight cannot read as measurable: "${warning.text}". Accepted as written it can fail the outcomes check. The agent must translate the person's answer into an observable claim without changing its meaning or inventing a threshold; ask about missing behavior, not for measurable wording.`);
        }
        // Mode-neutral on purpose: keyless, the choices live in intent.md and there is no proposal review.
        lines.push('  A recommendation attached to an open choice is an assumption, not a requirement. A person answers or explicitly excludes each one before implementing.');
    }
    for (const warning of verdict.readingWarnings ?? []) lines.push(`  ⚠ ${warning}`);
    lines.push('');
    lines.push(READINESS_GATE_ORDER.map(k => {
        const st = resolved(k);
        return `${st === 'pass' ? '✓' : st === 'not_applicable' ? '–' : st === 'unconfirmed' ? '?' : '·'} ${GATE_LABELS[k]}`;
    }).join('  '));
    if (stillBlocking.length) {
        lines.push('');
        lines.push(repairHint ?? 'Do not implement. An incomplete or placeholder intent is still an existing proposal; do not treat it as a missing intent and draft a replacement. If the request does not supply a missing product decision, STOP and ask one targeted question before rewriting its objective, outcomes, or constraints or calling intent_save. Do not replace the failing text with assumed requirements just to pass. Wording repairs must preserve supplied requirements; behavior the request leaves unresolved stays an open product choice. Do not fill constraints or edge cases from the current code alone: keep a current behavior only where the request or a named decision requires it. After the person answers, save with intent_save and re-run check_intent_readiness. The verdict is deterministic: the same spec always gets the same result.');
    }
    return lines.join('\n');
}
