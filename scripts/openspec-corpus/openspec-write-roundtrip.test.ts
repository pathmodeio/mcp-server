import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { formatOpenSpecChange, openSpecChangeId } from '../../packages/mcp-server/src/openspec-writer';
import { openSpecChangeToSpec } from './openspec-reader';
import { computeReadinessVerdict, fieldDigest } from '../../packages/mcp-server/src/readiness';
import type { IntentFields } from '../../packages/mcp-server/src/intent-compiler';

/**
 * THE property that makes emitting OpenSpec safe to ship: reading the emitted change back
 * through the same reader the preflight uses must reproduce the original spec's verdict,
 * dimension by dimension, with field digests intact. Digest intactness is the strong half:
 * it is what keeps a confirmation minted in Pathmode LIVE on the emitted change, because the
 * anchor is a digest of the field text.
 *
 * Fixtures write real files to a temp dir because the reader reads from disk; that is the
 * surface the preflight actually exercises, so the test does too.
 */

function materialize(fields: IntentFields): { dir: string; id: string } {
    const change = formatOpenSpecChange(fields);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'osw-'));
    const dir = path.join(root, change.changeId);
    for (const f of change.files) {
        const abs = path.join(dir, f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.content, 'utf-8');
    }
    return { dir, id: change.changeId };
}

const GATES = ['goal', 'objective', 'outcomes', 'constraints', 'edgeCases', 'verification'] as const;

function roundTrip(fields: IntentFields) {
    const original = computeReadinessVerdict(fields as never);
    const { dir, id } = materialize(fields);
    const readBack = openSpecChangeToSpec({ id, dir });
    const after = computeReadinessVerdict(readBack as never);
    return { original, readBack, after };
}

const FULL: IntentFields = {
    title: 'Add CSV export preview',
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
            { id: 'v1', kind: 'manual', status: 'unknown', description: 'Export a filtered dataset in staging, preview matches the filter before download' },
        ],
    },
};

// The objective is in a language neither vocabulary reads (German; the gate reads English and
// Finnish), so only a confirmation can pass it. It was Finnish until the gate learned Finnish.
const UNREAD_LANGUAGE: IntentFields = {
    title: 'Care plan preview',
    objective: 'Die diensthabende Pflegekraft sieht den früheren Behandlungsplan des Patienten nicht vor dem Termin.',
    outcomes: [{ text: 'Hoitaja näkee viimeisimmän hoitosuunnitelman potilasnäkymässä ennen vastaanottoa' }],
    constraints: [],
    edgeCases: [{ scenario: 'Potilaalla ei ole aiempaa suunnitelmaa', expectedBehavior: 'Näkymä näyttää tyhjän tilan eikä virhettä' }],
    verification: { checks: [{ id: 'v0', kind: 'test', status: 'unknown', description: 'Aja npm test -- carePlan, kaikki vihreitä' }] },
};

describe('OpenSpec write round-trip', () => {
    it('reproduces the verdict of a fully-specified change, gate for gate', () => {
        const { original, after } = roundTrip(FULL);
        for (const g of GATES) {
            expect(after.signals[g], `signal ${g}`).toBe(original.signals[g]);
        }
        expect(after.signals.objective).toBe(true); // the fixture is chosen to pass, so equality is not vacuous
    });

    it('keeps every field digest intact, which is what keeps confirmations live', () => {
        const { readBack } = roundTrip(FULL);
        expect(fieldDigest(readBack.objective)).toBe(fieldDigest(FULL.objective));
        expect(readBack.outcomes.map(o => fieldDigest(o))).toEqual(
            FULL.outcomes.map(o => fieldDigest((o as { text: string }).text)),
        );
        expect(readBack.constraints).toEqual(FULL.constraints);
        expect(readBack.edgeCases.map(e => e.scenario)).toEqual(FULL.edgeCases!.map(e => e.scenario));
        expect(readBack.edgeCases.map(e => e.expectedBehavior)).toEqual(FULL.edgeCases!.map(e => e.expectedBehavior));
        expect(readBack.verification.checks.map(c => c.description)).toEqual([
            'Run npm test -- exportPreview, expect exit 0',
            'Export a filtered dataset in staging, preview matches the filter before download',
        ]);
    });

    it('a confirmation minted in Pathmode stays live on the emitted change', () => {
        const { readBack } = roundTrip(UNREAD_LANGUAGE);
        const confirmed = computeReadinessVerdict({
            ...readBack,
            confirmations: [{
                kind: 'confirmed', dimension: 'objective', by: 'human',
                actor: 'the on-call nurse', problem: 'cannot see the prior care plan before the appointment',
                // Anchored to the ORIGINAL Pathmode field text, not the read-back text: the whole
                // point is that the emit did not move the anchor.
                anchor: fieldDigest(UNREAD_LANGUAGE.objective),
            }],
        } as never);
        expect(confirmed.detail.objective.state).toBe('pass');
        expect(confirmed.signals.objective, 'lexical gate must still fail, or this test is vacuous').toBe(false);
    });

    it('a sparse spec stays sparse: absent dimensions do not get invented on the way back', () => {
        const sparse: IntentFields = { title: 'Tidy the build', objective: 'Builds are slow.', outcomes: [] };
        const { original, after, readBack } = roundTrip(sparse);
        for (const g of GATES) expect(after.signals[g], `signal ${g}`).toBe(original.signals[g]);
        expect(readBack.edgeCases).toEqual([]);
        expect(readBack.verification.checks).toEqual([]);
    });

    it('KNOWN SEAM: "never" inside an outcome reads back as a constraint too', () => {
        // The reader mines requirement prose for prohibition sentences, so an outcome phrased
        // with "never" becomes both an outcome and a constraint after the round trip. Pinned
        // here so the divergence is visible and deliberate rather than discovered by a user.
        const seam: IntentFields = {
            title: 'Silent exports',
            objective: 'Operators are interrupted by export completion popups they did not ask for.',
            outcomes: [{ text: 'Exports never interrupt the operator with a modal' }],
        };
        const { original, after } = roundTrip(seam);
        expect(original.signals.constraints).toBe(false);
        expect(after.signals.constraints).toBe(true);
    });

    it('a multiline STRING outcome cannot break the emitted structure', () => {
        // String outcomes are accepted input, and the first writer normalized only the
        // structured shape: a string outcome containing its own markdown heading would have
        // split the requirements section. The digest survives because it collapses whitespace.
        const tricky: IntentFields = {
            title: 'Multiline outcome',
            objective: 'Operators lose the tail of long exports.',
            outcomes: ['Exports stream to completion\n## even when the text tries to inject a heading' as never],
        };
        const { readBack } = roundTrip(tricky);
        expect(readBack.outcomes).toHaveLength(1);
        expect(readBack.outcomes[0]).toContain('even when the text tries to inject a heading');
        expect(fieldDigest(readBack.outcomes[0])).toBe(
            fieldDigest('Exports stream to completion ## even when the text tries to inject a heading'),
        );
    });

    it('folds diacritics and punctuation into a stable change id', () => {
        expect(openSpecChangeId('Hoitosuunnitelman esikatselu!')).toBe('hoitosuunnitelman-esikatselu');
        expect(openSpecChangeId('Add CSV export preview')).toBe('add-csv-export-preview');
        expect(openSpecChangeId('')).toBe('change');
    });
});
