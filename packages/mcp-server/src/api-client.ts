import type { RepoChoiceProposal } from '../../intentspec-format/repoChoices';
/**
 * Pathmode API Client for MCP Server
 * Replicates the CLI api-client for standalone packaging.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { loadProjectConnection } from './project-config';
import type { RefusalKind, ToolOutcome } from './tool-outcome';
import { clientHeaders, revisionCheckHeaders } from './client-identity';

const isDebug = process.env.PATHMODE_MCP_DEBUG === '1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One path segment from an id. Ids reach this client from intent.md frontmatter and tool arguments,
 * both attacker-influenced, and a raw `../` sent the bearer key to another same-origin path
 * (security audit 2026-11-13, M3). Every Pathmode record id is a UUID, so anything else is refused
 * before a request is made.
 */
export function pathId(value: string, label = 'intent id'): string {
    if (typeof value !== 'string' || !UUID_RE.test(value)) throw new Error(`Invalid ${label}: expected a UUID.`);
    return encodeURIComponent(value);
}

export interface PathmodeConfig {
    apiKey: string;
    apiUrl: string;
    workspaceId: string;
}

export interface ApiStructuredOutcome {
    id: string;
    text: string;
    priority?: 'must' | 'should' | 'could';
    measurement?: OutcomeMeasurementDefinition;
}

export interface OutcomeMeasurementDefinition {
    source: {
        provider: string;
        queryRef: { kind: string; id: string };
    };
    resultSelector?: string;
    expectation: {
        operator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq';
        target: number;
        unit?: string;
    };
    window: {
        kind: 'rolling' | 'fixed' | 'since_ship';
        duration?: string;
        start?: string;
        end?: string;
    };
}

export interface IntentDecision {
    id: string;
    choice: string;
    ruledOut?: string;
    reason: string;
    evidenceIds?: string[];
    resolvedAt: number;
}

export interface ApiIntent {
    id: string;
    /** Per-tier counts of the evidence this intent cites (server >= 1.24 API). Metadata only. */
    evidenceTiers?: { backing: number; unreviewed: number; assumption: number; excluded: number };
    /** Which side owns the spec body. Absent only when talking to an older server. */
    specAuthority?: 'cloud' | 'repo';
    /** Opaque semantic revision of the repository-owned body; never computed by the client. */
    repoBodyRevision?: string | null;
    /** Opaque content token. Store it, send it back as `expectedVersion`; never derive it here. */
    specVersion?: string;
    workspaceId: string;
    productId?: string;
    stageName?: string;
    status: string;
    version: number;
    objective: string;
    /** Author-written as-is behavior. Null when not described (net-new capability). */
    currentState?: string | null;
    problemSeverity?: string;
    title: string;
    outcomes: ApiStructuredOutcome[];
    healthMetrics: string[];
    scope?: { inScope?: string[]; outOfScope?: string[] };
    strategicAlignment?: string;
    alignmentNotes?: string;
    context: Record<string, any>;
    constraints: string[];
    verification: Record<string, any>;
    externalLinks: any[];
    evidenceAnchors: Record<string, string[]>;
    /** How the spec came to exist. A v1-API create is stamped 'agent' server-side. */
    origin?: string | null;
    /** Human verdict on an agent proposal. 'pending' until someone authorizes or rejects. */
    authorization?: 'pending' | 'authorized' | 'rejected' | null;
    /** The reviewer's note. Null means there is none NOW, which is not the same as unknown. */
    authorizationNote?: string | null;
    /** Exact repoBodyRevision judged by the current verdict, when one is live. */
    authorizedRepoBodyRevision?: string | null;
    /** Readiness confirmations and waivers. Present since mcp-server 1.16.0 / the confirmations column. */
    confirmations?: Record<string, unknown>[];
    decisions?: IntentDecision[];
    implementationContext?: {
        relevantAreas: { path: string; reason: string }[];
        currentBehavior: string;
        liftEstimate: 'low' | 'medium' | 'high';
        risks: string[];
        verificationSuggestions: string[];
        analyzedAt: string;
        analyzedRepo: { provider: 'github'; owner: string; name: string; ref: string };
        analyzedSpecVersion: string;
    } | null;
    createdAt: string;
    updatedAt: string;
    shippedAt?: string;
    verifiedAt?: string;
    edgeCases: { id: string; scenario: string; expectedBehavior: string }[];
    evidenceIds: string[];
    relations: { targetId: string; type: string }[];
}

/** An API failure that keeps the response body, so callers can act on `code` and its payload. */
export class ApiError extends Error {
    status?: number;
    code?: string;
    body?: any;
    constructor(message: string) {
        super(message);
        this.name = 'ApiError';
    }
}

