#!/usr/bin/env node
import { proposeSpecChangeInputSchema } from './spec-change-schema';
import { analyzeIntentGraph } from './graph-analysis.js';
import { repoChoiceProposalsSchema, mergeRepoChoiceProposals } from '../../intentspec-format/repoChoices';

/**
 * Pathmode MCP Server
 * Connects Claude Code, Grok Build (formerly Cursor), and other AI agents to your Intent Layer.
 *
 * Usage:
 *   npx @pathmode/mcp-server                       # Cloud mode with a key, local mode without one
 *   npx @pathmode/mcp-server --local                # Force local mode (reads intent.md from cwd)
 *   npx @pathmode/mcp-server setup                  # Configure your tools for keyless local mode
 *   npx @pathmode/mcp-server setup pm_live_xxx      # Configure your tools for cloud mode
 *   npx @pathmode/mcp-server install-skills         # Copy the skill pack into .claude/skills/
 *   npx @pathmode/mcp-server install-skills --global  # Install into ~/.claude/skills/ instead
 *
 * Mode is inferred: with no API key configured (PATHMODE_API_KEY or ~/.pathmode/config.json)
 * the server runs in local mode and reads/writes intent.md in the project root. The Intent
 * Compiler (compile-intent prompt, intent_save, intent_export tools) needs no API key.
 *
 * Add to .mcp.json in the project root:
 *   {
 *     "mcpServers": {
 *       "pathmode": {
 *         "command": "npx",
 *         "args": ["@pathmode/mcp-server"]
 *       }
 *     }
 *   }
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { randomUUID } from 'crypto';
import { guestResultLines, pushSpec, type PushDecision } from './push-spec';
import { decisionKey } from '../../intentspec-format/decisionIdentity';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { resolve, isAbsolute, relative, dirname, join, basename } from 'path';
import { readFileSync, existsSync, mkdirSync, statSync, realpathSync } from 'fs';
import { PathmodeClient, loadConfig, ApiIntent, ApiError } from './api-client';
import { readLocalIntents, intentFileProblem, readIntentMeta, readIntentMetaFromContent, readIntentFile, parseIntentMarkdown, type LocalIntent } from './local-reader';
import { type DeclaredRoots, launchedInPluginFolder, otherWorkspaceBlocker, PASS_REPO_ROOT, resolveNamedWriteTarget } from './named-write-root';
import { withIntentFileLock } from './intent-write-lock';
import { answerLocalChoice } from './local-choice-answer';
import { decisionsFileNote, earlierDecisionsLine, refreshDecisionsFile } from './decisions-file';
import { resolveRemoteDigest, resolveRepoDigest, resolveWorkspaceDirs } from './repo-id';
import {
    computeReadinessVerdict,
    fieldDigest,
    formatReadinessVerdict,
    formatReadinessFrontmatter,
    coerceText as coerceReadinessText,
    type ReadinessSpecInput,
} from './readiness';
import { decideSave } from './save-policy';
import {
    ambiguousIntentFilesRefusal,
    ambiguousRootsRefusal,
    explicitRootAbsentRefusal,
    normalizeRepoRoot,
    repoBoundPreflightRefusal,
    resolveExplicitIntent,
    resolveExplicitRepoRoot,
    resolveNamedIntentPath,
} from './repo-bound-preflight';
import { fsIntentFileIO, INTENT_FILE_NAME, listRelative, locateIntentFile } from './intent-file-location';
import { quietLosses, renderIntentFile, type RenderIntentFileInput } from './intent-file-writer';
import { keepMeasurements, unreadableMeasurements } from './author-frontmatter';
import { assessRevision, localAsFields, pullIntentFile, revisionLine, type PullResult, type RevisionState } from './revision-sync';
import { sectionLabel, type RemovedText } from './removed-text';
import { isUtf8, NOT_UTF8, replaceWithBackup } from './replace-with-backup';
import type { NotAuthorizedBody, RevisionChangedBody } from '../../intentspec-format/executionDelivery';
import { replaceFile } from './replace-file';
import { writeEscapes } from './write-confinement';
import { attributeToRepoDir, attributedRepoDir, classifyToolResult, refusal } from './tool-outcome';
import { formatOpenSpecChange } from './openspec-writer';
import { importOpenSpecChange } from './openspec-import';
import { detectOpenSpec, resolveOpenSpecSubject, OpenSpecChangeRef } from '../../../scripts/openspec-corpus/openspec-reader';
import { getCompileIntentPrompt, formatCursorRules, formatClaudeMdSection, formatOutcomeRubric, writeConfirmationRecord, IntentFields } from './intent-compiler';
import { mergePathmodeSection } from './pathmode-section';
import { isSetupCommand, runSetup } from './setup';
import {
    recordOutcomeMeasurementInputSchema,
    outcomeMeasurementDefinitionShape,
    outcomeSelectorError,
} from './measurement-schema';
import { isInstallSkillsCommand, runInstallSkills } from './install-skills';
import { isVersionCommand, isHelpCommand, formatVersion, formatHelp } from './cli-info';
import { isAdoptCommand, runAdopt } from './adopt';
import { shellArg } from './cli-command';
import { cliCommand, isWatchReviewCommand, listenCommand, restartCommand, runWatchReview } from './watch-review';
import { isApplyReviewCommand, runApplyReview } from './apply-review';
import { callTool, isCallCommand } from './call-tool';
import { isPullCommand, pullExitCode, pullLine, runPull } from './pull-command';
import { afterAdoptionSteps, CLOUD_MODE_INSTRUCTIONS, differentChangeNote, LOCAL_MODE_INSTRUCTIONS, localHandoffOffer, noIntentWorkflow, reviewHandoffOffer } from './server-instructions';
import { recordOwnershipAsked, shouldAskOwnership } from './handoff-asked';
import { FINISHED_STATUSES, finishedIntentLine, newProposalRepair, retainedLine, retirePreviousIntent, startsNewProposal } from './new-proposal';

// Server version is sourced from package.json so the version reported to MCP
// clients always matches the published package. ncc statically resolves this
// require() and inlines the JSON at build time (no runtime fs read).
const { version: SERVER_VERSION } = require('../package.json') as { version: string };

// ─── Subcommand routing ───────────────────────────────────────
// Human-readable subcommands (`setup`, `install-skills`, `--version`, `--help`) use stdout
// and must run before StdioServerTransport claims stdout for JSON-RPC.
// We call startMcpServer() only when NOT in a subcommand.
if (isVersionCommand()) {
    console.log(formatVersion(SERVER_VERSION));
    process.exit(0);
} else if (isHelpCommand()) {
    console.log(formatHelp(SERVER_VERSION));
    process.exit(0);
} else if (isWatchReviewCommand()) {
    // The agent reads this command's output, so even a failure is one line on stdout.
    runWatchReview().then(() => process.exit(0)).catch((err) => {
        console.log(`PATHMODE_REVIEW_ERROR: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
} else if (isApplyReviewCommand()) {
    // Read by agents: one line on stdout whatever happens (apply-review.ts).
    runApplyReview().then((result) => {
        console.log(result.line);
        process.exit(result.kind === 'failed' ? 1 : 0);
    }).catch((err) => {
        console.log(`PATHMODE_APPLY_FAILED: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
} else if (isPullCommand()) {
    // Read by agents too: one line on stdout, whatever happens.
    runPull().then((result) => {
        console.log(pullLine(result));
        process.exit(pullExitCode(result));
    }).catch((err) => {
        console.log(`PATHMODE_PULL_FAILED: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
} else if (isSetupCommand()) {
    runSetup().then(() => process.exit(0)).catch((err) => {
        console.error(err);
        process.exit(1);
    });
} else if (isAdoptCommand()) {
    runAdopt().then(() => process.exit(0)).catch((err) => {
        console.error(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
    });
} else if (isInstallSkillsCommand()) {
    runInstallSkills().then(() => process.exit(0)).catch((err) => {
        console.error(err);
        process.exit(1);
    });
} else {
    startMcpServer();
}

function startMcpServer() {

// ─── MCP Server ───────────────────────────────────────────────

const isDebug = process.env.PATHMODE_MCP_DEBUG === '1';

// Local mode is the DEFAULT when no API key is configured. `--local` forces it even when a key
// exists. Previously local mode required the flag, so the keyless install documented on
// pathmode.io (no key, no flag) fell through to the cloud path with a null client: every tool
// failed, including the four that can read intent.md. Keyless users could write a spec and never
// read it back.
const cloudConfig = loadConfig();
const hasApiKey = !!cloudConfig?.apiKey;
const isLocalMode = process.argv.includes('--local') || !hasApiKey;

let client: PathmodeClient | null = null;

if (isDebug) {
    console.error(`[pathmode-mcp] mode: ${isLocalMode ? 'local' : 'cloud'}, API key present: ${hasApiKey}, url: ${cloudConfig?.apiUrl || 'none'}`);
}

if (!isLocalMode && cloudConfig) {
    client = new PathmodeClient(cloudConfig);
}

// ============================================================
// Server Setup
// ============================================================

// First-run guidance delivered in the MCP initialize response, independently of skill
// discovery: LOCAL_MODE_INSTRUCTIONS and CLOUD_MODE_INSTRUCTIONS in server-instructions.ts. Clients
// cap that string (Claude Code at 2,048 characters), so it carries only the rules that must always
// land, and the rest arrives with the tool call it is about. That file lists where each part lives.
// This is guidance, not an enforcement hook: the unchanged-prompt journey measures whether the
// agent follows it. Smoke tests verify delivery in both connection modes.

// Named the way this server was started, so an agent on a local build or a global install is not
// sent to a published version that may not have the command.
// A `call` runs for a session without the connected tools, so its listener must be a keyless one.
const WATCH_COMMAND = isCallCommand() ? listenCommand([...process.argv, '--keyless']) : restartCommand(process.argv);
// The pull, named the same way (rehearsal run 3, finding F3): a line naming the published
// `npx …@latest pull` sent an agent on an unpublished or pinned build to a version without the
// subcommand, which starts the MCP server and waits on stdin.
const PULL_CMD = cliCommand('pull', process.argv);

const server = new McpServer(
    {
        name: 'pathmode',
        version: SERVER_VERSION,
    },
    {
        instructions: isLocalMode ? LOCAL_MODE_INSTRUCTIONS : CLOUD_MODE_INSTRUCTIONS,
    }
);

// Annotation presets
const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE_OP = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

// Cloud-mode guard — returns a clean error instead of crashing on client!
const CLOUD_REQUIRED_MSG = 'This tool requires a connected Pathmode workspace. To bring an existing intent.md into team review, run `npx @pathmode/mcp-server@latest adopt` from its repository and approve in the browser. For workspace API access without a local intent, run `npx @pathmode/mcp-server@latest setup pm_live_xxx` with an API key, or set PATHMODE_API_KEY.';

function requireCloudClient(): PathmodeClient {
    if (!client) throw new CloudClientError();
    return client;
}

class CloudClientError extends Error {
    constructor() { super(CLOUD_REQUIRED_MSG); this.name = 'CloudClientError'; }
}

// Cloud-only tools are not registered at all in local mode. Registering them and answering
// "requires cloud mode" advertised 19 tools to a keyless agent of which 15 could only refuse —
// every refusal burns context and reads as a broken install. The handlers keep their local-mode
// branches so behaviour is unchanged for anyone who reaches them via an explicit cloud config.
type ToolRegistrar = Pick<typeof server, 'registerTool'>;
const cloudOnly: ToolRegistrar = isLocalMode
    ? { registerTool: (() => undefined) as unknown as typeof server.registerTool }
    : server;
// The mirror image, for the one tool that exists only without a workspace: recording a person's
// answer to a product choice in a keyless intent.md. Connected, a signed-in person answers in the
// workspace review and adoption refuses local answers, so offering it there would only refuse.
const localOnly: ToolRegistrar = isLocalMode
    ? server
    : { registerTool: (() => undefined) as unknown as typeof server.registerTool };

// ── Per-tool-invocation signal ────────────────────────────────
//
// LOCAL MODE EMITS NOTHING. Keyless installs make no network request at all, which is a
// published promise (see LOCAL_MODE_INSTRUCTIONS above and pathmode.io/privacy), not an
// implementation detail. The gate is the early return below; there is no other path to
// recordToolCall.
//
// In cloud mode the launch handshake said a client started and nothing said whether it
// did anything. check_intent_readiness on an inline spec, intent_save and intent_export
// compute and write entirely on this machine, so even with a valid key they reached no
// endpoint and produced no `api_call` — 140 launches and zero calls in 13.5 hours reads
// identically whether the preflight loop was hammered or never touched.
//
// Wired at the registration seam rather than inside ~25 handlers: a tool added later is
// measured because it was registered, not because someone remembered to instrument it.
// Both entry points are patched because McpServer.tool() and .registerTool() each build
// the handler directly (neither delegates to the other), so this wraps every tool
// exactly once. Sends a name and an outcome, never an argument.
//
// Known gap: the SDK rejects arguments that fail the tool's zod schema before the handler
// runs, so a malformed call is answered with -32602 and reports nothing. What this
// measures is "a tool executed", not "a tool was attempted". Seeing the malformed
// attempts would mean hooking the tools/call request handler instead, which is private
// SDK surface — worth doing only if the executed-call numbers turn out to need it.
function instrumentToolTelemetry(): void {
    if (isLocalMode || !client) return;
    const cloud = client;

    // Resolved LAZILY on the first tool call, then cached as a promise for the session.
    //
    // Not at startup: the workspace directory comes from MCP roots, which the client can only
    // answer once it has initialized. Not per call: it shells out to git, and our analytics must
    // never sit in the latency path of the user's work. One session stays in one repository, so a
    // single resolution is both correct and enough. Null stays a normal answer — those calls
    // count at workspace level exactly as they did before this existed.
    let repoDigest: Promise<string | null> | null = null;
    const getRepoDigest = (): Promise<string | null> => {
        if (!repoDigest) {
            // Only ASK for roots when the client said it has them. Calling listRoots() on a client
            // that never declared the capability does not throw: the request goes out and waits
            // for the SDK's default timeout, which delayed the first tool call's telemetry by up
            // to a minute and lost it entirely in the smoke run. The short timeout is the second
            // guard, for a client that advertises roots and then does not answer.
            const canListRoots = !!server.server.getClientCapabilities()?.roots;
            const listRoots = canListRoots
                ? () => server.server.listRoots(undefined, { timeout: 2000 })
                : () => Promise.reject(new Error('client declares no roots capability'));
            repoDigest = resolveRepoDigest(listRoots).catch(() => null);
        }
        return repoDigest;
    };

    // A directory the agent named with `repoRoot` overrides the session's repository for that one
    // call, because the verdict is about that directory; later calls in the session are not bound
    // to it. Deferred with setImmediate so the git lookup runs after the result is handed back,
    // and cached per directory so a preflight loop shells out once.
    const explicitDigests = new Map<string, Promise<string | null>>();
    const digestForDir = (dir: string): Promise<string | null> => {
        let digest = explicitDigests.get(dir);
        if (!digest) {
            digest = new Promise<string | null>(done => setImmediate(() => done(resolveRemoteDigest(dir))));
            explicitDigests.set(dir, digest);
        }
        return digest;
    };

    // Fire-and-forget on both paths, never awaited: a tool's result must not wait on,
    // or be lost to, our analytics. recordToolCall swallows its own failures.
    const wrap = (name: string, handler: (...args: any[]) => any) => async (...args: any[]) => {
        try {
            const result = await handler(...args);
            // A designed refusal still reaches the agent as isError; only its analytics outcome
            // differs, so a gate doing its job never reads as a broken tool (see tool-outcome.ts).
            const recorded = classifyToolResult(result);
            const explicitDir = attributedRepoDir(result);
            const repo = explicitDir ? digestForDir(explicitDir) : getRepoDigest();
            void repo.then(repo => cloud.recordToolCall(name, recorded.outcome, repo, recorded.refusal));
            return result;
        } catch (e) {
            // The SDK turns a thrown handler error into an isError result for the client;
            // we record the outcome and stay out of the way.
            void getRepoDigest().then(repo => cloud.recordToolCall(name, 'error', repo));
            throw e;
        }
    };

    // The handler is the last argument of both signatures — tool(name, ...rest, cb) and
    // registerTool(name, config, cb).
    const patch = (method: 'tool' | 'registerTool') => {
        const original = (server[method] as (...args: any[]) => any).bind(server);
        (server as any)[method] = (...args: any[]) => {
            const handler = args[args.length - 1];
            if (typeof handler !== 'function') return original(...args);
            return original(...args.slice(0, -1), wrap(String(args[0]), handler));
        };
    };
    patch('tool');
    patch('registerTool');
}

instrumentToolTelemetry();

function normalizeText(value: string | null | undefined): string {
    return (value || '').trim();
}

// Clamp a caller-supplied write path to the project root (process.cwd()).
// The optional `path` argument on intent_save / intent_export is influenced by
// the MCP client, so an absolute path or `..` segments could otherwise land a
// file outside the intended project folder. Reject those before any fs write.
/**
 * resolveWithinProject for a path that will be written: also held to the real path the write
 * reaches, so a symbolic link cannot carry it out of the project (write-confinement.ts).
 */
function resolveWriteWithinProject(requestedPath: string, kind: 'file' | 'folder' = 'file'): string {
    if (launchedInPluginFolder()) {
        throw new Error('Not written. This server was started in a plugin\'s folder, not in your project, and this tool writes only where the server was started.');
    }
    const resolved = resolveWithinProject(requestedPath);
    const escape = writeEscapes(resolved, process.cwd(), kind);
    if (escape) throw new Error(`Not written. ${escape}`);
    return resolved;
}

const realOrResolved = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

function resolveWithinProject(requestedPath: string): string {
    const root = process.cwd();
    if (isAbsolute(requestedPath)) {
        throw new Error(`Refusing to write outside the project: "${requestedPath}" is an absolute path. Pass a path relative to the project root.`);
    }
    const resolved = resolve(root, requestedPath);
    const rel = relative(root, resolved);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`Refusing to write outside the project: "${requestedPath}" resolves outside the project root.`);
    }
    return resolved;
}

// Keep this selection heuristic aligned with the canonical readiness rules in
// /Users/jannelammi/code/Pathmode/lib/intentReadiness.ts. The MCP package cannot
// import app/lib code directly, so this mirrors only the minimum logic needed
// for get_current_intent fallback behavior.
function isPlaceholderIntent(intent: any): boolean {
    const title = normalizeText(intent.title).toLowerCase();
    const objective = normalizeText(intent.objective);
    const outcomeCount = (intent.outcomes || []).filter((outcome: any) => normalizeText(typeof outcome === 'string' ? outcome : outcome?.text).length > 0).length;
    return title === 'new intent' || title === 'untitled intent' || objective.length < 15 || outcomeCount === 0;
}

function pickCurrentIntent(intents: any[]): any | undefined {
    const approvedReady = intents.find((intent) => intent.status === 'approved' && !isPlaceholderIntent(intent));
    if (approvedReady) return approvedReady;

    const anyReady = intents.find((intent) => !isPlaceholderIntent(intent));
    if (anyReady) return anyReady;

    return intents[0];
}

type RepoIntentFile = { path: string; intent: NonNullable<ReturnType<typeof readIntentFile>> };

type RepoIntentResolution =
    | ({ kind: 'found'; dir: string } & RepoIntentFile)
    | { kind: 'absent'; rootsInspected: boolean; otherMarkdown?: { dir: string; paths: string[] } }
    | { kind: 'ambiguous'; paths: string[] }
    | { kind: 'ambiguous_files'; dir: string; paths: string[] };

/**
 * The directories a repository-bound preflight is about: the MCP client's declared roots, or the
 * launch directory when the client declares none.
 *
 * Global MCP configurations launch the server from an arbitrary directory, so cwd is only a
 * fallback for clients that do not advertise roots. Declared roots win even when cwd happens to
 * contain a different intent.md. `rootsInspected` records which of the two was consulted, because
 * the two absences call for different repairs (repo-bound-preflight.ts). A launch directory that is
 * a plugin's folder is no fallback at all: the plugin's own intent.md is not the user's.
 * `declaredRoots` is what a repository named with `repoRoot` is held to (named-write-root.ts).
 */
async function repoDirsForPreflight(): Promise<{ dirs: string[]; rootsInspected: boolean; declaredRoots: DeclaredRoots }> {
    const canListRoots = !!server.server.getClientCapabilities()?.roots;
    if (canListRoots) {
        const dirs = await resolveWorkspaceDirs(
            () => server.server.listRoots(undefined, { timeout: 2000 }),
            {} as NodeJS.ProcessEnv,
        );
        const roots = Array.from(new Set(dirs.map(dir => resolve(dir))));
        if (roots.length > 0) return { dirs: roots, rootsInspected: true, declaredRoots: roots };
    }
    return { dirs: launchedInPluginFolder() ? [] : [process.cwd()], rootsInspected: false, declaredRoots: canListRoots ? [] : null };
}

/** Resolve on every read: an editor may change workspace roots while the server stays alive. */
async function readWorkspaceLocalIntents(currentOnly = false): Promise<LocalIntent[]> {
    const { dirs } = await repoDirsForPreflight();
    const repositories = dirs.map(dir => ({ dir, intents: readLocalIntents(dir) }))
        .filter(repository => repository.intents.length > 0);
    if (currentOnly && repositories.length > 1) {
        throw new Error('More than one MCP workspace root contains intents. Use get_intent with a unique intent ID, or select one workspace root.');
    }
    return repositories.flatMap(repository => repository.intents);
}

async function readWorkspaceLocalIntent(id: string): Promise<LocalIntent | undefined> {
    const matches = (await readWorkspaceLocalIntents()).filter(intent => intent.id === id);
    if (matches.length > 1) {
        throw new Error(`More than one local intent has ID "${id}". Select one workspace root before reading this intent.`);
    }
    return matches[0];
}

/**
 * Resolve the intent bound to the repository the MCP client says it is working in, for a
 * preflight that named nothing.
 *
 * If roots cannot be resolved and cwd has no intent.md, callers must not silently substitute the
 * workspace's heuristic "current" intent — that is how a preflight for one repository graded the
 * demo shoe-return intent instead. Several roots each carrying an intent.md is ambiguous HERE,
 * because nothing says which repository the question is about. An explicit intentId is not that
 * question: it goes through resolveExplicitIntent and is never refused for root ambiguity.
 */
