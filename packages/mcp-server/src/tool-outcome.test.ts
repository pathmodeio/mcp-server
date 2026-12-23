import { describe, expect, it } from 'vitest';
import { attributeToRepoDir, attributedRepoDir, classifyToolResult, refusal } from './tool-outcome';

describe('refusal', () => {
    it('hands the agent the same isError result a refusal always returned', () => {
        expect(refusal('repo_unresolved', 'Pass intentId or spec explicitly.')).toEqual({
            content: [{ type: 'text', text: 'Pass intentId or spec explicitly.' }],
            isError: true,
        });
    });
});

describe('classifyToolResult', () => {
    it('records a designed refusal as refused, with its kind', () => {
        expect(classifyToolResult(refusal('ambiguous_roots', 'x'))).toEqual({ outcome: 'refused', refusal: 'ambiguous_roots' });
        expect(classifyToolResult(refusal('ambiguous_intent_files', 'x'))).toEqual({ outcome: 'refused', refusal: 'ambiguous_intent_files' });
    });

    it('keeps an ordinary isError result an error', () => {
        expect(classifyToolResult({ content: [{ type: 'text', text: 'boom' }], isError: true })).toEqual({ outcome: 'error' });
    });

    it('does not reclassify an error for looking exactly like a refusal', () => {
        const copy = { ...refusal('no_repo_intent', 'x') };
        expect(classifyToolResult(copy)).toEqual({ outcome: 'error' });
    });

    it('treats anything without isError as ok', () => {
        expect(classifyToolResult({ content: [] })).toEqual({ outcome: 'ok' });
        expect(classifyToolResult(undefined)).toEqual({ outcome: 'ok' });
        expect(classifyToolResult(null)).toEqual({ outcome: 'ok' });
    });
});

describe('attributeToRepoDir', () => {
    it('returns the same result, unchanged for the agent, carrying the named directory', () => {
        const result = { content: [{ type: 'text', text: 'verdict' }] };
        expect(attributeToRepoDir(result, '/work/app')).toBe(result);
        expect(result).toEqual({ content: [{ type: 'text', text: 'verdict' }] });
        expect(attributedRepoDir(result)).toBe('/work/app');
    });

    it('does not carry over to a copy, so no result is attributed by resembling one', () => {
        const result = attributeToRepoDir({ content: [] }, '/work/app');
        expect(attributedRepoDir({ ...result })).toBeUndefined();
    });

    it('leaves an attributed refusal classified as a refusal', () => {
        const result = attributeToRepoDir(refusal('no_repo_intent', 'x'), '/work/app');
        expect(classifyToolResult(result)).toEqual({ outcome: 'refused', refusal: 'no_repo_intent' });
        expect(attributedRepoDir(result)).toBe('/work/app');
    });

    it('reports nothing for results that were never attributed', () => {
        expect(attributedRepoDir({ content: [] })).toBeUndefined();
        expect(attributedRepoDir(undefined)).toBeUndefined();
        expect(attributedRepoDir(null)).toBeUndefined();
    });
});