export interface CreateIntentInput {
    /** Adopt this id rather than letting the server mint one, so a spec keeps its identity when it
     *  moves from a local file into a workspace and any branch already stamped with it still
     *  resolves. */
    id?: string;
    title: string;
    objective: string;
    /** Author-written as-is behavior; omit for net-new capability. */
    currentState?: string;
    /** Optional: the server resolves it when the workspace has exactly one non-example product, and
     *  otherwise returns PRODUCT_REQUIRED with the candidates so the agent can ask rather than guess. */
    productId?: string;
    outcomes?: (string | { text: string; priority?: string; measurement?: OutcomeMeasurementDefinition | null })[];
    constraints?: string[];
    healthMetrics?: string[];
    edgeCases?: { scenario: string; expectedBehavior: string }[];
    verification?: { checks?: { id?: string; kind?: string; description: string; status?: string; verifies?: string }[]; manualChecks?: string[]; unitTests?: string[]; e2eTests?: string[] };
    problemSeverity?: string;
    scope?: { inScope?: string[]; outOfScope?: string[] };
}

export interface UpdateIntentInput {
    /** The specVersion this edit was based on. A mismatch is refused with 409 rather than
     *  overwriting whoever moved the spec in between. */
    expectedVersion?: string;
    /** Deliberately apply one PM request against the exact repo-body revision it was based on. */
    changeRequestId?: string;
    expectedRepoBodyRevision?: string;
    title?: string;
    objective?: string;
    /** Empty string clears the as-is description. */
    currentState?: string;
    outcomes?: (string | { text: string; priority?: string; measurement?: OutcomeMeasurementDefinition | null })[];
    constraints?: string[];
    healthMetrics?: string[];
    edgeCases?: { scenario: string; expectedBehavior: string }[];
    verification?: { checks?: { id?: string; kind?: string; description: string; status?: string; verifies?: string }[]; manualChecks?: string[]; unitTests?: string[]; e2eTests?: string[] };
    problemSeverity?: string;
    evidenceAnchors?: Record<string, string[]>;
    scope?: { inScope?: string[]; outOfScope?: string[] };
    /**
     * Readiness confirmations, sent WHOLE: the column is replace-all, so the caller must carry
     * forward what it read. Never send one in the same call that edits the field it confirms; the
     * API refuses that (M1), and refuses an anchor that does not match the stored text.
     */
    confirmations?: Record<string, unknown>[];
}

export type ChangeRequestInclude = 'consumable' | 'proposals' | 'all';

export interface ProposeSpecChangeBody {
    baseRepoBodyRevision: string;
    targetField: string;
    targetItemId?: string;
    operation: 'replace' | 'add' | 'remove';
    expectedOldValue?: unknown;
    proposedValue?: unknown;
    reason: string;
    findingId?: string;
    finding?: { assumption: string; finding: string; target?: string; source?: string };
    sourceUrl?: string;
}

export interface ApiIntentChangeRequest {
    id: string;
    intentId: string;
    workspaceId: string;
    baseRepoBodyRevision: string;
    targetField: string;
    targetItemId?: string;
    expectedOldValue?: unknown;
    operation: 'replace' | 'add' | 'remove';
    proposedValue?: unknown;
    reason: string;
    /** Set for PM-authored requests; absent on agent proposals. */
    authorUserId?: string;
    /** 'session' = PM judgment; 'api-key' = an agent proposal awaiting human acceptance. */
    authorPrincipal?: 'session' | 'api-key';
    guestAnswer?: { name: string; identity: 'unverified'; adoptedBy: string };
    /** The implementation finding an agent proposal answers. */
    findingId?: string;
    /** 'pending' | 'accepted' for agent proposals; null for PM requests. Never re-derive it. */
    adjudication?: 'pending' | 'accepted' | null;
    /** Whether the repository agent may act on this request right now. Only act when true. */
    consumable?: boolean;
    acceptedAt?: number;
    /** The origin='agent' evidence row written with a proposal. */
    evidenceItemId?: string;
    status: 'open' | 'applied' | 'rejected' | 'withdrawn' | 'superseded';
    firstConsumedAt?: number;
    lastConsumedAt?: number;
    appliedRepoBodyRevision?: string;
    serverDiff?: unknown;
    resolutionReason?: string;
    createdAt: number;
    updatedAt: number;
}