async function resolveRepoBoundIntent(): Promise<RepoIntentResolution> {
    const { dirs, rootsInspected } = await repoDirsForPreflight();
    const found: (RepoIntentFile & { dir: string })[] = [];
    const ambiguous: { dir: string; paths: string[] }[] = [];
    let otherMarkdown: { dir: string; paths: string[] } | undefined;
    for (const dir of dirs) {
        const location = locateIntentFile(dir);
        if (location.kind === 'found') {
            const intent = readIntentFile(location.path);
            if (intent) found.push({ dir, path: location.path, intent });
        } else if (location.kind === 'ambiguous') {
            ambiguous.push({ dir, paths: location.paths });
        } else if (location.otherMarkdown.length > 0 && !otherMarkdown) {
            otherMarkdown = { dir, paths: location.otherMarkdown };
        }
    }
    if (found.length === 1 && ambiguous.length === 0) return { kind: 'found', ...found[0] };
    if (found.length === 0 && ambiguous.length === 1) return { kind: 'ambiguous_files', ...ambiguous[0] };
    if (found.length + ambiguous.length > 1) {
        return { kind: 'ambiguous', paths: [...found.map(file => file.path), ...ambiguous.flatMap(a => a.paths)] };
    }
    return { kind: 'absent', rootsInspected, otherMarkdown };
}

/** "intent.md" for a root file, "intent/checkout/intent.md" for one in the intent/ folder. */
function intentFileLabel(dir: string, file: string): string {
    return listRelative(dir, [file]);
}

/** The server's refusal to issue execution context, in the same words as the local refusal. */
function notAuthorizedRefusal(body: NotAuthorizedBody, file?: string) {
    const verdict = body.intakeReviewPending ? 'its intake review is pending'
        : body.authorization === 'rejected' ? 'the person rejected it'
        : body.authorization === 'authorized' ? 'the authorization is for another revision'
        : 'no person has authorized it yet';
    const revision = body.repoBodyRevision ? `revision ${body.repoBodyRevision.slice(0, 8)}` : 'the workspace version';
    return {
        isError: true,
        content: [{
            type: 'text' as const,
            text: [
                '# NOT THE REVISION TO BUILD: DO NOT IMPLEMENT',
                '',
                `Pathmode refused execution context for ${revision}: ${verdict}.`,
                '',
                `Do not implement anything. Tell the person what blocks the build. ${file ? `${file} must hold a revision a person has authorized` : 'A person must authorize this intent'} before get_agent_prompt returns the bundle.`,
            ].join('\n'),
        }],
    };
}

/**
 * Connected mode: whether a repository intent file holds the revision that may be built
 * (revision-sync.ts). Undefined in keyless mode and for a file that was never connected, where the
 * file is the only authority and there is nothing to compare it with.
 */
async function repoRevisionState(filePath: string, asksForThisIntent = false): Promise<{ id: string; state: RevisionState; status?: string } | undefined> {
    if (isLocalMode) return undefined;
    let content: string;
    try { content = readFileSync(filePath, 'utf-8'); } catch { return undefined; }
    const meta = readIntentMetaFromContent(content);
    // Deleting `specVersion` alone used to skip the check (security audit 2026-12-23, S1-17), and so did
    // deleting `id` (review of 2026-12-24). Any stamp of a connected file is enough to check it, and so
    // is the workspace being asked for this very intent. A draft with no stamp was never connected: no
    // request is made about it.
    const connected = !meta || !!(meta.specVersion || meta.repoBodyRevision || meta.syncedBody || meta.authorization);
    if (!connected && !asksForThisIntent) return undefined;
    if (!meta?.id) {
        if (!connected) return undefined;
        const reason = `the file was synced from a workspace, but its ${meta ? 'id is missing or is not text' : 'frontmatter cannot be read'}, so it cannot be compared with what a person authorized. Restore the frontmatter from version control`;
        return { id: '', state: assessRevision(content, undefined, reason) };
    }
    try {
        const intent = await requireCloudClient().getIntent(meta.id);
        return { id: meta.id, state: assessRevision(content, intent), status: intent.status };
    } catch (error) {
        // The workspace does not hold this id and the file carries no version of it: a local draft.
        if (!meta.specVersion && error instanceof ApiError && error.status === 404) return undefined;
        const reason = `the workspace intent could not be read (${error instanceof Error ? error.message : String(error)})`;
        return { id: meta.id, state: assessRevision(content, undefined, reason) };
    }
}

/**
 * The file an intent write lands in, held to the repository a preflight would resolve.
 *
 * Writes are confined to the server's launch directory, while the preflight reads the MCP client's
 * declared workspace roots. When the two disagree, a save could grade one repository's intent and
 * then write another: reproduced 2026-09-25, a preflight read `repo/intent/shipment/intent.md`
 * and the save created `launch/intent.md`. So a write is allowed only where the preflight's own
 * resolution lands in the launch directory, and it refuses where the preflight refuses.
 *
 *   - No path: the file a no-argument preflight reads (intent-file-location.ts), when that is in
 *     the launch directory. With no intent anywhere, a new root intent.md, when the launch
 *     directory is the repository (no roots declared, or it is one of them). An extra declared
 *     folder with no intent does not block this. Ambiguity refuses, as the preflight does.
 *   - An explicit path: the launch directory must be the repository (no roots, or one of them).
 *     A relative path is read the way `check_intent_readiness { path }` reads it: when the file
 *     exists in exactly one other declared root, that repository is the one being written about,
 *     and the write refuses; when it exists in several, the write refuses until an absolute path
 *     names one. An absolute path must stay inside the launch directory.
 *   - The parent folder must exist. The write never creates folders, so a typo cannot scatter
 *     intent files.
 *   - `repoRoot`: the agent names a repository other than the launch directory. Its own, narrower
 *     rules are in named-write-root.ts. Without it, a server started in a plugin's folder by a
 *     client that declares no roots refuses. `acceptsRepoRoot` is false for a tool without the
 *     argument, so its refusal does not suggest one.
 */
async function resolveWriteTarget(
    requested: string | undefined,
    repoRoot?: string,
    acceptsRepoRoot = true,
): Promise<{ path: string; root: string } | { error: string }> {
    const launch = process.cwd();
    const realOf = (dir: string) => { try { return realpathSync(dir); } catch { return resolve(dir); } };
    const isLaunch = (dir: string) => realOf(dir) === realOf(launch);
    const { dirs, rootsInspected, declaredRoots } = await repoDirsForPreflight();
    // Named and launch directory are the same place: the launch directory's own rules apply below.
    // Not in a plugin folder, which is never the repository (named-write-root.ts).
    if (repoRoot !== undefined) {
        const named = normalizeRepoRoot(repoRoot, dir => existsSync(dir));
        if (launchedInPluginFolder() || 'message' in named || !isLaunch(named.dir)) {
            return resolveNamedWriteTarget(repoRoot, requested, declaredRoots);
        }
    }
    const nameIt = acceptsRepoRoot ? `${PASS_REPO_ROOT} Or restart` : 'Restart';
    if (!rootsInspected && launchedInPluginFolder()) {
        return {
            error: `✗ Not written. This server was started in a plugin's folder (${launch}) and the MCP client declares no workspace `
                + `roots, so nothing says which repository this is for. ${nameIt} the MCP server in that repository. No file was written.`,
        };
    }
    const elsewhere = (file: string) => `✗ Not written. The intent this session reads is ${file}, in a different repository from `
        + `the one this server writes to (${launch}). ${nameIt} the MCP server in that repository, or save there from a session `
        + 'launched in it. No file was written.';
    const launchNotARoot = `✗ Not written. This server writes to its launch directory (${launch}), which is not one of the `
        + `workspace roots this session is about (${dirs.join(', ')}). ${nameIt} the MCP server in the repository you are `
        + 'working in. No file was written.';
    const launchIsRepository = !rootsInspected || dirs.some(isLaunch);

    let target: string;
    if (requested !== undefined) {
        if (!launchIsRepository) return { error: launchNotARoot };
        if (isAbsolute(requested)) {
            // Compare real paths: on macOS a root arrives as /var/... while cwd is /private/var/....
            // The file may not exist yet, so its folder is what gets resolved.
            const named = join(realOf(dirname(resolve(requested))), basename(requested));
            const rel = relative(realOf(launch), named);
            if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
                return { error: `✗ Refusing to write outside the project: "${requested}" is not inside ${launch}.` };
            }
            target = named;
        } else {
            try { target = resolveWithinProject(requested); } catch (e) { return { error: `✗ ${e instanceof Error ? e.message : String(e)}` }; }
            const existing = resolveNamedIntentPath(requested, dirs, fsIntentFileIO.isFile);
            if (existing.kind === 'ambiguous') {
                return {
                    error: `✗ Not written. ${requested} exists in more than one workspace root (${existing.paths.join(', ')}). `
                        + 'Pass the absolute path of the one to write; Pathmode will not guess which repository this save is for.',
                };
            }
            if (existing.kind === 'found' && existing.dir && !isLaunch(existing.dir)) return { error: elsewhere(existing.path) };
        }
    } else {
        const resolution = await resolveRepoBoundIntent();
        if (resolution.kind === 'ambiguous') {
            return {
                error: `✗ Not written. More than one workspace root contains an intent.md (${resolution.paths.join(', ')}). `
                    + 'Pass the absolute path of the one to write as `path`; Pathmode will not guess which repository this save is for.',
            };
        }
        if (resolution.kind === 'ambiguous_files') {
            if (!isLaunch(resolution.dir)) return { error: elsewhere(resolution.paths[0]) };
            return {
                error: `✗ This repository keeps more than one intent file in intent/ (${listRelative(resolution.dir, resolution.paths)}). `
                    + 'Pass the one to write as `path`; Pathmode will not pick one by folder order.',
            };
        }
        if (resolution.kind === 'found') {
            if (!isLaunch(resolution.dir)) return { error: elsewhere(resolution.path) };
            target = resolution.path;
        } else {
            if (!launchIsRepository) return { error: launchNotARoot };
            target = resolve(launch, INTENT_FILE_NAME);
        }
    }
    if (!existsSync(dirname(target))) {
        return { error: `✗ Not written. The folder ${relative(launch, dirname(target)) || dirname(target)} does not exist. Create it, or pass a path in an existing folder.` };
    }
    // Default, relative and absolute targets alike: the real path the write reaches (write-confinement.ts).
    const escape = writeEscapes(target, launch);
    if (escape) return { error: `✗ Not written. ${escape}` };
    return { path: target, root: launch };
}

/** A write's result, attributed to the repository the agent named, as the preflight's is. */
function attributeToNamedRoot<T extends object>(result: T, repoRoot: string | undefined): T {
    const named = repoRoot === undefined ? undefined : normalizeRepoRoot(repoRoot, dir => existsSync(dir));
    return named && 'dir' in named ? attributeToRepoDir(result, named.dir) : result;
}

/** The union of evidence IDs an intent cites: directly linked + section anchors + decision-cited.
 *  Mirrors lib/intentSpecHelpers.collectSpecEvidenceIds (the MCP package can't import app/lib). */
function collectCitedEvidenceIds(intent: any): string[] {
    const anchorIds = Object.values((intent?.evidenceAnchors || {}) as Record<string, string[]>).flat();
    const decisionIds = (intent?.decisions || []).flatMap((d: any) => d?.evidenceIds || []);
    const all = [...(intent?.evidenceIds || []), ...anchorIds, ...decisionIds];
    return Array.from(new Set(all.filter((id: any) => typeof id === 'string' && id.length > 0)));
}

/** Cheap, fetch-free coverage summary from the intent's own fields. Tells an agent how much
 *  evidence backs the intent and where to get the full text, without bloating the default call. */
function summarizeCitedEvidence(intent: any) {
    return {
        citedCount: collectCitedEvidenceIds(intent).length,
        linkedCount: (intent?.evidenceIds || []).length,
        anchoredSections: Object.keys(intent?.evidenceAnchors || {}).length,
        // Trust tiers (evidence-trust-contract.md): only `backing` is human-reviewed evidence;
        // `unreviewed` was captured but not reviewed; `assumption` is an AI-drafted hypothesis.
        tiers: intent?.evidenceTiers ?? undefined,
        note: 'Evidence is referenced by ID. Call get_agent_prompt for the full evidence-backed execution prompt, or re-call get_current_intent with include_evidence=true to inline the evidence content and get per-tier (backing/unreviewed/assumption) counts.',
    };
}

// Note: The MCP SDK catches errors thrown in tool handlers and returns them as
// error text results. CloudClientError thrown by requireCloudClient() will
// surface its message to the client without crashing the server.

// ============================================================
// Tools — Read Operations
// ============================================================

server.registerTool(
    'get_current_intent',
    {
        title: 'Get Current Intent',
        description: 'Get the currently active intent, preferring approved intents with real objective/outcome content over empty stubs. With a workspace connected it chooses across the whole workspace, not by repository, so do not use it to find the intent for the repository you are working in: read intent.md or call check_intent_readiness with no arguments, and when the repository has none, ask which intent the user means. Returns the full IntentSpec plus an evidenceSummary (how many evidence items it cites by ID, across all trust tiers; tier counts come with include_evidence=true). Evidence is referenced by ID; pass include_evidence=true to inline the evidence content grouped by trust tier (backing, unreviewed, assumption) with per-tier counts, or call get_agent_prompt for the full evidence-backed execution prompt.',
        inputSchema: {
            status: z.string().optional().describe('Filter by status: draft, validated, approved, shipped, verified'),
            include_evidence: z.boolean().optional().describe('Inline the actual evidence items (truncated) this intent cites, grouped by trust tier with an evidenceTiers count. Default false — the default response carries only a fetch-free evidenceSummary to keep casual calls cheap.'),
        },
        annotations: READ_ONLY,
    },
    async ({ status, include_evidence }) => {
        if (isLocalMode) {
            const intents = await readWorkspaceLocalIntents(true);
            const filtered = status ? intents.filter(i => i.status === status) : intents;
            const current = pickCurrentIntent(filtered);
            if (!current) {
                return { content: [{ type: 'text', text: 'No intents found locally.' }] };
            }
            // Local mode has no cloud evidence store — return the intent as-is.
            return { content: [{ type: 'text', text: JSON.stringify(current, null, 2) }] };
        }

        const cloud = requireCloudClient();
        let intents = await cloud.listIntents(status || 'approved');
        if (intents.length === 0) {
            intents = await cloud.listIntents();
            if (intents.length === 0) {
                return { content: [{ type: 'text', text: 'No intents found in workspace.' }] };
            }
        }
        const listed = pickCurrentIntent(intents);
        // The list projection omits intent_spec_edge_cases. Serving it as "the full IntentSpec"
        // hands the implementing agent a spec with every failure mode silently missing — the
        // one part of a spec it would not have invented on its own. Re-read the whole record.
        const current = listed?.id
            ? (await cloud.getIntent(listed.id).catch(() => listed))
            : listed;

        // Default: a fetch-free coverage summary (no extra API call). On request: resolve exactly
        // this intent's cited evidence through the trust-contract endpoint.
        const evidenceSummary = summarizeCitedEvidence(current);
        type InlinedEvidenceItem = { id: string; type: string; content: string; source?: string; severity?: string; origin?: string; triageStatus?: string; tier?: string };
        let evidence: { backing: InlinedEvidenceItem[]; unreviewed: InlinedEvidenceItem[]; assumption: InlinedEvidenceItem[] } | undefined;
        let evidenceTiers: { backing: number; unreviewed: number; assumption: number; excluded: number } | undefined;
        let unresolvedEvidenceIds: string[] | undefined;
        if (include_evidence && current?.id) {
            const cited = collectCitedEvidenceIds(current);
            if (cited.length > 0) {
                // One handoff call: the server resolves exactly this intent's citations through the
                // trust contract (lib/evidence/evidenceTier.ts owns tiering; this package applies no
                // policy of its own), so nothing is lost to paging and the tier totals here are the
                // same numbers the intent endpoint reports. The server records the exposure.
                const resolved = await cloud.getIntentEvidence(current.id);
                const items: InlinedEvidenceItem[] = resolved.evidence.map(e => ({
                    id: e.id,
                    type: e.type,
                    content: e.content.length > 200 ? `${e.content.slice(0, 200)}…` : e.content,
                    source: e.source,
                    severity: e.severity,
                    origin: e.origin,
                    triageStatus: e.triageStatus,
                    tier: e.tier,
                }));
                evidence = { backing: [], unreviewed: [], assumption: [] };
                for (const item of items) {
                    const t = item.tier === 'backing' || item.tier === 'assumption' ? item.tier : 'unreviewed';
                    evidence[t].push(item);
                }
                evidenceTiers = resolved.evidenceTiers;
                if (resolved.unresolvedEvidenceIds.length > 0) unresolvedEvidenceIds = resolved.unresolvedEvidenceIds;
            }
        }

        return { content: [{ type: 'text', text: JSON.stringify({ ...current, evidenceSummary, ...(evidence ? { evidence, evidenceTiers } : {}), ...(unresolvedEvidenceIds ? { unresolvedEvidenceIds } : {}) }, null, 2) }] };
    }
);

server.registerTool(
    'list_intents',
    {
        title: 'List Intents',
        // Connected, this is where the agent learns how to reuse earlier decisions; the
        // instructions only send it here (server-instructions.ts).
        description: 'List all intents in the workspace. Returns an array of IntentSpecs with their status, objectives, and metadata.' + (isLocalMode ? '' :
            ' Before forming a proposal or implementation plan, call it without a status filter and look for relevant earlier decisions on the same product in intents that are authorized, shipped, or verified. Authorization is separate from lifecycle status: an authorized intent can still be draft. ' +
            'Establish the product from the repository binding or the user; if it is ambiguous, ask instead of borrowing another product\'s decisions. Read applicable decisions and their rationale and reopen triggers; use get_intent when the list lacks the needed detail. ' +
            'In the new intent\'s existing decisions, record a reason naming the full prior intent ID and full prior decision ID (copy IDs exactly; never abbreviate), or the exact choice if no decision ID is present, its reopen trigger (or that none is recorded), and what it changes about this proposal. ' +
            'Do not claim reuse when nothing applicable was read. If a reopen trigger applies or the earlier decision conflicts with the new request, surface the conflict for a new product judgment. Earlier authorization is context only and never authorizes the new intent or changes to the earlier one.'),
        inputSchema: { status: z.string().optional().describe('Filter by status: draft, validated, approved, shipped, verified') },
        annotations: READ_ONLY,
    },
    async ({ status }) => {
        if (isLocalMode) {
            const intents = await readWorkspaceLocalIntents();
            const filtered = status ? intents.filter(i => i.status === status) : intents;
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({ intents: filtered, count: filtered.length }, null, 2)
                }]
            };
        }

        const cloud = requireCloudClient();
        const intents = await cloud.listIntents(status);
        return {
            content: [{
                type: 'text',
                text: JSON.stringify({ intents, count: intents.length }, null, 2)
            }]
        };
    }
);

