import { z } from 'zod';
import { intakeReviewPending, INTAKE_REVIEW_REQUIRED, type IntakeReviewBody } from './intakeReview';

const sentence = z.string().trim().min(1).max(1000);
export const briefClaimSchema = z.object({
    /** Assigned by the server; identity is independent of the wording. Optional for legacy drafts. */
    id: z.string().uuid().optional(),
    field: z.enum(['outcome', 'constraint', 'edgeCase']),
    text: sentence,
    scenario: sentence.optional(),
});
export const briefChoiceProposalSchema = z.object({
    kind: z.literal('proposal').optional(),
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    question: sentence,
    recommendation: sentence,
    alternative: sentence,
    reason: sentence,
    cost: sentence,
    reopenTrigger: sentence,
    /** The recommendation was drafted against these exact parent answers. */
    dependsOn: z.array(z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), answer: sentence })).max(12).optional(),
    claims: z.array(briefClaimSchema).min(1).max(8),
    // An existing rule/decision is a source, never a fourth action. Server verifies the quote.
    settledBy: z.object({
        kind: z.enum(['constitution', 'decision', 'brief']),
        id: z.string().max(100),
        quote: sentence,
    }).optional(),
});
export type BriefChoiceProposal = z.infer<typeof briefChoiceProposalSchema>;
export const briefProposalRecordSchema = briefChoiceProposalSchema.extend({
    state: z.enum(['open', 'changing', 'deferred', 'accepted', 'settled', 'excluded', 'delegated']),
    /** A review rejected this recommendation, but a surviving dependent still needs the decision.
     * It remains an unresolved record without being shown as a recommendation card. */
    isQuarantined: z.literal(true).optional(),
    resolvedBy: z.string().optional(),
    resolvedAt: z.number().optional(),
    resolutionReason: z.string().optional(),
    /** Written only by the keyless answer_product_choice tool (.claude/plans/local-choice-answers.md).
     * `answer` is the person's own words for this choice, quoted; `assurance` and `source` follow
     * amendment C of the readiness confirmation contract; `anchor` is choiceAnchor() at answer time,
     * so an edit to the choice afterwards reopens it. None of this is verified identity. */
    answer: z.string().trim().min(1).max(2000).optional(),
    assurance: z.literal('local-unverified').optional(),
    source: z.literal('tool').optional(),
    anchor: z.string().regex(/^[0-9a-f]{16}$/).optional(),
    /** Exactly what answering added to the spec, recorded when the answer was written, so that
     * reopening removes that and nothing else. Reconstructing it from the claims' current text
     * deleted requirements that pre-dated the answer and left behind ones whose claim was edited
     * afterwards (Codex review of 68107241). */
    applied: z.object({
        outcomes: z.array(sentence).max(8).optional(),
        constraints: z.array(sentence).max(8).optional(),
        edgeCases: z.array(z.object({ scenario: sentence, expectedBehavior: sentence }).strict()).max(8).optional(),
        outOfScope: z.array(z.string().max(10000)).max(2).optional(),
        decisions: z.array(z.string().max(2000)).max(2).optional(),
    }).strict().optional(),
});
/** An unanswered question contains no invented recommendation or affected claim. */
export const briefQuestionSchema = briefProposalRecordSchema.pick({
    id: true, question: true, dependsOn: true, resolvedBy: true, resolvedAt: true, resolutionReason: true,
    answer: true, assurance: true, source: true, anchor: true, applied: true,
}).extend({
    kind: z.literal('question'),
    state: z.enum(['open', 'deferred', 'excluded', 'delegated']),
    // Retained for editing after reopening; never a requirement or authorization.
    previousAnswer: sentence.optional(),
    recommendation: z.never().optional(), alternative: z.never().optional(), reason: z.never().optional(),
    cost: z.never().optional(), reopenTrigger: z.never().optional(), claims: z.never().optional(),
    settledBy: z.never().optional(), isQuarantined: z.never().optional(),
}).strict();
/** A human answer to a question has real claims but need not invent explanations. */
export const briefAnswerSchema = briefProposalRecordSchema.extend({
    kind: z.literal('answer'),
    alternative: sentence.optional(), reason: sentence.optional(), cost: sentence.optional(), reopenTrigger: sentence.optional(),
});
export const briefChoiceSchema = z.union([briefQuestionSchema, briefAnswerSchema, briefProposalRecordSchema]);
export type BriefQuestion = z.infer<typeof briefQuestionSchema>;
export type BriefAnswer = z.infer<typeof briefAnswerSchema>;
export type BriefProposal = z.infer<typeof briefProposalRecordSchema>;
export type BriefChoice = z.infer<typeof briefChoiceSchema>;
export type AnsweredBriefChoice = BriefProposal | BriefAnswer;
export function hasChoiceAnswer(choice: BriefChoice): choice is AnsweredBriefChoice { return choice.kind !== 'question'; }


