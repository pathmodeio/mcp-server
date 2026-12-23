/** Shared by hosted and file readers. This digest detects content changes; it is not a
 * signature. Hosted review stamps can only be written by the authenticated review action. */
export interface IntakeReviewBody {
    context?: unknown; title?: unknown; objective?: unknown; currentState?: unknown;
    outcomes?: unknown; constraints?: unknown; edgeCases?: unknown; scope?: unknown;
    healthMetrics?: unknown; verification?: unknown;
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
export const INTAKE_REVIEW_REQUIRED = 'Review this complete brief draft before handing it to an implementation agent.';
export function intakeReviewAnchor(spec: IntakeReviewBody): string {
    const context = object(spec.context);
    const scope = object(spec.scope);
    const verification = object(spec.verification);
    const content = JSON.stringify([
        text(spec.title), text(spec.objective), text(spec.currentState),
        list(spec.outcomes).map(value => text(typeof value === 'string' ? value : object(value).text)),
        list(spec.constraints).map(value => text(typeof value === 'string' ? value : object(value).text)),
        list(spec.edgeCases).map(value => [text(object(value).scenario), text(object(value).expectedBehavior)]),
        list(scope.inScope).map(text), list(scope.outOfScope).map(text), list(spec.healthMetrics).map(text),
        list(verification.checks).map(value => [text(object(value).kind), text(object(value).description)]),
        list(verification.manualChecks).map(text), list(verification.unitTests).map(text), list(verification.e2eTests).map(text),
        list(context.briefChoices).map(value => { const c = object(value); return [c.id, c.question, c.state, c.recommendation, c.claims]; }),
    ]);
    let hash = 0xcbf29ce484222325n;
    for (let i = 0; i < content.length; i++) hash = (hash ^ BigInt(content.charCodeAt(i))) * 0x100000001b3n & 0xffffffffffffffffn;
    return hash.toString(16).padStart(16, '0');
}
export function intakeReviewPending(spec: IntakeReviewBody): boolean {
    const context = object(spec.context);
    if (!context.intake && !context.intakeReview) return false;
    const review = context.intake ? object(object(context.intake).review) : object(context.intakeReview);
    if (context.intake && (typeof review.reviewedBy !== 'string' || !review.reviewedBy || typeof review.reviewedAt !== 'number' || !Number.isFinite(review.reviewedAt))) return true;
    return typeof review.anchor !== 'string' || review.anchor !== intakeReviewAnchor(spec);
}
/** Export only the review anchor; identities remain in the hosted record. */
export function intakeReviewForExport(spec: IntakeReviewBody): { anchor?: string } | undefined {
    const context = object(spec.context);
    if (!context.intake && !context.intakeReview) return undefined;
    return intakeReviewPending(spec) ? {} : { anchor: intakeReviewAnchor(spec) };
}
