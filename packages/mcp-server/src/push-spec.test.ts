/**
 * The ordering guarantee, held by a test rather than a comment.
 *
 * The file write happens immediately after identity and before enrichment. Move it to the end — a
 * natural-looking tidy-up — and a failure in a late leg leaves a cloud record with no local
 * specVersion, so the next save looks like a first save and creates a SECOND intent. That failure is
 * silent and shows up weeks later as duplicate intents nobody can explain.
 */

import { describe, it, expect, vi } from 'vitest';
import { pushSpec, deriveRebindId, type PushClient } from './push-spec';

const PAYLOAD = { title: 'Add password reset', objective: 'Recover access without support.' };
const DECISION = { choice: 'Use provider idempotency keys', reason: 'Survives a lost response' };

function client(over: Partial<PushClient> = {}, log?: string[]): PushClient {
    return {
        workspaceId: 'ws-client',
        createIntent: vi.fn(async () => { log?.push('create'); return { id: 'cloud-uuid', specVersion: 'v1' }; }),
        updateIntent: vi.fn(async () => { log?.push('update'); return { id: 'cloud-uuid', specVersion: 'v2' }; }),
        recordDecision: vi.fn(async () => { log?.push('decision'); }),
        saveImplementationContext: vi.fn(async () => { log?.push('context'); }),
        ...over,
    };
}

