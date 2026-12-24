/**
 * Local Intent Reader
 * Reads intent.md files from the current working directory for offline/local mode.
 *
 * Parsing is line-based on purpose. The previous implementation extracted sections with
 * `/^##\s+Heading\s*\n([\s\S]*?)(?=^##\s|$)/m` — but under the `m` flag `$` matches at EVERY
 * line end, so the lazy quantifier stopped after the FIRST line. Every section round-tripped
 * as a single item: three outcomes read back as one, `## Scope` vanished entirely, and
 * `## Verification` produced `{}`. See round-trip.test.ts for the regression guard.
 */

import fs from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { outcomeMeasurementEntryShape } from './measurement-schema';
import { intentFolderFiles } from './intent-file-location';
import { isGeneratedCaption } from '../../intentspec-format/serializeIntentMd';
import { productChoiceContextFromFrontmatter } from '../../intentspec-format/briefChoices';
import { standInHeadingsIn } from '../../intentspec-format/standInHeadings';
import { readFrontmatterScope } from '../../intentspec-format/scope';
import type { OutcomeMeasurementDefinition } from './api-client';

/**
 * The ONLY front matter parser in the CLI and MCP server. Every `matter()` call routes through
 * here; do not call gray-matter directly.
 *
 * gray-matter lets the *document* pick its parser: a file opening `---js` is handed to the
 * javascript engine and **evaluated at parse time**. Both entry points read files the user does
 * not control — `pathmode preflight` runs on any repo and advertises that it only reads, and
 * `check_intent_readiness` is annotated READ_ONLY so agent clients auto-approve it. So a hostile
 * `intent.md` meant arbitrary code execution with the developer's own privileges.
 *
 * Two layers, because either alone is escapable:
 *  1. Reject the language token before gray-matter sees the document. This is an allowlist, so a
 *     newly-registered engine cannot reopen the hole.
 *  2. Override the javascript engines anyway, in case a delimiter form reaches them another way.
 *
 * Non-YAML front matter throws rather than parsing as empty: silently dropping it would let a
 * crafted file blank its own identity and slip past intent_save's different-id collision guard.
 */
const ALLOWED_FRONTMATTER_LANGUAGES = new Set(['', 'yaml', 'yml', 'json']);

function refuseEngine(): never {
    throw new Error(
        'Refusing to parse executable front matter: only YAML and JSON front matter is supported.'
    );
}

/**
 * The language token on the opening delimiter, lowercased, or null when the document has no
 * front matter at all. Mirrors gray-matter's own tokenising, including the cases that surprised
 * us: a BOM still opens front matter, `\r\n` leaves a stray `\r`, and `---JS` / `---<tab>js` both
 * resolve to the javascript engine. Leading whitespace or a fourth dash do NOT open front matter.
 */
function detectFrontmatterLanguage(content: string): string | null {
    const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
    if (!withoutBom.startsWith('---')) return null;

    // A fourth dash means this is a horizontal rule, not a delimiter. gray-matter bails on the
    // same test (index.js: `if (str.charAt(openLen) === open.slice(-1)) return file`), and the
    // guard has to agree with it: reading `----js` as the language `-js` would refuse a document
    // gray-matter parses happily, breaking valid files instead of hostile ones.
    if (withoutBom.charAt(3) === '-') return null;

    const lineEnd = withoutBom.indexOf('\n');
    const firstLine = lineEnd === -1 ? withoutBom : withoutBom.slice(0, lineEnd);
    return firstLine.slice(3).replace(/\r$/, '').trim().toLowerCase();
}

export function parseFrontmatter(content: string): matter.GrayMatterFile<string> {
    const language = detectFrontmatterLanguage(content);
    if (language !== null && !ALLOWED_FRONTMATTER_LANGUAGES.has(language)) {
        throw new Error(
            `Refusing to parse "${language}" front matter: only YAML and JSON front matter is supported.`
        );
    }

    if (content.length > MAX_FILE_CHARS) {
        throw new Error(`Refusing to parse a file of ${content.length} characters: the limit is ${MAX_FILE_CHARS}.`);
    }

    const parsed = matter(content, {
        engines: { javascript: refuseEngine, js: refuseEngine },
    });
    refuseExpandingAliases(parsed.data);
    return parsed;
}

/** Over ten times the largest intent.md seen. A crafted file must not hang the server (S1-18). */
const MAX_FILE_CHARS = 512 * 1024;

/**
 * YAML aliases share one value in memory, but everything that walks or prints the front matter
 * visits it once per reference: 40 lines of `a2: [*a1, *a1]` are 2^40 visits and hung the server
 * (security audit 2026-12-23, S1-18). So the written-out size is bounded, whatever it is made of.
 */
function refuseExpandingAliases(data: unknown): void {
    let budget = 4 * MAX_FILE_CHARS;
    const pending: unknown[] = [data];
    while (pending.length) {
        const value = pending.pop();
        budget -= typeof value === 'string' ? value.length + 1 : 1;
        if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) { budget -= key.length; pending.push(child); if (budget < 0) break; }
        }
        if (budget < 0) throw new Error('Refusing to parse front matter that expands far beyond its written size through YAML aliases.');
    }
}

/**
 * The text of a `## Heading` line, or null. String operations rather than `^##\s+(.+?)\s*$`, which
 * takes quadratic time on a long run of spaces inside the line.
 */
