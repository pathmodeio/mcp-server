import { CLIENT_HEADER, REVISION_CHECK_HEADER, REVISION_CHECK_MATCHED, CHECKED_REVISION_HEADER } from '../../intentspec-format/executionDelivery';

/**
 * How this client names itself to the Pathmode API (delivery receipt contract,
 * .claude/plans/delivery-receipt-contract.md, "The client side").
 *
 * Sent on every request. The server records it beside each execution-context issue as the client's
 * own statement, so the receipt can tell traffic from a client with the local revision check from
 * traffic without it. The version comes from package.json, which ncc inlines at build time.
 */
export function clientName(): string {
    return `mcp-server/${(require('../package.json') as { version: string }).version}`;
}

export function clientHeaders(): Record<string, string> {
    return { [CLIENT_HEADER]: clientName() };
}

/**
 * Sent only on the execute call whose local revision check returned `buildable` for this intent's
 * repository file, bound to the exact checked revision. The server refuses a different revision.
 * The local comparison remains the client's statement, never the server's own observation.
 */
export function revisionCheckHeaders(revision: string): Record<string, string> {
    return { [REVISION_CHECK_HEADER]: REVISION_CHECK_MATCHED, [CHECKED_REVISION_HEADER]: revision };
}
