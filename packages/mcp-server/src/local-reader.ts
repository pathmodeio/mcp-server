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
import {
    contentOf, headingOf, headingReadFor, isListItem, itemsOf, itemText, plainText, notInEffect, SECTION_ALIASES,
    sectionOf, splitEdgeCase, splitFrontmatter, splitSections as splitFormatSections, titleOf, unreadTextIn, type UnreadText,
} from '../../intentspec-format/normalize';
import { scanBody } from '../../intentspec-format/bodyLines';
import { edgeCaseOf, measuredOutcomes } from '../../intentspec-format/productItems';
import { isGeneratedCaption } from '../../intentspec-format/serializeIntentMd';
import { refuseExpandingAliases, refuseOversizedFile } from '../../intentspec-format/frontmatterGuards';
import { hasVerificationContent, verificationOf, type VerificationSection } from '../../intentspec-format/verificationSection';
import { productChoiceContextFromFrontmatter } from '../../intentspec-format/briefChoices';
import { standInHeadingsIn } from '../../intentspec-format/standInHeadings';
import { readFrontmatterScope, readScopeSection, type IntentScope } from '../../intentspec-format/scope';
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

export function parseFrontmatter(raw: string): matter.GrayMatterFile<string> {
    // Here and not in the callers: one read the fields from normalized text and another the id from the
    // raw file, so a stray carriage return after `---` hid the id and skipped the revision check
    // (review of 2026-12-24).
    const content = plainText(raw);
    const language = detectFrontmatterLanguage(content);
    if (language !== null && !ALLOWED_FRONTMATTER_LANGUAGES.has(language)) {
        throw new Error(
            `Refusing to parse "${language}" front matter: only YAML and JSON front matter is supported.`
        );
    }

    refuseOversizedFile(content);

    // gray-matter ends the block at any line that starts with `---`, and reads a block that never ends
    // as if the whole document were YAML. The format does neither (SPEC.md section 5).
    if (language === '') {
        const { yaml, closed } = splitFrontmatter(content);
        if (!closed || /^---/m.test(yaml ?? '')) {
            throw new Error('The front matter is not closed: it must end with a line that is exactly ---.');
        }
    }

    const parsed = matter(content, {
        engines: { javascript: refuseEngine, js: refuseEngine },
    });
    if (parsed.data === null || parsed.data === undefined) parsed.data = {};
    if (typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
        throw new Error('The front matter is not a set of fields such as "id: my-intent".');
    }
    refuseExpandingAliases(parsed.data);
    return parsed;
}

/** A settled choice plus the alternative it ruled out. Text only — local mode has no evidence store. */
export interface LocalDecision {
    choice: string;
    ruledOut?: string;
    reason: string;
    reopenTrigger?: string;
}

export type LocalVerification = VerificationSection;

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