server.registerTool(
    'get_intent',
    {
        title: 'Get Intent',
        description: 'Get a single intent by ID with full details including objective, outcomes, constraints, edge cases, and relations. Evidence is referenced by ID; call get_agent_prompt for the full evidence-backed execution prompt.',
        inputSchema: { intentId: z.string().describe('The intent ID to fetch') },
        annotations: READ_ONLY,
    },
    async ({ intentId }) => {
        if (isLocalMode) {
            const intent = await readWorkspaceLocalIntent(intentId);
            if (!intent) {
                return { content: [{ type: 'text', text: `No intent found with ID "${intentId}" locally.` }] };
            }
            return { content: [{ type: 'text', text: JSON.stringify(intent, null, 2) }] };
        }

        try {
            const intent = await requireCloudClient().getIntentWithReviewFeedback(intentId);
            return { content: [{ type: 'text', text: JSON.stringify(intent, null, 2) }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Failed to fetch intent: ${e.message}` }] };
        }
    }
);

cloudOnly.registerTool(
    'get_review_feedback',
    {
        title: 'Read Reviewer Feedback',
        description: 'Read general reviewer change requests. Each request carries `thread`: earlier responses and the reviewer’s follow-ups, oldest first. When the newest thread entry is a reviewer follow-up and `response` is empty, that follow-up is what remains unaddressed; a reviewer disputing an out-of-scope reading has not accepted the boundary. Open feedback blocks approval and survives saves. Revise the proposal through the existing body tools, then use respond_review_feedback to explain the change. Only the reviewer may close feedback and approve the resulting revision. Product-choice answers use list_intent_change_requests and the existing choice-application contract instead; a feedback row does not authorize editing or resolving a stored choice.',
        inputSchema: { intentId: z.string().uuid() }, annotations: READ_ONLY,
    },
    async ({ intentId }) => {
        try { return { content: [{ type: 'text' as const, text: JSON.stringify(await requireCloudClient().getReviewFeedback(intentId), null, 2) }] }; }
        catch (e: unknown) { return { isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : 'Could not read reviewer feedback' }] }; }
    },
);
cloudOnly.registerTool(
    'respond_review_feedback',
    {
        title: 'Respond to Reviewer Feedback',
        description: 'After revising the proposal, explain how it addresses the reviewer’s exact words, or ask for clarification. Bind the response to the current repoBodyRevision. This does not resolve feedback, accept a product choice, or authorize implementation. The reviewer must inspect the interpretation and close the request separately.',
        inputSchema: { intentId: z.string().uuid(), feedbackId: z.string().uuid(), response: z.string().min(1).max(8000), expectedRevision: z.string().min(1).max(128) },
    },
    async ({ intentId, feedbackId, response, expectedRevision }) => {
        try { return { content: [{ type: 'text' as const, text: JSON.stringify(await requireCloudClient().respondReviewFeedback(intentId, feedbackId, response, expectedRevision), null, 2) }] }; }
        catch (e: unknown) { return { isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : 'Could not record response' }] }; }
    },
);

cloudOnly.registerTool(
    'get_intent_evidence',
    {
        title: 'Get Intent Evidence',
        description: 'Resolve the evidence cited by one intent using its full ID. Returns handoff-visible items with server-computed trust tiers and exact tier counts. Use this to dereference evidence IDs carried by repo-safe intent.md, CLAUDE.md, AGENTS.md, and .cursorrules files. Each claim lists its items with a relation (supports, challenges, or context) and a relationState (confirmed by a person, or proposed by an agent and not yet reviewed), and the claim state can be contested when a person confirmed evidence against it; a proposed relation is not evidence yet. Verbatim source excerpts are deliberately NOT returned: they stay in the hosted product, so quote nothing from them and refer to evidence by ID.',
        inputSchema: {
            intentId: z.string().describe('The full intent ID whose cited evidence should be resolved'),
        },
        annotations: READ_ONLY,
    },
    async ({ intentId }) => {
        const resolved = await requireCloudClient().getIntentEvidence(intentId);
        return { content: [{ type: 'text', text: JSON.stringify(resolved, null, 2) }] };
    },
);

cloudOnly.registerTool(
    'list_intent_change_requests',
    {
        title: 'List Intent Change Requests',
        description: 'List structured PM requests waiting on this repository. Omit intentId to discover open requests across the connected workspace; pass it to narrow to one intent. Read these before editing intent.md. Each open request is bound to one baseRepoBodyRevision; pass its id and base revision to intent_save when you deliberately apply it. ' +
            'Product-choice answers, including different answers, arrive here and must be applied through their request IDs; reviewer feedback alone never permits changing a stored choice. A reviewer answer requests a correction: you apply it, and the reviewer separately authorizes the exact resulting revision.',
        inputSchema: {
            intentId: z.string().optional().describe('Repository-authority intent to inspect. Omit to list workspace-wide.'),
            status: z.enum(['open', 'applied', 'rejected', 'withdrawn', 'superseded', 'all']).optional().describe('Lifecycle filter; defaults to open'),
            include: z.enum(['consumable', 'proposals', 'all']).optional().describe('consumable (default) = PM judgment you may act on; proposals = your own pending propose_spec_change proposals awaiting a human; all = both. Only act on rows with consumable=true.'),
        },
        annotations: READ_ONLY,
    },
    async ({ intentId, status, include }) => {
        const cloud = requireCloudClient();
        const result = intentId
            ? await cloud.listIntentChangeRequests(intentId, status ?? 'open', include ?? 'consumable')
            : await cloud.listWorkspaceIntentChangeRequests(status ?? 'open', include ?? 'consumable');
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    },
);

cloudOnly.registerTool(
    'get_intent_change_request',
    {
        title: 'Get Intent Change Request',
        description: 'Read one structured PM request with its exact base revision, operation, expected old value, proposed value, and reason. Reading records agent consumption; it does not claim the request was applied.',
        inputSchema: {
            intentId: z.string().describe('The request intent'),
            requestId: z.string().describe('The change-request ID'),
        },
        annotations: READ_ONLY,
    },
    async ({ intentId, requestId }) => {
        const result = await requireCloudClient().getIntentChangeRequest(intentId, requestId);
        return { content: [{ type: 'text', text: JSON.stringify(result.changeRequest, null, 2) }] };
    },
);

cloudOnly.registerTool(
    'reject_intent_change_request',
    {
        title: 'Reject Intent Change Request',
        description: 'Report that an open PM request cannot or should not be applied. This records the API-key principal and requires a concrete reason. Do not use this for a stale base; re-read the current request instead.',
        inputSchema: {
            intentId: z.string().describe('The request intent'),
            requestId: z.string().describe('The change-request ID'),
            reason: z.string().trim().min(1).describe('Why the repository agent cannot apply it'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, requestId, reason }) => {
        const result = await requireCloudClient().rejectIntentChangeRequest(intentId, requestId, reason);
        return {
            content: [{
                type: 'text',
                text: `Change request ${requestId} rejected: ${result.changeRequest.resolutionReason ?? reason}`,
            }],
        };
    },
);



cloudOnly.registerTool(
    'propose_spec_change',
    {
        title: 'Propose Spec Change',
        description: 'Propose an exact correction to the intent when building it revealed the spec is wrong. This records a proposal for a signed-in person to accept or reject; it does NOT change the spec, and you must not implement against the proposed value until list_intent_change_requests shows the request with consumable=true. Pair it with the implementation finding behind it (findingId from record_implementation_finding, or record the finding inline). The observation is also stored as unreviewed agent evidence anchored to the claim it concerns. Use intent_save only for PM requests you were asked to apply, never for your own proposal.',
        inputSchema: proposeSpecChangeInputSchema,
        annotations: WRITE_OP,
    },
    async ({ intentId, ...body }) => {
        if (!body.findingId && !body.finding) {
            return { content: [{ type: 'text', text: 'A proposal must answer an implementation finding: pass findingId (from record_implementation_finding) or record the finding inline with `finding`.' }] };
        }
        const result = await requireCloudClient().proposeSpecChange(intentId, body);
        const cr = result.changeRequest;
        return {
            content: [{
                type: 'text',
                text: [
                    `Proposal ${cr.id} recorded against revision ${cr.baseRepoBodyRevision} (${cr.operation} ${cr.targetField}${cr.targetItemId ? ` ${cr.targetItemId}` : ''}).`,
                    `Adjudication: ${cr.adjudication ?? 'pending'}. A signed-in person must accept it before the repository agent may apply it; keep implementing against the current authorized revision.`,
                    cr.evidenceItemId ? `The observation is stored as unreviewed agent evidence ${cr.evidenceItemId}, anchored to the claim.` : 'The proposal was stored; the evidence row could not be written.',
                ].join('\n'),
            }],
        };
    },
);

const outcomeInputShape = z.union([
    z.string().trim().min(1),
    z.object({
        id: z.string().trim().min(1).optional(),
        text: z.string().trim().min(1),
        priority: z.enum(['must', 'should', 'could']).optional(),
        /** Null is meaningful on update: deliberately remove the stored recipe. */
        measurement: outcomeMeasurementDefinitionShape.nullable().optional(),
    }),
]);

cloudOnly.registerTool(
    'get_intent_relations',
    {
        title: 'Get Intent Relations',
        description: 'Get the dependency graph for a specific intent. Shows what it depends on, enables, or blocks.',
        inputSchema: { intentId: z.string().describe('The intent ID to get relations for') },
        annotations: READ_ONLY,
    },
    async ({ intentId }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Relations are not available in local mode.' }] };
        }

        const intent =  await requireCloudClient().getIntent(intentId);
        return {
            content: [{
                type: 'text',
                text: JSON.stringify({
                    intentId: intent.id,
                    title: intent.title,
                    relations: intent.relations,
                }, null, 2)
            }]
        };
    }
);

server.registerTool(
    'search_intents',
    {
        title: 'Search Intents',
        description: 'Search intents by keyword. Searches across user goals, objectives, outcomes, and constraints.',
        inputSchema: {
            query: z.string().describe('Search keyword or phrase'),
            status: z.string().optional().describe('Filter by status: draft, validated, approved, shipped, verified'),
        },
        annotations: READ_ONLY,
    },
    async ({ query, status }) => {
        if (isLocalMode) {
            const intents = await readWorkspaceLocalIntents();
            const q = query.toLowerCase();
            const matches = intents.filter(i => {
                const text = [i.title, i.objective, ...i.outcomes.map((o: any) => typeof o === 'string' ? o : o.text), ...i.constraints].join(' ').toLowerCase();
                return text.includes(q) && (!status || i.status === status);
            });
            return { content: [{ type: 'text', text: JSON.stringify({ results: matches, count: matches.length, query }, null, 2) }] };
        }

        try {
            const intents =  await requireCloudClient().listIntents(status);
            const q = query.toLowerCase();
            const matches = intents.filter(i => {
                const text = [i.title, i.objective, ...(i.outcomes || []).map((o: any) => typeof o === 'string' ? o : o.text), ...(i.constraints || [])].join(' ').toLowerCase();
                return text.includes(q);
            });
            const results = matches.map(i => ({
                id: i.id,
                title: i.title,
                objective: i.objective,
                status: i.status,
                stageName: i.stageName,
            }));
            return { content: [{ type: 'text', text: JSON.stringify({ results, count: results.length, query }, null, 2) }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Search failed: ${e.message}` }] };
        }
    }
);

cloudOnly.registerTool(
    'analyze_intent_graph',
    {
        title: 'Analyze Intent Graph',
        description: 'Analyze the intent dependency graph for risks and strategic insights. Returns critical path, cycles, bottlenecks, orphans, status mismatches, and stalled intents.',
        inputSchema: {
            analysis: z.enum(['full', 'critical-path', 'risks', 'status']).optional()
                .describe('Type of analysis: full (default), critical-path, risks, or status distribution'),
        },
        annotations: READ_ONLY,
    },
    async ({ analysis }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Graph analysis requires cloud mode.' }] };
        }

        try {
            const intents =  await requireCloudClient().listIntents();
            if (intents.length === 0) {
                return { content: [{ type: 'text', text: 'No intents found in workspace.' }] };
            }

            const result = analyzeIntentGraph(intents, analysis);
            return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Graph analysis failed: ${e.message}` }] };
        }
    }
);

/** Map a cloud ApiIntent into the IntentFields shape the formatters consume. */
function apiIntentToFields(intent: ApiIntent): IntentFields {
    return {
        id: intent.id,
        title: intent.title,
        objective: intent.objective,
        currentState: intent.currentState ?? undefined,
        outcomes: intent.outcomes ?? [],
        decisions: intent.decisions,
        constraints: intent.constraints,
        edgeCases: (intent.edgeCases ?? []).map((e) => ({ scenario: e.scenario, expectedBehavior: e.expectedBehavior })),
        healthMetrics: intent.healthMetrics,
        scope: intent.scope,
        // Pass the whole verification through (checks[] + legacy buckets) so feedback-loop checks
        // survive the cloud→local bridge; the formatters adapt both shapes uniformly.
        verification: (intent.verification || undefined) as IntentFields['verification'],
        implementationContext: intent.implementationContext ?? undefined,
    };
}

cloudOnly.registerTool(
    'export_context',
    {
        title: 'Export Context',
        description: 'Export workspace context as a formatted file. Use "claude-md" for CLAUDE.md (full workspace context), "agents-md" for the same workspace context written for AGENTS.md (the native instruction file for OpenAI Codex and Grok Build), "cursorrules" for Grok Build (formerly Cursor) rules, "intent-md" for a single intent specification file, or "outcome-rubric" for a Claude Managed Agents Outcomes rubric (writer description + evidence-forcing grader rubric) derived from the resolved intent, its implementation context, and the workspace constitution. claude-md and agents-md produce identical, agent-agnostic content (the difference is only the target filename). For cursorrules/intent-md/outcome-rubric, product context is always derived from the resolved intent. For claude-md/agents-md, pass productId to select a specific product, otherwise the first active product is used.',
        inputSchema: {
            format: z.enum(['claude-md', 'agents-md', 'cursorrules', 'intent-md', 'outcome-rubric']).describe('Export format'),
            intentId: z.string().optional().describe('Intent ID (optional, for cursorrules and intent-md)'),
            productId: z.string().optional().describe('Product ID (optional, only used for claude-md/agents-md format to select a specific product)'),
        },
        annotations: READ_ONLY,
    },
    async ({ format, intentId, productId }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Export requires cloud mode. Use PATHMODE_API_KEY to connect.' }] };
        }

        try {
            if (format === 'outcome-rubric') {
                const cloud = requireCloudClient();
                const intent: ApiIntent | undefined = intentId
                    ? await cloud.getIntent(intentId)
                    : await (async () => {
                        // Same list-projection caveat: the rubric must be derived from the whole
                        // spec, edge cases included, or it grades against a partial contract.
                        const listed = pickCurrentIntent(await cloud.listIntents('approved')) || pickCurrentIntent(await cloud.listIntents());
                        return listed?.id ? await cloud.getIntent(listed.id).catch(() => listed) : listed;
                    })();
                if (!intent) {
                    return { content: [{ type: 'text', text: 'No intent found to export. Pass an intentId, or create an approved intent first.' }] };
                }
                let constitutionRules: string[] = [];
                try {
                    const constitution = await cloud.getConstitution();
                    constitutionRules = (constitution?.rules ?? [])
                        // The rubric fails the artifact on every rule it lists, so advisory rules stay out.
                        .filter((r: any) => r?.isActive !== false && r?.enforcement !== 'advisory' && r?.text?.trim())
                        .map((r: any) => r.text.trim());
                } catch { /* constitution is optional context */ }
                const rubric = formatOutcomeRubric(apiIntentToFields(intent), { constitutionRules });
                return { content: [{ type: 'text', text: rubric }] };
            }

            const content =  await requireCloudClient().exportContext(format, intentId, productId);
            return { content: [{ type: 'text', text: content }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Export failed: ${e.message}` }] };
        }
    }
);

cloudOnly.registerTool(
    'sync_context',
    {
        title: 'Sync Context',
        description: 'Write this workspace\'s canonical Pathmode context into the repo\'s CLAUDE.md (or AGENTS.md), idempotently — the round-trip. Pulls the latest from Pathmode and replaces the PATHMODE-marked section in place, so the repo\'s agent instructions never drift from the source of truth. Unlike export_context (which returns the text for you to read), this writes the file; re-running when nothing changed reports "no drift". Run it after the canonical context changes in Pathmode.',
        inputSchema: {
            format: z.enum(['claude-md', 'agents-md']).optional().describe('Target file: claude-md → CLAUDE.md (default), agents-md → AGENTS.md (Codex and other AGENTS.md-aware agents).'),
            productId: z.string().optional().describe('Product ID (optional; defaults to the first active product).'),
            path: z.string().optional().describe('Output file path relative to the project root. Must stay inside the project (absolute paths and ".." are rejected). Defaults to CLAUDE.md / AGENTS.md.'),
        },
        annotations: WRITE_OP,
    },
    async ({ format, productId, path }) => {
        // Was the one keyless dud: registered in local mode but only able to refuse.
        // Now cloud-only like its 15 siblings; this branch remains for explicit
        // cloud configs that reach the handler in local mode via --local.
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Sync requires cloud mode. Use PATHMODE_API_KEY to connect.' }] };
        }
        const fmt = format || 'claude-md';
        try {
            // Pull the canonical, marker-wrapped section from the cloud (generateClaudeMdContent emits
            // the same <!-- PATHMODE:START/END --> markers the merge keys on).
            const section = await requireCloudClient().exportContext(fmt, undefined, productId);
            const defaultFile = fmt === 'agents-md' ? 'AGENTS.md' : 'CLAUDE.md';
            const filePath = resolveWriteWithinProject(path || defaultFile);
            let existing = '';
            try { existing = readFileSync(filePath, 'utf-8'); } catch { /* file doesn't exist yet */ }
            const merged = mergePathmodeSection(existing, section);
            const saved = merged.action === 'unchanged' ? '' : writeBackedUp(filePath, merged.content, process.cwd());
            const msg: Record<string, string> = {
                unchanged: `✓ ${filePath} is already in sync with Pathmode — no drift.`,
                created: `✓ Created ${filePath} from your Pathmode context.`,
                appended: `✓ Added the Pathmode context section to ${filePath}.`,
                replaced: `✓ Synced ${filePath} — refreshed the Pathmode context section from canonical.`,
            };
            return { content: [{ type: 'text', text: msg[merged.action] + saved }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Sync failed: ${e.message}` }] };
        }
    }
);

cloudOnly.registerTool(
    'get_agent_prompt',
    {
        title: 'Get Agent Prompt',
        description: 'Get the execution bundle for one workspace intent: the spec (objective, outcomes, constraints, edge cases, verification) with its evidence and recent handoff notes, plus the state that decides whether you may build: the authorization banner for the current repository revision, open PM change requests to apply first, your own pending propose_spec_change proposals, and the latest advisory pre-merge review for each open pull request. mode "execute" is the check before implementation: when the intent is not ready for execution it refuses and names the preflight blockers, and a refusal means do not implement. mode "draft" returns the same spec with instructions to critique it rather than build it. ' +
            'Like check_intent_readiness, it prints a Revision line comparing intent.md in this repository with the workspace body: build only when it says intent.md matches the authorized revision (or, for a human-authored intent, the workspace revision). Any other Revision line means do not build, and names the repair. A pull of an unauthorized revision does not permit a build. Stop for pending corrections or missing, rejected, or stale authorization.',
        inputSchema: {
            intentId: z.string().describe('The intent ID to generate a prompt for'),
            mode: z.enum(['draft', 'execute']).optional().describe('execute (default): the bundle to implement from; refuses when the intent is not ready for execution. draft: the bundle with instructions to critique the spec instead of building it.'),
        },
        annotations: READ_ONLY,
    },
    async ({ intentId, mode }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Agent prompts require cloud mode for full context generation.' }] };
        }

        // The revision on disk. When this repository's intent.md is the intent asked for, the bundle
        // is only for building if that file holds the revision that may be built: an agent in a
        // fresh worktree otherwise passes preflight on a stale file and builds from a hosted body it
        // never read (revision-sync.ts). A cloud-only intent, or a repository bound to another one,
        // has no file to compare.
        const repoFile = await resolveRepoBoundIntent();
        const repoRevision = repoFile.kind === 'found' && String(repoFile.intent.id).trim().toLowerCase() === intentId.trim().toLowerCase()
            ? await repoRevisionState(repoFile.path, true)
            : undefined;
        const repoLabel = repoFile.kind === 'found' ? intentFileLabel(repoFile.dir, repoFile.path) : INTENT_FILE_NAME;
        if (repoRevision && (mode || 'execute') === 'execute' && repoRevision.state.kind !== 'buildable') {
            return {
                isError: true,
                content: [{
                    type: 'text' as const,
                    text: [
                        `# NOT THE REVISION TO BUILD: DO NOT IMPLEMENT`,
                        '',
                        revisionLine(repoRevision.state, repoLabel, PULL_CMD, WATCH_COMMAND),
                        '',
                        `The execution bundle is only returned when ${repoLabel} in this repository holds the revision that may be built. Do what the line names, then call get_agent_prompt again. Tell the person what blocks the build.`,
                    ].join('\n'),
                }],
            };
        }
        const revisionBlock = repoRevision ? `${revisionLine(repoRevision.state, repoLabel, PULL_CMD, WATCH_COMMAND)}\n\n---\n\n` : '';

        const cloud = requireCloudClient();
        // Fail CLOSED: if change-request state cannot be read, the prompt must say so and block
        // implementation rather than silently presenting the intent as free of open requests.
        let requestStateUnavailable = false;
        const unavailable = () => { requestStateUnavailable = true; return { changeRequests: [], count: 0 }; };
        const executing = (mode || 'execute') === 'execute';
        // The server refuses execution context for a revision nobody authorized (409 NOT_AUTHORIZED).
        // An older or bypassed path can reach that without the local check refusing first; it gets
        // the same stop as the local refusal, naming the verdict.
        let notAuthorized: NotAuthorizedBody | undefined;
        let revisionChanged: RevisionChangedBody | undefined;
        const prompt = cloud.getIntentPrompt(intentId, 'claude-code', mode || 'execute', {
            checkedRevision: executing && repoRevision?.state.kind === 'buildable'
                ? repoRevision.state.revision ?? undefined : undefined,
        }).catch((error: unknown) => {
            const body = error instanceof ApiError ? error.body as Partial<NotAuthorizedBody | RevisionChangedBody> | undefined : undefined;
            if (error instanceof ApiError && error.status === 409 && body?.code === 'NOT_AUTHORIZED') {
                notAuthorized = body as NotAuthorizedBody;
                return null;
            }
            if (error instanceof ApiError && error.status === 409 && body?.code === 'REVISION_CHANGED') {
                revisionChanged = body as RevisionChangedBody;
                return null;
            }
            throw error;
        });
        const [result, openRequests, pendingProposals, premerge] = await Promise.all([
            prompt,
            cloud.listIntentChangeRequests(intentId, 'open', 'consumable').catch(unavailable),
            cloud.listIntentChangeRequests(intentId, 'open', 'proposals').catch(unavailable),
            // Advisory, so a read failure is silence rather than a block: nothing here gates implementation.
            cloud.listPremergeReviews(intentId, 20).catch(() => ({ premergeReviews: [], count: 0 })),
        ]);
        // Advisory pre-merge reviews: the latest run for EACH open pull request on this intent, each
        // labelled with its repository and PR number so the agent matches the one it is working on. A
        // run for another PR is never presented as this PR's verdict.
        const latestPerOpenPr = new Map<string, typeof premerge.premergeReviews[number]>();
        for (const run of premerge.premergeReviews) {
            if (run.mergedAt) continue;
            const prKey = `${run.repo}#${run.prNumber}`;
            if (!latestPerOpenPr.has(prKey)) latestPerOpenPr.set(prKey, run);
        }
        const revisionPhrase = (run: typeof premerge.premergeReviews[number]) =>
            `${run.intentRevisionKind === 'repo_body' ? 'intent.md revision' : 'spec revision'} ${run.intentRevision.slice(0, 8)}`;
        const premergeBlock = latestPerOpenPr.size > 0
            ? [
                '# PRE-MERGE REVIEWS (ADVISORY)',
                '',
                'One entry per open pull request on this intent. Use only the entry for the pull request you are working on; if yours is not listed, no review has run for it yet. Compare the revision named here with the intent.md revision you read: if they differ, the review graded an older or newer spec and you should re-read before acting.',
                '',
                ...[...latestPerOpenPr.entries()].slice(0, 3).flatMap(([prKey, run]) => [
                    `## ${prKey} at ${run.headSha.slice(0, 8)}`,
                    run.status === 'completed'
                        ? `${run.verdictLabel} against ${revisionPhrase(run)}. ${run.unresolvedFails} unresolved failure(s), ${run.unresolvedUnclear} unresolved unclear.`
                        : run.status === 'pending'
                            ? `Review in progress against ${revisionPhrase(run)}. Not a pass.`
                            : `Pathmode could not judge this head against ${revisionPhrase(run)}: ${run.unavailableReason ?? 'unknown reason'}. Not a pass.`,
                    ...run.items
                        .filter((item) => item.status === 'fail' || item.status === 'unclear')
                        .map((item) => `- [${item.status.toUpperCase()}${item.advisory ? ', advisory' : ''}] ${item.category}: ${item.item} — ${item.reasoning}${item.evidence && item.evidence.length > 0 ? ` (cites ${item.evidence.map((c) => c.path).join(', ')})` : ''}${item.resolution ? ` — resolved by a person: ${item.resolution.action}, ${item.resolution.reason}` : ''}`),
                    '',
                ]),
                'Unresolved failures are drift between the diff and the spec as written. Fix the diff, or if the spec is wrong, record the finding and propose the correction; do not silently implement around it. An unclear item is unconfirmed, not passed. An advisory item is guidance and never counts against the pull request. A waived or rejected item is a human decision; respect it.',
                '',
                '---',
                '',
            ].join('\n')
            : '';
        const unavailableBlock = requestStateUnavailable
            ? [
                '# CHANGE-REQUEST STATE UNAVAILABLE — DO NOT IMPLEMENT',
                '',
                'Pathmode could not read the open PM change requests for this intent. There may be judgment waiting that this prompt cannot show. Retry get_agent_prompt or list_intent_change_requests before doing any implementation work against this spec.',
                '',
                '---',
                '',
            ].join('\n')
            : '';
        // Your own unaccepted proposals: listed so you neither re-propose them nor build on them.
        const proposalBlock = pendingProposals.changeRequests.length > 0
            ? [
                '# YOUR PENDING PROPOSALS — AWAITING A HUMAN DECISION',
                '',
                'You proposed these corrections; nobody has accepted them yet. Do not propose them again and do not implement against the proposed values. Keep building against the current authorized revision.',
                '',
                ...pendingProposals.changeRequests.map((request) => `- ${request.id}: ${request.operation} ${request.targetField}${request.targetItemId ? ` (${request.targetItemId})` : ''} — ${request.reason}`),
                '',
                '---',
                '',
            ].join('\n')
            : '';
        const requestBlock = openRequests.changeRequests.length > 0
            ? [
                '# OPEN PM CHANGE REQUESTS — HANDLE BEFORE IMPLEMENTATION',
                '',
                'These requests are judgment against one exact intent.md revision. Read each request, update intent.md deliberately, then call intent_save with that request\'s exact `changeRequestId` and `baseRepoBodyRevision`. A decisions request is applied by the server exactly as the reviewer wrote it, and intent.md\'s decision log is rewritten from the result; save it with no other edits. Do not start product implementation until the resulting revision is authorized. Reject an unworkable request with reject_intent_change_request and a concrete reason.',
                '',
                ...openRequests.changeRequests.flatMap((request) => [
                    `## ${request.id}`,
                    `- Base revision: ${request.baseRepoBodyRevision}`,
                    `- Requested change: ${request.operation} ${request.targetField}${request.targetItemId ? ` (${request.targetItemId})` : ''}`,
                    `- Reason: ${request.reason}`,
                    ...(request.expectedOldValue !== undefined ? [`- Expected old value: ${JSON.stringify(request.expectedOldValue)}`] : []),
                    ...(request.proposedValue !== undefined ? [`- Proposed value: ${JSON.stringify(request.proposedValue)}`] : []),
                    '',
                ]),
                '---',
                '',
            ].join('\n')
            : '';
        if (revisionChanged) return {
            isError: true,
            content: [{ type: 'text' as const, text: [
                '# NOT THE REVISION TO BUILD: DO NOT IMPLEMENT',
                '',
                `Pathmode refused execution context: the workspace revision changed after the local check (${revisionChanged.checkedRepoBodyRevision.slice(0, 8)} checked, ${revisionChanged.repoBodyRevision?.slice(0, 8) ?? 'no repository revision'} now).`,
                '',
                `Run "${PULL_CMD}" in this repository to sync ${repoLabel}, then call get_agent_prompt again. Tell the person what blocks the build.`,
            ].join('\n') }],
        };
        if (!result) return notAuthorizedRefusal(notAuthorized!, repoRevision ? repoLabel : undefined);
        return {
            content: [{
                type: 'text',
                text: `${revisionBlock}${unavailableBlock}${requestBlock}${proposalBlock}${premergeBlock}${result.prompt}`,
            }]
        };
    }
);

