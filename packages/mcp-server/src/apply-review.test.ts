// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ value: { id: 'intent-1', specVersion: 'v1' } as Record<string, unknown> | null }));
vi.mock('./local-reader', async importOriginal => ({
    ...await importOriginal<typeof import('./local-reader')>(),
    readIntentMeta: () => meta.value,
    readIntentFile: () => ({ title: 'T', objective: 'O', outcomes: ['a'], constraints: [], healthMetrics: [], edgeCases: [], verification: {} }),
}));
import { applyReview } from './apply-review';

const request = (id: string, targetField: string) => ({ id, targetField, operation: 'replace', baseRepoBodyRevision: 'b'.repeat(64) });
function setup(requests: (ReturnType<typeof request> & Record<string, unknown>)[], pushOk = true, guestAnswersWaiting = 0, guestQuestionIdsWaiting: string[] = []) {
    const client = {
        listIntentChangeRequests: vi.fn(async () => ({ changeRequests: requests, count: requests.length, guestAnswersWaiting, guestQuestionIdsWaiting })),
        getIntent: vi.fn(async () => ({})),
    };
    const push = vi.fn(async () => pushOk ? { ok: true as const, canonicalId: 'intent-1', sourceUrl: 'u', didNotTravel: [] } : { ok: false as const, error: 'stale base' });
    const pull = vi.fn(async () => ({ kind: 'updated' as const, hosted: {} as never, line: 'ok', discarded: [], replaced: [], changed: ['Product choices'] }));
    const run = () => applyReview({ client: client as never, file: '/repo/intent.md', root: '/repo', label: 'intent.md', listen: 'LISTEN', pullCommand: 'PULL' }, { push: push as never, pull: pull as never });
    return { client, push, pull, run };
}

describe('apply-review', () => {
    it('applies choice and decision answers through the change request, then pulls', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([request('r1', 'productChoices'), request('r2', 'decisions')]);
        const result = await s.run();
        expect(result.kind).toBe('done');
        expect(result.applied).toEqual(['r1', 'r2']);
        expect(s.push).toHaveBeenCalledTimes(2);
        expect(s.push).toHaveBeenNthCalledWith(1, expect.objectContaining({ payload: {} }));
        expect((s.push.mock.calls[0] as unknown as [{ changeRequest: unknown }])[0].changeRequest).toEqual({ id: 'r1', baseRepoBodyRevision: 'b'.repeat(64) });
        expect(s.pull).toHaveBeenCalledTimes(2);
        expect(result.line).toMatch(/^PATHMODE_APPLY_DONE: .*check_intent_readiness.*"LISTEN" in the background again/);
    });

    it('carries each guest message through a later refusal in the same batch', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([request('r1', 'productChoices'), request('r2', 'productChoices')], false);
        const applied = { ok: true as const, canonicalId: 'intent-1', sourceUrl: 'u', didNotTravel: [],
            guestResultMessages: [{ name: 'Lina', message: 'Billing\n\nThis question is decided.\n\nKeep access?\n\nDecided:\nKeep access.\n\nThe link you answered on shows this too, if it still works.' },
                { name: 'Sam', message: 'Billing\n\nThis question is decided.\n\nKeep access?\n\nDecided:\nKeep access.\n\nThe link you answered on shows this too, if it still works.' }] };
        s.push.mockResolvedValueOnce(applied);
        const result = await s.run();
        expect(result.kind).toBe('failed');
        for (const guest of applied.guestResultMessages) {
            const addressedMessage = `Message for "${guest.name}" (name not verified):\n${guest.message}`;
            expect(result.line.split(addressedMessage)).toHaveLength(2);
        }
    });

    it('asks the person to send the updated proposal in the same thread once an answer is applied', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([request('r1', 'productChoices')]);
        (s as unknown as { client: Record<string, unknown> }).client.apiUrl = 'https://app.example.test';
        const line = (await s.run()).line;
        expect(line).toContain('Ask them to send the updated proposal, https://app.example.test/intent/intent-1, in the same thread where they asked the question, to whoever approves it. Pathmode does not send it.');
    });

    it('asks for no follow-up when nothing was applied', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([], true, 1);
        expect((await s.run()).line).not.toContain('send the updated proposal');
    });

    it('reports a waiting guest answer without applying it', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([], true, 1);
        expect((await s.run()).line).toContain('A guest answer is waiting for a workspace member to use it.');
        expect(s.push).not.toHaveBeenCalled();
        expect(s.pull).not.toHaveBeenCalled();
    });

    it('leaves that question alone while applying other member answers', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([
            { ...request('deferred-question', 'productChoices'), targetItemId: 'access', proposedValue: { action: 'defer' } },
            { ...request('other-question', 'productChoices'), targetItemId: 'refund', proposedValue: { action: 'use' } },
        ], true, 1, ['access']);
        const result = await s.run();
        expect(result.applied).toEqual(['other-question']);
        expect(s.push).toHaveBeenCalledTimes(1);
        expect(result.line).toContain('A guest answer is waiting for a workspace member to use it.');
    });

    it('applies only session-adopted guest answers and names both people', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const guestAnswer = { name: 'Guest Name', adoptedBy: 'Member Name', identity: 'unverified' };
        const s = setup([
            { ...request('not-adopted', 'productChoices'), guestAnswer, authorPrincipal: 'api-key', consumable: true },
            { ...request('adopted', 'productChoices'), guestAnswer, authorPrincipal: 'session', authorUserId: 'member', consumable: true },
        ]);
        const result = await s.run();
        expect(result.applied).toEqual(['adopted']);
        expect(s.push).toHaveBeenCalledTimes(1);
        expect(result.line).toContain('Guest answer from "Guest Name" (name not verified). Used by "Member Name".');
    });

    it('names a request for spec text and leaves it open, never guessing the edit', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([request('r1', 'productChoices'), request('r3', 'outcomes')]);
        const result = await s.run();
        expect(result.kind).toBe('partial');
        expect(s.push).toHaveBeenCalledTimes(1);
        expect(result.line).toMatch(/r3 \(replace outcomes\)/);
        // The session cannot call the connected tools, so each step is a command it can run.
        for (const tool of ['list_intent_change_requests', 'intent_save', 'reject_intent_change_request']) expect(result.line).toContain(`call ${tool}`);
        expect(result.line).toContain('its exact changeRequestId and baseRepoBodyRevision beside spec');
        expect(result.line).not.toMatch(/restart the coding tool/);
    });

    it('stops at a refused apply and says what was applied before it', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const s = setup([request('r1', 'productChoices')], false);
        const result = await s.run();
        expect(result.kind).toBe('failed');
        expect(result.line).toMatch(/^PATHMODE_APPLY_FAILED: the workspace refused r1.*stale base/);
        expect(s.pull).not.toHaveBeenCalled();
    });

    it('refuses an unconnected file without calling the workspace', async () => {
        meta.value = { id: 'intent-1' };
        const s = setup([request('r1', 'productChoices')]);
        const result = await s.run();
        expect(result.kind).toBe('failed');
        expect(s.client.listIntentChangeRequests).not.toHaveBeenCalled();
    });

    it('says there is nothing to apply and to keep listening', async () => {
        meta.value = { id: 'intent-1', specVersion: 'v1' };
        const result = await setup([]).run();
        expect(result.kind).toBe('none');
        expect(result.line).toContain('"LISTEN" in the background again');
    });
});
