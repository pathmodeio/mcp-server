import { isDeepStrictEqual } from 'util';
import { normalizeIntentMd, plainText, splitFrontmatter } from '../../intentspec-format/normalize';
import { readFrontmatterScope } from '../../intentspec-format/scope';
import { INTENT_MD_FRONTMATTER_KEYS } from '../../intentspec-format/serializeIntentMd';
import { hasVerificationContent } from '../../intentspec-format/verificationSection';
import { joinLines } from '../../intentspec-format/writeText';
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

/** The writer stamps `source` with the intent's address. It is a plain word, so a team may have its own. */
export const isWorkspaceSource = (value: unknown) => typeof value === 'string' && /^https?:\/\/[^/]+\/intent\/[^/]+$/.test(value);

/** `edgeCases: []` says "considered, none apply", which a missing key does not. */
const EMPTY_LIST_FIELDS = ['constraints', 'healthMetrics', 'edgeCases', 'verification'] as const;

/** Whether the file declares this list empty and the new one holds nothing for it either. */
function declaredEmpty(key: string, value: unknown, next: LocalIntent): boolean {
    const field = EMPTY_LIST_FIELDS.find(name => name === key);
    if (field === undefined || !Array.isArray(value) || value.length > 0) return false;
    return field === 'verification' ? !hasVerificationContent(next.verification) : !next[field].length;
}

const oneLine = (value: unknown) => (typeof value === 'string' ? joinLines(value) : '');

/**
 * What an edge case in the frontmatter says besides its two halves. The section a save or a pull
 * writes has no place for it, so it goes, and is named: `id: ec-1`.
 */
