/**
 * answer_product_choice's core (local-choice-answer.ts), on the Fieldnote run-4 intent.md.
 * The tests Codex asked for on 2026-09-25: fabricated approval, stale answers, dependent choices,
 * propagation into requirements, and several answers from one message. The tool writes through
 * performIntentSave; that path is exercised end to end in scripts/smoke-keyless-mcp.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { choiceAnchor, type BriefChoice } from '../../intentspec-format/briefChoices';
import { mergeRepoChoiceProposals, repoChoiceProposalsForAdoption } from '../../intentspec-format/repoChoices';
import { answerLocalChoice, type LocalChoiceAnswerInput } from './local-choice-answer';
import { parseIntentMarkdown, type LocalIntent } from './local-reader';
import { computeReadinessVerdict, formatReadinessFrontmatter, formatReadinessVerdict } from './readiness';

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'fixtures', 'readme-walkthrough', 'intent.md'), 'utf-8');
const CHOICES_LINE = /^productChoices: (.*)$/m;

/** The run-4 file, with its dependents' `dependsOn` answers quoting the parent exactly (the save
 * path now requires that; run 4's agent paraphrased them). */
function run4(exactDependencies = true): LocalIntent {
    const choices: BriefChoice[] = JSON.parse(FIXTURE.match(CHOICES_LINE)![1]);
    const byId = new Map(choices.map(c => [c.id, c]));
    const fixed = exactDependencies
        ? choices.map(c => ({ ...c, dependsOn: c.dependsOn?.map(d => ({ ...d, answer: byId.get(d.id)!.recommendation })) }))
        : choices;
    return parseIntentMarkdown(FIXTURE.replace(CHOICES_LINE, `productChoices: ${JSON.stringify(fixed)}`), 'intent') as LocalIntent;
}

let ids = 0;
const mintId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
const NOW = Date.UTC(2026, 8, 25, 12);
const answerOf = (intent: LocalIntent, input: LocalChoiceAnswerInput) => answerLocalChoice(intent, input, NOW, mintId);
function ok(intent: LocalIntent, input: LocalChoiceAnswerInput): LocalIntent {
    const result = answerOf(intent, input);
    if (!result.ok) throw new Error(result.error);
    return result.intent;
}
const choice = (intent: LocalIntent, id: string) => (intent.context!.briefChoices as BriefChoice[]).find(c => c.id === id)!;
const use = (id: string, answer: string): LocalChoiceAnswerInput => ({ choiceId: id, action: 'use', answer, humanApproved: true });

describe('fabricated approval is refused', () => {
    it('without humanApproved, nothing is recorded', () => {
        const result = answerOf(run4(), { choiceId: 'cancel-timing', action: 'use', answer: 'Period end.' });
        expect(result.ok).toBe(false);
        expect(!result.ok && result.error).toContain("person's decision");
    });

    it('without the person\'s own words', () => {
        const result = answerOf(run4(), { choiceId: 'cancel-timing', action: 'use', humanApproved: true });
        expect(!result.ok && result.error).toContain("person's own words");
    });

    it('a blanket "go with the recommendations" answers no choice', () => {
        const result = answerOf(run4(), use('cancel-timing', 'Go with the recommendations'));
        expect(!result.ok && result.error).toContain('answers no choice in particular');
    });

    it('a singular "your recommendation" can be a real answer to one choice', () => {
        expect(answerOf(run4(), use('cancel-timing', 'Yes, go with your recommendation: keep access to the period end.')).ok).toBe(true);
    });

    it('a recorded answer always reads as unverified, never as a plain pass', () => {
        let intent = run4();
        intent = ok(intent, use('cancel-timing', 'Keep access to the period end.'));
        intent = ok(intent, use('refund-on-cancel', 'No refund.'));
        intent = ok(intent, use('undo-cancel', 'Yes, let them undo it.'));
        intent = ok(intent, use('past-due-cancel', 'Same as everyone else.'));
        const verdict = computeReadinessVerdict(intent as never);
        expect(verdict.executionReady).toBe(true);
        expect(formatReadinessFrontmatter(verdict)).toBe('passed 6/6 — 4 product choices answered locally (unverified)');
        const text = formatReadinessVerdict(verdict);
        expect(text).toContain('6/6 checks. 4 product choices answered locally (unverified). ');
        expect(text).not.toContain('No open questions recorded');
        expect(text).toContain('Answered locally: "Keep access to the period end." (unverified)');
    });
});

