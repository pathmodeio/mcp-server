import { isDeepStrictEqual } from 'util';
import { INTENT_MD_FRONTMATTER_KEYS } from '../../intentspec-format/serializeIntentMd';
import { parseFrontmatter, parseIntentMarkdown, readSectionHeadings, type LocalIntent } from './local-reader';

/**
 * Frontmatter an intent_save must not delete.
 *
 * A save rebuilds the frontmatter from the keys this package writes, so every other key was
 * dropped, with nothing in the reply. Found 2026-12-24 while answering pathmodeio/intentspec#11:
 * a team's `x-team` was gone after one save, and so were IntentSpec's own `evidence` and
 * `strategicAlignment`. author-content.ts is the same rule for the body.
 *
 * The author's YAML is carried as text, so comments and block lists survive. If the text does not
 * read back as the same value (it used an alias whose anchor stayed behind, or the front matter is
 * JSON), the value is written as one line of JSON instead.
 *
 * Only a local save carries. In a connected file, frontmatter the record does not hold is text no
 * reviewer saw, and it blocks the build (revision-sync.ts, frontmatterDifference). A connected save
 * removes it and says so.
 */

/** Written by the shared serializer, but never by a local save, so the file's own copy is the only one. */
const NOT_WRITTEN_LOCALLY = new Set(['space', 'severity']);

/** The save regenerates these. One it left out was cleared on purpose (an old rejection note). */
const REGENERATED = new Set(INTENT_MD_FRONTMATTER_KEYS.filter(key => !NOT_WRITTEN_LOCALLY.has(key)));

/** The reader takes these into a spec field, and the save wrote that field from the incoming spec. */
const READ_INTO_FIELDS = new Set(['title', 'objective', 'outcomes', 'constraints', 'healthMetrics', 'edgeCases', 'verification']);

/** `edgeCases: []` says "considered, none apply", which a missing key does not. */
const EMPTY_LIST_FIELDS = ['constraints', 'healthMetrics', 'edgeCases'] as const;

/** Whether the file declares this list empty and the new one holds nothing for it either. */
function declaredEmpty(key: string, value: unknown, next: LocalIntent): boolean {
    const field = EMPTY_LIST_FIELDS.find(name => name === key);
    return field !== undefined && Array.isArray(value) && value.length === 0 && !next[field].length;
}

type Outcomes = LocalIntent['outcomes'];

/**
 * Outcomes with the measurement recipes a local save left out. The file keys a recipe by position,
 * so it follows its outcome by exact text instead: an outcome that moved keeps it, one that was
 * reworded does not, and is listed in `lost`. `measurement: null` clears a recipe on purpose.
 */
export function keepMeasurements(incoming: Outcomes, previous: Outcomes): { outcomes: Outcomes; lost: string[] } {
    const textOf = (outcome: Outcomes[number]) => (typeof outcome === 'string' ? outcome : outcome.text).trim();
    const recipes = new Map(previous.flatMap(outcome =>
        typeof outcome !== 'string' && outcome.measurement ? [[textOf(outcome), outcome.measurement] as const] : []));
    const outcomes = incoming.map(outcome => {
        const measurement = recipes.get(textOf(outcome));
        if (!measurement || (typeof outcome !== 'string' && outcome.measurement !== undefined)) return outcome;
        return { ...(typeof outcome === 'string' ? {} : outcome), text: textOf(outcome), measurement };
    });
    const present = new Set(incoming.map(textOf));
    return { outcomes, lost: [...recipes.keys()].filter(text => !present.has(text)) };
}

/** How many recipes the file lists that the reader cannot use, so no outcome carries them. */
export function unreadableMeasurements(previous: string): number {
    try {
        const entries = parseFrontmatter(previous).data.outcomeMeasurements;
        if (!Array.isArray(entries)) return 0;
        const read = parseIntentMarkdown(previous).outcomes.filter(outcome => typeof outcome !== 'string' && outcome.measurement);
        return Math.max(0, entries.length - read.length);
    } catch {
        return 0;
    }
}

export interface AuthorFrontmatter {
    content: string;
    carried: string[];
    /** Keys the previous file held that the new one does not, and that no field took over. */
    removed: string[];
}

/** The lines of each top-level key, with the comment lines directly above it. */
function keyBlocks(content: string): Map<string, string[]> {
    const blocks = new Map<string, string[]>();
    const lines = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const end = lines.findIndex((line, i) => i > 0 && line.startsWith('---'));
    let current: string[] | null = null;
    let above: string[] = [];
    for (const line of lines.slice(1, end === -1 ? undefined : end)) {
        if (/^#/.test(line) || !line.trim()) { above.push(line); continue; }
        const key = line.match(/^(?:"([^"\\]+)"|'([^']+)'|([^\s"'#[\]{},&*!|>%@`-][^:]*?|-[^\s:][^:]*?))\s*:(?:\s|$)/);
        if (key) {
            current = [...above.filter(l => l.trim()), line];
            blocks.set(key[1] ?? key[2] ?? key[3], current);
        } else if (current) {
            current.push(...above, line);
        }
        above = [];
    }
    return blocks;
}

function insertKey(content: string, lines: string[]): string {
    const out = content.split('\n');
    const end = out.findIndex((line, i) => i > 0 && line === '---');
    out.splice(end, 0, ...lines);
    return out.join('\n');
}

/** `next` with the lines added, or null when that changes anything but the one key. */
function withKey(next: string, key: string, value: unknown, lines: string[]): string | null {
    try {
        const candidate = insertKey(next, lines);
        const before = parseFrontmatter(next);
        const after = parseFrontmatter(candidate);
        return after.content === before.content && isDeepStrictEqual(after.data, { ...before.data, [key]: value }) ? candidate : null;
    } catch {
        return null;
    }
}

export function carryAuthorFrontmatter(previous: string, next: string, carry: boolean): AuthorFrontmatter {
    let data: Record<string, unknown>;
    let written: Record<string, unknown>;
    try {
        data = parseFrontmatter(previous).data;
        written = parseFrontmatter(next).data;
    } catch {
        return { content: next, carried: [], removed: [] };
    }
    const saved = parseIntentMarkdown(next);
    const keys = Object.keys(data).filter(key => !Object.hasOwn(written, key) && !REGENERATED.has(key)
        && (!READ_INTO_FIELDS.has(key) || declaredEmpty(key, data[key], saved))
        // Older Pathmode exports wrote the number of evidence items here, not the items.
        && !(key === 'evidence' && typeof data[key] === 'number'));
    if (!keys.length) return { content: next, carried: [], removed: [] };
    if (!carry) return { content: next, carried: [], removed: keys };

    const blocks = keyBlocks(previous);
    const carried: string[] = [];
    const removed: string[] = [];
    let content = next;
    for (const key of keys) {
        // The reader prefers `userGoal` to the H1, so beside the title this save wrote it would
        // rename the intent. The save's `## Scope` replaces a frontmatter scope the same way.
        const replaced = (key === 'userGoal' && typeof data[key] === 'string' && !!data[key])
            || (key === 'scope' && readSectionHeadings(next).has('Scope'));
        const block = blocks.get(key);
        const result = replaced ? null
            : (block && withKey(content, key, data[key], block))
                ?? withKey(content, key, data[key], [`${JSON.stringify(key)}: ${JSON.stringify(data[key])}`]);
        if (result === null) { removed.push(key); continue; }
        content = result;
        carried.push(key);
    }
    return { content, carried, removed };
}
