/**
 * The second change in an adopted repository (staging run, 2026-10-20): the connected intent.md
 * could not become a local draft, and the API refuses a connected create with open choices, so
 * the next proposal had no path. The rule under test: a local draft replaces a connected file only
 * as a different intent, the previous file is kept byte for byte before anything is written, and
 * the same intent still cannot be detached.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalIntentMeta } from './local-reader';
import { finishedIntentLine, newProposalRepair, retainedLine, retirePreviousIntent, RETIRED_DIR, startsNewProposal } from './new-proposal';

const connected: LocalIntentMeta = { id: 'aaaaaaaa-0000-4000-8000-000000000001', version: 3, status: 'shipped', specVersion: 'spec-v3' };
const local: LocalIntentMeta = { id: 'bbbbbbbb-0000-4000-8000-000000000002', version: 1, status: 'draft' };

describe('startsNewProposal', () => {
    it('is an explicit local overwrite of a connected file by a different intent', () => {
        expect(startsNewProposal({ existing: connected, overwrite: true, localDraft: true })).toBe(true);
        expect(startsNewProposal({ existing: connected, overwrite: true, localDraft: true, incomingId: 'cccccccc-0000-4000-8000-000000000003' })).toBe(true);
    });

    it('never detaches the same intent, quoted id included', () => {
        expect(startsNewProposal({ existing: connected, overwrite: true, localDraft: true, incomingId: connected.id! })).toBe(false);
        expect(startsNewProposal({ existing: connected, overwrite: true, localDraft: true, incomingId: `"${connected.id}"` })).toBe(false);
    });

    it.each([
        ` ${connected.id} `,
        `\t${connected.id}\n`,
        `" ${connected.id} "`,
        ` ' ${connected.id} ' `,
    ])('refuses the same intent after normalizing whitespace and quotes: %j', incomingId => {
        expect(startsNewProposal({ existing: connected, overwrite: true, localDraft: true, incomingId })).toBe(false);
    });

    it('needs both flags and a connected file', () => {
        expect(startsNewProposal({ existing: connected, localDraft: true })).toBe(false);
        expect(startsNewProposal({ existing: connected, overwrite: true })).toBe(false);
        expect(startsNewProposal({ existing: local, overwrite: true, localDraft: true })).toBe(false);
        expect(startsNewProposal({ existing: null, overwrite: true, localDraft: true })).toBe(false);
    });
});

describe('retirePreviousIntent', () => {
    const dirs: string[] = [];
    afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
    const repo = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-retire-')); dirs.push(dir); return dir; };
    const content = `---\nid: "${connected.id}"\nspecVersion: "spec-v3"\nauthorization: authorized\nrepoBodyRevision: "abc"\n---\n# Shipped change\n`;

    it('keeps the file byte for byte, cloud identity included, under .pathmode/retired', () => {
        const dir = repo();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, content);
        const kept = retirePreviousIntent(file, connected);
        expect(kept).toBe(path.join(dir, RETIRED_DIR, `intent-${connected.id}.md`));
        expect(fs.readFileSync(kept, 'utf8')).toBe(content);
        expect(fs.readFileSync(file, 'utf8')).toBe(content);
        expect(retainedLine(kept, connected, file)).toContain(`The previous connected intent.md (${connected.id}, status shipped) is retained with its cloud identity at ${path.join(RETIRED_DIR, `intent-${connected.id}.md`)}`);
        expect(retainedLine(kept, connected, file)).toContain('its workspace record is untouched');
    });

    // Security audit 2026-11-13, finding M4: the retained file name came from the frontmatter id.
    it('keeps the retained file inside the retired folder whatever the frontmatter id says', () => {
        const dir = repo();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, content);
        const hostile = { ...connected, id: 'x/../../../.claude/commands/ship' };
        const kept = retirePreviousIntent(file, hostile);
        expect(path.dirname(kept)).toBe(path.join(dir, RETIRED_DIR));
        expect(path.basename(kept)).toMatch(/^intent-[A-Za-z0-9-]+\.md$/);
        expect(fs.existsSync(path.join(dir, '.claude'))).toBe(false);
        // The reply names where the file actually went.
        expect(retainedLine(kept, hostile, file)).toContain(path.relative(dir, kept));
    });

    it('refuses a .pathmode folder that is a symbolic link, creating nothing outside the repository', () => {
        const dir = repo();
        const outside = repo();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, content);
        fs.symlinkSync(outside, path.join(dir, path.dirname(RETIRED_DIR)));
        expect(() => retirePreviousIntent(file, connected)).toThrow(/Refusing to retain/);
        expect(fs.readdirSync(outside)).toEqual([]);
    });

    it('reuses an identical copy and never overwrites a different one', () => {
        const dir = repo();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, content);
        const first = retirePreviousIntent(file, connected);
        expect(retirePreviousIntent(file, connected)).toBe(first);
        fs.writeFileSync(file, content + '\nEdited after it shipped.\n');
        const second = retirePreviousIntent(file, connected);
        expect(second).not.toBe(first);
        expect(fs.readFileSync(first, 'utf8')).toBe(content);
        expect(fs.readFileSync(second, 'utf8')).toBe(content + '\nEdited after it shipped.\n');
    });

    it('retains distinct snapshots when timestamped names collide and reuses identical snapshots', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-20T10:00:00.000Z'));
        try {
            const dir = repo();
            const file = path.join(dir, 'intent.md');
            const snapshots = [content, content + '\nSecond snapshot.\n', content + '\nThird snapshot.\n'];
            const retained = snapshots.map(snapshot => {
                fs.writeFileSync(file, snapshot);
                return retirePreviousIntent(file, connected);
            });

            expect(new Set(retained).size).toBe(snapshots.length);
            expect(retained.map(file => fs.readFileSync(file, 'utf8'))).toEqual(snapshots);
            expect(retirePreviousIntent(file, connected)).toBe(retained[2]);
            expect(fs.readFileSync(file, 'utf8')).toBe(snapshots[2]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('refuses to follow a linked .pathmode folder out of the repository', () => {
        const dir = repo();
        const outside = repo();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, content);
        fs.symlinkSync(outside, path.join(dir, '.pathmode'));
        expect(() => retirePreviousIntent(file, connected)).toThrow(/Refusing to retain/);
        expect(fs.readdirSync(outside)).toEqual([]);
    });
});

describe('what the agent is told', () => {
    it('repairs the API refusal with the exact save for a connected repository', () => {
        const text = newProposalRepair(connected);
        expect(text).toContain(`connected to ${connected.id} (status shipped)`);
        expect(text).toContain('localDraft: true, overwrite: true and a spec without an id');
        expect(text).toContain('the workspace record is untouched');
    });

    it('separates follow-up work on a finished change from a new request', () => {
        const text = finishedIntentLine('shipped');
        expect(text).toMatch(/^Status: shipped\./);
        expect(text).toContain('not new work');
        expect(text).toContain('Verification, outcome measurement and implementation notes for that change still use it');
        expect(text).toContain('A new product change needs a new proposal');
        expect(finishedIntentLine('verified')).toContain('shipped and was verified');
    });
});
