/** Test fixtures for revision-sync and the listener's pull: a hosted intent and the file a
 *  connected save of it leaves behind. Imported by tests only. */
import type { ApiIntent } from './api-client';
import { renderIntentFile } from './intent-file-writer';
import { hostedAsFields } from './revision-sync';

export const ID = '5bd17177-1265-4bf4-b607-7f3a1d1025db';
export const R1 = 'c0ee38b1'.padEnd(64, 'a');
export const R2 = 'db873e05'.padEnd(64, 'b');

export function hosted(overrides: Partial<ApiIntent> = {}): ApiIntent {
    return {
        id: ID,
        workspaceId: 'ws',
        status: 'draft',
        version: 4,
        title: 'Release sync capacity when a subscription lapses',
        objective: 'Paid customers keep sync capacity until the end of the period they paid for.',
        currentState: 'Capacity is released at cancellation time.',
        outcomes: [
            { id: 'o1', text: 'Capacity stays allocated until currentPeriodEnd', priority: 'must' } as never,
            { id: 'o2', text: 'Capacity is released at currentPeriodEnd', priority: 'must' } as never,
        ],
        healthMetrics: ['Released allocations per day'],
        scope: { inScope: ['Cleanup worker'], outOfScope: ['Refunds'] },
        context: {},
        constraints: ['No partial refunds'],
        verification: { checks: [{ id: 'c1', kind: 'test', description: 'Worker releases at the boundary' }] },
        externalLinks: [],
        evidenceAnchors: {},
        decisions: [{ id: 'd1', choice: 'Keep access until period end', reason: 'Customers paid for it', reopenTrigger: 'Refund policy changes', resolvedAt: 1 }],
        edgeCases: [{ id: 'e1', scenario: 'Missing subscription record', expectedBehavior: 'Skip it and log' }],
        evidenceIds: [],
        relations: [],
        createdAt: '2026-10-11T00:00:00Z',
        updatedAt: '2026-10-11T00:00:00Z',
        specAuthority: 'repo',
        specVersion: 'spec-v1',
        repoBodyRevision: R1,
        origin: 'agent',
        authorization: 'authorized',
        authorizedRepoBodyRevision: R1,
        authorizationNote: null,
        implementationContext: null,
        ...overrides,
    } as ApiIntent;
}

/** A file exactly as a connected save of this hosted body leaves it. */
export function syncedFile(record: ApiIntent, extra: { previous?: string } = {}): string {
    return renderIntentFile({
        fields: hostedAsFields(record),
        id: record.id,
        version: 3,
        status: 'draft',
        specVersion: record.specVersion,
        repoBodyRevision: record.repoBodyRevision,
        origin: record.origin,
        authorization: record.authorization,
        stampSyncedBody: true,
        previous: extra.previous ?? null,
    }).content;
}

export const editOutcome = (file: string) => file.replace('Capacity is released at currentPeriodEnd', 'Capacity is released one day after currentPeriodEnd');
// A body change lapses the authorization on the server (the settle chain clears it), so the new
// revision starts pending.
export const moved = () => hosted({
    repoBodyRevision: R2,
    specVersion: 'spec-v2',
    authorization: 'pending',
    authorizedRepoBodyRevision: null,
    outcomes: [
        { id: 'o1', text: 'Capacity stays allocated until currentPeriodEnd' } as never,
        { id: 'o2', text: 'Capacity is released at currentPeriodEnd, and a repeat run at that time changes nothing' } as never,
    ],
});