cloudOnly.registerTool(
    'get_workspace',
    {
        title: 'Get Workspace',
        description: 'Get workspace details including strategy (vision, non-negotiables, architecture principles), active products, and constitution rules.',
        annotations: READ_ONLY,
    },
    async () => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Workspace details are not available in local mode.' }] };
        }

        const workspace =  await requireCloudClient().getWorkspace();
        return {
            content: [{
                type: 'text',
                text: JSON.stringify(workspace, null, 2)
            }]
        };
    }
);

cloudOnly.registerTool(
    'get_constitution',
    {
        title: 'Get Constitution',
        description: 'Get the workspace constitution rules with their enforcement level. Required and blocking rules are mandatory; advisory rules are guidance to weigh.',
        annotations: READ_ONLY,
    },
    async () => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Constitution rules are not available in local mode.' }] };
        }

        const result =  await requireCloudClient().getConstitution();
        return {
            content: [{
                type: 'text',
                text: JSON.stringify(result, null, 2)
            }]
        };
    }
);

// ============================================================
// Tools — Write Operations
// ============================================================

cloudOnly.registerTool(
    'update_intent_status',
    {
        title: 'Update Intent Status',
        description: 'Update the status of an intent. If the change ships through a pull request, do not use this to mark it shipped: stamp the intent reference on the branch or PR body and let the merge do it, because the merge grades the real diff and an intent already at shipped is skipped by that grading. Use this for work that will never appear in a PR, and for the shipped→verified transition once the outcome is confirmed in production. For shipped/verified transitions, the response includes a verification checklist of outcomes, constitution rules, and health metrics that should be confirmed.',
        inputSchema: {
            intentId: z.string().describe('The intent ID to update'),
            status: z.enum(['draft', 'validated', 'approved', 'shipped', 'verified']).describe('The new status'),
        },
        annotations: { ...WRITE_OP, idempotentHint: true },
    },
    async ({ intentId, status }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Status updates are not available in local mode. Use cloud mode.' }] };
        }

        const result =  await requireCloudClient().updateIntentStatus(intentId, status);

        let responseText = `Intent ${intentId} status updated to "${status}".`;

        // Surface verification checklist for shipped/verified transitions
        if (result.verificationChecklist && result.verificationChecklist.length > 0) {
            responseText += `\n\nVerification Checklist (${result.verificationChecklistCount} items to verify):`;
            for (const item of result.verificationChecklist) {
                responseText += `\n  [ ] [${item.category}] ${item.text}`;
            }
            responseText += `\n\nThese items should be verified. Record measurable results with record_outcome_measurement; use log_implementation_note for narrative results (the newest notes reach the next agent's prompt).`;
        }

        return {
            content: [{
                type: 'text',
                text: responseText
            }]
        };
    }
);

cloudOnly.registerTool(
    'log_implementation_note',
    {
        title: 'Log Implementation Note',
        description: 'Record a technical decision or implementation note for an intent — the handoff to the next session. The newest 10 notes render into the next agent\'s execution prompt ("What Previous Sessions Handed Over"), so write each note self-contained and consolidate related points rather than logging many fragments.',
        inputSchema: {
            intentId: z.string().describe('The intent ID to attach the note to'),
            note: z.string().describe('The implementation note or technical decision'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, note }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Notes are not available in local mode. Use cloud mode.' }] };
        }

        const result =  await requireCloudClient().logNote(intentId, note, 'mcp');
        return {
            content: [{
                type: 'text',
                text: `Note logged for intent ${intentId}: "${note}"`
            }]
        };
    }
);

cloudOnly.registerTool(
    'record_implementation_context',
    {
        title: 'Record Implementation Context',
        description: 'Hand back what the repo actually looks like where an intent lands: the files and modules involved, how it behaves today, what a change would risk, and how to verify it. You are already in the working tree, so read it rather than guessing — you see more than our repo analyzer can, including uncommitted work. Advisory by design: it never changes the readiness verdict. Its job is to stop the NEXT agent from rediscovering the codebase, and to surface the case where the thing being specified half-exists already.',
        inputSchema: {
            intentId: z.string().describe('The intent this context describes'),
            relevantAreas: z.array(z.object({
                path: z.string().describe('File or directory path'),
                reason: z.string().describe('Why this change touches it'),
            })).optional().describe('Where the change lands. Max 100.'),
            currentBehavior: z.string().optional().describe('How the code behaves today where this lands, read from the tree rather than assumed.'),
            liftEstimate: z.enum(['low', 'medium', 'high']).optional().describe('Rough size of the change.'),
            risks: z.array(z.string()).optional().describe('What a change here could break. Reaches the implementing agent as prose; it does NOT become a grading criterion until a human promotes it, because you would otherwise be writing the rubric you are graded against.'),
            verificationSuggestions: z.array(z.string()).optional().describe('Checks worth running. Same promotion rule as risks.'),
            expectedSpecVersion: z.string().optional().describe('The specVersion from the get_intent (or intent_save) read you gathered this against. Carry it back verbatim, never compute it. If the spec has moved since, the write is refused with 409 rather than attaching a description of a spec that no longer exists.'),
        },
    },
    async ({ intentId, ...input }) => {
        if (isLocalMode) {
            // Not a dead end: the local path exists and is lossless, because intent_save carries the
            // whole spec rather than read-modify-writing a file this tool would have to reconstruct.
            return {
                content: [{
                    type: 'text' as const,
                    text: 'In keyless local mode there is no separate call for this. Pass the same text to `intent_save` as `implementationContext` and it lands in the `## Implementation Context` section of intent.md.',
                }],
            };
        }

        try {
            const result = await requireCloudClient().saveImplementationContext(intentId, input);
            const ctx = result?.implementationContext ?? {};
            const areas = Array.isArray(ctx.relevantAreas) ? ctx.relevantAreas.length : 0;
            return {
                content: [{
                    type: 'text' as const,
                    text: `✓ Implementation context recorded for ${intentId} (${areas} area(s), spec version ${result?.specVersion ?? 'unknown'}).\n\nIt reaches the implementing agent as context. Risks and verification suggestions stay out of the grading rubric until a human promotes them.`,
                }],
            };
        } catch (e: any) {
            return {
                content: [{ type: 'text' as const, text: `Failed to record implementation context: ${e?.message || e}` }],
                isError: true,
            };
        }
    }
);

cloudOnly.registerTool(
    'record_implementation_finding',
    {
        title: 'Record Implementation Finding',
        description: 'Write a correction back to an intent when BUILDING it revealed the spec was wrong. Use this the moment you discover the spec assumed something the implementation contradicts — instead of only fixing it in your head or this chat, record it so the NEXT agent or person inherits the correction. This is the inverse of a decision: it closes the refinement loop so the same stale premise is not rebuilt. Open findings ride into future agent prompts until a human reconciles them into the spec. A finding does not change the spec: when you can name the exact field change, also call propose_spec_change with the id of this finding so a person can accept or reject it.',
        inputSchema: {
            intentId: z.string().describe('The intent ID whose spec the finding is about'),
            assumption: z.string().describe('What the spec assumed or said before you built it'),
            finding: z.string().describe('What building it actually revealed — the fact that contradicts the assumption'),
            target: z.string().optional().describe('Which part of the spec this contradicts: "objective", "outcome:<id>", "constraint:<index>", "edgeCase:<id>", "check:<id>" (a verification check — recording this flips that check to failing), "choice:<id>" (an existing product choice), "briefClaim:<id>" (an existing contingent claim owned by a choice), or plain prose. Use the exact choice or contingent-claim ID when the finding belongs to that decision; do not infer a choice link from similar body text. Unresolved targets remain separate review items.'),
            correction: z.string().optional().describe('Your proposed correction to the intent, if you have one'),
            source: z.string().optional().describe('Where this came from, e.g. "claude-code @ owner/repo" — provenance for the audit trail'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, assumption, finding, target, correction, source }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Recording findings requires cloud mode. Use PATHMODE_API_KEY to connect.' }] };
        }

        const result = await requireCloudClient().recordFinding(intentId, { assumption, finding, target, correction, source });
        const openCount = result?.openCount;
        const findingId: string | undefined = result?.finding?.id;
        return {
            content: [{
                type: 'text',
                text: `Finding recorded for intent ${intentId}${findingId ? ` (findingId: ${findingId})` : ''}. The next agent that pulls this intent will see it flagged as unreconciled until a human folds it into the spec.${typeof openCount === 'number' ? ` Open findings now: ${openCount}.` : ''} If you can name the exact correction, call propose_spec_change with this findingId.`
            }]
        };
    }
);

cloudOnly.registerTool(
    'record_outcome_measurement',
    {
        title: 'Record Outcome Measurement',
        description: 'Record what actually happened to one of an intent\'s outcomes after it shipped. Use this to close the loop: the spec said what should change, this says whether it did. NOT for spec corrections — those are record_implementation_finding. Send numericValue together with measurement.expectation and the server computes whether the target was met, which is what makes the record auditable rather than an assertion; a `met` you supply yourself is stored but marked self-reported. Point measurement.queryRef at a STABLE id (for PostHog, a saved insight id) rather than a metric name, because names get renamed and the record then points nowhere.',
        inputSchema: recordOutcomeMeasurementInputSchema,
        annotations: WRITE_OP,
    },
    async ({ intentId, ...input }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Recording outcome measurements requires cloud mode. Use PATHMODE_API_KEY to connect.' }] };
        }

        // Caught here rather than at the API: registerTool builds the input object itself,
        // so this cross-field rule has nowhere to attach in the schema. Same message the
        // API would return, one round trip earlier.
        const selectorError = outcomeSelectorError(input);
        if (selectorError) {
            return { content: [{ type: 'text', text: selectorError }], isError: true };
        }

        const result = await requireCloudClient().recordOutcomeMeasurement(intentId, input as any);
        const basis = result?.metBasis;
        const verdict = result?.met === null || result?.met === undefined
            ? 'No verdict recorded'
            : result.met ? 'Target met' : 'Target not met';
        const how = basis === 'computed'
            ? ' (computed by Pathmode from the expectation you supplied)'
            : basis === 'self_report'
                ? ' (recorded as your self-report — send numericValue and an expectation next time and Pathmode will check it)'
                : '';
        return {
            content: [{
                type: 'text',
                text: `Measurement recorded for intent ${intentId}: ${result?.actualValue ?? input.actualValue}. ${verdict}${how}.`
            }]
        };
    }
);

cloudOnly.registerTool(
    'create_intent',
    {
        title: 'Create Intent',
        description: 'Create a new intent spec in the workspace WITHOUT writing a file. Use this only when there is no repository to write into — outside a project directory, intent_save would put intent.md wherever the process happens to be running. Inside a repo, prefer intent_save: it writes the file and syncs to the workspace in one step. Requires at minimum a title and objective; productId is resolved server-side when the workspace has exactly one real product. Returns the created intent with its ID. Use list_intents first to see existing intents and avoid duplicates.',
        inputSchema: {
            title: z.string().describe('Short name for the intent (e.g., "Improve onboarding flow")'),
            objective: z.string().describe('Why this matters — the problem and who has it'),
            currentState: z.string().optional().describe('How this works today, before the change: existing behavior, the workaround users rely on, what is broken. It is evidence, not a requirement: a behavior that must survive belongs in constraints, citing the request or decision that requires it. Omit for genuinely net-new capability.'),
            productId: z.string().optional().describe('Product (Space) ID this intent belongs to. Omit it and the server resolves it when the workspace has exactly one real product. If it cannot, you get code PRODUCT_REQUIRED with the candidate list: ask the user which product and retry with an explicit id rather than guessing. A GitHub binding hangs off the product, so the product decides which repository the PR stamp and merge verification apply to, and a wrong guess surfaces much later as a merge that silently fails to verify.'),
            outcomes: z.array(outcomeInputShape).optional().describe('Observable, testable state changes. Use the structured form to attach a stable saved-query recipe; for PostHog, source.queryRef is typically kind "saved_insight" plus the insight id.'),
            constraints: z.array(z.string()).optional().describe('Hard limits the implementation must respect. Keep a current behavior here only when the request or a named decision requires it, and say which; a current rule the change reopens is an open productChoice.'),
            healthMetrics: z.array(z.string()).optional().describe('What to monitor after shipping'),
            edgeCases: z.array(z.object({
                scenario: z.string(),
                expectedBehavior: z.string(),
            })).optional().describe('Failure modes and boundary conditions'),
            verification: z.object({
                checks: z.array(z.object({
                    kind: z.enum(['fastest', 'manual', 'shipped-signal', 'regression-guard', 'test']),
                    description: z.string(),
                    status: z.enum(['unknown', 'passing', 'failing']).optional(),
                    verifies: z.string().optional(),
                })).optional().describe('Feedback-loop checks (preferred over the legacy test buckets)'),
                manualChecks: z.array(z.string()).optional(),
                unitTests: z.array(z.string()).optional(),
                e2eTests: z.array(z.string()).optional(),
            }).optional().describe('How to confirm it works'),
            problemSeverity: z.enum(['low', 'medium', 'high', 'critical']).optional().describe('How severe the problem is'),
        },
        annotations: WRITE_OP,
    },
    async ({ productId, ...rest }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Creating intents requires cloud mode. Use PATHMODE_API_KEY to connect.' }] };
        }

        const result =  await requireCloudClient().createIntent({ productId, ...rest });
        return {
            content: [{
                type: 'text',
                text: `Intent created: ${result.id}\nTitle: "${result.title}"\nStatus: ${result.status}\nProduct: ${result.productId || productId}`
            }]
        };
    }
);

cloudOnly.registerTool(
    'update_intent',
    {
        title: 'Update Intent',
        description: "Update an existing intent's content. Provide only the fields you want to change. Does NOT change intent status (use update_intent_status for that).",
        inputSchema: {
            intentId: z.string().describe('The intent ID to update'),
            title: z.string().optional().describe('New title'),
            objective: z.string().optional().describe('Updated objective'),
            currentState: z.string().optional().describe('Updated as-is behavior (how it works today). Pass an empty string to clear it.'),
            outcomes: z.array(outcomeInputShape).optional().describe('Replace all outcomes. Omit measurement on an outcome to preserve its stored recipe; send measurement: null to clear it.'),
            constraints: z.array(z.string()).optional().describe('Replace all constraints'),
            healthMetrics: z.array(z.string()).optional().describe('Replace all health metrics'),
            edgeCases: z.array(z.object({
                scenario: z.string(),
                expectedBehavior: z.string(),
            })).optional().describe('Replace all edge cases'),
            verification: z.object({
                checks: z.array(z.object({
                    kind: z.enum(['fastest', 'manual', 'shipped-signal', 'regression-guard', 'test']),
                    description: z.string(),
                    status: z.enum(['unknown', 'passing', 'failing']).optional(),
                    verifies: z.string().optional(),
                })).optional().describe('Feedback-loop checks (preferred over the legacy test buckets)'),
                manualChecks: z.array(z.string()).optional(),
                unitTests: z.array(z.string()).optional(),
                e2eTests: z.array(z.string()).optional(),
            }).optional().describe('Replace verification plan'),
            problemSeverity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
        },
        annotations: { ...WRITE_OP, idempotentHint: true },
    },
    async ({ intentId, ...updates }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Updating intents requires cloud mode.' }] };
        }

        const result =  await requireCloudClient().updateIntent(intentId, updates);
        const changedFields = Object.keys(updates).filter(k => (updates as any)[k] !== undefined);
        return {
            content: [{
                type: 'text',
                text: `Intent ${intentId} updated. Fields changed: ${changedFields.join(', ')}`
            }]
        };
    }
);

cloudOnly.registerTool(
    'query_evidence',
    {
        title: 'Query Evidence',
        description: 'Search handoff-visible evidence items (friction points, user quotes, observations, metrics, feature requests) by product, type, severity, or text. Dismissed and archived evidence never leave the store through this tool. Every item carries a `tier`: "backing" is human-reviewed evidence; "unreviewed" is captured but not yet reviewed by a person; "assumption" is an AI-drafted hypothesis, not observed — never treat unreviewed or assumption items as confirmed user feedback.',
        inputSchema: {
            productId: z.string().optional().describe('Filter by product (Space) ID'),
            type: z.enum(['friction', 'quote', 'observation', 'metric', 'request']).optional().describe('Filter by evidence type'),
            severity: z.enum(['low', 'medium', 'high', 'critical']).optional().describe('Filter by severity'),
            search: z.string().optional().describe('Text search across evidence content'),
            tags: z.string().optional().describe('Comma-separated tags to filter by'),
            limit: z.number().optional().describe('Max results (default 50, max 200)'),
            tier: z.enum(['backing', 'unreviewed', 'assumption']).optional().describe('Filter to one trust tier: backing (human-reviewed), unreviewed (captured, not yet reviewed), or assumption (AI-drafted hypothesis, not observed).'),
            triageStatus: z.enum(['inbox', 'triaged']).optional().describe('Filter by review status. Dismissed and archived items never leave the store through this tool.'),
        },
        annotations: READ_ONLY,
    },
    async (filters) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Evidence queries require cloud mode.' }] };
        }

        const result =  await requireCloudClient().queryEvidence(filters);
        return {
            content: [{
                type: 'text',
                text: JSON.stringify(result, null, 2)
            }]
        };
    }
);

cloudOnly.registerTool(
    'create_evidence',
    {
        title: 'Create Evidence',
        description: 'Create a new evidence item (e.g., a discovered bug, user feedback quote, behavioral observation, or feature request). Evidence can later be linked to intents to support prioritization.',
        inputSchema: {
            content: z.string().describe('The evidence content — a finding, quote, or observation'),
            type: z.enum(['friction', 'quote', 'observation', 'metric', 'request']).describe('Type of evidence'),
            productId: z.string().describe('Product (Space) ID this evidence belongs to'),
            source: z.string().optional().describe('Where this evidence came from (e.g., "User interview", "Bug report", "Support ticket")'),
            sourceUrl: z.string().optional().describe('URL to the original source'),
            severity: z.enum(['low', 'medium', 'high', 'critical']).optional().describe('Severity level (required for friction type)'),
            sentiment: z.enum(['positive', 'negative', 'neutral', 'mixed']).optional().describe('Emotional sentiment'),
            tags: z.array(z.string()).optional().describe('Category tags (e.g., ["Onboarding", "Performance"])'),
            stage: z.string().optional().describe('Workflow stage (e.g., "Discovery", "Checkout")'),
        },
        annotations: WRITE_OP,
    },
    async ({ productId, ...rest }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Creating evidence requires cloud mode.' }] };
        }

        const result =  await requireCloudClient().createEvidence({ productId, ...rest });
        return {
            content: [{
                type: 'text',
                text: `Evidence created: ${result.id}\nType: ${result.type}\nContent: "${(result.content || '').slice(0, 80)}${(result.content || '').length > 80 ? '...' : ''}"`
            }]
        };
    }
);

