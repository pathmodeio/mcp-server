/**
 * The grader rubric must not be written by the party it grades.
 *
 * `formatOutcomeRubric` produces two halves: a Writer Description the implementing agent reads, and
 * a Grader Rubric an independent grader reads. Implementation-context `risks` become must-handle
 * criteria in that rubric (absence is a FAIL) and `verificationSuggestions` become checks the grader
 * runs. That is sound when our own analyzer wrote them. It stops being sound the moment an agent can
 * POST its own implementation context: the agent under judgment would be drafting its own rubric,
 * free to file a risk it has already handled and omit the one it has not.
 *
 * So agent-supplied context informs the writer half and is excluded from the grader half until a
 * human promotes it.
 */

import { describe, it, expect } from 'vitest';
import { formatOutcomeRubric, IntentFields } from './intent-compiler';

const RISK = 'Token reuse if expiry is not enforced';
const SUGGESTION = 'Add an e2e test for the reset link flow';

function spec(ic: IntentFields['implementationContext']): IntentFields {
    return {
        title: 'Add password reset',
        objective: 'Let users recover access without contacting support.',
        outcomes: ['Users can reset their password from the login screen'],
        implementationContext: ic,
    };
}

const BODY = {
    relevantAreas: [{ path: 'src/auth/reset.ts', reason: 'holds the reset-token flow' }],
    currentBehavior: 'Reset is admin-only via a CLI script.',
    risks: [RISK],
    verificationSuggestions: [SUGGESTION],
};

/** The two halves, split on the `# ` headings rather than the words, which also appear in the
 *  how-to preamble that tells you which field each half goes into. */
function halves(doc: string): { writer: string; grader: string } {
    const w = doc.indexOf('# Writer Description');
    const g = doc.indexOf('# Grader Rubric');
    expect(w).toBeGreaterThan(-1);
    expect(g).toBeGreaterThan(w);
    return { writer: doc.slice(w, g), grader: doc.slice(g) };
}

function graderHalf(doc: string): string {
    return halves(doc).grader;
}

describe('grader rubric provenance guard', () => {
    it('binds analyzer risks and suggestions as grading criteria', () => {
        const grader = graderHalf(formatOutcomeRubric(spec({ ...BODY, source: 'analyzer' })));
        expect(grader).toContain(RISK);
        expect(grader).toContain(SUGGESTION);
    });

    it('treats context with no source as analyzer output, so existing rows keep working', () => {
        const grader = graderHalf(formatOutcomeRubric(spec(BODY)));
        expect(grader).toContain(RISK);
        expect(grader).toContain(SUGGESTION);
    });

    it('refuses to let unpromoted agent-supplied context set grading criteria', () => {
        const grader = graderHalf(formatOutcomeRubric(spec({ ...BODY, source: 'agent' })));
        expect(grader).not.toContain(RISK);
        expect(grader).not.toContain(SUGGESTION);
    });

    it('binds agent-supplied context once a human has promoted it', () => {
        const grader = graderHalf(formatOutcomeRubric(
            spec({ ...BODY, source: 'agent', promotedAt: '2026-08-26T12:00:00.000Z' }),
        ));
        expect(grader).toContain(RISK);
        expect(grader).toContain(SUGGESTION);
    });

    it('binds once promoted and stops binding again when the promotion is withdrawn', () => {
        // The full round trip the promotion control drives. Withdrawal matters as much as promotion:
        // a reviewer who accepted context and then found it wrong must be able to take it back, or
        // the only safe answer becomes never accepting anything.
        const promoted = graderHalf(formatOutcomeRubric(
            spec({ ...BODY, source: 'agent', promotedAt: '2026-08-26T12:00:00.000Z' }),
        ));
        expect(promoted).toContain(RISK);

        const withdrawn = graderHalf(formatOutcomeRubric(spec({ ...BODY, source: 'agent' })));
        expect(withdrawn).not.toContain(RISK);
    });

    it('still hands unpromoted agent context to the implementing agent as prose', () => {
        // Excluded from grading is not the same as discarded. The whole point of gathering it is that
        // the next agent does not rediscover the codebase.
        const { writer } = halves(formatOutcomeRubric(spec({ ...BODY, source: 'agent' })));
        expect(writer).toContain('src/auth/reset.ts');
    });
});