describe('an answer is the hosted resolution plus the local record', () => {
    it('use: accepted, quoted, marked, anchored, and its claims promoted into the spec', () => {
        const intent = ok(run4(), use('cancel-timing', 'Keep access to the period end.'));
        const recorded = choice(intent, 'cancel-timing');
        expect(recorded).toMatchObject({
            state: 'accepted', resolvedBy: 'human', answer: 'Keep access to the period end.',
            assurance: 'local-unverified', source: 'tool', anchor: choiceAnchor(recorded),
        });
        const outcomes = intent.outcomes.map(o => (typeof o === 'string' ? o : o.text));
        expect(outcomes).toContain(recorded.claims.find(c => c.field === 'outcome')!.text);
        expect(intent.constraints).toContain('Customer-initiated cancellation must not call revokeAccess.');
        expect(intent.decisions.map(d => d.choice)).toContain(recorded.recommendation);
    });

    it('exclude: out of scope and a "proceed without" decision', () => {
        const intent = ok(run4(), { choiceId: 'past-due-cancel', action: 'exclude', answer: 'Not in this release.', humanApproved: true, reason: 'Support handles it for now' });
        expect(choice(intent, 'past-due-cancel').state).toBe('excluded');
        expect(intent.scope?.outOfScope?.some(e => e.startsWith('Deferred product choice: What happens when a past-due'))).toBe(true);
        expect(intent.decisions.some(d => d.choice.startsWith('Proceed without: What happens when a past-due'))).toBe(true);
    });

    it('change: the person\'s answer replaces the recommendation, with its own claims', () => {
        const intent = ok(run4(), {
            choiceId: 'cancel-timing', action: 'change', answer: 'End it immediately and refund the rest.', humanApproved: true,
            reason: 'Finance prefers a clean cut',
            alternative: { answer: 'End access immediately with a prorated refund', cost: 'Refund handling', reopenTrigger: 'Refund volume grows', claims: [{ field: 'constraint', text: 'Cancelling refunds the unused days' }] },
        });
        expect(choice(intent, 'cancel-timing')).toMatchObject({ state: 'accepted', recommendation: 'End access immediately with a prorated refund' });
        expect(intent.constraints).toContain('Cancelling refunds the unused days');
    });

    it('delegate: resolved without accepting the recommendation, with the decision that says when to ask again', () => {
        const before = run4();
        const result = answerOf(before, { choiceId: 'past-due-cancel', action: 'delegate', answer: 'That one is yours, I have no view.', humanApproved: true });
        if (!result.ok) throw new Error(result.error);
        const intent = result.intent;
        expect(choice(intent, 'past-due-cancel')).toMatchObject({ state: 'delegated', answer: 'That one is yours, I have no view.', assurance: 'local-unverified', source: 'tool',
            resolutionReason: 'The reviewer judged that this question does not need a product decision.' });
        expect(choice(intent, 'past-due-cancel').anchor).toBe(choiceAnchor(choice(intent, 'past-due-cancel')));
        // Nothing the draft recommended became a requirement.
        expect(intent.outcomes).toEqual(before.outcomes);
        expect(intent.constraints).toEqual(before.constraints);
        expect(intent.edgeCases).toEqual(before.edgeCases);
        expect(intent.scope).toEqual(before.scope);
        const decision = intent.decisions.find(d => d.choice.startsWith('Implementation agent to decide: What happens when a past-due'));
        expect(decision).toMatchObject({ reopenTrigger: 'The implementation would change user-visible behavior, scope, or a hard boundary.' });
        expect(result.summary).toContain('Left to you to decide: "What happens when a past-due');
        expect(result.summary).toContain('answered locally (unverified)');
        expect(result.summary).toContain('ask the person again if your choice would change what people can do or see');
        // It no longer blocks, and it is backed: the preflight does not call it an unexplained state.
        const verdict = computeReadinessVerdict(intent as never);
        expect(verdict.openProductChoices).toHaveLength(3);
        expect(formatReadinessVerdict(verdict)).not.toContain('marked delegated');
    });

    it('delegate needs the person\'s word for that choice, like any other answer', () => {
        const unapproved = answerOf(run4(), { choiceId: 'past-due-cancel', action: 'delegate', answer: 'You decide.' });
        expect(!unapproved.ok && unapproved.error).toContain("person's decision");
        const wordless = answerOf(run4(), { choiceId: 'past-due-cancel', action: 'delegate', humanApproved: true });
        expect(!wordless.ok && wordless.error).toContain("person's own words");
    });

    it('delegate is refused while an unanswered choice depends on it, and reopening takes it back whole', () => {
        const parent = answerOf(run4(), { choiceId: 'cancel-timing', action: 'delegate', answer: 'Your call.', humanApproved: true });
        expect(!parent.ok && parent.error).toContain('depends on this question');
        const before = run4();
        const delegated = ok(before, { choiceId: 'past-due-cancel', action: 'delegate', answer: 'Your call.', humanApproved: true, reason: 'Rare case' });
        expect(delegated.decisions.some(d => d.reason === 'Rare case')).toBe(true);
        const reopened = ok(delegated, { choiceId: 'past-due-cancel', action: 'reopen' });
        expect(choice(reopened, 'past-due-cancel').state).toBe('open');
        expect(reopened.decisions).toEqual(before.decisions);
    });

    it('defer: stays open, still blocks', () => {
        const intent = ok(run4(), { choiceId: 'past-due-cancel', action: 'defer', answer: 'Ask me later.' });
        expect(choice(intent, 'past-due-cancel').state).toBe('deferred');
        expect(computeReadinessVerdict(intent as never).openProductChoices).toHaveLength(4);
    });

    it('a second answer is refused rather than duplicated', () => {
        const once = ok(run4(), use('cancel-timing', 'Period end.'));
        const twice = answerOf(once, use('cancel-timing', 'Period end.'));
        expect(!twice.ok && twice.error).toContain('reopen it first');
        const decisions = once.decisions.filter(d => d.choice === choice(once, 'cancel-timing').recommendation);
        expect(decisions).toHaveLength(1);
    });
});

