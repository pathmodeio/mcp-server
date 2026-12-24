import { isDeepStrictEqual } from 'util';
import { isConfirmationLine, isDecisionLine, parseFrontmatter, parseIntentMarkdown, PARSED_SECTION_HEADINGS, readSectionHeadings } from './local-reader';
import { scanBody } from '../../intentspec-format/bodyLines';
import { contentOf, endsItem, headingOf, isListItem, isThematicBreak, itemsOf, itemText, plainText, scopeOf, SECTION_ALIASES, splitFrontmatter, unreadTextIn } from '../../intentspec-format/normalize';
import { INTENT_MD_SECTION_HEADINGS, isGeneratedCaption, withoutAuthorizationGate } from '../../intentspec-format/serializeIntentMd';
import { joinLines, lineText } from '../../intentspec-format/writeText';

/**
 * Author content an intent_save must not delete.
 *
 * A save rebuilds intent.md from the spec, so anything the parser does not read into a field was
 * dropped on every save. A hand-written file lost the most. Anthropic's AI-native SDLC playbook
 * writes an Author/Status line under the title and "Affected users and systems" and "Open
 * questions" sections, none of which is an IntentSpec field, and the first repair save after a
 * preflight deleted all three from the file the product owner had reviewed.
 *
 * So an update carries them across, verbatim and in their original order:
 *   - the text above and below the title, placed back under the new title;
 *   - every `##` section whose heading the parser does not read, the writer does not emit, and
 *     the new file does not already hold, placed after the fields and before the machine
 *     sections (Reviewer Judgments, Confirmations), which stay last;
 *   - every alias section the parser did not read because something ahead of it for the same
 *     field shadowed it: a heading tried first (`## Problem` beside `## Objective`), a frontmatter
 *     objective, or frontmatter outcomes beside a `## Proposed outcome` holding only prose (a
 *     section list overrides frontmatter, section prose does not), as long as the new file shadows
 *     it too. Its heading is one the parser knows, but no field holds its text, and a save that
 *     treats the heading as spec deletes that text. Whether a section is read is the reader's own
 *     rule, applied to the whole file (readSectionHeadings), so every alias is judged the same way.
 *
 * A field's own section can hold text too that no field holds: a line above the constraints, a numbered
 * list, a comment, an example in a fence. When the save leaves that field as it was, the section stays
 * exactly as the author wrote it. When it changes a field that is a list, the text stays around the new
 * items: answering one product choice once deleted two numbered constraints. Elsewhere it is returned in
 * `lost`, so the reply can name it. In a connected file it is always `lost`: the workspace does not hold
 * it, no reviewer saw it, and it would block the build (revision-sync.ts, unreviewedText).
 *
 * It is recomputed from the file being replaced on every save, so it is idempotent: a carried
 * section is unrecognized again next time and carried again, never doubled.
 *
 * Ownership is never inferred from where a section sits or what it is called. The writer nests
 * headings inside field text below the field's section (proseText in writeText.ts), so every `##` it
 * writes is a field heading, and every other `##` in the file is the author's. A file written
 * before that keeps its field sub-headings as `##` sections; each is carried once and listed.
 *
 * Not carried:
 *   - the authorization banner above the title, which the writer regenerates;
 *   - generated captions;
 *   - a shadowed alias section the new file would read into a field, because the save emptied the
 *     field whose heading shadowed it. Carrying it would turn the author's text into that field, so the
 *     saved spec would not be the one the save wrote. It is reported in `dropped` instead of lost
 *     silently.
 *
 * Only an update carries anything. On a create the previous file is a different intent, and its
 * notes would be grafted onto one they were not written for (the same rule as confirmations).
 */

