import { z } from 'zod';
import { briefChoiceProposalSchema, briefChoiceSchema, briefClaimSchema, type BriefChoice } from './briefChoices';

/** Repository agents may propose questions, never supply the human's judgment. The descriptions
 *  reach agents through the MCP tool schemas, which carry no other account of these fields. */
const claimShape = briefClaimSchema.shape;
export const repoChoiceClaimSchema = z.strictObject({
    field: claimShape.field.describe('The spec field this claim joins when a person accepts the choice.'),
    text: claimShape.text.describe('The outcome, constraint or edge-case behavior, worded as an observable result. For an edgeCase claim this is the expected behavior.'),
    scenario: claimShape.scenario.describe('Required for an edgeCase claim: the situation the expected behavior applies to.'),
}, { error: 'Use a claim object such as {"field":"outcome","text":"Staff receive an email."}. For field "edgeCase", include scenario.' }).superRefine((claim, ctx) => {
    if (claim.field === 'edgeCase' && !claim.scenario?.trim()) {
        ctx.addIssue({ code: 'custom', path: ['scenario'], message: 'An edge-case claim requires a scenario' });
    }
});
const proposalShape = briefChoiceProposalSchema.shape;
export const repoChoiceProposalSchema = briefChoiceProposalSchema.omit({ settledBy: true }).extend({
    id: proposalShape.id.describe('Stable id for this choice. Never reuse an id for a different question.'),
    question: proposalShape.question.describe('The product decision the request leaves open, asked so a person can answer it.'),
    recommendation: proposalShape.recommendation.describe('The answer you recommend. It stays an assumption until a person accepts it.'),
    alternative: proposalShape.alternative.describe('The strongest other answer a person could reasonably choose.'),
    reason: proposalShape.reason.describe('Why you recommend it, from the request, the code or the evidence.'),
    cost: proposalShape.cost.describe('What the recommendation gives up compared with the alternative.'),
    reopenTrigger: proposalShape.reopenTrigger.describe('Suggest an observable change that would put this answer in doubt. Never invent thresholds or attribute the suggestion to the owner.'),
    dependsOn: proposalShape.dependsOn.describe('Parent choices this one assumes, each with the parent answer the recommendation was drafted against. If a parent is answered differently, this choice needs review again.'),
    claims: z.array(repoChoiceClaimSchema).min(1).max(8).describe('What accepting the recommendation adds to the spec. They enter outcomes, constraints or edge cases only when a person accepts the choice, so do not also write them into those fields. A saved choice cannot be edited.'),
}).strict();
export const repoChoiceProposalsSchema = z.array(repoChoiceProposalSchema).max(12).superRefine((choices, ctx) => {
    const seen = new Set<string>();
    choices.forEach((choice, index) => {
        if (seen.has(choice.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'Duplicate choice ID' });
        seen.add(choice.id);
    });
});
export type RepoChoiceProposal = z.infer<typeof repoChoiceProposalSchema>;
/** A different answer to a choice, as a reviewer or the keyless answer tool supplies it. Bounded
 * exactly as a stored choice is, so an accepted alternative is always a readable record. */
export const repoChoiceAlternativeSchema = z.object({
    answer: z.string().trim().min(1).max(1000),
    cost: z.string().trim().min(1).max(1000).optional(),
    reopenTrigger: z.string().trim().min(1).max(1000).optional(),
    claims: z.array(repoChoiceClaimSchema).min(1).max(8),
}).strict();
export const repoChoiceActionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('use') }).strict(),
    z.object({ action: z.literal('defer') }).strict(),
    z.object({ action: z.literal('exclude') }).strict(),
    z.object({ action: z.literal('delegate') }).strict(),
    z.object({ action: z.literal('change'), alternative: repoChoiceAlternativeSchema }).strict(),
]);
export type RepoChoiceAction = z.infer<typeof repoChoiceActionSchema>;

/** Audit stamps do not change the semantic decision. IDs and dependency answers do. */
export function repoChoiceProjection(value: unknown, ignoreClaimIds = false) {
    const { resolvedBy: _actor, resolvedAt: _time, ...choice } = briefChoiceSchema.parse(value);
    return {
        ...choice,
        ...(choice.claims ? { claims: choice.claims.map(claim => ignoreClaimIds
            ? { field: claim.field, text: claim.text, ...(claim.scenario ? { scenario: claim.scenario } : {}) }
            : claim) } : {}),
    };
}

export function validateRepoChoiceGraph(choices: BriefChoice[]): void {
    if (choices.length > 12) throw new Error('At most 12 product choices are allowed');
    const byId = new Map(choices.map(choice => [choice.id, choice]));
    if (byId.size !== choices.length) throw new Error('Duplicate choice ID');
    const visiting = new Set<string>();
    const visited = new Set<string>();
    function visit(id: string) {
        if (visiting.has(id)) throw new Error('Cyclic choice dependencies');
        if (visited.has(id)) return;
        const choice = byId.get(id);
        if (!choice) throw new Error('Unknown parent choice');
        visiting.add(id);
        for (const parent of choice.dependsOn || []) visit(parent.id);
        visiting.delete(id);
        visited.add(id);
    }
    choices.forEach(choice => visit(choice.id));
}