describe('dependent choices', () => {
    it('a dependent cannot be answered before its parent', () => {
        const result = answerOf(run4(), use('refund-on-cancel', 'No refund.'));
        expect(!result.ok && result.error).toContain('Resolve the prerequisite first');
    });

    it('a dependent drafted against a paraphrase of the parent points to action change', () => {
        const intent = ok(run4(false), use('cancel-timing', 'Period end.'));
        const result = answerOf(intent, use('refund-on-cancel', 'No refund.'));
        expect(!result.ok && result.error).toContain('Answer it with action change');
    });

    it('a parent with an answered dependent cannot be reopened until the dependent is', () => {
        let intent = ok(run4(), use('cancel-timing', 'Period end.'));
        intent = ok(intent, use('refund-on-cancel', 'No refund.'));
        const result = answerOf(intent, { choiceId: 'cancel-timing', action: 'reopen' });
        expect(!result.ok && result.error).toContain('refund-on-cancel');
    });
});

describe('stale answers and taking an answer back', () => {
    it('editing a choice after it was answered reopens it on the next read', () => {
        const intent = ok(run4(), use('cancel-timing', 'Period end.'));
        const edited = {
            ...intent,
            context: { ...intent.context, briefChoices: (intent.context!.briefChoices as BriefChoice[]).map(c => c.id === 'cancel-timing' ? { ...c, recommendation: `${c.recommendation} Also email a receipt.` } : c) },
        };
        const verdict = computeReadinessVerdict(edited as never);
        expect(verdict.openProductChoices.some(q => q.includes('answered locally, but the choice changed afterwards'))).toBe(true);
        expect(verdict.locallyAnsweredChoices).toHaveLength(0);
    });

    it('reopen removes the answer and everything it added to the spec', () => {
        const before = run4();
        const answered = ok(before, use('cancel-timing', 'Period end.'));
        const reopened = ok(answered, { choiceId: 'cancel-timing', action: 'reopen' });
        const record = choice(reopened, 'cancel-timing');
        expect(record.state).toBe('open');
        for (const key of ['answer', 'assurance', 'source', 'anchor', 'resolvedBy', 'resolvedAt', 'resolutionReason']) expect(record).not.toHaveProperty(key);
        expect(reopened.constraints).toEqual(before.constraints);
        expect(reopened.outcomes.map(o => (typeof o === 'string' ? o : o.text))).toEqual(before.outcomes.map(o => (typeof o === 'string' ? o : o.text)));
        expect(reopened.decisions).toEqual(before.decisions);
        expect(computeReadinessVerdict(reopened as never).openProductChoices).toHaveLength(4);
    });
});