/**
 * Bounded server text for an explanation that could not be shown. The drafter substitutes these
 * when a field fails admission on its own, so the decision survives an unusable explanation.
 *
 * It lives here rather than beside the prompts because every reader of a choice needs to tell a
 * real explanation from a placeholder, and a UI must not import the generator to do it.
 */
export const NEUTRAL_EXPLANATION = {
    reason: 'This is the draft\u2019s recommended answer for your judgment.',
    cost: 'The trade-offs have not been established from the supplied brief.',
    reopenTrigger: 'Revisit when new evidence changes this choice.',
} as const;

/** True when this field carries the placeholder rather than something the draft established. */
export function isNeutralExplanation(field: keyof typeof NEUTRAL_EXPLANATION, value: string | undefined): boolean {
    return (value || '').trim() === NEUTRAL_EXPLANATION[field];
}

/** A choice stops awaiting a decision when a human accepts it, a source settles it, or it is
 * excluded from scope. Defined once because six call sites carried hand-written copies of this
 * list, and renderBriefChoices was the copy that forgot to consult it: an excluded quarantined
 * choice was still announced to the coding agent as unresolved. */
export const RESOLVED_CHOICE_STATES: readonly string[] = ['accepted', 'settled', 'excluded', 'delegated'];

/** The decision that backs a delegated choice. Written by both resolvers (hosted classification
 * and the shared `delegate` action) and matched by the backing check below, so it has one source. */
export function delegationDecisionChoice(question: string): string {
    return `Implementation agent to decide: ${question}`;
}
export const DELEGATION_REOPEN_TRIGGER = 'The implementation would change user-visible behavior, scope, or a hard boundary.';
/** Recorded when the person dismisses a question without giving a reason of their own. */
export const DELEGATION_DEFAULT_REASON = 'The reviewer judged that this question does not need a product decision.';
export function isResolvedChoice(choice: Pick<BriefChoice, 'state'>): boolean {
    return RESOLVED_CHOICE_STATES.includes(choice.state);
}

/**
 * The first dependency of `choice` that is not met: its parent is not accepted or settled, or
 * (unless `allowChangedAnswer`) the parent's answer is no longer the one this choice was drafted
 * against. One predicate for the resolver's write guard (choiceDependencyError) and the read-time
 * check on answered choices, so the two cannot disagree about when a dependency holds.
 */
export function unmetDependency(
    choice: Pick<BriefChoice, 'dependsOn'>, choices: Pick<BriefChoice, 'id' | 'state' | 'question' | 'recommendation'>[], allowChangedAnswer = false,
): { dependency: { id: string; answer: string }; parent?: Pick<BriefChoice, 'question'>; kind: 'unresolved' | 'changed' } | undefined {
    for (const dependency of choice.dependsOn || []) {
        const parent = choices.find(c => c.id === dependency.id);
        if (!parent || !['accepted', 'settled'].includes(parent.state)) return { dependency, parent, kind: 'unresolved' };
        if (!allowChangedAnswer && parent.recommendation !== dependency.answer) return { dependency, parent, kind: 'changed' };
    }
}

/** Still waiting on a human after a review rejected its recommendation, and therefore still a
 * decision to make. Deliberately NOT the same question as `isWithdrawnParentAnswer` below: this
 * one asks whether the choice is outstanding, that one asks whether its drafted answer authorizes
 * anything. Excluding a quarantined parent settles the first and not the second, because excluding
 * a decision never turns its rejected recommendation into an authorized one. */
export function isUnresolvedQuarantine(choice: Pick<BriefChoice, 'state' | 'isQuarantined'>): boolean {
    return !!choice.isQuarantined && !isResolvedChoice(choice);
}

/** A review rejected the parent's recommendation, so that text authorizes nothing. A dependent
 * drafted against it keeps the binding as provenance, but no surface may present the withdrawn
 * text as a resolved or required parent answer. Shared by the web, MCP, CLI and intent.md so the
 * three cannot disagree about what a reader is told. Re-answering the parent clears it. */
export function isWithdrawnParentAnswer(dependency: { id: string }, choices: Pick<BriefChoice, 'id' | 'state' | 'isQuarantined'>[]): boolean {
    const parent = choices.find(choice => choice.id === dependency.id);
    return !!parent?.isQuarantined && !['accepted', 'settled'].includes(parent.state);
}

