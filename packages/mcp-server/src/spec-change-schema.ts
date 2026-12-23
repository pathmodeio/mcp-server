import { z } from 'zod';

// The API validates values by target (lib/intentChangeRequests.ts). Expose the outcome shape
// in tool discovery as well: a bare string caused both connected rehearsals to fail first try.
const outcomeValueSchema = z.object({
    id: z.string().min(1).optional(),
    text: z.string().min(1),
}).passthrough();
const specChangeValueSchema = z.union([
    outcomeValueSchema,
    z.string(),
    z.record(z.string(), z.unknown()),
    z.null(),
]);

const proposeSpecChangeTargetField = z.enum([
    'title', 'severity', 'objective', 'currentState', 'outcomes', 'scope.inScope', 'scope.outOfScope',
    'constraints', 'healthMetrics', 'edgeCases', 'decisions', 'verification', 'implementationContext',
]);

export const proposeSpecChangeInputSchema = z.object({
    intentId: z.string().describe('The repository-authority intent'),
    baseRepoBodyRevision: z.string().regex(/^[a-f0-9]{64}$/i).describe('The exact repoBodyRevision you read; the proposal is bound to it'),
    targetField: proposeSpecChangeTargetField.describe('Which part of the spec the correction targets'),
    targetItemId: z.string().optional().describe('Stable item id for outcomes / edgeCases / decisions / verification checks'),
    operation: z.enum(['replace', 'add', 'remove']).describe('Scalars support replace only'),
    expectedOldValue: specChangeValueSchema.optional().describe('Copy the COMPLETE current item returned by get_intent. For outcomes use {id, text, ...existing fields}, never a string or array. Required for replace/remove without targetItemId; mismatches are refused, never rebased.'),
    proposedValue: specChangeValueSchema.optional().describe('For outcomes, supply the complete corrected object: {id: the same outcome id, text: corrected wording, ...other existing fields}. Preserve priority and measurement. Never send just the text or the whole outcomes array. Required for replace/add; omit for remove.'),
    reason: z.string().trim().min(1).max(4_000).describe('The contradiction: what building it revealed and why the spec should change (max 4000 chars)'),
    findingId: z.string().optional().describe('Id of a finding you already recorded with record_implementation_finding'),
    finding: z.object({
        assumption: z.string().trim().min(1),
        finding: z.string().trim().min(1),
        target: z.string().optional(),
        source: z.string().optional(),
    }).optional().describe('Record the finding inline instead of passing findingId'),
    sourceUrl: z.string().url().refine(u => /^https?:\/\//i.test(u), 'sourceUrl must be an http(s) URL').optional().describe('PR or commit link for the observation (http/https)'),
}).superRefine((request, ctx) => {
    if (request.targetField !== 'outcomes') return;
    for (const field of ['expectedOldValue', 'proposedValue'] as const) {
        const value = request[field];
        if (value !== undefined && !outcomeValueSchema.safeParse(value).success) {
            ctx.addIssue({ code: 'custom', path: [field], message:
                'For outcomes, pass the complete {id, text, ...existing fields} item from get_intent, not a string or array.' });
        }
    }
});
