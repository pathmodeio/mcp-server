import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { canonicalRepoBodySnapshot } from '../../intentspec-format/repoBodySnapshot';
import { readFrontmatterScope } from '../../intentspec-format/scope';
import { asWrittenNow, carryAuthorContent, type LostText } from './author-content';
import { carryAuthorFrontmatter } from './author-frontmatter';
import { formatIntentMd, renderConfirmationsSection, spliceConfirmationsSection, type IntentFields } from './intent-compiler';
import { parseFrontmatter, parseIntentMarkdown, type LocalIntent } from './local-reader';
import { computeReadinessVerdict, formatReadinessFrontmatter, type ReadinessVerdict } from './readiness';
import { removedText, type RemovedText } from './removed-text';

/**
 * The one intent.md writer that the save path and the pull share.
 *
 * Before 2026-10-12 this lived inside `intent_save` (index.ts, `writeSpecFile`). The pull
 * (revision-sync.ts) has to produce byte-for-byte what a save of the same body would, or a pulled
 * file reads as edited the moment it lands: so there is one renderer, not two
 * (`project_list_projection_defect_family`).
 */

/**
 * A fingerprint of the fields a sync manages, as the file reads back.
 *
 * Read through the parser and projected through the service's canonical body snapshot, so it
 * ignores exactly what the revision ignores (check status, evidence, frontmatter bookkeeping) and
 * both sides of a comparison go through the same normalization (field-headings.test.ts shows the
 * writer rewrites heading levels). It is client bookkeeping: never sent, never compared with a
 * hosted revision, and short on purpose so it cannot be mistaken for one.
 */
export function bodyFingerprint(intent: LocalIntent): string {
    return createHash('sha256').update(JSON.stringify(bodySnapshot(intent))).digest('hex').slice(0, 16);
}

function bodySnapshot(intent: LocalIntent) {
    return canonicalRepoBodySnapshot({
        title: intent.title,
        objective: intent.objective,
        currentState: intent.currentState,
        outcomes: intent.outcomes,
        scope: intent.scope,
        constraints: intent.constraints,
        healthMetrics: intent.healthMetrics,
        edgeCases: intent.edgeCases,
        decisions: intent.decisions,
        verification: intent.verification,
        implementationContext: intent.implementationContext ? { currentBehavior: intent.implementationContext } : undefined,
        context: intent.context,
    });
}

/**
 * The spec fields a sync record tracks one by one, with the words a person reads for each. Keys are
 * the canonical snapshot's; the two choice keys share one label.
 */
export const SYNCED_FIELD_LABELS: Record<string, string> = {
    title: 'Title', severity: 'Severity', objective: 'Objective', currentState: 'Current State',
    implementationContext: 'Implementation Context', outcomes: 'Outcomes', scope: 'Scope',
    constraints: 'Constraints', edgeCases: 'Edge Cases', healthMetrics: 'Health Metrics',
    verification: 'Verification', decisions: 'Decisions',
    productChoices: 'Product choices', productChoiceReadinessUnknown: 'Product choices',
};

/**
 * One short fingerprint per tracked field, as the file reads back (rehearsal run 3, finding F4).
 * With these in the sync record, a pull that replaces local edits names only the fields the person
 * edited, not fields the workspace changed in the meantime. Client bookkeeping, like `syncedBody`.
 */
export function fieldFingerprints(intent: LocalIntent): Record<string, string> {
    const snapshot = bodySnapshot(intent) as unknown as Record<string, unknown>;
    return Object.fromEntries(Object.keys(SYNCED_FIELD_LABELS).map(key => [
        key, createHash('sha256').update(JSON.stringify(snapshot[key] ?? null)).digest('hex').slice(0, 8),
    ]));
}

/** The labels of the tracked fields whose fingerprints differ between two records. */
export function differingFieldLabels(a: Record<string, string>, b: Record<string, string>): string[] {
    return [...new Set(Object.keys(SYNCED_FIELD_LABELS).filter(key => a[key] !== b[key]).map(key => SYNCED_FIELD_LABELS[key]))];
}

/** The fingerprint of a file's content as it would read back. */
export function contentFingerprint(content: string): string {
    return bodyFingerprint(parseIntentMarkdown(content));
}

export interface RenderIntentFileInput {
    /** Final field values: the caller has already merged anything the server settled. */
    fields: IntentFields;
    id: string;
    version: number;
    status: string;
    created?: string;
    specVersion?: string;
    source?: string;
    origin?: string | null;
    authorization?: string | null;
    authorizationNote?: string | null;
    /** Connected writes only. Stamped verbatim from the server; never computed here. */
    repoBodyRevision?: string | null;
    /** Connected writes only: stamp the fingerprint of what this write leaves in the file. */
    stampSyncedBody?: boolean;
    /** The file being replaced, on an update. Its confirmations and author content are carried. */
    previous?: string | null;
    /** false: carry only the previous file's confirmations, not its author content. A pull with
     *  --discard-local, and the authorized-body comparison in revision-sync.ts, use this. */
    keepAuthorContent?: boolean;
    /** true: also carry frontmatter keys no field holds. Local saves only (author-frontmatter.ts). */
    keepAuthorFrontmatter?: boolean;
    /** The confirmations to write, instead of the previous file's (revision-sync.ts). */
    confirmations?: Record<string, unknown>[];
}

