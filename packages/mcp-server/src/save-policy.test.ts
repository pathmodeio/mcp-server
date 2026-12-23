/**
 * Guards the `intent_save` decision rules. The original handler minted a fresh
 * `intent_${Date.now()}` id on every call and wrote unconditionally, so saving twice in one
 * conversation destroyed the first spec and reset its version and status.
 */

import { describe, it, expect } from 'vitest';
import { decideSave, unquoteId } from './save-policy';
import type { LocalIntentMeta } from './local-reader';

const mintId = () => 'intent_minted';
const meta = (over: Partial<LocalIntentMeta> = {}): LocalIntentMeta => ({
    id: 'intent_existing',
    version: 3,
    status: 'approved',
    created: '2026-01-01T00:00:00.000Z',
    ...over,
});

describe('decideSave', () => {
    it('creates at version 1 when no file exists', () => {
        const d = decideSave({ existing: null, mintId });
        expect(d).toMatchObject({ action: 'create', id: 'intent_minted', version: 1, status: 'draft' });
    });

    it('honours an incoming id on a first save instead of minting one', () => {
        const d = decideSave({ existing: null, incomingId: 'intent_from_caller', mintId });
        expect(d.action).toBe('create');
        expect(d.id).toBe('intent_from_caller');
    });

    it('updates in place when the id matches: bumps version, preserves status and created', () => {
        const d = decideSave({ existing: meta(), incomingId: 'intent_existing', mintId });
        expect(d).toMatchObject({
            action: 'update',
            id: 'intent_existing',
            version: 4,
            status: 'approved',
            created: '2026-01-01T00:00:00.000Z',
        });
    });

    // The common conversational flow: the agent saves, refines the spec, saves again holding an
    // object that never carried an id. That must update, not refuse and not reset.
    it('treats a re-save with no id as the same intent', () => {
        const d = decideSave({ existing: meta(), mintId });
        expect(d).toMatchObject({ action: 'update', id: 'intent_existing', version: 4, status: 'approved' });
    });

    it('refuses a different intent rather than clobbering it', () => {
        const d = decideSave({ existing: meta(), incomingId: 'intent_other', mintId });
        expect(d.action).toBe('refuse');
    });

    it('replaces a different intent only when overwrite is explicit, and does not inherit its lifecycle', () => {
        const d = decideSave({ existing: meta(), incomingId: 'intent_other', overwrite: true, mintId });
        expect(d).toMatchObject({ action: 'create', id: 'intent_other', version: 1, status: 'draft' });
        expect(d.created).toBeUndefined();
    });

    // Frontmatter writes `id: "intent_123"`. An agent reading intent.md as text rather than parsed
    // YAML hands the quotes back; comparing raw refused a legitimate update and printed an error
    // naming two identical-looking ids.
    it('tolerates a quoted id copied out of raw frontmatter', () => {
        for (const quoted of ['"intent_existing"', "'intent_existing'", '  "intent_existing"  ']) {
            const d = decideSave({ existing: meta(), incomingId: quoted, mintId });
            expect(d, quoted).toMatchObject({ action: 'update', id: 'intent_existing', version: 4 });
        }
    });

    it('still refuses a quoted id that genuinely differs', () => {
        expect(decideSave({ existing: meta(), incomingId: '"intent_other"', mintId }).action).toBe('refuse');
    });

    it('recovers from a file whose frontmatter has no id', () => {
        const d = decideSave({ existing: meta({ id: null }), incomingId: 'intent_named', mintId });
        // An unidentified file is not evidence of a different intent, but it is not a match either;
        // refusing keeps the safe default and tells the user to pass overwrite.
        expect(d.action).toBe('refuse');
        expect(decideSave({ existing: meta({ id: null }), mintId }).action).toBe('update');
    });
});

describe('unquoteId', () => {
    it('strips only one layer of matching quotes', () => {
        expect(unquoteId('"a"')).toBe('a');
        expect(unquoteId("'a'")).toBe('a');
        expect(unquoteId('""a""')).toBe('"a"');
    });

    it('leaves unmatched or absent quotes alone', () => {
        expect(unquoteId('"a')).toBe('"a');
        expect(unquoteId("a'")).toBe("a'");
        expect(unquoteId('plain')).toBe('plain');
    });

    it('handles empty and missing input', () => {
        expect(unquoteId(undefined)).toBe('');
        expect(unquoteId('   ')).toBe('');
        expect(unquoteId('""')).toBe('');
    });
});
