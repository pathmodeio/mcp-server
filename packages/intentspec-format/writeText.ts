import { closesFence, isListItem, itemText, opensFence, plainText, type Fence } from './normalize';

/**
 * Field text for intent.md, written so that every reader gets all of it back.
 *
 * The readers follow SPEC.md section 5: an item ends at a blank line, comments and fenced blocks are not
 * content, `##` opens a section. Text written as it was typed therefore lost whatever those rules leave
 * out. An approved constraint with two paragraphs kept its approval and lost the second one (Codex
 * review, 2026-12-24). record-round-trip.test.ts holds the writer to this.
 */

/** Readers drop a comment, and one that is never closed takes the rest of the file with it. */
const showComments = (text: string) => text.replace(/<!--/g, '<\\!--');

/**
 * The lines of a text as one, joined the way the readers join a wrapped item. Spaces inside a line are the
 * author's: `Order  History.csv` names another file than `Order History.csv` (Codex review, 2026-12-24).
 * Pasted text can hold the Unicode line and paragraph separators, which end a line too.
 */
export const joinLines = (text: string): string => plainText(text).split(/[\n\u2028\u2029]/).map(line => line.trim()).filter(Boolean).join(' ');

/** Text on one line. */
export const lineText = (text: string | null | undefined): string => joinLines(showComments(text ?? ''));

/** Text on one line, inside `**`. A bold mark of its own would end the bold text early. */
export const boldText = (text: string): string => `**${lineText(text).replace(/\*{2,}|^\*|\*$/g, marks => marks.replace(/\*/g, '\\*'))}**`;

/** One list item. Text that starts with a checkbox of its own would lose it, unless another precedes it. */
export function listItem(text: string): string {
    const item = `- ${lineText(text)}`;
    return isListItem(item) && itemText(item) === lineText(text) ? item : `- [ ] ${lineText(text)}`;
}

const ATX_HEADING = /^(#{1,6})(?=\s|$)/;

/**
 * Keep headings inside a field's text below the section that holds it.
 *
 * Agents put `##` sub-headings into field text (the implementation context tool asks for Markdown with
 * sub-headings). Every reader splits the file on `## `, so each of those became a section of its own:
 * the reader lost the field text after it, and a save could not tell the author's own
 * `## Open questions` from a sub-heading it had written itself.
 * Shifting the field's headings so the shallowest sits at `floor` keeps every `##` in the file a
 * field or the author's, and keeps their hierarchy: all of them move by the same number of levels,
 * capped at six. Headings inside fenced code are content, not structure, and stay.
 * Text whose headings already sit at or below `floor` is returned unchanged, so this is idempotent.
 */
function nestHeadings(lines: string[], floor: number): string[] {
    const headings = new Set<number>();
    let fence: Fence | null = null;
    lines.forEach((line, i) => {
        if (fence) { if (closesFence(line, fence)) fence = null; return; }
        fence = opensFence(line);
        if (!fence && ATX_HEADING.test(line)) headings.add(i);
    });
    const shift = floor - Math.min(...[...headings].map(i => lines[i].match(ATX_HEADING)![1].length));
    if (shift <= 0 || !headings.size) return lines;
    return lines.map((line, i) => (headings.has(i) ? line.replace(ATX_HEADING, marks => '#'.repeat(Math.min(6, marks.length + shift))) : line));
}

/**
 * Text of a section that is read as prose. `keepsFences`: whether that section's reader keeps fenced
 * blocks. The format's own fields do not, so there a block is written as indented code, which Markdown
 * shows the same way. A block left open is closed, or the rest of the file would be read as code.
 */
export function proseText(text: string, floor: number, { keepsFences = false } = {}): string {
    const out: string[] = [];
    let fence: Fence | null = null;
    for (const line of plainText(text).trim().split('\n')) {
        const opens: Fence | null = fence ? null : opensFence(line);
        const marker: boolean = opens !== null || (fence !== null && closesFence(line, fence));
        if (keepsFences) out.push(fence || opens ? line : showComments(line));
        else if (marker) { if (out.length && out[out.length - 1]) out.push(''); }
        else if (!fence) out.push(showComments(line));
        // A fence of the other kind inside the block would open one here.
        else out.push(line.trim() ? `    ${showComments(line).replace(/^(\s*)(?=`{3,}|~{3,})/, '$1\\')}` : '');
        fence = opens ?? (marker ? null : fence);
    }
    if (fence && keepsFences) out.push((fence as Fence).char.repeat((fence as Fence).length));
    return nestHeadings(out, floor).join('\n').trimEnd();
}
