/**
 * Recording a person's answer to a product choice in a keyless intent.md, and taking one back
 * (.claude/plans/local-choice-answers.md, slice 1).
 *
 * What this is: a faithful, inspectable local decision record. Each answer carries the person's
 * own words, is marked `local-unverified`, is bound to the choice text it answered, and promotes
 * exactly what the hosted resolver would promote. What this is not: verified authorization. The
 * file is agent-editable, `humanApproved` is the agent's assertion, and every surface says so.
 * Verified human authorization stays the hosted job.
 *
 * The transition itself is the hosted resolver (packages/intentspec-format/choiceResolution.ts),
 * never a copy: this module only adds the local record's fields and the way back.
 */
import { appliedBetween, reopenChoice } from '../../intentspec-format/choiceLifecycle';
import { choiceAnchor, isResolvedChoice, type BriefChoice } from '../../intentspec-format/briefChoices';
import { isSameAnswer, resolveChoice, type ChoiceAlternative } from '../../intentspec-format/choiceResolution';
import { readRepoChoices, repoChoiceAlternativeSchema } from '../../intentspec-format/repoChoices';
import type { LocalIntent } from './local-reader';

/** delegate: the person said this choice is not theirs to make. It accepts no recommendation; the
 * agent decides within what is agreed, and the recorded decision says when to ask again. */
export type LocalChoiceAction = 'use' | 'change' | 'exclude' | 'defer' | 'delegate' | 'reopen';

export interface LocalChoiceAnswerInput {
    choiceId: string;
    action: LocalChoiceAction;
    /** The person's own words for THIS choice. */
    answer?: string;
    /** The agent's assertion that the person answered this choice. Not verified. */
    humanApproved?: boolean;
    reason?: string;
    alternative?: ChoiceAlternative;
}

export type LocalChoiceAnswerResult =
    | { ok: true; intent: LocalIntent; choice: BriefChoice; summary: string }
    | { ok: false; error: string };

type Body = Pick<LocalIntent, 'outcomes' | 'constraints' | 'edgeCases' | 'scope' | 'decisions'>;
const BLANKET_ANSWER = /\brecommendations\b/i;

