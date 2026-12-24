import { isDeepStrictEqual } from 'util';
import { scanBody } from '../../intentspec-format/bodyLines';
import { headingOf, plainText, SECTION_ALIASES, splitEdgeCase } from '../../intentspec-format/normalize';
import { INTENT_MD_FRONTMATTER_KEYS, isGeneratedCaption, withoutAuthorizationGate } from '../../intentspec-format/serializeIntentMd';
import { asWrittenNow } from './author-content';
import { isWorkspaceSource, normalizedDocument } from './author-frontmatter';
import { parseFrontmatter } from './local-reader';
import { kindUnderLabel } from '../../intentspec-format/verificationSection';
import { joinLines } from '../../intentspec-format/writeText';

/**
 * What an update takes out of intent.md, by the place it stood.
 *
 * The same words mean different things in different places: "Card payments" in scope and out of
 * scope, or a team key whose value also happens to be a constraint. The first version compared
 * lines across the whole document and called both unchanged (Codex review, 2026-12-24). So every
 * piece of text is compared only with text in the same place: its section, its label where a label
 * decides the meaning, and its parent item when it is nested. When in doubt it reports too much.
 */

export interface RemovedText { section: string; lines: string[] }

const PLACES = ['Frontmatter', 'Title', 'Above the title', 'Under the title'];
/** `RemovedText.section` as a reply names it: `## Scope`, or `the frontmatter`. */
export const sectionLabel = (section: string): string =>
    !PLACES.includes(section) ? `## ${section}` : / /.test(section) ? `the text ${section.toLowerCase()}` : `the ${section.toLowerCase()}`;

interface Unit { place: string; section: string; text: string; raw: string; holds?: 'heading' | 'label'; edgeCase?: boolean }

const CANONICAL = new Map(Object.entries(SECTION_ALIASES).flatMap(([heading, aliases]) => aliases.map(alias => [alias, heading] as const)));
/** Only here does a bold line decide what the items under it mean (SPEC.md section 5). */
const LABELLED = new Set(['Scope', 'Verification']);

/** The banner on an unauthorized proposal is ours. It stands above the title. */
function withoutBanner(body: string): string {
    const lines = body.split('\n');
    const first = lines.findIndex(line => (headingOf(line)?.level ?? 3) <= 2);
    return [...withoutAuthorizationGate(first === -1 ? lines : lines.slice(0, first)), ...(first === -1 ? [] : lines.slice(first))].join('\n');
}

/** An edge case can be written with an arrow or a colon, and the writer uses one of them. */
function edgeCaseText(text: string): string {
    const edgeCase = splitEdgeCase(text);
    // Without a behavior there is only the scenario, which the writer sets in bold.
    return edgeCase ? `${edgeCase.scenario}: ${edgeCase.expectedBehavior}` : text.replace(/^\*\*(.+)\*\*:?$/, '$1');
}

function unitsOf(body: string): Unit[] {
    const units: Unit[] = [];
    let section = 'Above the title';
    // A line above the title moves under it.
    let heading = 'Under the title';
    let label = '';
    let parent = '';
    let open: Unit | null = null;
    // A check is placed by its kind: the writer uses other labels than an author, or adds one.
    const place = (extra = '') => [heading, heading === 'Verification' ? kindUnderLabel(label).kind : label, extra].join('\u0000');
    const add = (text: string, raw: string, extra = '', holds?: Unit['holds']) => {
        const unit: Unit = { place: place(extra), section: label ? `${section}, ${label}` : section, text, raw, holds };
        units.push(unit);
        return unit;
    };

    for (const { raw: line, text: withoutComments, heading: h, fenced } of scanBody(withoutBanner(body)).lines) {
        const text = line.trim();
        if (fenced || (text && !withoutComments.trim())) {
            // Code and comments are kept line by line, and a heading in them is only text.
            if (text) add(text, text, 'verbatim');
            open = null;
            continue;
        }
        if (h && h.level <= 2) {
            label = '';
            parent = '';
            open = null;
            if (h.level === 1) {
                section = 'Title';
                heading = 'Title';
                add(joinLines(h.text), text);
                section = heading = 'Under the title';
            } else {
                section = h.text;
                heading = CANONICAL.get(h.text) ?? h.text;
                add('', '', 'heading', 'heading');
            }
            if (withoutComments !== line) add(text, text, 'verbatim');
            continue;
        }
        if (!text || isGeneratedCaption(line)) { open = null; continue; }
        const bold = LABELLED.has(heading) ? text.match(/^\*\*([^*]+?):?\*\*\s*:?$/) : null;
        if (bold) {
            label = bold[1].trim().toLowerCase();
            parent = '';
            open = null;
            if (heading !== 'Verification') add('', '', 'label', 'label');
            else if (!kindUnderLabel(label).ours) add(label, text, 'label');
            continue;
        }
        const item = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/);
        if (item) {
            // An empty checkbox is formatting. A ticked one says something, so it stays in the text.
            // The status after a check is the workspace's own.
            const said = heading === 'Verification' ? item[2].replace(/\s*\[(?:unknown|passing|failing)\]\s*$/i, '') : item[2];
            const content = joinLines(said.replace(/^\[ \]\s*/, ''));
            const nested = item[1].length > 0 && parent !== '';
            const edgeCase = heading === 'Edge Cases';
            open = add(content, item[2].trim(), nested ? `under ${edgeCase ? edgeCaseText(parent) : parent}` : 'item');
            open.edgeCase = edgeCase && !nested;
            if (!nested) parent = content.replace(/^\[[xX]\]\s*/, '');
        } else if (open && !h) {
            // A wrapped line belongs to the text above it, wherever the line happens to break.
            if (open.text === parent) parent = `${parent} ${joinLines(text)}`;
            open.text = `${open.text} ${joinLines(text)}`;
            open.raw = `${open.raw} ${text}`;
        } else {
            open = add(joinLines(h ? h.text : text), text, 'text');
            if (h) open = null;
        }
    }
    // Only now is an item whole: it can go on over several lines.
    return units.map(unit => unit.edgeCase ? { ...unit, text: edgeCaseText(unit.text) } : unit);
}