/** A card the reader cannot accept yet, because a prerequisite carries no authorized answer. It is
 * still shown; it must not be offered as the decision to make first. */
export function awaitsWithdrawnParent(choice: Pick<BriefChoice, 'dependsOn'>, choices: Pick<BriefChoice, 'id' | 'state' | 'isQuarantined'>[]): boolean {
    return (choice.dependsOn || []).some(dependency => isWithdrawnParentAnswer(dependency, choices)
        || choices.some(parent => parent.id === dependency.id && parent.state === 'delegated'));
}

/** The spec fields that can back up a resolved choice. Everything is `unknown` because the
 * readers (MCP local reader, browser paste box, hosted drafts) disagree on exact shapes. */
export interface ChoiceBackingBody extends IntakeReviewBody {
    outcomes?: unknown;
    constraints?: unknown;
    edgeCases?: unknown;
    scope?: unknown;
    decisions?: unknown;
}

/**
 * Choice validation is shared by the web, MCP and CLI. Pass the spec as `body` wherever the
 * context may have come from a file: choices read from an unbound intent.md then also need the
 * spec to back their resolution up (see readUnbackedProductChoices). Hosted contexts never carry
 * that marker, so hosted callers are unaffected with or without a body.
 */
export function readOpenProductChoices(context: unknown, body?: ChoiceBackingBody): string[] {
    if (!context || typeof context !== 'object') return [];
    const ctx = context as { briefChoices?: unknown; briefChoiceReadinessUnknown?: unknown };
    const choices = Array.isArray(ctx.briefChoices) ? ctx.briefChoices : [];
    if (ctx.briefChoices !== undefined && !Array.isArray(ctx.briefChoices)) return ['Invalid product choice collection. Refresh or repair it before implementation.'];
    const questions = choices.flatMap(value => {
        const parsed = briefChoiceSchema.safeParse(value);
        return !parsed.success ? ['Invalid product choice record. Refresh or repair it before implementation.']
            : !isResolvedChoice(parsed.data) ? [parsed.data.question] : [];
    });
    if (intakeReviewPending({ ...body, context })) questions.push(INTAKE_REVIEW_REQUIRED);
    // Fail closed: a file-read context checked without a body is checked against an empty one.
    questions.push(...readUnbackedProductChoices({ ...(body ?? {}), context }));
    // Older exports carried only a blocked stamp. Do not turn missing records into clearance.
    if (ctx.briefChoiceReadinessUnknown === true) {
        questions.push('Product choice records are missing. Refresh this intent from its source before implementation.');
    }
    return questions;
}

/**
 * The outcome claims of every choice still awaiting a decision, by question. Accepting a choice
 * promotes its claims into the spec, and an outcome the preflight cannot read as measurable counts
 * against the outcomes check (at least 66% must read as measurable), so an answer could turn a
 * passing spec into a failing one (Fieldnote run 5). Each reader grades these with its own
 * isOutcomeMeasurable, the parity-tested pair, and warns before anyone accepts. Constraint and
 * edge-case claims are not graded here: those checks need one good item, which an addition cannot
 * take away.
 */
export function readOpenChoiceOutcomeClaims(context: unknown): { question: string; text: string }[] {
    if (!context || typeof context !== 'object') return [];
    const values = (context as { briefChoices?: unknown }).briefChoices;
    if (!Array.isArray(values)) return [];
    return values.flatMap(value => {
        const parsed = briefChoiceSchema.safeParse(value);
        if (!parsed.success || isResolvedChoice(parsed.data) || !hasChoiceAnswer(parsed.data)) return [];
        return parsed.data.claims.filter(claim => claim.field === 'outcome').map(claim => ({ question: parsed.data.question, text: claim.text }));
    });
}

/** Marks a decision taken from a sentence where the brief itself says something is not decided. */
const UNDECIDED_PREFIX = 'undecided_';
export const undecidedChoiceId = (id: string): string => `${UNDECIDED_PREFIX}${id}`;
export const isUndecidedChoice = (choice: { id: string }): boolean => choice.id.startsWith(UNDECIDED_PREFIX);

/**
 * The outcome texts the outcomes check reads. An answer to a point the brief left open is kept in
 * the spec as an outcome, but it is a decision, not a success measure ("Booked classes are
 * cancelled"). Grading it could fail a check that had passed, and would void the author's recorded
 * explanation of outcomes they never touched. So those answers are left out while the author has
 * the two outcomes the check needs; with fewer, every outcome counts, as it always has.
 * Shared by lib/intentReadiness.ts and packages/mcp-server/src/readiness.ts.
 */
