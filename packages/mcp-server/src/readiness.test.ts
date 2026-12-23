import { describe, it, expect } from 'vitest';
import {
    computeReadinessVerdict,
    fieldDigest,
    formatReadinessVerdict,
    formatReadinessFrontmatter,
    READINESS_BLOCKER_DESCRIPTIONS,
} from './readiness';

const FAILING_DRAFT = {
    title: 'Checkout',
    objective: 'Make the checkout experience seamless and intuitive',
    outcomes: ['Checkout feels faster', 'Users are happier'],
    constraints: ['fast', 'secure'],
    edgeCases: [],
    verification: { checks: [{ kind: 'manual', description: 'test it' }] },
};

const PASSING_SPEC = {
    title: 'Checkout payment retry',
    objective:
        'Shoppers abandon checkout when the payment step times out after 3 seconds with no feedback, losing carts they already filled',
    outcomes: [
        'Payment completes in under 3 seconds at p95',
        'Failed payments show a retry action within 2 seconds',
    ],
    constraints: ['Never double-charge a card on retry'],
    edgeCases: [
        { scenario: 'Network drops mid-payment', expectedBehavior: 'Hold the order and show a resume link, no duplicate charge' },
    ],
    verification: {
        checks: [{ kind: 'test', description: 'Run the payment flow twice with a simulated timeout and confirm exactly one charge' }],
    },
};

describe('computeReadinessVerdict', () => {
    it('fails a vague draft on all six gates with the exact blocker strings', () => {
        const v = computeReadinessVerdict(FAILING_DRAFT);
        expect(v.ready).toBe(false);
        expect(Object.values(v.signals).every(s => s === false)).toBe(true);
        expect(v.failingBlockers).toEqual([
            READINESS_BLOCKER_DESCRIPTIONS.objective,
            READINESS_BLOCKER_DESCRIPTIONS.goal,
            READINESS_BLOCKER_DESCRIPTIONS.outcomes,
            READINESS_BLOCKER_DESCRIPTIONS.constraints,
            READINESS_BLOCKER_DESCRIPTIONS.edgeCases,
            READINESS_BLOCKER_DESCRIPTIONS.verification,
        ]);
    });

    it('passes a repaired spec on all six gates', () => {
        const v = computeReadinessVerdict(PASSING_SPEC);
        expect(v.ready).toBe(true);
        expect(v.failingBlockers).toEqual([]);
        expect(Object.values(v.signals).every(Boolean)).toBe(true);
    });

    it('is deterministic: identical spec, identical verdict', () => {
        expect(computeReadinessVerdict(PASSING_SPEC)).toEqual(computeReadinessVerdict(PASSING_SPEC));
        expect(computeReadinessVerdict(FAILING_DRAFT)).toEqual(computeReadinessVerdict(FAILING_DRAFT));
    });

    it('reads legacy verification buckets (manualChecks / unitTests / e2eTests)', () => {
        const v = computeReadinessVerdict({
            ...PASSING_SPEC,
            verification: { manualChecks: ['Run the import twice and confirm no duplicate rows appear'] },
        });
        expect(v.signals.verification).toBe(true);
    });

    it('handles structured outcomes ({ text }) like the app does', () => {
        const v = computeReadinessVerdict({
            ...PASSING_SPEC,
            outcomes: [
                { text: 'Payment completes in under 3 seconds at p95' },
                { text: 'Failed payments show a retry action within 2 seconds' },
            ],
        });
        expect(v.signals.outcomes).toBe(true);
    });

    it('survives malformed shapes without throwing (scalar collections, null fields)', () => {
        const v = computeReadinessVerdict({
            title: null,
            objective: { text: 'x' },
            outcomes: 'Reduce churn',
            constraints: null,
            edgeCases: 'not an array',
            verification: 42,
        } as never);
        expect(v.ready).toBe(false);
    });
});