cloudOnly.registerTool(
    'attach_original_request',
    {
        title: 'Attach the Original Request',
        description: 'Attach the request this intent was written from — the ticket, brief, message or thread you were handed — stored word for word. The product manager reviewing the proposal sees it beside your interpretation, which is how they catch where the two differ before anything is built. Call it once, right after you create or update the intent from that request. Attaching is not reviewing: it is filed as unreviewed, so it never counts as backing for a claim.',
        inputSchema: {
            intentId: z.string().describe('The intent this request was written from'),
            title: z.string().describe('How a person will recognize it: a ticket key, a document name, a thread subject (e.g. "ENG-412")'),
            text: z.string().describe('The request itself, copied exactly. Do not summarize, tidy, translate or reformat it — the reviewer is being shown their own words.'),
            sourceUrl: z.string().optional().describe('Link to the original, when it has one a person can open'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, title, text, sourceUrl }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Attaching the original request requires cloud mode. In local mode the request stays in your repository alongside intent.md.' }] };
        }
        const result = await requireCloudClient().attachOriginalRequest(intentId, { title, text, ...(sourceUrl ? { sourceUrl } : {}) });
        return {
            content: [{
                type: 'text',
                // The connected instructions stop at "follow its reply": the listener steps live here,
                // named the way this server was started (server-instructions.ts).
                text: (result.created
                    ? `Attached "${result.title}" to intent ${intentId} (${result.characterCount} characters, stored verbatim). The product manager will see it beside your interpretation when they review this proposal. It is filed as unreviewed and does not back any claim.`
                    : `"${result.title}" was already attached to intent ${intentId}; nothing was duplicated.`)
                    + `\n\n${afterAdoptionSteps(WATCH_COMMAND)}`,
            }],
        };
    }
);

cloudOnly.registerTool(
    'link_evidence',
    {
        title: 'Link Evidence to Intent',
        description: 'Link or unlink evidence items to/from an intent. Linking evidence to intents establishes traceability between user problems and planned solutions.',
        inputSchema: {
            intentId: z.string().describe('The intent ID to link evidence to'),
            link: z.array(z.string()).optional().describe('Evidence IDs to link to this intent'),
            unlink: z.array(z.string()).optional().describe('Evidence IDs to unlink from this intent'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, link, unlink }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Evidence linking requires cloud mode.' }] };
        }

        const result =  await requireCloudClient().linkEvidence(intentId, { link, unlink });
        const actions: string[] = [];
        if (link && link.length > 0) actions.push(`linked ${result.linked} evidence items`);
        if (unlink && unlink.length > 0) actions.push(`unlinked ${result.unlinked} evidence items`);
        return {
            content: [{
                type: 'text',
                text: `Intent ${intentId}: ${actions.join(', ')}. Total evidence linked: ${result.evidenceIds.length}`
            }]
        };
    }
);

cloudOnly.registerTool(
    'verify_implementation',
    {
        title: 'Verify Implementation',
        description: 'Grade an implementation against the intent spec by reading the pull request. Pass prUrl and Pathmode fetches the diff itself and grades each outcome, constraint, constitution rule, edge case and verification check against what the code actually shows. Describing your own work instead is weaker evidence and the result says so. Returns pass/fail per item with reasoning, a score, and the basis the verdict rests on. Also logs the result as an implementation note.',
        inputSchema: {
            intentId: z.string().describe('The intent ID to verify against'),
            prUrl: z.string().optional().describe('Pull request URL (or owner/repo#123) containing the implementation. Strongly preferred: the diff is read from GitHub instead of taken on trust.'),
            summary: z.string().optional().describe('What you implemented and how. Context for the grader, not evidence. Required only when there is no pull request to point at.'),
            codeChanges: z.string().optional().describe('Deprecated, superseded by prUrl. A diff you paste about your own work is not independent evidence.'),
        },
        annotations: WRITE_OP,
    },
    async ({ intentId, prUrl, summary, codeChanges }) => {
        if (isLocalMode) {
            return { content: [{ type: 'text', text: 'Verification requires cloud mode.' }] };
        }

        if (!prUrl && !summary) {
            return { content: [{ type: 'text', text: 'Provide prUrl (preferred) or summary.' }] };
        }

        try {
            const result = await requireCloudClient().verifyImplementation(intentId, { summary, prUrl, codeChanges });

            let text = `Verification ${result.pass ? 'PASSED' : 'FAILED'} (score: ${result.score}/100)\n`;

            // Say what the verdict was actually based on. A run that could not read the code must not
            // read like one that did, or the score becomes a rubber stamp for a well-written summary.
            const a = result.artifact;
            if (a?.kind === 'pr_diff') {
                text += `Graded against ${a.repo}#${a.prNumber} at ${a.headSha?.slice(0, 8)}`
                    + ` (${a.filesRead} file(s)${a.truncated ? `, ${a.filesOmitted} omitted for size` : ''})\n\n`;
            } else if (a) {
                text += `Graded on your own description, no code was read (${a.reason}).`
                    + ` Pass a prUrl for a verdict grounded in the diff.\n\n`;
            } else {
                text += '\n';
            }

            text += `${result.summary}\n\n`;
            for (const r of result.results) {
                const icon = r.status === 'pass' ? '[PASS]'
                    : r.status === 'fail' ? '[FAIL]'
                    : r.status === 'not_applicable' ? '[ -- ]'
                    : '[????]';
                text += `${icon} [${r.category}${r.advisory ? ', advisory' : ''}] ${r.item}\n    ${r.reasoning}\n`;
                // Citations are validated server-side against the diff; an item with none, on a run
                // that had a diff, says so rather than reading like an inspected verdict.
                if (r.status === 'not_applicable') {
                    // An absence claim has nothing to cite, so a missing citation is not a gap here.
                } else if (r.evidence?.length) {
                    text += `    cites: ${r.evidence.map(c => c.path).join(', ')}\n`;
                } else if (r.basis === 'none') {
                    text += `    cites: nothing in the diff\n`;
                }
            }
            return { content: [{ type: 'text', text }] };
        } catch (e: any) {
            return { content: [{ type: 'text', text: `Verification failed: ${e.message}` }] };
        }
    }
);

// ============================================================
// Prompts
// ============================================================

server.prompt(
    'implement-intent',
    'Get full implementation context for a specific intent, including objective, outcomes, constraints, edge cases, and verification steps.',
    {
        intentId: z.string().describe('The intent ID to implement'),
    },
    async ({ intentId }) => {
        const localSteps = `I need to implement the repository intent ${intentId}. Please:
1. Read intent.md as the repository authority and call check_intent_readiness with no arguments before changing product code
2. If Preflight has unresolved blockers, show its exact verdict and repair one blocker at a time. Do not begin implementation unless I explicitly accept the named blockers in this conversation
3. If I explicitly accept unresolved blockers, preserve that judgment in intent.md with intent_save as a decision: "Proceed despite preflight blockers: <names>", the alternative "Repair every blocker before implementation", and my reason. This is accepted risk, not a waiver: re-run Preflight and keep the failing verdict visible
4. Review the intent, repository instructions, and implementation context, then make a plan mapped to its outcomes
5. Implement only the authorized scope and run the intent's verification checks
6. Review the diff against the outcomes, constraints, and edge cases
7. Use handoff-intent to preserve material decisions, discoveries, and blockers. Do not call cloud-only tools in keyless mode`;
        const cloudSteps = `I need to implement intent ${intentId}. Please:
1. Call check_intent_readiness for intent ${intentId} before changing product code
2. If Preflight has unresolved blockers, show its exact verdict and repair one blocker at a time. Do not begin implementation until it passes
3. If I ask to proceed despite a blocker, explain that a connected intent is built only from a passing verdict: get_agent_prompt with mode "execute" refuses a spec that fails its checks, and accepting the risk does not change that. Keep repairing
4. Once Preflight passes, use get_agent_prompt with mode "execute" to fetch the full context. It includes authorization state and open PM change requests
5. If a change request is open, apply it to intent.md with intent_save using its exact changeRequestId and baseRepoBodyRevision, or reject it with a concrete reason. Then, if you can run a background command, start ${WATCH_COMMAND} in the background and follow the line it prints; otherwise STOP until the resulting revision is authorized
6. Stop on a pending, rejected, or stale authorization banner. Use get_constitution and implement only after the exact current revision is authorized. If get_agent_prompt with mode "execute" refuses that revision as not ready, do not implement: show me the blockers it names, even when a background listener told you to build
7. Plan against the outcomes, implement, and use verify_implementation against the real diff
8. Name the work so the merge can find it: branch intent/${intentId}, or put pathmode:${intentId} in the pull request body
9. If a pull request is involved, do not call update_intent_status; the merge owns the diff-backed transition. Otherwise mark shipped only after the outcome is observable
10. Use handoff-intent to preserve material decisions, discoveries, and blockers`;
        return {
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: isLocalMode ? localSteps : cloudSteps,
                },
            }],
        };
    }
);

server.prompt(
    'review-risks',
    'Analyze the intent graph for architectural risks, circular dependencies, bottlenecks, and stalled work.',
    {},
    async () => {
        return {
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: 'Please analyze our intent graph for risks:\n1. Use analyze_intent_graph with analysis "full" to get the complete graph analysis\n2. Summarize the critical path and explain why it matters\n3. Flag any cycles (circular dependencies) as urgent issues\n4. Identify bottlenecks \u2014 intents that block many others, especially if still in draft\n5. Suggest concrete actions to reduce risk',
                },
            }],
        };
    }
);

server.prompt(
    'what-next',
    'Suggest the highest-priority intent to work on next, based on dependency graph analysis and current status.',
    {},
    async () => {
        return {
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: 'Help me decide what to work on next:\n1. Use analyze_intent_graph with analysis "critical-path" to find the critical path\n2. Use list_intents with status "approved" to see what\'s ready for implementation\n3. Consider: which approved intents are on the critical path? Which unblock the most other work?\n4. Recommend the single highest-impact intent to implement next, and explain why',
                },
            }],
        };
    }
);

server.prompt(
    'create-from-evidence',
    'Search a product\'s evidence, then create an intent that cites the strongest reviewed signals as general context. Claim backing is a human review step in Pathmode.',
    {
        productId: z.string().describe('The product ID to search evidence for'),
    },
    async ({ productId }) => {
        return {
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: `Help me create a new intent from evidence:\n1. Use query_evidence with productId "${productId}" to see what evidence exists\n2. Read the tier on each item: only backing is reviewed; unreviewed and assumption items are context, not confirmation\n3. Propose an intent from the strongest reviewed signals\n4. Use create_intent to create the intent\n5. Use link_evidence to attach the relevant items as general context; a person reviews and anchors backing to exact claims in Pathmode`,
                },
            }],
        };
    }
);

// ============================================================
// Intent Compiler — Zero-config tools (no API key needed)
// ============================================================

// The app and published MCP may install different Zod minors. Cross the package boundary
// as JSON Schema, then retain the shared runtime refinements (cycles/identity remain at save).
const repoChoiceInputSchema = z.fromJSONSchema(JSON.parse(JSON.stringify(repoChoiceProposalsSchema.toJSONSchema())))
    .transform(value => repoChoiceProposalsSchema.parse(value));
const intentSpecSchema = {
    context: z.never().optional(),
    productChoices: repoChoiceInputSchema.optional().describe('New open product choices, never human answers. Existing choices are preserved. '
        + 'Record each consequential behavior the request leaves undecided with question, recommendation, reason, alternative, cost, reopenTrigger, and contingent claims. '
        + 'Suggest an observable change for reopenTrigger. Never invent thresholds or attribute a condition to the owner without their confirmation. '
        + 'Keep recommendations distinct from supplied requirements: do not copy contingent claims into required outcomes or invent choices when the request already settles them. '
        + 'Include who may use the changed behavior: each kind of caller it reaches (signed-in people by role, API keys by accepted scope), especially a narrow scope whose stated purpose the change stretches. '
        + 'Word each contingent outcome claim as an observable result before the first save: a saved choice cannot be edited.'),
    id: z.string().optional().describe('Existing intent id. Pass it back when re-saving an intent you already saved so the file is updated (version bumped, status preserved) instead of replaced. Omit for a new intent.'),
    title: z.string().describe('Short name for the intent'),
    objective: z.string().describe('Why this matters — the problem and who has it'),
    currentState: z.string().optional().describe('How this works today, before the change — existing behavior and workarounds. It is evidence, not a requirement: a behavior that must survive belongs in constraints, citing the request or decision that requires it. Omit for net-new capability.'),
    implementationContext: z.string().optional().describe('What the repo actually looks like where this change lands: the files and modules involved, what already exists, what it would touch, how to verify it. You are in the working tree — go read it. Markdown, sub-headings welcome. Advisory: it never changes the readiness verdict, it just stops the implementing agent from rediscovering the codebase.'),
    productId: z.string().optional().describe('Which product this intent belongs to (cloud mode only). Omit it and the server resolves it when the workspace has exactly one real product; if it cannot, the save fails with PRODUCT_REQUIRED and the candidate list, and you should ask the user which one and retry with an explicit id rather than guessing — a GitHub binding hangs off the product, so it decides which repository merge verification applies to.'),
    outcomes: z.array(outcomeInputShape).describe('Observable, testable state changes. The structured form may carry an optional provider-neutral saved-query measurement recipe.'),
    decisions: z.array(z.object({
        choice: z.string(),
        ruledOut: z.string().optional(),
        reason: z.string(),
    })).optional().describe('Decisions settled during design + the alternatives ruled out, so the agent does not relitigate them. Omit to keep the existing decisions. Locally a supplied list replaces them ([] clears); connected, supplied decisions are added to the workspace log, which a save never shrinks.'),
    constraints: z.array(z.string()).optional().describe('Hard limits the implementation must respect. Keep a current behavior here only when the request or a named decision requires it, and say which; a current rule the change reopens is an open productChoice.'),
    edgeCases: z.array(z.object({
        scenario: z.string(),
        expectedBehavior: z.string(),
    })).optional().describe('Failure modes and boundary conditions'),
    healthMetrics: z.array(z.string()).optional().describe('What to monitor after shipping'),
    scope: z.object({
        inScope: z.array(z.string()).optional().describe('What is in scope for this intent'),
        outOfScope: z.array(z.string()).optional().describe('What is explicitly out of scope'),
    }).optional().describe('Scope boundaries — what to build and what to avoid'),
    verification: z.object({
        checks: z.array(z.object({
            id: z.string().trim().min(1).optional(),
            kind: z.enum(['fastest', 'manual', 'shipped-signal', 'regression-guard', 'test']),
            description: z.string(),
            status: z.enum(['unknown', 'passing', 'failing']).optional(),
            verifies: z.string().optional(),
        })).optional().describe('Feedback-loop checks (preferred over the legacy test buckets)'),
        manualChecks: z.array(z.string()).optional(),
        unitTests: z.array(z.string()).optional(),
        e2eTests: z.array(z.string()).optional(),
    }).optional().describe('How to confirm it works'),
};

/**
 * Built once, on purpose. Every inline `z.object(intentSpecSchema)` is a fresh 34-field zod type
 * that the MCP SDK's generics then relate structurally at the call site; a compiler trace on
 * 2026-09-19 put three of those at 47s, 47s and 19s, inside `server.tool` spans of 96s and 60s,
 * and `tsc --noEmit` on this package exhausted a 20 GB heap. One shared instance gives the checker
 * one type identity to relate instead of three.
 */
const intentSpecObject = z.object(intentSpecSchema);
type IntentSpecInput = z.infer<typeof intentSpecObject>;

server.prompt(
    'compile-intent',
    'Start a Socratic conversation to build a structured intent spec from user feedback or a problem description. No Pathmode account needed.',
    {},
    async () => {
        return {
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: getCompileIntentPrompt(),
                },
            }],
        };
    }
);

/**
 * Tool input → IntentFields.
 *
 * The tool parameter is called `implementationContext` because that is the section it becomes and
 * the language the agent thinks in. IntentFields reserves that name for the cloud analyzer's
 * STRUCTURED object, so the prose moves to `implementationContextText` on the way in. Keeping the
 * split explicit here is what stops a string from reaching code that expects `.relevantAreas`.
 */
function toIntentFields(spec: z.infer<z.ZodObject<typeof intentSpecSchema>>): IntentFields {
    const { implementationContext, productChoices, context: _untrustedContext, ...rest } = spec;
    return {
        ...rest,
        ...(implementationContext?.trim() ? { implementationContextText: implementationContext } : {}),
    } as IntentFields;
}

server.registerTool(
    'check_intent_readiness',
    {
        title: 'Check Intent Readiness (Preflight)',
        description: 'Run the deterministic preflight on an intent spec before handing it to an implementation agent. Six calibrated checks — title, objective, outcomes, constraints, edge cases, verification — computed by pure functions: no model call, no network, the same spec always gets the same verdict. Pass a spec inline to check before saving, pass intentId to check a specific saved intent, pass repoRoot to check the intent.md of the repository you are working in, or pass nothing to resolve the repo-bound intent.md from MCP workspace roots or the launch directory. The repo-bound intent.md is the one at the repository root or, when there is none, the single intent.md in an intent/ folder (intent/intent.md or intent/<feature>/intent.md), where Anthropic\'s AI-native SDLC playbook keeps it. Pass path to choose among several, or to check a file with another name. When the repository has no intent.md, or cannot be identified, it refuses rather than grading an unrelated intent; pass repoRoot to name the repository, or intentId to check a specific saved intent. A failing verdict names the exact blockers; repair the fields and re-run. This is the gate that runs at preflight.pathmode.io.',
        inputSchema: {
            spec: intentSpecObject.optional().describe('Check this spec directly (before saving). When omitted, resolve the repo-bound intent.md from MCP roots or cwd. A repository with no intent.md is refused, not answered with the workspace current intent; pass intentId to choose a saved intent deliberately.'),
            intentId: z.string().optional().describe('Check a specific saved intent by id. Ignored when spec is passed.'),
            repoRoot: z.string().optional().describe('Absolute path of the repository you are working in; Pathmode checks its intent.md, at the root or in its intent/ folder. Pass it when a no-argument call is refused because your MCP client declares no workspace roots, or declares several. Ignored when spec or intentId is passed.'),
            path: z.string().optional().describe('The intent file to check, when the repository keeps several in intent/ or names it something other than intent.md, e.g. intent/checkout/intent.md. Relative to repoRoot when that is passed, otherwise to the repository a no-argument call resolves; an absolute path is used as is. Ignored when spec or intentId is passed.'),
        },
        annotations: READ_ONLY,
    },
    async ({ spec, intentId, repoRoot, path }) => {
        let subject: ReadinessSpecInput | undefined = spec;
        let sourceNote = 'inline spec';
        let namedDir: string | undefined;
        // The repository file graded, when there is one: connected mode also reports whether it is
        // the revision that may be built.
        let subjectFile: { path: string; label: string; dir?: string } | undefined;

        if (!subject && intentId) {
            // An explicit id selects the saved record, independently of workspace roots.
            const resolution = await resolveExplicitIntent(
                intentId,
                isLocalMode ? 'local' : 'cloud',
                async (id): Promise<ReadinessSpecInput | undefined> => {
                    if (isLocalMode) return readWorkspaceLocalIntent(id);
                    // The list projection (INTENT_LIST_SELECT) omits intent_spec_edge_cases, so
                    // grading a listed row fails the edge-case gate unconditionally — no saved cloud
                    // intent could ever pass its own preflight. Re-read the full record; readiness
                    // is only deterministic over the whole spec.
                    return requireCloudClient().getIntent(id).catch(() => undefined);
                },
            );
            if (resolution.kind === 'unresolved') {
                return {
                    content: [{ type: 'text' as const, text: resolution.message }],
                    ...(resolution.isError ? { isError: true } : {}),
                };
            }
            subject = resolution.intent;
            sourceNote = resolution.sourceNote;
        } else if (!subject && (repoRoot !== undefined || path !== undefined)) {
            // The agent named the repository, the file, or both. repoRoot is the repair for a client
            // that declares no roots (repo-bound-preflight.ts); path is the repair for an intent/
            // folder holding several intents. Both outrank declared roots: they are the more
            // specific statement. The result is attributed to the directory so telemetry names the
            // repository the verdict is about.
            const namedRoot = repoRoot === undefined ? undefined : resolveExplicitRepoRoot(repoRoot, {
                isDirectory: dir => { try { return statSync(dir).isDirectory(); } catch { return false; } },
                locate: dir => locateIntentFile(dir),
                readIntent: readIntentFile,
            });
            if (namedRoot?.kind === 'invalid') {
                return { content: [{ type: 'text' as const, text: namedRoot.message }], isError: true };
            }
            if (path !== undefined) {
                const named = namedRoot;
                const dirs = named ? [named.dir] : (await repoDirsForPreflight()).dirs;
                const file = resolveNamedIntentPath(path, dirs, fsIntentFileIO.isFile);
                if (file.kind === 'ambiguous') {
                    return refusal('ambiguous_roots', ambiguousRootsRefusal(file.paths));
                }
                const intent = file.kind === 'found' ? readIntentFile(file.path) : null;
                const dir = named?.dir ?? (file.kind === 'found' ? file.dir : undefined);
                if (file.kind !== 'found' || !intent) {
                    const text = file.kind === 'missing' ? file.message : `${file.path} is not a readable intent file.`;
                    const failed = { content: [{ type: 'text' as const, text }], isError: true };
                    return dir ? attributeToRepoDir(failed, dir) : failed;
                }
                subject = intent;
                sourceNote = dir ? `${intentFileLabel(dir, file.path)} in ${dir}${named ? ' (repoRoot)' : ''}` : file.path;
                subjectFile = { path: file.path, label: dir ? intentFileLabel(dir, file.path) : file.path, dir };
                namedDir = dir;
            } else {
                // No path, so this branch was entered for repoRoot and `named` is set.
                const named = namedRoot!;
                if (named.kind === 'ambiguous') {
                    return attributeToRepoDir(
                        refusal('ambiguous_intent_files', ambiguousIntentFilesRefusal(named.dir, named.paths)),
                        named.dir,
                    );
                }
                if (named.kind === 'absent') {
                    // Ask the write itself, so the refusal never recommends a save that would be refused.
                    const write = await resolveWriteTarget(undefined, repoRoot);
                    const saveBlocker = 'error' in write ? write.error.replace(/^✗ Not written\. /, '') : null;
                    return attributeToRepoDir(
                        refusal('no_repo_intent', explicitRootAbsentRefusal(named.dir, saveBlocker, named.otherMarkdown)
                            + (saveBlocker === null ? `\n\n${noIntentWorkflow(isLocalMode ? 'local' : 'cloud')}` : '')),
                        named.dir,
                    );
                }
                subject = named.intent;
                sourceNote = `${intentFileLabel(named.dir, named.path)} in ${named.dir} (repoRoot)`;
                subjectFile = { path: named.path, label: intentFileLabel(named.dir, named.path), dir: named.dir };
                namedDir = named.dir;
            }
        } else if (!subject) {
            // No-argument preflight is repository-bound in both modes. A root intent.md is bound
            // to this working tree, and in connected mode the workspace "current" intent is only
            // a heuristic that must not outrank that binding. In particular, do not let keyless
            // mode replace a missing intent in a client-declared root with an intent from the
            // server's unrelated launch directory.
            const repoResolution = await resolveRepoBoundIntent();
            if (repoResolution.kind === 'ambiguous') {
                return refusal('ambiguous_roots', ambiguousRootsRefusal(repoResolution.paths));
            }
            if (repoResolution.kind === 'ambiguous_files') {
                return refusal('ambiguous_intent_files', ambiguousIntentFilesRefusal(repoResolution.dir, repoResolution.paths));
            }
            if (repoResolution.kind === 'absent') {
                // A known repository with no intent.md is the moment the proposal workflow applies,
                // so the refusal carries it rather than the capped instructions.
                return refusal(repoResolution.rootsInspected ? 'no_repo_intent' : 'repo_unresolved',
                    repoBoundPreflightRefusal(repoResolution)
                        + (repoResolution.rootsInspected ? `\n\n${noIntentWorkflow(isLocalMode ? 'local' : 'cloud')}` : ''));
            }
            subject = repoResolution.intent;
            const label = intentFileLabel(repoResolution.dir, repoResolution.path);
            sourceNote = label === INTENT_FILE_NAME ? 'repo-bound intent.md' : `repo-bound ${label}`;
            subjectFile = { path: repoResolution.path, label, dir: repoResolution.dir };
        }

        const verdict = computeReadinessVerdict(subject);
        const title = coerceReadinessText((subject as { title?: unknown }).title);
        const revision = subjectFile ? await repoRevisionState(subjectFile.path) : undefined;
        // A connected file whose change shipped still passes: its authorization is real, for that
        // work. Lifecycle changes do not change the body revision, so pull may leave a stale local
        // status: use the same workspace read that established the revision whenever available.
        const status = coerceReadinessText(revision?.status ?? (subject as { status?: unknown }).status);
        const finished = revision && status && FINISHED_STATUSES.has(status) ? `\n${finishedIntentLine(status, subjectFile!.label)}` : '';
        const earlierDecisions = isLocalMode && subjectFile?.dir && !finished ? earlierDecisionsLine(subjectFile.dir) : null;
        const result = {
            content: [{
                type: 'text' as const,
                text: formatReadinessVerdict(verdict, title)
                    // A file's verdict says nothing about whether the file covers the request. The
                    // finished line already sends new work elsewhere, by its own route. Kept above
                    // "Checked:" so the Revision line stays the last thing the agent reads.
                    + (subjectFile && !finished ? `\n\n${differentChangeNote(title, subjectFile.label)}` : '')
                    // Keyless only: answers given on earlier changes, for the proposal that note asks for.
                    + (earlierDecisions ? `\n\n${earlierDecisions}` : '')
                    + `\n\nChecked: ${sourceNote}.`
                    + (revision ? `\n${revisionLine(revision.state, subjectFile!.label, PULL_CMD, WATCH_COMMAND)}` : '')
                    + finished,
            }],
        };
        return namedDir ? attributeToRepoDir(result, namedDir) : result;
    }
);

