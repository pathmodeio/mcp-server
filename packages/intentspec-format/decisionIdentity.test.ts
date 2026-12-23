/**
 * Regression: re-saving a spec duplicated its entire decision log.
 *
 * `intent_save` pushes the whole local decision list on every save, because the file is the source
 * and carries all of them. The endpoint minted a fresh UUID per POST, so save → tweak a word → save
 * appended every decision again. A few rounds of ordinary refinement and the audit trail is mostly
 * copies; a few more and it hits the 100-entry cap, after which real appends vanish silently.
 */

import { describe, it, expect } from 'vitest';
import { appendDecisions, decisionKey, findMatchingDecision } from './decisionIdentity';

const D = { id: 'a', choice: 'Use provider idempotency keys', reason: 'Survives a lost response', ruledOut: 'Client-side dedupe' };

describe('decision identity', () => {
    it('matches the same decision posted again', () => {
        expect(findMatchingDecision([D], { ...D, id: undefined })).toBe(D);
    });

    it('matches through reflowed whitespace and case, which a re-save can change', () => {
        expect(findMatchingDecision([D], {
            choice: 'use provider   idempotency keys',
            reason: 'Survives a lost   response',
            ruledOut: 'client-side dedupe',
        })).toBe(D);
    });

    it('does NOT match a genuinely different choice', () => {
        expect(findMatchingDecision([D], { ...D, choice: 'Poll for status' })).toBeUndefined();
    });

    it('does NOT match when the reasoning changed, because that is a different call', () => {
        expect(findMatchingDecision([D], { ...D, reason: 'Because the vendor recommended it' })).toBeUndefined();
    });

    it('treats a decision that gained a ruled-out alternative as different', () => {
        const withoutAlt = { choice: 'Poll for status', reason: 'No webhooks in staging' };
        expect(findMatchingDecision([withoutAlt], { ...withoutAlt, ruledOut: 'Webhooks' })).toBeUndefined();
    });

    it('ignores reopenTrigger and evidence, which enrich a decision rather than replace it', () => {
        const enriched = { ...D, id: undefined, reopenTrigger: 'The provider ships webhooks', evidenceIds: ['e1'] } as any;
        expect(findMatchingDecision([D], enriched)).toBe(D);
    });

    it('survives a full re-push: every decision already present matches itself', () => {
        const stored = [D, { id: 'b', choice: 'Poll for status', reason: 'Webhooks are not available in staging' }];
        for (const d of stored) {
            expect(findMatchingDecision(stored, { ...d, id: undefined })).toBeDefined();
        }
    });

    it('keys empty and missing fields the same way, so a partial decision cannot alias another', () => {
        expect(decisionKey({ choice: 'x', reason: 'y' })).toBe(decisionKey({ choice: 'x', reason: 'y', ruledOut: '' }));
        expect(decisionKey({ choice: 'x', reason: 'y' })).not.toBe(decisionKey({ choice: 'x', reason: 'y', ruledOut: 'z' }));
    });
});

describe('appendDecisions (the log a connected save leaves behind)', () => {
    const B = { choice: 'Poll for status', reason: 'Webhooks are not available in staging' };

    it('keeps every existing decision when nothing is appended', () => {
        expect(appendDecisions([D, B], [])).toEqual([D, B]);
    });

    it('appends a new decision after the existing log, in the order the endpoint would', () => {
        const C = { choice: 'Cap retries at three', reason: 'Bounded provider load' };
        expect(appendDecisions([D], [B, C])).toEqual([D, B, C]);
    });

    it('never removes a decision the incoming list left out', () => {
        expect(appendDecisions([D, B], [{ ...B }])).toEqual([D, B]);
    });

    it('keeps the stored copy of a re-posted decision, so its id and reopen trigger survive', () => {
        const stored = { ...D, reopenTrigger: 'The provider ships webhooks' };
        const [kept] = appendDecisions([stored], [{ choice: 'use provider idempotency keys', reason: 'Survives a lost response', ruledOut: 'Client-side dedupe' }]);
        expect(kept).toBe(stored);
    });

    it('dedupes within the incoming list too, as sequential posts do', () => {
        expect(appendDecisions([], [B, { ...B }])).toEqual([B]);
    });
});