export interface RenderedIntentFile {
    content: string;
    verdict: ReadinessVerdict;
    /** Author text kept because no field holds it, and text dropped because a field now would. */
    kept: string[];
    dropped: string[];
    /** Text in a field's section that no field held, and that this file does not have. */
    lost: LostText[];
    /** Frontmatter keys kept, and keys the previous file held that this one does not. */
    keptFrontmatter: string[];
    removedFrontmatter: string[];
    /** Evidence links taken off, because the item they pointed at is no longer told apart. */
    unlinkedEvidence: string[];
    syncedBody?: string;
    syncedFields?: Record<string, string>;
}

/** Whether the file being replaced already declares this scope in its frontmatter, where a local
 *  save keeps it. Moving it to `## Scope` would hide it from tools that read only the standard. */
function scopeStaysInFrontmatter(input: RenderIntentFileInput): boolean {
    if (!input.keepAuthorFrontmatter || input.previous == null || !input.fields.scope) return false;
    try {
        const declared = readFrontmatterScope(parseFrontmatter(input.previous).data.scope);
        return !!declared && isDeepStrictEqual(declared, readFrontmatterScope(input.fields.scope));
    } catch {
        return false;
    }
}

/**
 * What this write takes out of the previous file even where no field changed: text the carrying code
 * knows no place for. Found by writing the file's own fields back over it.
 */
export function quietLosses(input: RenderIntentFileInput, asFields: (intent: LocalIntent) => IntentFields): { removed: RemovedText[]; ticks: boolean } {
    if (input.previous == null) return { removed: [], ticks: false };
    const unticked = input.previous.replace(/^(\s*[-*+]\s+)\[[xX]\]/gm, '$1[ ]');
    const written = renderIntentFile(input).content;
    const previous = asWrittenNow(unticked, written);
    const own = renderIntentFile({ ...input, fields: asFields(parseIntentMarkdown(previous)), previous, stampSyncedBody: false, confirmations: undefined }).content;
    // The save can write a line again that the file held in a section not in effect.
    const gone = new Set(removedText(previous, written).flatMap(({ section, lines }) => (lines.length ? lines : ['']).map(line => `${section}\u0000${line}`)));
    const removed = removedText(previous, own)
        .map(({ section, lines }) => ({ section, lines: lines.filter(line => gone.has(`${section}\u0000${line}`)), heading: !lines.length }))
        .filter(({ section, lines, heading }) => lines.length || (heading && gone.has(`${section}\u0000`)))
        .map(({ section, lines }) => ({ section, lines }));
    return { removed, ticks: unticked !== input.previous };
}

export function renderIntentFile(input: RenderIntentFileInput): RenderedIntentFile {
    const verdict = computeReadinessVerdict(input.fields);
    const scopeStays = scopeStaysInFrontmatter(input);
    const fields = scopeStays ? { ...input.fields, scope: undefined } : input.fields;
    const render = (syncedBody?: string, syncedFields?: Record<string, string>) => {
        let content = formatIntentMd(
            { ...fields, id: input.id },
            {
                version: input.version,
                status: input.status,
                created: input.created,
                readiness: formatReadinessFrontmatter(verdict),
                specVersion: input.specVersion,
                source: input.source,
                repoBodyRevision: input.repoBodyRevision ?? undefined,
                syncedBody,
                syncedFields,
                origin: input.origin,
                authorization: input.authorization,
                authorizationNote: input.authorizationNote,
            },
        );
        // Carry existing confirmations across the rewrite. The incoming fields by design have no
        // `confirmations` (a confirmation cannot be minted in the write that authored the field),
        // so without this the next write deletes every confirmation the file holds. They are
        // re-validated on read, so a write that changed the field text leaves them stale, not live.
        // ONLY on an update: a create is a different intent, and the old file's confirmations
        // vouch for a different intent's text.
        const prior = input.confirmations ?? (input.previous != null ? parseIntentMarkdown(input.previous).confirmations ?? [] : []);
        if (prior.length) content = spliceConfirmationsSection(content, renderConfirmationsSection(prior as never));
        const frontmatter = input.previous != null
            ? carryAuthorFrontmatter(input.previous, content, input.keepAuthorFrontmatter === true, { clearsScope: input.fields.scope !== undefined && !readFrontmatterScope(input.fields.scope) })
            : { content, carried: [], removed: [], unlinked: [] };
        content = frontmatter.content;
        const keys = { keptFrontmatter: frontmatter.carried, removedFrontmatter: frontmatter.removed, unlinkedEvidence: frontmatter.unlinked };
        // Author text the spec has no field for survives the rewrite (author-content.ts).
        if (input.previous != null && input.keepAuthorContent !== false) {
            const { carried, dropped, lost, content: withAuthor } = carryAuthorContent(input.previous, content, { keepInFields: input.keepAuthorFrontmatter === true });
            // Carried text must never change what the file says. No known case does; if one turns up,
            // the spec wins and the reply names what was left out.
            return contentFingerprint(withAuthor) === contentFingerprint(content)
                ? { content: withAuthor, kept: carried, dropped, lost, ...keys }
                : { content, kept: [] as string[], dropped: [...dropped, ...carried], lost, ...keys };
        }
        return { content, kept: [] as string[], dropped: [] as string[], lost: [] as LostText[], ...keys };
    };
    if (!input.stampSyncedBody) return { ...render(), verdict };
    // The fingerprint reads neither `syncedBody` nor timestamps, so rendering once to measure and
    // again to stamp gives the same body both times.
    const measured = parseIntentMarkdown(render().content);
    const syncedBody = bodyFingerprint(measured);
    const syncedFields = fieldFingerprints(measured);
    return { ...render(syncedBody, syncedFields), verdict, syncedBody, syncedFields };
}