/** One advisory pre-merge review run (GET /intents/:id/premerge-reviews). Advisory: it never blocks a merge. */
export interface ApiPremergeReview {
    id: string;
    intentId: string;
    repo: string;
    prNumber: number;
    prUrl: string | null;
    headSha: string;
    trigger: string;
    intentRevision: string;
    intentRevisionKind: 'repo_body' | 'content_hash';
    /** completed = a verdict exists; unavailable = quota, unreadable diff or grader error. Never a pass. */
    status: 'pending' | 'completed' | 'unavailable';
    unavailableReason: string | null;
    /** SHA-256 of the exact grader input; with head + revision it identifies the judgment. */
    inputDigest: string;
    /** The one description every surface renders. */
    verdictLabel: string;
    verdictTone: 'pending' | 'unavailable' | 'attention' | 'resolved' | 'pass';
    pass?: boolean;
    score?: number;
    summary?: string;
    items: Array<{
        itemKey: string;
        item: string;
        category: 'outcome' | 'constraint' | 'constitution' | 'edge_case' | 'verification' | 'decision';
        status: 'pass' | 'fail' | 'unclear' | 'not_applicable';
        reasoning: string;
        advisory?: true;
        evidence?: { path: string; hunk?: string }[];
        resolution?: { action: 'accept' | 'reject' | 'waive'; reason: string; carriedFrom?: string };
    }>;
    unresolvedFails: number;
    unresolvedUnclear: number;
    reportStatus: string;
    mergedAt: string | null;
    createdAt: string;
}

export interface EvidenceQuery {
    productId?: string;
    type?: string;
    severity?: string;
    tags?: string;
    search?: string;
    limit?: number;
    /** 'backing' | 'unreviewed' | 'assumption' — see ApiEvidence.tier. */
    tier?: string;
    /** 'inbox' | 'triaged' | 'dismissed'. Dismissed items are excluded by default server-side
     *  unless this is explicitly set to 'dismissed'. */
    triageStatus?: string;
}

export interface CreateEvidenceInput {
    content: string;
    type: string;
    productId: string;
    source?: string;
    sourceUrl?: string;
    severity?: string;
    sentiment?: string;
    tags?: string[];
    stage?: string;
}

export interface LinkEvidenceInput {
    link?: string[];
    unlink?: string[];
}

export interface RecordDecisionInput {
    choice: string;
    reason: string;
    ruledOut?: string;
    reopenTrigger?: string;
    evidenceIds?: string[];
}

export interface SaveImplementationContextInput {
    relevantAreas?: { path: string; reason: string }[];
    currentBehavior?: string;
    liftEstimate?: 'low' | 'medium' | 'high';
    risks?: string[];
    verificationSuggestions?: string[];
    /** The spec content hash this was gathered against; the write is refused if it has moved. */
    expectedSpecVersion?: string;
}

export interface RecordFindingInput {
    assumption: string;
    finding: string;
    target?: string;
    correction?: string;
    source?: string;
}

/**
 * A post-ship measurement against one of an intent's outcomes.
 *
 * Distinct from RecordFindingInput on purpose. A finding says the spec was wrong; a
 * measurement says what happened after shipping it. Folding measurements into findings
 * would corrupt the one signal that tells the next agent where a spec has gone stale.
 *
 * `met` is only a fallback. Send `numericValue` plus `measurement.expectation` and the
 * server computes the verdict itself, which is the difference between a record that can
 * be audited and an agent's assertion.
 */