function removedFromBody(before: string, after: string): RemovedText[] {
    const key = (unit: Unit) => `${unit.place}\u0000${unit.text}`;
    // Counted, not just present: a place can hold the same text twice and lose one of them.
    const left = new Map<string, number>();
    for (const unit of unitsOf(after)) left.set(key(unit), (left.get(key(unit)) ?? 0) + 1);

    const units = unitsOf(before);
    const out: RemovedText[] = [];
    units.forEach((unit, i) => {
        const count = left.get(key(unit)) ?? 0;
        if (count > 0) { left.set(key(unit), count - 1); return; }
        if (unit.holds) {
            // A heading or a label with text under it is named by that text.
            const next = units[i + 1];
            if (next && next.section === unit.section && !next.holds) return;
            out.push({ section: unit.section, lines: [] });
            return;
        }
        const last = out[out.length - 1];
        if (last?.section === unit.section) last.lines.push(unit.raw);
        else out.push({ section: unit.section, lines: [unit.raw] });
    });
    return out;
}

/** Keys the workspace settles on its own, so a new value is not something a person lost. */
const SETTLED = new Set(INTENT_MD_FRONTMATTER_KEYS.filter(key => !['severity', 'productChoices', 'outcomeMeasurements'].includes(key)));

function isSettled(key: string, value: unknown): boolean {
    // `source` is a plain word, so a team may have written its own.
    if (key === 'source') return isWorkspaceSource(value);
    // Older exports wrote how many evidence items there were.
    if (key === 'evidence') return typeof value === 'number';
    return SETTLED.has(key);
}

const strings = (value: unknown): string[] => typeof value === 'string' ? [joinLines(value)]
    : Array.isArray(value) ? value.flatMap(strings)
        : value && typeof value === 'object' ? [JSON.stringify(value)] : value === undefined || value === null ? [] : [String(value)];

/** The halves are compared, and anything else, an id for one, on its own: a section has no place for it. */
const edgeCases = (value: unknown): string[] => !Array.isArray(value) ? strings(value) : value.flatMap(entry => {
    const { scenario, expectedBehavior, ...rest } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    return typeof scenario === 'string' && typeof expectedBehavior === 'string'
        ? [`${joinLines(scenario)}: ${joinLines(expectedBehavior)}`,
            ...Object.entries(rest).map(([name, extra]) => `${name} ${JSON.stringify(extra)} of ${JSON.stringify(joinLines(scenario))}`)]
        : strings([entry]);
});

const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

const withoutAnchors = (evidence: unknown) => !Array.isArray(evidence) ? evidence
    : evidence.map(item => item && typeof item === 'object' ? { ...item, anchors: undefined } : item);

/** `items` without the ones `kept` also has, each counted once. */
function without(items: string[], kept: string[]): string[] {
    const left = [...kept];
    return items.filter(item => {
        const at = left.indexOf(item);
        if (at !== -1) left.splice(at, 1);
        return at === -1;
    });
}