describe('several answers from one message', () => {
    it('each choice gets its own record with its own words', () => {
        // One message: "1. Period end. 2. No refund. 3. Yes, allow undo. 4. Same as everyone."
        let intent = run4();
        const words: Record<string, string> = {
            'cancel-timing': 'Period end.', 'refund-on-cancel': 'No refund.',
            'undo-cancel': 'Yes, allow undo.', 'past-due-cancel': 'Same as everyone.',
        };
        for (const [id, answer] of Object.entries(words)) intent = ok(intent, use(id, answer));
        for (const [id, answer] of Object.entries(words)) expect(choice(intent, id).answer).toBe(answer);
    });
});

describe('where answers are refused', () => {
    it('a workspace-bound file (no unbound-file marker) is answered in review, not here', () => {
        const bound = parseIntentMarkdown(FIXTURE.replace(/^version: 1$/m, 'version: 1\nspecVersion: "sv_1"'), 'intent') as LocalIntent;
        const result = answerOf(bound, use('cancel-timing', 'Period end.'));
        expect(!result.ok && result.error).toContain('connected to a workspace');
    });

    it('an unknown choice id lists the real ones', () => {
        const result = answerOf(run4(), use('nope', 'x'));
        expect(!result.ok && result.error).toContain('cancel-timing');
    });
});