function edgeCaseExtras(value: unknown): string[] {
    return !Array.isArray(value) ? [] : value.flatMap(entry => {
        const { scenario: _scenario, expectedBehavior: _behavior, expected_behavior: _snake, ...rest } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
        return Object.entries(rest).map(([key, extra]) => `${key}: ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
    });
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
    /** Evidence links taken off, because the item they pointed at cannot be told in the new file. */
    unlinked: string[];
}

/** Which list an anchor such as `outcome:0` counts in (SPEC.md section 4.14). */
const ANCHORED_LISTS: Readonly<Record<string, string>> = {
    outcome: 'outcomes', edgeCase: 'edgeCases', constraint: 'constraints', healthMetric: 'healthMetrics',
};

/** The document as a validator reads it, which is what an anchor's number counts in. JSON is YAML, so
 *  this covers `---json` files too. */
export function normalizedDocument(content: string): Record<string, unknown> {
    const { data, content: body } = parseFrontmatter(content);
    const read = normalizeIntentMd(`---\n${JSON.stringify(data)}\n---\n${body}`, JSON.parse);
    return read.ok ? read.doc : { ...data };
}

/** The texts of one list, as an anchor can point at them. Order of the keys must not matter. */
function anchorTargets(doc: Record<string, unknown>, list: string): string[] {
    const items = doc[list];
    return !Array.isArray(items) ? [] : items.map(item => {
        const { scenario, expectedBehavior, text } = (item && typeof item === 'object' ? item : { text: item }) as Record<string, unknown>;
        return JSON.stringify([scenario ?? text, expectedBehavior ?? null]).replace(/(?:\\[nrt]|\s)+/g, ' ');
    });
}

/**
 * Evidence points at `outcome:0`, a position. When a save or a pull reorders the list, the position
 * holds another outcome, and the evidence silently vouches for a claim nobody tied it to (Codex
 * review, 2026-12-24). So a link follows the text it pointed at. When that text is gone, or occurs
 * more than once, the link is taken off and reported, never guessed. The evidence itself stays.
 *
 * `objective` and `userGoal` are anchors too. One whose field the new file does not have would make a
 * valid file fail validation, so it goes the same way. `keepsGoal`: the caller keeps `userGoal`.
 */
function moveEvidence(evidence: unknown, previous: string, next: string, keepsGoal: boolean): { value: unknown; moves: Map<string, string>; unlinked: string[] } {
    const unlinked: string[] = [];
    const moves = new Map<string, string>();
    if (!Array.isArray(evidence)) return { value: evidence, moves, unlinked };
    const before = normalizedDocument(previous);
    const after = normalizedDocument(next);
    const follow = (anchor: unknown): string | null | undefined => {
        if (anchor === 'objective') return after.objective ? undefined : null;
        if (anchor === 'userGoal') return keepsGoal || after.userGoal ? undefined : null;
        const [, kind, index] = typeof anchor === 'string' ? anchor.match(/^(\w+):(\d+)$/) ?? [] : [];
        const list = kind !== undefined && Object.hasOwn(ANCHORED_LISTS, kind) ? ANCHORED_LISTS[kind] : undefined;
        if (list === undefined) return undefined;
        const from = anchorTargets(before, list);
        const to = anchorTargets(after, list);
        if (isDeepStrictEqual(from, to)) return undefined;
        const target = from[Number(index)];
        const only = (texts: string[]) => texts.filter(text => text === target).length === 1;
        return target !== undefined && only(from) && only(to) ? `${kind}:${to.indexOf(target)}` : null;
    };
    const value = evidence.map(item => {
        if (!item || typeof item !== 'object' || !Array.isArray(item.anchors)) return item;
        const anchors: unknown[] = [];
        for (const anchor of item.anchors) {
            const moved = follow(anchor);
            if (moved === null) {
                const said = String(item.excerpt ?? item.id ?? 'evidence').replace(/\s+/g, ' ');
                unlinked.push(`${JSON.stringify(said.length > 80 ? `${said.slice(0, 77)}...` : said)} (was ${anchor})`);
                continue;
            }
            if (moved !== undefined && moved !== anchor) moves.set(String(anchor), moved);
            anchors.push(moved ?? anchor);
        }
        const { anchors: _old, ...rest } = item;
        return anchors.length || !item.anchors.length ? { ...rest, anchors } : rest;
    });
    return { value, moves, unlinked };
}

/** The author's own lines with the anchors moved, so comments and layout survive a reorder. */
function moveInText(lines: string[], moves: Map<string, string>): string[] {
    return lines.map(line => line.replace(/\b[A-Za-z]+:\d+\b/g, anchor => moves.get(anchor) ?? anchor));
}

/** The lines of each top-level key, with the comment lines directly above it. */
function keyBlocks(content: string): Map<string, string[]> {
    const blocks = new Map<string, string[]>();
    const lines = plainText(content).split('\n');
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

/** The comment lines a person wrote between the keys, without the ones in `next`. */
function commentLines(previous: string, next: string): string[] {
    const header = (content: string) => (splitFrontmatter(content).yaml ?? '').split('\n').map(line => line.trimEnd());
    const there = new Set(header(next));
    return header(previous).filter(line => /^#/.test(line) && !there.has(line));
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

/** `fromExport`: `next` came from the workspace export, which writes every generated key it holds. A
 *  `severity` it leaves out was cleared in the workspace, not skipped by a local save. `clearsScope`: the
 *  save emptied the scope, so one in the frontmatter must not stay in effect. */
export function carryAuthorFrontmatter(previous: string, next: string, carry: boolean, { fromExport = false, clearsScope = false } = {}): AuthorFrontmatter {
    let data: Record<string, unknown>;
    let written: Record<string, unknown>;
    try {
        data = parseFrontmatter(previous).data;
        written = parseFrontmatter(next).data;
    } catch {
        return { content: next, carried: [], removed: [], unlinked: [] };
    }
    const saved = parseIntentMarkdown(next);
    const ownSource = Object.hasOwn(data, 'source') && !isWorkspaceSource(data.source);
    const keys = Object.keys(data).filter(key => !Object.hasOwn(written, key) && (!REGENERATED.has(key) || (key === 'source' && ownSource))
        && !(fromExport && NOT_WRITTEN_LOCALLY.has(key))
        && (!READ_INTO_FIELDS.has(key) || declaredEmpty(key, data[key], saved))
        // Older Pathmode exports wrote the number of evidence items here, not the items.
        && !(key === 'evidence' && typeof data[key] === 'number'));
    const extras = Object.hasOwn(written, 'edgeCases') ? []
        : [edgeCaseExtras(data.edgeCases).join(', ')].filter(Boolean).map(said => `edgeCases, ${said}`);
    if (ownSource && Object.hasOwn(written, 'source')) extras.push(`source: ${oneLine(data.source) || JSON.stringify(data.source)}`);
    if (!carry) return { content: next, carried: [], removed: [...extras, ...keys, ...commentLines(previous, next)], unlinked: [] };

    const blocks = keyBlocks(previous);
    const carried: string[] = [];
    const removed: string[] = [...extras];
    const unlinked: string[] = [];
    let content = next;
    // The reader prefers `userGoal` to the H1, so beside the title this save wrote, another goal would
    // rename the intent. The same words change nothing.
    const renames = !!data.userGoal && oneLine(data.userGoal) !== oneLine(saved.title);
    const keepsGoal = keys.includes('userGoal') && !renames;
    for (const key of keys) {
        // The save's `## Scope` replaces a frontmatter scope, and an export without one says the
        // workspace has no scope: kept, the file would hold a limit nobody reading the workspace can
        // see. A scope that lists nothing holds no limit.
        const replaced = (key === 'userGoal' && renames)
            || (key === 'scope' && (readSectionHeadings(next).has('Scope') || ((fromExport || clearsScope) && !!readFrontmatterScope(data[key]))));
        const evidence = key === 'evidence' ? moveEvidence(data[key], previous, next, keepsGoal) : null;
        const value = evidence ? evidence.value : data[key];
        const lines = blocks.get(key);
        const block = lines && evidence ? moveInText(lines, evidence.moves) : lines;
        const asText = !replaced && block ? withKey(content, key, value, block) : null;
        const result = replaced ? null
            : asText ?? withKey(content, key, value, [`${JSON.stringify(key)}: ${JSON.stringify(value)}`]);
        if (result === null) { removed.push(key); continue; }
        // Written as JSON, the value is whole, but a comment between its lines is not.
        if (asText === null) removed.push(...(lines ?? []).filter(line => /^\s+#/.test(line)).map(line => line.trim()));
        unlinked.push(...evidence?.unlinked ?? []);
        content = result;
        carried.push(key);
    }
    // One at a time: a line that starts with # inside a block of text is not a comment, and is left out.
    for (const line of commentLines(previous, content)) {
        const candidate = insertKey(content, [line]);
        try {
            if (!isDeepStrictEqual(parseFrontmatter(candidate).data, parseFrontmatter(content).data)) continue;
        } catch { continue; }
        content = candidate;
        carried.push(line);
    }
    return { content, carried, removed, unlinked };
}