/** The entries of a structured field that are gone or different, each in a few words. */
function changedEntries(value: unknown, written: unknown): string[] {
    if (!Array.isArray(value)) return [JSON.stringify(value)];
    const kept = Array.isArray(written) ? written : [];
    return value.filter(entry => !kept.some(other => isDeepStrictEqual(entry, other))).map(entry => {
        const { question, answer } = (entry ?? {}) as Record<string, unknown>;
        return typeof question !== 'string' ? JSON.stringify(entry)
            : typeof answer === 'string' ? `${joinLines(question)} (answer: ${JSON.stringify(joinLines(answer))})` : joinLines(question);
    });
}

const withOutcomeText = (entries: unknown, doc: Record<string, unknown>) => !Array.isArray(entries) ? entries : entries.map(entry => {
    const { outcome, ...rest } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const at = typeof outcome === 'number' && Array.isArray(doc.outcomes) ? doc.outcomes[outcome] : undefined;
    return at === undefined ? entry : { outcome: joinLines(typeof at === 'string' ? at : String((at as { text?: unknown }).text ?? '')), ...rest };
});

function removedFromFrontmatter(before: string, after: string): string[] {
    const old = parseFrontmatter(before).data;
    const written = parseFrontmatter(after).data;
    // As SPEC.md section 5 reads it, so a field that moved to its section is compared with that section.
    const now = normalizedDocument(after);
    const lines: string[] = [];
    for (const [key, value] of Object.entries(old)) {
        if (isDeepStrictEqual(value, written[key]) || isSettled(key, value)) continue;
        // A link that moved with its item is not a loss, and one taken off is reported by the plan.
        if (key === 'evidence' && isDeepStrictEqual(withoutAnchors(value), withoutAnchors(written[key]))) continue;
        if (key === 'scope' && value && typeof value === 'object' && !Array.isArray(value)) {
            const scope = (now.scope ?? {}) as Record<string, unknown>;
            if (!Object.keys(value).length && !now.scope) lines.push('scope: {}');
            for (const [list, listed] of Object.entries(value)) {
                if (isEmptyList(listed) && !isEmptyList(scope[list])) lines.push(`scope.${list}: []`);
                const gone = without(strings(listed), strings(scope[list]));
                if (gone.length) lines.push(`scope.${list}: ${gone.join('; ')}`);
            }
            continue;
        }
        if (key === 'productChoices' || key === 'outcomeMeasurements') {
            // A recipe names its outcome by position, so it is compared by the outcome's text.
            const [from, to] = key === 'outcomeMeasurements' ? [withOutcomeText(value, normalizedDocument(before)), withOutcomeText(written[key], now)] : [value, written[key]];
            lines.push(...changedEntries(from, to).map(entry => `${key}: ${entry}`));
            continue;
        }
        const read = key === 'edgeCases' ? edgeCases : strings;
        const field = key === 'userGoal' ? 'title' : key;
        const isField = ['title', 'userGoal', 'objective', 'outcomes', 'constraints', 'healthMetrics', 'edgeCases', 'verification'].includes(key);
        // `constraints: []` says there are none, which a missing key does not.
        if (isField && isEmptyList(value)) {
            if (!isEmptyList(now[field])) lines.push(`${key}: []`);
            continue;
        }
        const gone = without(read(value), isField ? read(now[field]) : []);
        if (isField ? gone.length : true) {
            lines.push(`${key}: ${isField ? gone.join('; ') : typeof value === 'string' ? value : JSON.stringify(value)}`);
        }
    }
    // A line that starts with # in a block of text is part of a value, which is named already.
    return [...lines, ...without(commentsIn(before), commentsIn(after)).filter(comment => !lines.some(line => line.includes(comment)))];
}

/** YAML comments: text a person wrote that no parsed value holds. */
function commentsIn(content: string): string[] {
    const lines = content.split('\n');
    if (!lines[0].startsWith('---')) return [];
    const end = lines.findIndex((line, i) => i > 0 && line.startsWith('---'));
    return lines.slice(1, end === -1 ? undefined : end).flatMap(line => {
        const comment = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, quoted => ' '.repeat(quoted.length)).search(/(?:^|\s)#/);
        return comment === -1 ? [] : [line.slice(comment).trim()];
    });
}

export function removedText(before: string, after: string): RemovedText[] {
    const now = plainText(after);
    const old = asWrittenNow(plainText(before), now);
    const header = removedFromFrontmatter(old, now);
    return [
        ...(header.length ? [{ section: 'Frontmatter', lines: header }] : []),
        ...removedFromBody(parseFrontmatter(old).content, parseFrontmatter(now).content),
    ];
}