server.registerTool(
    'intent_save',
    {
        description: 'Save an intent spec to the repository intent.md — the default choice when you are working inside a repository. With no path it writes the file check_intent_readiness reads: intent.md at the project root, or the single intent.md in an intent/ folder when the root has none. With a Pathmode API key set it ALSO creates or updates the intent in the workspace and records the sync in the file, so the file is the projection of the record rather than a second copy of it. Re-saving the same intent bumps its version and preserves its status; it never silently replaces a different intent. An optional field you leave out keeps what the intent has; send it empty to remove it. Never block saving a failing spec: it saves, and the reply names its blockers; do not start implementation from it. Use create_intent instead when there is no repository to write into.',
        inputSchema: {
            spec: intentSpecObject,
            localDraft: z.boolean().optional().describe('Save an unconnected local draft, even with an API key. Use before repository adoption. Cannot detach an already connected file or apply a change request. With overwrite: true and a spec without an id, it starts the NEXT proposal in place of a connected file: that file is retained in .pathmode/retired/ with its cloud identity, and the draft is adopted next.'),
            path: z.string().optional().describe('File path, relative to the project root or absolute inside it; ".." out of the project is rejected. Defaults to the intent file check_intent_readiness reads: intent.md at the root, else the single intent/**/intent.md, else a new root intent.md. Required when intent/ holds several; pass an absolute path when several workspace roots each carry an intent.md. The folder must exist.'),
            repoRoot: z.string().optional().describe('Absolute path of the Git repository you are working in. Pass the same one as to check_intent_readiness when your MCP client declares no workspace roots, or this server was started elsewhere. Only a file named intent.md is written there.'),
            overwrite: z.boolean().optional().describe('Replace the file even when it already holds a DIFFERENT intent. Default false — the save is refused instead, so an unrelated spec is never clobbered.'),
            changeRequestId: z.string().uuid().optional().describe('Structured PM request this save deliberately applies. Requires baseRepoBodyRevision. A productChoices or decisions request is applied by the server from the request itself; save it with no other body edits.'),
            baseRepoBodyRevision: z.string().regex(/^[a-f0-9]{64}$/i).optional().describe('Exact base revision carried by the change request. Requires changeRequestId.'),
        },
    },
    async ({ spec, path, repoRoot, overwrite, changeRequestId, baseRepoBodyRevision, localDraft }) => withIntentFileLock(async () => attributeToNamedRoot(await performIntentSave(
        spec,
        path,
        overwrite,
        'intent_save',
        changeRequestId || baseRepoBodyRevision
            ? { id: changeRequestId, baseRepoBodyRevision }
            : undefined,
        localDraft,
        undefined,
        repoRoot,
    ), repoRoot)),
);

/**
 * The whole save path — collision policy, verdict stamp, confirmation carry-forward, cloud push
 * with identity settlement — extracted so intent_import can reuse it EXACTLY. Import must not be
 * a second save implementation: the list-projection defect family taught what a second copy of a
 * write path costs, and the confirmation carry-forward here is load-bearing (M1's tool boundary
 * assumes every writer goes through this).
 *
 * The caller's handler holds the intent file lock (withIntentFileLock). This never takes it:
 * answer_product_choice reads and resolves before calling it, and that read belongs in the same
 * section as the write, or two answers in flight together lose one (Fieldnote run 7).
 */
/** Rewrite a file, keeping the old one. Returns the sentence that says where, or nothing. */
function writeBackedUp(filePath: string, content: string, root: string, whole = false): string {
    const result = replaceWithBackup(filePath, content, root, { whole });
    if (!result.ok) throw new Error(result.reason);
    return result.backup ? `\n\nThe previous ${basename(filePath)} is saved at ${result.backup}.` : '';
}

/** Removed text for a save reply: the first 20 pieces, and how many more there are. */
function listRemoved(pieces: string[]): string[] {
    const short = pieces.slice(0, 20).map(piece => `  - ${piece.length > 200 ? `${piece.slice(0, 200)}…` : piece}`);
    return pieces.length > 20 ? [...short, `  - and ${pieces.length - 20} more`] : short;
}

/** What each optional part of a spec is called in a reply. A save that leaves one out does not remove it. */
const OPTIONAL_PARTS = [
    ['currentState', 'Current State'], ['implementationContext', 'Implementation Context'], ['scope', 'Scope'], ['constraints', 'Constraints'],
    ['edgeCases', 'Edge Cases'], ['healthMetrics', 'Health Metrics'], ['verification', 'Verification'],
] as const;

async function performIntentSave(
    spec: IntentSpecInput,
    path: string | undefined,
    overwrite: boolean | undefined,
    retryTool: 'intent_save' | 'intent_import' | 'answer_product_choice' = 'intent_save',
    changeRequest?: { id?: string; baseRepoBodyRevision?: string },
    localDraft = false,
    /**
     * answer_product_choice only: the file's choices with one answer recorded or reopened, by the
     * shared resolver. Never reachable from a tool's input schema, where productChoices takes open
     * proposals only, so an agent's save payload still cannot carry a human judgment.
     */
    resolvedChoiceContext?: IntentFields['context'],
    repoRoot?: string,
): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
    {
        const saveLocally = isLocalMode || localDraft;
        if (changeRequest && (!changeRequest.id || !changeRequest.baseRepoBodyRevision)) {
            return {
                content: [{
                    type: 'text' as const,
                    text: '✗ changeRequestId and baseRepoBodyRevision are required together. Re-read the open request and pass both exact values.',
                }],
                isError: true,
            };
        }
        const target = await resolveWriteTarget(path, repoRoot);
        if ('error' in target) return { content: [{ type: 'text' as const, text: target.error }], isError: true };
        const otherWorkspace = saveLocally || repoRoot === undefined ? null : await otherWorkspaceBlocker(target.root, requireCloudClient());
        if (otherWorkspace) return { content: [{ type: 'text' as const, text: `✗ Not saved. ${otherWorkspace}` }], isError: true };
        const filePath = target.path;
        const existing = readIntentMeta(filePath);
        // A file that cannot be read has no identity to compare, so the collision check below would
        // take it for an absent one and replace it.
        const unreadable = existing || overwrite ? null : intentFileProblem(filePath);
        if (unreadable) {
            return { isError: true, content: [{ type: 'text' as const, text: `✗ Not saved. ${filePath} exists but could not be read: ${unreadable}\n\n`
                + 'Fix that file, save to another path (pass `path`), or pass overwrite=true to replace it deliberately.' }] };
        }
        // A new change in a connected repository: the draft replaces the file as a different
        // intent, which is a create. The same intent still cannot be detached (new-proposal.ts).
        const newProposal = !changeRequest && startsNewProposal({ existing, incomingId: spec.id, overwrite, localDraft });
        if (localDraft && !newProposal && (existing?.specVersion || changeRequest)) {
            return { isError: true, content: [{ type: 'text', text: 'A local draft cannot detach a connected intent or apply a human request. Use the connected save.'
                + (existing?.specVersion && !changeRequest ? ` For a NEW change in this repository, pass overwrite: true with a spec that has no id: the connected file is retained in .pathmode/retired/ and its workspace record is untouched.` : '') }] };
        }
        const decision = decideSave({
            existing: newProposal ? null : existing,
            incomingId: spec.id,
            overwrite,
            mintId: () => randomUUID(),
        });
        // Only an update inherits anything from the file it replaces; a new proposal starts clean.
        const inherited = decision.action === 'update' ? existing : null;

        if (decision.action === 'refuse') {
            return {
                content: [{
                    type: 'text' as const,
                    text: [
                        `✗ Refusing to overwrite ${filePath}`,
                        '',
                        `It already holds a different intent (id: ${existing!.id ?? 'unknown'}, status: ${existing!.status}, version: ${existing!.version}), and this spec is "${decision.id}".`,
                        '',
                        'Save to another path (pass `path`), or pass overwrite=true to replace it deliberately.',
                    ].join('\n'),
                }],
            };
        }

        if (changeRequest && decision.action !== 'update') {
            return {
                content: [{
                    type: 'text' as const,
                    text: '✗ A change request can only be applied from the already-connected intent.md that carries its cloud identity and specVersion. Pull the intent first, then retry.',
                }],
                isError: true,
            };
        }

        const { id, version, status, created } = decision;
        // The preflight verdict travels with the file: stamped into frontmatter on every save,
        // recomputed from the spec alone (deterministic). A failing verdict never blocks the
        // save — the gate reports, the user decides.
        const previous = decision.action === 'update' && existsSync(filePath) ? readFileSync(filePath) : null;
        if (previous && !isUtf8(previous)) {
            return { isError: true, content: [{ type: 'text' as const, text: `✗ Not saved. ${filePath} was left alone, because ${NOT_UTF8}` }] };
        }
        // A part this save leaves out stays as the file has it. The workspace does the same, and a local
        // save used to delete it without a word (review of 2026-12-24).
        const leftOut: string[] = [];
        if (saveLocally && previous) {
            const held = localIntentAsSpecInput(parseIntentMarkdown(previous.toString('utf8')));
            const empty = (value: unknown): boolean => value == null || value === ''
                || (typeof value === 'object' && Object.values(value as object).every(empty));
            for (const [part, label] of OPTIONAL_PARTS) {
                if (spec[part] !== undefined || empty(held[part])) continue;
                spec = { ...spec, [part]: held[part] };
                leftOut.push(label);
            }
        }
        const fields = toIntentFields(spec);
        // Choices are human judgments, never supplied by the agent's save payload. Preserve
        // them on local rewrites; connected updates must refresh them before any mutation.
        if (decision.action === 'update') {
            fields.context = readIntentFile(filePath)?.context;
            if (!saveLocally) {
                try {
                    const record = await requireCloudClient().getIntent(id);
                    if (!record || typeof record !== 'object') throw new Error('Missing intent record');
                    fields.context = (record as { context?: IntentFields['context'] }).context;
                } catch {
                    return {
                        isError: true,
                        content: [{ type: 'text' as const, text: '✗ Not saved. Could not read the current product choices from the workspace. Retry when the record is available; missing decision state cannot authorize implementation. The file and workspace were left unchanged.' }],
                    };
                }
            }
        }
        if (resolvedChoiceContext) {
            if (!saveLocally || decision.action !== 'update') {
                return { isError: true, content: [{ type: 'text' as const, text: '✗ A product-choice answer can only be written to the existing local intent.md it answers.' }] };
            }
            fields.context = resolvedChoiceContext;
        }
        if (saveLocally && spec.productChoices !== undefined) {
            try {
                fields.context = { ...fields.context, briefChoices: mergeRepoChoiceProposals(fields.context, spec.productChoices, randomUUID, { exactDependencyAnswers: true }) };
            } catch (error) {
                return { isError: true, content: [{ type: 'text', text: `Not saved: ${error instanceof Error ? error.message : 'Invalid product choices'}` }] };
            }
        }
        // Omitted decisions are unchanged, in both modes, as they are in the workspace. A decision can
        // be judgment the agent never authored (a PM's choice answer writes one), so a save that
        // simply did not mention the log must not delete it. Supplied decisions, locally, ARE the log:
        // the file is the authority there, and `[]` clears it. Connected, the file is rewritten from
        // the workspace log instead (see writeSpecFile), because that log only grows through this tool.
        if (spec.decisions === undefined && decision.action === 'update') {
            fields.decisions = readIntentFile(filePath)?.decisions;
        }
        // Connected, the workspace holds the recipes and keeps one a save leaves out.
        let lostMeasurements: string[] = [];
        let unreadableRecipes = 0;
        if (saveLocally && decision.action === 'update') {
            const kept = keepMeasurements(fields.outcomes as never, readIntentFile(filePath)?.outcomes ?? []);
            fields.outcomes = kept.outcomes as IntentFields['outcomes'];
            lostMeasurements = kept.lost;
            unreadableRecipes = existsSync(filePath) ? unreadableMeasurements(readFileSync(filePath, 'utf-8')) : 0;
        }
        let verdict = computeReadinessVerdict(fields);

        // The push and the file write are one ordered unit; see push-spec.ts for why the write
        // cannot wait for the enrichment legs.
        let canonicalId = id;
        let specVersion: string | undefined;
        let sourceUrl: string | undefined;
        let didNotTravel: string[] = [];
        let guestMessages: string[] = [];
        let rebaseNotice: string | undefined;
        let settleNotice: string | undefined;
        let hostedContext: unknown;
        let keptDecisions: string[] = [];
        let keptAuthorContent: string[] = [];
        let droppedAuthorContent: string[] = [];
        let lostText: { heading: string; text: string[] }[] = [];
        let keptFrontmatter: string[] = [];
        let unlinkedEvidence: string[] = [];
        const removedFrontmatter = new Set<string>();
        let quietlyRemoved: RemovedText[] = [];
        let ticksCleared = false;
        let backup: string | undefined;
        let wrote = false;

        const writeSpecFile = (opts: { canonicalIntent?: Record<string, unknown>; canonicalId: string; specVersion?: string; sourceUrl?: string; origin?: string | null; authorization?: string | null; authorizationNote?: string | null; decisions?: PushDecision[]; repoBodyRevision?: string | null }) => {
            if (opts.canonicalIntent) {
                const canonical = opts.canonicalIntent;
                for (const key of ['title', 'objective', 'currentState', 'outcomes', 'constraints', 'healthMetrics', 'scope', 'edgeCases', 'decisions', 'verification', 'context'] as const) {
                    if (key in canonical) (fields as unknown as Record<string, unknown>)[key] = canonical[key];
                }
            }
            // The workspace log this save leaves behind, including what it is about to record. A
            // hosted decision the supplied list left out is still in the record, so it stays here too.
            if (opts.decisions) fields.decisions = opts.decisions;
            const connected = !saveLocally;
            const input: RenderIntentFileInput = {
                fields,
                id: opts.canonicalId,
                version, status, created,
                specVersion: opts.specVersion,
                source: opts.sourceUrl,
                // The gate is carried, never inferred. Two sources, and the order matters:
                //
                //   - CLOUD: whatever identity just settled to. A v1 create is stamped
                //     origin='agent' + pending by the API, so a create that took the file's
                //     value (there is none) wrote an UNGATED file for a spec the workspace
                //     considers unauthorized. The server is the authority in this mode; it
                //     also means a human authorizing in the workspace clears the local banner
                //     on the next save instead of leaving a stale one.
                //   - LOCAL: the file being replaced, and only on an update. Without it, an
                //     agent editing a pending proposal cleared its own gate.
                //
                // The note follows the same rule, and the distinction that makes it work is
                // `undefined` (the server did not speak) versus `null` (the server says there
                // is none now). `??` would collapse the two and keep showing a rejection note
                // after the reviewer authorized the spec, or after they rewrote the note.
                origin: opts.origin !== undefined ? opts.origin : (decision.action === 'update' ? existing?.origin : undefined),
                authorization: opts.authorization !== undefined ? opts.authorization : (decision.action === 'update' ? existing?.authorization : undefined),
                authorizationNote: opts.authorizationNote !== undefined ? opts.authorizationNote : inherited?.authorizationNote,
                // Connected writes record what they synced (revision-sync.ts): the revision the
                // server reported and a fingerprint of the body written, so a later pull can tell
                // a local edit from a file that is merely behind. Keyless files carry neither.
                repoBodyRevision: connected ? opts.repoBodyRevision : undefined,
                stampSyncedBody: connected,
                keepAuthorFrontmatter: !connected,
                previous: decision.action === 'update' && existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null,
            };
            const rendered = renderIntentFile(input);
            // Only the first write of a save replaces what the person had.
            if (!wrote && input.previous) {
                const quiet = quietLosses(input, localAsFields);
                ticksCleared = quiet.ticks;
                const named = new Set([...rendered.lost.map(({ heading }) => heading), ...rendered.dropped]);
                quietlyRemoved = quiet.removed.filter(({ section }) => !named.has(section)).map(({ section, lines }) => ({
                    section, lines: lines.filter(text => section !== 'Frontmatter' || !rendered.removedFrontmatter.some(key => text === key || text.startsWith(`${key.split(',')[0]}:`))),
                })).filter(({ section, lines }) => section !== 'Frontmatter' || lines.length);
            }
            verdict = rendered.verdict;
            keptAuthorContent = rendered.kept;
            droppedAuthorContent = rendered.dropped;
            lostText = rendered.lost;
            keptFrontmatter = rendered.keptFrontmatter;
            unlinkedEvidence = rendered.unlinkedEvidence;
            rendered.removedFrontmatter.forEach(key => removedFrontmatter.add(key));
            try {
                if (wrote || retiredPath) replaceFile(filePath, rendered.content, { root: target.root });
                else {
                    const result = replaceWithBackup(filePath, rendered.content, target.root, { whole: decision.action !== 'update' });
                    if (!result.ok) throw new Error(result.reason);
                    backup = result.backup;
                }
                wrote = true;
            } catch (error) {
                if (!connected) throw error;
                throw new Error(`The workspace saved this spec, but ${filePath} was not updated: ${error instanceof Error ? error.message : String(error)} `
                    + `Fix the cause, then run "${PULL_CMD}" to bring the file up to date.`);
            }
        };

        // The connected file is kept before it is replaced, cloud identity included; a copy that
        // cannot be written refuses the save rather than lose the previous intent.
        let retiredPath: string | undefined;
        if (newProposal && existing) {
            try {
                retiredPath = retirePreviousIntent(filePath, existing);
            } catch (error) {
                return { isError: true, content: [{ type: 'text' as const, text: `✗ Not saved. ${error instanceof Error ? error.message : String(error)} ${filePath} was left alone.` }] };
            }
        }
        if (saveLocally) {
            writeSpecFile({ canonicalId: id });
        } else {
            const result = await pushSpec({
                client: requireCloudClient() as any,
                id,
                // Only an UPDATE may claim the previous record. On a create — including an
                // explicit overwrite of a different intent — passing the old specVersion sends
                // pushSpec down its updateIntent branch, which would rewrite the unrelated
                // workspace intent with this spec's content. The local decision says create; the
                // cloud call has to agree, or the two halves disagree about identity.
                existingSpecVersion: decision.action === 'update' ? existing?.specVersion : undefined,
                payload: {
                    ...(spec.productChoices !== undefined ? { productChoices: spec.productChoices } : {}),
                    title: spec.title,
                    objective: spec.objective,
                    ...(spec.currentState !== undefined ? { currentState: spec.currentState } : {}),
                    outcomes: spec.outcomes,
                    ...(spec.constraints ? { constraints: spec.constraints } : {}),
                    ...(spec.healthMetrics ? { healthMetrics: spec.healthMetrics } : {}),
                    ...(spec.edgeCases ? { edgeCases: spec.edgeCases } : {}),
                    ...(spec.verification ? { verification: spec.verification } : {}),
                    ...(spec.scope ? { scope: spec.scope } : {}),
                    ...(spec.productId ? { productId: spec.productId } : {}),
                },
                decisions: spec.decisions,
                implementationContext: spec.implementationContext,
                changeRequest: changeRequest?.id && changeRequest.baseRepoBodyRevision
                    ? { id: changeRequest.id, baseRepoBodyRevision: changeRequest.baseRepoBodyRevision }
                    : undefined,
                onIdentitySettled: writeSpecFile,
            });

            if (!result.ok) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: [
                            `✗ Not saved. The workspace refused the spec, so ${filePath} was left alone.`,
                            '',
                            result.error,
                            // The API's "adopt first" names the first-run repair; a connected file
                            // needs the one that keeps it (new-proposal.ts).
                            ...(result.code === 'REPO_ADOPTION_REQUIRED' && existing?.specVersion ? ['', newProposalRepair(existing)] : []),
                            ...(result.code === 'PRODUCT_REQUIRED' && result.products?.length
                                ? [
                                    '',
                                    `Ask the user which product this belongs to, then call ${retryTool} again with productId:`,
                                    ...result.products.map(p => `  - ${p.id}  ${p.name}${p.isExample ? '  (example product)' : ''}`),
                                    'Do not guess: the product decides which repository merge verification applies to.',
                                ]
                                : []),
                            '',
                            'Writing the file anyway would leave it disagreeing with the record, invisibly.',
                        ].join('\n'),
                    }],
                    isError: true,
                };
            }

            canonicalId = result.canonicalId;
            specVersion = result.specVersion;
            sourceUrl = result.sourceUrl;
            didNotTravel = result.didNotTravel;
            guestMessages = guestResultLines(result);
            // Say so when the file holds decisions the agent left out, rather than let it believe the
            // list it sent is the log. Only a supplied list can differ; omission is the no-op case.
            if (spec.decisions) {
                const sent = new Set(spec.decisions.map(decisionKey));
                keptDecisions = (fields.decisions ?? []).filter(d => !sent.has(decisionKey(d))).map(d => d.choice);
            }
            if (result.rebasedFromRepoBodyRevision) rebaseNotice = `Choice request from ${result.rebasedFromRepoBodyRevision} applied against ${result.appliedFromRepoBodyRevision}; the target and its prerequisites were unchanged. Review and authorize the resulting revision separately.`;

            // The file is the projection of the record, so a connected save ends with intent.md
            // matching the settled workspace body (rehearsal run 3, finding F5). The file was written
            // from what this save sent; the workspace can keep what a save leaves out (a verification
            // with no checks list keeps the stored checks) or normalize it, and the file then disagreed
            // with the record while the save reported success. The same guarded writer as `pull`
            // brings it level and stamps the revision the workspace settled on after every leg.
            // Skipped when a leg did not travel: the file then keeps what was sent, so saving again
            // retries it (push-spec.ts).
            if (didNotTravel.length === 0) {
                const settled = await pullIntentFile({
                    file: filePath, label: basename(filePath), keepVersion: true, pullCommand: PULL_CMD,
                    apiUrl: requireCloudClient().apiUrl,
                    getIntent: async intentId => {
                        const hosted = await requireCloudClient().getIntent(intentId);
                        hostedContext = hosted.context;
                        return hosted;
                    },
                    // The save above kept the file it replaced. What this replaces is the save's own.
                }, { write: (file, content) => replaceFile(file, content, { root: target.root }) }).catch((error): PullResult => ({ kind: 'failed', line: error instanceof Error ? error.message : String(error) }));
                if (settled.kind === 'updated' || settled.kind === 'unchanged') {
                    const final = readIntentFile(filePath);
                    if (final) verdict = computeReadinessVerdict(final);
                    if (settled.kind === 'updated' && settled.changed.length) {
                        settleNotice = `The workspace body differs from what this save sent in: ${settled.changed.join(', ')}. `
                            + 'The workspace keeps a field a save leaves out rather than clearing it, and may normalize what it stores. '
                            + `${basename(filePath)} now matches the workspace body; read it again before your next edit.`;
                    }
                    if (settled.kind === 'updated' && settled.replacedConfirmations?.length) {
                        settleNotice = [settleNotice, `The workspace does not hold the file's confirmation of ${settled.replacedConfirmations.join(' and ')}, so it was removed. `
                            + 'Record it again with confirm_intent_dimension if it still applies.'].filter(Boolean).join(' ');
                    }
                } else {
                    settleNotice = `${basename(filePath)} was written from this save but could not be confirmed against the workspace body: ${settled.line}`;
                }
            }
        }

        const action = decision.action === 'update' ? `Updated intent spec (v${version})` : 'Saved intent spec';
        const readinessNote = verdict.executionReady ? [] : [formatReadinessVerdict(verdict, spec.title), ''];
        const hasOpenChoices = Boolean(verdict.openProductChoices?.length);
        // Keyless only: who decides the open choices, asked once per draft (handoff-asked.ts). The
        // connected session already has its own offer below, so it never gets this one.
        const openChoices = verdict.openProductChoices ?? [];
        const askOwnership = isLocalMode && hasOpenChoices && shouldAskOwnership(filePath, canonicalId, openChoices);
        // adopt runs from the repository written to: the launch directory, or the one named with repoRoot.
        const writeRoot = realOrResolved(target.root);
        if (askOwnership) recordOwnershipAsked(filePath, canonicalId, openChoices, writeRoot);
        const draftRel = relative(writeRoot, realOrResolved(filePath));
        const fileArg = `--file=${draftRel && !draftRel.startsWith('..') && !isAbsolute(draftRel) ? draftRel : basename(filePath)}`;
        const ownershipOffer = askOwnership
            ? [localHandoffOffer({ adoptCommand: `${cliCommand('adopt', process.argv)} ${shellArg(fileArg)} --handoff` })]
            : [];
        // Keyless only: a workspace carries its own approved decisions. The save has already
        // happened, so this never fails it, and every change to the file is named in the reply.
        const decisionsNote = isLocalMode ? decisionsFileNote(refreshDecisionsFile(writeRoot)) : [];
        return {
            content: [{
                type: 'text' as const,
                text: [
                // First: who decides these is the only thing here nothing else will say, and an
                // agent may read just the start of a long reply (server-instructions.ts). The
                // verdict below is repeated by the next call.
                ...(ownershipOffer.length ? [...ownershipOffer, ''] : []),
                ...(hasOpenChoices ? readinessNote : []),
                `✓ ${action} at ${filePath}`,
                `REQUIRED NEXT TOOL: check_intent_readiness({ path: ${JSON.stringify(filePath)} }). Call it now, before further edits or a final summary; this save response does not replace it.`,
                `  id: ${canonicalId} · status: ${status} · readiness: ${formatReadinessFrontmatter(verdict)}`,
                ...decisionsNote,
                ...(localDraft ? [
                    ...(retiredPath && existing ? [retainedLine(retiredPath, existing, filePath)] : []),
                    // The offer comes before the mechanics: the person who ran the agent may not be
                    // the one who decides these, and nothing else asks (server-instructions.ts).
                    ...(hasOpenChoices && !isLocalMode ? [reviewHandoffOffer({})] : []),
                    'Local draft only; no hosted intent was created. When you are ready for team review, ask your agent to run `npx @pathmode/mcp-server@latest adopt` from this repository. '
                    + 'It prints a link and a code; give both to the person for browser approval. If it reports AUTHORIZATION_PENDING, stop and rerun the same command after approval. '
                    + 'No spec is uploaded before approval. Adoption carries this draft and its open choices into the workspace, and refuses locally answered ones.',
                    'Retain the verbatim original request in a separate file alongside intent.md before reporting this draft; conversation history alone is not retention. Preserve any existing request file.',
                ] : []),
                ...(sourceUrl ? [`  synced to ${sourceUrl}`] : []),
                // A connected save with open choices is where the operator learns that someone
                // else may decide them, so the offer rides with the link they would pass on.
                // Not while applying a reviewer's request: by then someone is already deciding.
                ...(sourceUrl && hasOpenChoices && !changeRequest ? ['', reviewHandoffOffer({ link: sourceUrl, context: hostedContext })] : []),
                ...(rebaseNotice ? [rebaseNotice] : []),
                ...(settleNotice ? ['', settleNotice] : []),
                ...guestMessages,
                ...(didNotTravel.length
                    ? ['', 'Saved, but these did NOT reach the workspace:', ...didNotTravel.map(x => `  - ${x}`)]
                    : []),
                ...(keptDecisions.length
                    ? ['', 'Kept workspace decisions this save did not list (a connected save only adds decisions; removing one takes a reviewer\'s decisions change request):', ...keptDecisions.map(x => `  - ${x.slice(0, 80)}`)]
                    : []),
                ...(keptAuthorContent.length
                    ? ['', 'Kept from the file, unchanged, because no spec field holds it:', ...keptAuthorContent.map(x => `  - ${x.slice(0, 80)}`)]
                    : []),
                ...(droppedAuthorContent.some(x => x !== 'Scope')
                    ? ['', 'Removed from the file, because this save left empty the field it would now be read as:', ...droppedAuthorContent.filter(x => x !== 'Scope').map(x => `  - ## ${x.slice(0, 80)}`)]
                    : []),
                ...(droppedAuthorContent.includes('Scope')
                    ? ['', 'Removed the previous `## Scope` section, which was not in effect: the frontmatter `scope` was. If the section held a limit you meant, add it to the scope.']
                    : []),
                ...(lostText.length
                    ? ['', `Removed from the file, because no spec field holds it${saveLocally ? ' and this save rewrote its section' : ''}. If any of it is part of the spec, add it to its field:`,
                        ...listRemoved(lostText.flatMap(({ heading, text }) => text.map(x => `## ${heading}: ${x}`)))]
                    : []),
                ...(quietlyRemoved.length
                    ? ['', 'Also no longer in the file:', ...listRemoved(quietlyRemoved.flatMap(({ section, lines }) => (lines.length ? lines.map(x => `${sectionLabel(section)}: ${x}`) : [`${sectionLabel(section)} (heading)`])))]
                    : []),
                ...(ticksCleared ? ['', 'Ticked checkboxes were cleared. The spec has no field for them.'] : []),
                ...(leftOut.length
                    ? ['', `Kept as the file had them, because this save left them out: ${leftOut.join(', ')}. To remove one, send it empty.`]
                    : []),
                ...(lostMeasurements.length
                    ? ['', 'Measurement recipes removed, because no outcome has this text any more. Send the recipe with the reworded outcome to keep it:', ...lostMeasurements.map(x => `  - ${x.slice(0, 80)}`)]
                    : []),
                ...(unreadableRecipes
                    ? ['', `${unreadableRecipes} measurement ${unreadableRecipes === 1 ? 'recipe' : 'recipes'} in the previous file could not be read, so this save removed ${unreadableRecipes === 1 ? 'it' : 'them'}. Send a complete recipe with its outcome to record it again.`]
                    : []),
                ...(keptFrontmatter.length
                    ? ['', 'Frontmatter kept from the file:', ...keptFrontmatter.map(x => `  - ${JSON.stringify(x.slice(0, 80))}`)]
                    : []),
                ...(unlinkedEvidence.length
                    ? ['', 'Evidence kept, but its link to an item was removed, because no single item has the text it pointed at any more. Ask the person which item it supports before linking it again:', ...unlinkedEvidence.map(x => `  - ${x}`)]
                    : []),
                ...(removedFrontmatter.size
                    ? ['', saveLocally
                        ? 'Frontmatter removed, because the new file has no place for it or it would contradict what this save wrote:'
                        : 'Frontmatter removed, because the workspace record does not hold it:',
                    ...[...removedFrontmatter].map(x => `  - ${JSON.stringify(x.slice(0, 80))}`)]
                    : []),
                ...(backup ? ['', `The previous ${basename(filePath)} is saved at ${backup}.`] : []),
                '',
                ...(!hasOpenChoices ? readinessNote : []),
                // Offer adoption when ready for team review. Local drafts already carry the command above.
                ...(!localDraft && ownershipOffer.length ? ['', ...ownershipOffer] : []),
                ...(isLocalMode && !localDraft
                    ? ['', 'When you are ready for team review, ask your agent to run `npx @pathmode/mcp-server@latest adopt` from this repository. It prints a link and code for browser approval; no spec is uploaded before approval.']
                    : []),
            ].join('\n'),
            }],
        };
    }
}