const WRITTEN = new Set<string>(INTENT_MD_SECTION_HEADINGS);
const RECOGNIZED = new Set<string>([...PARSED_SECTION_HEADINGS, ...WRITTEN]);
const MACHINE_SECTIONS = new Set(['Reviewer Judgments on Specific Claims', 'Confirmations']);
const PARSED = new Set<string>(PARSED_SECTION_HEADINGS);
const CANONICAL = new Map(Object.entries(SECTION_ALIASES).flatMap(([heading, aliases]) => aliases.map(alias => [alias, heading] as const)));

interface Block { heading: string; lines: string[] }

/**
 * The body split the way the parser splits it: `##` opens a section, `#` ends one. A heading
 * inside a fenced block or an HTML comment is content, as it is to the parser.
 */
function splitBody(body: string): { preamble: string[]; blocks: Block[] } {
    let preamble: string[] | null = null;
    const blocks: Block[] = [];
    // The title can be in the frontmatter, and a line typed above it is the author's too.
    const above: string[] = [];
    let current: string[] = above;
    const open = (heading: string, lines: string[]) => {
        blocks.push({ heading, lines });
        current = lines;
    };

    const { lines, closer } = scanBody(body);
    for (const { raw, heading } of lines) {
        if (heading?.level === 2 && heading.text) open(heading.text, []);
        // The first H1 is the title; the text under it is the preamble. A later H1 ends a section and
        // opens nothing, exactly as the parser reads it, and so does a `##` with no text. What follows
        // is kept as a block of its own rather than lost.
        else if (heading?.level === 1 && heading.text && preamble === null) current = preamble = [];
        else if (heading && heading.level <= 2) open('', [raw]);
        else current.push(raw);
    }
    // A comment or fence the author never closed must not swallow what the save puts after it.
    current.push(...closer);
    return { preamble: joined(trimBlankLines(withoutAuthorizationGate(above)), trimBlankLines(preamble ?? [])), blocks };
}

const joined = (a: string[], b: string[]) => (a.length && b.length ? [...a, '', ...b] : [...a, ...b]);

function trimBlankLines(lines: string[]): string[] {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start++;
    while (end > start && !lines[end - 1].trim()) end--;
    return lines.slice(start, end);
}

export interface CarriedAuthorContent {
    content: string;
    /** What was carried, for the save message: "text under the title" and the section headings. */
    carried: string[];
    /** Shadowed alias sections this save could not keep without the parser reading them. */
    dropped: string[];
    /** Text in a field's section that no field holds, and that the new file does not have. */
    lost: LostText[];
}

export interface LostText { heading: string; text: string[] }

/** The generated reference under a claim that exports before v1.3 wrote. It is no text of anyone's. */
const isBackingLine = (line: string) => /^\s+- backed by: (?:[\w-]+ [\w-]{8,}(?: \(\w+\))?(?:; |\s*$))+$/.test(line);

/**
 * `previous` with each item in the layout `next` has it in, so only a real difference shows. The writer
 * used to keep the line breaks of an item's text, and what followed a blank line then read as loose text.
 * Lines that together say exactly what one item of `next` says are that item.
 */
export function asWrittenNow(raw: string, next: string): string {
    const previous = plainText(raw);
    const texts = new Set(splitFrontmatter(next).body.split('\n').filter(isListItem).map(line => joinLines(line.replace(MARKER, ''))));
    const longest = Math.max(0, ...[...texts].map(text => text.length));
    const { body, yaml } = splitFrontmatter(previous);
    const lines = body.split('\n');
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (isBackingLine(lines[i])) continue;
        let end = i;
        if (isListItem(lines[i])) {
            let said = '';
            for (let j = i; j < lines.length && (j === i || (headingOf(lines[j])?.level ?? 3) > 2) && said.length <= longest; j++) {
                said = lineText(`${said}\n${j === i ? lines[j].replace(MARKER, '') : lines[j]}`);
                if (j > i && lines[j].trim() && texts.has(said)) end = j;
            }
            if (end > i) out.push(`${lines[i].match(MARKER)![0]}${lineText(lines.slice(i, end + 1).join('\n').replace(MARKER, ''))}`);
        }
        if (end === i) out.push(lines[i]);
        i = end;
    }
    return yaml === null ? out.join('\n') : `${previous.slice(0, previous.length - body.length)}${out.join('\n')}`;
}

