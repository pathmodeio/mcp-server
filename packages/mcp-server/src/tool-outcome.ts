/**
 * How a tool call ended, as analytics sees it.
 *
 * A designed refusal is not a failure. When a no-argument preflight cannot name the repository it
 * is about, it refuses rather than grading an unrelated intent, and it still returns
 * `isError: true`: that is MCP's cue for the agent to self-correct, and agents do, re-calling with
 * intentId or spec seconds later. Recording those as tool errors made the only external workspace
 * read as 18 failures in 27 calls (2026-09-22), and the number was taken to mean the agent never
 * recovered. So the agent sees exactly what it saw before; only the recorded outcome changes.
 *
 * Membership is by identity, not shape: only a result minted by `refusal()` counts, so an ordinary
 * `isError` result can never be reclassified by resembling one.
 */

export type ToolOutcome = 'ok' | 'error' | 'refused';

/** The designed refusals of a repository-bound preflight. A closed set: the kind is reported to
 *  analytics, so it must name a code path, never carry text from the caller's repo. */
export type RefusalKind =
    /** No usable workspace roots, and the launch directory has no intent.md. */
    | 'repo_unresolved'
    /** The client or the agent (`repoRoot`) named its repository, and it has no intent.md. */
    | 'no_repo_intent'
    /** Several roots each carry an intent.md, so nothing says which one governs. */
    | 'ambiguous_roots'
    /** One repository keeps several intent files in its intent/ folder, and `path` named none. */
    | 'ambiguous_intent_files';

const refusals = new WeakMap<object, RefusalKind>();

export function refusal(kind: RefusalKind, text: string) {
    const result = { content: [{ type: 'text' as const, text }], isError: true as const };
    refusals.set(result, kind);
    return result;
}

/**
 * The repository a result is about, when the agent named it with an argument.
 *
 * Telemetry normally attributes a call to the session's repository, resolved once from MCP roots.
 * A client with no roots has no session repository, so a preflight the agent pointed at
 * `repoRoot` would report no repo id even though the verdict is about one named directory. The
 * handler marks the result with that directory; the telemetry seam digests it instead of the
 * session's. Same identity rule as refusals, and the directory never leaves this process: only
 * its git remote's digest is sent.
 */
const repoDirs = new WeakMap<object, string>();

export function attributeToRepoDir<T extends object>(result: T, dir: string): T {
    repoDirs.set(result, dir);
    return result;
}

export function attributedRepoDir(result: unknown): string | undefined {
    return result && typeof result === 'object' ? repoDirs.get(result) : undefined;
}

export function classifyToolResult(result: unknown): { outcome: ToolOutcome; refusal?: RefusalKind } {
    if (result && typeof result === 'object') {
        const kind = refusals.get(result);
        if (kind) return { outcome: 'refused', refusal: kind };
        if ((result as { isError?: unknown }).isError) return { outcome: 'error' };
    }
    return { outcome: 'ok' };
}
