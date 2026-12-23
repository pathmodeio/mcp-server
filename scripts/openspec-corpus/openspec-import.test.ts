import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { formatOpenSpecChange } from '../../packages/mcp-server/src/openspec-writer';
import { importOpenSpecChange } from '../../packages/mcp-server/src/openspec-import';
import { computeReadinessVerdict, fieldDigest, isTitleMeaningful } from '../../packages/mcp-server/src/readiness';
import { decideSave } from '../../packages/mcp-server/src/save-policy';
import type { IntentFields } from '../../packages/mcp-server/src/intent-compiler';

/**
 * The import half of the bridge. Two properties:
 *
 * 1. BIDIRECTIONAL: emit(intent) -> import gives back the same judgment, digests intact, and —
 *    unlike the grading projection — the exact title, because import prefers the proposal's own
 *    H1 over the directory-name fallback.
 * 2. NATIVE: a change shaped like the wild corpus (Why prose, What Changes bullets, verification
 *    as checkbox tasks, no requirements) imports through the same fallbacks the preflight grades
 *    it with, so the imported intent's verdict equals the change's preflight verdict.
 */

function materialize(fields: IntentFields): { dir: string; id: string } {
    const change = formatOpenSpecChange(fields);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-'));
    const dir = path.join(root, change.changeId);
    for (const f of change.files) {
        const abs = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.content, 'utf-8');
    }
    return { dir, id: change.changeId };
}

const FULL: IntentFields = {
    title: 'Add CSV Export Preview',
    objective:
        'Support agents exporting case data cannot see what a CSV contains before downloading it, ' +
        'so they re-export the full dataset repeatedly while hunting for a filtered subset.',
    outcomes: [
        { text: 'Support agents see the first 50 rows of an export before downloading it' },
        { text: 'Repeat exports of the same dataset drop below 2 per session in analytics' },
    ],
    constraints: ['Exported data stays inside the customer tenant'],
    edgeCases: [
        { scenario: 'Dataset is empty', expectedBehavior: 'Preview shows an empty state and no file is created' },
        { scenario: 'Export exceeds 10k rows', expectedBehavior: 'Preview truncates at 50 rows with a count of the remainder' },
    ],
    verification: {
        checks: [
            { id: 'v0', kind: 'test', status: 'unknown', description: 'Run npm test -- exportPreview, expect exit 0' },
        ],
    },
    decisions: [{ choice: 'Preview caps at 50 rows', reason: 'Larger previews defeat the point', ruledOut: 'Full-file preview' }],
    healthMetrics: ['Export error rate stays flat'],
};