describe('pushSpec ordering', () => {
    it('keeps review links on the environment where the intent was saved', async () => {
        const onIdentitySettled = vi.fn();
        const result = await pushSpec({
            client: client({ apiUrl: 'https://pilot.example.test' }),
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled,
        });
        const sourceUrl = 'https://pilot.example.test/intent/cloud-uuid';
        expect(result).toMatchObject({ ok: true, sourceUrl });
        expect(onIdentitySettled).toHaveBeenCalledWith(expect.objectContaining({ sourceUrl }));
    });

    it('writes the file after identity and BEFORE enrichment', async () => {
        const log: string[] = [];
        await pushSpec({
            client: client({}, log),
            id: 'local-id',
            payload: PAYLOAD,
            decisions: [DECISION],
            implementationContext: 'Reset is admin-only today.',
            onIdentitySettled: () => log.push('write'),
        });

        expect(log).toEqual(['create', 'write', 'decision', 'context']);
    });

    it('still writes the file when a late leg fails, so the retry is an update not a duplicate', async () => {
        const log: string[] = [];
        const r = await pushSpec({
            client: client({ recordDecision: vi.fn(async () => { throw new Error('rejected'); }) }, log),
            id: 'local-id',
            payload: PAYLOAD,
            decisions: [DECISION],
            onIdentitySettled: (res) => { log.push('write'); expect(res.specVersion).toBe('v1'); },
        });

        expect(log).toContain('write');
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.didNotTravel).toHaveLength(1);
        expect(r.didNotTravel[0]).toContain('save again to retry');
    });

    it('does NOT write the file when identity itself fails', async () => {
        const onIdentitySettled = vi.fn();
        const r = await pushSpec({
            client: client({ createIntent: vi.fn(async () => { throw new Error('PRODUCT_REQUIRED'); }) }),
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled,
        });

        expect(onIdentitySettled).not.toHaveBeenCalled();
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.error).toContain('PRODUCT_REQUIRED');
    });

    it('updates with the precondition when the file is already cloud-backed', async () => {
        const updateIntent = vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3' }));
        const createIntent = vi.fn();
        await pushSpec({
            client: client({ updateIntent, createIntent: createIntent as any }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(createIntent).not.toHaveBeenCalled();
        expect(updateIntent).toHaveBeenCalledWith('cloud-uuid', expect.objectContaining({ expectedVersion: 'v2' }));
    });

    // Adopting a repository into a SECOND workspace: the id and specVersion on disk belong
    // to the workspace it was adopted into before, and /intents/[id] scopes by workspace, so
    // the update 404s. By then adopt has already written the credential and project entries,
    // so dead-ending leaves the repo bound to the new workspace with its intent pointing at
    // the old one.
    it('creates the record here when this workspace has no such intent', async () => {
        const notFound = Object.assign(new Error('API error (404): Intent not found'), {
            status: 404,
        });
        const updateIntent = vi.fn(async () => { throw notFound; });
        const createIntent = vi.fn(async () => ({ id: 'fresh-uuid', specVersion: 'v1' }));
        const settled: { canonicalId?: string } = {};

        const result = await pushSpec({
            client: client({ updateIntent, createIntent }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: s => { settled.canonicalId = s.canonicalId; },
        });

        expect(result.ok).toBe(true);
        expect(createIntent).toHaveBeenCalled();
        // Never the stale id: it is a primary key, so the previous workspace still holds it
        // and reusing it answers 409 INTENT_ID_TAKEN. A DERIVED one instead, so a retry
        // after a lost response recomputes it rather than minting a second record.
        const created = (createIntent.mock.calls[0] as any[])[0];
        expect(created.id).not.toBe('cloud-uuid');
        // No destinationWorkspaceId here, so it falls back to the client's own workspace.
        expect(created.id).toBe(deriveRebindId('cloud-uuid', 'ws-client', 0));
        // The frontmatter follows the server's new identity.
        expect(settled.canonicalId).toBe('fresh-uuid');
    });

    it('replays a lost rebind response onto the same record instead of forking one', async () => {
        const notFound = Object.assign(new Error('404'), { status: 404 });
        const taken = Object.assign(new Error('409'), { code: 'INTENT_ID_TAKEN' });
        // Run 1 committed the create and lost its response, so the frontmatter still holds
        // the OLD workspace's id and run 2 takes the same 404 path.
        const createIntent = vi.fn(async () => { throw taken; });
        const getIntent = vi.fn(async () => ({ id: 'rebound-uuid', specVersion: 'v1' }));

        const result = await pushSpec({
            client: client({
                updateIntent: vi.fn(async () => { throw notFound; }),
                createIntent,
                getIntent,
            }),
            id: 'old-workspace-id',
            existingSpecVersion: 'v2',
            destinationWorkspaceId: 'ws-2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(result.ok).toBe(true);
        // The id it retried with is derived, so run 2 computed what run 1 created.
        const attempted = (createIntent.mock.calls[0] as any[])[0].id;
        expect(attempted).toBe(deriveRebindId('old-workspace-id', 'ws-2'));
        expect(getIntent).toHaveBeenCalledWith(attempted);
    });

    it('derives a different record per destination workspace', () => {
        // Adopting one repository into two workspaces must not collide on one record.
        expect(deriveRebindId('same-source', 'ws-a')).not.toBe(deriveRebindId('same-source', 'ws-b'));
        expect(deriveRebindId('same-source', 'ws-a')).toBe(deriveRebindId('same-source', 'ws-a'));
        expect(deriveRebindId('s', 'w')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    // Only adopt.ts passed destinationWorkspaceId; intent_save did not, so its 404 fallback
    // still minted a fresh record on every retry. The workspace the client authenticates
    // against is the destination, so every caller gets the idempotent path.
    it('uses the client workspace when the caller supplies none', async () => {
        const notFound = Object.assign(new Error('404'), { status: 404 });
        const createIntent = vi.fn(async () => ({ id: 'rebound', specVersion: 'v1' }));

        await pushSpec({
            client: client({ updateIntent: vi.fn(async () => { throw notFound; }), createIntent }),
            id: 'old-id',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect((createIntent.mock.calls[0] as any[])[0].id)
            .toBe(deriveRebindId('old-id', 'ws-client', 0));
    });

    it('refuses the recovery rather than duplicating when no workspace is known', async () => {
        const notFound = Object.assign(new Error('404'), { status: 404 });
        const createIntent = vi.fn();

        const result = await pushSpec({
            client: { ...client({ updateIntent: vi.fn(async () => { throw notFound; }) }), workspaceId: undefined },
            id: 'old-id',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        // A bare create would mint a new record on every retry. Failing is the safe answer.
        expect(result.ok).toBe(false);
        expect(createIntent).not.toHaveBeenCalled();
    });

    // The create API accepts caller-supplied UUIDs, so a derived id can be deliberately
    // occupied in someone else's workspace. That must not wedge the rebind forever.
    it('routes around an id another workspace has preclaimed', async () => {
        const notFound = Object.assign(new Error('404'), { status: 404 });
        const taken = Object.assign(new Error('409'), { code: 'INTENT_ID_TAKEN' });
        const occupied = deriveRebindId('old-id', 'ws-client', 0);

        const createIntent = vi.fn(async (input: any) => {
            if (input.id === occupied) throw taken;
            return { id: input.id, specVersion: 'v1' };
        });
        // Workspace-authorized: the preclaimed row is not ours, so reading it 404s.
        const getIntent = vi.fn(async () => { throw notFound; });

        const result = await pushSpec({
            client: client({ updateIntent: vi.fn(async () => { throw notFound; }), createIntent, getIntent }),
            id: 'old-id',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(result.ok).toBe(true);
        // Moved to the next derived id, never read or wrote the occupied one.
        expect((createIntent.mock.calls[1] as any[])[0].id)
            .toBe(deriveRebindId('old-id', 'ws-client', 1));
    });

    it('still adopts its own record when the taken id IS ours', async () => {
        const notFound = Object.assign(new Error('404'), { status: 404 });
        const taken = Object.assign(new Error('409'), { code: 'INTENT_ID_TAKEN' });
        const getIntent = vi.fn(async () => ({ id: 'ours', specVersion: 'v1' }));

        const result = await pushSpec({
            client: client({
                updateIntent: vi.fn(async () => { throw notFound; }),
                createIntent: vi.fn(async () => { throw taken; }),
                getIntent,
            }),
            id: 'old-id',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(result.ok).toBe(true);
        expect(getIntent).toHaveBeenCalledTimes(1);
    });

    it('does not turn a real update failure into a duplicate', async () => {
        const conflict = Object.assign(new Error('API error (409): version conflict'), {
            status: 409,
        });
        const updateIntent = vi.fn(async () => { throw conflict; });
        const createIntent = vi.fn();

        const result = await pushSpec({
            client: client({ updateIntent, createIntent: createIntent as never }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(result.ok).toBe(false);
        // Only "this workspace has no such record" justifies creating one.
        expect(createIntent).not.toHaveBeenCalled();
    });

    it('binds an intentional PM-request application to its exact repo revision', async () => {
        const updateIntent = vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3' }));
        const getIntentChangeRequest = vi.fn(async () => ({ changeRequest: { status: 'applied' } }));
        const request = { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) };

        const result = await pushSpec({
            client: client({ updateIntent, getIntentChangeRequest, getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'metadata-v3', repoBodyRevision: request.baseRepoBodyRevision }) }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            changeRequest: request,
            onIdentitySettled: () => {},
        });

        expect(updateIntent).toHaveBeenCalledWith('cloud-uuid', expect.objectContaining({
            expectedVersion: 'metadata-v3',
            changeRequestId: request.id,
            expectedRepoBodyRevision: request.baseRepoBodyRevision,
        }));
        expect(result.ok && result.didNotTravel).toEqual([]);
    });

    it('reports when a sync did not satisfy the request instead of claiming application', async () => {
        const result = await pushSpec({
            client: client({
                getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'v2', repoBodyRevision: 'a'.repeat(64) }),
                getIntentChangeRequest: vi.fn(async () => ({ changeRequest: { status: 'open' } })),
            }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) },
            onIdentitySettled: () => {},
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.didNotTravel.join(' ')).toContain('remains open');
    });

    it('does not report a persisted decision as failed when only request-status observation fails', async () => {
        const recordDecision = vi.fn(async () => ({}));
        let reads = 0;
        const result = await pushSpec({
            client: client({
                recordDecision,
                getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'v2', repoBodyRevision: 'a'.repeat(64) }),
                getIntentChangeRequest: vi.fn(async () => {
                    reads += 1;
                    if (reads === 1) return { changeRequest: { status: 'open' } };
                    throw new Error('status endpoint unavailable');
                }),
            }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: PAYLOAD,
            decisions: [{ choice: 'Use exact revisions', reason: 'Avoid stale application' }],
            changeRequest: { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) },
            onIdentitySettled: () => {},
        });

        expect(recordDecision).toHaveBeenCalledOnce();
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.didNotTravel.join(' ')).not.toContain('decision "Use exact revisions"');
        expect(result.didNotTravel.join(' ')).toContain('status could not be confirmed');
    });

    it('never imports replace-all confirmations through intent_save identity sync', async () => {
        const updateIntent = vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3' }));
        await pushSpec({
            client: client({ updateIntent }),
            id: 'cloud-uuid',
            existingSpecVersion: 'v2',
            payload: { ...PAYLOAD, confirmations: [{ dimension: 'objective', assurance: 'local-unverified' }] },
            onIdentitySettled: () => {},
        });

        expect(updateIntent).toHaveBeenCalledWith('cloud-uuid', expect.not.objectContaining({ confirmations: expect.anything() }));
    });

    it('creates when there is no prior version, and never invents a precondition', async () => {
        const createIntent = vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v1' }));
        await pushSpec({ client: client({ createIntent }), id: 'local-id', payload: PAYLOAD, onIdentitySettled: () => {} });

        expect(createIntent).toHaveBeenCalledWith({ ...PAYLOAD, id: 'local-id' });
        expect(createIntent.mock.calls[0][0]).not.toHaveProperty('expectedVersion');
    });

    it('carries the local id into the workspace, so a stamped branch keeps resolving', async () => {
        // The payoff of minting UUIDs locally. If promotion re-minted the id, a branch already named
        // intent/<uuid> would reference an intent the workspace does not have, and the merge webhook
        // would find nothing — indistinguishable from a PR that never referenced anything.
        const createIntent = vi.fn(async () => ({ id: 'b484c0ba-d5f3-4d23-9f42-8d836677ad29', specVersion: 'v1' }));
        await pushSpec({
            client: client({ createIntent }),
            id: 'b484c0ba-d5f3-4d23-9f42-8d836677ad29',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });
        expect(createIntent.mock.calls[0][0].id).toBe('b484c0ba-d5f3-4d23-9f42-8d836677ad29');
    });

    it('forwards PRODUCT_REQUIRED candidates so the agent can ask instead of guessing', async () => {
        // Flattening the API error to a sentence threw away the only part that made it actionable:
        // without the candidate list the tool cannot offer a choice, and intent_save simply fails
        // forever in any workspace with more than one real product.
        const err: any = new Error('API error (400): several products');
        err.code = 'PRODUCT_REQUIRED';
        err.body = { products: [{ id: 'p1', name: 'Payments' }, { id: 'p2', name: 'Onboarding' }] };
        const r = await pushSpec({
            client: client({ createIntent: vi.fn(async () => { throw err; }) }),
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });

        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.code).toBe('PRODUCT_REQUIRED');
        expect(r.products?.map(p => p.id)).toEqual(['p1', 'p2']);
    });

    it('passes an explicit productId straight through on create', async () => {
        const createIntent = vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v1' }));
        await pushSpec({
            client: client({ createIntent }),
            id: 'local-id',
            payload: { ...PAYLOAD, productId: 'p2' },
            onIdentitySettled: () => {},
        });
        expect(createIntent.mock.calls[0][0].productId).toBe('p2');
    });

    it('adopts the existing record when a create committed but its response was lost', async () => {
        // A dropped connection after the insert leaves the record created and specVersion never
        // written to the file. Without recovery the retry hits INTENT_ID_TAKEN forever AND every
        // later save still looks like a first save, so the file can never catch up.
        const taken: any = new Error('API error (409): that intent already exists');
        taken.code = 'INTENT_ID_TAKEN';
        const getIntent = vi.fn(async () => ({ id: 'local-id', specVersion: 'v-recovered' }));
        let written: any = null;

        const r = await pushSpec({
            client: { ...client({ createIntent: vi.fn(async () => { throw taken; }) }), getIntent },
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled: (res) => { written = res; },
        });

        expect(getIntent).toHaveBeenCalledWith('local-id');
        expect(r.ok).toBe(true);
        expect(written.specVersion).toBe('v-recovered');
    });

    it('still fails when the id is taken and no recovery is possible', async () => {
        const taken: any = new Error('taken');
        taken.code = 'INTENT_ID_TAKEN';
        const r = await pushSpec({
            client: client({ createIntent: vi.fn(async () => { throw taken; }) }),
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled: () => {},
        });
        expect(r.ok).toBe(false);
    });

    it('tells the context endpoint which version it was gathered against', async () => {
        const saveImplementationContext = vi.fn(async () => {});
        await pushSpec({
            client: client({ saveImplementationContext }),
            id: 'local-id',
            payload: PAYLOAD,
            implementationContext: 'Reset is admin-only today.',
            onIdentitySettled: () => {},
        });
        expect(saveImplementationContext.mock.calls[0][1]).toMatchObject({ expectedSpecVersion: 'v1' });
    });

    it('reports nothing missing on a clean push', async () => {
        const r = await pushSpec({
            client: client(),
            id: 'local-id',
            payload: PAYLOAD,
            decisions: [DECISION],
            implementationContext: 'x',
            onIdentitySettled: () => {},
        });
        expect(r.ok && r.didNotTravel).toEqual([]);
    });
});

describe('the gate the server assigned reaches the file write', () => {
    /**
     * A v1-API create is stamped `origin: 'agent'` server-side and is PENDING human authorization.
     * If that does not reach onIdentitySettled, the first connected save writes a repo intent.md
     * with no authorization frontmatter and no DO-NOT-IMPLEMENT banner, for a spec the workspace
     * considers unauthorized. The file would invite exactly the work the gate exists to hold.
     */
    it('hands a created spec its origin and pending verdict', async () => {
        const settled = vi.fn();
        await pushSpec({
            client: client({
                createIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v1', origin: 'agent', authorization: 'pending' })),
            }),
            id: 'local-id',
            payload: PAYLOAD,
            onIdentitySettled: settled,
        });

        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ origin: 'agent', authorization: 'pending' }));
    });

    it('hands an updated spec the verdict a human has since recorded', async () => {
        const settled = vi.fn();
        await pushSpec({
            client: client({
                updateIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v2', origin: 'agent', authorization: 'authorized' })),
            }),
            id: 'local-id',
            existingSpecVersion: 'v1',
            payload: PAYLOAD,
            onIdentitySettled: settled,
        });

        // The local file may still say pending; the workspace is the authority, so the next save
        // clears the banner rather than leaving a stale one.
        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ authorization: 'authorized' }));
    });

    it('leaves both undefined for a human-authored spec, so nothing is gated that should not be', async () => {
        const settled = vi.fn();
        await pushSpec({ client: client(), id: 'local-id', payload: PAYLOAD, onIdentitySettled: settled });
        const arg = settled.mock.calls[0][0];
        expect(arg.origin).toBeUndefined();
        expect(arg.authorization).toBeUndefined();
    });
});

describe('the reviewer note follows the verdict', () => {
    const settleWith = async (over: Record<string, unknown>) => {
        const settled = vi.fn();
        await pushSpec({
            client: client({ updateIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v2', origin: 'agent', ...over })) }),
            id: 'local-id',
            existingSpecVersion: 'v1',
            payload: PAYLOAD,
            onIdentitySettled: settled,
        });
        return settled.mock.calls[0][0];
    };

    it('carries a note the human wrote in the workspace', async () => {
        const arg = await settleWith({ authorization: 'rejected', authorizationNote: 'Wrong problem entirely.' });
        expect(arg.authorizationNote).toBe('Wrong problem entirely.');
    });

    it('carries NULL, which is what clears a stale note', async () => {
        // Distinct from absent. Collapsing the two is how an authorized spec keeps displaying the
        // rejection note it was given before someone changed their mind.
        const arg = await settleWith({ authorization: 'authorized', authorizationNote: null });
        expect(arg.authorizationNote).toBeNull();
    });

    it('leaves it undefined when the server did not speak, so the file keeps its own', async () => {
        const arg = await settleWith({ authorization: 'pending' });
        expect(arg.authorizationNote).toBeUndefined();
    });
});

describe('request revision refresh', () => {
    it('does not create a replacement intent for a request without local cloud identity', async () => {
        const api = client();
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'cloud-uuid', payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) }, onIdentitySettled: write });
        expect(result.ok).toBe(false);
        expect(api.createIntent).not.toHaveBeenCalled();
        expect(api.updateIntent).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });
    it.each([null, 'b'.repeat(64)])('refuses a missing or changed body revision %s before any write', async repoBodyRevision => {
        const api = client({ getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'fresh', repoBodyRevision }) });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'old', payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) }, onIdentitySettled: write });
        expect(result.ok).toBe(false);
        expect(api.updateIntent).not.toHaveBeenCalled();
        expect(api.createIntent).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });
    it.each([404, 409])('keeps a concurrent deletion or CAS conflict (%s) after refresh as a failure', async status => {
        const api = client({ getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'fresh', repoBodyRevision: 'a'.repeat(64) }),
            updateIntent: vi.fn(async () => { throw Object.assign(new Error('Changed during save'), { status }); }),
            workspaceId: 'destination-workspace' });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'old', payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: 'a'.repeat(64) }, onIdentitySettled: write });
        expect(result.ok).toBe(false);
        expect(api.updateIntent).toHaveBeenCalledOnce();
        expect(api.createIntent).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });
});