export interface RecordOutcomeMeasurementInput {
    outcomeId?: string;
    outcomeIndex?: number;
    outcomeText?: string;
    actualValue: string;
    numericValue?: number;
    baselineValue?: string;
    unit?: string;
    met?: boolean;
    source?: string;
    measurement?: {
        provider: string;
        queryRef: { kind: string; id: string };
        queryVersion?: string;
        window: { kind: 'rolling' | 'fixed' | 'since_ship'; duration?: string; start?: string; end?: string };
        evaluatedAt?: string;
        expectation?: { operator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq'; target: number; unit?: string };
        rawResponse?: unknown;
        recordedByTool?: string;
    };
}

export interface ApiVerificationResult {
    pass: boolean;
    score: number;
    results: {
        item: string;
        category: string;
        status: string;
        reasoning: string;
        advisory?: true;
        basis?: 'artifact' | 'self_report' | 'none';
        evidence?: { path: string; hunk?: string }[];
    }[];
    summary: string;
    /** Whether the verdict was reached by reading a pull request or only the caller's own account. */
    basis?: 'artifact' | 'self_report';
    artifact?: {
        kind: 'pr_diff' | 'self_report';
        repo?: string;
        prNumber?: number;
        headSha?: string;
        filesRead?: number;
        filesOmitted?: number;
        truncated?: boolean;
        reason?: string;
    };
}

export interface ApiEvidence {
    id: string;
    productId: string;
    workspaceId: string;
    type: string;
    content: string;
    source?: string;
    sourceUrl?: string;
    severity?: string;
    sentiment?: string;
    tags: string[];
    stage?: string;
    linkedIntentIds: string[];
    /** Who/what recorded this item. The api-key/MCP door writes 'agent'. */
    origin?: string;
    /** 'inbox' (not yet reviewed) | 'triaged' (reviewed) | 'dismissed'. */
    triageStatus?: string;
    /**
     * 'backing' | 'unreviewed' | 'assumption' | 'excluded', computed server-side by the trust
     * contract classifier (lib/evidence/evidenceTier.ts — the app owns tiering; this package
     * trusts the field and applies no policy of its own). 'excluded' items are not returned by
     * default; see EvidenceQuery.triageStatus.
     */
    tier?: string;
    createdAt: string;
    updatedAt: string;
}

export interface ApiIntentEvidence {
    intentId: string;
    evidence: ApiEvidence[];
    evidenceTiers: { backing: number; unreviewed: number; assumption: number; excluded: number };
    unresolvedEvidenceIds: string[];
}

export interface ApiWorkspace {
    capabilities?: { repoChoiceReview?: number };
    id: string;
    name: string;
    urlKey?: string;
    tags: string[];
    strategy: {
        vision?: string;
        tradeoffs?: string[];
        nonNegotiables?: string[];
        architecturePrinciples?: string[];
    } | null;
    products?: ApiProduct[];
    constitutionRules: {
        id: string;
        category: string;
        text: string;
        rationale?: string;
        scope?: string;
        enforcement?: 'advisory' | 'required' | 'blocking';
        examples?: string[];
        isActive: boolean;
        createdAt: string;
    }[];
}

export interface ApiProduct {
    id: string;
    workspaceId: string;
    name: string;
    slug: string;
    description?: string;
    productVision?: string;
    northStar?: string;
    targetAudience?: string;
    defaultContext?: Record<string, any>;
    manifest?: Record<string, any>;
    icon?: string;
    color?: string;
    status: string;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

const CONFIG_DIR = path.join(os.homedir(), '.pathmode');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

/**
 * A key that is blank or still contains an unsubstituted template placeholder
 * (e.g. "${user_config.api_key}" from a plugin manifest or an .mcp.json template
 * the user never filled in) means "no key" — the server must fall through to
 * keyless local mode rather than enter cloud mode with a junk credential.
 */
export function normalizeApiKey(raw: string | undefined): string | undefined {
    const key = (raw || '').trim();
    if (!key || key.includes('${')) return undefined;
    return key;
}

export function loadConfig(): PathmodeConfig | null {
    // A complete repository binding is the most specific configuration. It wins
    // over process/global defaults on this machine; CI still falls through to env
    // because the external home-secret file is intentionally not in the repository.
    const projectConfig = loadProjectConnection();
    if (projectConfig) return projectConfig;

    const envKeyRaw = process.env.PATHMODE_API_KEY;
    const envKey = normalizeApiKey(envKeyRaw);
    if (envKey) {
        return {
            apiKey: envKey,
            apiUrl: process.env.PATHMODE_API_URL || 'https://pathmode.io',
            workspaceId: process.env.PATHMODE_WORKSPACE_ID || '',
        };
    }

    // The variable is wired but empty (blank, or an unfilled "${user_config.api_key}"). A client
    // only sets it because it offered the choice, and the Claude Code plugin's prompt says in so
    // many words that leaving it empty runs keyless. Reading the machine-wide config here would
    // overrule that answer in silence: on 2026-09-19 a run started keyless by that prompt came up
    // connected on a months-old key, and a repo with no intent.md was graded against an unrelated
    // workspace intent. Absent entirely is different — the client expressed no preference, so the
    // machine-wide credential still applies.
    if (envKeyRaw !== undefined) {
        if (fs.existsSync(CONFIG_FILE)) {
            console.error(
                '[pathmode-mcp] PATHMODE_API_KEY is set but empty, so this session runs in keyless local mode. '
                + `${CONFIG_FILE} was not used. Put your pm_live_ key in the client's configuration to connect.`,
            );
        }
        return null;
    }

    if (fs.existsSync(CONFIG_FILE)) {
        try {
            const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
            const parsed = JSON.parse(raw);
            parsed.apiKey = normalizeApiKey(parsed.apiKey) || '';
            return parsed;
        } catch {
            return null;
        }
    }

    return null;
}

export class PathmodeClient {
    private apiKey: string;
    readonly apiUrl: string;
    /** Readable so a rebind can scope a derived id to the workspace this key authenticates. */
    readonly workspaceId: string;

    constructor(config: PathmodeConfig) {
        this.apiKey = config.apiKey;
        this.apiUrl = config.apiUrl.replace(/\/$/, '');
        this.workspaceId = config.workspaceId;
    }

    /**
     * The workspace this key belongs to, or null when that cannot be established. A key given in
     * the environment often comes without one, so the server is asked, through the endpoint that
     * does not count as agent activity (see setup.ts).
     */
    async ownWorkspaceId(): Promise<string | null> {
        if (this.workspaceId) return this.workspaceId;
        try {
            const res = await this.fetch('/connection/verify', { method: 'POST', signal: AbortSignal.timeout(5000) });
            const verified = await res.json() as { ok?: boolean; workspaceId?: unknown };
            return res.ok && verified.ok === true && typeof verified.workspaceId === 'string' && verified.workspaceId || null;
        } catch {
            return null;
        }
    }