export function readGradedOutcomeTexts(texts: string[], context: unknown): string[] {
    const values = context && typeof context === 'object' ? (context as { briefChoices?: unknown }).briefChoices : undefined;
    if (!Array.isArray(values)) return texts;
    const answers = new Set(values.flatMap(value => {
        const parsed = briefChoiceSchema.safeParse(value);
        if (!parsed.success || !isUndecidedChoice(parsed.data) || parsed.data.kind !== 'answer' || parsed.data.state !== 'accepted') return [];
        // Only what the answer added: an outcome the author had already written stays theirs.
        return (parsed.data.applied ? parsed.data.applied.outcomes || []
            : parsed.data.claims.filter(claim => claim.field === 'outcome').map(claim => claim.text)).map(squash);
    }));
    const own = texts.filter(text => !answers.has(squash(text)));
    return own.length >= 2 ? own : texts;
}

/**
 * The product-choice context an intent.md frontmatter carries. The one reader for every local
 * surface (MCP local reader, CLI, browser paste box): the repository intent allows only this
 * package to read intent.md beyond frontmatter scalars, and `productChoices` is an array.
 *
 * Choices from a file with no workspace binding (no `specVersion`) are marked, so every verdict
 * computed from them, including a save that pairs them with a new body, checks their backing.
 * A bound file is left to the hosted record: its authorization is tied to a revision that
 * includes these records, and a PM-requested edit to a promoted claim is a legitimate change
 * there that this rule would misread.
 */
export function productChoiceContextFromFrontmatter(data: Record<string, unknown>):
    { briefChoices?: unknown[]; briefChoiceReadinessUnknown?: true; briefChoicesFromUnboundFile?: true; intakeReview?: unknown } | undefined {
    const choices = Array.isArray(data.productChoices) ? data.productChoices : undefined;
    const unknownFlag = data.productChoiceReadinessUnknown === 'true' || data.productChoiceReadinessUnknown === true;
    const blockedStamp = /blocked by [1-9]\d* unresolved product choice/.test(String(data.readiness ?? ''));
    if (!choices && !unknownFlag && !blockedStamp && data.intakeReview === undefined) return undefined;
    const bound = typeof data.specVersion === 'string' && data.specVersion.trim() !== '';
    return {
        ...(data.intakeReview !== undefined ? { intakeReview: data.intakeReview } : {}),
        ...(choices ? { briefChoices: choices } : {}),
        ...(unknownFlag || (!choices && blockedStamp) ? { briefChoiceReadinessUnknown: true as const } : {}),
        ...(choices && !bound ? { briefChoicesFromUnboundFile: true as const } : {}),
    };
}

const squash = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const field = (value: unknown, key: string): unknown =>
    value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const FNV_MASK = 0xffffffffffffffffn;

/**
 * What a local answer is bound to: the choice's question, recommendation, alternative, and
 * claims, whitespace-normalized, as a 64-bit FNV-1a digest (16 hex chars). The same hash the
 * readiness confirmations use (READINESS_CONFIRMATION_CONTRACT section I): change detection, not
 * a security boundary, and synchronous because the browser reader calls it.
 */
export function choiceAnchor(choice: Pick<BriefChoice, 'question' | 'recommendation' | 'alternative' | 'claims' | 'dependsOn'>): string {
    const text = JSON.stringify([
        squash(choice.question), squash(choice.recommendation), squash(choice.alternative),
        (choice.claims || []).map(claim => [claim.field, squash(claim.text), squash(claim.scenario)]),
        // The answers this choice was drafted against are part of what was answered.
        (choice.dependsOn || []).map(dependency => [dependency.id, squash(dependency.answer)]),
    ]);
    let h = FNV_OFFSET;
    for (let i = 0; i < text.length; i++) h = (h ^ BigInt(text.charCodeAt(i))) * FNV_PRIME & FNV_MASK;
    return h.toString(16).padStart(16, '0');
}

/**
 * Resolved choices, read from an unbound file, that the spec backs up: the ones a verdict may
 * count as settled. Every one of them is labelled "answered locally (unverified)" on display,
 * whether or not the tool wrote it, because in a file with no workspace binding no resolution is
 * verified. `answer` is the person's quoted words when the answer tool recorded them.
 */
export function readLocallyAnsweredChoices(spec: ChoiceBackingBody & { context?: unknown }): { question: string; answer?: string }[] {
    return classifyFileChoices(spec).flatMap(({ choice, problem }) => problem ? []
        : [{ question: choice.question, ...(choice.answer ? { answer: choice.answer } : {}) }]);
}


