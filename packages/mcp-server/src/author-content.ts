import { parseFrontmatter, PARSED_SECTION_HEADINGS, readSectionHeadings, sectionHeading } from './local-reader';
import { INTENT_MD_SECTION_HEADINGS, isGeneratedCaption } from '../../intentspec-format/serializeIntentMd';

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
 *   - the text between the title and the first section, placed back under the new title;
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
 * It is recomputed from the file being replaced on every save, so it is idempotent: a carried
 * section is unrecognized again next time and carried again, never doubled.
 *
 * Ownership is never inferred from where a section sits or what it is called. The writer nests
 * headings inside field text below the field's section (nestFieldHeadings), so every `##` it
 * writes is a field heading, and every other `##` in the file is the author's. A file written
 * before that keeps its field sub-headings as `##` sections; each is carried once and listed.
 *
 * Not carried:
 *   - text above the title, where the writer puts the authorization banner it regenerates;
 *   - generated captions;
 *   - a shadowed alias section the new file would read, because the save emptied the field whose
 *     heading shadowed it. Carrying it would turn the author's text into that field, so the saved
 *     spec would not be the one the save wrote. It is reported in `dropped` instead of lost silently.
 *
 * Only an update carries anything. On a create the previous file is a different intent, and its
 * notes would be grafted onto one they were not written for (the same rule as confirmations).
 */

const WRITTEN = new Set<string>(INTENT_MD_SECTION_HEADINGS);
const RECOGNIZED = new Set<string>([...PARSED_SECTION_HEADINGS, ...WRITTEN]);
const MACHINE_SECTIONS = new Set(['Reviewer Judgments on Specific Claims', 'Confirmations']);
const FENCE = /^\s*(`{3,}|~{3,})/;

interface Block { heading: string; lines: string[] }

/**
 * The body split the way the parser splits it: `##` opens a section, `#` ends one. A heading
 * inside a fenced block or an HTML comment is content, as it is to the parser.
 */
function splitBody(body: string): { preamble: string[] | null; blocks: Block[] } {
    let preamble: string[] | null = null;
    const blocks: Block[] = [];
    let current: string[] | null = null;
    let fence: { char: string; len: number } | null = null;
    let inComment = false;

    for (const line of body.split('\n')) {
        if (!fence && !inComment) {
            const h2 = sectionHeading(line);
            if (h2 !== null) {
                const block = { heading: h2, lines: [] as string[] };
                blocks.push(block);
                current = block.lines;
                continue;
            }
            if (/^#\s+/.test(line)) {
                // The first H1 is the title; the text under it is the preamble. A later H1 ends a
                // section and opens nothing, exactly as the parser reads it, so its text is kept
                // as a block of its own rather than lost.
                if (preamble === null) {
                    preamble = [];
                    current = preamble;
                } else {
                    const block = { heading: '', lines: [line] };
                    blocks.push(block);
                    current = block.lines;
                }
                continue;
            }
        }
        if (current) current.push(line);

        const marker = !inComment ? line.match(FENCE) : null;
        if (marker) {
            const char = marker[1][0];
            const len = marker[1].length;
            if (!fence) fence = { char, len };
            else if (char === fence.char && len >= fence.len) fence = null;
        } else if (!fence) {
            const open = line.lastIndexOf('<!--');
            const close = line.lastIndexOf('-->');
            if (open !== -1 && open > close) inComment = true;
            else if (inComment && close !== -1) inComment = false;
        }
    }
    return { preamble, blocks };
}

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
}

export function carryAuthorContent(previous: string, next: string): CarriedAuthorContent {
    let body: string;
    try {
        body = parseFrontmatter(previous).content;
    } catch {
        // Frontmatter the reader refuses to parse. The save path has already read this file, so
        // this is unreachable in practice; carrying nothing is the safe answer if it is not.
        return { content: next, carried: [], dropped: [] };
    }
    const { preamble, blocks } = splitBody(body);

    const keep = trimBlankLines((preamble ?? []).filter(line => !isGeneratedCaption(line)));
    const nextBlocks = splitBody(parseFrontmatter(next).content).blocks;
    const readBefore = readSectionHeadings(previous);
    // The new file with this one section added: whether the parser would read it there.
    const nextWith = (block: Block) => `${next.trimEnd()}\n\n## ${block.heading}\n${block.lines.join('\n')}\n`;
    const sections: Block[] = [];
    const dropped: string[] = [];
    for (const block of blocks) {
        if (block.heading && RECOGNIZED.has(block.heading)) {
            // The writer regenerates its own headings, and a heading the parser read is spec the new
            // file holds. A parsed heading it did not read holds text no field does, so it is the
            // author's, unless carrying it would make the new file read it.
            if (WRITTEN.has(block.heading) || readBefore.has(block.heading)) {
                // A `## Scope` the frontmatter scope overrode: the save does not keep it, so say so.
                if (block.heading === 'Scope' && !readBefore.has('Scope') && trimBlankLines(block.lines).length) dropped.push('Scope');
                continue;
            }
            if (readSectionHeadings(nextWith(block)).has(block.heading)) {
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
    if (keep.length === 0 && sections.length === 0) return { content: next, carried: [], dropped };

    const out = next.split('\n');
    const frontmatterEnd = out[0] === '---' ? out.indexOf('---', 1) : -1;
    const title = out.findIndex((line, i) => i > frontmatterEnd && /^#\s+/.test(line));
    if (keep.length && title !== -1) out.splice(title + 1, 0, '', ...keep);

    if (sections.length) {
        const rendered = sections.flatMap(section => [
            '',
            ...(section.heading ? [`## ${section.heading}`] : []),
            ...section.lines,
        ]);
        const machine = out.findIndex(line => {
            const h2 = sectionHeading(line);
            return h2 !== null && MACHINE_SECTIONS.has(h2);
        });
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
            ...sections.map(section => section.heading || section.lines[0].replace(/^#\s+/, '')),
        ],
        dropped,
    };
}