const MARKER = /^\s*[-*]\s+(?:\[.\]\s+)?/;

/** The text of a field's section that no field holds, one entry per item, paragraph, comment or fence. */
function textNoFieldHolds({ heading, lines }: Block): string[] {
    const found: string[] = [];
    let fence: string[] | null = null;
    for (const { raw, text, fenced } of scanBody(lines.join('\n')).lines) {
        // The reader keeps the fences of these two.
        if (fenced && heading !== 'Implementation Context' && heading !== 'Current State') {
            if (!fence) found.push('');
            (fence ??= []).push(raw);
            found[found.length - 1] = joinLines(fence.join('\n'));
            continue;
        }
        fence = null;
        if (text !== raw && !fenced) found.push(joinLines(raw));
    }
    const read = contentOf(lines.join('\n')).split('\n').filter(line => !isGeneratedCaption(line));
    if (heading === 'Confirmations') return [...found, ...read.filter(line => line.trim() && !isConfirmationLine(line)).map(joinLines)];
    if (heading === 'Decisions & Ruled-Out Alternatives') {
        return [...found, ...read.filter(line => line.trim() && !isDecisionLine(line)).map(joinLines)];
    }
    const unread = unreadTextIn(new Map([[heading, read]]));
    const listed = !['Objective', 'Current State', 'Implementation Context'].includes(CANONICAL.get(heading) ?? heading);
    return [
        ...found,
        ...unread.flatMap(({ text }) => text),
        ...(heading === 'Scope' ? scopeOf(read).ignored.flatMap(({ items }) => items) : []),
        ...(listed ? read.filter(line => headingOf(line.trim())).map(joinLines) : []),
    ];
}

/** What the reader takes from a file, without its notes about what it left out. */
function fieldsIn(content: string): object {
    const { standInHeadings: _standIns, notInEffect: _scope, unreadText: _unread, ...fields } = parseIntentMarkdown(content);
    return fields;
}

/** The `#` and `##` lines of a file, by line number. One in a code block or a comment is only text. */
function headingLines(content: string): { at: number; level: number; text: string }[] {
    const { body } = splitFrontmatter(content);
    const from = content.split('\n').length - body.split('\n').length;
    return scanBody(body).lines.flatMap(({ heading }, i) => (heading && heading.level <= 2 ? [{ at: from + i, ...heading }] : []));
}

/** `content` with the body of its `## heading` section replaced, or null when it has no such section. */
function withSection(content: string, heading: string, lines: string[]): string | null {
    const out = content.split('\n');
    const headings = headingLines(content);
    const found = headings.findIndex(({ level, text }) => level === 2 && text === heading);
    if (found === -1) return null;
    const { at } = headings[found];
    const end = headings[found + 1]?.at ?? out.length;
    out.splice(at + 1, end - at - 1, ...trimBlankLines(lines), '');
    return out.join('\n');
}

const LISTS = new Set(['Outcomes', 'Constraints', 'Health Metrics', 'Edge Cases']);

/**
 * The new items of a list section with the author's other text around them, in its own lines: what stood
 * above the first item stays above, the rest goes below. `held`: the texts that are items now.
 */