describe('formatReadinessVerdict', () => {
    it('renders the failing verdict with blockers and the gate strip', () => {
        const text = formatReadinessVerdict(computeReadinessVerdict(FAILING_DRAFT), 'Checkout');
        expect(text).toContain('✗ Preflight failed for "Checkout". 6/6 checks blocking.');
        expect(text).toContain(READINESS_BLOCKER_DESCRIPTIONS.constraints);
        // The strip now distinguishes read-but-unconfirmed (?) from nothing-found (·). "Checkout"
        // is a title that exists and fails the meaningful-title check, so it reads as ?.
        expect(text).toContain('? Title');
        expect(text).toContain('re-run check_intent_readiness');
        expect(text).toContain('STOP and ask one targeted question before rewriting');
        expect(text).toContain('Do not replace the failing text with assumed requirements');
        // A failing constraints gate invites filling it from the current code; that closes
        // decisions nobody made (docs/INHERITED_CONSTRAINT_CHECK_DESIGN.md).
        expect(text).toContain('Do not fill constraints or edge cases from the current code alone');
    });

    it('renders the passing verdict', () => {
        const text = formatReadinessVerdict(computeReadinessVerdict(PASSING_SPEC), 'Checkout payment retry');
        expect(text).toContain('✓ Preflight passed for "Checkout payment retry". 6/6 checks. No open questions recorded. This doesn\'t check whether the plan is right.');
        expect(text).toContain('✓ Verification');
        expect(text).not.toContain('re-run');
    });
});

describe('formatReadinessFrontmatter', () => {
    it('renders a passing verdict as "passed 6/6"', () => {
        expect(formatReadinessFrontmatter(computeReadinessVerdict(PASSING_SPEC))).toBe('passed 6/6');
    });

    it('renders a fully failing verdict with every gate in display order', () => {
        expect(formatReadinessFrontmatter(computeReadinessVerdict(FAILING_DRAFT)))
            .toBe('failed 0/6 — blocking: title, objective, outcomes, constraints, edge-cases, verification');
    });

    it('names only the failing gates on a partial verdict', () => {
        const { verification, ...withoutVerification } = PASSING_SPEC;
        expect(formatReadinessFrontmatter(computeReadinessVerdict({ ...withoutVerification, edgeCases: [] })))
            .toBe('failed 4/6 — blocking: edge-cases, verification');
    });
});

