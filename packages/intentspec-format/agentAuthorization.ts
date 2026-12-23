import { intakeReviewPending, type IntakeReviewBody } from './intakeReview';

/**
 * The one rule for whether a person has authorized an agent to build an intent.
 *
 * Lives in this package so the app (lib/productReadiness.ts re-exports it), the server routes and
 * the MCP client all run the same code rather than re-deriving it from `origin` (delivery receipt
 * plan, Slice 0: the MCP client's revision check did exactly that and disagreed with this rule).
 * Structural inputs only, so a domain IntentSpec and an API intent both fit.
 */

/**
 * Was this intent proposed by an agent?
 *
 * Measured 2026-09-08: `intent_specs.origin` is NULL on 942 of 958 rows, because origin stamping
 * shipped 2026-08-22 and was never backfilled. So the predicate is `=== 'agent'` and NEVER
 * `!== 'manual'`: the negation would sweep every legacy intent into an authorization ceremony for
 * a proposal nobody made.
 */
export function isAgentOriginated(spec: { origin?: string | null }): boolean {
    return spec.origin === 'agent';
}

export interface AgentAuthorizationInput extends IntakeReviewBody {
    specAuthority?: string | null;
    origin?: string | null;
    /** The human verdict. The API names it `authorization`; callers map it here. Absent means pending. */
    authorizationStatus?: string | null;
    repoBodyRevision?: string | null;
    authorizedRepoBodyRevision?: string | null;
}

/**
 * A repo-authority spec is authorized only for the EXACT revision a person reviewed. A newer
 * `repoBodyRevision` makes an older authorization stale.
 */
export function isCurrentRepoRevisionAuthorized(spec: AgentAuthorizationInput): boolean {
    return Boolean(spec.repoBodyRevision)
        && spec.authorizationStatus === 'authorized'
        && spec.authorizedRepoBodyRevision === spec.repoBodyRevision;
}

/**
 * Has a human authorized an agent to build this spec?
 *
 * Repository authority binds the verdict to one exact file revision, so it reads the revision
 * predicate above, whatever the origin. Cloud authority has no revision to bind to, which is why
 * this used to skip the gate entirely and let a REJECTED proposal count as agent-ready. There the
 * verdict is the field itself, and only 'authorized' passes: undefined means pending and
 * 'rejected' means no, and both have to block.
 *
 * A human-authored cloud intent is authorized by authorship and has no verdict to read. A pending
 * intake review blocks every intent.
 *
 * Known gap, open 2026-10-12: the authorization route accepts verdicts only for agent-originated
 * intents, so a repository-authority intent with another origin can never pass this rule.
 * Repository authority is set only by adoption of an API-created intent, which the API stamps
 * `agent`, so such rows should not exist; nobody has counted them in production.
 */
export function isAuthorizedForAgent(spec: AgentAuthorizationInput): boolean {
    if (intakeReviewPending(spec)) return false;
    if (spec.specAuthority === 'repo') return isCurrentRepoRevisionAuthorized(spec);
    if (!isAgentOriginated(spec)) return true;
    return spec.authorizationStatus === 'authorized';
}