function withLooseText(old: string[], items: string[], held: ReadonlySet<string>): string[] {
    const above: string[] = [];
    const below: string[] = [];
    let into = above;
    let inItem = false;
    let inComment = false;
    for (const { raw, text, fenced } of scanBody(old.join('\n')).lines) {
        // An item's line can open a comment that hides the lines below it. Without its start, they would count.
        const comment: { text: string; open: boolean } = fenced ? { text: '', open: inComment } : commentIn(raw, inComment);
        inComment = comment.open;
        const isItem = !fenced && isListItem(text);
        if (isItem || (inItem && !fenced && text.trim() && !endsItem(text, false))) {
            // A marker without text opens no item, so what follows it is text.
            if (isItem) { inItem = !!itemText(text); into = below; }
            if (comment.text) into.push(comment.text);
            continue;
        }
        inItem = false;
        if (isGeneratedCaption(raw) || held.has(withoutMarker(joinLines(raw)))) continue;
        into.push(raw);
    }
    return joined(joined(trimBlankLines(above), trimBlankLines(items)), trimBlankLines(below));
}

/** The parts of a line that stand in a comment, and whether one is still open at its end. */
function commentIn(line: string, open: boolean): { text: string; open: boolean } {
    let text = '';
    for (let at = 0; ;) {
        const start = open ? at : line.indexOf('<!--', at);
        if (start === -1) return { text, open: false };
        const end = line.indexOf('-->', open ? start : start + 4);
        if (end === -1) return { text: text + line.slice(start), open: true };
        text += line.slice(start, end + 3);
        at = end + 3;
        open = false;
    }
}

const withoutMarker = (text: string) => text.replace(/^(?:[-*+•]|\d{1,9}[.)])\s+(?:\[.\]\s+)?/, '');

