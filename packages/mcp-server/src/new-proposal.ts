/**
 * A new product change in a repository whose intent.md is already connected.
 *
 * Server-side, a proposal becomes repository-bound only through a browser-approved adoption
 * session, and adoption reads a local intent.md with no cloud identity. The connected file could
 * not be turned back into one: intent_save refused `localDraft` on any file carrying a specVersion,
 * so the second change in an adopted repository had no path (staging run,
 * docs/research/review-handoff-staging-2026-10-20). This module is that path.
 *
 * The rule: a local draft may REPLACE a connected file as a different intent, never detach the
 * same one. The previous file is retained byte for byte, cloud identity included, before anything
 * is written, and its workspace record is never touched. The replacement starts at version 1,
 * pending, with none of the previous intent's authorization, revision or sync stamps.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { LocalIntentMeta } from './local-reader';
import { unquoteId } from './save-policy';
import { writeEscapes } from './write-confinement';

/** Where a replaced connected file is kept, relative to the folder that held it. */
export const RETIRED_DIR = path.join('.pathmode', 'retired');

/** Statuses whose authorization covers finished work, not a new request. */
export const FINISHED_STATUSES = new Set(['shipped', 'verified']);

/**
 * True when this save starts a new proposal in place of a connected file: an explicit overwrite,
 * saved locally, of a spec that is not the connected intent. The same id with `overwrite` is still
 * the same intent, and detaching it stays refused.
 */
export function startsNewProposal(params: {
    existing: LocalIntentMeta | null;
    incomingId?: string;
    overwrite?: boolean;
    localDraft?: boolean;
}): boolean {
    const { existing, overwrite, localDraft } = params;
    if (!localDraft || !overwrite || !existing?.specVersion) return false;
    const incomingId = unquoteId(params.incomingId);
    return !incomingId || incomingId !== existing.id;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id when it is a UUID, for file names and reply text; otherwise null. */
function safeId(id: string | null | undefined): string | null {
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
}

/** How a reply names the intent: its id, or a description that does not repeat a non-id value. */
const idLabel = (id: string | null | undefined, fallback: string) => safeId(id) ?? (id ? 'an id that is not a UUID' : fallback);

/** The status for reply text: a plain word, or "unknown". It is frontmatter too. */
const statusLabel = (status: string | null | undefined) => typeof status === 'string' && /^[A-Za-z_-]{1,32}$/.test(status) ? status : 'unknown';

/**
 * Keep the connected file before it is replaced. Returns the retained path. The copy carries the
 * file exactly, frontmatter included, so the previous intent's cloud identity is recoverable even
 * when the file was never committed. An identical copy already there is reused; a different one is
 * never overwritten.
 */
export function retirePreviousIntent(filePath: string, existing: LocalIntentMeta): string {
    const content = readFileSync(filePath);
    const folder = path.dirname(filePath);
    const dir = path.join(folder, RETIRED_DIR);
    // The id is frontmatter, which any committer controls: it names the file only when it is a
    // plain id (security audit 2026-11-13, M4). Anything else is retained as "unknown"; the copy
    // still carries the real frontmatter, and the suffix loop below keeps distinct copies apart.
    const stem = `intent-${safeId(existing.id) ?? 'unknown'}`;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; ; attempt++) {
        const suffix = attempt === 0 ? '' : `-${timestamp}${attempt === 1 ? '' : `-${attempt - 1}`}`;
        const target = path.join(dir, `${stem}${suffix}.md`);
        // Check every candidate before creating or reading it, including existing links.
        const escape = writeEscapes(target, folder);
        if (escape) throw new Error(`Refusing to retain the previous intent.md: ${escape}`);
        mkdirSync(dir, { recursive: true });
        try {
            writeFileSync(target, content, { flag: 'wx' });
            return target;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (readFileSync(target).equals(content)) return target;
        }
    }
}

/** The save reply's account of what was kept and what was not touched. */
export function retainedLine(retiredPath: string, existing: LocalIntentMeta, filePath: string): string {
    return `Started a new proposal. The previous connected ${path.basename(filePath)} (${idLabel(existing.id, 'unknown id')}, status ${statusLabel(existing.status)}) is retained with its cloud identity at ${path.relative(path.dirname(filePath), retiredPath)}; its workspace record is untouched. This draft is version 1, pending, and carries none of its authorization.`;
}

/** The repair for the API's REPO_ADOPTION_REQUIRED refusal when the file is already connected. */
export function newProposalRepair(existing: LocalIntentMeta): string {
    return `This repository's intent.md is connected to ${idLabel(existing.id, 'another intent')} (status ${statusLabel(existing.status)}). For a new change, call intent_save again with localDraft: true, overwrite: true and a spec without an id: the connected file is retained in ${RETIRED_DIR}/ with its cloud identity, the workspace record is untouched, and the new draft is adopted next.`;
}

/**
 * The preflight's line for a connected file whose work is finished. Follow-up operations on that
 * change (verification, outcome measurement, notes) still address this intent; a new request does
 * not, whatever the verdict above says.
 */
export function finishedIntentLine(status: string, file = 'intent.md'): string {
    return `Status: ${status}. This intent's authorization covers the change that ${status === 'verified' ? 'shipped and was verified' : 'shipped'}, not new work. Verification, outcome measurement and implementation notes for that change still use it. A new product change needs a new proposal: call intent_save with localDraft: true, overwrite: true and a spec without an id; ${file} is retained in ${RETIRED_DIR}/ with its cloud identity and the workspace record is untouched. Then run adopt for the new draft.`;
}
