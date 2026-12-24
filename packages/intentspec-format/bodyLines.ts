import { closesFence, headingOf, opensFence, type Fence } from './normalize';

export interface BodyLine {
    raw: string;
    /** The line without HTML comments. Empty inside one. */
    text: string;
    heading: { level: number; text: string } | null;
    /** Part of a fenced block, its markers included. Its `raw` is what the author sees. */
    fenced: boolean;
}

/**
 * A body line by line, for a reader that must keep what normalize.ts throws away. Same rules, so both
 * find the same headings: fences come before comments, so a fence opens inside a comment too.
 *
 * `closer` holds the lines that end a fence or comment the body leaves open. Whoever moves such text
 * elsewhere in a file must add them, or everything that comes after the text disappears into it.
 */
export function scanBody(body: string): { lines: BodyLine[]; closer: string[] } {
    const lines: BodyLine[] = [];
    let fence: Fence | null = null;
    let inComment = false;
    // Whether text before a comment that spans lines makes what follows it the rest of that line.
    let afterText = false;

    for (const raw of body.split('\n')) {
        const opens: Fence | null = fence ? null : opensFence(raw);
        if (fence || opens) {
            lines.push({ raw, text: '', heading: null, fenced: true });
            fence = opens ?? (closesFence(raw, fence!) ? null : fence);
            continue;
        }
        const continues: boolean = inComment && afterText;
        let text = '';
        let from = 0;
        for (;;) {
            const at = raw.indexOf(inComment ? '-->' : '<!--', from);
            if (!inComment) text += raw.slice(from, at === -1 ? undefined : at);
            if (at === -1) break;
            from = at + (inComment ? 3 : 4);
            inComment = !inComment;
        }
        lines.push({ raw, text, heading: continues ? null : headingOf(text), fenced: false });
        if (inComment) afterText = continues || !!text.trim();
    }
    // Both can be open: a fence inside a comment, closed in that order.
    const closer = [fence ? fence.char.repeat(fence.length) : '', inComment ? '-->' : ''].filter(Boolean);
    return { lines, closer };
}
