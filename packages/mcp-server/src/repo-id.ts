/**
 * An opaque, stable identifier for the repository a tool call happened in.
 *
 * WHY THIS EXISTS. The north star counts repositories where an IntentSpec participates across
 * distinct weeks. Connected telemetry carried only `{ tool, outcome }` plus the authenticated
 * workspace, so the metric could only be read at workspace granularity, which over-counts a
 * workspace spanning several repos.
 *
 * THE DIGEST IS SALTED SERVER-SIDE, NOT HERE. This module emits `sha256(normalizedRemote)` and the
 * endpoint derives the stored id as `sha256(workspaceId + "\n" + digest)`. An earlier version
 * keyed the digest on the API key, which was wrong in a way worth recording: Pro workspaces allow
 * 5 concurrent keys and Team 20, so three developers sharing one repository would have produced
 * three "repositories" and could have satisfied the falsifier by themselves. Workspace-scoping is
 * what makes one repo one id no matter who is calling or how many keys exist.
 *
 * What that costs, stated plainly: the unsalted digest is reversible by dictionary for public
 * repositories (hash every GitHub URL, compare). It exists only inside the request body and is
 * never persisted; analytics only ever sees the workspace-salted value. That value is likewise
 * reversible by anyone holding both the database and a candidate list, which is the same trust
 * boundary as the customer evidence already stored there. The property being protected is that a
 * repository NAME or PATH can never reach analytics, which holds: the endpoint validates the
 * field by shape and nothing resembling a path can satisfy it.
 *
 * KEYLESS MODE NEVER REACHES THIS. It is called only from the cloud telemetry path, which is
 * itself gated on isLocalMode. A keyless install makes no request at all, a published promise
 * rather than an implementation detail.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

/** A first path segment only counts as a host if it looks like one. `localhost` is allowed. */
function looksLikeHost(segment: string): boolean {
    if (segment === 'localhost') return true;
    if (!segment.includes('.')) return false;
    // Reject a leading dot (../repo) and anything with path or drive punctuation.
    return /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(segment);
}

/**
 * Canonical form of a git remote: host + path, no protocol, no credentials, no `.git`, lowercased.
 *
 * Returns null for anything that is not a NETWORK remote. Local clones (`/Users/alice/repo.git`,
 * `file:///...`, `../repo`, `C:\dev\repo`) are deliberately rejected: they identify a path on one
 * machine, so the same project cloned locally by two people would count as two repositories, and
 * the falsifier is supposed to be hard to pass by accident. It also keeps anything path-shaped out
 * of the hash input entirely.
 */