describe('open product choices', () => {
    const OPEN_CHOICE = {
        id: 'seat-vs-flat', state: 'open',
        question: 'Should team billing be per seat or a flat tier?',
        recommendation: 'Per seat with monthly proration', alternative: 'Fixed tiers',
        reason: 'Matches how teams grow', cost: 'Proration logic on every seat change',
        reopenTrigger: 'A tier request from three or more teams',
        claims: [{ field: 'outcome', text: 'A team admin sees one invoice for all seats' }],
    };

    it('keeps the six checks passing while refusing the handoff', () => {
        const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [OPEN_CHOICE] } });
        expect(verdict.ready).toBe(true);
        expect(verdict.confirmedReady).toBe(true);
        expect(verdict.openProductChoices).toEqual(['Should team billing be per seat or a flat tier?']);
        expect(verdict.executionReady).toBe(false);
    });

    it('is executionReady once every choice is resolved, and with no context at all', () => {
        expect(computeReadinessVerdict(PASSING_SPEC).executionReady).toBe(true);
        expect(computeReadinessVerdict(PASSING_SPEC).openProductChoices).toEqual([]);
        for (const state of ['accepted', 'settled', 'excluded', 'delegated']) {
            const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [{ ...OPEN_CHOICE, state }] } });
            expect(verdict.executionReady, state).toBe(true);
        }
    });

    it('treats deferred ("leave undecided") as still open', () => {
        const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [{ ...OPEN_CHOICE, state: 'deferred' }] } });
        expect(verdict.executionReady).toBe(false);
    });

    it('treats a quarantined parent as unresolved without promoting its recommendation', () => {
        const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [{ ...OPEN_CHOICE, state: 'deferred', isQuarantined: true }] } });
        expect(verdict.openProductChoices).toEqual([OPEN_CHOICE.question]);
        expect(verdict.executionReady).toBe(false);
    });

    it('never lets a format failure become executionReady', () => {
        const verdict = computeReadinessVerdict({ ...FAILING_DRAFT, context: { briefChoices: [] } });
        expect(verdict.executionReady).toBe(false);
    });

    it('leads with the handoff block even when every field check passes', () => {
        const text = formatReadinessVerdict(computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [OPEN_CHOICE] } }), 'Team billing');
        const lines = text.split('\n');
        expect(lines[0]).toBe('⛔ NOT READY — 1 unresolved product choice requires human decisions. Do not implement.');
        expect(lines[1]).toBe('✓ Field checks passed for "Team billing". 6/6 checks.');
        // Mode-neutral: without a workspace the choices live in intent.md, not "in Pathmode", and there is
        // no proposal review (Fieldnote run 4, finding 2).
        expect(lines[2]).toBe('  ⛔ Should team billing be per seat or a flat tier?');
        expect(text).not.toContain('Preflight passed');
        expect(text).not.toContain('No open questions recorded');
        expect(text).toContain('an assumption, not a requirement');
        expect(text).toContain('A person answers or explicitly excludes each one before implementing.');
        expect(text).not.toMatch(/in Pathmode|proposal review/);
    });

    it('keeps the decision stop first when field checks also fail', () => {
        const verdict = computeReadinessVerdict({ ...FAILING_DRAFT, context: { briefChoices: [OPEN_CHOICE, { ...OPEN_CHOICE, id: 'second' }] } });
        const text = formatReadinessVerdict(verdict);
        expect(text.split('\n')[0]).toBe('⛔ NOT READY — 2 unresolved product choices require human decisions. Do not implement.');
        expect(text).toContain('✗ Preflight failed');
        expect(text.split('\n').filter(line => line.startsWith('  ✗ ')).map(line => line.slice(4))).toEqual(verdict.failingBlockers);
    });

    it('never labels waived field checks ready while a product choice is unresolved', () => {
        const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [OPEN_CHOICE] } });
        verdict.signals.objective = false;
        verdict.detail.objective = { state: 'not_applicable', reason: 'Pure refactor', confirmedBy: 'human' };
        const text = formatReadinessVerdict(verdict);
        expect(text.split('\n')[0]).toContain('NOT READY');
        expect(text).toContain('Field checks with exceptions');
        expect(text).not.toContain('Passed with exceptions');
    });

    it('says what a pass with a waived check leaves out', () => {
        const verdict = computeReadinessVerdict(PASSING_SPEC);
        verdict.signals.objective = false;
        verdict.detail.objective = { state: 'not_applicable', reason: 'Pure refactor', confirmedBy: 'human' };
        expect(formatReadinessVerdict(verdict).split('\n')[0]).toBe('✓ Passed with exceptions. 5 passed, 1 waived. This doesn\'t check whether the plan is right.');
    });

    it('assigns claim wording to the agent without asking the person to write measurements', () => {
        const text = formatReadinessVerdict(computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [{
            ...OPEN_CHOICE, claims: [{ field: 'outcome', text: 'Users are happier' }],
        }] } }));
        expect(text).toContain('the preflight cannot read as measurable: "Users are happier"');
        expect(text).toContain("The agent must translate the person's answer");
        expect(text).toContain('without changing its meaning or inventing a threshold');
        expect(text).not.toContain('answer it with a measurable outcome');
    });

    it('stamps the block into the frontmatter without touching the score', () => {
        expect(formatReadinessFrontmatter(computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [OPEN_CHOICE] } })))
            .toBe('passed 6/6 — blocked by 1 unresolved product choice');
        expect(formatReadinessFrontmatter(computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [OPEN_CHOICE, { ...OPEN_CHOICE, id: 'subs', question: 'Individual subscriptions?' }] } })))
            .toBe('passed 6/6 — blocked by 2 unresolved product choices');
    });

    it('blocks malformed choice records rather than silently authorizing them', () => {
        const verdict = computeReadinessVerdict({ ...PASSING_SPEC, context: { briefChoices: [{ ...OPEN_CHOICE, claims: [] }, { question: 'alone' }, 'text'] } });
        expect(verdict.openProductChoices).toHaveLength(3);
        expect(verdict.executionReady).toBe(false);
    });
});

/**
 * Implementation context is advisory, exactly like `currentState`.
 *
 * It exists so the implementing agent does not rediscover the codebase, not to raise or lower the
 * bar for readiness. The six gates are calibrated against a 175-item corpus, and quietly letting a
 * seventh input move the verdict would decalibrate them. Today readiness.ts never reads the field;
 * this test is what keeps that true when someone reaches for an easy signal.
 */
