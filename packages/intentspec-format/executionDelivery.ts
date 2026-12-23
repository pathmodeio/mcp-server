/**
 * The delivery receipt contract (.claude/plans/delivery-receipt.md,
 * .claude/plans/delivery-receipt-contract.md).
 *
 * Shared by the server half (prompt route, migration, summary loader) and the client half
 * (MCP server headers and 409 handling, the review page). Types and constants only: no behavior
 * lives here, so neither half can drift from the other without a type error. Lives in this package
 * so the MCP server can import it without importing the app; `lib/executionDelivery.ts`
 * re-exports it, so app code keeps its import path.
 *
 * Every value describes something Pathmode recorded. "Issued" means Pathmode wrote the record and
 * returned execution context; it does not mean the response arrived, the worktree was synced, or
 * anything was built.
 */

/** One row in intent_execution_deliveries, written by GET /api/v1/intents/[id]/prompt in execute mode. */
export type ExecutionDeliveryOutcome = 'delivered' | 'refused_not_ready' | 'refused_not_authorized';

/** The client header naming the calling client, recorded verbatim when it matches CLIENT_HEADER_PATTERN. */
export const CLIENT_HEADER = 'X-Pathmode-Client';
/** `mcp-server/1.44.0`. Anything else is recorded as null. */
export const CLIENT_HEADER_PATTERN = /^[a-z0-9-]{1,40}\/[0-9A-Za-z.+-]{1,40}$/;

/** Sent by the MCP client only on the execute call whose local revision check passed (step one). */
export const REVISION_CHECK_HEADER = 'X-Pathmode-Revision-Check';
/** The only accepted value. Recorded as the client's statement, never as Pathmode's observation. */
export const REVISION_CHECK_MATCHED = 'matched';

/** The exact body revision checked locally. Execute must refuse if the hosted revision differs. */
export const CHECKED_REVISION_HEADER = 'X-Pathmode-Checked-Revision';
export const CHECKED_REVISION_PATTERN = /^[a-f0-9]{64}$/i;

/**
 * The recorded `reason` when execution would issue a different revision from the one the client
 * checked. One constant, so the review page can name the real cause rather than read it as failed
 * readiness checks: the agent's copy was older than the version on the page.
 */
export const REVISION_CHANGED_REASON = 'workspace revision changed after the local check';

/** 409 when execution would issue a different revision from the one the client checked.
 * Recorded as `refused_not_ready` with REVISION_CHANGED_REASON, with no matched diagnostic. */
export interface RevisionChangedBody {
    error: string;
    code: 'REVISION_CHANGED';
    checkedRepoBodyRevision: string;
    repoBodyRevision: string | null;
}

/** 400 body when `mode` is neither `draft` nor `execute`. Nothing is recorded. */
export interface InvalidModeBody {
    error: string;
    code: 'INVALID_MODE';
}

/**
 * 409 body when execute is asked for a revision that `isAuthorizedForAgent` (lib/productReadiness.ts)
 * rejects. Recorded as `refused_not_authorized`.
 */
export interface NotAuthorizedBody {
    error: string;
    code: 'NOT_AUTHORIZED';
    /** Null for cloud authority, which has no body revision. */
    repoBodyRevision: string | null;
    authorization: 'pending' | 'authorized' | 'rejected' | null;
    authorizedRepoBodyRevision: string | null;
    intakeReviewPending: boolean;
}

/** One recorded delivery or refusal, as the review page receives it. */
export interface ExecutionDeliveryEvent {
    outcome: ExecutionDeliveryOutcome;
    /** Epoch milliseconds, server clock. */
    at: number;
    /** The revision issued or refused. Null for cloud authority. */
    repoBodyRevision: string | null;
    /** `isAuthorizedForAgent` at the time of the call. */
    authorized: boolean;
    /**
     * Server words, at most 200 characters. For `refused_not_ready`, the blocking gate names joined
     * with "; ", or a revision mismatch. For `refused_not_authorized`, one of NOT_AUTHORIZED_REASONS.
     * Absent for `delivered`.
     */
    reason?: string;
    /** api_keys.name. Null when the key was deleted. A credential, which several agents may share. */
    keyName: string | null;
    /**
     * The workspace member who owns this row's key: whoever connected the coding assistant that
     * made this request, never the proposal's author. Sent to signed-in readers only, absent for
     * agents. Null when the key was deleted or its owner has left the workspace.
     */
    requester?: PersonRef | null;
}

/**
 * A person a record names, as the review page may show them. Never an email or a user id.
 * `firstName` is the first word of the profile's full name, or null when the profile has none: the
 * page then names nobody rather than guess from an email address.
 */
export interface PersonRef {
    firstName: string | null;
    /** The signed-in reader is this person. */
    isViewer: boolean;
}

export const NOT_AUTHORIZED_REASONS = {
    pending: 'not approved yet',
    rejected: 'rejected',
    otherRevision: 'approved for another version',
    intakeReview: 'intake review pending',
} as const;

/** A record written by the agent after an issue. Kind and time only: never attributed to a delivery. */
export interface AgentActivityRecord {
    kind: 'implementation_note' | 'implementation_finding';
    at: number;
}

/**
 * What the review page receives as `agentWatch.delivery`.
 *
 * "Current revision" means the intent's repo_body_revision at read time; for cloud authority, rows
 * with a null revision. Absent from `agentWatch` when the deliveries table is missing or the read
 * failed, which the page renders as "no delivery recorded", never as "the agent has not asked".
 */
export interface ExecutionDeliverySummary {
    /** Latest `delivered` row for the current revision with `authorized = true`, at or after
     * the current `authorized_at` for either authority. Null when `authorized_at` is null. */
    latestIssued: ExecutionDeliveryEvent | null;
    /** Count of those rows at or after the current `authorized_at` for either authority.
     * Zero when `authorized_at` is null, including after a repository body edit. */
    issuedCount: number;
    /** Latest `delivered` row for any other revision, for the "earlier version" line. */
    latestEarlierIssued: ExecutionDeliveryEvent | null;
    /** Latest refusal of any revision. Shown beside an issue, never in place of it. */
    latestRefusal: ExecutionDeliveryEvent | null;
    /** Records after `latestIssued.at`, newest first, at most five. Empty when nothing was issued. */
    activityAfterIssue: AgentActivityRecord[];
}