/** `keepInFields`: a section whose field did not change stays as written. Not for a connected file. */
export function carryAuthorContent(previous: string, replacement: string, { keepInFields = false } = {}): CarriedAuthorContent {
    let next = replacement;
    let body: string;
    try {
        previous = asWrittenNow(previous, replacement);
        body = parseFrontmatter(previous).content;
    } catch {
        // Frontmatter the reader refuses to parse. The save path has already read this file, so
        // this is unreachable in practice; carrying nothing is the safe answer if it is not.
        return { content: next, carried: [], dropped: [], lost: [] };
    }
    const { preamble, blocks } = splitBody(body);

    const keep = trimBlankLines(preamble.filter(line => !isGeneratedCaption(line)));
    const nextBlocks = splitBody(parseFrontmatter(next).content).blocks;
    const target = fieldsIn(next);
    const lost: LostText[] = [];
    const keptIn: string[] = [];
    const readBefore = readSectionHeadings(previous);
    // The new file with this one section added: whether the parser would read it there.
    const nextWith = (block: Block) => `${next.trimEnd()}\n\n## ${block.heading}\n${block.lines.join('\n')}\n`;
    const sections: Block[] = [];
    const dropped: string[] = [];
    /** Keep what a field's section says besides the field, or name it in `lost`. */
    const carryFieldText = (block: Block) => {
        // The reader takes the last of two equal headings, so nothing in an earlier one is in a field.
        // Nor is an objective the frontmatter overrides.
        const shadowed = blocks[blocks.map(({ heading }) => heading).lastIndexOf(block.heading)] !== block
            || (block.heading === 'Objective' && !readBefore.has('Objective'));
        const text = shadowed ? trimBlankLines(block.lines).filter(line => line.trim()).map(joinLines) : textNoFieldHolds(block);
        if (!text.length) return;
        const heading = CANONICAL.get(block.heading) ?? block.heading;
        const written = nextBlocks.filter(other => other.heading === heading).flatMap(({ lines }) => lines);
        if (shadowed && joinLines(written.join('\n')) === text.join(' ')) return;
        const held = new Set(itemsOf(written, true).map(joinLines));
        if (keepInFields && !shadowed) {
            const candidate = withSection(next, heading, block.lines);
            if (isDeepStrictEqual(fieldsIn(candidate ?? nextWith(block)), target)) {
                if (candidate === null) sections.push({ heading: block.heading, lines: trimBlankLines(block.lines) });
                else { next = candidate; keptIn.push(`text in ${heading}`); }
                return;
            }
            const around = LISTS.has(heading) ? withLooseText(block.lines, written, held) : null;
            const inPlace = around && withSection(next, heading, around);
            if (around?.some(line => line.trim() && !isThematicBreak(line)) && isDeepStrictEqual(fieldsIn(inPlace ?? nextWith({ heading, lines: around })), target)) {
                // Placed below with the author's other sections, so the next save finds it where this one put it.
                if (inPlace === null) sections.push({ heading, lines: around });
                else if (inPlace !== next) { next = inPlace; keptIn.push(`text in ${heading}`); }
                return;
            }
        }
        const gone = text.filter(said => !held.has(withoutMarker(said)));
        if (gone.length) lost.push({ heading: block.heading, text: gone });
    };
    for (const block of blocks) {
        // Workspace text such as `## Supporting Evidence`. A local save has nothing to write it from.
        const fromWorkspace = WRITTEN.has(block.heading) && !PARSED.has(block.heading);
        if (keepInFields && fromWorkspace && !nextBlocks.some(({ heading }) => heading === block.heading)) {
            // Notes on single claims and a draft's status are about the version they were written for.
            if (MACHINE_SECTIONS.has(block.heading) || block.heading === 'Draft review only') {
                lost.push({ heading: block.heading, text: block.lines.filter(line => line.trim()).map(joinLines) });
                continue;
            }
        } else if (block.heading && RECOGNIZED.has(block.heading)) {
            // The writer regenerates its own headings, and a heading the parser read is spec the new
            // file holds. A parsed heading it did not read holds text no field does, so it is the
            // author's, unless carrying it would make the new file read it.
            if (WRITTEN.has(block.heading) || readBefore.has(block.heading)) {
                // A `## Scope` the frontmatter scope overrode: the save does not keep it, so say so.
                if (block.heading === 'Scope' && !readBefore.has('Scope') && trimBlankLines(block.lines).length) dropped.push('Scope');
                else if (PARSED.has(block.heading)) carryFieldText(block);
                continue;
            }
            if (!isDeepStrictEqual(fieldsIn(nextWith(block)), target)) {
                if (trimBlankLines(block.lines).length) dropped.push(block.heading);
                continue;
            }
        }
        // Placement and matching heading names do not establish ownership. Only skip a
        // section when its complete content is already present in the replacement.
        if (nextBlocks.some(candidate => candidate.heading === block.heading
            && trimBlankLines(candidate.lines).join('\n') === trimBlankLines(block.lines).join('\n'))) continue;
        const lines = trimBlankLines(block.lines);
        if (!block.heading && lines.length === 0) continue;
        sections.push({ heading: block.heading, lines });
    }
    if (keep.length === 0 && sections.length === 0) return { content: next, carried: keptIn, dropped, lost };

    const out = next.split('\n');
    const title = headingLines(next).find(({ level }) => level === 1)?.at ?? -1;
    if (keep.length && title !== -1) out.splice(title + 1, 0, '', ...keep);

    if (sections.length) {
        const rendered = sections.flatMap(section => [
            '',
            ...(section.heading ? [`## ${section.heading}`] : []),
            ...section.lines,
        ]);
        const machine = headingLines(out.join('\n')).find(({ level, text }) => level === 2 && MACHINE_SECTIONS.has(text))?.at ?? -1;
        if (machine === -1) {
            while (out.length && !out[out.length - 1].trim()) out.pop();
            out.push(...rendered, '');
        } else {
            let at = machine;
            while (at > 0 && !out[at - 1].trim()) at--;
            out.splice(at, 0, ...rendered);
        }
    }

    return {
        content: out.join('\n'),
        carried: [
            ...(keep.length && title !== -1 ? ['text under the title'] : []),
            ...keptIn,
            ...sections.map(section => section.heading || section.lines[0].replace(/^#\s+/, '')),
        ],
        dropped,
        lost,
    };
}