export function answerLocalChoice(
    intent: LocalIntent, input: LocalChoiceAnswerInput, now: number, mintId: () => string,
): LocalChoiceAnswerResult {
    const context = intent.context;
    if (!context?.briefChoices?.length) return { ok: false, error: 'This intent.md records no product choices to answer.' };
    // The marker is set only for files with no workspace binding (productChoiceContextFromFrontmatter).
    if (context.briefChoicesFromUnboundFile !== true) {
        return { ok: false, error: 'This intent.md is connected to a workspace, so its product choices are answered in the workspace review by a signed-in person, not recorded here.' };
    }
    let choices: BriefChoice[];
    try {
        choices = readRepoChoices(context);
    } catch (error) {
        return { ok: false, error: `The product choices in this intent.md are not valid, so none can be answered until they are repaired: ${error instanceof Error ? error.message : String(error)}` };
    }
    const choice = choices.find(c => c.id === input.choiceId);
    if (!choice) return { ok: false, error: `No product choice with id "${input.choiceId}". The choices here are: ${choices.map(c => `${c.id} ("${c.question}")`).join(', ')}.` };

    if (input.action === 'reopen') return reopenChoice(intent, choices, choice);

    const answer = input.answer?.trim();
    // Bounded as a stored choice is, so an answer can never write a record the reader rejects.
    if (answer && answer.length > 2000) return { ok: false, error: 'Keep the quoted answer under 2000 characters.' };
    if (input.reason && input.reason.trim().length > 1000) return { ok: false, error: 'Keep the reason under 1000 characters.' };
    if (input.alternative) {
        const parsed = repoChoiceAlternativeSchema.safeParse(input.alternative);
        if (!parsed.success) {
            return { ok: false, error: `The alternative is not a valid answer: ${parsed.error.issues.map(i => `${i.path.join('.') || 'alternative'}: ${i.message}`).join('; ')}` };
        }
    }
    if (input.action !== 'defer') {
        if (input.humanApproved !== true) {
            return { ok: false, error: `A product choice is a person's decision. Ask them this question and call again with humanApproved only after they have answered it: "${choice.question}"` };
        }
        // The person's words are the record. "Go with the recommendations" answers no choice in
        // particular, so it is not an answer to this one.
        if (!answer) return { ok: false, error: `Quote the person's own words for this choice in answer. A blanket "go with the recommendations" is not an answer to "${choice.question}".` };
        // The one blanket reply observed in a real run (Fieldnote run 4). Plural only: "go with your
        // recommendation" can be a real answer to one question; "the recommendations" answers none.
        if (BLANKET_ANSWER.test(answer)) {
            return { ok: false, error: `"${answer}" answers no choice in particular. Ask the person about this one ("${choice.question}"), recommendation first, and record their answer to it.` };
        }
        if (input.action === 'change' && !input.alternative) {
            return { ok: false, error: 'action change needs alternative: the answer the person chose instead, its cost, what would reopen it, and the claims it adds to the spec.' };
        }
    }
    if (isResolvedChoice(choice)) {
        return { ok: false, error: `"${choice.question}" is already answered (${choice.state}). To answer it again, reopen it first with action reopen.` };
    }

    let next: Body & { context?: LocalIntent['context'] };
    try {
        next = resolveChoice(
            { id: intent.id, outcomes: intent.outcomes, constraints: intent.constraints, edgeCases: intent.edgeCases,
                scope: intent.scope, decisions: intent.decisions, context: context as never },
            choices, choice.id, input.action, 'human', now, mintId, input.reason?.trim() || undefined, input.alternative,
        ) as never;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message.replace('Use Change it', 'Answer it with action change') };
    }

    const resolved = (next.context?.briefChoices as BriefChoice[]).find(c => c.id === choice.id)!;
    const applied = appliedBetween(intent, next as Body);
    const recorded: BriefChoice = input.action === 'defer'
        ? { ...resolved, ...(answer ? { answer } : {}) }
        : { ...resolved, answer: answer!, assurance: 'local-unverified', source: 'tool', anchor: choiceAnchor(resolved), applied };
    const briefChoices = (next.context!.briefChoices as BriefChoice[]).map(c => c.id === choice.id ? recorded : c);
    // Read the result back with the same strict reader the next preflight uses. A record it would
    // reject is never written.
    try {
        readRepoChoices({ briefChoices });
    } catch (error) {
        return { ok: false, error: `Not recorded: the answer would not be a valid choice record (${error instanceof Error ? error.message : String(error)}).` };
    }
    const claimsOnly = input.action === 'change' && !!input.alternative && choice.kind !== 'question' && isSameAnswer(input.alternative.answer, choice.recommendation);
    const verb = claimsOnly ? 'Accepted the recommendation, with reworded claims, for'
        : { use: 'Accepted the recommendation for', change: 'Recorded a different answer for', exclude: 'Excluded', defer: 'Deferred', delegate: 'Left to you to decide:' }[input.action];
    // Leaving it to the agent accepts nothing, so the reply says what the agent may now do and
    // the one condition under which the question goes back to the person.
    const delegated = input.action === 'delegate'
        ? ' The recommendation was not accepted and nothing was added to the spec. Decide it within the outcomes, scope and constraints already agreed, say what you chose when you report, and ask the person again if your choice would change what people can do or see, the scope, or a hard boundary.'
        : '';
    return {
        ok: true,
        choice: recorded,
        intent: {
            ...intent,
            outcomes: next.outcomes as LocalIntent['outcomes'],
            constraints: next.constraints as string[],
            edgeCases: next.edgeCases as LocalIntent['edgeCases'],
            scope: next.scope,
            decisions: next.decisions as LocalIntent['decisions'],
            context: { ...context, briefChoices },
        },
        summary: input.action === 'defer'
            ? `✓ ${verb} "${choice.question}". It stays open and keeps blocking the preflight.`
            : `✓ ${verb} "${choice.question}", answered locally (unverified)${answer ? `: "${answer}"` : ''}. Nobody else has seen or signed this answer.${delegated}`,
    };
}