/** Strict on existing data too: corruption must not turn an unanswered question into clearance. */
export function readRepoChoices(context: unknown): BriefChoice[] {
    if (!context || typeof context !== 'object') return [];
    const values = (context as { briefChoices?: unknown }).briefChoices;
    if (values === undefined) return [];
    const choices = z.array(briefChoiceSchema).max(12).parse(values);
    validateRepoChoiceGraph(choices);
    return choices;
}

function proposalOf(choice: BriefChoice) {
    const { state: _state, resolvedBy: _actor, resolvedAt: _time, resolutionReason: _reason,
        isQuarantined: _quarantined, settledBy: _source, answer: _answer, assurance: _assurance,
        source: _answerSource, anchor: _anchor, applied: _applied, ...proposal } = choice;
    return { ...proposal, claims: proposal.claims?.map(({ id: _id, ...claim }) => claim) };
}

/**
 * A new proposal's `dependsOn.answer` must quote one of its parent's answers exactly. The resolver
 * compares verbatim (choiceDependencyError), so a paraphrase ("At the end of the paid period" for
 * a longer recommendation, Fieldnote run 4) made "Use this" on the dependent refuse as if the
 * parent's answer had changed. Checked where an agent authors choices, so the agent that wrote the
 * paraphrase is the one told to fix it.
 */
function dependencyAnswerError(proposal: RepoChoiceProposal, choices: { id: string; question: string; recommendation?: string; alternative?: string }[]): string | undefined {
    for (const dependency of proposal.dependsOn || []) {
        const parent = choices.find(choice => choice.id === dependency.id);
        if (!parent) continue; // an unknown parent is validateRepoChoiceGraph's error
        if (!parent.recommendation) return `Choice ${proposal.id} depends on the unanswered question "${parent.question}". Record that answer before proposing dependent behavior.`;
        if (dependency.answer !== parent.recommendation && dependency.answer !== parent.alternative) {
            return `Choice ${proposal.id} depends on "${parent.question}" with an answer that is neither its recommendation nor its alternative. Quote one of them exactly, for example: "${parent.recommendation}"`;
        }
    }
}

export function mergeRepoChoiceProposals(
    context: unknown, input: unknown, mintId: () => string,
    opts: { exactDependencyAnswers?: boolean } = {},
): BriefChoice[] {
    const stored = readRepoChoices(context);
    if (input === undefined) return stored;
    const proposals = repoChoiceProposalsSchema.parse(input);
    if (opts.exactDependencyAnswers) {
        const known = [...stored, ...proposals];
        for (const proposal of proposals) {
            if (stored.some(choice => choice.id === proposal.id)) continue;
            const error = dependencyAnswerError(proposal, known);
            if (error) throw new Error(error);
        }
    }
    const next = [...stored];
    for (const proposal of proposals) {
        const existing = stored.find(choice => choice.id === proposal.id);
        if (existing) {
            if (JSON.stringify(proposalOf(existing)) !== JSON.stringify(proposal)) {
                throw new Error(`Choice ${proposal.id} already exists with different content`);
            }
            continue;
        }
        next.push({ ...proposal, state: 'open', claims: proposal.claims.map(claim => ({ ...claim, id: mintId() })) });
    }
    validateRepoChoiceGraph(next);
    return next;
}

/** Omit empty members to preserve every existing no-choice revision. */
export function repoChoiceSnapshotFields(context: unknown): Record<string, unknown> {
    const choices = readRepoChoices(context);
    const unknown = !!context && typeof context === 'object'
        && (context as { briefChoiceReadinessUnknown?: unknown }).briefChoiceReadinessUnknown === true;
    return {
        ...(choices.length ? { productChoices: choices.map(choice => repoChoiceProjection(choice)) } : {}),
        ...(unknown ? { productChoiceReadinessUnknown: true } : {}),
    };
}

/** Adoption imports proposals, not local assertions of human authority. */
export function repoChoiceProposalsForAdoption(context: unknown): RepoChoiceProposal[] | undefined {
    if (context && typeof context === 'object' && (context as { briefChoiceReadinessUnknown?: unknown }).briefChoiceReadinessUnknown) {
        throw new Error('Restore the missing choice records before adoption');
    }
    const choices = readRepoChoices(context);
    if (!choices.length) return undefined;
    if (choices.some(choice => choice.kind === 'question' || choice.kind === 'answer')) {
        throw new Error('Assisted questions and answers cannot yet be adopted into a repository-owned workspace intent. Keep this intent local or use the workspace intake.');
    }
    const judged = choices.filter(choice => choice.state !== 'open' || choice.isQuarantined !== undefined
        || choice.settledBy !== undefined || choice.resolvedBy !== undefined || choice.resolvedAt !== undefined
        || choice.resolutionReason !== undefined || choice.answer !== undefined || choice.assurance !== undefined
        || choice.source !== undefined || choice.anchor !== undefined || choice.applied !== undefined);
    if (judged.length) {
        // Named by question, so the person knows which answers team review will ask for again.
        throw new Error(`Adoption can import only open choice proposals, not local judgments. ${judged.length === 1 ? 'This choice carries' : 'These choices carry'} a local answer or resolution: ${judged.map(choice => `"${choice.question}"`).join(', ')}. Return each to open before retrying: with answer_product_choice action reopen (keyless mode), or by hand, by resetting the choice to state: open and removing its resolution, answer, settlement, and quarantine metadata. Or remove the choice. Record the human answer through team review after adoption.`);
    }
    return repoChoiceProposalsSchema.parse(choices.map(proposalOf));
}
