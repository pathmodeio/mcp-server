/**
 * Push a saved spec to the workspace, in the order that makes a retry repair rather than duplicate.
 *
 * Three legs, and the split between them is the whole design:
 *
 *   1. **Identity** (create or update). The only leg allowed to fail the save. It settles what this
 *      spec IS and returns the server's opaque version token.
 *   2. **The file write**, via `onIdentitySettled`, immediately after leg 1 and BEFORE the rest.
 *   3. **Enrichment** (decisions, implementation context). These report; they never fail the save.
 *
 * Why the file cannot wait until every leg succeeds: the write is what puts `specVersion` on disk,
 * and `specVersion` on disk is what makes the NEXT save an update. Defer the write and a failure in
 * leg 3 leaves a cloud record with no local token — so the next save looks like a first save and
 * creates a SECOND intent. Refusing to write would not prevent divergence, it would manufacture
 * duplicates, which is worse than the state it was avoiding.
 *
 * Enrichment goes through dedicated endpoints rather than fields on create because each is validated
 * there: evidence ids are checked against the workspace so provenance cannot be fabricated, and
 * implementation context is stamped with its source so unpromoted agent content stays out of the
 * grading rubric. Riding along on create would bypass both.
 *
 * A failed enrichment leg is recoverable by saving again: its content is already in the local file,
 * and the retry is an update.
 */

import { createHash } from 'crypto';
import { appendDecisions, findMatchingDecision, type DecisionLike } from '../../intentspec-format/decisionIdentity';

/** A decision as intent.md and the decisions endpoint both carry it. */
export interface PushDecision { choice: string; reason: string; ruledOut?: string; reopenTrigger?: string }

export function guestResultLines(result: Pick<SettledIdentity, 'guestResultMessages' | 'guestResultMessagesUnavailable'>) {
    if (result.guestResultMessagesUnavailable) return ['Open the member question page to copy any guest result messages.'];
    return (result.guestResultMessages ?? []).map(({ name, message }) => `Message for ${JSON.stringify(name)} (name not verified):\n${message}\n`);
}

/** What identity settles to. `origin`/`authorization` ride along because the file's gate has to
 *  come from the server rather than be inferred locally: a v1 create is stamped agent-authored and
 *  pending by the API, and a client that guessed would drift the day that policy changed. */
export interface SettledIdentity {
    guestResultMessagesUnavailable?: boolean;
    guestResultMessages?: { name: string; message: string }[];
    repoChoiceReviewVersion?: number;
    appliedFromRepoBodyRevision?: string;
    rebasedFromRepoBodyRevision?: string;
    id: string;
    specVersion?: string;
    repoBodyRevision?: string | null;
    origin?: string | null;
    authorization?: string | null;
    /** The reviewer's note. `null` is meaningful and distinct from absent: it means the workspace
     *  currently holds no note, so a mirror must CLEAR the one it has. Absent means the server did
     *  not speak (local mode, or an older API), and the file's own value stands. */
    authorizationNote?: string | null;
    /** The workspace decision log as this write left it. Absent when the server did not say. */
    decisions?: PushDecision[];
}

export interface PushClient {
    getWorkspace?(): Promise<{ capabilities?: { repoChoiceReview?: number } }>;
    createIntent(input: any): Promise<SettledIdentity>;
    /** Used to recover when a create commits but its response is lost. */
    getIntent?(id: string): Promise<SettledIdentity>;
    /** The workspace this client authenticates against, used to scope a rebind id. */
    readonly workspaceId?: string;
    readonly apiUrl?: string;
    getIntentChangeRequest?(intentId: string, requestId: string): Promise<{ changeRequest?: { status?: string; targetField?: string; expectedOldValue?: unknown; baseRepoBodyRevision?: string; appliedRepoBodyRevision?: string } }>;
    updateIntent(id: string, input: any): Promise<SettledIdentity>;
    recordDecision(intentId: string, input: any): Promise<unknown>;
    saveImplementationContext(intentId: string, input: any): Promise<unknown>;
}