export function sectionHeading(line: string): string | null {
    if (!/^##\s/.test(line)) return null;
    const text = line.slice(2).trim();
    if (text) return text;
    // `##` and two or more spaces has always opened a section with a blank name.
    const blank = line.slice(3).replace(/[\r\u2028\u2029]/g, '');
    return blank ? blank.slice(-1) : null;
}

export type LocalVerificationKind = 'fastest' | 'manual' | 'shipped-signal' | 'regression-guard' | 'test';

export interface LocalVerificationCheck {
    kind: LocalVerificationKind;
    description: string;
    status?: 'unknown' | 'passing' | 'failing';
    verifies?: string;
}

/** A settled choice plus the alternative it ruled out. Text only — local mode has no evidence store. */
export interface LocalDecision {
    choice: string;
    ruledOut?: string;
    reason: string;
    reopenTrigger?: string;
}

export interface LocalVerification {
    checks?: LocalVerificationCheck[];
    /** Legacy buckets, still parsed so older intent.md files keep working. */
    manualChecks?: string[];
    unitTests?: string[];
    e2eTests?: string[];
}

/**
 * A confirmation or waiver as it sits in `## Confirmations`.
 *
 * `assurance` and `source` are DERIVED, never written in the file: anything read out of a local
 * file is `local-unverified` from `file`, whatever the `by` line claims. A hand-edited block
 * asserting `by: human` is still a human claim we cannot check, and every surface must render it
 * as such (contract amendments C and M4).
 */
export interface LocalConfirmation {
    dimension: string;
    kind: string;
    by: string;
    assurance: 'local-unverified';
    source: 'file';
    actor?: string;
    problem?: string;
    outcome?: string;
    observable?: string;
    reason?: string;
    anchor?: string;
    at?: string;
}

const CONFIRMATION_HEADER_RE = /^\*\*(objective|outcomes)\*\*\s*[—–-]\s*(confirmed|waived)\s+by\s+(agent|human)\s*$/i;
// `[^\n]+`, not `.+`: `.` does not match a trailing \r, so CRLF files lost every field.
const CONFIRMATION_FIELD_RE = /^\s*[-*]\s+(actor|problem|outcome|observable|reason|anchor|at)\s*:\s*([^\n]+)$/i;

/**
 * Parse `## Confirmations` permissively; the gate validates.
 *
 * A block missing its anchor still parses and is reported by the gate as `malformed` or `stale`
 * rather than vanishing here. Silent drops at parse time are what make "my confirmation did
 * nothing" undebuggable, which is the precedent this deliberately does not copy.
 *
 * A value runs to end of line, so it may contain colons, dashes and quotes without escaping.
 * A duplicate key inside one block is last-wins, matching splitSections' duplicate-heading rule.
 * A line matching neither shape is ignored, so stray prose cannot open a block.
 */
function extractConfirmations(sections: Map<string, string[]>): LocalConfirmation[] {
    const out: LocalConfirmation[] = [];
    let current: LocalConfirmation | null = null;
    for (const line of sections.get('Confirmations') ?? []) {
        const header = line.trim().match(CONFIRMATION_HEADER_RE);
        if (header) {
            current = {
                dimension: header[1].toLowerCase(),
                kind: header[2].toLowerCase(),
                by: header[3].toLowerCase(),
                assurance: 'local-unverified',
                source: 'file',
            };
            out.push(current);
            continue;
        }
        if (!current) continue;
        const field = line.match(CONFIRMATION_FIELD_RE);
        if (field) (current as unknown as Record<string, unknown>)[field[1].toLowerCase()] = field[2].trim();
    }
    return out;
}

export interface LocalIntent {
    context?: { briefChoices?: unknown[]; briefChoiceReadinessUnknown?: boolean; briefChoicesFromUnboundFile?: boolean; intakeReview?: unknown };
    id: string;
    status: string;
    version: number;
    objective: string;
    /** Author-written as-is behavior, from the `## Current State` section. */
    currentState?: string;
    /** What the repo looks like where this lands, from `## Implementation Context`.
     *  Free text, gathered by the agent in the working tree; `###` sub-headings survive
     *  because only `##` opens a new section. */
    implementationContext?: string;
    title: string;
    stageName?: string;
    severity?: string;
    outcomes: Array<string | { text: string; measurement: OutcomeMeasurementDefinition }>;
    decisions: LocalDecision[];
    constraints: string[];
    edgeCases: { scenario: string; expectedBehavior: string }[];
    healthMetrics: string[];
    scope?: { inScope?: string[]; outOfScope?: string[] };
    verification: LocalVerification;
    /** From `## Confirmations`; validated by the readiness gate, not here. */
    confirmations: LocalConfirmation[];
    /**
     * Headings present with content that stand in for a field without being read into it
     * (STAND_IN_HEADINGS, e.g. `## What`). Parse metadata for the readiness hint only: never
     * serialized, never uploaded. Omitted when there are none.
     */
    standInHeadings?: string[];
    source: 'local';
}

/** Frontmatter identity of an existing intent.md, for non-destructive saves. */
export interface LocalIntentMeta {
    id: string | null;
    version: number;
    status: string;
    created?: string;
    /** The server's token as of the last sync. Present only on cloud-backed files; its presence is
     *  what tells a save whether this spec already exists in a workspace. */
    specVersion?: string;
    /** The repository-body revision the server reported at the last connected write. Informational. */
    repoBodyRevision?: string;
    /** Fingerprint of the managed fields as that write left them (revision-sync.ts). Absent on files
     *  written by an older server or in keyless mode, which readers treat as "no sync record". */
    syncedBody?: string;
    /** Per-field fingerprints from the same write (intent-file-writer.ts, fieldFingerprints). */
    syncedFields?: Record<string, string>;
    /** Provenance and human verdict, carried so a local re-save cannot strip the DO-NOT-IMPLEMENT
     *  gate off a proposal no human has authorized. Read here rather than from the body because
     *  the banner is prose an agent could edit; the frontmatter key is the machine-readable one. */
    origin?: string;
    authorization?: string;
    /** The reviewer's requested correction. Only ever known from the file: the v1 API does not
     *  expose it (mapIntentRowToApiIntent omits it), so the file is its only carrier. */
    authorizationNote?: string;
}

const DECISIONS_HEADING = 'Decisions & Ruled-Out Alternatives';

/**
 * Read every local intent: the root intent.md, each intent.md in an `intent/` folder
 * (intent-file-location.ts), and .pathmode/intents/.
 */
export function readLocalIntents(cwd = process.cwd()): LocalIntent[] {
    const intents: LocalIntent[] = [];

    // Check root intent.md
    const rootIntent = readIntentFile(path.join(cwd, 'intent.md'));
    if (rootIntent) intents.push(rootIntent);

    for (const file of intentFolderFiles(cwd).candidates) {
        const intent = readIntentFile(file);
        if (intent) intents.push(intent);
    }

    // Check .pathmode/ directory for multiple intents
    const pathmodeDir = path.join(cwd, '.pathmode', 'intents');
    if (fs.existsSync(pathmodeDir)) {
        const files = fs.readdirSync(pathmodeDir).filter(f => f.endsWith('.md'));
        for (const file of files) {
            const intent = readIntentFile(path.join(pathmodeDir, file));
            if (intent) intents.push(intent);
        }
    }

    return intents;
}

/**
 * Read only the frontmatter identity of an intent.md. Used by `intent_save` to decide whether a
 * write is an update (same id → bump version, keep status) or a collision (different id → refuse
 * rather than clobber someone else's spec).
 */
export function readIntentMeta(filePath: string): LocalIntentMeta | null {
    if (!fs.existsSync(filePath)) return null;
    try {
        return readIntentMetaFromContent(fs.readFileSync(filePath, 'utf-8'));
    } catch {
        return null;
    }
}

/** Why an existing intent file cannot be read, in one line; null when it is absent or readable. */
export function intentFileProblem(filePath: string): string | null {
    if (!fs.existsSync(filePath)) return null;
    try {
        parseFrontmatter(fs.readFileSync(filePath, 'utf-8'));
        return null;
    } catch (error) {
        return (error instanceof Error ? error.message : String(error)).split('\n')[0];
    }
}

/** The same identity, from content already read, so a caller comparing bytes reads the file once. */
export function readIntentMetaFromContent(content: string): LocalIntentMeta | null {
    try {
        const { data } = parseFrontmatter(content);
        const version = Number(data.version);
        return {
            id: typeof data.id === 'string' && data.id.trim() ? data.id.trim() : null,
            version: Number.isFinite(version) && version >= 1 ? version : 1,
            status: typeof data.status === 'string' && data.status.trim() ? data.status.trim() : 'draft',
            created: typeof data.created === 'string' ? data.created : undefined,
            specVersion: typeof data.specVersion === 'string' && data.specVersion.trim() ? data.specVersion.trim() : undefined,
            repoBodyRevision: typeof data.repoBodyRevision === 'string' && data.repoBodyRevision.trim() ? data.repoBodyRevision.trim() : undefined,
            syncedBody: typeof data.syncedBody === 'string' && data.syncedBody.trim() ? data.syncedBody.trim() : undefined,
            syncedFields: data.syncedFields && typeof data.syncedFields === 'object' && !Array.isArray(data.syncedFields)
                && Object.values(data.syncedFields).every(v => typeof v === 'string')
                ? data.syncedFields as Record<string, string> : undefined,
            origin: typeof data.origin === 'string' && data.origin.trim() ? data.origin.trim() : undefined,
            authorization: typeof data.authorization === 'string' && data.authorization.trim() ? data.authorization.trim() : undefined,
            authorizationNote: typeof data.authorizationNote === 'string' && data.authorizationNote.trim() ? data.authorizationNote.trim() : undefined,
        };
    } catch {
        return null;
    }
}

/**
 * Parse a single intent.md file with YAML frontmatter.
 */
export function readIntentFile(filePath: string): LocalIntent | null {
    if (!fs.existsSync(filePath)) return null;

    try {
        const content = fs.readFileSync(filePath, 'utf-8');
        return parseIntentMarkdown(content, path.basename(filePath, '.md'));
    } catch (e) {
        console.error(`Failed to read intent file ${filePath}:`, e);
        return null;
    }
}

/**
 * Parse intent.md content (frontmatter + body) into a LocalIntent. Pure: no fs, no cwd.
 * Exported so lib/intentMdParseParity.test.ts can hold the web paste-box parser
 * (lib/intentMdParse.ts) to this implementation's behavior on gate-relevant fields.
 */
/**
 * Sections win; frontmatter fills an absence. Mirrors lib/intentMdParse.preferSection.
 *
 * Local mode originally read only files that formatIntentMd wrote, which always carry body
 * sections, so the fallback never fired and was omitted. The preflight CLI broke that
 * assumption: it points this parser at hand-written files, including the frontmatter-only
 * shape the /intentspec starter and `pathmode validate` both bless. Without the fallback the
 * same CLI validated a spec's outcomes as schema-correct and then reported "nothing found"
 * for them, which is the false "you wrote nothing" this codebase has spent a research cycle
 * stamping out.
 */
function preferSection(fromSection: string[], fromFrontmatter: unknown): string[] {
    if (fromSection.length > 0) return fromSection;
    if (!Array.isArray(fromFrontmatter)) return [];
    return fromFrontmatter
        .map((v) => (typeof v === 'string' ? v : coerceItemText(v)))
        .map((v) => v.trim())
        .filter(Boolean);
}

function attachOutcomeMeasurements(
    outcomes: string[],
    rawEntries: unknown,
): Array<string | { text: string; measurement: OutcomeMeasurementDefinition }> {
    if (!Array.isArray(rawEntries)) return outcomes;
    const definitions = new Map<number, OutcomeMeasurementDefinition>();
    for (const raw of rawEntries) {
        const parsed = outcomeMeasurementEntryShape.safeParse(raw);
        if (!parsed.success || parsed.data.outcome >= outcomes.length) continue;
        const { outcome, ...definition } = parsed.data;
        definitions.set(outcome, definition);
    }
    return outcomes.map((text, index) => {
        const measurement = definitions.get(index);
        return measurement ? { text, measurement } : text;
    });
}

/** Coerce a structured frontmatter entry ({text}, {description}) to its text, else ''. */
function coerceItemText(v: unknown): string {
    if (!v || typeof v !== 'object') return '';
    const o = v as Record<string, unknown>;
    for (const key of ['text', 'description', 'title']) {
        if (typeof o[key] === 'string') return o[key] as string;
    }
    return '';
}

/** Frontmatter edge cases in the schema's {scenario, expectedBehavior} shape. */
function frontmatterEdgeCases(v: unknown): { scenario: string; expectedBehavior: string }[] {
    if (!Array.isArray(v)) return [];
    return v
        .map((e) => {
            const o = (e ?? {}) as Record<string, unknown>;
            return {
                scenario: typeof o.scenario === 'string' ? o.scenario.trim() : '',
                expectedBehavior: typeof o.expectedBehavior === 'string' ? o.expectedBehavior.trim()
                    : typeof o.expected_behavior === 'string' ? (o.expected_behavior as string).trim() : '',
            };
        })
        .filter((e) => e.scenario || e.expectedBehavior);
}

export function parseIntentMarkdown(content: string, fallbackId = 'intent'): LocalIntent {
    const { data, content: rawBody } = parseFrontmatter(content);
    const body = stripHtmlComments(stripFencedBlocks(rawBody));
    const sections = splitSections(body);

    // The public schema allows verification as a flat string array; read it as manual checks
    // rather than silently producing {} (the same adapter normalizeSpecForReadiness applies).
    const frontmatterVerification = Array.isArray(data.verification)
        ? { manualChecks: (data.verification as unknown[]).map(v => typeof v === 'string' ? v : coerceItemText(v)).filter(Boolean) } as LocalVerification
        : data.verification && typeof data.verification === 'object'
            ? data.verification as LocalVerification
            : null;
    // Same precedence as every other section: body list, then frontmatter, then body prose.
    const verificationAll = extractVerification(sections);
    const verificationHasList = hasVerificationContent(
        extractVerification(sections, { includeProse: false }),
    );
    const verification = verificationHasList
        ? verificationAll
        : frontmatterVerification && hasVerificationContent(frontmatterVerification)
            ? frontmatterVerification
            : hasVerificationContent(verificationAll)
                ? verificationAll
                : (frontmatterVerification || {});

    const version = Number(data.version);
    const standInHeadings = standInHeadingsIn(sections);

    return {
        id: data.id || fallbackId,
        status: data.status || 'draft',
        version: Number.isFinite(version) && version >= 1 ? version : 1,
        objective: data.objective || extractSection(sections, 'Objective') || '',
        currentState: extractSection(sections, 'Current State') || undefined,
        implementationContext: extractSection(splitSections(rawBody, true), 'Implementation Context') || undefined,
        title: data.title || data.userGoal || extractTitle(body) || 'Untitled Intent',
        stageName: data.stage || undefined,
        severity: data.severity || undefined,
        outcomes: attachOutcomeMeasurements(
            preferListThenFrontmatter(sections, 'Outcomes', data.outcomes),
            data.outcomeMeasurements,
        ),
        decisions: extractDecisions(sections),
        constraints: preferListThenFrontmatter(sections, 'Constraints', data.constraints),
        edgeCases: (() => {
            const all = extractEdgeCases(sections);
            if (extractEdgeCases(sections, { includeProse: false }).length) return all;
            const fromFrontmatter = frontmatterEdgeCases(data.edgeCases);
            if (fromFrontmatter.length) return fromFrontmatter;
            return all;
        })(),
        healthMetrics: preferListThenFrontmatter(sections, 'Health Metrics', data.healthMetrics),
        scope: readFrontmatterScope(data.scope) ?? (extractScope(sections) || undefined),
        verification,
        confirmations: extractConfirmations(sections),
        context: productChoiceContextFromFrontmatter(data),
        ...(standInHeadings.length ? { standInHeadings } : {}),
        source: 'local',
    };
}

// ============================================================
// Markdown Parsing Helpers
// ============================================================

/**
 * Split the markdown body into `## Heading` → body lines. On a duplicate heading the last one
 * wins. `###` is not a section boundary (`^##\s+` cannot match `### `), so sub-headings stay
 * inside their parent section.
 */
/**
 * Remove fenced code blocks before any structural parsing.
 *
 * A spec's fenced blocks are examples and payloads, never spec structure, but the
 * section walker is line-based: a `## ` inside a fence opens a bogus section, and
 * `isListItem` matches `^\s*[-*]\s`, so a C comment line (` * @brief ...`) or a YAML
 * list inside a fence becomes an outcome. Measured in the wild: one OpenSpec change
 * contributed 21 Doxygen `@brief` lines as "outcomes" and passed a gate a reviewer
 * fails it on (docs/research/openspec-corpus-audit.md).
 *
 * Fenced content is dropped from readiness fields so code cannot masquerade as a requirement.
 * Implementation Context is read separately with fences retained: code examples are part of
 * that handoff text, and stripping them would make adoption silently lose implementation detail.
 *
 * Indented (4-space) code blocks are deliberately NOT handled: they are
 * indistinguishable from indented list continuations, and dropping those would lose
 * real content. An unclosed fence swallows the rest of the document, which is what a
 * markdown renderer does, so the parser reads what the author sees.
 */
function stripFencedBlocks(body: string): string {
    const out: string[] = [];
    let fence: { char: string; len: number } | null = null;
    for (const line of body.split('\n')) {
        const marker = line.match(/^\s*(`{3,}|~{3,})/);
        if (marker) {
            const char = marker[1][0];
            const len = marker[1].length;
            if (!fence) { fence = { char, len }; continue; }
            if (char === fence.char && len >= fence.len && /^\s*$/.test(line.slice(marker[0].length))) fence = null;
            continue;
        }
        if (!fence) out.push(line);
    }
    return out.join('\n');
}

/**
 * Remove HTML comments before any structural parsing. Template scaffolds ship guidance inside
 * `<!-- ... -->`, and it is invisible when the markdown renders, so a reader that treats it as
 * content is reading something the author never wrote.
 *
 * Found by running the published preflight over an untouched `pathmode-intent` scaffold: the
 * Objective section held only a comment explaining what an objective is, that comment named "a
 * role, a team, an operator, an agent", and those actor words carried it past
 * `isObjectiveSpecific`. The scaffold reported a PASSING objective nobody had written. A first-run
 * verdict that praises an empty template is worse than one that blocks, because it is confidently
 * wrong at exactly the moment a new user is deciding whether to trust the tool at all.
 *
 * Applied AFTER `stripFencedBlocks`, so a `<!--` appearing as example content inside a fence is
 * already gone and cannot open a comment that eats real prose. An unterminated comment swallows
 * the rest of the document, matching both the fence rule above and what a markdown renderer does:
 * the parser reads what the author sees.
 */
export function stripHtmlComments(body: string): string {
    let withoutClosed = '';
    let from = 0;
    for (;;) {
        const open = body.indexOf('<!--', from);
        const close = open === -1 ? -1 : body.indexOf('-->', open + 4);
        if (close === -1) { withoutClosed += body.slice(from); break; }
        withoutClosed += body.slice(from, open);
        from = close + 3;
    }
    const dangling = withoutClosed.indexOf('<!--');
    return dangling === -1 ? withoutClosed : withoutClosed.slice(0, dangling);
}

function splitSections(body: string, preserveFences = false): Map<string, string[]> {
    const sections = new Map<string, string[]>();
    let current: string[] | null = null;
    let fence: { char: string; len: number } | null = null;
    let inComment = false;

    for (const rawLine of body.split('\n')) {
        let line = rawLine;
        if (preserveFences) {
            if (fence) {
                current?.push(line);
                const closing = line.match(/^\s*(`{3,}|~{3,})\s*$/);
                if (closing && closing[1][0] === fence.char && closing[1].length >= fence.len) fence = null;
                continue;
            }
            // Hide template comments outside code; comment delimiters inside code stay literal.
            line = '';
            let rest = rawLine;
            while (rest) {
                const at = rest.indexOf(inComment ? '-->' : '<!--');
                if (at < 0) { if (!inComment) line += rest; break; }
                if (!inComment) line += rest.slice(0, at);
                rest = rest.slice(at + (inComment ? 3 : 4));
                inComment = !inComment;
            }
            const opening = line.match(/^\s*(`{3,}|~{3,})/);
            if (opening) {
                fence = { char: opening[1][0], len: opening[1].length };
                current?.push(line);
                continue;
            }
        }
        const heading = sectionHeading(line);
        if (heading !== null) {
            current = [];
            sections.set(heading, current);
            continue;
        }
        // An H1 ends the preceding section without opening a new one (it is the intent title).
        if (/^#\s+/.test(line)) {
            current = null;
            continue;
        }
        if (current) current.push(line);
    }

    return sections;
}

function extractTitle(body: string): string {
    const match = body.match(/^#\s+(.+)$/m);
    return match ? match[1].trim() : '';
}

const FIELD_HEADINGS: readonly string[] = [
    'Objective', 'Current State', 'Implementation Context', 'Outcomes',
    DECISIONS_HEADING, 'Constraints', 'Edge Cases', 'Health Metrics', 'Scope', 'Verification', 'Confirmations',
];

/**
 * The other headings a field is read from, tried in order when its own heading is absent
 * (IntentSpec SPEC.md section 2). `Problem` / `Proposed outcome` are Claude Academy's proto-spec
 * vocabulary; `Why` is the What/Why shape of the ADLC explainers built on it. `What` is
 * deliberately NOT an outcomes alias: it usually states the solution, and an outcome is the
 * observable result, so it is a hint-only stand-in (intentspec-format/standInHeadings.ts).
 * Canonical sections remain authoritative, including deliberately empty ones; aliases do not
 * change readiness requirements. lib/intentMdParse.ts mirrors this.
 */
export const SECTION_ALIASES: Readonly<Record<string, readonly string[]>> = {
    Objective: ['Problem', 'Why'],
    Outcomes: ['Proposed outcome'],
};

/**
 * Every `##` heading this parser reads into a field. A section under any other heading is not
 * part of the spec, so a save that rebuilds the file from the spec must carry it across instead
 * of dropping it (author-content.ts). Held to the extractors by local-reader-headings.test.ts.
 */
export const PARSED_SECTION_HEADINGS: readonly string[] = FIELD_HEADINGS
    .flatMap(heading => [heading, ...(SECTION_ALIASES[heading] ?? [])]);

/** The heading a field is read from: its own when present, else its first alias present. */
function headingReadFor(present: { has(heading: string): boolean }, heading: string): string | undefined {
    return [heading, ...(SECTION_ALIASES[heading] ?? [])].find(candidate => present.has(candidate));
}

/** Frontmatter keys of the list fields parseIntentMarkdown reads with preferListThenFrontmatter. */
const LIST_FIELD_FRONTMATTER: Readonly<Record<string, string>> = {
    Outcomes: 'outcomes',
    Constraints: 'constraints',
    'Health Metrics': 'healthMetrics',
};

/**
 * The headings whose sections the parser reads in `content`, a whole intent.md, split exactly as
 * parseIntentMarkdown splits it. A listed heading can still go unread:
 *   - an alias is shadowed by any heading tried before it for the same field, so a file with both
 *     `## Objective` and `## Problem` reads the first and never the second;
 *   - a frontmatter objective shadows every objective heading (the scalar precedence);
 *   - a frontmatter scope shadows `## Scope`, which the standard does not define;
 *   - frontmatter shadows a list field's section when that section holds no list item
 *     (listSectionWins), so a prose `## Proposed outcome` beside frontmatter `outcomes` is unread.
 * Edge Cases and Verification apply their own frontmatter rules and have no aliases; the writer
 * emits both headings, so a save never needs to judge them here.
 */
export function readSectionHeadings(content: string): Set<string> {
    const { data, content: rawBody } = parseFrontmatter(content);
    const sections = splitSections(stripHtmlComments(stripFencedBlocks(rawBody)));
    const read = new Set<string>();
    for (const heading of FIELD_HEADINGS) {
        if (heading === 'Objective' && data.objective) continue;
        if (heading === 'Scope' && readFrontmatterScope(data.scope)) continue;
        const listKey = LIST_FIELD_FRONTMATTER[heading];
        if (listKey && !listSectionWins(sections, heading, data[listKey])) continue;
        const from = headingReadFor(sections, heading);
        if (from !== undefined) read.add(from);
    }
    return read;
}

function sectionLines(sections: Map<string, string[]>, heading: string): string[] {
    const from = headingReadFor(sections, heading);
    return from === undefined ? [] : sections.get(from)!;
}

function extractSection(sections: Map<string, string[]>, heading: string): string {
    return sectionLines(sections, heading).join('\n').trim();
}

/** Strip a list marker and an optional `[ ]` / `[x]` checkbox from a line. */
function stripListMarker(line: string): string {
    return line.replace(/^\s*[-*]\s+(\[.\]\s+)?/, '').trim();
}

/** Append a wrapped line. Only new text is collapsed, or thousands of lines cost quadratic time. */
function foldLine(item: string, line: string, folded: boolean): string {
    return `${folded ? item : item.replace(/\s+/g, ' ')} ${line.trim().replace(/\s+/g, ' ')}`;
}

function isListItem(line: string): boolean {
    return /^\s*[-*]\s/.test(line);
}

/**
 * Structure and generated captions are not content; everything else under a heading is.
 *
 * Two distinct exclusions, and they are not the same rule:
 *
 * A heading line is structure. `splitSections` only opens a section on `^## `, so a `### Regression
 * checks` subheading falls through as a body line, and treating it as prose made the HEADING an
 * executable check: a `## Verification` containing nothing but subheadings passed the gate.
 *
 * A generated caption is ours, not the author's, and the registry in serializeIntentMd.ts names
 * exactly which strings those are. This deliberately does NOT exclude all italic prose: an author
 * writing `*Must not slow down page load.*` under Constraints means it, and reporting that section
 * as absent is the accusation the four-state gate exists to stop making.
 */
function isNotContent(line: string): boolean {
    return /^#{1,6}\s/.test(line.trim()) || isGeneratedCaption(line);
}

/**
 * Items in a section, preserving what the author actually wrote.
 *
 * List items keep their existing boundaries: one item per marker, with an indented
 * continuation line folded into the item it wraps. A run of unindented non-list lines is one
 * paragraph, and one paragraph is one item; blank lines separate paragraphs. Prose is never
 * split into sentences, so an author who writes two independently checkable outcomes as two
 * paragraphs gets two items and one who writes them as a single block gets one.
 *
 * Before this, a `.filter(isListItem)` dropped every prose line here and the gates then
 * reported the section as `absent`, which told an author who had written a constraint in prose
 * that they had written nothing. Preserving the text is what lets readiness say `unconfirmed`
 * and quote it back instead. The gates themselves are unchanged: nothing about the parse
 * relaxes a threshold, and a formatting choice never earns a pass it would not otherwise get.
 */
function extractItemsSection(
    sections: Map<string, string[]>,
    heading: string,
    { includeProse = true }: { includeProse?: boolean } = {},
): string[] {
    const items: string[] = [];
    let paragraph: string[] = [];
    let lastWasListItem = false;
    let folded = false;

    const flushParagraph = () => {
        const text = paragraph.join(' ').replace(/\s+/g, ' ').trim();
        if (text) items.push(text);
        paragraph = [];
    };

    for (const line of sectionLines(sections, heading)) {
        if (!line.trim()) {
            flushParagraph();
            lastWasListItem = false;
            continue;
        }

        // Structure and generated captions are checked FIRST, so neither can be folded into the
        // item above it or accumulated into a paragraph. A subheading is not a wrapped bullet.
        if (isNotContent(line)) {
            flushParagraph();
            lastWasListItem = false;
            continue;
        }

        if (isListItem(line)) {
            flushParagraph();
            const text = stripListMarker(line);
            lastWasListItem = Boolean(text);
            folded = false;
            if (text) items.push(text);
            continue;
        }

        // A non-blank line straight after a list item is that item's wrapped text, not a new
        // item. Markdown lazy continuation does not require indentation, and requiring it let a
        // hard-wrapped bullet split into two items: wrapping must never manufacture an outcome
        // that clears the two-outcome gate. A blank line is what ends an item. This runs
        // whatever `includeProse` says, because wrapped text belongs to the list item, not to
        // the prose the flag governs.
        if (lastWasListItem && items.length) {
            items[items.length - 1] = foldLine(items[items.length - 1], line, folded);
            folded = true;
            continue;
        }

        if (!includeProse) {
            flushParagraph();
            lastWasListItem = false;
            continue;
        }

        lastWasListItem = false;
        paragraph.push(line.trim());
    }
    flushParagraph();

    return items;
}

/**
 * Parse `## Decisions & Ruled-Out Alternatives` entries written by `decisionLines()`:
 *   - **choice** (instead of: ruledOut) — reason
 * The separator is an em dash when written by us; a plain hyphen is accepted for hand-edited files.
 */
/**
 * A section that has list items owns the field, prose included. A section that is prose only
 * yields to frontmatter, and is read only when there is no frontmatter to yield to.
 *
 * The middle step is the published normalization rule, conformance case "list fallback: a
 * section with no list items does not override frontmatter": prose under a heading must not
 * erase a structured frontmatter value. It is a rule about OVERRIDE, not about ignoring prose,
 * so a section mixing a bullet and a paragraph keeps both. The last step is the defect this
 * change exists for: with nothing in frontmatter either, prose used to vanish and the gate
 * reported the section as `absent`, telling the author they had written nothing.
 */
/**
 * Whether a list field is read from its section rather than from frontmatter: a section list
 * overrides frontmatter, section prose does not. The one statement of that rule, shared by the
 * parser (preferListThenFrontmatter) and by readSectionHeadings, so a save judges a section read
 * exactly when the parser reads it.
 */
function listSectionWins(sections: Map<string, string[]>, heading: string, fromFrontmatter: unknown): boolean {
    return extractItemsSection(sections, heading, { includeProse: false }).length > 0
        || preferSection([], fromFrontmatter).length === 0;
}

function preferListThenFrontmatter(
    sections: Map<string, string[]>,
    heading: string,
    fromFrontmatter: unknown,
): string[] {
    return listSectionWins(sections, heading, fromFrontmatter)
        ? extractItemsSection(sections, heading)
        : preferSection([], fromFrontmatter);
}

function extractDecisions(sections: Map<string, string[]>): LocalDecision[] {
    const out: LocalDecision[] = [];
    let last: LocalDecision | undefined;

    for (const line of sectionLines(sections, DECISIONS_HEADING)) {
        if (!isListItem(line)) continue;
        const clean = stripListMarker(line);
        // The writer's `  - reopen if: …` sub-bullet belongs to the decision directly above it.
        // Dropping it made every rewrite that read the log back strip a trigger the record holds.
        const reopen = /^\s/.test(line) ? clean.match(/^reopen if:\s*(.+)$/i) : null;
        if (reopen) {
            if (last) last.reopenTrigger = reopen[1].trim();
            continue;
        }
        last = undefined;
        // `.*?` rather than `[^)]*`: a ruled-out alternative may contain parentheses ("(currentPeriodEnd)"),
        // and the old class dropped the whole decision, so a re-save that read the log back lost it.
        const match = clean.match(/^\*\*(.+?)\*\*\s*(?:\(instead of:\s*(.*?)\)\s*)?[—–-]\s*(.+)$/);
        if (!match) continue;
        const choice = match[1].trim();
        const ruledOut = match[2]?.trim();
        const reason = match[3].trim();
        if (!choice || !reason) continue;
        last = ruledOut ? { choice, ruledOut, reason } : { choice, reason };
        out.push(last);
    }

    return out;
}

function extractEdgeCases(
    sections: Map<string, string[]>,
    opts: { includeProse?: boolean } = {},
): { scenario: string; expectedBehavior: string }[] {
    const cases: { scenario: string; expectedBehavior: string }[] = [];

    // Items come from the shared reader, so a prose paragraph is an item exactly as a bullet is
    // and the pair patterns below are applied to both. Nothing here depends on the formatting.
    for (const clean of extractItemsSection(sections, 'Edge Cases', opts)) {
        // Pattern: **scenario**: expected behavior
        const match = clean.match(/^\*\*(.+?)\*\*:\s*(.+)$/);
        if (match) {
            cases.push({ scenario: match[1], expectedBehavior: match[2] });
            continue;
        }
        // Pattern: scenario -> expected behavior. ASCII `->` was added 2026-08-30 when the
        // published normalization corpus caught this parser and the IntentSpec reference
        // disagreeing: the reference took `->`, this took `→` and `:`. Accepting all three is
        // the widening that makes the spec true rather than aspirational (SPEC.md section 2).
        // The first separator after the first character; no lazy regex, for the reason above
        // sectionHeading.
        const separator = clean.slice(1).match(/->|→|:/);
        const at = separator ? separator.index! + 1 : -1;
        const behavior = separator ? clean.slice(at + separator[0].length).trim() : '';
        if (behavior) {
            cases.push({ scenario: clean.slice(0, at).trim(), expectedBehavior: behavior });
            continue;
        }
        // No pair in it. Keep the scenario so readiness can quote it back and ask for the
        // expected behavior, and leave `expectedBehavior` empty: the gate requires both, so an
        // unpaired item cannot pass, and no behavior is invented for the author. Dropping it,
        // which is what happened before, reported the section as absent instead.
        cases.push({ scenario: clean, expectedBehavior: '' });
    }

    return cases;
}

/**
 * Extract Scope section with **In scope:** and **Out of scope:** sub-lists.
 * Matches the format emitted by formatIntentMd().
 */
function extractScope(sections: Map<string, string[]>): { inScope?: string[]; outOfScope?: string[] } | null {
    const lines = sectionLines(sections, 'Scope');
    if (lines.length === 0) return null;

    const inScope: string[] = [];
    const outOfScope: string[] = [];
    let target: string[] | null = null;

    for (const line of lines) {
        const trimmed = line.trim();
        if (/^\*\*In scope[:*]*/i.test(trimmed)) { target = inScope; continue; }
        if (/^\*\*Out of scope[:*]*/i.test(trimmed)) { target = outOfScope; continue; }
        if (target && isListItem(line)) {
            const item = stripListMarker(line);
            if (item) target.push(item);
        }
    }

    if (inScope.length === 0 && outOfScope.length === 0) return null;
    const result: { inScope?: string[]; outOfScope?: string[] } = {};
    if (inScope.length > 0) result.inScope = inScope;
    if (outOfScope.length > 0) result.outOfScope = outOfScope;
    return result;
}

/** Canonical kind labels written by `VERIFICATION_KIND_LABELS` in intent-compiler.ts. */
const VERIFICATION_LABEL_TO_KIND: Record<string, LocalVerificationKind> = {
    'fastest check': 'fastest',
    'shipped signal': 'shipped-signal',
    'regression guard': 'regression-guard',
    'manual check': 'manual',
    'automated test': 'test',
};

/** Legacy bucket labels from older intent.md files. Checked after the canonical labels. */
const LEGACY_VERIFICATION_LABELS: [RegExp, 'e2eTests' | 'unitTests' | 'manualChecks'][] = [
    [/^e2e tests?$/i, 'e2eTests'],
    [/^unit tests?$/i, 'unitTests'],
    [/^manual checks$/i, 'manualChecks'],
];

/** Inverse of `renderCheckLine()`: `description (verifies: X) [passing]`. */
function parseCheckLine(text: string): { description: string; status?: 'unknown' | 'passing' | 'failing'; verifies?: string } {
    let rest = text.trim();
    let status: 'unknown' | 'passing' | 'failing' | undefined;
    let verifies: string | undefined;

    const statusMatch = rest.match(/\[(unknown|passing|failing)\]$/i);
    if (statusMatch) {
        status = statusMatch[1].toLowerCase() as 'unknown' | 'passing' | 'failing';
        rest = rest.slice(0, statusMatch.index).trim();
    }

    if (rest.endsWith(')')) {
        // Its value holds no `)`, so it starts after the one before last.
        const from = rest.lastIndexOf(')', rest.length - 2) + 1;
        const open = rest.slice(from).search(/\(verifies:/i);
        if (open !== -1) {
            const value = rest.slice(from + open + '(verifies:'.length, -1).trim();
            if (value) verifies = value;
            rest = rest.slice(0, from + open).trim();
        }
    }

    return { description: rest, status, verifies };
}

/** Read a `**Label**:` heading inside the Verification section. */
function parseVerificationLabel(line: string): string | null {
    const match = line.trim().match(/^\*\*(.+?)\*\*\s*(?::\s*)?$/);
    return match ? match[1].trim() : null;
}

/**
 * Extract the Verification section. Canonical kind labels ("Fastest check", "Shipped signal",
 * "Regression guard", "Manual check", "Automated test") become `checks[]`; legacy labels
 * ("E2E Tests", "Unit Tests", "Manual Checks") keep their string-array buckets, which
 * `toVerificationChecks()` in intent-compiler.ts adapts on read.
 */
function extractVerification(
    sections: Map<string, string[]>,
    { includeProse = true }: { includeProse?: boolean } = {},
): LocalVerification {
    const lines = sectionLines(sections, 'Verification');
    if (lines.length === 0) return {};

    const result: LocalVerification = {};
    let currentKind: LocalVerificationKind | null = null;
    let currentLegacy: 'e2eTests' | 'unitTests' | 'manualChecks' | null = null;
    let sawLabel = false;

    // Prose is preserved here on the same terms as everywhere else: a run of unindented
    // non-list lines is one paragraph and one check, attributed to the bucket it was written
    // under, and an indented wrap folds into the check above it rather than becoming a check of
    // its own. A bullet parses exactly as it did before.
    const paragraph: string[] = [];
    // A holder, not a bare `let`: TypeScript narrows a variable assigned only inside
    // closures down to its initializer, and the call below then reads as `never`.
    const last: { append: ((extra: string) => void) | null } = { append: null };

    const pushText = (text: string) => {
        if (currentKind) {
            const { description, status, verifies } = parseCheckLine(text);
            if (!description) { last.append = null; return; }
            const check: LocalVerificationCheck = { kind: currentKind, description };
            if (status) check.status = status;
            if (verifies) check.verifies = verifies;
            (result.checks ||= []).push(check);
            let folded = false;
            last.append = (extra) => { check.description = foldLine(check.description, extra, folded); folded = true; };
            return;
        }
        const bucket = currentLegacy
            ? (result[currentLegacy] ||= [])
            // IntentSpec labels are optional. Treat an ungrouped item as a manual check so a
            // valid flat `## Verification` section survives adoption instead of disappearing.
            : sawLabel ? null : (result.manualChecks ||= []);
        if (!bucket) { last.append = null; return; }
        bucket.push(text);
        let folded = false;
        last.append = (extra) => { bucket[bucket.length - 1] = foldLine(bucket[bucket.length - 1], extra, folded); folded = true; };
    };

    const flushParagraph = () => {
        const text = paragraph.join(' ').replace(/\s+/g, ' ').trim();
        paragraph.length = 0;
        if (text) pushText(text);
    };

    for (const line of lines) {
        const label = parseVerificationLabel(line);
        if (label) {
            // Flush before switching buckets so the paragraph lands under the label it was
            // written beneath, not the next one.
            flushParagraph();
            last.append = null;
            sawLabel = true;
            const kind = VERIFICATION_LABEL_TO_KIND[label.toLowerCase()];
            if (kind) {
                currentKind = kind;
                currentLegacy = null;
                continue;
            }
            const legacy = LEGACY_VERIFICATION_LABELS.find(([re]) => re.test(label));
            if (legacy) {
                currentKind = null;
                currentLegacy = legacy[1];
                if (!result[currentLegacy]) result[currentLegacy] = [];
                continue;
            }
            // Unknown bold label — stop attributing lines to the previous bucket.
            currentKind = null;
            currentLegacy = null;
            continue;
        }

        if (!line.trim()) {
            flushParagraph();
            last.append = null;
            continue;
        }

        // Structure first, so a `### Regression checks` subheading under `## Verification` can
        // neither become a check of its own nor be folded into the check above it. It used to
        // become one, and a Verification section holding nothing but subheadings passed.
        if (isNotContent(line)) {
            flushParagraph();
            last.append = null;
            continue;
        }

        if (isListItem(line)) {
            flushParagraph();
            const text = stripListMarker(line);
            if (!text) { last.append = null; continue; }
            pushText(text);
            continue;
        }

        // Lazy continuation, as above: a wrapped check is one check.
        if (last.append) {
            last.append(line.trim());
            continue;
        }

        if (!includeProse) {
            flushParagraph();
            continue;
        }

        paragraph.push(line.trim());
    }
    flushParagraph();

    return result;
}

function hasVerificationContent(v: LocalVerification): boolean {
    return !!(v.checks?.length || v.e2eTests?.length || v.unitTests?.length || v.manualChecks?.length);
}