export function normalizeRemote(raw: string | undefined | null): string | null {
    if (!raw) return null;
    let s = raw.trim();
    if (!s) return null;

    // Windows drive path, before anything else mistakes the colon for a scheme separator.
    if (/^[A-Za-z]:[\\/]/.test(s)) return null;
    // Explicitly local schemes.
    if (/^file:\/\//i.test(s)) return null;
    // Absolute or relative filesystem paths.
    if (s.startsWith('/') || s.startsWith('.') || s.startsWith('~')) return null;

    // scp-style: git@host:org/repo.git
    const scp = /^[A-Za-z0-9._-]+@([^:/]+):(.+)$/.exec(s);
    if (scp) {
        s = `${scp[1]}/${scp[2]}`;
    } else {
        s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
        // Strip embedded credentials (https://user:token@host/...).
        s = s.replace(/^[^@/]*@/, '');
    }

    // Trailing slashes first: `.../repo.git/` would otherwise keep its suffix, because `\.git$`
    // cannot match with a slash after it, and one repository would count twice.
    s = s.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

    const parts = s.split('/').filter(Boolean);
    if (parts.length < 2) return null;          // need host + at least one path segment
    if (!looksLikeHost(parts[0])) return null;  // not a network remote
    return parts.join('/');
}

/**
 * The unsalted digest sent to the endpoint. 32 hex chars: wide enough not to collide, narrow
 * enough to read in a query, and the exact shape the endpoint validates.
 */
export function computeRemoteDigest(normalizedRemote: string): string {
    return createHash('sha256').update(normalizedRemote).digest('hex').slice(0, 32);
}

/**
 * Resolve the repository's digest from a directory, or null when there is nothing safe to report:
 * no git, no origin, or a local-only remote. Null is a normal answer — those calls still count at
 * workspace level, exactly as they did before this existed.
 */
export function resolveRemoteDigest(cwd: string): string | null {
    try {
        const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
            cwd,
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        const normalized = normalizeRemote(remote);
        return normalized ? computeRemoteDigest(normalized) : null;
    } catch {
        return null;
    }
}

export function rootUriToPath(uri: string): string {
    const p = decodeURIComponent(uri.replace(/^file:\/\//, ''));
    // file:///C:/repo and VS Code's file:///c%3A/repo decode to `/C:/repo`; on Windows that resolves
    // to `D:\C:\repo`. Drop the slash before a drive letter.
    return /^\/[A-Za-z]:([\\/]|$)/.test(p) ? p.slice(1) : p;
}

/**
 * Where the work actually is, or null when nothing trustworthy says.
 *
 * MCP roots are the client's own statement of what it is working on. `process.cwd()` is only the
 * user's repository when the client launches the server from it, which Claude Code does and the
 * others do not: setup writes GLOBAL configs for Claude Desktop (~/Library/Application
 * Support/Claude), Grok Build (~/.cursor/mcp.json) and Windsurf, where the launch directory is
 * arbitrary.
 *
 * SO THERE IS NO SILENT CWD FALLBACK. An earlier version fell back to cwd whenever roots were
 * unavailable, which re-introduced the very failure the roots lookup exists to remove: under a
 * global config, cwd is usually not a repository at all (harmless, git fails, null) but can be
 * SOME OTHER repository — a home directory kept in git is the ordinary way this happens — and
 * then every call is attributed to the wrong repo. A silently wrong repository in a falsifier is
 * worse than a missing one, because the missing one is visible in the coverage line and the wrong
 * one is not.
 *
 * The fallback is opt-in via PATHMODE_REPO_FROM_CWD=1, for a client that has no roots support and
 * a user who knows they launch per-project.
 */
export async function resolveWorkspaceDirs(
    listRoots: () => Promise<{ roots: { uri: string }[] }>,
    env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
    const dirs: string[] = [];
    try {
        const res = await listRoots();
        for (const root of res?.roots ?? []) {
            if (typeof root?.uri === 'string' && root.uri.startsWith('file://')) {
                const p = rootUriToPath(root.uri);
                if (p) dirs.push(p);
            }
        }
    } catch {
        /* client does not support roots, or declined */
    }
    if (dirs.length > 0) return dirs;
    return env.PATHMODE_REPO_FROM_CWD === '1' ? [process.cwd()] : [];
}

/**
 * The digest for this session, or null when the answer is not unambiguous.
 *
 * A client may declare SEVERAL roots — a multi-folder workspace is ordinary in Grok Build and VS Code
 * — and taking the first one would pick a repository essentially at random, attributing the whole
 * session to whichever folder happened to be listed first. That is the same silent-wrong-repo
 * failure as the old cwd fallback wearing a different hat.
 *
 * So the rule is agreement, not arrival order: resolve every root, and report only when the
 * distinct digests come to exactly one.
 *   - one root that is a repo                  -> that repo
 *   - several roots inside the SAME repo       -> that repo (subfolders of one checkout agree)
 *   - several roots in DIFFERENT repos         -> null, genuinely ambiguous
 *   - a repo folder plus a non-repo folder     -> that repo; the non-repo contributes no digest,
 *                                                 and it is the only repository in the session
 *   - no roots, or none of them repositories   -> null
 *
 * `digestOf` is injected so the rule can be tested without a filesystem full of git repos.
 */
export async function resolveRepoDigest(
    listRoots: () => Promise<{ roots: { uri: string }[] }>,
    env: NodeJS.ProcessEnv = process.env,
    digestOf: (dir: string) => string | null = resolveRemoteDigest,
): Promise<string | null> {
    const dirs = await resolveWorkspaceDirs(listRoots, env);
    const distinct = new Set<string>();
    for (const dir of dirs) {
        const d = digestOf(dir);
        if (d) distinct.add(d);
    }
    return distinct.size === 1 ? [...distinct][0] : null;
}
