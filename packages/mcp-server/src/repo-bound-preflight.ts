import { isAbsolute, resolve } from 'node:path';
import { listRelative, otherMarkdownHint, type IntentFileLocation } from './intent-file-location';

/**
 * Why a repository-bound preflight must refuse rather than grade the workspace's current intent.
 *
 * Returns the refusal text. Split out from the handler so the rule is testable without standing
 * up a server. Only the no-argument preflight reaches it: an explicit intentId goes through
 * resolveExplicitIntent below and is never refused for anything about roots.
 *
 * Both absences refuse, for different reasons. `rootsInspected` false means we do not know which
 * repository we are in, so any answer is a guess. `rootsInspected` true means we do know, and we
 * know it has no intent.md — which is a fact about this repository, not licence to answer about a
 * different one. The second case used to fall through to the workspace's heuristic "current"
 * intent; on 2026-09-19 that graded a cancellation ticket in one repository against a demo
 * shoe-return intent from another.
 */
export function repoBoundPreflightRefusal(
    resolution: { kind: 'absent'; rootsInspected: boolean; otherMarkdown?: { dir: string; paths: string[] } },
): string {
    const hint = resolution.otherMarkdown
        ? otherMarkdownHint(resolution.otherMarkdown.dir, resolution.otherMarkdown.paths, NAME_THE_FILE)
        : '';
    return resolution.rootsInspected
        ? 'This repository has no intent.md, at its root or in an intent/ folder, so there is nothing here to '
          + `preflight.${hint} Write the intent first `
          + '(intent_save), or pass `spec` inline to grade a draft before saving, or pass `intentId` to check a '
          + 'specific saved intent. The workspace current intent was not used: it belongs to whatever was open '
          + 'last, not to this repository.'
        : 'Pathmode could not resolve this repository: the MCP client declared no usable workspace roots and the '
          + `server was not started in a repository with an intent.md.${hint} Pass \`repoRoot\` with the absolute path of `
          + 'the repository you are working in, here and to intent_save, or pass intentId or spec explicitly. The workspace current intent was not used '
          + 'because it may belong to a different repository. If you cannot tell which repository the person means, '
          + 'ask for its location before saving; never replace a different intent.';
}

const NAME_THE_FILE = 'Pass the one to check as `path`, or rename it intent.md.';

/** Several declared roots each carry an intent.md. `repoRoot` is the repair that names one of them. */
export function ambiguousRootsRefusal(paths: string[]): string {
    return `More than one MCP workspace root contains an intent.md (${paths.join(', ')}). Pass \`repoRoot\` `
        + 'with the absolute path of the repository you are working in, or pass intentId or spec explicitly; '
        + 'Pathmode will not guess which repository governs this preflight.';
}

/**
 * One repository keeps several intents in its intent/ folder (intent-file-location.ts). `path` is
 * the repair. Folder order is not "the intent this work is about", so none is picked.
 */
export function ambiguousIntentFilesRefusal(dir: string, paths: string[]): string {
    return `This repository keeps more than one intent file in intent/ (${listRelative(dir, paths)}). Pass the one `
        + 'to check as `path`; Pathmode will not pick one by folder order.';
}

/**
 * The file the agent named with `path`, resolved against the repositories this call is about.
 *
 * An absolute path is used as is. A relative one resolves against `dirs`, which is `repoRoot` when
 * the agent named it and otherwise the same directories a no-argument preflight inspects, and it
 * must exist in exactly one of them: a worktree and its main checkout both carry
 * `intent/checkout/intent.md`, and picking the first would be the arrival-order guess repo-id.ts
 * refuses to make. The path names a file to read, never one to write, so it is not confined to
 * the repository.
 */
export type NamedIntentPathResolution =
    | { kind: 'found'; path: string; dir?: string }
    | { kind: 'missing'; message: string }
    | { kind: 'ambiguous'; paths: string[] };

