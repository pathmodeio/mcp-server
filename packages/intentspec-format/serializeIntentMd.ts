/**
 * serializeIntentMd — the one implementation of the intent.md file format.
 *
 * Two writers used to exist: `lib/agentPromptGenerator.ts` (cloud exports, browser downloads) and
 * `packages/mcp-server/src/intent-compiler.ts` (every local, keyless write). They diverged in BOTH
 * directions, and the divergence cost more than tidiness:
 *
 *   - the cloud writer emitted no `## Confirmations`, so a human's authenticated confirmation died
 *     at the boundary and never reached the repo;
 *   - the local writer emitted no authorization gate, so an agent proposal still pending human
 *     judgment lost its DO-NOT-IMPLEMENT banner on the next local save.
 *
 * Both are the same failure: judgment recorded in one place not travelling to the other. This
 * module emits the union, and `serializer-parity.test.ts` holds the two callers to it.
 *
 * No Node or environment-dependent imports. The local writer is bundled by ncc into a published npm package that
 * must run keyless and offline, and the cloud writer is reached from `'use client'` components — so
 * a single node builtin here (`crypto`, say) would break the browser bundle. Callers compute their
 * own environment-specific values (id minting, readiness verdicts, evidence resolution) and hand
 * the results in as plain data.
 */

import { intakeReviewForExport, intakeReviewPending, INTAKE_REVIEW_REQUIRED } from './intakeReview';
// ── Input shapes ────────────────────────────────────────────────────────────
//
// Deliberately structural rather than imported: the app's `IntentSpec` and the package's
// `IntentFields` are different types describing the same thing, and this module has to accept
// both without depending on either.

/** Evidence refs are PRE-RESOLVED by the caller. Resolution needs an evidence store; formatting
 *  does not, and only formatting belongs here. */
export interface SerializableOutcome {
    id?: string;
    text: string;
    /** Formatted inline evidence references, e.g. `complaint: "checkout times out"`. */
    backedBy?: string[];
    measurement?: SerializableOutcomeMeasurementDefinition;
}

