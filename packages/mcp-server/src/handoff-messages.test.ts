import { describe, expect, it } from 'vitest';
import { browserTabHandoff, handoffMessages } from './handoff-messages';

const proposal = {
    id: 'access', question: 'When does access end?', state: 'open',
    recommendation: 'After the paid period.', alternative: 'Immediately.',
    reason: 'quoted evidence', cost: 'internal cost', reopenTrigger: 'a new promise',
    claims: [{ field: 'outcome', text: 'A raw claim' }],
};

describe('paste-ready question messages', () => {
    it('prints one message per open choice with only the choice wording and its own link', () => {
        expect(handoffMessages('https://pathmode.io/intent/hosted?from=review', {
            originalRequest: 'Original request',
            briefChoices: [
                proposal,
                { kind: 'question', id: 'refund', state: 'open', question: 'Should we offer a refund?' },
                { ...proposal, id: 'accepted', state: 'accepted' },
                { ...proposal, id: 'quarantined', isQuarantined: true },
                { ...proposal, id: 'invalid<id>' },
            ],
        })).toEqual([
            'When does access end?\nSuggested: After the paid period.\nAlternative: Immediately.\nAnswer this question: https://pathmode.io/intent/hosted?from=review&question=access',
            'Should we offer a refund?\nAnswer this question: https://pathmode.io/intent/hosted?from=review&question=refund',
        ]);
    });
});

describe('browser tab handoff', () => {
    it('sends the person to the tab, and marks the fallback pages as theirs', () => {
        const text = browserTabHandoff('https://pathmode.io/intent/hosted', { briefChoices: [proposal] }).join('\n');
        expect(text).toMatch(/^The question is open in the browser tab where the person approved the connection\./);
        expect(text).toContain('select Create link for a teammate, and send the message it shows');
        expect(text).toContain('for the person, not the colleague:\n- When does access end? https://pathmode.io/intent/hosted?question=access');
        expect(text).not.toContain('Suggested:');
        expect(browserTabHandoff('https://pathmode.io/intent/hosted', { briefChoices: [proposal, { ...proposal, id: 'refund' }] })[0]).toMatch(/^The 2 questions are open/);
    });

    it('says nothing when no question is open', () => {
        expect(browserTabHandoff('https://pathmode.io/intent/hosted', { briefChoices: [{ ...proposal, state: 'accepted' }] })).toEqual([]);
        expect(browserTabHandoff('https://pathmode.io/intent/hosted', undefined)).toEqual([]);
    });
});
