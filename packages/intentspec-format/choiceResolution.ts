import { appliedBetween } from './choiceLifecycle';
/**
 * The product-choice resolver, shared by the hosted routes (lib/briefChoices.server.ts) and the
 * keyless `answer_product_choice` MCP tool. One implementation on purpose: two hand-mirrored
 * resolvers is how a write guard and a read predicate came to disagree about what "resolved"
 * means (the render bug named in isResolvedChoice).
 *
 * Moved here verbatim from lib/briefChoices.server.ts. The only change is that identifiers come
 * from an injected `mintId`, because this package runs in Node (MCP, CLI) and in the browser.
 */
import { briefChoiceSchema, hasChoiceAnswer, isResolvedChoice, unmetDependency, delegationDecisionChoice, DELEGATION_DEFAULT_REASON, DELEGATION_REOPEN_TRIGGER, type BriefChoice, type BriefChoiceProposal } from './briefChoices';

/** The spec fields a resolution reads and writes. Structural, so the hosted IntentSpec and the
 * local reader's IntentFields both fit without either depending on the other's types. */
export interface ChoiceResolutionSpec {
    id?: string;
    outcomes?: unknown[];
    constraints?: string[];
    edgeCases?: unknown[];
    scope?: { inScope?: string[]; outOfScope?: string[] };
    decisions?: unknown[];
    context?: Record<string, unknown> & { briefChoices?: unknown[] };
}

/**
 * delegate: the person says the question does not need a product decision. It accepts no answer:
 * the implementation agent decides within the outcomes, scope and hard boundaries already agreed,
 * and the recorded decision reopens when that would change what people can do or see.
 */
export type ChoiceAction = 'use' | 'change' | 'defer' | 'exclude' | 'delegate';

/** Whether a change keeps the answer it changes, whitespace aside: a claims-only correction. */
export function isSameAnswer(answer: string, recommendation: string): boolean {
    return answer.replace(/\s+/g, ' ').trim() === recommendation.replace(/\s+/g, ' ').trim();
}

export interface ChoiceAlternative {
    answer: string;
    cost?: string;
    reopenTrigger?: string;
    claims: BriefChoiceProposal['claims'];
}

export function validateChoiceDependencies(choices: BriefChoice[]) {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (choice: BriefChoice) => {
        if (visiting.has(choice.id)) throw new Error('Cyclic choice dependencies');
        if (visited.has(choice.id)) return;
        visiting.add(choice.id);
        for (const dependency of choice.dependsOn || []) {
            const parent = choices.find(c => c.id === dependency.id);
            if (!parent) throw new Error('Unknown parent choice');
            visit(parent);
        }
        visiting.delete(choice.id);
        visited.add(choice.id);
    };
    choices.forEach(visit);
}

export function choiceDependencyError(choice: BriefChoice, choices: BriefChoice[], allowChangedAnswer = false): string | undefined {
    const unmet = unmetDependency(choice, choices, allowChangedAnswer);
    if (!unmet) return undefined;
    if (unmet.kind === 'unresolved') return `Resolve the prerequisite first: ${unmet.parent?.question || unmet.dependency.id}. If it is excluded, exclude this behavior too.`;
    return `The answer to “${unmet.parent!.question}” changed. Use Change it to revise this recommendation and its resulting behavior, or exclude it.`;
}

/** IDs are minted once at the persistence boundary, never inferred from text or array position. */
export function identifyClaims(choice: BriefChoice, mintId: () => string): BriefChoice {
    if (!hasChoiceAnswer(choice)) return choice;
    return { ...choice, claims: choice.claims.map(claim => ({ ...claim, id: claim.id || mintId() })) };
}

/**
 * Resolve one choice. `choices` are the spec's parsed choice records: the hosted routes parse
 * leniently (getBriefChoices), the local tool strictly (readRepoChoices), and that difference
 * belongs to the caller. Everything after the parse is here, once.
 */
