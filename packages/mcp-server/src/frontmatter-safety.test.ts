/**
 * Guards the front matter parser against executable front matter.
 *
 * gray-matter lets the document choose its own engine: `---js` is handed to the javascript
 * engine and evaluated at parse time. Both published entry points read files from repositories
 * the user does not control — `pathmode preflight` advertises that it only reads, and
 * `check_intent_readiness` is annotated READ_ONLY so agent clients auto-approve it — so a hostile
 * intent.md meant arbitrary code execution with the developer's privileges.
 *
 * These tests assert the payload NEVER RUNS, not merely that a parse threw. A guard that throws
 * after the engine already executed would pass a throw-only assertion and still be exploited.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { parseFrontmatter, parseIntentMarkdown, readIntentMeta } from './local-reader';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CANARY = '__pathmode_frontmatter_rce_canary__';

/** Front matter body that trips the canary if any engine evaluates it. */
const PAYLOAD = `module.exports = ((globalThis.${CANARY} = true), { id: 'looks-normal' })`;

function doc(openDelimiter: string, lineEnding = '\n'): string {
    return [openDelimiter, PAYLOAD, '---', '# Add dark mode', '', 'Body.'].join(lineEnding);
}

function canaryTripped(): boolean {
    return (globalThis as Record<string, unknown>)[CANARY] === true;
}

beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[CANARY];
});

describe('parseFrontmatter — executable front matter', () => {
    // Every variant below was verified to execute against unpatched gray-matter 4.0.3.
    const executableVariants: Array<[string, string]> = [
        ['lowercase js', doc('---js')],
        ['full javascript', doc('---javascript')],
        ['uppercase JS', doc('---JS')],
        ['mixed case Js', doc('---Js')],
        ['space before lang', doc('--- js')],
        ['tab before lang', doc('---\tjs')],
        ['trailing space after lang', doc('---js ')],
        ['CRLF line endings', doc('---js', '\r\n')],
        ['leading BOM', '﻿' + doc('---js')],
    ];

    it.each(executableVariants)('refuses %s without executing it', (_label, source) => {
        expect(() => parseFrontmatter(source)).toThrow(/only YAML and JSON/i);
        expect(canaryTripped()).toBe(false);
    });

    it('refuses through parseIntentMarkdown, the preflight/readiness entry point', () => {
        expect(() => parseIntentMarkdown(doc('---js'))).toThrow(/only YAML and JSON/i);
        expect(canaryTripped()).toBe(false);
    });

    it('does not execute a hostile intent.md read from disk via readIntentMeta', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-fm-'));
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, doc('---js'));

        // readIntentMeta swallows parse errors by design (a save must not crash on a bad file).
        // The contract that matters here is that nothing ran.
        expect(readIntentMeta(file)).toBeNull();
        expect(canaryTripped()).toBe(false);

        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('refuses an unknown language rather than falling back to YAML', () => {
        expect(() => parseFrontmatter(doc('---ruby'))).toThrow(/only YAML and JSON/i);
        expect(canaryTripped()).toBe(false);
    });
});

describe('parseFrontmatter — legitimate documents still parse', () => {
    it('parses ordinary YAML front matter', () => {
        const parsed = parseFrontmatter(
            ['---', 'id: dark-mode', 'status: draft', 'version: 2', '---', '# Add dark mode'].join('\n')
        );
        expect(parsed.data).toEqual({ id: 'dark-mode', status: 'draft', version: 2 });
    });

    it('parses YAML front matter with CRLF line endings', () => {
        const parsed = parseFrontmatter(['---', 'id: dark-mode', '---', '# Add dark mode'].join('\r\n'));
        expect(parsed.data.id).toBe('dark-mode');
    });

    it('parses a document with a BOM', () => {
        const parsed = parseFrontmatter('﻿' + ['---', 'id: dark-mode', '---', '# x'].join('\n'));
        expect(parsed.data.id).toBe('dark-mode');
    });

    it('accepts a document with no front matter at all', () => {
        const parsed = parseFrontmatter('# Just a heading\n\nNo front matter.');
        expect(parsed.data).toEqual({});
    });

    it('does not mistake a leading horizontal rule or indented dashes for a language tag', () => {
        // Neither of these opens front matter in gray-matter; they must not start throwing.
        expect(() => parseFrontmatter('\n---js\nnot front matter\n')).not.toThrow();
        expect(() => parseFrontmatter(' ---js\nnot front matter\n')).not.toThrow();
        expect(() => parseFrontmatter('----js\nnot front matter\n')).not.toThrow();
        expect(canaryTripped()).toBe(false);
    });
});
