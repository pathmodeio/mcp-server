import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
    recordOutcomeMeasurementInputSchema,
    windowShape,
    provenanceShape,
    outcomeMeasurementDefinitionShape,
    outcomeSelectorError,
} from './measurement-schema';

/**
 * Every case here is one the API rejects. The tool's job is to reject it too, locally,
 * instead of letting an agent spend a network round trip to find out.
 *
 * The API's rules live in lib/outcomeMeasurementRecord.ts, which this package cannot
 * import (it publishes as a standalone ncc bundle). So these cases ARE the contract: if
 * someone loosens either side, this file is what notices.
 */
const toolSchema = z.object(recordOutcomeMeasurementInputSchema);

const VALID = {
    intentId: 'i-1',
    outcomeId: 'o-1',
    actualValue: '12.4%',
};

describe('record_outcome_measurement accepts what the API accepts', () => {
    it('takes a minimal measurement', () => {
        expect(toolSchema.safeParse(VALID).success).toBe(true);
    });

    it('takes a full provenance block', () => {
        const result = toolSchema.safeParse({
            ...VALID,
            numericValue: 12.4,
            unit: '%',
            measurement: {
                provider: 'posthog',
                queryRef: { kind: 'saved_insight', id: '4HeoGZ7y' },
                queryVersion: 'sha256:abc',
                window: { kind: 'rolling', duration: '28d' },
                evaluatedAt: '2026-08-25T12:00:00Z',
                expectation: { operator: 'gte', target: 10, unit: '%' },
                recordedByTool: 'claude-code',
            },
        });
        expect(result.success).toBe(true);
    });

    it('takes the positional selector for a legacy outcome', () => {
        expect(toolSchema.safeParse({ intentId: 'i-1', outcomeIndex: 0, actualValue: '3' }).success).toBe(true);
    });
});

describe('outcome measurement definitions', () => {
    it('requires a stable source, expectation, and valid window', () => {
        const valid = {
            source: { provider: 'posthog', queryRef: { kind: 'saved_insight', id: '4HeoGZ7y' } },
            expectation: { operator: 'gte', target: 10, unit: '%' },
            window: { kind: 'rolling', duration: '28d' },
        };
        expect(outcomeMeasurementDefinitionShape.safeParse(valid).success).toBe(true);
        expect(outcomeMeasurementDefinitionShape.safeParse({ ...valid, source: undefined }).success).toBe(false);
        expect(outcomeMeasurementDefinitionShape.safeParse({ ...valid, window: { kind: 'rolling' } }).success).toBe(false);
    });
});

describe('record_outcome_measurement rejects what the API rejects', () => {
    // Gap 1. Cannot live in the field map — registerTool builds the object — so the
    // handler calls outcomeSelectorError. Asserted directly here.
    it('refuses a request with neither outcome selector', () => {
        expect(outcomeSelectorError({})).toMatch(/outcomeId .* or outcomeIndex is required/);
    });

    it('accepts either selector on its own', () => {
        expect(outcomeSelectorError({ outcomeId: 'o-1' })).toBeNull();
        expect(outcomeSelectorError({ outcomeIndex: 0 })).toBeNull();
    });

    // Index 0 is a legitimate selector. A truthiness check here would reject the first
    // outcome of every intent, which is the most likely one to be measured.
    it('treats outcomeIndex 0 as supplied', () => {
        expect(outcomeSelectorError({ outcomeIndex: 0 })).toBeNull();
    });

    // Gap 2.
    it('refuses a rolling window with no duration', () => {
        const result = windowShape.safeParse({ kind: 'rolling' });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.error.issues[0].message).toBe('A rolling window requires a duration');
    });

    // Gap 3.
    it('refuses a fixed window missing either bound', () => {
        expect(windowShape.safeParse({ kind: 'fixed', start: '2026-08-01' }).success).toBe(false);
        expect(windowShape.safeParse({ kind: 'fixed', end: '2026-08-28' }).success).toBe(false);
        expect(windowShape.safeParse({ kind: 'fixed', start: '2026-08-01', end: '2026-08-28' }).success).toBe(true);
    });

    it('lets since_ship stand alone, since it needs no bounds', () => {
        expect(windowShape.safeParse({ kind: 'since_ship' }).success).toBe(true);
    });

    // Gap 4.
    it('refuses a free-form evaluatedAt', () => {
        const base = { provider: 'posthog', queryRef: { kind: 'saved_insight', id: 'x' }, window: { kind: 'since_ship' } };
        expect(provenanceShape.safeParse({ ...base, evaluatedAt: 'last tuesday' }).success).toBe(false);
        expect(provenanceShape.safeParse({ ...base, evaluatedAt: '2026-08-25T12:00:00Z' }).success).toBe(true);
    });

    // Gaps the original review did not list, found while mirroring the API schema: the
    // tool declared bare z.string() where the API bounds length, so an empty or
    // oversized value passed here and 400'd there.
    it('refuses an empty or oversized actualValue', () => {
        expect(toolSchema.safeParse({ ...VALID, actualValue: '' }).success).toBe(false);
        expect(toolSchema.safeParse({ ...VALID, actualValue: '   ' }).success).toBe(false);
        expect(toolSchema.safeParse({ ...VALID, actualValue: 'x'.repeat(501) }).success).toBe(false);
    });

    it('refuses an empty outcomeId rather than treating it as absent', () => {
        expect(toolSchema.safeParse({ ...VALID, outcomeId: '' }).success).toBe(false);
    });

    it('refuses a negative or fractional outcomeIndex', () => {
        expect(toolSchema.safeParse({ intentId: 'i-1', outcomeIndex: -1, actualValue: '3' }).success).toBe(false);
        expect(toolSchema.safeParse({ intentId: 'i-1', outcomeIndex: 1.5, actualValue: '3' }).success).toBe(false);
    });

    it('caps unit and source at the API\'s 50 characters', () => {
        expect(toolSchema.safeParse({ ...VALID, unit: 'u'.repeat(51) }).success).toBe(false);
        expect(toolSchema.safeParse({ ...VALID, source: 's'.repeat(51) }).success).toBe(false);
    });

    it('requires a non-empty provider and queryRef id', () => {
        const window = { kind: 'since_ship' };
        expect(provenanceShape.safeParse({ provider: '', queryRef: { kind: 'saved_insight', id: 'x' }, window }).success).toBe(false);
        expect(provenanceShape.safeParse({ provider: 'posthog', queryRef: { kind: 'saved_insight', id: '' }, window }).success).toBe(false);
        expect(provenanceShape.safeParse({ provider: 'posthog', queryRef: { kind: '', id: 'x' }, window }).success).toBe(false);
    });

    it('refuses a non-finite expectation target', () => {
        const base = { provider: 'posthog', queryRef: { kind: 'saved_insight', id: 'x' }, window: { kind: 'since_ship' } };
        expect(provenanceShape.safeParse({ ...base, expectation: { operator: 'gte', target: Infinity } }).success).toBe(false);
        expect(provenanceShape.safeParse({ ...base, expectation: { operator: 'gte', target: NaN } }).success).toBe(false);
    });

    it('refuses an unknown comparator or window kind', () => {
        const base = { provider: 'posthog', queryRef: { kind: 'saved_insight', id: 'x' }, window: { kind: 'since_ship' } };
        expect(provenanceShape.safeParse({ ...base, expectation: { operator: 'approx', target: 1 } }).success).toBe(false);
        expect(windowShape.safeParse({ kind: 'forever' }).success).toBe(false);
    });
});