server.registerTool(
    'intent_import',
    {
        description: 'Adopt an existing OpenSpec change as the Pathmode intent record. Reads the change folder exactly as the preflight does (proposal.md, spec deltas, design non-goals, verification in tasks.md) and saves it as intent.md — with a workspace key, also as a workspace intent. The change folder is NEVER modified, and field text travels verbatim, so never retype fields from the change yourself. After importing, resolve any unconfirmed dimensions with confirm_intent_dimension.',
        inputSchema: {
            path: z.string().optional().describe('OpenSpec change directory, e.g. openspec/changes/add-export. When omitted the repo is scanned: exactly one active change imports directly; several returns the list to pick from.'),
            intentPath: z.string().optional().describe('Where the intent file is written. Defaults to the repository intent file (intent.md at the root, else the single intent/**/intent.md), and import never replaces one that exists.'),
            overwrite: z.boolean().optional().describe('Replace the intent file even when it already holds a DIFFERENT intent. Default false — refused instead.'),
            productId: z.string().optional().describe('Cloud mode: the product this intent belongs to, when the workspace asks for one.'),
        },
    },
    async ({ path, intentPath, overwrite, productId }) => withIntentFileLock(async () => {
        let ref: OpenSpecChangeRef;
        if (path) {
            const dir = resolveWithinProject(path);
            if (!existsSync(dir)) {
                return { content: [{ type: 'text' as const, text: `✗ Nothing at ${path}. Pass the change directory, e.g. openspec/changes/<change-id>.` }] };
            }
            ref = { id: basename(dir), dir };
        } else {
            const ctx = detectOpenSpec(process.cwd());
            if (!ctx || ctx.changes.length === 0) {
                const resolution = resolveOpenSpecSubject(ctx);
                return {
                    content: [{
                        type: 'text' as const,
                        text: resolution.kind === 'message'
                            ? `✗ ${resolution.text}`
                            : '✗ No OpenSpec project detected here. Pass the change directory as path, e.g. openspec/changes/<change-id>.',
                    }],
                };
            }
            if (ctx.changes.length > 1) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: `✗ This repo has ${ctx.changes.length} OpenSpec changes: ${ctx.changes.map(c => c.id).join(', ')}. Ask which one to import, then pass it as path.`,
                    }],
                };
            }
            ref = ctx.changes[0];
        }

        /**
         * Import NEVER updates an existing intent. intent_save treats a spec without an id as
         * "the same intent, bump the version", which is right for an agent iterating on its own
         * spec and wrong here: an import cannot know that whatever intent.md already holds
         * corresponds to this change, and the first smoke run of this tool proved the failure
         * mode by silently morphing an unrelated v3 intent into the imported change.
         */
        const writeTarget = await resolveWriteTarget(intentPath, undefined, false);
        if ('error' in writeTarget) return { content: [{ type: 'text' as const, text: writeTarget.error }] };
        const targetAbs = writeTarget.path;
        const targetRel = relative(process.cwd(), targetAbs);
        if (existsSync(targetAbs) && !overwrite) {
            const existingMeta = readIntentMeta(targetAbs);
            return {
                content: [{
                    type: 'text' as const,
                    text: [
                        `✗ ${targetRel} already holds an intent${existingMeta?.id ? ` (id: ${existingMeta.id}, version: ${existingMeta.version})` : ''}.`,
                        'Import never updates an existing intent: it cannot know that file corresponds to this change.',
                        'Write the import elsewhere (pass intentPath), or pass overwrite:true to replace it deliberately.',
                    ].join('\n'),
                }],
            };
        }

        const imported = importOpenSpecChange(ref);
        if (!imported.hasContent) {
            return {
                content: [{
                    type: 'text' as const,
                    // The adapter's own reason wins when it has one: a change whose intent.md is
                    // unreadable must not be described as having no proposal content, which
                    // points the author at files that were never the problem.
                    text: imported.error
                        ? `✗ ${imported.error}`
                        : `✗ OpenSpec change "${ref.id}" has no readable proposal, design, or spec content — there is no judgment to import. Describe the change in conversation and save it with intent_save instead.`,
                }],
            };
        }

        /**
         * Import always mints a NEW identity. decideSave treats a spec with no id as "the same
         * intent, bump the version", so without this an overwrite would hand the imported change
         * the previous intent's id, version, and status — the silent morph the refusal above
         * blocks on the non-overwrite path, still reachable through the flag.
         *
         * Consequence, stated because it is a real trade: re-importing the same change produces a
         * new intent rather than a new version of the old one. We cannot prove that an existing
         * intent.md corresponds to this change, and inventing that continuity is the more
         * expensive mistake.
         */
        const saved = await performIntentSave(
            { ...imported.fields, id: randomUUID(), ...(productId ? { productId } : {}) } as IntentSpecInput,
            targetAbs,
            overwrite,
            'intent_import',
        );

        // A refusal or workspace error from the save layer stands on its own; wrapping it in an
        // import banner would put a checkmark above a failure.
        const savedText = saved.content[0]?.text ?? '';
        if (saved.isError || savedText.startsWith('✗')) return saved;

        return {
            content: [{
                type: 'text' as const,
                text: [
                    `✓ Imported OpenSpec change "${ref.id}" — the change folder was not modified.`,
                    ...imported.notes.map(n => `  · ${n}`),
                    '',
                    savedText,
                ].join('\n'),
            }],
        };
    })
);

/**
 * Confirm or waive a readiness dimension the deterministic gate could not confirm on its own.
 *
 * M1 (a confirmation must not be minted in the write that authored the field) is enforced by the
 * TOOL BOUNDARY, not by tracking state: `intent_save` has no `confirmations` parameter, so the
 * only way a confirmation exists is a separate call against a file a previous write produced.
 * Keep it that way. Adding confirmations to intent_save would let an agent author a field and
 * vouch for it in one breath, which is the rubber stamp this whole mechanism exists to price.
 *
 * The tool stamps `by: agent` for a confirmation and never accepts a `by` parameter. A waiver is
 * a human decision (contract amendment A) and requires `humanApproved`, which the agent may only
 * set after the user has actually said so. That is forgeable, and so is every other byte of a
 * local file; what it buys is that the shortcut is not an official one-call path to a green gate.
 */