export function resolveNamedIntentPath(
    requested: string,
    dirs: string[],
    isFile: (path: string) => boolean,
): NamedIntentPathResolution {
    let raw = requested.trim();
    if (/^file:\/\//i.test(raw)) raw = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
    if (!raw) return { kind: 'missing', message: 'path is empty. Pass the intent file to check.' };
    if (isAbsolute(raw)) {
        const path = resolve(raw);
        return isFile(path) ? { kind: 'found', path } : { kind: 'missing', message: `No file at ${path}.` };
    }
    const matches = Array.from(new Set(dirs.map(dir => resolve(dir, raw))))
        .filter(isFile)
        .map(path => ({ path, dir: dirs.find(dir => resolve(dir, raw) === path) }));
    if (matches.length === 1) return { kind: 'found', ...matches[0] };
    if (matches.length > 1) return { kind: 'ambiguous', paths: matches.map(match => match.path) };
    return {
        kind: 'missing',
        message: `No file at ${raw} in ${dirs.join(', ') || 'any known repository'}. Pass an absolute path, or `
            + '`repoRoot` with the repository the path is relative to.',
    };
}

/**
 * The repository the AGENT names, for a client that declares no workspace roots.
 *
 * Grok Build, Codex, Windsurf and programmatic MCP clients run the server from a global config, so
 * neither roots nor the launch directory say which repository the work is in, and repo-id.ts
 * rightly refuses to guess from cwd. On 2026-09-17..22 the one active external workspace ran four
 * such clients and 18 of its 27 preflights were refused as `repo_unresolved`. The agent always
 * knows its working directory; naming it is a deliberate statement about this call, not the
 * silent cwd fallback that repo-id.ts rejects, because a wrong answer is the agent's own visible
 * argument rather than an accident of how the client was configured.
 *
 * It must be absolute. A relative path would resolve against the server's launch directory, which
 * is the exact guess this argument exists to replace. A `file://` URI is accepted because roots
 * arrive in that form and an agent may echo one. `io` is injected so the rule is testable without
 * a filesystem.
 */
export type ExplicitRepoRootResolution<T> =
    | { kind: 'found'; dir: string; path: string; intent: T }
    | { kind: 'absent'; dir: string; otherMarkdown: string[] }
    | { kind: 'ambiguous'; dir: string; paths: string[] }
    | { kind: 'invalid'; message: string };

/** The directory `repoRoot` names, or why it names none. Shared by the preflight and the writes. */
export function normalizeRepoRoot(
    repoRoot: string,
    isDirectory: (dir: string) => boolean,
): { dir: string } | { message: string } {
    let raw = repoRoot.trim();
    if (/^file:\/\//i.test(raw)) raw = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
    if (!raw) {
        return { message: 'repoRoot is empty. Pass the absolute path of the repository you are working in.' };
    }
    if (!isAbsolute(raw)) {
        return {
            message: `repoRoot must be an absolute path; "${raw}" is relative, and a relative path would resolve `
                + 'against the server\'s launch directory, which is the guess this argument replaces. Pass the '
                + 'absolute path of the repository you are working in.',
        };
    }
    const dir = resolve(raw);
    if (!isDirectory(dir)) {
        return {
            message: `repoRoot "${dir}" is not a directory on the machine this server runs on. Pass the repository `
                + 'path as that machine sees it.',
        };
    }
    return { dir };
}

export function resolveExplicitRepoRoot<T>(
    repoRoot: string,
    io: {
        isDirectory: (dir: string) => boolean;
        locate: (dir: string) => IntentFileLocation;
        readIntent: (path: string) => T | null;
    },
): ExplicitRepoRootResolution<T> {
    const named = normalizeRepoRoot(repoRoot, io.isDirectory);
    if ('message' in named) return { kind: 'invalid', message: named.message };
    const { dir } = named;
    const location = io.locate(dir);
    if (location.kind === 'ambiguous') return { kind: 'ambiguous', dir, paths: location.paths };
    if (location.kind === 'absent') return { kind: 'absent', dir, otherMarkdown: location.otherMarkdown };
    const intent = io.readIntent(location.path);
    return intent ? { kind: 'found', dir, path: location.path, intent } : { kind: 'absent', dir, otherMarkdown: [] };
}

/**
 * The named repository has no intent.md. intent_save with the same `repoRoot` is the repair, unless
 * something stops that write (`saveBlocker`, from named-write-root.ts); then the refusal says what,
 * rather than recommend a call that would be refused.
 */
export function explicitRootAbsentRefusal(
    dir: string,
    saveBlocker: string | null,
    otherMarkdown: string[] = [],
): string {
    const save = saveBlocker === null
        ? `Write the intent first (intent_save with \`repoRoot\` ${JSON.stringify(dir)}), or pass \`spec\` inline to grade a draft before saving`
        : `Pass \`spec\` inline to grade a draft. intent_save cannot write there: ${saveBlocker.replace(/\.$/, '')}`;
    return `No intent.md at ${dir}, at its root or in an intent/ folder, so there is nothing there to preflight.`
        + `${otherMarkdownHint(dir, otherMarkdown, NAME_THE_FILE)} ${save}; or pass \`intentId\` to check `
        + 'a specific saved intent. The workspace current intent was not used: it belongs to whatever was open last, '
        + 'not to this repository.';
}

/** Resolve an explicit id from the saved collection, without discovering repository roots. */
export async function resolveExplicitIntent<T>(
    intentId: string,
    mode: 'local' | 'cloud',
    lookupSaved: (id: string) => Promise<T | undefined>,
): Promise<
    | { kind: 'found'; intent: T; sourceNote: string }
    | { kind: 'unresolved'; message: string; isError: boolean }
> {
    const saved = await lookupSaved(intentId);
    if (saved) {
        return {
            kind: 'found',
            intent: saved,
            sourceNote: mode === 'local' ? `local intent ${intentId}` : `intent ${intentId}`,
        };
    }
    return {
        kind: 'unresolved',
        isError: false,
        message: mode === 'local'
            ? `No local intent with id "${intentId}". Check intent.md or .pathmode/intents/.`
            : `No intent with id "${intentId}" in this workspace.`,
    };
}