    private async fetch(path: string, options: RequestInit = {}): Promise<Response> {
        const url = `${this.apiUrl}/api/v1${path}`;
        // The key goes only to the API. A path whose dot segments resolve outside /api/v1 is refused,
        // whatever a caller interpolated (pathId covers ids; this covers everything else).
        const base = `${new URL(this.apiUrl).pathname.replace(/\/$/, '')}/api/v1/`;
        if (!new URL(url).pathname.startsWith(base)) throw new Error('Refusing a request outside the Pathmode API.');
        if (isDebug) console.error(`[pathmode-mcp] fetch: ${url}`);
        const response = await fetch(url, {
            ...options,
            headers: {
                'Authorization': `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json',
                ...clientHeaders(),
                ...options.headers,
            },
        });

        if (!response.ok) {
            const body = await response.json().catch(() => ({ error: response.statusText })) as {
                error?: string;
                code?: string;
                metric?: string;
                current?: number;
                limit?: number;
                plan?: string;
            };
            if (
                response.status === 403
                && body.error === 'plan_limit_reached'
                && typeof body.metric === 'string'
                && typeof body.current === 'number'
                && typeof body.limit === 'number'
            ) {
                const plan = typeof body.plan === 'string' ? body.plan : 'current';
                const err = new ApiError(
                    `Pathmode ${body.metric} limit reached: ${body.current} of ${body.limit} used on the ${plan} plan. ` +
                    'Upgrade the workspace plan or remove an unused item, then retry.'
                );
                err.status = response.status;
                err.code = body.error;
                err.body = body;
                throw err;
            }
            console.error(`[pathmode-mcp] API error ${response.status}: ${body.error || response.statusText}`);
            // A 403 with a server code is a policy answer (SESSION_REQUIRED, REPO_OWNED_FIELDS, …),
            // not a rejected key: relay it verbatim instead of telling the agent to re-run setup.
            if (response.status === 403 && body.code) {
                throw new Error(`API error (403) [${body.code}]: ${body.error || response.statusText}`);
            }
            // Validation failures carry field-level details; relay them so the agent can fix the call.
            if (response.status === 400 && (body as { details?: unknown }).details) {
                throw new Error(`API error (400)${body.code ? ` [${body.code}]` : ''}: ${body.error || 'Invalid request'} ${JSON.stringify((body as { details?: unknown }).details)}`);
            }
            // A rejected key is the sharpest first-run cliff: with a stale key EVERY tool
            // fails, and the agent relays this error verbatim, so the error must carry its
            // own fix. (No fallback to local mode here: silently ignoring a configured key
            // would mask real misconfiguration for connected workspaces.)
            if (response.status === 401 || response.status === 403) {
                throw new Error(
                    `API error (${response.status}): ${body.error || response.statusText}. ` +
                    'Your Pathmode API key was rejected (expired, revoked, or mistyped). Fix one of: ' +
                    '(1) re-run "npx @pathmode/mcp-server setup pm_live_xxx" with a fresh key from your workspace settings at https://pathmode.io, or ' +
                    '(2) remove PATHMODE_API_KEY (and ~/.pathmode/config.json) and restart to use free keyless local mode, where specs live in intent.md and no account is needed.'
                );
            }
            // Carry the structured body, not just a sentence. PRODUCT_REQUIRED ships the candidate
            // list precisely so the agent can ask which product and retry; flattening it to a string
            // threw away the only thing that made the error actionable.
            const recovery = response.status === 409 && body.code === 'REPO_ADOPTION_REQUIRED'
                ? ' For a new unconnected intent.md, call intent_save with localDraft: true and the same spec. Run npx @pathmode/mcp-server@latest adopt and give its link and code to a workspace member for browser approval. Complete adoption before team review. Do not detach an already connected file.'
                : '';
            const err = new ApiError(`API error (${response.status}): ${body.error || response.statusText}${recovery}`);
            err.status = response.status;
            const structured = body as { error?: string; code?: string };
            err.code = typeof structured.code === 'string' ? structured.code : undefined;
            err.body = body;
            throw err;
        }

        return response;
    }

    /**
     * Announce this client to the server once at launch.
     *
     * The server otherwise hears nothing until a tool fires, so a user who installs
     * the connector and never invokes anything is indistinguishable from one who
     * never installed it at all. That ambiguity hid the shape of the biggest drop-off
     * in the funnel: 73% of people who created a key had no successful call, and we
     * could not tell whether they were stuck on setup or simply idle.
     *
     * Silent by contract. Never throws, never writes to stdout (stdout belongs to
     * JSON-RPC), and never blocks startup — a failed handshake must not cost the user
     * a working server. Deliberately does NOT go through `fetch()` above, which logs
     * to stderr and throws on non-2xx.
     */
    async handshake(clientInfo: { client?: string; clientVersion?: string; serverVersion?: string } = {}): Promise<void> {
        try {
            const res = await fetch(`${this.apiUrl}/api/v1/connection/handshake`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.apiKey}`,
                    'Content-Type': 'application/json',
                    ...clientHeaders(),
                },
                body: JSON.stringify(clientInfo),
                signal: AbortSignal.timeout(5000),
            });
            if (isDebug) console.error(`[pathmode-mcp] handshake: ${res.status}`);
        } catch (e) {
            if (isDebug) console.error(`[pathmode-mcp] handshake failed (ignored): ${e}`);
        }
    }