/** Whether the reader takes this line of `## Confirmations`. */
export const isConfirmationLine = (line: string) => CONFIRMATION_HEADER_RE.test(line.trim()) || CONFIRMATION_FIELD_RE.test(line);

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
    /** What the text says that is not in effect, one sentence each. Parse metadata, never written to a file. */
    notInEffect?: string[];
    /** Text in the list sections that is not an item, so it counts for nothing. Parse metadata. */
    unreadText?: UnreadText[];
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
    positions: number[],
): Array<string | { text: string; measurement: OutcomeMeasurementDefinition }> {
    if (!Array.isArray(rawEntries)) return outcomes;
    const definitions = new Map<number, OutcomeMeasurementDefinition>();
    for (const raw of rawEntries) {
        const parsed = outcomeMeasurementEntryShape.safeParse(raw);
        if (!parsed.success) continue;
        const { outcome, ...definition } = parsed.data;
        // Outcomes from the frontmatter have no section to be counted in.
        definitions.set(positions.length ? positions[outcome] : outcome, definition);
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
    const body = contentOf(rawBody);
    const sections = splitSections(body);
    const withFences = splitSections(rawBody, true);

    // The public schema allows verification as a flat string array; read it as manual checks
    // rather than silently producing {} (the same adapter normalizeSpecForReadiness applies).
    const frontmatterVerification = Array.isArray(data.verification)
        ? { manualChecks: (data.verification as unknown[]).map(v => typeof v === 'string' ? v : coerceItemText(v)).filter(Boolean) } as LocalVerification
        : data.verification && typeof data.verification === 'object'
            ? data.verification as LocalVerification
            : null;
    // Same precedence as every other list: section items, then frontmatter.
    const sectionVerification = verificationOf(sectionOf(sections, 'Verification'));
    const verification = hasVerificationContent(sectionVerification) ? sectionVerification : (frontmatterVerification || {});

    const version = Number(data.version);
    const standInHeadings = standInHeadingsIn(sections);
    const frontmatterCases = frontmatterEdgeCases(data.edgeCases);
    const ignored = notInEffect(body, sections, readFrontmatterScope(data.scope), frontmatterCases.length > 0);
    const unreadText = unreadTextIn(sections, isGeneratedCaption);

    return {
        id: data.id || fallbackId,
        status: data.status || 'draft',
        version: Number.isFinite(version) && version >= 1 ? version : 1,
        objective: data.objective || extractSection(sections, 'Objective') || '',
        // Neither is a field of the format, so their fenced blocks are kept.
        currentState: extractSection(withFences, 'Current State') || undefined,
        implementationContext: extractSection(withFences, 'Implementation Context') || undefined,
        title: data.title || data.userGoal || extractTitle(body) || 'Untitled Intent',
        stageName: data.stage || undefined,
        severity: data.severity || undefined,
        outcomes: attachOutcomeMeasurements(
            listField(sections, 'Outcomes', data.outcomes),
            data.outcomeMeasurements,
            measuredOutcomes(sectionOf(sections, 'Outcomes')),
        ),
        decisions: extractDecisions(sections),
        constraints: listField(sections, 'Constraints', data.constraints),
        edgeCases: edgeCasesOf(sections, frontmatterCases),
        healthMetrics: listField(sections, 'Health Metrics', data.healthMetrics),
        scope: readFrontmatterScope(data.scope) ?? (extractScope(sections) || undefined),
        verification,
        confirmations: extractConfirmations(sections),
        context: productChoiceContextFromFrontmatter(data),
        ...(standInHeadings.length ? { standInHeadings } : {}),
        ...(ignored.length ? { notInEffect: ignored } : {}),
        ...(unreadText.length ? { unreadText } : {}),
        source: 'local',
    };
}

// ============================================================
// Markdown Parsing Helpers
// ============================================================

/** Sections as normalize.ts splits them, or with fenced blocks kept as text. */
function splitSections(body: string, preserveFences = false): Map<string, string[]> {
    if (!preserveFences) return splitFormatSections(body);
    const sections = new Map<string, string[]>();
    let current: string[] | null = null;
    for (const { raw, text, heading, fenced } of scanBody(body).lines) {
        if (!heading || heading.level > 2) { current?.push(fenced ? raw : text); continue; }
        current = heading.level === 2 && heading.text ? [] : null;
        if (current) sections.set(heading.text, current);
    }
    return sections;
}

const extractTitle = (body: string): string => titleOf(body) ?? '';

const FIELD_HEADINGS: readonly string[] = [
    'Objective', 'Current State', 'Implementation Context', 'Outcomes',
    DECISIONS_HEADING, 'Constraints', 'Edge Cases', 'Health Metrics', 'Scope', 'Verification', 'Confirmations',
];

/**
 * Every `##` heading this parser reads into a field. A section under any other heading is not
 * part of the spec, so a save that rebuilds the file from the spec must carry it across instead
 * of dropping it (author-content.ts). Held to the extractors by local-reader-headings.test.ts.
 */
export const PARSED_SECTION_HEADINGS: readonly string[] = FIELD_HEADINGS
    .flatMap(heading => [heading, ...(SECTION_ALIASES[heading] ?? [])]);

/** Frontmatter keys of the list fields parseIntentMarkdown reads with listField. */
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
 *   - a frontmatter scope shadows `## Scope` (SPEC.md section 5);
 *   - frontmatter shadows a list field's section when that section holds no list item
 *     (sectionWins), so a prose `## Proposed outcome` beside frontmatter `outcomes` is unread.
 * Edge Cases and Verification apply their own frontmatter rules and have no aliases; the writer
 * emits both headings, so a save never needs to judge them here.
 */
export function readSectionHeadings(content: string): Set<string> {
    const { data, content: rawBody } = parseFrontmatter(content);
    const sections = splitSections(contentOf(rawBody));
    const read = new Set<string>();
    for (const heading of FIELD_HEADINGS) {
        if (heading === 'Objective' && data.objective) continue;
        if (heading === 'Scope' && readFrontmatterScope(data.scope)) continue;
        const listKey = LIST_FIELD_FRONTMATTER[heading];
        if (listKey && !sectionWins(sections, heading, data[listKey])) continue;
        const from = headingReadFor(sections, heading);
        if (from !== undefined) read.add(from);
    }
    return read;
}

function extractSection(sections: Map<string, string[]>, heading: string): string {
    return sectionOf(sections, heading).join('\n').trim();
}

/**
 * Parse `## Decisions & Ruled-Out Alternatives` entries written by `decisionLines()`:
 *   - **choice** (instead of: ruledOut) — reason
 * The separator is an em dash when written by us; a plain hyphen is accepted for hand-edited files.
 */
/**
 * Whether a list field is read from its section: section items win over frontmatter, and a section
 * without one does not (SPEC.md section 5). Shared by the parser and by readSectionHeadings, so a save
 * judges a section read exactly when the parser reads it.
 */
function sectionWins(sections: Map<string, string[]>, heading: string, fromFrontmatter: unknown): boolean {
    return itemsOf(sectionOf(sections, heading)).length > 0 || preferSection([], fromFrontmatter).length === 0;
}

function listField(sections: Map<string, string[]>, heading: string, fromFrontmatter: unknown): string[] {
    return preferSection(itemsOf(sectionOf(sections, heading)), fromFrontmatter);
}

const DECISION = /^\*\*(.+?)\*\*\s*(?:\(instead of:\s*(.*?)\)\s*)?[—–-]\s*(.+)$/;
/** The pattern tries every start and end, so a line far longer than any decision is not one. */
const decisionIn = (text: string) => (text.length <= 20_000 ? text.match(DECISION) : null);
const REOPEN = /^reopen if:\s*(.+)$/i;

/** Whether extractDecisions reads this line of the section. A save names the ones it does not. */
export function isDecisionLine(line: string): boolean {
    return isListItem(line) && (!!decisionIn(itemText(line)) || (/^\s/.test(line) && REOPEN.test(itemText(line))));
}

function extractDecisions(sections: Map<string, string[]>): LocalDecision[] {
    const out: LocalDecision[] = [];
    let last: LocalDecision | undefined;

    for (const line of sectionOf(sections, DECISIONS_HEADING)) {
        if (!isListItem(line)) continue;
        const clean = itemText(line);
        // The writer's `  - reopen if: …` sub-bullet belongs to the decision directly above it.
        // Dropping it made every rewrite that read the log back strip a trigger the record holds.
        const reopen = /^\s/.test(line) ? clean.match(REOPEN) : null;
        if (reopen) {
            if (last) last.reopenTrigger = reopen[1].trim();
            continue;
        }
        last = undefined;
        // `.*?` rather than `[^)]*`: a ruled-out alternative may contain parentheses ("(currentPeriodEnd)"),
        // and the old class dropped the whole decision, so a re-save that read the log back lost it.
        const match = decisionIn(clean);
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

/**
 * Edge cases with both halves, from the section and else from frontmatter. An item that names only a
 * scenario is not one, but it stays in the list with an empty behavior, so readiness can quote it back
 * and ask. The gate needs both halves, so it cannot pass, and nothing is invented for the author.
 */
function edgeCasesOf(
    sections: Map<string, string[]>,
    fromFrontmatter: { scenario: string; expectedBehavior: string }[],
): { scenario: string; expectedBehavior: string }[] {
    const items = itemsOf(sectionOf(sections, 'Edge Cases'));
    if (!items.some(splitEdgeCase) && fromFrontmatter.length) return fromFrontmatter;
    return items.map(edgeCaseOf);
}

/**
 * Extract Scope section with **In scope:** and **Out of scope:** sub-lists.
 * Matches the format emitted by formatIntentMd().
 */
function extractScope(sections: Map<string, string[]>): IntentScope | null {
    return readScopeSection(sectionOf(sections, 'Scope'));
}