describe('implementation context never moves the verdict', () => {
    const CONTEXT = [
        '### Relevant areas',
        '- `lib/payments/client.ts` — no idempotency key today',
        '### Risks',
        '- The retry path is shared with refunds',
    ].join('\n');

    it('leaves a failing draft exactly as failing', () => {
        const without = computeReadinessVerdict(FAILING_DRAFT as any);
        const with_ = computeReadinessVerdict({ ...FAILING_DRAFT, implementationContextText: CONTEXT } as any);
        expect(with_.ready).toBe(without.ready);
        expect(with_.blockers).toEqual(without.blockers);
    });

    it('leaves a passing spec exactly as passing', () => {
        const without = computeReadinessVerdict(PASSING_SPEC as any);
        const with_ = computeReadinessVerdict({ ...PASSING_SPEC, implementationContextText: CONTEXT } as any);
        expect(with_.ready).toBe(without.ready);
        expect(with_.blockers).toEqual(without.blockers);
    });

    /**
     * The verdict an agent reads on first run. Before this, an objective naming an actor and a
     * problem in words outside the fixed vocabulary was answered with "name the actor", which an
     * audit of 80 real specs measured as the majority of these failures
     * (docs/research/openspec-corpus-audit.md).
     */
    it('quotes back what it read when a dimension is unconfirmed, and does not when it is absent', () => {
        const text = formatReadinessVerdict(computeReadinessVerdict({
            title: 'Bound the missing-key fallback',
            objective: 'A requested key that is missing both locally and remotely can currently trigger one /flags request on every evaluation call, so deleted flags scale billed remote evaluation traffic with application traffic.',
            outcomes: [],
            constraints: [],
            edgeCases: [],
            verification: {},
        }), 'Bound the missing-key fallback');

        // Blocker lines stay byte-identical; the quote-back is an extra indented line.
        expect(text).toContain('✗ Objective is too vague');
        expect(text).toContain('could not confirm an affected actor and a concrete problem');
        expect(text).toContain('A requested key that is missing both locally and remotely');
        // The quote is truncated to keep the verdict block readable; the full text stays in
        // verdict.detail for any caller that wants it.
        expect(text).toContain('…');
        expect(text).not.toContain('billed remote evaluation traffic');

        // Genuinely empty dimensions keep the plain blocker with no quote-back: nothing was read,
        // so the original copy is fair and inventing a hint there would be noise.
        const constraintLine = text.split('\n').findIndex(l => l.includes('No hard constraint'));
        expect(constraintLine).toBeGreaterThan(-1);
        expect(text.split('\n')[constraintLine + 1]).not.toContain('↳');
    });

    it('keeps every failing blocker, in order, when quote-backs are interleaved', () => {
        const verdict = computeReadinessVerdict({
            title: 'Bound the fallback',
            objective: 'Operators cannot see which syncs failed overnight, so they reconcile by hand.',
            outcomes: ['it works better'],
            constraints: [],
            edgeCases: [],
            verification: {},
        });
        const text = formatReadinessVerdict(verdict);
        // Rewriting the loop must not drop or reorder blockers relative to failingBlockers.
        const emitted = text.split('\n').filter(l => l.startsWith('  ✗ ')).map(l => l.slice(4));
        expect(emitted).toEqual(verdict.failingBlockers);
    });
});

