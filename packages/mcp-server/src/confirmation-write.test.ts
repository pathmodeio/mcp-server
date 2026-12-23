import { describe, it, expect } from 'vitest';
import { writeConfirmationRecord, renderConfirmationsSection } from './intent-compiler';

/**
 * The read-modify-write guard on `## Confirmations`.
 *
 * These exist because the smoke suite CANNOT reach the defect they cover. The original bug needed
 * a write landing between the handler's parse and its write, and driving the built server over
 * stdio gives no way to open that window. The first version of the smoke check passed against the
 * broken code, which is the whole reason this file exists: injected `read`/`write` let a test
 * return different bytes on successive calls and reproduce the interleaving directly.
 */
const ANCHOR = 'aaaaaaaaaaaaaaaa';
const RECORD = {
    dimension: 'objective', kind: 'confirmed', by: 'agent',
    actor: 'operators', problem: 'cold starts look like failures', anchor: ANCHOR,
};
const OTHER = {
    dimension: 'outcomes', kind: 'confirmed', by: 'agent',
    outcome: 'written by someone else', observable: 'must survive', anchor: 'bbbbbbbbbbbbbbbb',
};

const doc = (records: Record<string, unknown>[] = []) =>
    `# Spec\n\n## Objective\n\nSomething worth confirming\n${records.length ? `\n${renderConfirmationsSection(records)}\n` : ''}`;

/**
 * A minimal stand-in for the real parser: header line, then its `- key: value` fields. It must
 * carry the VALUES through, not just the dimensions. An earlier version returned placeholder
 * fields, so the round trip re-rendered every record with invented text and the assertion below
 * failed for a reason that had nothing to do with the guard.
 */
const confirmationsOf = (raw: string): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    let current: Record<string, unknown> | null = null;
    for (const line of raw.split('\n')) {
        const h = line.trim().match(/^\*\*(objective|outcomes)\*\*\s*[—–-]\s*(confirmed|waived)\s+by\s+(agent|human)\s*$/i);
        if (h) { current = { dimension: h[1].toLowerCase(), kind: h[2].toLowerCase(), by: h[3].toLowerCase() }; out.push(current); continue; }
        const f = line.match(/^\s*[-*]\s+(actor|problem|outcome|observable|reason|anchor|at)\s*:\s*(.+)$/i);
        if (f && current) current[f[1].toLowerCase()] = f[2].trim();
    }
    return out;
};

function harness(reads: string[]) {
    let i = 0;
    const written: string[] = [];
    return {
        written,
        readCount: () => i,
        opts: {
            read: () => reads[Math.min(i++, reads.length - 1)],
            write: (c: string) => { written.push(c); },
            dimension: 'objective',
            record: RECORD,
            anchor: ANCHOR,
            anchorOf: () => ANCHOR,
            confirmationsOf,
        },
    };
}

describe('writeConfirmationRecord', () => {
    it('writes when the file holds still', () => {
        const clean = doc();
        const h = harness([clean, clean]);
        const res = writeConfirmationRecord(h.opts);

        expect(res.ok).toBe(true);
        expect(h.written).toHaveLength(1);
        expect(h.written[0]).toContain('actor: operators');
    });

    it('keeps a record another writer added between the parse and the write', () => {
        // THE ORIGINAL DEFECT. Read 1 sees an empty file, so a handler that built its list then
        // would splice `[objective]` over bytes that had since gained an outcomes record. Read 2
        // sees that record, so the guard restarts and the rebuilt list carries both.
        const before = doc();
        const after = doc([OTHER]);
        const h = harness([before, after, after, after]);

        const res = writeConfirmationRecord(h.opts);

        expect(res.ok).toBe(true);
        expect(h.written).toHaveLength(1);
        expect(h.written[0]).toContain('written by someone else');
        expect(h.written[0]).toContain('actor: operators');
    });

    it('refuses rather than writing into a section the reader will not read', () => {
        const twoSections = `${doc([OTHER])}\n## Confirmations\n\n**outcomes** - confirmed by agent\n- outcome: the one the reader prefers\n- observable: second\n- anchor: cccccccccccccccc\n`;
        const h = harness([twoSections, twoSections]);

        const res = writeConfirmationRecord(h.opts);

        expect(res).toEqual({ ok: false, code: 'DUPLICATE_SECTION' });
        expect(h.written).toHaveLength(0);
    });

    it('refuses when the confirmed text was edited underneath it', () => {
        const clean = doc();
        const h = harness([clean, clean]);
        const res = writeConfirmationRecord({ ...h.opts, anchorOf: () => 'something-else' });

        expect(res).toEqual({ ok: false, code: 'FIELD_CHANGED' });
        expect(h.written).toHaveLength(0);
    });

    it('gives up after one retry rather than looping on a file being written continuously', () => {
        // Every read differs from the last, so the guard never gets a stable pair.
        let n = 0;
        const written: string[] = [];
        const res = writeConfirmationRecord({
            read: () => `${doc()}\n<!-- ${n++} -->`,
            write: (c) => { written.push(c); },
            dimension: 'objective', record: RECORD, anchor: ANCHOR,
            anchorOf: () => ANCHOR, confirmationsOf,
        });

        expect(res).toEqual({ ok: false, code: 'FILE_CHANGED' });
        expect(written).toHaveLength(0);
    });
});