/**
 * The same choices as `readLocallyAnsweredChoices`, whole: for a reader that needs what was chosen,
 * what it ruled out and when (packages/mcp-server/src/decisions-file.ts).
 */
export function readBackedFileChoices(spec: ChoiceBackingBody & { context?: unknown }): BriefChoice[] {
    return classifyFileChoices(spec).flatMap(({ choice, problem }) => problem ? [] : [choice]);
}

/**
 * Resolved choices, read from an unbound file, that the spec does not back up. Each is reported
 * as still open. This is a CONSISTENCY rule, not an authorization boundary: it stops a one-word
 * state edit from reading as a decision and a "ready" spec from lacking what the decision means,
 * but an agent that edits the state and the body together still passes. What backs each state is
 * what the hosted resolver writes (lib/briefChoices.server.ts), matched by text because a file
 * carries no claim ids in its body:
 *
 *   accepted   every claim is in the body
 *   settled    `settledBy` is present and its claims are in the body
 *   excluded   an out-of-scope entry names the question
 *   delegated  a decision hands the question to the implementation agent
 */
export function readUnbackedProductChoices(spec: ChoiceBackingBody & { context?: unknown }): string[] {
    return classifyFileChoices(spec).flatMap(entry => entry.problem ? [`${entry.choice.question} (${entry.problem})`] : []);
}

/** Every resolved choice read from an unbound file, with what is wrong with it, if anything. The
 * one place the rule is applied, so the two readers above cannot disagree about a choice. */
function classifyFileChoices(spec: ChoiceBackingBody & { context?: unknown }): { choice: BriefChoice; problem?: string }[] {
    const ctx = spec.context as { briefChoices?: unknown; briefChoicesFromUnboundFile?: unknown } | undefined;
    if (!ctx || ctx.briefChoicesFromUnboundFile !== true || !Array.isArray(ctx.briefChoices)) return [];
    const outcomes = new Set(listOf(spec.outcomes).map(o => squash(typeof o === 'string' ? o : field(o, 'text'))));
    const constraints = new Set(listOf(spec.constraints).map(c => squash(typeof c === 'string' ? c : field(c, 'text'))));
    const behaviors = new Set(listOf(spec.edgeCases).map(e => squash(field(e, 'expectedBehavior'))));
    const outOfScope = listOf(field(spec.scope, 'outOfScope')).map(squash);
    const decisions = new Set(listOf(spec.decisions).map(d => squash(field(d, 'choice'))));
    const all = ctx.briefChoices.flatMap(value => { const parsed = briefChoiceSchema.safeParse(value); return parsed.success ? [parsed.data] : []; });
    return ctx.briefChoices.flatMap(value => {
        const parsed = briefChoiceSchema.safeParse(value);
        // An invalid record is already reported by readOpenProductChoices; an open one is too.
        if (!parsed.success || !isResolvedChoice(parsed.data)) return [];
        const choice = parsed.data;
        // A local answer is bound to the choice text it answered. Checked before backing, because
        // a stale answer is the more useful thing to name.
        if (choice.assurance && choice.anchor !== choiceAnchor(choice)) {
            return [{ choice, problem: 'answered locally, but the choice changed afterwards' }];
        }
        // An accepted or settled answer holds only while what it depends on does. (An excluded
        // choice needs no parent, and delegation supplies no answer to depend on.)
        if (choice.state === 'accepted' || choice.state === 'settled') {
            const unmet = unmetDependency(choice, all);
            if (unmet) {
                const parent = unmet.parent?.question ? `"${unmet.parent.question}"` : unmet.dependency.id;
                return [{ choice, problem: unmet.kind === 'unresolved'
                    ? `answered, but the choice it depends on (${parent}) is not answered`
                    : `answered, but the answer it depends on (${parent}) has changed` }];
            }
        }
        const claimsInBody = () => hasChoiceAnswer(choice) && choice.claims.every(claim => {
            const text = squash(claim.text);
            return claim.field === 'outcome' ? outcomes.has(text)
                : claim.field === 'constraint' ? constraints.has(text)
                : behaviors.has(text);
        });
        const backed = choice.state === 'accepted' ? claimsInBody()
            : choice.state === 'settled' ? !!choice.settledBy && claimsInBody()
            : choice.state === 'excluded' ? outOfScope.some(entry => entry.startsWith(squash(`Deferred product choice: ${choice.question}`)))
            : choice.state === 'delegated' ? decisions.has(squash(delegationDecisionChoice(choice.question)))
            : true;
        return [backed ? { choice } : { choice, problem: `marked ${choice.state}, but what that means is not in the spec` }];
    });
}