describe('repository choice saves', () => {
    it('refuses an older server before any write', async () => {
        const api = client({ getWorkspace: vi.fn(async () => ({})) });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'intent', payload: { ...PAYLOAD, productChoices: [] }, onIdentitySettled: write });
        expect(result.ok).toBe(false);
        expect(api.createIntent).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
    });
    it('sends both original and current revision fences and mirrors the canonical response', async () => {
        const saved = { id: 'intent', specVersion: 'v3', repoBodyRevision: 'c'.repeat(64), repoChoiceReviewVersion: 1,
            rebasedFromRepoBodyRevision: 'a'.repeat(64), appliedFromRepoBodyRevision: 'b'.repeat(64),
            context: { briefChoices: [{ id: 'choice', state: 'accepted' }] }, authorization: 'pending' };
        const api = client({
            getWorkspace: vi.fn(async () => ({ capabilities: { repoChoiceReview: 1 } })),
            getIntent: vi.fn(async () => ({ id: 'intent', specVersion: 'v2', repoBodyRevision: 'b'.repeat(64) })),
            getIntentChangeRequest: vi.fn(async () => ({ changeRequest: { status: 'open', targetField: 'productChoices' } })),
            updateIntent: vi.fn(async () => saved),
        });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'intent', existingSpecVersion: 'v1', payload: PAYLOAD,
            decisions: [DECISION], implementationContext: 'Old advisory text',
            changeRequest: { id: 'request', baseRepoBodyRevision: 'a'.repeat(64) }, onIdentitySettled: write });
        expect(result.ok).toBe(true);
        expect(result).toMatchObject({rebasedFromRepoBodyRevision:'a'.repeat(64),appliedFromRepoBodyRevision:'b'.repeat(64)});
        expect(api.updateIntent).toHaveBeenCalledWith('intent', expect.objectContaining({ expectedVersion: 'v2',
            expectedRepoBodyRevision: 'a'.repeat(64), applyRepoBodyRevision: 'b'.repeat(64) }));
        expect(write).toHaveBeenCalledWith(expect.objectContaining({ canonicalIntent: saved }));
        expect(api.recordDecision).not.toHaveBeenCalled();
        expect(api.saveImplementationContext).not.toHaveBeenCalled();
    });
    it('does not mirror a response that failed to acknowledge the choice contract', async () => {
        const api = client({ getWorkspace: vi.fn(async () => ({ capabilities: { repoChoiceReview: 1 } })) });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'intent', payload: { ...PAYLOAD, productChoices: [] }, onIdentitySettled: write });
        expect(result.ok).toBe(false); expect(write).not.toHaveBeenCalled();
    });
});

