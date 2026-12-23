/**
 * Input schema for the `record_outcome_measurement` tool.
 *
 * **This mirrors `lib/outcomeMeasurementRecord.ts` in the web app and must stay in step
 * with it.** It cannot import it: this package publishes to npm as a standalone bundle
 * (ncc, no workspace deps), so reaching into the app's `lib/` would drag the web app into
 * the published artifact.
 *
 * Duplication is the cost, drift is the risk, and drift already happened once — the first
 * version of this tool accepted requests the API then rejected: both outcome selectors
 * omitted, a rolling window with no duration, a fixed window with no bounds, a free-form
 * `evaluatedAt`, and unbounded strings where the API caps length. Every one of those cost
 * an agent a network round trip to learn something it could have been told locally.
 * `measurement-schema.test.ts` pins the cases so the next drift fails in CI instead.
 *
 * Bounds below are the API's: 500 chars for text values, 100 for short identifiers, 50 for
 * units and source labels.
 */

import { z } from 'zod';

const MAX_TEXT = 500;
const MAX_SHORT = 100;
const MAX_UNIT = 50;

export const comparatorEnum = z.enum(['gt', 'gte', 'lt', 'lte', 'eq']);
export const windowKindEnum = z.enum(['rolling', 'fixed', 'since_ship']);

export const queryRefShape = z.object({
    kind: z.string().trim().min(1).max(MAX_SHORT).describe('How to interpret the id, e.g. "saved_insight"'),
    id: z.string().trim().min(1).max(MAX_TEXT).describe('Stable id of the query. An id, never a name — names get renamed and the record then points nowhere.'),
});

/**
 * Refinements do not appear in the JSON Schema the model sees, so the requirement is also
 * stated in each `describe`. The refinement is what stops a malformed window reaching the
 * API; the description is what stops the model producing one in the first place.
 */
export const windowShape = z
    .object({
        kind: windowKindEnum.describe('How the window is bounded'),
        duration: z.string().trim().min(1).max(MAX_SHORT).optional().describe('REQUIRED when kind is "rolling", e.g. "28d"'),
        start: z.string().trim().min(1).max(MAX_SHORT).optional().describe('REQUIRED when kind is "fixed"'),
        end: z.string().trim().min(1).max(MAX_SHORT).optional().describe('REQUIRED when kind is "fixed"'),
    })
    .refine(w => w.kind !== 'rolling' || !!w.duration, {
        message: 'A rolling window requires a duration',
        path: ['duration'],
    })
    .refine(w => w.kind !== 'fixed' || (!!w.start && !!w.end), {
        message: 'A fixed window requires both start and end',
        path: ['start'],
    });

export const expectationShape = z.object({
    operator: comparatorEnum,
    target: z.number().finite(),
    unit: z.string().trim().max(MAX_UNIT).optional(),
});

/** Mirrors the optional query recipe stored on a StructuredOutcome. */
export const outcomeMeasurementDefinitionShape = z.object({
    source: z.object({
        provider: z.string().trim().min(1).max(MAX_SHORT).describe('System that owns the saved query, e.g. "posthog"'),
        queryRef: queryRefShape,
    }),
    resultSelector: z.string().trim().min(1).max(MAX_TEXT).optional().describe('Optional path into a compound provider response'),
    expectation: expectationShape,
    window: windowShape,
});

export const outcomeMeasurementEntryShape = outcomeMeasurementDefinitionShape.extend({
    outcome: z.number().int().nonnegative(),
});

export const provenanceShape = z.object({
    provider: z.string().trim().min(1).max(MAX_SHORT).describe('System the number came from, e.g. "posthog"'),
    queryRef: queryRefShape,
    queryVersion: z.string().trim().min(1).max(MAX_SHORT).optional().describe('Version or hash of the query, so a later edit to it is detectable'),
    window: windowShape,
    evaluatedAt: z.string().datetime().optional().describe('ISO-8601 timestamp of when you ran the query, e.g. "2026-08-25T12:00:00Z". Defaults to now.'),
    expectation: expectationShape.optional().describe('The threshold the outcome named. Supply this together with numericValue and the server decides `met` itself rather than taking your word for it.'),
    rawResponse: z.unknown().optional().describe('Snapshot of what the provider returned, so the number survives the query being changed or deleted'),
    recordedByTool: z.string().trim().min(1).max(MAX_SHORT).optional().describe('Which tool recorded this, e.g. "claude-code"'),
});

/** The tool's field map, in the ZodRawShape form `registerTool` expects. */
export const recordOutcomeMeasurementInputSchema = {
    intentId: z.string().trim().min(1).describe('The intent whose outcome you measured'),
    outcomeId: z.string().trim().min(1).optional().describe('Stable id of the outcome, from get_intent. Preferred over outcomeIndex.'),
    outcomeIndex: z.number().int().nonnegative().optional().describe('Positional fallback when the outcome has no id. Exactly one of outcomeId or outcomeIndex is required.'),
    actualValue: z.string().trim().min(1).max(MAX_TEXT).describe('What you measured, as displayable text, e.g. "12.4%" or "3m 20s"'),
    numericValue: z.number().finite().optional().describe('The same value as a number. Required for the server to check an expectation — without it the verdict can only be self-reported.'),
    baselineValue: z.string().trim().max(MAX_TEXT).optional().describe('What it was before, if you know it'),
    unit: z.string().trim().max(MAX_UNIT).optional().describe('Unit of the value, e.g. "%", "seconds", "signups/day"'),
    met: z.boolean().optional().describe('Only for when there is no computable expectation. Stored as a self-report, not as a checked fact.'),
    source: z.string().trim().max(MAX_UNIT).optional().describe('Where the number came from, e.g. "posthog"'),
    measurement: provenanceShape.optional().describe('Provenance. Omit only if you genuinely cannot say where the number came from.'),
};

/**
 * The one constraint that cannot live in the field map.
 *
 * `registerTool` takes a ZodRawShape and builds the object itself, so an object-level
 * `.refine()` across two sibling fields has nowhere to attach. Checking it in the handler
 * keeps the failure local and the message identical to the API's, instead of spending a
 * round trip to be told the same thing.
 */
export function outcomeSelectorError(input: { outcomeId?: string; outcomeIndex?: number }): string | null {
    if (input.outcomeId == null && input.outcomeIndex == null) {
        return 'outcomeId (preferred) or outcomeIndex is required. Call get_intent to read the outcome ids on this intent.';
    }
    return null;
}