export function resolveChoice<T extends ChoiceResolutionSpec>(
    spec: T, parsedChoices: BriefChoice[], id: string, action: ChoiceAction,
    actor: string, now: number, mintId: () => string, reason?: string, alternative?: ChoiceAlternative,
): T {
    const choices = parsedChoices.map(choice => identifyClaims(choice, mintId));
    validateChoiceDependencies(choices);
    const current = choices.find(c => c.id === id);
    if (!current) throw new Error('Choice not found');
    // Asks the shared predicate rather than a local list: a write guard that can disagree with
    // the read predicates about what 'resolved' means is how the render bug got in.
    if (isResolvedChoice(current)) throw new Error('Choice already resolved');
    let c: BriefChoice = { ...current };
    if (current.kind === 'question' && action === 'use') throw new Error('This question has no recommendation. Record an answer with the change action.');
    if (current.isQuarantined && action === 'use') throw new Error('Record a new answer for this unresolved decision before accepting it.');
    if (action === 'change' && !alternative) c.state = current.kind === 'question' ? 'open' : 'changing';
    else if (action === 'defer') c.state = 'deferred';
    else if (action === 'delegate') {
        if (alternative) throw new Error('An alternative belongs to the change action.');
        // Delegation supplies no answer for a dependent choice to rest on, so the dependent could
        // only be excluded or delegated afterwards. Refuse while one is still awaiting an answer.
        const dependent = choices.find(other => other.id !== id && !isResolvedChoice(other)
            && (other.dependsOn || []).some(dependency => dependency.id === id));
        if (dependent) throw new Error(`“${dependent.question}” depends on this question. Answer this one, or resolve that question first.`);
        c.state = 'delegated';
        // The draft's recommendation is not accepted, so nothing that vouched for it stays.
        delete c.isQuarantined;
        delete c.settledBy;
        c.resolvedBy = actor;
        c.resolvedAt = now;
        c.resolutionReason = reason?.trim() || DELEGATION_DEFAULT_REASON;
    } else {
        if ((action === 'exclude' || (alternative && current.kind !== 'question' && current.kind !== 'answer')) && !reason?.trim()) throw new Error('A reason is required');
        if (action !== 'exclude') {
            const dependencyError = choiceDependencyError(c, choices, !!alternative);
            if (dependencyError) throw new Error(dependencyError);
        }
        if (alternative) {
            if (action !== 'change') throw new Error('An alternative belongs to the change action.');
            if (!alternative.answer.trim() || !alternative.claims.length) throw new Error('An answer and its resulting behavior are required.');
            const dependsOn = c.dependsOn?.map(dependency => {
                const parent = choices.find(item => item.id === dependency.id);
                if (!parent || !hasChoiceAnswer(parent)) throw new Error('Resolve the prerequisite first.');
                return { ...dependency, answer: parent.recommendation };
            });
            const claims = alternative.claims.map(({ id: _untrustedId, ...claim }) => ({ ...claim, id: mintId() }));
            if (current.kind === 'question' || current.kind === 'answer') {
                c = {
                    id: current.id, question: current.question, kind: 'answer', state: 'accepted',
                    recommendation: alternative.answer, claims, dependsOn,
                    ...(reason?.trim() ? { reason: reason.trim() } : {}),
                    ...(alternative.cost?.trim() ? { cost: alternative.cost.trim() } : {}),
                    ...(alternative.reopenTrigger?.trim() ? { reopenTrigger: alternative.reopenTrigger.trim() } : {}),
                };
            } else {
                // A claims-only correction keeps the real alternative, rather than recording
                // the unchanged answer as the option that was ruled out.
                const claimsOnly = isSameAnswer(alternative.answer, current.recommendation);
                c = { ...current, dependsOn, claims,
                    recommendation: claimsOnly ? current.recommendation : alternative.answer,
                    alternative: claimsOnly ? current.alternative : current.recommendation,
                    reason: reason!, cost: alternative.cost!, reopenTrigger: alternative.reopenTrigger!,
                };
                delete c.settledBy;
                delete c.isQuarantined;
            }
        }
        if (action === 'exclude') c.state = 'excluded';
        else {
            if (!hasChoiceAnswer(c)) throw new Error('Record an answer before accepting this question.');
            c.state = 'accepted';
        }
        c.resolvedBy = actor;
        c.resolvedAt = now;
        c.resolutionReason = reason?.trim() || (c.kind !== 'answer' && hasChoiceAnswer(c) ? `${c.reason} Trade-off: ${c.cost}` : undefined);
    }
    // A transition can never persist a record that the next reader would reject.
    c = briefChoiceSchema.parse(c);
    let next: T = { ...spec, context: { ...spec.context, briefChoices: choices.map(item => item.id === id ? c : item) } };
    if (c.state === 'accepted') next = applyChoiceClaims(next, c, mintId);
    if (c.state === 'excluded') next.scope = {
        inScope: spec.scope?.inScope || [],
        outOfScope: [...(spec.scope?.outOfScope || []), `Deferred product choice: ${c.question}. Do not implement: ${hasChoiceAnswer(c) ? c.claims.map(claim => claim.text).join('; ') : c.question}`],
    };
    // The choice itself records a human answer without a rationale. Do not manufacture a
    // second IntentDecision (whose contract requires a reason) when none was supplied.
    if (['accepted', 'excluded'].includes(c.state) && (c.kind !== 'answer' || c.resolutionReason)) {
        const decision = {
            id: mintId(), choice: c.state === 'excluded' ? `Proceed without: ${c.question}` : c.recommendation,
            ruledOut: c.state === 'excluded' ? (hasChoiceAnswer(c) ? `Implementing the unaccepted recommendation: ${c.recommendation}` : `Implementing: ${c.question}`) : c.alternative,
            reason: c.resolutionReason!, reopenTrigger: c.reopenTrigger, resolvedAt: now,
        };
        next.decisions = [...(spec.decisions || []), decision];
    }
    // A delegated choice is backed by its decision alone (readUnbackedProductChoices), so one is
    // always written, with the fixed reason when the person gave none.
    if (c.state === 'delegated') {
        next.decisions = [...(spec.decisions || []), {
            id: mintId(), choice: delegationDecisionChoice(c.question), reason: c.resolutionReason!,
            ...(hasChoiceAnswer(c) ? { ruledOut: `Automatically accepting the draft’s recommendation: ${c.recommendation}` } : {}),
            reopenTrigger: DELEGATION_REOPEN_TRIGGER, resolvedAt: now,
        }];
    }
    // Not for a delegated proposal: the database compares a resolved repository choice field by
    // field (repo_choice_projection keeps everything but resolvedBy/resolvedAt), so an extra field
    // here would never match. The keyless tool records `applied` itself for every answer.
    if (isResolvedChoice(c) && (c.kind === 'answer' || c.kind === 'question')) {
        c.applied = appliedBetween(spec, next);
        next.context = { ...next.context, briefChoices: choices.map(item => item.id === id ? c : item) };
    }
    return next;
}

