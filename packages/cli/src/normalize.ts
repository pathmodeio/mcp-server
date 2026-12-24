import { parseFrontmatter, sectionHeading } from '../../mcp-server/src/local-reader';

/**
 * Markdown IntentSpec -> the model that `validate` checks, per SPEC.md section 2.
 *
 * A port of the reference implementation (packages/intentspec/conformance/normalize.mjs), which is
 * the source of truth: edit it there first. normalize.test.ts holds the two together.
 *
 * `validate` used to fill a field from its section only when the frontmatter had none, the reverse
 * of the spec for lists. So up to 2.9.0 it checked different outcomes from the GitHub Action, and
 * the two could disagree about the same file. The richer parser behind `preflight` is not used
 * here: it also reads prose, which the spec does not.
 */

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n)?([\s\S]*)$/;

/** Fences first, then comments: a `<!--` inside a fence must not open a comment that eats prose. */
function stripNonContent(body: string): string {
    const out: string[] = [];
    let fence: { char: string; len: number } | null = null;
    for (const line of body.split('\n')) {
        const marker = line.match(/^\s*(`{3,}|~{3,})/);
        if (marker) {
            const char = marker[1][0];
            const len = marker[1].length;
            if (!fence) fence = { char, len };
            else if (char === fence.char && len >= fence.len) fence = null;
            continue;
        }
        if (!fence) out.push(line);
    }
    const withoutComments = out.join('\n').replace(/<!--[\s\S]*?-->/g, '');
    const dangling = withoutComments.indexOf('<!--');
    return dangling === -1 ? withoutComments : withoutComments.slice(0, dangling);
}

function splitSections(body: string): Map<string, string[]> {
    const sections = new Map<string, string[]>();
    let current: string[] | null = null;
    for (const line of body.split('\n')) {
        const heading = sectionHeading(line);
        if (heading !== null) { current = []; sections.set(heading, current); continue; }
        if (/^#\s+/.test(line)) { current = null; continue; }
        if (current) current.push(line);
    }
    return sections;
}

const HEADING_ALIASES: Readonly<Record<string, readonly string[]>> = {
    Objective: ['Problem', 'Why'],
    Outcomes: ['Proposed outcome'],
};

function sectionOf(sections: Map<string, string[]>, heading: string): string[] {
    const from = [heading, ...(HEADING_ALIASES[heading] ?? [])].find(candidate => sections.has(candidate));
    return from === undefined ? [] : sections.get(from)!;
}

function listOf(sections: Map<string, string[]>, heading: string): string[] {
    return sectionOf(sections, heading)
        .filter(line => /^\s*[-*]\s/.test(line))
        .map(line => line.replace(/^\s*[-*]\s+(\[.\]\s+)?/, '').trim())
        .filter(Boolean);
}

function edgeCasesOf(sections: Map<string, string[]>): { scenario: string; expectedBehavior: string }[] {
    return listOf(sections, 'Edge Cases').flatMap(item => {
        const pair = item.match(/^\*\*(.+?)\*\*:\s*(.+)$/) ?? item.match(/^(.+?)\s*(?:->|→|:)\s*(.+)$/);
        return pair ? [{ scenario: pair[1].trim(), expectedBehavior: pair[2].trim() }] : [];
    });
}

export type NormalizeResult = { ok: true; doc: Record<string, unknown> } | { ok: false; error: string };

export function normalizeIntentMd(content: string): NormalizeResult {
    const text = content.replace(/^\uFEFF/, '');
    let frontmatter: Record<string, unknown> = {};
    let body = text;

    if (/^---\r?\n/.test(text)) {
        const match = text.match(FRONTMATTER_RE);
        if (!match) return { ok: false, error: 'frontmatter is not closed by a --- delimiter' };
        try {
            // The guarded parser: it refuses executable front matter, huge files and alias bombs.
            const { data } = parseFrontmatter(`---\n${match[1]}\n---\n`);
            if (data && typeof data === 'object' && !Array.isArray(data)) frontmatter = data;
        } catch (e) {
            return { ok: false, error: `frontmatter is not valid YAML: ${(e as Error).message}` };
        }
        body = match[2] ?? '';
    }

    const clean = stripNonContent(body);
    const sections = splitSections(clean);
    const doc: Record<string, unknown> = { ...frontmatter };

    const title = frontmatter.title ?? frontmatter.userGoal ?? clean.match(/^#\s+(.+)$/m)?.[1].trim();
    if (title) doc.title = title;

    // Scalars: frontmatter wins. Lists: a section that yields items wins.
    const objective = sectionOf(sections, 'Objective').join('\n').trim();
    if (!doc.objective && objective) doc.objective = objective;
    for (const [field, items] of [
        ['outcomes', listOf(sections, 'Outcomes')],
        ['constraints', listOf(sections, 'Constraints')],
        ['healthMetrics', listOf(sections, 'Health Metrics')],
        ['edgeCases', edgeCasesOf(sections)],
        ['verification', listOf(sections, 'Verification')],
    ] as const) {
        if (items.length) doc[field] = items;
    }
    return { ok: true, doc };
}