export interface SerializableOutcomeMeasurementDefinition {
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

export interface SerializableConstraint {
    text: string;
    backedBy?: string[];
}

export interface SerializableEdgeCase {
    scenario: string;
    expectedBehavior: string;
    backedBy?: string[];
}

export interface SerializableDecision {
    choice?: string;
    ruledOut?: string;
    reason?: string;
    /** What would justify reopening a settled decision. Cloud-side only today. */
    reopenTrigger?: string;
}

export interface SerializableVerificationCheck {
    kind?: string;
    description?: string;
    status?: string;
    verifies?: string;
}

export interface SerializableEvidence {
    type?: string;
    content?: string;
    source?: string;
    severity?: string;
}

/** Product/space framing. Cloud-only today: keyless mode has no product record to draw it from. */
export interface SerializableSpaceContext {
    name?: string;
    productVision?: string;
    northStar?: string;
    targetAudience?: string;
    constraints?: string[];
    principles?: string[];
}

export interface SerializableConfirmation {
    dimension?: string;
    kind?: string;
    by?: string;
    actor?: string;
    problem?: string;
    outcome?: string;
    observable?: string;
    reason?: string;
    anchor?: string;
    at?: string;
}

export interface SerializableIntent {
    context?: { briefChoices?: unknown[]; briefChoiceReadinessUnknown?: boolean; intake?: unknown; intakeReview?: unknown };
    id?: string;
    title?: string;
    objective?: string;
    currentState?: string;
    outcomes?: (string | SerializableOutcome)[];
    decisions?: SerializableDecision[];
    constraints?: (string | SerializableConstraint)[];
    edgeCases?: SerializableEdgeCase[];
    healthMetrics?: string[];
    scope?: { inScope?: string[]; outOfScope?: string[] } | null;
    verification?: {
        checks?: SerializableVerificationCheck[];
        manualChecks?: string[];
        unitTests?: string[];
        e2eTests?: string[];
    } | null;
    /** Agent-gathered repo context, as prose. Wins over the structured object when both exist. */
    implementationContextText?: string;
    implementationContext?: {
        relevantAreas?: { path?: string; reason?: string }[];
        currentBehavior?: string;
        risks?: string[];
        verificationSuggestions?: string[];
    } | null;
    /** Readiness judgments recorded against this spec's text. Emitted last; see below. */
    confirmations?: SerializableConfirmation[];
}

export interface SerializeIntentMdOptions {
    /** Keep draft records round-trippable while explicitly blocking implementation. */
    reviewOnly?: boolean;
    /** Advisory export snapshot, not readiness confirmations or an authorization record.
     * Callers derive liveness; private reviewer names and reasons never enter this shape. */
    claimJudgments?: { claim: string; currentText: string; judgment: 'confirmed' | 'rejected'; changedSinceJudged: boolean }[];
    version?: number;
    status?: string;
    /** ISO timestamps. Emitted only when the caller supplies them. */
    created?: string;
    updated?: string;
    /** Preflight verdict line ("passed 6/6" / "failed 4/6 — blocking: …"), recomputed at write. */
    readiness?: string;
    /** Canonical record URL. Omitted when this file is the only copy. */
    source?: string;
    /** The server's opaque content token, carried verbatim. See IntentMdOptions in intent-compiler. */
    specVersion?: string;
    /** The repository-body revision the server reported when this file was last synced. Carried
     *  verbatim and informational: whether the file is current is decided by comparing bodies,
     *  never by this stamp (packages/mcp-server/src/revision-sync.ts). */
    repoBodyRevision?: string;
    /** A local fingerprint of the managed fields as last written by a sync. Client bookkeeping that
     *  detects later local edits; never sent anywhere and never compared with a hosted value. */
    syncedBody?: string;
    /** Per-field fingerprints from the same write as `syncedBody`, so a pull that replaces local edits
     *  can name only the fields edited locally. Client bookkeeping, never sent. */
    syncedFields?: Record<string, string>;
    /** How this spec came to exist. Only 'agent' changes what is rendered (the gate). */
    origin?: string | null;
    /** Human verdict on an agent proposal: 'authorized' | 'rejected' | undefined (pending). */
    authorization?: string | null;
    /** The reviewer's note. `null` clears it: the key is simply not emitted, which is what lets an
     *  authorized spec stop carrying the rejection note it used to have. */
    authorizationNote?: string | null;
    severity?: string;
    space?: SerializableSpaceContext | null;
    /** Rendered as `## Supporting Evidence` and counted into the `evidenceCount` frontmatter key. */
    evidence?: SerializableEvidence[];
}

// ── Small helpers ───────────────────────────────────────────────────────────

export const CLAIM_JUDGMENT_GUIDANCE = 'Claim judgments are advisory: they neither authorize nor block implementation. Whole-proposal authorization governs implementation of the exact revision, subject to the other readiness gates. Preserve reviewer feedback; propose corrections for review rather than silently changing the authorized scope.';

/** Repository-safe pointer to hosted judgment, deliberately separate from ## Confirmations. */
export function renderClaimJudgmentSummary(judgments: SerializeIntentMdOptions['claimJudgments'], source?: string): string {
    if (!judgments?.length) return '';
    return [
        '## Reviewer Judgments on Specific Claims',
        `_${CLAIM_JUDGMENT_GUIDANCE}_`,
        'Snapshot at export; reviewer identities and reasons remain in Pathmode.',
        ...judgments.map(j => `- ${j.claim}: ${j.judgment} (${j.changedSinceJudged ? 'earlier wording; current wording is not judged by this record' : 'current wording at export'}).\n  Current claim: ${j.currentText.replace(/\s+/g, ' ').trim()}`),
        ...(source ? [`Review details and current state: ${source}`] : []),
    ].join('\n\n');
}

const VERIFICATION_KIND_LABELS: Record<string, string> = {
    fastest: 'Fastest check',
    'shipped-signal': 'Shipped signal',
    'regression-guard': 'Regression guard',
    manual: 'Manual check',
    test: 'Automated test',
};
const VERIFICATION_KIND_ORDER = ['fastest', 'shipped-signal', 'regression-guard', 'manual', 'test'];
const VERIFICATION_KIND_SET = new Set(VERIFICATION_KIND_ORDER);

function nonEmpty(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0;
}

/** YAML double-quoted scalars. Both writers used to interpolate raw, so a product named `The "Real"
 *  One` produced a file gray-matter could not parse. */
function yamlScalar(value: string | number): string {
    if (typeof value === 'number') return String(value);
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function outcomeOf(o: string | SerializableOutcome): SerializableOutcome {
    return typeof o === 'string' ? { text: o } : o;
}

/** Compact, provider-neutral wording shared by every agent-facing export. */
export function renderOutcomeMeasurementDefinition(
    measurement: SerializableOutcomeMeasurementDefinition | undefined,
): string {
    if (!measurement) return '';
    const { source, expectation, window } = measurement;
    const target = `${expectation.operator} ${expectation.target}${expectation.unit ? ` ${expectation.unit}` : ''}`;
    const windowValue = window.kind === 'rolling'
        ? `${window.kind} ${window.duration}`
        : window.kind === 'fixed'
            ? `${window.kind} ${window.start}..${window.end}`
            : window.kind;
    return [
        `measure via ${source.provider} ${source.queryRef.kind}:${source.queryRef.id}`,
        measurement.resultSelector ? `select ${measurement.resultSelector}` : '',
        `target ${target}`,
        `window ${windowValue}`,
    ].filter(Boolean).join('; ');
}

function constraintOf(c: string | SerializableConstraint): SerializableConstraint {
    return typeof c === 'string' ? { text: c } : c;
}

/** `backed by:` suffix on its own indented bullet. Empty when nothing resolved, so callers append
 *  unconditionally. */
function backedBySuffix(refs: string[] | undefined, indent = '  '): string {
    const clean = (refs || []).filter(nonEmpty);
    if (!clean.length) return '';
    return `\n${indent}- backed by: ${clean.join('; ')}`;
}

/** Read verification uniformly as a check collection: canonical `checks[]` plus the legacy
 *  {manual,unit,e2e} buckets, which are adapted rather than dropped. */
export function toSerializableChecks(v: SerializableIntent['verification']): SerializableVerificationCheck[] {
    if (!v || typeof v !== 'object') return [];
    const out: SerializableVerificationCheck[] = [];
    for (const c of Array.isArray(v.checks) ? v.checks : []) {
        if (!nonEmpty(c?.description)) continue;
        out.push({
            kind: VERIFICATION_KIND_SET.has(String(c.kind)) ? String(c.kind) : 'test',
            description: c.description.trim(),
            status: c.status,
            verifies: c.verifies,
        });
    }
    for (const d of Array.isArray(v.manualChecks) ? v.manualChecks : []) {
        if (nonEmpty(d)) out.push({ kind: 'manual', description: d.trim() });
    }
    for (const d of Array.isArray(v.unitTests) ? v.unitTests : []) {
        if (nonEmpty(d)) out.push({ kind: 'test', description: d.trim() });
    }
    for (const d of Array.isArray(v.e2eTests) ? v.e2eTests : []) {
        if (nonEmpty(d)) out.push({ kind: 'test', description: d.trim() });
    }
    return out;
}

function groupChecks(v: SerializableIntent['verification']) {
    const checks = toSerializableChecks(v);
    return VERIFICATION_KIND_ORDER
        .map(kind => ({ kind, label: VERIFICATION_KIND_LABELS[kind], checks: checks.filter(c => c.kind === kind) }))
        .filter(g => g.checks.length > 0);
}

function checkLine(c: SerializableVerificationCheck): string {
    const verifies = nonEmpty(c.verifies) ? ` (verifies: ${c.verifies})` : '';
    const status = nonEmpty(c.status) && c.status !== 'unknown' ? ` [${c.status}]` : '';
    return `${c.description}${verifies}${status}`;
}

// ── The authorization gate ──────────────────────────────────────────────────

/**
 * The DO-NOT-IMPLEMENT banner for an agent proposal a human has not authorized.
 *
 * Lives here, not in either caller, because the local writer used to omit it entirely: a pending
 * proposal pulled into a repo and re-saved came back without its gate, which is the one thing in
 * the file an agent must not be able to lose.
 *
 * Trailing blank line included, so callers can prepend unconditionally.
 */
export function renderAuthorizationGateText(opts: {
    origin?: string | null;
    authorization?: string | null;
    authorizationNote?: string | null;
}): string {
    if (opts.origin !== 'agent' || opts.authorization === 'authorized') return '';
    if (opts.authorization === 'rejected') {
        const note = nonEmpty(opts.authorizationNote) ? ` The human's note: "${opts.authorizationNote}".` : '';
        return `> **REJECTED BY HUMAN REVIEW — DO NOT IMPLEMENT.** This spec was proposed by an agent and a human rejected it.${note} Revise the proposal per the note, or ask your operator before proceeding.\n\n`;
    }
    return `> **PENDING HUMAN AUTHORIZATION — DO NOT IMPLEMENT YET.** This spec was proposed by an agent and no human has authorized it. Ask your operator to review it in Pathmode before building against it.\n\n`;
}

// ── Confirmations ───────────────────────────────────────────────────────────

/**
 * Render confirmation records as the `## Confirmations` section body.
 *
 * Derived fields (`assurance`, `source`) are NOT written: anything read back out of a file is
 * local-unverified by definition, so persisting a trust level would let a record vouch for itself.
 * Records outside the dimensions the readiness gate can resolve are dropped rather than emitted,
 * so an unwaivable dimension never leaves an empty section behind.
 */
export function renderConfirmationsBody(records: SerializableConfirmation[] | undefined): string {
    const emittable = (records || []).filter(c => {
        const dim = String(c?.dimension ?? '').toLowerCase();
        const kind = String(c?.kind ?? '').toLowerCase();
        const by = String(c?.by ?? '').toLowerCase();
        return ['objective', 'outcomes'].includes(dim)
            && ['confirmed', 'waived'].includes(kind)
            && ['agent', 'human'].includes(by);
    });
    if (!emittable.length) return '';
    const out: string[] = ['## Confirmations'];
    for (const c of emittable) {
        out.push('');
        out.push(`**${String(c.dimension).toLowerCase()}** — ${String(c.kind).toLowerCase()} by ${String(c.by).toLowerCase()}`);
        for (const key of ['actor', 'problem', 'outcome', 'observable', 'reason', 'anchor', 'at'] as const) {
            const v = c[key];
            if (!nonEmpty(v)) continue;
            out.push(`- ${key}: ${v.replace(/\s+/g, ' ').trim()}`);
        }
    }
    return out.join('\n');
}

// ── The serializer ──────────────────────────────────────────────────────────

/**
 * Frontmatter key order. Fixed so a file rewritten by the other implementation produces a clean
 * diff instead of a reordering churn that hides the real change.
 */
const FRONTMATTER_ORDER = [
    'id', 'version', 'status', 'readiness', 'source', 'specVersion', 'repoBodyRevision', 'syncedBody', 'syncedFields',
    'origin', 'authorization', 'authorizationNote', 'outcomeMeasurements', 'productChoices', 'productChoiceReadinessUnknown', 'intakeReview',
    'evidenceCount', 'space', 'severity', 'created', 'updated',
] as const;

/** Every frontmatter key this writer emits. A save regenerates these; any other key is the author's
 *  (packages/mcp-server/src/author-frontmatter.ts). */
export const INTENT_MD_FRONTMATTER_KEYS: readonly string[] = FRONTMATTER_ORDER;

/**
 * Captions this codebase writes into an intent.md, as opposed to anything an author wrote.
 *
 * A caption is prose under a heading that is NOT content: it explains the section rather than
 * recording a decision. The readers exclude exactly these strings, which is why they live here,
 * next to the code that emits them, and are imported rather than retyped. Excluding "all italic
 * prose" instead was wrong: an author writing `*Must not slow down page load.*` under
 * Constraints means it, and reporting that section as absent is the accusation the four-state
 * gate exists to stop making.
 *
 * Adding a caption anywhere means adding it here, or the reader will grade it as content.
 */
export const VERIFICATION_FEEDBACK_CAPTION = '_A feedback loop, not just a test list._';

/** Written by lib/scan/draftIntentMd.ts when a pre-account draft has no verification yet. */
export const VERIFICATION_NOT_DEFINED_CAPTION =
    '_Not defined yet. Nothing in this spec has been checked against a running system._';

export const GENERATED_CAPTIONS: readonly string[] = [
    VERIFICATION_FEEDBACK_CAPTION,
    VERIFICATION_NOT_DEFINED_CAPTION,
];

/** Trim, drop one layer of surrounding `_` or `*`, casefold. Both emphasis spellings match. */
export function normalizeCaption(line: string): string {
    return line
        .trim()
        .replace(/^([_*])(.*)\1$/s, '$2')
        .trim()
        .toLowerCase();
}

const NORMALIZED_CAPTIONS = new Set(GENERATED_CAPTIONS.map(normalizeCaption));

/** True only for a caption this codebase generated. Author prose, italic or not, is content. */
export function isGeneratedCaption(line: string): boolean {
    return NORMALIZED_CAPTIONS.has(normalizeCaption(line));
}

const ATX_HEADING = /^(#{1,6})(?=\s|$)/;
const FENCE_MARKER = /^\s*(`{3,}|~{3,})/;

/**
 * Keep headings inside a field's text below the section that holds it.
 *
 * Field text is written verbatim, and agents put `##` sub-headings into it (the implementation
 * context tool asks for Markdown with sub-headings). Every reader splits the file on `## `, so
 * each of those became a section of its own: the reader lost the field text after it, and a save
 * could not tell the author's own `## Open questions` from a sub-heading it had written itself.
 * Shifting the field's headings so the shallowest sits at `floor` keeps every `##` in the file a
 * field or the author's, and keeps their hierarchy: all of them move by the same number of levels,
 * capped at six. Headings inside fenced code or HTML comments are content, not structure, and stay.
 * Text whose headings already sit at or below `floor` is returned unchanged, so this is idempotent.
 */
export function nestFieldHeadings(text: string, floor: number): string {
    const lines = text.split('\n');
    const headingAt: number[] = [];
    let fence: { char: string; len: number } | null = null;
    let inComment = false;
    lines.forEach((line, i) => {
        const marker = !inComment ? line.match(FENCE_MARKER) : null;
        if (marker) {
            const char = marker[1][0];
            const len = marker[1].length;
            if (!fence) fence = { char, len };
            else if (char === fence.char && len >= fence.len) fence = null;
            return;
        }
        if (fence) return;
        if (!inComment && ATX_HEADING.test(line)) headingAt.push(i);
        const open = line.lastIndexOf('<!--');
        const close = line.lastIndexOf('-->');
        if (open !== -1 && open > close) inComment = true;
        else if (inComment && close !== -1) inComment = false;
    });
    if (!headingAt.length) return text;
    const shallowest = Math.min(...headingAt.map(i => lines[i].match(ATX_HEADING)![1].length));
    const shift = floor - shallowest;
    if (shift <= 0) return text;
    for (const i of headingAt) {
        lines[i] = lines[i].replace(ATX_HEADING, hashes => '#'.repeat(Math.min(6, hashes.length + shift)));
    }
    return lines.join('\n');
}

/**
 * Every `##` heading this writer emits. A save that rebuilds intent.md regenerates these, so the
 * previous file's copies are never carried across (packages/mcp-server/src/author-content.ts).
 * serializer-parity.test.ts holds the list to the quoted heading literals in this file.
 */
export const INTENT_MD_SECTION_HEADINGS: readonly string[] = [
    'Space Context', 'Objective', 'Current State', 'Implementation Context', 'Decisions & Ruled-Out Alternatives',
    'Outcomes', 'Scope', 'Constraints', 'Edge Cases', 'Supporting Evidence', 'Health Metrics', 'Verification',
    'Reviewer Judgments on Specific Claims', 'Confirmations', 'Draft review only',
];

export function serializeIntentMd(spec: SerializableIntent, opts: SerializeIntentMdOptions = {}): string {
    const outcomeMeasurements = (spec.outcomes || [])
        .map(outcomeOf)
        .map((outcome, index) => outcome.measurement ? { outcome: index, ...outcome.measurement } : null)
        .filter((entry): entry is { outcome: number } & SerializableOutcomeMeasurementDefinition => entry !== null);
    const values: Record<string, string | number | object | null | undefined> = {
        id: spec.id,
        version: opts.version && opts.version >= 1 ? opts.version : 1,
        status: opts.status || 'draft',
        readiness: opts.readiness,
        productChoices: spec.context?.briefChoices,
        intakeReview: intakeReviewForExport(spec),
        productChoiceReadinessUnknown: spec.context?.briefChoiceReadinessUnknown ? "true" : undefined,
        source: opts.source,
        specVersion: opts.specVersion,
        repoBodyRevision: opts.repoBodyRevision,
        syncedBody: opts.syncedBody,
        syncedFields: opts.syncedFields,
        origin: opts.origin,
        // Only meaningful for agent-originated specs; human-authored ones are authorized by
        // authorship and carrying a key here would imply a gate that does not exist.
        authorization: opts.origin === 'agent' ? (opts.authorization ?? 'pending') : undefined,
        // The banner renders the note as prose, but prose is not recoverable: a reader cannot tell
        // the reviewer's words from the sentence around them. Persisting it here is what stops a
        // local rewrite from keeping the REJECTED verdict while erasing the correction it asked
        // for. Single-line by contract, like a confirmation value; flattened rather than escaped.
        authorizationNote: opts.origin === 'agent' && nonEmpty(opts.authorizationNote)
            ? opts.authorizationNote.replace(/\s+/g, ' ').trim()
            : undefined,
        // Body outcomes stay plain, interoperable list items. The optional recipe is a generic
        // extension in frontmatter, keyed by outcome position so old readers simply ignore it.
        outcomeMeasurements: outcomeMeasurements.length ? outcomeMeasurements : undefined,
        // Not `evidence`: IntentSpec defines that as the list of items, so a count there is invalid.
        evidenceCount: opts.evidence?.length || undefined,
        space: opts.space?.name,
        severity: opts.severity,
        created: opts.created,
        updated: opts.updated,
    };

    // null, not just undefined: the cloud mapper reads absent columns as null (`problemSeverity`,
    // `currentState`, a product with no name), and an unguarded null reached the quoter as a
    // crash rather than an omitted key.
    const yamlLines = FRONTMATTER_ORDER
        .filter(key => values[key] !== undefined && values[key] !== null && values[key] !== '')
        .map(key => {
            const value = values[key]!;
            return `${key}: ${typeof value === 'object' ? JSON.stringify(value) : yamlScalar(value)}`;
        })
        .join('\n');

    const sections: string[] = ['---', yamlLines, '---', ''];

    // Directly under the frontmatter: the `authorization` key is machine-readable, but the body
    // must also say DO NOT IMPLEMENT before any instruction an agent might act on.
    const gate = renderAuthorizationGateText(opts).trim();
    if (gate) {
        sections.push(gate);
        sections.push('');
    }

    sections.push(`# ${spec.title || 'Untitled Intent'}`);
    if (opts.reviewOnly || intakeReviewPending(spec)) sections.push('', '## Draft review only', '', `IMPLEMENTATION BLOCKED: ${intakeReviewPending(spec) ? INTAKE_REVIEW_REQUIRED : 'answer or explicitly exclude the unresolved product choices before implementation.'}`);

    const space = opts.space;
    if (space && (nonEmpty(space.productVision) || nonEmpty(space.northStar) || nonEmpty(space.targetAudience)
        || space.constraints?.length || space.principles?.length)) {
        sections.push('');
        sections.push('## Space Context');
        if (nonEmpty(space.productVision)) sections.push(`**Product Vision**: ${space.productVision}`);
        if (nonEmpty(space.northStar)) sections.push(`**North Star**: ${space.northStar}`);
        if (nonEmpty(space.targetAudience)) sections.push(`**Target Audience**: ${space.targetAudience}`);
        if (space.constraints?.length) sections.push('**Constraints**: ' + space.constraints.join(', '));
        if (space.principles?.length) sections.push('**Principles**: ' + space.principles.join(', '));
    }

    if (nonEmpty(spec.objective)) {
        sections.push('');
        sections.push('## Objective');
        sections.push(nestFieldHeadings(spec.objective, 3));
    }

    // Heading text is the round-trip key (the reader keys sections by exact heading) — keep it
    // plain, exactly like Objective above.
    if (nonEmpty(spec.currentState)) {
        sections.push('');
        sections.push('## Current State');
        sections.push(nestFieldHeadings(spec.currentState.trim(), 3));
    }

    // Sits next to Current State on purpose: one is what the author says is true today, the other
    // is what the repo says. Same heading in both modes, so a handoff reads identically either way.
    const icBody = implementationContextBody(spec);
    if (icBody.length) {
        sections.push('');
        sections.push('## Implementation Context');
        sections.push(...icBody);
    }

    const decisions = (spec.decisions || []).filter(d => d && nonEmpty(d.choice) && typeof d.reason === 'string');
    if (decisions.length) {
        sections.push('');
        sections.push('## Decisions & Ruled-Out Alternatives');
        for (const d of decisions) {
            sections.push(`- **${d.choice}**${nonEmpty(d.ruledOut) ? ` (instead of: ${d.ruledOut})` : ''} — ${d.reason}`);
            if (nonEmpty(d.reopenTrigger)) sections.push(`  - reopen if: ${d.reopenTrigger.trim()}`);
        }
    }

    const outcomes = (spec.outcomes || []).map(outcomeOf).filter(o => nonEmpty(o.text));
    if (outcomes.length) {
        sections.push('');
        sections.push('## Outcomes');
        // No priority prefix. The writer used to emit `[MUST] `, which is in neither SPEC.md nor the
        // normalization corpus, and neither parser strips it — so it read back as part of the
        // outcome text. Emitting a label the format cannot read back is worse than omitting it.
        for (const o of outcomes) {
            sections.push(`- [ ] ${o.text}${backedBySuffix(o.backedBy)}`);
        }
    }

    if (spec.scope?.inScope?.length || spec.scope?.outOfScope?.length) {
        sections.push('');
        sections.push('## Scope');
        if (spec.scope.inScope?.length) {
            sections.push('**In scope:**');
            for (const s of spec.scope.inScope) sections.push(`- ${s}`);
        }
        if (spec.scope.outOfScope?.length) {
            sections.push('**Out of scope:**');
            for (const s of spec.scope.outOfScope) sections.push(`- ${s}`);
        }
    }

    const constraints = (spec.constraints || []).map(constraintOf).filter(c => nonEmpty(c.text));
    if (constraints.length) {
        sections.push('');
        sections.push('## Constraints');
        for (const c of constraints) sections.push(`- ${c.text}${backedBySuffix(c.backedBy)}`);
    }

    const edgeCases = (spec.edgeCases || []).filter(ec => ec && nonEmpty(ec.scenario));
    if (edgeCases.length) {
        sections.push('');
        sections.push('## Edge Cases');
        for (const ec of edgeCases) {
            sections.push(`- **${ec.scenario}**: ${ec.expectedBehavior}${backedBySuffix(ec.backedBy)}`);
        }
    }

    const evidenceBody = renderCompactEvidence(opts.evidence);
    if (evidenceBody.length) {
        sections.push('');
        sections.push('## Supporting Evidence');
        sections.push(...evidenceBody);
    }

    if (spec.healthMetrics?.length) {
        sections.push('');
        sections.push('## Health Metrics');
        for (const metric of spec.healthMetrics) sections.push(`- ${metric}`);
    }

    const checkGroups = groupChecks(spec.verification);
    if (checkGroups.length) {
        sections.push('');
        sections.push('## Verification');
        sections.push(VERIFICATION_FEEDBACK_CAPTION);
        for (const g of checkGroups) {
            sections.push(`**${g.label}**:`);
            for (const c of g.checks) sections.push(`- [ ] ${checkLine(c)}`);
        }
    }

    const claimSummary = renderClaimJudgmentSummary(opts.claimJudgments, opts.source);
    if (claimSummary) sections.push('', claimSummary);

    // `## Confirmations` is emitted LAST so it never sits between the fields a reader is comparing,
    // and so appending one cannot shift any other section's parse.
    const confirmationsBody = renderConfirmationsBody(spec.confirmations);
    if (confirmationsBody) {
        sections.push('');
        sections.push(confirmationsBody);
    }

    return sections.join('\n');
}

/**
 * The body of `## Implementation Context`.
 *
 * Two sources, one section. Local mode carries prose the agent gathered; cloud intents carry the
 * analyzer's structured object. Rendering both under the same heading is what lets a spec move
 * between modes without the section disappearing on the way through.
 */
function implementationContextBody(spec: SerializableIntent): string[] {
    if (nonEmpty(spec.implementationContextText)) return [nestFieldHeadings(spec.implementationContextText.trim(), 3)];

    const ic = spec.implementationContext;
    if (!ic) return [];

    const lines: string[] = [];
    if (ic.relevantAreas?.length) {
        lines.push('### Relevant areas');
        for (const a of ic.relevantAreas) {
            if (nonEmpty(a?.path)) lines.push(`- \`${a.path}\`${nonEmpty(a.reason) ? ` — ${a.reason}` : ''}`);
        }
    }
    if (nonEmpty(ic.currentBehavior)) {
        if (lines.length) lines.push('');
        lines.push('### Current behavior');
        lines.push(nestFieldHeadings(ic.currentBehavior.trim(), 4));
    }
    if (ic.risks?.length) {
        if (lines.length) lines.push('');
        lines.push('### Risks');
        for (const r of ic.risks) if (nonEmpty(r)) lines.push(`- ${r.trim()}`);
    }
    if (ic.verificationSuggestions?.length) {
        if (lines.length) lines.push('');
        lines.push('### Verification suggestions');
        for (const v of ic.verificationSuggestions) if (nonEmpty(v)) lines.push(`- ${v.trim()}`);
    }
    return lines;
}

/** Compact evidence list — one truncated line per item, quotes as blockquotes. Lighter than the
 *  execution prompt's full rendering so a committed intent.md stays readable. */
function renderCompactEvidence(evidence: SerializableEvidence[] | undefined): string[] {
    const items = (evidence || []).filter(e => nonEmpty(e?.content));
    if (!items.length) return [];
    const lines: string[] = [];
    const truncate = (s: string) => (s.length > 160 ? `${s.slice(0, 160)}…` : s);
    for (const q of items.filter(e => e.type === 'quote')) {
        lines.push(`> "${truncate(q.content!)}"${nonEmpty(q.source) ? ` — ${q.source}` : ''}`);
    }
    for (const e of items.filter(e => e.type !== 'quote')) {
        const severity = nonEmpty(e.severity) ? ` (${e.severity})` : '';
        lines.push(`- [${e.type}]${severity} ${truncate(e.content!)}${nonEmpty(e.source) ? ` — ${e.source}` : ''}`);
    }
    return lines;
}