/**
 * A retry-stable id for rebinding a spec into a workspace that has never seen it.
 *
 * Derived, not random, and that is the whole point. The create below can COMMIT and lose
 * its response; the frontmatter still holds the old workspace's id, so the next run takes
 * the same 404 path and would mint a second intent. Deriving the id from the source id and
 * the destination workspace means the retry computes the SAME id, the server answers
 * INTENT_ID_TAKEN, and we adopt the record we already made instead of forking one.
 *
 * Scoped to the destination workspace so adopting one repository into two workspaces
 * produces two distinct records rather than colliding on one.
 *
 * `attempt` exists because scoping prevents accidental collisions, not deliberate ones: the
 * create API accepts caller-supplied UUIDs, so anyone who knows a source id and a workspace
 * id can precompute this and occupy it in THEIR workspace. That does not leak anything —
 * getIntent stays workspace-authorized — but it would wedge the rebind forever. Walking a
 * deterministic sequence routes around an occupied id while keeping every attempt
 * reproducible, so a retry still lands on the record a lost response already created.
 */
export function deriveRebindId(sourceId: string, workspaceId: string, attempt = 0): string {
    const h = createHash('sha256')
        .update(`pathmode:rebind:${sourceId}:${workspaceId}:${attempt}`)
        .digest('hex');
    // Shape the digest as a v5 UUID so it satisfies the same uuid validation as any other id.
    const v = h.slice(0, 32).split('');
    v[12] = '5';
    v[16] = ((parseInt(v[16], 16) & 0x3) | 0x8).toString(16);
    const u = v.join('');
    return `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20)}`;
}

/**
 * How many derived ids a rebind will try before giving up.
 *
 * Each one must be occupied in a DIFFERENT workspace to be skipped, which takes deliberate
 * precomputation per attempt. A small bound is enough to route around that while keeping the
 * failure loud rather than looping.
 */
const REBIND_ATTEMPTS = 4;

/**
 * Create this spec in a workspace that has never seen it, idempotently.
 *
 * Retry stability is the whole point: the create below can COMMIT and lose its response,
 * and the frontmatter still names the old workspace, so the next run arrives here again. A
 * derived id means that run recomputes the same one, is told INTENT_ID_TAKEN, and adopts
 * the record it already made instead of minting a second.
 *
 * `getIntent` is what separates the two reasons an id is taken, and it stays
 * workspace-authorized: 200 means the row is ours from a lost response, 404 means someone
 * else's workspace holds that id. Only the second advances to the next attempt, so this can
 * never read or overwrite a record belonging to another workspace.
 */
async function rebindIntent(input: {
    client: PushClient;
    sourceId: string;
    workspaceId: string;
    payload: Record<string, unknown>;
    notFound: unknown;
}): Promise<SettledIdentity> {
    const { client, sourceId, workspaceId, payload } = input;

    for (let attempt = 0; attempt < REBIND_ATTEMPTS; attempt++) {
        const rebindId = deriveRebindId(sourceId, workspaceId, attempt);
        try {
            return await client.createIntent({ ...payload, id: rebindId });
        } catch (createError: any) {
            if (createError?.code !== 'INTENT_ID_TAKEN' || !client.getIntent) throw createError;

            try {
                // Ours, from a create that committed and lost its response.
                return await client.getIntent(rebindId);
            } catch (readError: any) {
                // Not ours: another workspace holds this id. Never overwrite it; derive the
                // next one. Anything other than "not found" is a real failure.
                if (readError?.status !== 404) throw readError;
            }
        }
    }

    throw new Error(
        `Could not rebind this spec into the destination workspace: ${REBIND_ATTEMPTS} derived ` +
        `identities are already in use by other workspaces. Remove the cloud identity from the ` +
        `file's frontmatter and save again to create a fresh record.`
    );
}

export interface PushSpecInput {
    client: PushClient;
    /** Local id, used when the server does not hand back its own. */
    id: string;
    /** Present when this file is already cloud-backed; drives update-vs-create and 409 protection. */
    existingSpecVersion?: string;
    /** The workspace this save is destined for. Overrides the client's own workspace when
     *  rebinding a file whose cloud identity belongs to a DIFFERENT workspace; see the 404
     *  recovery below. Falls back to `client.workspaceId`, so every caller gets the
     *  idempotent path rather than only the one that remembers to pass it. */
    destinationWorkspaceId?: string;
    payload: Record<string, unknown>;
    /** Decisions to record. The workspace log only grows through this path: the endpoint appends and
     *  dedupes by content, and PATCH carries no decisions, so omitting one here never removes it. */
    decisions?: PushDecision[];
    implementationContext?: string;
    /** The exact structured PM request this save is applying. It rides on every write leg because
     *  the material change may live in the body, decisions, or implementation context. */
    changeRequest?: { id: string; baseRepoBodyRevision: string };
    /** Called once identity is settled, before any enrichment. This is the file write. */
    onIdentitySettled: (result: { canonicalIntent?: Record<string, unknown>; canonicalId: string; specVersion?: string; sourceUrl: string; origin?: string | null; authorization?: string | null; authorizationNote?: string | null; decisions?: PushDecision[]; repoBodyRevision?: string | null }) => void;
}