describe('confirmations', () => {
    const OBJ = 'A requested key missing both locally and remotely triggers a /flags request on every evaluation call, so deleted flags scale billed remote traffic with application traffic.';
    const base = { title: 'Bound the fallback', objective: OBJ, outcomes: [], constraints: [], edgeCases: [], verification: {} };
    const anchor = () => fieldDigest(OBJ);

    it('flips unconfirmed to pass when the anchor matches the current field', () => {
        const v = computeReadinessVerdict({ ...base, confirmations: [{
            dimension: 'objective', kind: 'confirmed', by: 'agent',
            actor: 'SDK customers', problem: 'billed traffic scales with application traffic',
            anchor: anchor(),
        }] });
        expect(v.detail.objective.state).toBe('pass');
        // The lexical signal is untouched: what was earned stays distinguishable from what was vouched for.
        expect(v.signals.objective).toBe(false);
        expect(v.rejectedConfirmations).toEqual([]);
    });

    it('dies when the field is edited after confirmation', () => {
        const v = computeReadinessVerdict({ ...base, objective: `${OBJ} Also, we renamed the module.`,
            confirmations: [{ dimension: 'objective', kind: 'confirmed', by: 'agent',
                actor: 'SDK customers', problem: 'billed traffic', anchor: anchor() }] });
        expect(v.detail.objective.state).toBe('unconfirmed');
        expect(v.rejectedConfirmations).toEqual([{ code: 'stale', dimension: 'objective' }]);
    });

    it('survives reformatting that is not a reword', () => {
        // Bolding a word and collapsing whitespace is formatting, not a change to the claim.
        const reformatted = OBJ.replace('billed remote traffic', '**billed remote traffic**').replace(', so', ',  so');
        const v = computeReadinessVerdict({ ...base, objective: reformatted,
            confirmations: [{ dimension: 'objective', kind: 'confirmed', by: 'agent',
                actor: 'SDK customers', problem: 'billed traffic', anchor: anchor() }] });
        expect(v.detail.objective.state).toBe('pass');
    });

    it('refuses an agent waiver and accepts a human one', () => {
        const waiver = (by: string) => computeReadinessVerdict({ ...base, objective: '',
            confirmations: [{ dimension: 'objective', kind: 'waived', by,
                reason: 'internal refactor of the sync scheduler, no user-visible behavior change',
                anchor: fieldDigest('') }] });
        expect(waiver('agent').rejectedConfirmations).toEqual([{ code: 'waiver-requires-human', dimension: 'objective' }]);
        expect(waiver('agent').detail.objective.state).toBe('absent');
        expect(waiver('human').detail.objective.state).toBe('not_applicable');
    });

    it('refuses to confirm a dimension it read nothing for', () => {
        const v = computeReadinessVerdict({ ...base, objective: '', confirmations: [{
            dimension: 'objective', kind: 'confirmed', by: 'agent',
            actor: 'users', problem: 'it is bad', anchor: fieldDigest(''),
        }] });
        expect(v.rejectedConfirmations).toEqual([{ code: 'nothing-to-confirm', dimension: 'objective' }]);
        expect(v.detail.objective.state).toBe('absent');
    });

    it('cannot confirm or waive goal or verification at all', () => {
        const v = computeReadinessVerdict({ ...base, confirmations: [
            { dimension: 'verification', kind: 'waived', by: 'human', reason: 'no tests needed', anchor: fieldDigest('') },
            { dimension: 'goal', kind: 'confirmed', by: 'human', actor: 'x', problem: 'y', anchor: fieldDigest('Bound the fallback') },
        ] });
        expect(v.rejectedConfirmations.map(r => r.code)).toEqual(['unknown-dimension', 'unknown-dimension']);
        expect(v.detail.verification.state).toBe('absent');
    });

    it('rejects a bare yes with no named actor or problem', () => {
        const v = computeReadinessVerdict({ ...base, confirmations: [
            { dimension: 'objective', kind: 'confirmed', by: 'agent', anchor: anchor() },
        ] });
        expect(v.rejectedConfirmations).toEqual([{ code: 'malformed', dimension: 'objective' }]);
    });

    it('keeps a waived dimension out of the earned verdict but lets the spec be ready with exceptions', () => {
        const full = {
            title: 'Rename the sync scheduler',
            objective: 'Operators cannot follow the scheduler code because three modules share one name.',
            outcomes: [], constraints: ['must not change behavior'],
            edgeCases: [{ scenario: 'a job is mid-flight', expectedBehavior: 'it completes on the old path' }],
            verification: { checks: [{ description: 'run npm test, all green' }] },
            confirmations: [
                { dimension: 'outcomes', kind: 'waived', by: 'human', reason: 'pure refactor, no user-visible change', anchor: fieldDigest('') },
                { dimension: 'objective', kind: 'confirmed', by: 'human', actor: 'operators', problem: 'cannot follow the code', anchor: fieldDigest('Operators cannot follow the scheduler code because three modules share one name.') },
            ],
        };
        const v = computeReadinessVerdict(full);
        expect(v.detail.outcomes.state).toBe('not_applicable');
        expect(v.confirmedReady).toBe(true);
        // `ready` remains the pure lexical verdict, so nothing here launders a waiver into a pass.
        expect(v.ready).toBe(false);
    });
});

describe('what the keyless surfaces say a workspace adds', () => {
    // The hosted product is three jobs: private evidence, attributed review, cross-repository
    // staleness. "Collaboration" and "governance" are the words the strategy retires.
    it('the compile-intent prompt names the three jobs and neither retired word', async () => {
        const { getCompileIntentPrompt } = await import('./intent-compiler');
        const prompt = getCompileIntentPrompt();
        expect(prompt).toContain('keep the evidence behind this intent private');
        expect(prompt).not.toMatch(/team collaboration|governance/i);
    });
});
