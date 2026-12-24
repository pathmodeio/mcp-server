import { unreadSentence, type UnreadText } from './normalize';
import { standInHintFor } from './standInHeadings';

/**
 * How a readiness verdict names text that was not read, so a check never fails with "missing" beside a
 * section its author filled in. Both readiness gates use this, so the CLI, the MCP server and the web
 * say the same.
 *
 * Until v1.3 the product parsers read a paragraph as an item, which the format does not. The same file
 * then passed `preflight` with constraints `validate` had not seen.
 */
export interface ParseNotes { standInHeadings?: unknown; notInEffect?: unknown; unreadText?: unknown }

const isUnread = (value: unknown): value is UnreadText => {
    const { field, heading, text } = (value ?? {}) as Record<string, unknown>;
    return typeof field === 'string' && typeof heading === 'string'
        && Array.isArray(text) && text.length > 0 && text.every(said => typeof said === 'string');
};

/** What a parser recorded. A spec that never came from a file has none. */
const unreadIn = (notes: ParseNotes): UnreadText[] => (Array.isArray(notes.unreadText) ? notes.unreadText.filter(isUnread) : []);

/** Why a check that read nothing did so, or undefined when the file holds nothing for it. */
export function absentHintFor(field: string, notes: ParseNotes): string | undefined {
    const unread = unreadIn(notes).filter(entry => entry.field === field).map(unreadSentence);
    return [standInHintFor(field, notes.standInHeadings), ...unread].filter(Boolean).join(' ') || undefined;
}

/** Everything else the file says that counts for nothing. `hinted` are the fields absentHintFor covered. */
export function readingWarnings(notes: ParseNotes, hinted: readonly string[]): string[] {
    return [
        ...(Array.isArray(notes.notInEffect) ? notes.notInEffect.filter((w): w is string => typeof w === 'string') : []),
        ...unreadIn(notes).filter(entry => !hinted.includes(entry.field)).map(unreadSentence),
    ];
}