describe('OpenSpec import', () => {
    it('emit -> import returns the same judgment with digests intact, and the exact title', () => {
        const { dir, id } = materialize(FULL);
        const imported = importOpenSpecChange({ id, dir });

        expect(imported.hasContent).toBe(true);
        // The grading projection would say "add csv export preview"; import reads the H1.
        expect(imported.fields.title).toBe('Add CSV Export Preview');
        expect(fieldDigest(imported.fields.objective)).toBe(fieldDigest(FULL.objective));
        expect((imported.fields.outcomes ?? []).map(o => fieldDigest(typeof o === 'string' ? o : o.text)))
            .toEqual(FULL.outcomes.map(o => fieldDigest((o as { text: string }).text)));
        expect(imported.fields.constraints).toEqual(FULL.constraints);
        expect(imported.fields.edgeCases).toEqual(FULL.edgeCases);
        expect((imported.fields.verification?.checks ?? []).map(c => c.description))
            .toEqual(['Run npm test -- exportPreview, expect exit 0']);

        const original = computeReadinessVerdict(FULL as never);
        const roundTrip = computeReadinessVerdict(imported.fields as never);
        for (const g of ['goal', 'objective', 'outcomes', 'constraints', 'edgeCases', 'verification'] as const) {
            expect(roundTrip.signals[g], `signal ${g}`).toBe(original.signals[g]);
        }
    });

    it('DOCUMENTED LOSS: decisions and health metrics stay in the change folder, and the notes say so', () => {
        const { dir, id } = materialize(FULL);
        const imported = importOpenSpecChange({ id, dir });

        // design.md carries them for human readers; the projection does not grade design prose,
        // so importing it would mean a second, unvalidated extraction. The receipt names the gap
        // instead of the tool silently inventing structure.
        expect(imported.fields.decisions).toBeUndefined();
        expect(imported.fields.healthMetrics).toBeUndefined();
        expect(imported.notes.join(' ')).toMatch(/design\.md/);
        expect(imported.notes.join(' ')).toMatch(/tasks\.md/);
    });

    it('imports a native-shaped change through the same fallbacks the preflight grades with', () => {
        // No H1, no requirements, no scenarios: Why prose, What Changes bullets, checkbox tasks.
        // This is the modal shape of the 80-repo corpus.
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-native-'));
        const dir = path.join(root, 'fix-webhook-retries');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'proposal.md'), [
            '## Why', '',
            'Merchants miss order webhooks when our retry backoff gives up after two attempts.',
            '', '## What Changes', '',
            '- Webhook deliveries retry with exponential backoff for up to 24 hours',
            '- Merchants see delivery status per webhook in the dashboard',
        ].join('\n'));
        fs.writeFileSync(path.join(dir, 'tasks.md'), [
            '## 1. Implementation', '',
            '- [ ] Add backoff scheduler', '',
            '## Verification', '',
            '- [ ] Kill the receiver in staging, confirm redelivery within 24h',
        ].join('\n'));

        const imported = importOpenSpecChange({ id: 'fix-webhook-retries', dir });
        expect(imported.hasContent).toBe(true);
        expect(imported.fields.title).toBe('fix webhook retries'); // no H1: directory-name fallback
        expect(imported.fields.objective).toContain('Merchants miss order webhooks');
        expect(imported.fields.outcomes).toEqual([
            'Webhook deliveries retry with exponential backoff for up to 24 hours',
            'Merchants see delivery status per webhook in the dashboard',
        ]);
        // The implementation task is NOT a verification check; only the Verification section is.
        expect((imported.fields.verification?.checks ?? []).map(c => c.description))
            .toEqual(['Kill the receiver in staging, confirm redelivery within 24h']);
    });

    /**
     * IDENTITY SEMANTICS. decideSave treats a spec with no id as "the same intent, bump the
     * version", which is right for an agent iterating on its own spec and wrong for import:
     * an overwrite would have handed the imported change the previous intent's id, version, and
     * status. Import mints its own id so the policy sees a genuinely different intent.
     */
    describe('identity on overwrite', () => {
        const EXISTING = { id: 'intent_UNRELATED', version: 3, status: 'approved', created: '2026-01-01', specVersion: 'rev-abc' } as never;

        it('an id-less overwrite would have inherited the previous identity (the defect)', () => {
            const d = decideSave({ existing: EXISTING, incomingId: undefined, overwrite: true, mintId: () => 'intent_NEW' });
            // Pinned as the reason import mints an id, not as desired behavior for import.
            expect(d.action).toBe('update');
            expect(d.id).toBe('intent_UNRELATED');
            expect(d.version).toBe(4);
        });

        it('import replaces a v3 intent with a fresh identity: new id, version 1, draft', () => {
            // What import now sends: its own minted id.
            const d = decideSave({ existing: EXISTING, incomingId: 'intent_FROM_IMPORT', overwrite: true, mintId: () => 'unused' });
            expect(d.action).toBe('create');
            expect(d.id).toBe('intent_FROM_IMPORT');
            expect(d.version).toBe(1);
            expect(d.status).toBe('draft');
            expect(d.created).toBeUndefined();
        });

        it('a create must not carry the previous intent confirmations or cloud identity', () => {
            const d = decideSave({ existing: EXISTING, incomingId: 'intent_FROM_IMPORT', overwrite: true, mintId: () => 'unused' });
            // These two are what index.ts gates on `decision.action === 'update'`: prior
            // confirmations vouch for a different intent's field text, and passing the old
            // specVersion would send pushSpec down updateIntent and rewrite the unrelated
            // workspace record with this spec.
            expect(d.action).not.toBe('update');
        });
    });

    it('goal is the one gate where import and the preflight may disagree, by design', () => {
        // Reachable, not theoretical: these are realistic change-directory names.
        for (const dirName of ['wip', 'fix', 'update', 'v2']) {
            expect(isTitleMeaningful(dirName.replace(/[-_]+/g, ' ')), `${dirName} as a title`).toBe(false);
        }
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-goal-'));
        const dir = path.join(root, 'wip');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'proposal.md'), [
            '# Fix webhook retry backoff so merchants stop missing orders', '',
            '## Why', '',
            'Merchants miss order webhooks when our retry backoff gives up after two attempts.',
            '', '## What Changes', '', '- Retries continue with backoff for up to 24 hours',
        ].join('\n'));

        const imported = importOpenSpecChange({ id: 'wip', dir });
        expect(imported.fields.title).toBe('Fix webhook retry backoff so merchants stop missing orders');
        // The grading projection stays frozen on the directory name, so the gates differ. The
        // instrument must not reward pretty H1s; the intent should carry the author's own name.
        expect(computeReadinessVerdict(imported.fields as never).signals.goal).toBe(true);
        expect(isTitleMeaningful('wip')).toBe(false);
    });

    it('refuses to invent an intent from an empty change', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-empty-'));
        const dir = path.join(root, 'empty-change');
        fs.mkdirSync(dir, { recursive: true });
        const imported = importOpenSpecChange({ id: 'empty-change', dir });
        expect(imported.hasContent).toBe(false);
    });
});