const squash = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const field = (value: unknown, key: string): unknown => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
const outcomeKey = (outcome: unknown): string => squash(typeof outcome === 'string' ? outcome : field(outcome, 'text'));
const edgeCaseKey = (edgeCase: unknown): string => `${squash(field(edgeCase, 'scenario'))}\n${squash(field(edgeCase, 'expectedBehavior'))}`;

/**
 * Promote an accepted choice's claims into the spec. A claim is added only when the spec does not
 * already hold that requirement: the same outcome text, the same constraint, or the same edge case
 * (scenario and behavior), whitespace-normalized. Constraints were always matched by text; outcomes
 * and edge cases were matched only by claim id, so two choices promising the same outcome added it
 * twice. The id check stays, so re-applying one claim is still idempotent.
 */
export function applyChoiceClaims<T extends ChoiceResolutionSpec>(spec: T, choice: BriefChoice, mintId: () => string): T {
    const next = { ...spec, outcomes: [...(spec.outcomes || [])], constraints: [...(spec.constraints || [])], edgeCases: [...(spec.edgeCases || [])] };
    if (!hasChoiceAnswer(choice)) throw new Error('An unanswered question has no claims to apply.');
    for (const claim of choice.claims) {
        claim.id ||= mintId();
        if (claim.field === 'outcome'
            && !next.outcomes.some(o => field(o, 'id') === claim.id || outcomeKey(o) === squash(claim.text))) {
            next.outcomes.push({ id: claim.id, text: claim.text });
        }
        if (claim.field === 'constraint' && !next.constraints.some(c => squash(c) === squash(claim.text))) next.constraints.push(claim.text);
        if (claim.field === 'edgeCase') {
            const edgeCase = { id: claim.id, specId: spec.id, scenario: claim.scenario || choice.question, expectedBehavior: claim.text };
            if (!next.edgeCases.some(e => field(e, 'id') === claim.id || edgeCaseKey(e) === edgeCaseKey(edgeCase))) next.edgeCases.push(edgeCase);
        }
    }
    return next;
}
