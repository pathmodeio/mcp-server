/**
 * OpenSpec project reader.
 *
 * A lot of the people who launch the keyless first run already plan with OpenSpec: they have a
 * change proposal sitting in the repo and no answer to "did this change deserve to be built".
 * OpenSpec answers whether the code matches the agreed change; this reads that change and puts
 * the deterministic Pathmode readiness gate on the product judgment behind it.
 *
 * Contract, enforced by openspec-reader.test.ts:
 *   - READ ONLY. Nothing in this file writes, creates, or deletes. Not under `openspec/`, not in
 *     a registered store, not anywhere.
 *   - NO SUBPROCESS. The `openspec` CLI may not be installed, and spawning a binary off PATH
 *     during a first run is not something a greeting gets to do. Everything comes off disk.
 *   - NO NETWORK. Keyless stays keyless.
 *   - SILENT ON FAILURE. Every read is individually wrapped and returns null. A malformed,
 *     unreadable, or unrecognized layout falls back to the normal first run with no error
 *     output and no stack trace. Nothing here writes to stderr — this runs at startup on the
 *     stdio transport.
 *   - `tasks.md` IS READ, BUT ONLY UNDER A VERIFICATION HEADING. Implementation work items are
 *     the plan, not the judgment behind it, and stay out of every field. A section headed
 *     Verification / Tests / Acceptance is where these authors actually record their checks.
 */

/**
 * PROJECTION FIX, 2026-08-28. An earlier version of this file read verification only from
 * `proposal.md` and `design.md`, on the reasoning that `tasks.md` is an execution plan rather
 * than a judgment artifact. Measured against 80 real changes from 80 distinct repositories,
 * that reasoning was wrong about how people use the file. The gate fired on 94% of real changes
 * because of this file, not because those authors skipped verification. Reading `tasks.md`, and
 * matching a bare `## Tests`, moves it from 6% to 63%.
 *
 * Two different counts of "where authors put verification" exist and must not be conflated,
 * because the distance between them is this reader's blind spot:
 *
 *   what THIS READER CAN SOURCE   h2 headings only, VERIFICATION_HEADING_RE below
 *                                 tasks.md 47/80 | proposal.md 5/80 | design.md 5/80
 *   what a SURVEY FINDS           any heading depth h1-h6, plus `qa` and `success criteria`
 *                                 tasks.md 51/80 | proposal.md 12/80 | design.md 12/80
 *
 * `grade.ts` reports the survey row, since its job is to say where the reader should look. The
 * gap is not noise: 7 of 12 changes that record verification in `design.md` do it under an h3
 * this reader cannot enter, and 5 proposals use a heading word it does not match. An earlier
 * revision of this comment cited 43 and 10; those came from a superseded regex and reproduce
 * from no current code path.
 *
 * WIDENING: REJECTED, 2026-08-28, by the blinded audit (`audit-prepare.ts`, `audit-score.ts`,
 * `audit-results.json`; a verdict-blinded single-model review — see the research doc for the
 * protocol). Matching h1-h6 with the survey's wider regex was priced at 63% -> 70%. The audit
 * read 40 changes blind and found six verification false negatives; the widening fixes NONE of
 * them, and this part rests on where verification physically sits in the artifacts, not on a
 * judgment call — not one is a heading-depth problem:
 *
 *   three record verification under a Chinese heading (`## 3. 验证`, `## 5. 驗證與 witness`,
 *   `### 2. 测试验证`) — VERIFICATION_HEADING_RE is English-only, at any depth;
 *   one puts it under the name of the work (`## 2. Automated hygiene gate`);
 *   one uses bold text, not a heading at all (`**Quality Gate:** PASSED`);
 *   one has no `tasks.md`, and records the check in `design.md`'s migration plan.
 *
 * The audit also found the widening's own failure mode already firing at the current width: the
 * one verification FALSE POSITIVE in the sample is a section titled `## 1. Validation Module`,
 * where "validation" names the module being built, not a check being run. The reader scored its
 * "Create src/cli/import-validator.ts" work items as verification checks. Matching more heading
 * shapes makes that class worse, not better. Recovering these six needs a different mechanism
 * than a wider heading regex — the heading is not where the signal is.
 *
 * Do not narrow the verification sources again without re-running `grade.ts`. Grading someone
 * else's change against a gate we cannot correctly read is worse than not grading it.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ReadinessSpecInput } from '../../packages/mcp-server/src/readiness';

export interface OpenSpecChangeRef {
    /** Directory name of the change, which is its id. */
    id: string;
    /** Absolute path to the change directory. */
    dir: string;
}

