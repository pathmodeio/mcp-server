import { describe, it, expect } from 'vitest';
import { mergePathmodeSection } from './pathmode-section';

const SECTION = '<!-- PATHMODE:START - Do not edit this section manually -->\n# Pathmode Intent Context\nvision: ship fast\n<!-- PATHMODE:END -->';

describe('mergePathmodeSection', () => {
    it('creates the file when there is no existing content', () => {
        const r = mergePathmodeSection('', SECTION);
        expect(r.action).toBe('created');
        expect(r.content).toBe(SECTION);
    });

    it('appends after existing non-Pathmode content', () => {
        const r = mergePathmodeSection('# My project\n\nSome hand-written notes.', SECTION);
        expect(r.action).toBe('appended');
        expect(r.content).toContain('Some hand-written notes.');
        expect(r.content).toContain(SECTION);
        // Appended exactly once.
        expect(r.content.match(/PATHMODE:START/g)?.length).toBe(1);
    });

    it('replaces an existing PATHMODE block in place (no drift, no duplicate)', () => {
        const stale = '# My project\n\n<!-- PATHMODE:START - Do not edit this section manually -->\nold context\n<!-- PATHMODE:END -->\n\nMore notes.';
        const r = mergePathmodeSection(stale, SECTION);
        expect(r.action).toBe('replaced');
        expect(r.content).toContain('# My project');
        expect(r.content).toContain('More notes.');
        expect(r.content).toContain('vision: ship fast');
        expect(r.content).not.toContain('old context');
        expect(r.content.match(/PATHMODE:START/g)?.length).toBe(1);
    });

    it('reports unchanged when the block is already byte-identical (proven no drift)', () => {
        const file = `# My project\n\n${SECTION}\n`;
        const r = mergePathmodeSection(file, SECTION);
        expect(r.action).toBe('unchanged');
        expect(r.content).toBe(file);
    });

    it('is idempotent — append then re-merge replaces, converging', () => {
        const first = mergePathmodeSection('# Notes', SECTION);
        expect(first.action).toBe('appended');
        const second = mergePathmodeSection(first.content, SECTION);
        expect(second.action).toBe('unchanged');
        expect(second.content).toBe(first.content);
    });

    it('substitutes the new section verbatim even when it contains $ replacement patterns', () => {
        // `$&`, `$$`, `$1`, `` $` `` are special in String.replace's string form — a spec body
        // containing them must NOT be reinterpreted (that corrupted the merged file).
        const dollarSection =
            '<!-- PATHMODE:START - Do not edit this section manually -->\n' +
            'objective: grow revenue $$ and $& by $1, see the `$\\`backtick` case\n' +
            '<!-- PATHMODE:END -->';
        const stale =
            '# My project\n\n<!-- PATHMODE:START - Do not edit this section manually -->\nold\n<!-- PATHMODE:END -->\n\nNotes.';
        const r = mergePathmodeSection(stale, dollarSection);
        expect(r.action).toBe('replaced');
        expect(r.content).toContain('grow revenue $$ and $& by $1, see the `$\\`backtick` case');
        expect(r.content).not.toContain('old');
        expect(r.content.match(/PATHMODE:START/g)?.length).toBe(1);
    });

    it('reports unchanged when only the generated-at timestamp differs (no noisy timestamp-only diff)', () => {
        const withTs = (t: string) =>
            '<!-- PATHMODE:START - Do not edit this section manually -->\n' +
            '# Pathmode Intent Context\n' +
            `_Generated at ${t} | [pathmode.io](https://pathmode.io)_\n\n` +
            'vision: ship fast\n' +
            '<!-- PATHMODE:END -->';
        const file = `# My project\n\n${withTs('2026-06-20T00:00:00.000Z')}\n`;
        const fresh = withTs('2026-06-21T12:00:00.000Z');
        const r = mergePathmodeSection(file, fresh);
        expect(r.action).toBe('unchanged');
        // Old timestamp preserved, no rewrite — the caller skips the write.
        expect(r.content).toBe(file);
    });

    it('still replaces when content changes alongside a new timestamp', () => {
        const withTs = (t: string, body: string) =>
            '<!-- PATHMODE:START - Do not edit this section manually -->\n' +
            `_Generated at ${t} | [pathmode.io](https://pathmode.io)_\n\n` +
            `${body}\n` +
            '<!-- PATHMODE:END -->';
        const file = `# My project\n\n${withTs('2026-06-20T00:00:00.000Z', 'vision: ship fast')}\n`;
        const fresh = withTs('2026-06-21T12:00:00.000Z', 'vision: ship carefully');
        const r = mergePathmodeSection(file, fresh);
        expect(r.action).toBe('replaced');
        expect(r.content).toContain('vision: ship carefully');
        expect(r.content).not.toContain('vision: ship fast');
    });

    describe('warnings the export puts ahead of the section', () => {
        const warn = (text: string) => `<!-- PATHMODE:WARNINGS:START -->\n> Warning: ${text}\n<!-- PATHMODE:WARNINGS:END -->\n\n`;

        it('replaces the old warnings instead of adding another copy', () => {
            let file = '# My project\n\nBefore.\n';
            for (const text of ['first', 'second', 'third']) {
                file = mergePathmodeSection(file, warn(text) + SECTION).content;
            }
            expect(file).toBe(`# My project\n\nBefore.\n\n${warn('third')}${SECTION}\n`);
        });

        it('reports unchanged when the warnings and section are the same', () => {
            const file = mergePathmodeSection('# Notes', warn('same') + SECTION).content;
            expect(mergePathmodeSection(file, warn('same') + SECTION)).toEqual({ content: file, action: 'unchanged' });
        });

        it('clears copies an older sync left behind, and drops warnings that no longer apply', () => {
            const piledUp = `# Notes\n\n${warn('old').repeat(3)}${SECTION}\n\nAfter.`;
            expect(mergePathmodeSection(piledUp, SECTION).content).toBe(`# Notes\n\n${SECTION}\n\nAfter.`);
        });

        it('keeps the text a person wrote between a warnings block and the section', () => {
            const file = `${warn('old')}My own note.\n\n${SECTION}`;
            expect(mergePathmodeSection(file, SECTION.replace('fast', 'well')).content).toContain('My own note.');
        });
    });
});