describe('adoption keeps refusing local judgments (plan D3), and says which', () => {
    it('names the locally answered choice by question and the way back', () => {
        const intent = ok(run4(), use('cancel-timing', 'Period end.'));
        expect(() => repoChoiceProposalsForAdoption(intent.context)).toThrow(/"When a customer cancels, does access end immediately.*reopen/);
    });

    it('adopts again once the answer is reopened', () => {
        const reopened = ok(ok(run4(), use('cancel-timing', 'Period end.')), { choiceId: 'cancel-timing', action: 'reopen' });
        expect(repoChoiceProposalsForAdoption(reopened.context)).toHaveLength(4);
    });
});

describe('dependency answers must quote the parent (the save-time check)', () => {
    const [parent, child] = [
        { id: 'p', question: 'Parent?', recommendation: 'At the period end', alternative: 'At once', reason: 'r', cost: 'c', reopenTrigger: 't', claims: [{ field: 'constraint' as const, text: 'x' }] },
        { id: 'c', question: 'Child?', recommendation: 'No refund', alternative: 'Refund', reason: 'r', cost: 'c', reopenTrigger: 't', claims: [{ field: 'constraint' as const, text: 'y' }] },
    ];
    const merge = (answer: string, exact = true) => mergeRepoChoiceProposals(undefined, [parent, { ...child, dependsOn: [{ id: 'p', answer }] }], mintId, { exactDependencyAnswers: exact });

    it('refuses a paraphrase on authoring paths, naming the exact text to use', () => {
        expect(() => merge('Period end')).toThrow(/Quote one of them exactly, for example: "At the period end"/);
    });
    it('accepts the recommendation or the alternative verbatim', () => {
        expect(merge('At the period end')).toHaveLength(2);
        expect(merge('At once')).toHaveLength(2);
    });
    it('leaves other callers (adoption of an existing file) as they were', () => {
        expect(merge('Period end', false)).toHaveLength(2);
    });
});

describe('Codex review of 68107241: reopening undoes exactly what the answer added', () => {
    it('[P1] a requirement that existed before the answer survives reopening', () => {
        // The run-4 constraint is also written into the body before anyone answers.
        const base = run4();
        const claim = choice(base, 'cancel-timing').claims.find(c => c.field === 'constraint')!.text;
        const before = { ...base, constraints: [...base.constraints, claim] };
        const reopened = ok(ok(before, use('cancel-timing', 'Period end.')), { choiceId: 'cancel-timing', action: 'reopen' });
        expect(reopened.constraints.filter(c => c === claim)).toHaveLength(1);
        expect(reopened.constraints).toEqual(before.constraints);
    });

    it('[P1] reopening a stale answer removes what was promoted, not the edited text', () => {
        const before = run4();
        const answered = ok(before, use('cancel-timing', 'Period end.'));
        const edited = {
            ...answered,
            context: { ...answered.context, briefChoices: (answered.context!.briefChoices as BriefChoice[]).map(c => c.id !== 'cancel-timing' ? c
                : { ...c, claims: c.claims.map(k => k.field === 'constraint' ? { ...k, text: `${k.text} Edited.` } : k) }) },
        };
        const reopened = ok(edited, { choiceId: 'cancel-timing', action: 'reopen' });
        expect(reopened.constraints).toEqual(before.constraints);
        expect(reopened.outcomes.map(o => (typeof o === 'string' ? o : o.text))).toEqual(before.outcomes.map(o => (typeof o === 'string' ? o : o.text)));
        expect(reopened.decisions).toEqual(before.decisions);
    });

    it('a requirement the person edited after answering is left in place, and said so', () => {
        const answered = ok(run4(), use('cancel-timing', 'Period end.'));
        const promoted = choice(answered, 'cancel-timing').claims.find(c => c.field === 'constraint')!.text;
        const rewritten = { ...answered, constraints: answered.constraints.map(c => c === promoted ? `${c} (reworded)` : c) };
        const result = answerOf(rewritten, { choiceId: 'cancel-timing', action: 'reopen' });
        expect(result.ok && result.intent.constraints).toContain(`${promoted} (reworded)`);
        expect(result.ok && result.summary).toContain('edited since');
    });
});

describe('Codex review of 68107241: dependency bindings are part of an answer', () => {
    const answeredPair = () => ok(ok(run4(), use('cancel-timing', 'Period end.')), use('undo-cancel', 'Yes.'));

    it('[P2] editing an answered child\'s dependency answer reopens it', () => {
        const intent = answeredPair();
        const parent = choice(intent, 'cancel-timing');
        const edited = { ...intent, context: { ...intent.context, briefChoices: (intent.context!.briefChoices as BriefChoice[]).map(c => c.id !== 'undo-cancel' ? c
            : { ...c, dependsOn: c.dependsOn!.map(d => ({ ...d, answer: parent.alternative })) }) } };
        const verdict = computeReadinessVerdict(edited as never);
        expect(verdict.openProductChoices.some(q => q.startsWith('Can a customer undo'))).toBe(true);
        expect(verdict.locallyAnsweredChoices.map(a => a.question)).not.toContain(choice(intent, 'undo-cancel').question);
    });

    it('[P2] an answered child whose parent is no longer answered is not counted as resolved', () => {
        const intent = answeredPair();
        const edited = { ...intent, context: { ...intent.context, briefChoices: (intent.context!.briefChoices as BriefChoice[]).map(c => c.id !== 'cancel-timing' ? c
            : { ...c, state: 'open' as const }) } };
        const verdict = computeReadinessVerdict(edited as never);
        expect(verdict.openProductChoices.some(q => q.startsWith('Can a customer undo') && q.includes('depends on'))).toBe(true);
    });
});

describe('Codex review of 68107241: the tool cannot write a record its own reader rejects', () => {
    const change = (alternative: Record<string, unknown>) => answerOf(run4(), {
        choiceId: 'cancel-timing', action: 'change', answer: 'Something else.', humanApproved: true, reason: 'Because',
        alternative: alternative as never,
    });
    const valid = { answer: 'End it now', cost: 'Refunds', reopenTrigger: 'Law changes', claims: [{ field: 'constraint', text: 'Refund the rest' }] };

    it('[P2] an empty alternative answer is refused, and the file would stay readable', () => {
        const result = change({ ...valid, answer: '' });
        expect(result.ok).toBe(false);
    });
    it('[P2] more claims than a stored choice may carry are refused', () => {
        const result = change({ ...valid, claims: Array.from({ length: 9 }, (_, i) => ({ field: 'constraint', text: `c${i}` })) });
        expect(result.ok).toBe(false);
    });
    it('[P2] an over-long answer or reason is refused', () => {
        expect(answerOf(run4(), { ...use('cancel-timing', 'x'.repeat(2001)) }).ok).toBe(false);
        expect(change({ ...valid }).ok).toBe(true);
        expect(answerOf(run4(), { choiceId: 'cancel-timing', action: 'change', answer: 'x', humanApproved: true, reason: 'r'.repeat(1001), alternative: valid as never }).ok).toBe(false);
    });
});

describe('a requirement two answers both promise', () => {
    it('stays while the other answer still needs it, and goes with the last one', () => {
        // Make undo-cancel promise the same constraint as cancel-timing.
        const base = run4();
        const shared = choice(base, 'cancel-timing').claims.find(c => c.field === 'constraint')!.text;
        const intent0 = { ...base, context: { ...base.context, briefChoices: (base.context!.briefChoices as BriefChoice[]).map(c => c.id !== 'undo-cancel' ? c
            : { ...c, claims: [...c.claims, { id: '00000000-0000-4000-8000-00000000abcd', field: 'constraint' as const, text: shared }] }) } };
        let intent = ok(ok(intent0, use('cancel-timing', 'Period end.')), use('undo-cancel', 'Yes.'));
        expect(intent.constraints.filter(c => c === shared)).toHaveLength(1);
        intent = ok(intent, { choiceId: 'undo-cancel', action: 'reopen' });
        expect(intent.constraints).toContain(shared);
        const last = answerOf(intent, { choiceId: 'cancel-timing', action: 'reopen' });
        expect(last.ok && last.intent.constraints).not.toContain(shared);
    });
});

describe('Codex review of 358112a9: a shared requirement goes with the last answer, in either order', () => {
    // Both independent choices (cancel-timing, past-due-cancel) also promise one shared requirement.
    const withShared = (field: 'constraint' | 'outcome', text: string) => {
        const base = run4();
        return { ...base, context: { ...base.context, briefChoices: (base.context!.briefChoices as BriefChoice[]).map(c =>
            c.id === 'cancel-timing' || c.id === 'past-due-cancel'
                ? { ...c, claims: [...c.claims, { id: `00000000-0000-4000-8000-${c.id === 'cancel-timing' ? '0000000000a1' : '0000000000a2'}`, field, text }] }
                : c) } };
    };
    const texts = (outcomes: LocalIntent['outcomes']) => outcomes.map(o => (typeof o === 'string' ? o : o.text));

    it.each([
        ['constraint', 'Every cancellation is logged for support.'],
        ['outcome', 'Support sees each cancellation in the admin log within a minute.'],
    ] as const)('[P2] a shared %s is removed once both answers are reopened, adder first', (field, text) => {
        const before = withShared(field, text);
        let intent = ok(ok(before, use('cancel-timing', 'Period end.')), use('past-due-cancel', 'Same rule.'));
        const count = () => (field === 'constraint' ? intent.constraints : texts(intent.outcomes)).filter(t => t === text).length;
        // The resolver writes a shared requirement once, whichever field it is in.
        expect(count()).toBe(1);
        intent = ok(intent, { choiceId: 'cancel-timing', action: 'reopen' }); // the first to add it
        expect(count()).toBe(1); // still promised by past-due-cancel
        expect(computeReadinessVerdict(intent as never).locallyAnsweredChoices.map(a => a.question)).toContain(choice(intent, 'past-due-cancel').question);
        intent = ok(intent, { choiceId: 'past-due-cancel', action: 'reopen' });
        expect(count()).toBe(0);
        expect(intent.constraints).toEqual(before.constraints);
        expect(texts(intent.outcomes)).toEqual(texts(before.outcomes));
    });
});

describe('Codex review of 6ab7173c: an edge case is its scenario and its behavior', () => {
    it('[P2] a different scenario with the same behavior is not a shared requirement', () => {
        const base = run4();
        const edge = (id: string, scenario: string) => ({ id, field: 'edgeCase' as const, scenario, text: 'Show a retry message.' });
        const before = { ...base, context: { ...base.context, briefChoices: (base.context!.briefChoices as BriefChoice[]).map(c =>
            c.id === 'cancel-timing' ? { ...c, claims: [...c.claims, edge('00000000-0000-4000-8000-0000000000e1', 'Network timeout')] }
            : c.id === 'past-due-cancel' ? { ...c, claims: [...c.claims, edge('00000000-0000-4000-8000-0000000000e2', 'Invalid credentials')] }
            : c) } };
        const scenarios = (intent: LocalIntent) => intent.edgeCases.map(e => e.scenario);
        let intent = ok(ok(before, use('cancel-timing', 'Period end.')), use('past-due-cancel', 'Same rule.'));
        expect(scenarios(intent)).toEqual(expect.arrayContaining(['Network timeout', 'Invalid credentials']));
        intent = ok(intent, { choiceId: 'cancel-timing', action: 'reopen' });
        expect(scenarios(intent)).not.toContain('Network timeout');
        expect(scenarios(intent)).toContain('Invalid credentials');
        intent = ok(intent, { choiceId: 'past-due-cancel', action: 'reopen' });
        expect(intent.edgeCases).toEqual(before.edgeCases);
    });

    it('the same scenario and behavior from two answers is gone once both are reopened, in either order', () => {
        for (const order of [['cancel-timing', 'past-due-cancel'], ['past-due-cancel', 'cancel-timing']]) {
            const base = run4();
            const edge = (id: string) => ({ id, field: 'edgeCase' as const, scenario: 'Network timeout', text: 'Show a retry message.' });
            const before = { ...base, context: { ...base.context, briefChoices: (base.context!.briefChoices as BriefChoice[]).map(c =>
                c.id === 'cancel-timing' ? { ...c, claims: [...c.claims, edge('00000000-0000-4000-8000-0000000000e3')] }
                : c.id === 'past-due-cancel' ? { ...c, claims: [...c.claims, edge('00000000-0000-4000-8000-0000000000e4')] }
                : c) } };
            let intent = ok(ok(before, use('cancel-timing', 'Period end.')), use('past-due-cancel', 'Same rule.'));
            intent = ok(intent, { choiceId: order[0], action: 'reopen' });
            expect(intent.edgeCases.some(e => e.scenario === 'Network timeout')).toBe(true);
            intent = ok(intent, { choiceId: order[1], action: 'reopen' });
            expect(intent.edgeCases).toEqual(before.edgeCases);
        }
    });
});