export interface OpenSpecContext {
    /** The repo's own `openspec/` directory — always present when detection fires. */
    openspecDir: string;
    /** Store id from `openspec/config.yaml`, when planning is externalized. */
    storeId?: string;
    /** Resolved local path of that store, when the store is registered and readable. */
    storeRoot?: string;
    /** True when a store id was named but could not be resolved or read on this machine. */
    storeUnresolved: boolean;
    /** Where changes were actually found: the store when resolved, else the repo. */
    planningHome: string;
    changes: OpenSpecChangeRef[];
}

/** The judgment-bearing artifacts. `tasks.md` is deliberately not in this list. */
const PROPOSAL_FILE = 'proposal.md';
const DESIGN_FILE = 'design.md';
const SPECS_DIR = 'specs';

// ── Filesystem primitives: every one of these swallows its own failure ──────

function safeExists(p: string): boolean {
    try {
        return fs.existsSync(p);
    } catch {
        return false;
    }
}

function safeIsDir(p: string): boolean {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function safeReadFile(p: string): string | null {
    try {
        return fs.readFileSync(p, 'utf-8');
    } catch {
        return null;
    }
}

function safeReadDirNames(p: string): string[] {
    try {
        return fs.readdirSync(p, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name)
            .filter((n) => !n.startsWith('.'))
            .sort();
    } catch {
        return [];
    }
}

// ── config.yaml `store:` pointer ────────────────────────────────────────────

/**
 * Pull a top-level `store:` scalar out of `openspec/config.yaml`.
 *
 * Deliberately not a YAML parse. The package declares three runtime dependencies and a YAML
 * parser is only available transitively; depending on a transitive package is how a bundle
 * breaks on someone else's install. One top-level scalar does not justify a new dependency.
 * Anything that is not a plain top-level `store: <id>` returns null, which reads as "no store
 * pointer" and falls back to local artifacts.
 */
export function readStorePointer(configYaml: string | null): string | null {
    if (!configYaml) return null;
    for (const rawLine of configYaml.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (/^\s*#/.test(line)) continue;
        // Top level only: no leading whitespace, so a `store:` nested under some other key
        // is not mistaken for the pointer.
        const m = line.match(/^store:\s*(.*)$/);
        if (!m) continue;
        let value = m[1].trim();
        // Strip a trailing comment on an unquoted scalar.
        if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, '').trim();
        const quoted = value.match(/^["'](.*)["']$/);
        if (quoted) value = quoted[1].trim();
        if (!value) return null;
        return value;
    }
    return null;
}

// ── Store registry ──────────────────────────────────────────────────────────

/** Where OpenSpec 1.11.0 registers stores. XDG override honoured, home fallback otherwise. */
export function storeRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
    const base = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim()
        ? env.XDG_DATA_HOME
        : path.join(os.homedir(), '.local', 'share');
    return path.join(base, 'openspec', 'stores', 'registry.yaml');
}

/** Keys a store's local path has been seen under, or plausibly could be. Beta shape, so the
 *  documented snake_case (store family) and camelCase (workflow family) spellings both count. */
const STORE_PATH_KEYS = new Set(['local_path', 'localPath', 'path', 'root']);

/**
 * Resolve a store id to a local path by scanning the registry's indentation.
 *
 * A bounded scanner rather than a YAML parse, for the dependency reason above and because the
 * shape is documented as beta: this looks for the block whose key is the store id, then returns
 * the first scalar beneath it whose key looks like a local path, at any depth. A rename of the
 * intervening `backend:` level does not break it. Anything unexpected returns null and the
 * caller reports the store as unresolved rather than claiming there is no OpenSpec project.
 */
export function resolveStorePath(registryYaml: string | null, storeId: string): string | null {
    if (!registryYaml || !storeId) return null;

    const lines = registryYaml.split('\n').map((l) => l.replace(/\r$/, ''));
    const indentOf = (l: string) => l.length - l.trimStart().length;

    let storesIndent = -1;
    let storeIndent = -1;
    let inStore = false;

    for (const line of lines) {
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const indent = indentOf(line);
        const keyMatch = line.trim().match(/^([A-Za-z0-9_.\/-]+)\s*:\s*(.*)$/);
        if (!keyMatch) continue;
        const key = keyMatch[1];
        const value = keyMatch[2].trim();

        if (storesIndent === -1) {
            if (key === 'stores' && !value) storesIndent = indent;
            continue;
        }

        if (!inStore) {
            if (indent <= storesIndent) {
                // Left the `stores:` block without finding the id.
                storesIndent = -1;
                continue;
            }
            if (key === storeId) {
                inStore = true;
                storeIndent = indent;
            }
            continue;
        }

        // Inside the store block: dedent to or past the id means the block ended.
        if (indent <= storeIndent) return null;
        if (!STORE_PATH_KEYS.has(key) || !value) continue;
        const unquoted = value.replace(/^["'](.*)["']$/, '$1').trim();
        return unquoted || null;
    }

    return null;
}

// ── Detection ───────────────────────────────────────────────────────────────

/**
 * Detect an OpenSpec project in `cwd`, or return null.
 *
 * The no-OpenSpec path is a single `existsSync`. Nothing else is stat'ed, opened, or walked, so
 * a repo without OpenSpec cannot pay measurable cost for this.
 */
export function detectOpenSpec(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): OpenSpecContext | null {
    const openspecDir = path.join(cwd, 'openspec');
    if (!safeExists(openspecDir)) return null;
    if (!safeIsDir(openspecDir)) return null;

    const storeId = readStorePointer(safeReadFile(path.join(openspecDir, 'config.yaml'))) || undefined;

    let storeRoot: string | undefined;
    let storeUnresolved = false;
    if (storeId) {
        const resolved = resolveStorePath(safeReadFile(storeRegistryPath(env)), storeId);
        // A registered store whose directory is gone is as unresolved as an unregistered one.
        if (resolved && safeIsDir(path.join(resolved, 'openspec'))) {
            storeRoot = path.join(resolved, 'openspec');
        } else if (resolved && safeIsDir(resolved)) {
            storeRoot = resolved;
        } else {
            storeUnresolved = true;
        }
    }

    // Local artifacts win when they exist: a repo can carry a pointer and still hold changes.
    const localChangesDir = path.join(openspecDir, 'changes');
    const localChanges = listChanges(localChangesDir);
    let planningHome = openspecDir;
    let changes = localChanges;

    if (localChanges.length === 0 && storeRoot) {
        const storeChanges = listChanges(path.join(storeRoot, 'changes'));
        if (storeChanges.length > 0) {
            planningHome = storeRoot;
            changes = storeChanges;
        }
    }

    return { openspecDir, storeId, storeRoot, storeUnresolved, planningHome, changes };
}

function listChanges(changesDir: string): OpenSpecChangeRef[] {
    if (!safeIsDir(changesDir)) return [];
    return safeReadDirNames(changesDir)
        // `archive/` holds shipped changes; it is not an active change.
        .filter((name) => name !== 'archive')
        .map((name) => ({ id: name, dir: path.join(changesDir, name) }));
}

// ── Markdown extraction ─────────────────────────────────────────────────────

/** Collect the body lines under every `## Heading` matching `test`. */
/**
 * Remove fenced code blocks before any structural parsing.
 *
 * FIXED 2026-08-29. This reader was left deliberately unfixed while the blinded audit's numbers
 * stood on it, because changing it would have moved the corpus buckets the audit's stratified
 * sample was drawn from. It is fixed now because the product CLI reads OpenSpec changes through
 * this same function, and shipping a known false-positive generator to other people's repos is
 * not defensible. The audit artifacts are a dated record against the reader as it was; see
 * docs/research/openspec-corpus-audit.md for what the fix changed.
 *
 * The defect: `sectionsMatching` is line-based and `bulletsIn` matches a leading `-`/`*`, so a C
 * comment line (` * @brief ...`) or a YAML list inside a fence parsed as an outcome. One corpus
 * change contributed 21 Doxygen `@brief` lines that way and passed a gate three reviewers fail
 * it on. Mirrors lib/intentMdParse.stripFencedBlocks; same rules, same reasons.
 */
function stripFencedBlocks(markdown: string): string {
    const out: string[] = [];
    let fence: { char: string; len: number } | null = null;
    for (const line of markdown.split('\n')) {
        const marker = line.match(/^\s*(`{3,}|~{3,})/);
        if (marker) {
            const char = marker[1][0];
            const len = marker[1].length;
            if (!fence) { fence = { char, len }; continue; }
            if (char === fence.char && len >= fence.len) fence = null;
            continue;
        }
        if (!fence) out.push(line);
    }
    return out.join('\n');
}

function sectionsMatching(markdown: string, test: (heading: string) => boolean): string[][] {
    const out: string[][] = [];
    let current: string[] | null = null;
    for (const line of stripFencedBlocks(markdown).split('\n')) {
        const h2 = line.match(/^##\s+(.+?)\s*$/);
        if (h2) {
            current = test(h2[1]) ? [] : null;
            if (current) out.push(current);
            continue;
        }
        if (/^#\s+/.test(line)) { current = null; continue; }
        if (current) current.push(line);
    }
    return out;
}

function stripComments(lines: string[]): string[] {
    // Template scaffolds ship HTML comments as placeholder prompts. They are not content.
    return lines.filter((l) => !/^\s*<!--/.test(l) && !/-->\s*$/.test(l));
}

function bulletsIn(lines: string[]): string[] {
    return stripComments(lines)
        .filter((l) => /^\s*[-*]\s/.test(l))
        .map((l) => l.replace(/^\s*[-*]\s+(\[.\]\s+)?/, '').trim())
        .filter(Boolean);
}

function proseIn(lines: string[]): string {
    return stripComments(lines).join('\n').trim();
}

const VERIFICATION_HEADING_RE = /verif|\btests?\b|testing|test plan|validation|acceptance|how we(?:'ll)? know/i;

// ── Projection: OpenSpec change → readiness input ───────────────────────────

export interface OpenSpecProjection extends ReadinessSpecInput {
    title: string;
    objective: string;
    outcomes: string[];
    constraints: string[];
    edgeCases: { scenario: string; expectedBehavior: string }[];
    verification: { checks: { kind: 'test'; description: string }[] };
    /** False when nothing judgment-bearing could be read — the caller must not fabricate a verdict. */
    hasContent: boolean;
}

/**
 * Map a change's judgment-bearing artifacts onto the six readiness gates.
 *
 * Scenarios feed `edgeCases` and deliberately NOT `verification`. A scenario states what must be
 * true; it does not say how you would observe it after shipping. Feeding one source into two
 * gates would make both pass off a single artifact and hollow out the verdict.
 *
 * RECALL IS UNVALIDATED. This is heading-matching over four filenames, so a change with checks
 * under an unfamiliar heading, nested deeper, or written as prose outside any section is invisible
 * to it. When the gate fires, the honest statement is "this reader found no check", never "the
 * author recorded none" — the difference between those two is exactly the mistake this file
 * already made once at scale. Same caution on `objective`, which is an exact `## Why` match, and
 * on `outcomes`, which maps OpenSpec requirements (system behaviour) onto Pathmode outcomes
 * (observable product change). Those are related but not the same field, and a low pass rate
 * there is a hypothesis, not a measurement.
 */
export function openSpecChangeToSpec(change: OpenSpecChangeRef): OpenSpecProjection {
    const proposal = safeReadFile(path.join(change.dir, PROPOSAL_FILE)) || '';
    const design = safeReadFile(path.join(change.dir, DESIGN_FILE)) || '';
    const specDocs = readDeltaSpecs(path.join(change.dir, SPECS_DIR));

    const objective = proseIn(sectionsMatching(proposal, (h) => /^why\b/i.test(h)).flat());

    const requirements = specDocs.flatMap(extractRequirements);
    const whatChanges = sectionsMatching(proposal, (h) => /what changes/i.test(h)).flatMap(bulletsIn);
    const outcomes = requirements.length > 0 ? requirements.map((r) => r.statement).filter(Boolean) : whatChanges;

    const constraints = [
        ...requirements.flatMap((r) => r.prohibitions),
        ...sectionsMatching(design, (h) => /non-?goals/i.test(h)).flatMap(bulletsIn),
        ...sectionsMatching(proposal, (h) => /non-?goals/i.test(h)).flatMap(bulletsIn),
    ];

    const edgeCases = specDocs.flatMap(extractScenarios);

    const tasks = safeReadFile(path.join(change.dir, 'tasks.md')) || '';
    const verificationLines = [
        ...sectionsMatching(proposal, (h) => VERIFICATION_HEADING_RE.test(h)),
        ...sectionsMatching(design, (h) => VERIFICATION_HEADING_RE.test(h)),
        ...sectionsMatching(tasks, (h) => VERIFICATION_HEADING_RE.test(h)),
    ];
    const verificationItems = verificationLines.flatMap((lines) => {
        const bullets = bulletsIn(lines);
        return bullets.length > 0 ? bullets : (proseIn(lines) ? [proseIn(lines)] : []);
    });

    return {
        title: change.id.replace(/[-_]+/g, ' ').trim(),
        objective,
        outcomes,
        constraints,
        edgeCases,
        verification: { checks: verificationItems.map((description) => ({ kind: 'test' as const, description })) },
        hasContent: !!(objective || outcomes.length || edgeCases.length),
    };
}

function readDeltaSpecs(specsDir: string): string[] {
    if (!safeIsDir(specsDir)) return [];
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
        if (depth > 6) return;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full, depth + 1);
            else if (e.isFile() && e.name.endsWith('.md')) {
                const content = safeReadFile(full);
                if (content) out.push(content);
            }
        }
    };
    walk(specsDir, 0);
    return out;
}

interface ParsedRequirement {
    statement: string;
    prohibitions: string[];
}

/** `### Requirement: <name>` followed by normative prose, until the next `###`/`##`. */
function extractRequirements(markdown: string): ParsedRequirement[] {
    const out: ParsedRequirement[] = [];
    let body: string[] | null = null;

    const flush = () => {
        if (!body) return;
        const text = stripComments(body).join(' ').replace(/\s+/g, ' ').trim();
        if (text) {
            const prohibitions = text
                .split(/(?<=\.)\s+/)
                .map((s) => s.trim())
                .filter((s) => /\b(SHALL NOT|MUST NOT|never|no writes?)\b/i.test(s));
            out.push({ statement: text, prohibitions });
        }
        body = null;
    };

    for (const line of markdown.split('\n')) {
        if (/^###\s+Requirement:/i.test(line)) { flush(); body = []; continue; }
        if (/^#{1,4}\s/.test(line)) { flush(); continue; }
        if (body) body.push(line);
    }
    flush();
    return out;
}

/** `#### Scenario: <name>` with `- **WHEN**` / `- **THEN**` / `- **AND**` clauses. */
function extractScenarios(markdown: string): { scenario: string; expectedBehavior: string }[] {
    const out: { scenario: string; expectedBehavior: string }[] = [];
    let name: string | null = null;
    let thens: string[] = [];

    const flush = () => {
        if (name && thens.length > 0) out.push({ scenario: name, expectedBehavior: thens.join('; ') });
        name = null;
        thens = [];
    };

    for (const line of markdown.split('\n')) {
        const header = line.match(/^####\s+Scenario:\s*(.+?)\s*$/i);
        if (header) { flush(); name = header[1].trim(); continue; }
        if (/^#{1,4}\s/.test(line)) { flush(); continue; }
        if (!name) continue;
        const clause = line.match(/^\s*[-*]\s+\*\*(THEN|AND)\*\*\s*(.+?)\s*$/i);
        if (clause) {
            const text = clause[2].trim();
            // A bare `**AND**` before any `**THEN**` is still part of the condition.
            if (/^THEN$/i.test(clause[1]) || thens.length > 0) thens.push(text);
        }
    }
    flush();
    return out;
}

// ── First-run copy ──────────────────────────────────────────────────────────

/**
 * The OpenSpec-aware replacement for the generic first-run guidance. Names the change instead of
 * welcoming the user to an empty repo, and never guesses when there is more than one change.
 */
export function formatOpenSpecFirstRun(ctx: OpenSpecContext): string {
    const parts: string[] = [];
    const ids = ctx.changes.map((c) => c.id);

    if (ctx.storeUnresolved && ctx.storeId) {
        parts.push(
            `This repo plans with OpenSpec, and its planning lives in store "${ctx.storeId}", which is not registered or not readable on this machine. ` +
            `Preflight whatever is readable here.`
        );
    } else if (ctx.storeId && ctx.storeRoot) {
        parts.push(`This repo plans with OpenSpec; its planning lives in store "${ctx.storeId}".`);
    } else {
        parts.push('This repo plans with OpenSpec.');
    }

    if (ids.length === 1) {
        parts.push(
            `Active change: ${ids[0]}. ` +
            `First move: call check_intent_readiness with intentId "${ids[0]}" to preflight the product judgment behind it — ` +
            `six deterministic gates over the proposal and its specs, no model call and nothing leaves the machine. ` +
            `OpenSpec already answers whether the code matches the agreed change; this answers whether the change deserved to be built. ` +
            `A failing verdict names the exact blockers; repair them one targeted question at a time. Never block work on a failing verdict.`
        );
    } else if (ids.length > 1) {
        parts.push(
            `Changes found: ${ids.join(', ')}. ` +
            `Ask the user which one to preflight — do not pick for them — then call check_intent_readiness with that change id as intentId. ` +
            `It runs six deterministic gates over the proposal and its specs, no model call and nothing leaves the machine. ` +
            `A failing verdict names the exact blockers; repair them one targeted question at a time. Never block work on a failing verdict.`
        );
    } else {
        parts.push(
            `No active change yet. Offer to preflight the intent behind the next one: draft it from the conversation, mark inferred fields as assumptions, ` +
            `then call check_intent_readiness with the spec inline. Nothing leaves the machine and no account is needed.`
        );
    }

    parts.push('Pathmode reads OpenSpec read-only and never writes under openspec/ or into a store. Specs you save go to intent.md in this repo.');
    parts.push('To sync with a shared Pathmode workspace later, run: npx @pathmode/mcp-server setup pm_live_xxx');

    return parts.join(' ');
}

/**
 * Pick the first-run guidance. With no OpenSpec project this returns the caller's own constant
 * unchanged — by reference, so a repo without `openspec/` provably gets byte-identical guidance
 * to the one it got before this change.
 */
export function localFirstRunInstructions(fallback: string, ctx: OpenSpecContext | null): string {
    return ctx ? formatOpenSpecFirstRun(ctx) : fallback;
}

// ── Preflight subject resolution ────────────────────────────────────────────

export type OpenSpecResolution =
    /** Preflight this projection. */
    | { kind: 'spec'; spec: OpenSpecProjection; sourceNote: string }
    /** Say this instead of running a verdict — ambiguity, absence, or nothing readable. */
    | { kind: 'message'; text: string }
    /** Nothing to say; the caller keeps its existing behaviour. */
    | { kind: 'none' };

/**
 * Resolve what `check_intent_readiness` should preflight when no local intent answered.
 *
 * Never guesses between changes: with more than one and no id, it hands back the list. An
 * `intentId` that matches no change returns `none`, so the caller's own "no intent with that id"
 * message still wins rather than being replaced by an OpenSpec-flavoured near-miss.
 */
export function resolveOpenSpecSubject(ctx: OpenSpecContext | null, intentId?: string): OpenSpecResolution {
    if (!ctx) return { kind: 'none' };

    if (intentId) {
        const match = ctx.changes.find((c) => c.id === intentId);
        if (!match) return { kind: 'none' };
        return projectionOrMessage(match);
    }

    if (ctx.changes.length === 0) {
        const where = ctx.storeUnresolved && ctx.storeId
            ? ` Its planning lives in store "${ctx.storeId}", which is not registered or not readable on this machine.`
            : '';
        return {
            kind: 'message',
            text: `This repo plans with OpenSpec and has no active change.${where} Nothing to preflight yet — draft the intent behind the next change from the conversation, mark inferred fields as assumptions, and pass it inline to preflight it before anyone builds it.`,
        };
    }

    if (ctx.changes.length > 1) {
        return {
            kind: 'message',
            text: `This repo plans with OpenSpec and has ${ctx.changes.length} changes: ${ctx.changes.map((c) => c.id).join(', ')}. Ask which one to preflight, then pass its id as intentId.`,
        };
    }

    return projectionOrMessage(ctx.changes[0]);
}

function projectionOrMessage(change: OpenSpecChangeRef): OpenSpecResolution {
    const spec = openSpecChangeToSpec(change);
    if (!spec.hasContent) {
        // Every judgment-bearing artifact was missing or unreadable. A verdict computed from
        // nothing would be six failures that say more about the parse than about the change.
        return {
            kind: 'message',
            text: `OpenSpec change "${change.id}" has no readable proposal, design, or spec content, so there is no product judgment to preflight. Describe the change and pass the spec inline instead.`,
        };
    }
    return { kind: 'spec', spec, sourceNote: `OpenSpec change ${change.id} (proposal, design, and delta specs; tasks.md is not read)` };
}