/**
 * Fieldnote, 2026-09-25: two PM choice answers wrote two decisions into the workspace; the next
 * ordinary save (one outcome split, no `decisions`) rewrote intent.md without its Decisions section
 * while the record kept both. The file must mirror the log the workspace holds after the save.
 */
describe('the decision log the file mirrors', () => {
    const HOSTED = { id: 'd-hosted', choice: 'Show current prices', reason: 'A PM answered the pricing choice', reopenTrigger: 'Pricing policy changes', resolvedAt: 1 };

    function settledWith(decisions?: unknown[]) {
        return client({ updateIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3', ...(decisions ? { decisions } : {}) })) });
    }

    it('keeps the workspace decisions when the save omits decisions, and records nothing', async () => {
        const api = settledWith([HOSTED]);
        const write = vi.fn();
        await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD, onIdentitySettled: write });

        expect(write.mock.calls[0][0].decisions).toEqual([HOSTED]);
        expect(api.recordDecision).not.toHaveBeenCalled();
    });

    it('appends supplied decisions after the workspace log, without duplicating one it holds', async () => {
        const api = settledWith([HOSTED]);
        const write = vi.fn();
        await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD,
            decisions: [{ choice: 'show current  prices', reason: 'A PM answered the pricing choice' }, DECISION], onIdentitySettled: write });

        expect(write.mock.calls[0][0].decisions).toEqual([HOSTED, DECISION]);
    });

    it('keeps a workspace decision an explicit empty list left out, because this path cannot remove one', async () => {
        const write = vi.fn();
        await pushSpec({ client: settledWith([HOSTED]), id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD,
            decisions: [], onIdentitySettled: write });

        expect(write.mock.calls[0][0].decisions).toEqual([HOSTED]);
    });

    it('still lists a supplied decision whose leg failed, so the file carries it for the retry', async () => {
        const api = client({
            updateIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3', decisions: [] })),
            recordDecision: vi.fn(async () => { throw new Error('Decision log is at capacity (100)'); }),
        });
        const write = vi.fn();
        const r = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD,
            decisions: [DECISION], onIdentitySettled: write });

        expect(write.mock.calls[0][0].decisions).toEqual([DECISION]);
        expect(r.ok && r.didNotTravel[0]).toContain('Decision log is at capacity');
    });

    it('says nothing about decisions when the server did not return its log', async () => {
        const write = vi.fn();
        await pushSpec({ client: settledWith(), id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD,
            decisions: [DECISION], onIdentitySettled: write });

        expect(write.mock.calls[0][0]).not.toHaveProperty('decisions');
    });

    it('forwards a reopen trigger, so an adopted decision does not lose it in the workspace', async () => {
        const api = settledWith([]);
        await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v2', payload: PAYLOAD,
            decisions: [{ ...DECISION, reopenTrigger: 'The provider ships webhooks' }], onIdentitySettled: () => {} });

        expect(api.recordDecision).toHaveBeenCalledWith('cloud-uuid', expect.objectContaining({ reopenTrigger: 'The provider ships webhooks' }));
    });

    it('mirrors only the applied log on a choice apply, which records no supplied decision', async () => {
        const saved = { id: 'intent', specVersion: 'v3', repoBodyRevision: 'c'.repeat(64), repoChoiceReviewVersion: 1, decisions: [HOSTED] };
        const api = client({
            getWorkspace: vi.fn(async () => ({ capabilities: { repoChoiceReview: 1 } })),
            getIntent: vi.fn(async () => ({ id: 'intent', specVersion: 'v2', repoBodyRevision: 'b'.repeat(64) })),
            getIntentChangeRequest: vi.fn(async () => ({ changeRequest: { status: 'open', targetField: 'productChoices' } })),
            updateIntent: vi.fn(async () => saved),
        });
        const write = vi.fn();
        await pushSpec({ client: api, id: 'intent', existingSpecVersion: 'v1', payload: PAYLOAD, decisions: [DECISION],
            changeRequest: { id: 'request', baseRepoBodyRevision: 'a'.repeat(64) }, onIdentitySettled: write });

        expect(write.mock.calls[0][0].decisions).toEqual([HOSTED]);
        expect(api.recordDecision).not.toHaveBeenCalled();
    });

    it('names the server reason when implementation context is refused', async () => {
        const api = client({ saveImplementationContext: vi.fn(async () => { throw new Error('The spec changed since this context was gathered.'); }) });
        const r = await pushSpec({ client: api, id: 'local-id', payload: PAYLOAD, implementationContext: 'Unchanged text', onIdentitySettled: () => {} });

        expect(r.ok && r.didNotTravel).toEqual(['implementation context (The spec changed since this context was gathered.) — call record_implementation_context to retry']);
    });
});

