/**
 * Save policy for intent.md.
 *
 * Extracted from the `intent_save` handler so the decision is testable: the handler itself lives
 * inside startMcpServer() and cannot be imported. The rules exist because the original handler
 * stamped a fresh `intent_${Date.now()}` id on every save and wrote unconditionally — a second
 * save in one conversation destroyed the first spec and reset its version and status.
 */

import type { LocalIntentMeta } from './local-reader';

export type SaveAction = 'create' | 'update' | 'refuse';

export interface SaveDecision {
    action: SaveAction;
    /** Id to stamp. Meaningless when action is 'refuse'. */
    id: string;
    version: number;
    status: string;
    created?: string;
}

/** Strip one layer of matching surrounding quotes, as picked up from raw YAML frontmatter text. */
export function unquoteId(value: string | null | undefined): string {
    const trimmed = (value || '').trim();
    const m = trimmed.match(/^(['"])([\s\S]*)\1$/);
    return m ? m[2].trim() : trimmed;
}

/**
 * Decide how a save against an existing intent.md should be applied.
 *
 * - No existing file → create at version 1, status 'draft'.
 * - Existing file, same intent → update: bump version, preserve status and created.
 *   "Same intent" means a matching id, OR no incoming id at all: the common conversational flow is
 *   save → refine → save, where the agent holds a spec object it never gave an id.
 * - Existing file, different id → refuse, unless overwrite was explicitly requested. Refusing is
 *   the safe default because the alternative silently destroys an unrelated spec.
 *
 * The incoming id is unquoted first: frontmatter serializes `id: "intent_123"`, and an agent that
 * reads intent.md as text rather than parsed YAML hands those quotes straight back. Comparing raw
 * would refuse a legitimate update and print two identical-looking ids in the error.
 */
export function decideSave(params: {
    existing: LocalIntentMeta | null;
    incomingId?: string;
    overwrite?: boolean;
    /** Id generator for a genuinely new intent. Injected so tests stay deterministic. */
    mintId: () => string;
}): SaveDecision {
    const { existing, overwrite, mintId } = params;
    const incomingId = unquoteId(params.incomingId);

    const isSameIntent = !!existing && (!incomingId || incomingId === existing.id);

    if (existing && !isSameIntent && !overwrite) {
        return { action: 'refuse', id: incomingId, version: existing.version, status: existing.status };
    }

    // An explicit overwrite of a different intent is a create: the previous spec's version and
    // status belonged to a different intent and must not carry over onto this one.
    const previous = isSameIntent ? existing : null;

    return {
        action: previous ? 'update' : 'create',
        id: incomingId || previous?.id || mintId(),
        version: previous ? previous.version + 1 : 1,
        status: previous ? previous.status : 'draft',
        created: previous?.created,
    };
}