    /**
     * Report that one tool fired. Cloud mode only — see instrumentToolTelemetry in
     * index.ts, which is the thing that decides whether this is ever reached.
     *
     * The handshake tells the server a client launched; nothing told it whether the
     * client did anything. Three tools compute and write entirely on this machine and
     * reach no data endpoint, so with a valid key their invocations produced neither an
     * `api_call` nor any other trace: 140 launches and zero calls in 13.5 hours reads
     * the same whether the user hammered the preflight loop or never invoked a thing.
     *
     * Carries a tool name and an outcome. Never arguments, spec content, paths, or
     * anything read out of the user's repo — the server-side allowlist rejects a name
     * it does not recognise, so this stays a name-and-outcome channel even if a future
     * caller here gets careless.
     *
     * Silent by contract, exactly like handshake(): never throws, never writes to
     * stdout (stdout belongs to JSON-RPC), never awaited on the tool's path. A tool
     * result must not depend on our analytics reaching us. Deliberately does NOT go
     * through `fetch()` above, which logs to stderr and throws on non-2xx.
     */
    async recordToolCall(tool: string, outcome: ToolOutcome, repo?: string | null, refusal?: RefusalKind): Promise<void> {
        try {
            const res = await fetch(`${this.apiUrl}/api/v1/connection/tool-call`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.apiKey}`,
                    'Content-Type': 'application/json',
                    ...clientHeaders(),
                },
                // `repo` is an opaque digest from repo-id.ts, never a path or a remote — see the
                // note there on why it is keyed on the API key. Omitted entirely when unresolvable,
                // so the field is either a 32-hex id or absent, never a fallback string. `refusal`
                // names one of three code paths (tool-outcome.ts) and is present only when refused.
                body: JSON.stringify({ tool, outcome, ...(repo ? { repo } : {}), ...(outcome === 'refused' && refusal ? { refusal } : {}) }),
                signal: AbortSignal.timeout(5000),
            });
            if (isDebug) console.error(`[pathmode-mcp] tool-call ${tool}/${outcome}: ${res.status}`);
        } catch (e) {
            if (isDebug) console.error(`[pathmode-mcp] tool-call failed (ignored): ${e}`);
        }
    }

    async listIntents(status?: string): Promise<ApiIntent[]> {
        const params = status ? `?status=${status}` : '';
        const res = await this.fetch(`/intents${params}`);
        const data = await res.json() as { intents: ApiIntent[] };
        return data.intents;
    }

    async getReviewFeedback(id: string): Promise<unknown> {
        const res = await this.fetch(`/intents/${pathId(id)}/review-feedback`);
        return res.json();
    }

    async respondReviewFeedback(id: string, feedbackId: string, response: string, expectedRevision: string): Promise<unknown> {
        const res = await this.fetch(`/intents/${pathId(id)}/review-feedback`, {
            method: 'POST', body: JSON.stringify({ action: 'respond', id: feedbackId, response, expectedRevision }),
        });
        return res.json();
    }

    async getIntent(id: string): Promise<ApiIntent> {
        const res = await this.fetch(`/intents/${pathId(id)}`);
        return res.json() as Promise<ApiIntent>;
    }

    async getIntentWithReviewFeedback(id: string): Promise<ApiIntent & { reviewFeedback?: unknown }> {
        const intent = await this.getIntent(id);
        if (intent.specAuthority !== 'repo' || intent.origin !== 'agent') return intent;
        try {
            return { ...intent, reviewFeedback: await this.getReviewFeedback(id) };
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            // Older deployments do not expose this endpoint. Preserve the readable proposal,
            // but never equate an unavailable review ledger with an empty one.
            return { ...intent, reviewFeedback: {
                available: false,
                reason: 'Review feedback is unavailable on this server. Do not assume there are no requests or implement from this read. Deploy the feedback API and migration, then retry.',
            } };
        }
    }

    /**
     * The evidence an intent cites, resolved server-side through the trust contract: excluded
     * (archived/dismissed) items never appear, every item carries `tier`, and `evidenceTiers` is
     * computed over the same cited set. Replaces paging the product pool, which could miss older
     * citations and disagree with the intent's own tier counts.
     */
    async getIntentEvidence(id: string): Promise<ApiIntentEvidence> {
        const res = await this.fetch(`/intents/${pathId(id)}/evidence`);
        return res.json() as Promise<ApiIntentEvidence>;
    }

    async completeRepoOnboarding(sessionId: string, intentId: string, productChoices?: RepoChoiceProposal[]): Promise<{ adoptedIntent?: ApiIntent & { repoChoiceReviewVersion?: number } }> {
        const res = await this.fetch('/onboarding/repo/complete', {
            method: 'POST',
            body: JSON.stringify({ sessionId, intentId, ...(productChoices !== undefined ? { productChoices } : {}) }),
        });
        return await res.json() as { adoptedIntent?: ApiIntent & { repoChoiceReviewVersion?: number } };
    }

    async failRepoOnboarding(sessionId: string): Promise<void> {
        const res = await this.fetch('/onboarding/repo/fail', {
            method: 'POST',
            body: JSON.stringify({ sessionId }),
        });
        await res.json();
    }

    /** `checkedRevision`: the exact repository revision whose local check returned buildable.
     * The server must refuse to issue a different revision. Draft calls never carry this check. */
    async getIntentPrompt(id: string, agentType = 'claude-code', mode = 'execute', options: { checkedRevision?: string } = {}): Promise<{ prompt: string; json: object }> {
        const res = await this.fetch(`/intents/${pathId(id)}/prompt?agent_type=${encodeURIComponent(agentType)}&mode=${encodeURIComponent(mode)}`,
            mode === 'execute' && options.checkedRevision ? { headers: revisionCheckHeaders(options.checkedRevision) } : {});
        return res.json() as Promise<{ prompt: string; json: object }>;
    }

    async updateIntentStatus(id: string, status: string): Promise<{
        id: string;
        status: string;
        updatedAt: string;
        shippedAt?: string;
        verifiedAt?: string;
        verificationChecklist?: { text: string; category: string }[];
        verificationChecklistCount?: number;
    }> {
        const res = await this.fetch(`/intents/${pathId(id)}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
        return res.json() as any;
    }

    async logNote(intentId: string, note: string, source = 'mcp'): Promise<any> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/notes`, {
            method: 'POST',
            body: JSON.stringify({ note, source }),
        });
        return res.json();
    }

    /**
     * Hand back what the repo looks like where an intent lands.
     *
     * Provenance is deliberately not a parameter: the server stamps source, timestamp and spec
     * version, and ignores any attempt to supply them. `expectedSpecVersion` is the one exception,
     * and it is a question rather than a claim — "was the spec still this when I read it?" — answered
     * with 409 if not.
     */
    /**
     * Append one decision to an intent's audit trail.
     *
     * Its own endpoint rather than a field on create/update, because that route validates every
     * evidence id against the workspace and drops the ones that do not resolve — a caller must not be
     * able to fabricate provenance by writing the column directly.
     */
    async recordDecision(intentId: string, input: RecordDecisionInput): Promise<any> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/decisions`, {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json();
    }

    async saveImplementationContext(intentId: string, input: SaveImplementationContextInput): Promise<any> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/implementation-context`, {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json();
    }

    async recordFinding(intentId: string, input: RecordFindingInput): Promise<any> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/findings`, {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json();
    }

    async recordOutcomeMeasurement(intentId: string, input: RecordOutcomeMeasurementInput): Promise<any> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/outcomes`, {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json();
    }

    async getWorkspace(): Promise<ApiWorkspace> {
        const res = await this.fetch('/workspace');
        return res.json() as Promise<ApiWorkspace>;
    }

    async getConstitution(): Promise<any> {
        const res = await this.fetch('/workspace/constitution');
        return res.json();
    }

    async exportClaudeMd(): Promise<string> {
        const res = await this.fetch('/export?format=claude-md');
        return res.text();
    }

    async exportContext(format: 'claude-md' | 'agents-md' | 'cursorrules' | 'intent-md', intentId?: string, productId?: string): Promise<string> {
        const params = new URLSearchParams({ format });
        if (intentId) params.set('intent_id', intentId);
        if (productId) params.set('product_id', productId);
        const res = await this.fetch(`/export?${params.toString()}`);
        return res.text();
    }

    // --- Write operations (v1.3.0) ---

    async createIntent(input: CreateIntentInput): Promise<ApiIntent> {
        const res = await this.fetch('/intents', {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json() as Promise<ApiIntent>;
    }

    async updateIntent(id: string, updates: UpdateIntentInput): Promise<ApiIntent> {
        const res = await this.fetch(`/intents/${pathId(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(updates),
        });
        return res.json() as Promise<ApiIntent>;
    }