describe('decisions change requests', () => {
    const BASE = 'a'.repeat(64);
    const KEPT = { choice: 'Keep the audit log', reason: 'Compliance asks for it' };
    const REMOVED = { choice: 'Email the owner on every change', reason: 'The owner asked to know' };
    const LOG_AFTER = [{ id: 'd-1', resolvedAt: 1, ...KEPT }];

    function decisionsApi(over: Partial<PushClient> = {}) {
        let reads = 0;
        return client({
            getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'v2', repoBodyRevision: BASE }),
            // Open when pushSpec first looks, applied once the server has written it.
            getIntentChangeRequest: vi.fn(async () => ({ changeRequest: {
                status: reads++ === 0 ? 'open' : 'applied', targetField: 'decisions', operation: 'remove', expectedOldValue: REMOVED,
            } })),
            updateIntent: vi.fn(async () => ({ id: 'cloud-uuid', specVersion: 'v3', repoBodyRevision: 'b'.repeat(64), decisions: LOG_AFTER })),
            ...over,
        });
    }

    // Before: the save sent the body without decisions and re-posted the remaining ones, which only
    // ever append, so the request stayed open ("the synced revision did not satisfy it").
    it('asks the server to apply the request itself, and records nothing of its own', async () => {
        const api = decisionsApi();
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD,
            decisions: [KEPT], implementationContext: 'Unchanged advisory text',
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: write });

        expect(api.updateIntent).toHaveBeenCalledWith('cloud-uuid', expect.objectContaining({
            expectedVersion: 'v2', changeRequestId: 'request-1', expectedRepoBodyRevision: BASE, applyRepoBodyRevision: BASE,
        }));
        expect(api.recordDecision).not.toHaveBeenCalled();
        expect(api.saveImplementationContext).not.toHaveBeenCalled();
        expect(result.ok && result.didNotTravel).toEqual([]);
    });

    it('rewrites intent.md from the log the server wrote, whatever the local list still says', async () => {
        const write = vi.fn();
        await pushSpec({ client: decisionsApi(), id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD,
            // The agent left the removed decision in its list. The file must not keep claiming it.
            decisions: [KEPT, REMOVED],
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: write });

        expect(write).toHaveBeenCalledWith(expect.objectContaining({ decisions: LOG_AFTER }));
    });

    it('says so when the save carried a separate decision the apply did not record', async () => {
        const result = await pushSpec({ client: decisionsApi(), id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD,
            decisions: [KEPT, REMOVED, { choice: 'Batch notifications hourly', reason: 'Less noise' }],
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: () => {} });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.didNotTravel).toHaveLength(1);
        expect(result.didNotTravel[0]).toContain('decision "Batch notifications hourly"');
        expect(result.didNotTravel[0]).toContain('not recorded');
    });

    it('still reports a request the server left open', async () => {
        const api = decisionsApi({ getIntentChangeRequest: vi.fn(async () => ({ changeRequest: {
            status: 'open', targetField: 'decisions', operation: 'remove', expectedOldValue: REMOVED,
        } })) });
        const result = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: () => {} });

        expect(result.ok && result.didNotTravel.join(' ')).toContain('change request request-1 remains open');
    });

    it('lets the server answer a retry whose first response was lost, instead of refusing it locally', async () => {
        const applied = 'b'.repeat(64);
        const api = decisionsApi({ getIntent: async () => ({ id: 'cloud-uuid', specVersion: 'v3', repoBodyRevision: applied }) });
        const write = vi.fn();
        const result = await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD,
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: write });

        expect(result.ok).toBe(true);
        expect(api.updateIntent).toHaveBeenCalledWith('cloud-uuid', expect.objectContaining({ expectedRepoBodyRevision: BASE, applyRepoBodyRevision: applied }));
        expect(write).toHaveBeenCalledWith(expect.objectContaining({ decisions: LOG_AFTER }));
    });

    it('leaves a request for another field on the existing path', async () => {
        const api = decisionsApi({ getIntentChangeRequest: vi.fn(async () => ({ changeRequest: { status: 'open', targetField: 'constraints' } })) });
        const write = vi.fn();
        await pushSpec({ client: api, id: 'cloud-uuid', existingSpecVersion: 'v1', payload: PAYLOAD, decisions: [KEPT],
            changeRequest: { id: 'request-1', baseRepoBodyRevision: BASE }, onIdentitySettled: write });

        expect((api.updateIntent as any).mock.calls[0][1]).not.toHaveProperty('applyRepoBodyRevision');
        expect(api.recordDecision).toHaveBeenCalledOnce();
        expect(write.mock.calls[0][0]).not.toHaveProperty('canonicalIntent');
    });
});