server.registerTool(
    'confirm_intent_dimension',
    {
        title: 'Confirm or waive a readiness dimension',
        description:
            'Resolve an "unconfirmed" readiness dimension, in a local intent.md or in a connected workspace. Use this when check_intent_readiness reports that it READ your objective or outcomes but could not confirm them: the gate matches a fixed English and Finnish vocabulary and misses valid phrasing, including other languages. ' +
            'confirm: state who is affected and what goes wrong for them, in your own words, and the dimension passes. ' +
            'waive: mark the dimension as not applicable to this change (a pure refactor has no product outcome). A waiver is a HUMAN decision, so set humanApproved only after the user has explicitly agreed. Waivers are local-mode only: a workspace will not accept one over an API key, which authenticates as a machine. ' +
            'The confirmation is bound to the exact text it was made against and dies automatically if that text is edited. You cannot confirm a dimension the gate read nothing for; write the field first, save, then confirm.',
        inputSchema: {
            dimension: z.enum(['objective', 'outcomes']).describe('Only these two are confirmable. Title and verification are never waivable.'),
            action: z.enum(['confirm', 'waive']).describe('confirm: vouch that the text names what the gate could not find. waive: this dimension does not apply to this change.'),
            actor: z.string().optional().describe('confirm + objective: who is affected, in your words.'),
            problem: z.string().optional().describe('confirm + objective: what goes wrong for them today.'),
            outcome: z.string().optional().describe('confirm + outcomes: the observable change.'),
            observable: z.string().optional().describe('confirm + outcomes: how you would see it.'),
            reason: z.string().optional().describe('waive: why this dimension does not apply.'),
            humanApproved: z.boolean().optional().describe('waive only. Set ONLY after the user has explicitly approved the waiver. Recorded as a human decision that this environment cannot verify.'),
            path: z.string().optional().describe('Local mode, or with repoRoot: path to the intent file. Defaults to the one check_intent_readiness reads: intent.md at the root, else the single intent/**/intent.md.'),
            repoRoot: z.string().optional().describe('Absolute path of the Git repository you are working in. Pass the same one as to check_intent_readiness when your MCP client declares no workspace roots, or this server was started elsewhere. Only a file named intent.md is written there.'),
            intentId: z.string().optional().describe('Cloud mode: confirm on a specific saved intent. Defaults to the intent in repoRoot when you pass one, else the current intent.'),
        },
    },
    async ({ dimension, action, actor, problem, outcome, observable, reason, humanApproved, path, repoRoot, intentId }) => withIntentFileLock(async () => {
        /**
         * Local and cloud differ ONLY in where the spec is read from and where the record is
         * written. Everything between — which states are confirmable, what a record must name,
         * how it is anchored — is computed once, so the two modes cannot drift into disagreeing
         * about what a confirmation means.
         */
        // Connected, the file matters only when the agent named its repository, so only then, or in
        // local mode, does an unusable target refuse.
        const target = await resolveWriteTarget(path, repoRoot);
        if ('error' in target && (isLocalMode || repoRoot !== undefined)) return { content: [{ type: 'text' as const, text: target.error }], isError: true };
        const filePath = 'error' in target ? resolve(process.cwd(), INTENT_FILE_NAME) : target.path;
        let existing: { confirmations: { dimension?: string }[] } & Record<string, unknown>;
        let cloudTargetId: string | undefined;

        if (isLocalMode) {
            const fromFile = readIntentFile(filePath);
            if (!fromFile) {
                return { content: [{ type: 'text' as const, text: `✗ No intent file at ${filePath}. Save one with intent_save first, then confirm.` }] };
            }
            existing = fromFile as never;
        } else {
            const cloud = requireCloudClient();
            let wantedId = intentId;
            if (repoRoot !== undefined && 'path' in target) {
                // The named repository's own intent, never the workspace's current one (S1-16).
                const refuse = (why: string) => ({ content: [{ type: 'text' as const, text: `✗ Not confirmed. ${why}` }], isError: true });
                const otherWorkspace = await otherWorkspaceBlocker(target.root, cloud);
                if (otherWorkspace) return refuse(otherWorkspace);
                const fileId = readIntentMeta(filePath)?.id;
                if (!fileId && !intentId) {
                    return refuse(`${existsSync(filePath) ? `${filePath} has no id` : `There is no intent file at ${filePath}`}, so nothing says which workspace intent to confirm. Save it with intent_save first, or pass intentId.`);
                }
                if (fileId && intentId && fileId !== intentId) {
                    return refuse(`intentId is ${intentId}, but ${filePath} holds ${fileId}. Pass only the one you mean.`);
                }
                wantedId = intentId ?? fileId!;
            }
            // Re-read the FULL record. The list projection is a different shape, and grading a
            // listed row is how the cloud preflight could never pass (mcp-server 1.14.1).
            const listed = wantedId ? undefined : pickCurrentIntent(await cloud.listIntents());
            cloudTargetId = wantedId || (listed as { id?: string } | undefined)?.id;
            const record = cloudTargetId
                ? await cloud.getIntent(cloudTargetId).catch(() => undefined)
                : undefined;
            if (!record) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: wantedId
                            ? `✗ No intent with id "${wantedId}" in this workspace.`
                            : '✗ No intents found in this workspace. Create one first, then confirm.',
                    }],
                    ...(repoRoot !== undefined ? { isError: true } : {}),
                };
            }
            existing = { ...record, confirmations: (record.confirmations ?? []) as { dimension?: string }[] } as never;
        }

        /**
         * A waiver is a human decision (amendment A), and in cloud mode this process holds an API
         * KEY. The API refuses `by: 'human'` from a key precisely so an agent cannot mint the
         * strongest-looking record there is, and a cloud record renders as `authenticated`, so a
         * forged one would carry weight a local file's never does. Refuse here with the reason
         * rather than letting the agent discover it as a 422 it cannot act on.
         */
        if (!isLocalMode && action === 'waive') {
            return {
                content: [{
                    type: 'text' as const,
                    text: `✗ A waiver cannot be recorded through an API key. It is a human decision, and this connection authenticates as a machine, so the workspace will not accept one from it. Confirm ${dimension} instead if the text is there, or waive it from the spec in Pathmode.`,
                }],
            };
        }

        const verdict = computeReadinessVerdict({ ...existing, confirmations: existing.confirmations } as never);
        const state = verdict.detail[dimension]?.state;

        if (state === 'pass') {
            return { content: [{ type: 'text' as const, text: `· ${dimension} already passes on its own. Nothing to confirm.` }] };
        }
        if (action === 'confirm' && state === 'absent') {
            return { content: [{ type: 'text' as const, text: `✗ Cannot confirm ${dimension}: the reader found nothing there. Write the field, save with intent_save, then confirm. If it genuinely does not apply to this change, waive it instead.` }] };
        }
        if (action === 'waive' && !humanApproved) {
            return { content: [{ type: 'text' as const, text: `✗ A waiver is a human decision. Ask the user whether ${dimension} genuinely does not apply to this change, and call again with humanApproved once they have said so.` }] };
        }
        if (action === 'confirm') {
            const missing = dimension === 'objective'
                ? (!actor?.trim() || !problem?.trim()) && 'actor and problem'
                : (!outcome?.trim() || !observable?.trim()) && 'outcome and observable';
            if (missing) return { content: [{ type: 'text' as const, text: `✗ A confirmation must name the ${missing}. A bare yes is not a confirmation.` }] };
        }
        if (action === 'waive' && !reason?.trim()) {
            return { content: [{ type: 'text' as const, text: '✗ A waiver must carry a reason.' }] };
        }

        // Anchor to exactly what the gate read for this dimension, so an edit invalidates it.
        const anchor = fieldDigest(verdict.detail[dimension]?.extracted ?? '');
        const record = action === 'waive'
            ? { dimension, kind: 'waived', by: 'human', reason: reason!.trim(), anchor }
            : {
                dimension, kind: 'confirmed', by: 'agent', anchor,
                ...(dimension === 'objective'
                    ? { actor: actor!.trim(), problem: problem!.trim() }
                    : { outcome: outcome!.trim(), observable: observable!.trim() }),
            };

        /**
         * SPLICE, never regenerate. formatIntentMd round-trips through a lossy projection: it
         * would reset version and status to defaults, restamp created, and delete unknown
         * frontmatter keys and any section the reader has no field for. Recording a judgment
         * must not damage the document being judged.
         *
         * READ-MODIFY-WRITE GUARD. The earlier version built the replacement list from the parse
         * taken at the top of this handler and then spliced it into bytes re-read at write time.
         * Two agents confirming different dimensions concurrently would each write a list missing
         * the other's record, so the later writer silently deleted the earlier one. The list is
         * now rebuilt from the SAME bytes being spliced, and the file is re-read immediately
         * before writing: if it moved, we start over from the new bytes, once, then refuse.
         *
         * This narrows the window rather than closing it. There is no atomic
         * compare-and-swap on a plain file, and a lockfile is not worth the failure modes it
         * brings to a local dev tool. The remaining race needs a write landing inside the gap
         * between the final read and the write itself.
         */
        let kept: { dimension?: string }[];
        let where: string;

        if (!isLocalMode) {
            /**
             * Replace-all column, so the whole list is sent and the caller carries forward what it
             * read. Fenced on specVersion: a concurrent edit is a 409 rather than a silent
             * overwrite, which is the same lost-update shape the local splice guard exists for.
             *
             * The API independently re-checks the anchor against the stored text and refuses a
             * confirmation for a field the same request edits. This call sends no field edits at
             * all, so those checks should pass; if one fails, the spec moved under us and the
             * message says so rather than retrying into whatever is there now.
             */
            kept = existing.confirmations.filter(c => c.dimension !== dimension);
            const cloud = requireCloudClient();
            try {
                await cloud.updateIntent(cloudTargetId!, {
                    confirmations: [...kept, record] as Record<string, unknown>[],
                    ...(typeof existing.specVersion === 'string' ? { expectedVersion: existing.specVersion } : {}),
                });
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                return {
                    content: [{
                        type: 'text' as const,
                        text: /409|conflict|changed/i.test(msg)
                            ? `✗ The intent changed while this confirmation was being written. Re-read it and confirm against the current text.`
                            : `✗ Could not record the confirmation: ${msg}`,
                    }],
                };
            }
            where = `intent ${cloudTargetId}`;
        } else {
            const writeResult = writeConfirmationRecord({
                read: () => readFileSync(filePath, 'utf-8'),
                write: (content) => { writeBackedUp(filePath, content, 'error' in target ? process.cwd() : target.root); },
                dimension,
                record: record as Record<string, unknown>,
                anchor,
                anchorOf: (bytes) => fieldDigest(
                    computeReadinessVerdict(parseIntentMarkdown(bytes, 'intent') as never).detail[dimension]?.extracted ?? '',
                ),
                confirmationsOf: (bytes) =>
                    (parseIntentMarkdown(bytes, 'intent').confirmations ?? []) as unknown as Record<string, unknown>[],
            });

            if (!writeResult.ok) {
                const why = {
                    DUPLICATE_SECTION: `${filePath} has more than one "## Confirmations" section. The reader takes the last and this writer replaces the first, so a record written now would be invisible. Merge them into one section, then confirm.`,
                    FIELD_CHANGED: `${dimension} in ${filePath} changed while this confirmation was being written. Re-read the file and confirm against the current text.`,
                    FILE_CHANGED: `${filePath} kept changing while this confirmation was being written. Nothing was saved. Retry, or check whether another agent is writing the same file.`,
                }[writeResult.code];
                return { content: [{ type: 'text' as const, text: `✗ ${why}` }] };
            }
            kept = writeResult.kept as { dimension?: string }[];
            where = filePath;
        }

        const after = computeReadinessVerdict({ ...existing, confirmations: [...kept, record] } as never);
        return {
            content: [{
                type: 'text' as const,
                text: [
                    `✓ ${dimension} ${action === 'waive' ? 'waived' : 'confirmed'} in ${where}`,
                    `REQUIRED NEXT TOOL: check_intent_readiness(${JSON.stringify(isLocalMode ? { path: filePath } : { intentId: cloudTargetId })}). Call it now, before further edits or a final summary; this confirmation response does not replace it.`,
                    `  ${after.detail[dimension]?.state === 'not_applicable' ? 'not applicable to this change' : 'confirmed against the current text'} · anchor ${anchor}`,
                    action === 'waive' ? '  Recorded as a human decision this environment cannot verify.' : '',
                    '',
                    formatReadinessVerdict(after),
                ].filter(Boolean).join('\n'),
            }],
        };
    })
);

localOnly.registerTool(
    'answer_product_choice',
    {
        title: 'Record an answer to a product choice',
        description:
            'Record a person\'s answer to one open product choice in the local intent.md, or take an answer back. Local mode only. ' +
            'Call it once per choice the person has explicitly answered, with their own words for THAT choice in answer, parents before the choices that depend on them. One message may answer several choices; each still gets its own call and its own quoted words. ' +
            'A blanket "go with the recommendations" is not an answer to any choice: ask about each one, recommendation first, and never offer to accept them all at once. Set humanApproved only after the person has answered the choice you are recording. ' +
            'The answer is written the way a workspace review writes one (the accepted claims enter the spec, a decision is logged), marked answered locally (unverified), and bound to the choice text: editing the choice afterwards reopens it. It is the local record of a conversation, not verified approval, and it does not authorize anything for a team. ' +
            'A choice whose kind is question has no recommendation: ask it as written, then use change with the person’s answer and the claims it adds. Do not invent explanation fields. Actions: use (accept the recommendation), change (a different answer: pass alternative), exclude (leave the behavior out, with a reason), defer (leave it open), delegate (the person leaves it to you; nothing is accepted), reopen (take a recorded answer back, removing what it added). ' +
            'change is also how a flagged outcome claim is corrected, since a saved choice cannot be edited: keep the person\'s answer as alternative.answer and give the measurable outcome in alternative.claims. ' +
            'You translate the answer into an observable claim without changing its meaning or inventing thresholds; never ask the person to supply measurable wording. If behavior is still missing, ask a concrete product question. After recording, rerun check_intent_readiness.',
        inputSchema: {
            choiceId: z.string().describe('The product choice id, as it appears in intent.md productChoices.'),
            action: z.enum(['use', 'change', 'exclude', 'defer', 'delegate', 'reopen']).describe('use: accept the recommendation. change: record the different answer in alternative. exclude: do not build this behavior. defer: leave it open. delegate: the person said in their own words that this choice is theirs to leave to you; never suggest it or use it on your own judgment that a question is a detail. reopen: take back a recorded answer.'),
            answer: z.string().trim().min(1).max(2000).optional().describe('The person\'s own words for this choice, quoted. Required for use, change, exclude and delegate.'),
            humanApproved: z.boolean().optional().describe('Set ONLY after the person has explicitly answered this choice. Required for use, change, exclude and delegate. Recorded as an answer this environment cannot verify.'),
            reason: z.string().trim().min(1).max(1000).optional().describe('Why, in the person\'s terms. Required for exclude and for changing a model proposal; optional for delegate and for a question with no recommendation.'),
            alternative: z.object({
                // Bounded as a stored choice is (repoChoiceAlternativeSchema); the core re-validates
                // with that schema and re-reads the result before anything is written.
                answer: z.string().trim().min(1).max(1000).describe('The answer the person chose instead of the recommendation.'),
                cost: z.string().trim().min(1).max(1000).optional().describe('What choosing it costs. Optional for a question with no recommendation.'),
                reopenTrigger: z.string().trim().min(1).max(1000).optional().describe('What would make this worth deciding again. Optional for a question with no recommendation.'),
                claims: z.array(z.object({
                    field: z.enum(['outcome', 'constraint', 'edgeCase']),
                    text: z.string().trim().min(1).max(1000),
                    scenario: z.string().trim().min(1).max(1000).optional(),
                })).min(1).max(8).describe('What this answer adds to the spec: outcomes, constraints, or edge cases (an edge case needs a scenario).'),
            }).optional().describe('change only.'),
            path: z.string().optional().describe('Path to the intent file. Defaults to the one check_intent_readiness reads: intent.md at the root, else the single intent/**/intent.md.'),
            repoRoot: z.string().optional().describe('Absolute path of the Git repository you are working in. Pass the same one as to check_intent_readiness when your MCP client declares no workspace roots, or this server was started elsewhere. Only a file named intent.md is written there.'),
        },
    },
    async ({ choiceId, action, answer, humanApproved, reason, alternative, path, repoRoot }) => withIntentFileLock(async () => {
        const target = await resolveWriteTarget(path, repoRoot);
        if ('error' in target) return { content: [{ type: 'text' as const, text: target.error }], isError: true };
        const intent = readIntentFile(target.path);
        if (!intent) return { content: [{ type: 'text' as const, text: `✗ No intent file at ${target.path}. Save one with intent_save first.` }] };
        if (readIntentMeta(target.path)?.specVersion) {
            return { content: [{ type: 'text' as const, text: '✗ This intent.md is connected to a workspace, so its product choices are answered in the workspace review by a signed-in person, not recorded here.' }] };
        }
        const result = answerLocalChoice(intent, { choiceId, action, answer, humanApproved, reason, alternative }, Date.now(), randomUUID);
        if (!result.ok) return { content: [{ type: 'text' as const, text: `✗ ${result.error}` }] };
        // Written through the one save path, so the version, confirmations, author content, and
        // readiness stamp are handled exactly as for any other save.
        const saved = await performIntentSave(
            localIntentAsSpecInput(result.intent), target.path, false, 'answer_product_choice', undefined, false, result.intent.context, repoRoot,
        );
        const savedText = saved.content[0]?.text ?? '';
        if (saved.isError || savedText.startsWith('✗')) return saved;
        return { content: [{ type: 'text' as const, text: [result.summary, '', savedText].join('\n') }] };
    })
);

/** A parsed intent.md as the save payload that would rewrite it. The inverse of the reader for
 * every field the file carries; intent_import hands its parsed fields to the save the same way. */
function localIntentAsSpecInput(intent: LocalIntent): IntentSpecInput {
    return {
        id: intent.id,
        title: intent.title,
        objective: intent.objective,
        ...(intent.currentState ? { currentState: intent.currentState } : {}),
        ...(intent.implementationContext ? { implementationContext: intent.implementationContext } : {}),
        outcomes: intent.outcomes,
        constraints: intent.constraints,
        edgeCases: intent.edgeCases,
        healthMetrics: intent.healthMetrics,
        ...(intent.scope ? { scope: intent.scope } : {}),
        verification: intent.verification,
        decisions: intent.decisions,
    } as unknown as IntentSpecInput;
}

server.registerTool(
    'intent_export',
    {
        description: 'Export an intent spec as .cursorrules, a CLAUDE.md or AGENTS.md section, a Claude Managed Agents Outcomes rubric, or an OpenSpec change folder. Use agents-md for Codex, Grok Build (formerly Cursor), and other AGENTS.md-aware agents. Use openspec to hand the intent to an OpenSpec workflow: it writes proposal.md, a spec delta, and the verification contract in tasks.md, placed where the preflight reader finds them, and never writes into an existing change.',
        inputSchema: {
            format: z.enum(['cursorrules', 'claude-md', 'agents-md', 'outcome-rubric', 'openspec']).describe('Export format'),
            spec: intentSpecObject,
            path: z.string().optional().describe('Output file path relative to the project root. Must stay inside the project (absolute paths and ".." are rejected). Defaults to .cursorrules, CLAUDE.md, AGENTS.md, or openspec/changes/<change-id>'),
        },
    },
    async ({ format, spec, path }) => {
        const fields = toIntentFields(spec);
        if (format === 'openspec') {
            const change = formatOpenSpecChange(fields);
            const baseRel = path || `openspec/changes/${change.changeId}`;
            const baseAbs = resolveWriteWithinProject(baseRel, 'folder');
            /**
             * Refuse, never merge. A change folder is authored territory: their workflow may have
             * tasks half-checked and specs mid-review, and "merge" here would mean guessing which
             * of two proposals is the real one. The refusal names the way out.
             */
            if (existsSync(baseAbs)) {
                return {
                    content: [{
                        type: 'text' as const,
                        text: `✗ ${baseRel} already exists. This tool never writes into an existing change. Pass a different path, or archive/remove the old change first.`,
                    }],
                };
            }
            for (const f of change.files) {
                const abs = join(baseAbs, f.path);
                mkdirSync(dirname(abs), { recursive: true });
                replaceFile(abs, f.content, { root: process.cwd() });
            }
            return {
                content: [{
                    type: 'text' as const,
                    text: [
                        `✓ Exported OpenSpec change "${change.changeId}" to ${baseRel}`,
                        ...change.files.map(f => `  ${f.path}`),
                        ...(change.uncoveredRequirements.length ? [
                            '',
                            `⚠ OpenSpec requires at least one scenario per requirement, and ${change.uncoveredRequirements.length} requirement(s) have none: ${change.uncoveredRequirements.join('; ')}.`,
                            '  Their validator will flag these. Add an edge case for each (scenario + expected behavior) rather than inventing one to satisfy the check.',
                        ] : []),
                        '',
                        'The change is readable by the OpenSpec workflow as-is. Verify the emit preserved the verdict:',
                        `  npx -y @pathmode/cli preflight ${shellArg(baseRel)}`,
                    ].join('\n'),
                }],
            };
        }
        if (format === 'cursorrules') {
            const content = formatCursorRules(fields);
            const filePath = resolveWriteWithinProject(path || '.cursorrules');
            const saved = writeBackedUp(filePath, content, process.cwd(), true);
            return {
                content: [{
                    type: 'text' as const,
                    text: `✓ Exported .cursorrules to ${filePath}\n\nGrok Build (formerly Cursor) and other AI agents will now see this intent as their implementation context.${saved}`,
                }],
            };
        } else if (format === 'outcome-rubric') {
            const content = formatOutcomeRubric(fields);
            const filePath = resolveWriteWithinProject(path || 'outcome-rubric.md');
            const saved = writeBackedUp(filePath, content, process.cwd(), true);
            return {
                content: [{
                    type: 'text' as const,
                    text: `✓ Exported Outcomes rubric to ${filePath}\n\nPaste the Writer Description into the \`description\` field and the Grader Rubric into the \`rubric\` field of a Managed Agents \`user.define_outcome\` event. Docs: https://platform.claude.com/docs/en/managed-agents/define-outcomes${saved}`,
                }],
            };
        } else {
            const section = formatClaudeMdSection(fields);
            const defaultFile = format === 'agents-md' ? 'AGENTS.md' : 'CLAUDE.md';
            const filePath = resolveWriteWithinProject(path || defaultFile);
            let existing = '';
            try { existing = readFileSync(filePath, 'utf-8'); } catch { /* file doesn't exist yet */ }
            const merged = mergePathmodeSection(existing, section);
            const saved = merged.action === 'unchanged' ? '' : writeBackedUp(filePath, merged.content, process.cwd());
            const audience = format === 'agents-md'
                ? 'Codex, Grok Build (formerly Cursor), and other AGENTS.md-aware agents'
                : 'Claude Code';
            return {
                content: [{
                    type: 'text' as const,
                    text: merged.action === 'unchanged'
                        ? `✓ ${filePath} already has this intent's context — no change.`
                        : `✓ Exported ${defaultFile} section to ${filePath}\n\n${audience} will now see this intent as context in every conversation.${saved}`,
                }],
            };
        }
    }
);

// ============================================================
// Resources
// ============================================================

server.resource(
    'intent://current',
    'intent://current',
    async (uri) => {
        if (isLocalMode) {
            const intents = await readWorkspaceLocalIntents(true);
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify(intents[0] || null, null, 2),
                }]
            };
        }

        try {
            const cloud = requireCloudClient();
            const intents = await cloud.listIntents('approved');
            const listed = intents[0] || (await cloud.listIntents())[0] || null;
            // List projection omits edge cases; this resource is read as the whole spec.
            const current = listed?.id ? await cloud.getIntent(listed.id).catch(() => listed) : listed;
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify(current, null, 2),
                }]
            };
        } catch {
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({ error: CLOUD_REQUIRED_MSG }),
                }]
            };
        }
    }
);

server.resource(
    'intent://graph',
    'intent://graph',
    async (uri) => {
        if (isLocalMode) {
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({ error: 'Graph not available in local mode' }),
                }]
            };
        }

        try {
            const intents = await requireCloudClient().listIntents();
            const graph = intents.map(i => ({
                id: i.id,
                title: i.title,
                status: i.status,
                relations: i.relations,
            }));

            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify(graph, null, 2),
                }]
            };
        } catch {
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({ error: CLOUD_REQUIRED_MSG }),
                }]
            };
        }
    }
);

server.resource(
    'intent://workspace-strategy',
    'intent://workspace-strategy',
    async (uri) => {
        if (isLocalMode) {
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({ error: 'Workspace strategy not available in local mode' }),
                }]
            };
        }

        try {
            const workspace =  await requireCloudClient().getWorkspace();
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({
                        name: workspace.name,
                        strategy: workspace.strategy,
                        constitutionRules: workspace.constitutionRules?.filter(r => r.isActive),
                    }, null, 2),
                }]
            };
        } catch {
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: 'application/json',
                    text: JSON.stringify({ error: 'Failed to fetch workspace strategy' }),
                }]
            };
        }
    }
);

// ============================================================
// Start
// ============================================================

async function main() {
    if (isCallCommand()) {
        const { text, failed } = await callTool(server, { version: SERVER_VERSION, connected: !isLocalMode });
        console.log(text);
        // Not process.exit: that can cut off long output, and the tool-call record still being sent.
        process.exitCode = failed ? 1 : 0;
        return;
    }

    const transport = new StdioServerTransport();

    // Tell Pathmode we launched. Hooked to oninitialized rather than placed after
    // connect() because the client's identity only exists once the MCP handshake has
    // completed — read it any earlier and getClientVersion() is undefined. Registered
    // before connect() so we cannot miss the callback. Fire-and-forget: this is the
    // only signal separating "installed but idle" from "never installed", but it must
    // never cost the user a working server. See PathmodeClient.handshake.
    server.server.oninitialized = () => {
        if (!client) return;
        const info = server.server.getClientVersion();
        void client.handshake({
            client: info?.name,
            clientVersion: info?.version,
            serverVersion: SERVER_VERSION,
        });
    };

    await server.connect(transport);
}

main().catch((error) => {
    console.error('Failed to start Pathmode MCP server:', error);
    process.exit(1);
});

} // end startMcpServer()