export type PushSpecResult =
    | { ok: true; guestResultMessagesUnavailable?: boolean; guestResultMessages?: SettledIdentity['guestResultMessages']; rebasedFromRepoBodyRevision?: string; appliedFromRepoBodyRevision?: string; canonicalId: string; specVersion?: string; sourceUrl: string; didNotTravel: string[] }
    | { ok: false; error: string; code?: string; products?: { id: string; name: string; isExample?: boolean }[] };

/** The server's own words for a refused enrichment leg. Without them a 409 and a dropped connection
 *  read the same, and the one cause that repeats on every save cannot be told from a blip. */
function refusalReason(e: unknown): string {
    const message = e instanceof Error ? e.message.trim() : '';
    return message ? ` (${message.slice(0, 160)})` : '';
}

export async function pushSpec(input: PushSpecInput): Promise<PushSpecResult> {
    const { client, id, existingSpecVersion, payload } = input;
    // Confirmations are cloud-authored judgment. They are deliberately absent from the
    // intent_save tool shape, and this last boundary keeps a future caller from accidentally
    // turning a repo push into a replace-all confirmation import.
    const identityPayload = { ...payload };
    delete identityPayload.confirmations;

    let canonicalId: string;
    let specVersion: string | undefined;
    let sourceUrl: string;
    let origin: string | null | undefined;
    let authorization: string | null | undefined;
    let authorizationNote: string | null | undefined;
    let repoBodyRevision: string | null | undefined;
    let canonicalIntent: SettledIdentity | undefined;
    let settledDecisions: PushDecision[] | undefined;
    let choiceApply = false;
    // A decision request is applied by the server from the request itself. Through this path the
    // log otherwise only grows (the decisions endpoint appends and dedupes), so a remove or replace
    // had no writer and stayed open however the agent edited intent.md.
    let decisionApply = false;
    let decisionTarget: unknown;
    let choiceWrite = identityPayload.productChoices !== undefined;

    try {
        if (input.changeRequest) {
            const request = await client.getIntentChangeRequest?.(id, input.changeRequest.id);
            choiceApply = request?.changeRequest?.targetField === 'productChoices';
            decisionApply = request?.changeRequest?.targetField === 'decisions';
            decisionTarget = request?.changeRequest?.expectedOldValue;
            choiceWrite ||= choiceApply;
        }
        if (choiceWrite) {
            const workspace = await client.getWorkspace?.();
            if (workspace?.capabilities?.repoChoiceReview !== 1) throw new Error('This server does not support repository choice review yet; nothing was saved.');
        }
        if (input.changeRequest && !existingSpecVersion) {
            throw new Error('A change request must update its existing cloud-backed intent. Refresh the local identity before saving.');
        }
        // On create the local id travels with the spec. Promotion must not change identity: a
        // keyless author may already have stamped `intent/<uuid>` on a branch, and a new id would
        // quietly break the merge resolution that stamp exists for.
        let saved: SettledIdentity;
        if (existingSpecVersion) {
            let expectedVersion = existingSpecVersion;
            let applyRepoBodyRevision: string | null | undefined;
            if (input.changeRequest) {
                // Evidence/review metadata can move specVersion without changing intent.md.
                // Refresh only against the exact body the PM judged; the subsequent write still
                // carries both CAS fences, so a concurrent body change cannot be overwritten.
                // A server-side apply owns its base check: it answers a retry whose response was
                // lost with the revision it already settled, and records a stale base for the PM.
                const current = await client.getIntent?.(id);
                if (!current?.specVersion || (!choiceApply && !decisionApply && current.repoBodyRevision !== input.changeRequest.baseRepoBodyRevision)) {
                    throw new Error('The change request base revision is no longer current or could not be verified. Re-read the proposal and request before saving.');
                }
                expectedVersion = current.specVersion;
                if (choiceApply || decisionApply) applyRepoBodyRevision = current.repoBodyRevision;
            }
            try {
                saved = await client.updateIntent(id, {
                    ...identityPayload,
                    expectedVersion,
                    ...(choiceApply || decisionApply ? { applyRepoBodyRevision } : {}),
                    ...(input.changeRequest ? {
                        changeRequestId: input.changeRequest.id,
                        expectedRepoBodyRevision: input.changeRequest.baseRepoBodyRevision,
                    } : {}),
                });
            } catch (e: any) {
                // The frontmatter says this file is cloud-backed, but THIS workspace holds no
                // such record. Adopting a repository into a SECOND workspace reaches here every
                // time: the id and specVersion on disk belong to the workspace it was adopted
                // into before, `/intents/[id]` scopes by workspace, so the update 404s — and by
                // then adopt has already written the credential and the project entries, leaving
                // the repo bound to the new workspace with its intent pointing at the old one.
                // The file is authoritative, so create the record here instead of dead-ending.
                //
                // Without the local id, deliberately. `id` is a primary key, so the previous
                // workspace still holds it and reusing it answers 409 INTENT_ID_TAKEN. The server
                // assigns a fresh one and onIdentitySettled rewrites the frontmatter to match.
                if (e?.status === 404 && !input.changeRequest) {
                    // Without the local id: it is a primary key, so the previous workspace still
                    // holds it and reusing it answers 409 INTENT_ID_TAKEN. A DERIVED id rather
                    // than a fresh random one, because this create can commit and lose its
                    // response: the frontmatter still points at the old workspace, so the retry
                    // lands here again, recomputes the same id, and adopts the record it already
                    // made instead of minting a second one.
                    // Every caller, not just the one that passes it explicitly. Without a
                    // destination workspace there is no retry-stable id to create under, and a
                    // bare create would mint a fresh record on every retry — so refuse the
                    // recovery instead, and let the original 404 stand.
                    const destinationWorkspaceId =
                        input.destinationWorkspaceId || client.workspaceId;
                    if (!destinationWorkspaceId) throw e;

                    saved = await rebindIntent({
                        client,
                        sourceId: id,
                        workspaceId: destinationWorkspaceId,
                        payload: identityPayload,
                        notFound: e,
                    });
                } else {
                    throw e;
                }
            }
        } else {
            try {
                saved = await client.createIntent({ ...identityPayload, id });
            } catch (e: any) {
                // The create may have COMMITTED and lost its response — a dropped connection after
                // the insert. Retrying then hits INTENT_ID_TAKEN forever, and because specVersion
                // never reached the file every later save also looks like a first save. Since WE
                // chose the id, a taken id in our own workspace is our own record: adopt it.
                if (e?.code === 'INTENT_ID_TAKEN' && client.getIntent) {
                    saved = await client.getIntent(id);
                } else {
                    throw e;
                }
            }
        }
        if (choiceWrite) {
            if (saved.repoChoiceReviewVersion !== 1) throw new Error('The server did not acknowledge the choice contract. Refresh the intent before retrying; the local file was not changed.');
            canonicalIntent = saved;
        }
        canonicalId = saved.id || id;
        specVersion = saved.specVersion;
        origin = saved.origin;
        authorization = saved.authorization;
        authorizationNote = saved.authorizationNote;
        repoBodyRevision = saved.repoBodyRevision;
        if (Array.isArray(saved.decisions)) settledDecisions = saved.decisions;
        sourceUrl = new URL(`/intent/${encodeURIComponent(canonicalId)}`, client.apiUrl ?? 'https://www.pathmode.io').href;
    } catch (e: any) {
        // Keep the structured detail. PRODUCT_REQUIRED carries the candidate products so the agent can
        // ask which one and retry; a flattened message leaves it with nothing to act on.
        const products = Array.isArray(e?.body?.products) ? e.body.products : undefined;
        return {
            ok: false,
            error: String(e?.message || e),
            ...(e?.code ? { code: e.code } : {}),
            ...(products ? { products } : {}),
        };
    }

    // A request is applied alone, so the revision a reviewer authorizes next is exactly the change
    // they asked for: the server wrote the answer's decision, or the requested decision change.
    // Re-posting the local list after a decision apply would also put back a decision just removed.
    const appliedAlone = choiceApply || decisionApply;
    const decisionsToRecord = appliedAlone ? [] : input.decisions ?? [];
    // The file mirrors the log the workspace will hold once the decision leg below has run, not the
    // list this save happened to carry: a decision a PM's choice answer added is judgment the agent
    // never authored, and a save that did not mention it must not strip it from intent.md.
    input.onIdentitySettled({ canonicalId, specVersion, sourceUrl, origin, authorization, authorizationNote, repoBodyRevision,
        ...(canonicalIntent ? { canonicalIntent: { ...canonicalIntent } } : {}),
        ...(settledDecisions ? { decisions: appendDecisions(settledDecisions, decisionsToRecord) } : {}),
    });

    const didNotTravel: string[] = [];
    if (decisionApply && settledDecisions) {
        for (const d of input.decisions ?? []) {
            // Recorded, or the very decision the request removed or replaced.
            if (findMatchingDecision(settledDecisions, d) || (decisionTarget && findMatchingDecision([decisionTarget as DecisionLike], d))) continue;
            didNotTravel.push(`decision "${d.choice.slice(0, 40)}" — not recorded: a change request is applied on its own; if this is a separate decision, save again to record it`);
        }
    }
    let pendingChangeRequest = input.changeRequest;
    if (pendingChangeRequest && input.client.getIntentChangeRequest) {
        try {
            const settled = await input.client.getIntentChangeRequest(canonicalId, pendingChangeRequest.id);
            if (settled.changeRequest?.status !== 'open') pendingChangeRequest = undefined;
        } catch {
            // Keep the original context. The write endpoint still performs the authoritative lock
            // and stale-base check; a failed observation must not silently drop that guard.
        }
    }

    for (const d of decisionsToRecord) {
        try {
            await client.recordDecision(canonicalId, {
                choice: d.choice,
                reason: d.reason,
                ruledOut: d.ruledOut,
                ...(d.reopenTrigger ? { reopenTrigger: d.reopenTrigger } : {}),
                ...(pendingChangeRequest ? {
                    changeRequestId: pendingChangeRequest.id,
                    expectedRepoBodyRevision: pendingChangeRequest.baseRepoBodyRevision,
                } : {}),
            });
        } catch (e) {
            didNotTravel.push(`decision "${d.choice.slice(0, 40)}"${refusalReason(e)} — save again to retry`);
            continue;
        }
        if (pendingChangeRequest && input.client.getIntentChangeRequest) {
            try {
                const settled = await input.client.getIntentChangeRequest(canonicalId, pendingChangeRequest.id);
                if (settled.changeRequest?.status !== 'open') pendingChangeRequest = undefined;
            } catch {
                // The decision already persisted. A failed observation cannot turn that successful
                // write into a false enrichment failure; the final status read reports uncertainty.
            }
        }
    }

    if (!appliedAlone && input.implementationContext?.trim()) {
        try {
                // State the version this was gathered against, so a spec that moved between the
                // identity write and here is a 409 rather than context describing a spec that is gone.
                await client.saveImplementationContext(canonicalId, {
                    currentBehavior: input.implementationContext,
                    ...(specVersion ? { expectedSpecVersion: specVersion } : {}),
                    ...(pendingChangeRequest ? {
                        changeRequestId: pendingChangeRequest.id,
                        expectedRepoBodyRevision: pendingChangeRequest.baseRepoBodyRevision,
                    } : {}),
                });
        } catch (e) {
            didNotTravel.push(`implementation context${refusalReason(e)} — call record_implementation_context to retry`);
        }
    }

    if (pendingChangeRequest && input.client.getIntentChangeRequest) {
        try {
            const finalRequest = await input.client.getIntentChangeRequest(canonicalId, pendingChangeRequest.id);
            if (finalRequest.changeRequest?.status === 'open') {
                didNotTravel.push(`change request ${pendingChangeRequest.id} remains open — the synced revision did not satisfy it`);
            } else if (finalRequest.changeRequest?.status === 'superseded') {
                didNotTravel.push(`change request ${pendingChangeRequest.id} was superseded — re-read it before making another change`);
            }
        } catch {
            didNotTravel.push(`change request ${pendingChangeRequest.id} status could not be confirmed`);
        }
    }

    return { ok: true, canonicalId, specVersion, sourceUrl, didNotTravel,
        ...(choiceApply && canonicalIntent?.guestResultMessagesUnavailable ? { guestResultMessagesUnavailable: true } : {}),
        ...(choiceApply && canonicalIntent?.guestResultMessages?.length ? { guestResultMessages: canonicalIntent.guestResultMessages } : {}),
        ...(canonicalIntent?.rebasedFromRepoBodyRevision ? {
            rebasedFromRepoBodyRevision: canonicalIntent.rebasedFromRepoBodyRevision,
            appliedFromRepoBodyRevision: canonicalIntent.appliedFromRepoBodyRevision,
        } : {}),
    };
}