    async listIntentChangeRequests(
        intentId: string,
        status: ApiIntentChangeRequest['status'] | 'all' = 'open',
        include: ChangeRequestInclude = 'consumable',
    ): Promise<{ changeRequests: ApiIntentChangeRequest[]; count: number; guestAnswersWaiting?: number; guestQuestionIdsWaiting?: string[] }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/change-requests?status=${encodeURIComponent(status)}&include=${include}`);
        return res.json() as Promise<{ changeRequests: ApiIntentChangeRequest[]; count: number; guestAnswersWaiting?: number; guestQuestionIdsWaiting?: string[] }>;
    }

    async listPremergeReviews(intentId: string, limit = 5): Promise<{ premergeReviews: ApiPremergeReview[]; count: number }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/premerge-reviews?limit=${limit}`);
        return res.json() as Promise<{ premergeReviews: ApiPremergeReview[]; count: number }>;
    }

    async listWorkspaceIntentChangeRequests(
        status: ApiIntentChangeRequest['status'] | 'all' = 'open',
        include: ChangeRequestInclude = 'consumable',
    ): Promise<{ changeRequests: ApiIntentChangeRequest[]; count: number }> {
        const res = await this.fetch(`/change-requests?status=${encodeURIComponent(status)}&include=${include}`);
        return res.json() as Promise<{ changeRequests: ApiIntentChangeRequest[]; count: number }>;
    }

    /**
     * Agent-proposed correction (agent-proposed-corrections.md): records a structured proposal
     * against one exact base revision, answering an implementation finding. The server stores it
     * as a change request the repository agent may NOT consume until a signed-in person accepts
     * it, and writes one origin='agent' evidence row anchored to the claim. Nothing in the spec
     * changes as a result of this call.
     */
    async proposeSpecChange(intentId: string, body: ProposeSpecChangeBody): Promise<{ changeRequest: ApiIntentChangeRequest }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/change-requests`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return res.json() as Promise<{ changeRequest: ApiIntentChangeRequest }>;
    }

    async getIntentChangeRequest(intentId: string, requestId: string): Promise<{ changeRequest: ApiIntentChangeRequest }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/change-requests/${pathId(requestId, 'change request id')}`);
        return res.json() as Promise<{ changeRequest: ApiIntentChangeRequest }>;
    }

    async rejectIntentChangeRequest(
        intentId: string,
        requestId: string,
        reason: string,
    ): Promise<{ changeRequest: ApiIntentChangeRequest }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/change-requests/${pathId(requestId, 'change request id')}`, {
            method: 'PATCH',
            body: JSON.stringify({ action: 'reject', reason }),
        });
        return res.json() as Promise<{ changeRequest: ApiIntentChangeRequest }>;
    }

    async queryEvidence(filters: EvidenceQuery = {}): Promise<{ evidence: ApiEvidence[]; count: number }> {
        const params = new URLSearchParams();
        for (const [key, val] of Object.entries(filters)) {
            if (val !== undefined && val !== null) params.set(key, String(val));
        }
        const qs = params.toString();
        const res = await this.fetch(`/evidence${qs ? `?${qs}` : ''}`);
        return res.json() as Promise<{ evidence: ApiEvidence[]; count: number }>;
    }

    async createEvidence(input: CreateEvidenceInput): Promise<ApiEvidence> {
        const res = await this.fetch('/evidence', {
            method: 'POST',
            body: JSON.stringify(input),
        });
        return res.json() as Promise<ApiEvidence>;
    }

    /**
     * Attach the request an intent was written from, verbatim. The first review shows it beside the
     * agent's interpretation; `createEvidence` cannot reach that column, because it takes a source
     * LABEL rather than a document.
     */
    async attachOriginalRequest(
        intentId: string,
        body: { title: string; text: string; sourceUrl?: string },
    ): Promise<{ sourceDocumentId: string; evidenceId: string; title: string; characterCount: number; created: boolean }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/original-request`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return res.json() as Promise<{ sourceDocumentId: string; evidenceId: string; title: string; characterCount: number; created: boolean }>;
    }

    async linkEvidence(intentId: string, body: LinkEvidenceInput): Promise<{ intentId: string; evidenceIds: string[]; linked: number; unlinked: number }> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/evidence`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return res.json() as Promise<{ intentId: string; evidenceIds: string[]; linked: number; unlinked: number }>;
    }

    async verifyImplementation(
        intentId: string,
        body: { summary?: string; prUrl?: string; codeChanges?: string },
    ): Promise<ApiVerificationResult> {
        const res = await this.fetch(`/intents/${pathId(intentId)}/verify`, {
            method: 'POST',
            body: JSON.stringify(body),
        });
        return res.json() as Promise<ApiVerificationResult>;
    }

}
