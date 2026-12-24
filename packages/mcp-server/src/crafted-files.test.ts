/** @vitest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { handoffRequest } from './adopt';
import { intentFileProblem, parseFrontmatter, parseIntentMarkdown } from './local-reader';
import { headingOf, stripComments } from '../../intentspec-format/normalize';
import { computeReadinessVerdict, normalizeAnchor } from './readiness';

// Security audit 2026-12-23, S1-18: a 1 KB file of nested YAML aliases, or 200 KB of spaces in one
// line, hung the server for more than 20 seconds.
describe('a crafted file does not hang the server', () => {
    const body = (section: string, text: string) => `---\nid: "x"\n---\n# T\n\n## Objective\nx\n\n## ${section}\n${text}\n`;
    const run = (count: number, text: string) => text.repeat(count);
    const spaces = run(200_000, ' ');

    it.each([
        ['spaces in a check', body('Verification', `**Automated test**:\n- a${spaces}b`)],
        ['spaces after a label', body('Verification', `**a**${spaces}b`)],
        ['spaces in an edge case', body('Edge Cases', `- a${spaces}b`)],
        ['spaces in a heading', `# T\n## a${spaces}b\n`],
        ['spaces in a confirmation', body('Confirmations', `**objective** — confirmed by human\n- actor: a${spaces}b`)],
        ['open comments', body('Objective', run(50_000, '<!--'))],
        ['open verifies notes', body('Verification', `**Automated test**:\n- ${run(20_000, '(verifies:')}`)],
        ['wrapped lines of an outcome', body('Outcomes', `- a\n${run(50_000, '  b\n')}`)],
        ['wrapped lines of a check', body('Verification', `- a\n${run(50_000, '  b\n')}`)],
        ['unpaired emphasis', body('Outcomes', `- ${run(66_000, '*a ')}`)],
        ['starts of a range', body('Outcomes', `- ${run(80_000, 'from ')}`)],
        ['open notes on a decision', body('Decisions & Ruled-Out Alternatives', `- ${run(10_000, '**a** (instead of: ')}${run(200_000, ')')}`)],
        ['bold starts of a decision', body('Decisions & Ruled-Out Alternatives', `- ${run(6_000, '**a')}`)],
        ['sections that are not read', `# T\n${run(12_000, '## constraints:\na\n## Constraints\nb\n')}`],
    ])('%s', (_, file) => {
        const started = Date.now();
        computeReadinessVerdict(parseIntentMarkdown(file) as never);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('says why a file cannot be read, and nothing for a readable or absent one', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-unreadable-'));
        const file = path.join(dir, 'intent.md');
        expect(intentFileProblem(file)).toBeNull();
        fs.writeFileSync(file, '# T\n');
        expect(intentFileProblem(file)).toBeNull();
        fs.writeFileSync(file, '---js\n{}\n---\n');
        expect(intentFileProblem(file)).toMatch(/^Refusing to parse "js"[^\n]*$/);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('refuses front matter that expands through aliases, and keeps ordinary aliases', () => {
        let bomb = 'a0: &a0 ["x", "x"]\n';
        for (let i = 1; i <= 40; i++) bomb += `a${i}: &a${i} [*a${i - 1}, *a${i - 1}]\n`;
        const long = `s: &s "${run(100_000, 'x')}"\nl: [${run(200, '*s, ')}*s]\n`;
        const started = Date.now();
        for (const yaml of [bomb, long, 'loop: &loop [*loop]\n']) expect(() => parseFrontmatter(`---\n${yaml}---\n# T\n`)).toThrow(/Refusing|unidentified alias/);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(parseFrontmatter('---\na: &a [1, 2]\nb: *a\n---\n').data).toEqual({ a: [1, 2], b: [1, 2] });
        expect(() => parseFrontmatter(run(600_000, 'x'))).toThrow(/limit/);
    });
});

describe('the faster readers return what the regexes they replaced returned', () => {
    // A small alphabet makes random text hit the syntax constantly.
    let seed = 7;
    const pick = (parts: string[], length: number) => Array.from({ length }, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return parts[Math.floor(seed / 2147483648 * parts.length)];
    }).join('');

    it('headings, comments, emphasis, pairs and checks', () => {
        for (let i = 0; i < 20_000; i++) {
            const line = pick(['#', '##', '## ', ' ', '\t', 'a', '\r'], 1 + i % 7);
            const heading = headingOf(line);
            const found = heading?.level === 2 && heading.text ? heading.text : null;
            expect(found, JSON.stringify(line)).toBe(/\r\s*\S/.test(line) ? found : line.match(/^##\s+(.+?)\s*$/)?.[1].trim() || null);

            const html = pick(['<!--', '-->', '-', 'a', '\n', '<!-'], 1 + i % 9);
            expect(stripComments(html), html).toBe(html.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));

            const marked = pick(['*', '**', '_', '__', 'a', 'b', ' '], 1 + i % 12);
            let previous: string, stripped = marked;
            do { previous = stripped; stripped = stripped.replace(/(\*\*|__|\*|_)(?=\S)([\s\S]*?\S)\1/g, '$2'); } while (stripped !== previous);
            expect(normalizeAnchor(marked), marked).toBe(stripped.replace(/\s+/g, ' ').trim());

            const item = `x${pick(['a', ' ', ':', '->', '→', '-', '>', '**'], 1 + i % 8)}`.trim();
            const [edge] = parseIntentMarkdown(`## Edge Cases\n- ${item}\n`).edgeCases;
            const pair = item.match(/^\*\*(.+?)\*\*:\s*(.+)$/) ?? item.match(/^(.+?)\s*(?:->|→|:)\s*(.+)$/);
            expect(edge, item).toEqual(pair ? { scenario: pair[1].trim(), expectedBehavior: pair[2].trim() } : { scenario: item, expectedBehavior: '' });

            const check = `x${pick(['(verifies: ', ')', ' ', 'a', '(', ' [passing]', '[failing]'], 1 + i % 8)}`.trim();
            const read = parseIntentMarkdown(`## Verification\n**Automated test**:\n- ${check}\n`).verification.checks?.[0];
            let rest = check;
            const status = rest.match(/\s*\[(unknown|passing|failing)\]$/i);
            if (status) rest = rest.slice(0, status.index).trim();
            const verifies = rest.match(/\s*\(verifies:\s*([^)]*)\)$/i);
            if (verifies) rest = rest.slice(0, verifies.index).trim();
            expect(read, check).toEqual({ kind: 'test', description: rest,
                ...(status ? { status: status[1] } : {}), ...(verifies?.[1].trim() ? { verifies: verifies[1].trim() } : {}) });
        }
    });
});

// Security audit 2026-12-23, S1-19: the request file is sent to the workspace.
describe('--request-file', () => {
    it('is refused through a folder linked out of the repository, and read inside it', () => {
        const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-request-')));
        const repo = path.join(base, 'repo');
        const outside = path.join(base, 'outside');
        for (const dir of [repo, outside, path.join(repo, 'docs')]) fs.mkdirSync(dir);
        fs.writeFileSync(path.join(outside, 'request.md'), 'private');
        fs.writeFileSync(path.join(repo, 'docs', 'request.md'), 'Please add returns.');
        fs.symlinkSync(outside, path.join(repo, 'linked'));
        fs.symlinkSync('docs', path.join(repo, 'alias'));
        const read = (file: string) => handoffRequest(['node', 'pathmode-mcp', 'adopt', '--handoff', `--request-file=${file}`], repo);
        expect(() => read('linked/request.md')).toThrow(/outside this directory/);
        expect(read('docs/request.md')?.text).toBe('Please add returns.');
        expect(read('alias/request.md')?.text).toBe('Please add returns.');
        fs.rmSync(base, { recursive: true, force: true });
    });
});
