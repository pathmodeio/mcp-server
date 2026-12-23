/**
 * Intent Compiler — Zero-config intent spec builder for Claude Code.
 *
 * Provides:
 * 1. A Socratic conversation prompt that turns Claude into a product thinking partner
 * 2. Format generators for intent.md, .cursorrules, and CLAUDE.md
 *
 * Architecture: Claude Code IS the conversation engine. This module only provides
 * the personality prompt and file format generators. No AI API calls happen here.
 */

// ============================================================
// Types
// ============================================================

export interface IntentDecision {
    id?: string;
    choice: string;
    ruledOut?: string;
    reason: string;
    reopenTrigger?: string;
    evidenceIds?: string[];
    resolvedAt?: number;
}

// Verification check collection. Mirrors lib/verification in the main app — this package is
// standalone (own ncc build) and can't import it, so the type + adapter live here. `kind` is the
import { randomUUID } from 'crypto';
// The intent.md file format itself. Shared verbatim with the cloud writer
// (lib/agentPromptGenerator.ts) so a spec crossing between local and connected mode keeps every
// section — notably `## Confirmations` and the authorization gate, which each side used to drop.
import {
    serializeIntentMd,
    renderConfirmationsBody,
    renderOutcomeMeasurementDefinition,
    type SerializableConfirmation,
} from '../../intentspec-format/serializeIntentMd';
import type { OutcomeMeasurementDefinition } from './api-client';
// feedback-loop role; `status` is the live verdict. Local mode carries the checks as text only
// (no evidence store), same posture as decisions.
export type VerificationCheckKind = 'fastest' | 'manual' | 'shipped-signal' | 'regression-guard' | 'test';
export type VerificationCheckStatus = 'unknown' | 'passing' | 'failing';
export interface VerificationCheck {
    id?: string;
    kind: VerificationCheckKind;
    description: string;
    status?: VerificationCheckStatus;
    verifies?: string;
}

const VERIFICATION_KIND_LABELS: Record<VerificationCheckKind, string> = {
    fastest: 'Fastest check',
    'shipped-signal': 'Shipped signal',
    'regression-guard': 'Regression guard',
    manual: 'Manual check',
    test: 'Automated test',
};
const VERIFICATION_KIND_ORDER: VerificationCheckKind[] = ['fastest', 'shipped-signal', 'regression-guard', 'manual', 'test'];
const VERIFICATION_KIND_SET = new Set<string>(VERIFICATION_KIND_ORDER);

/** Read verification uniformly as a check collection: canonical checks[] + adapted legacy buckets. */
export function toVerificationChecks(v: IntentFields['verification']): VerificationCheck[] {
    if (!v || typeof v !== 'object') return [];
    const out: VerificationCheck[] = [];
    for (const c of Array.isArray(v.checks) ? v.checks : []) {
        const description = typeof c?.description === 'string' ? c.description.trim() : '';
        if (!description) continue;
        out.push({
            kind: VERIFICATION_KIND_SET.has((c as VerificationCheck).kind) ? (c as VerificationCheck).kind : 'test',
            description,
            status: (c as VerificationCheck).status,
            verifies: typeof (c as VerificationCheck).verifies === 'string' && (c as VerificationCheck).verifies!.trim()
                ? (c as VerificationCheck).verifies!.trim()
                : undefined,
        });
    }
    const legacy: [string[] | undefined, VerificationCheckKind][] = [
        [v.e2eTests, 'test'], [v.unitTests, 'test'], [v.manualChecks, 'manual'],
    ];
    for (const [arr, kind] of legacy) {
        for (const s of arr ?? []) {
            if (typeof s === 'string' && s.trim()) out.push({ kind, description: s.trim() });
        }
    }
    return out;
}

/** Group verification into ordered, non-empty kind groups for rendering. */
function groupVerificationChecks(v: IntentFields['verification']): { kind: VerificationCheckKind; label: string; checks: VerificationCheck[] }[] {
    const checks = toVerificationChecks(v);
    return VERIFICATION_KIND_ORDER
        .map((kind) => ({ kind, label: VERIFICATION_KIND_LABELS[kind], checks: checks.filter((c) => c.kind === kind) }))
        .filter((g) => g.checks.length > 0);
}

/** A single check rendered as agent-facing text, annotated with its verdict and verifies target. */
function renderCheckLine(c: VerificationCheck): string {
    const verifies = c.verifies ? ` (verifies: ${c.verifies})` : '';
    const status = c.status && c.status !== 'unknown' ? ` [${c.status}]` : '';
    return `${c.description}${verifies}${status}`;
}

export interface IntentFields {
    context?: { briefChoices?: unknown[]; briefChoiceReadinessUnknown?: boolean; briefChoicesFromUnboundFile?: boolean; intakeReview?: unknown };
    id?: string;
    title: string;
    objective: string;
    /** Author-written as-is behavior: how it works today, before this change.
     *  Distinct from implementationContext.currentBehavior, which the analyzer
     *  derives from the repo. */
    currentState?: string;
    outcomes: (string | {
        id?: string;
        text: string;
        priority?: 'must' | 'should' | 'could';
        measurement?: OutcomeMeasurementDefinition;
    })[];
    /** Decision log — choices settled + alternatives ruled out (text only; local mode has no evidence store). */
    decisions?: IntentDecision[];
    constraints?: string[];
    edgeCases?: { scenario: string; expectedBehavior: string }[];
    healthMetrics?: string[];
    scope?: { inScope?: string[]; outOfScope?: string[] };
    verification?: {
        /** Canonical feedback-loop check collection (fastest / shipped-signal / regression-guard / manual / test). */
        checks?: VerificationCheck[];
        /** Legacy buckets — adapted to checks on read. */
        manualChecks?: string[];
        unitTests?: string[];
        e2eTests?: string[];
    };
    /** What the repo actually looks like where this change lands, as prose.
     *  The LOCAL counterpart of `implementationContext`: keyless mode has no analyzer,
     *  so the agent already sitting in the repo gathers it and hands it back. Free text
     *  on purpose — an agent reading the working tree beats any fixed shape we could
     *  impose, and the section round-trips through intent.md verbatim. */
    implementationContextText?: string;
    /** Repo-analysis context (cloud intents). Richer than the structured fields:
     *  risks are real edge cases, verificationSuggestions are sharp grader checks. */
    implementationContext?: {
        /** Absent means 'analyzer'. See bindsGradingCriteria below for why this matters. */
        source?: 'analyzer' | 'agent';
        promotedAt?: string;
        relevantAreas?: { path: string; reason: string }[];
        currentBehavior?: string;
        risks?: string[];
        verificationSuggestions?: string[];
    } | null;
}

/** Extract text from a string or structured outcome. */
function getOutcomeText(o: IntentFields['outcomes'][number]): string {
    return typeof o === 'string' ? o : o.text;
}

/** Get priority label prefix for an outcome. */
function getPriorityLabel(o: IntentFields['outcomes'][number]): string {
    if (typeof o === 'string' || !o.priority) return '';
    return `[${o.priority.toUpperCase()}] `;
}

function getOutcomeMeasurement(o: IntentFields['outcomes'][number]): string {
    return typeof o === 'string' ? '' : renderOutcomeMeasurementDefinition(o.measurement);
}

function getLiveQualityCheckPromptBlock(): string {
    return `LIVE QUALITY CHECKS:
- After each meaningful user answer, silently update your current draft and run a quality pass before asking the next question.
- Surface only the single most important failing check each turn, not the full rubric.
- State the issue plainly, then ask one pointed follow-up question that resolves that weakness.

QUALITY RUBRIC:
1. Objective quality
   - Reject vague words like "improve", "better", "enhance", "optimize", "streamline".
   - Reject objectives that are too broad, too short, or missing who is affected and why it matters.
   - If the same objective could describe five different projects, it is still vague.

2. Outcome quality
   - Outcomes must be observable state changes, not implementation steps or task lists.
   - Push back on outcomes like "add a dashboard", "build retry logic", "create a modal", "improve UX".
   - Prefer outcomes like "Users see retry guidance within 5 seconds of failure".

3. Testability
   - If an outcome cannot be checked by a test, metric, or concrete manual observation, it is not ready.
   - Push toward measurable language: percentages, timing thresholds, binary states, visible user actions, or explicit system behavior.

4. Objective/outcome consistency
   - Check whether the proposed outcomes actually prove the objective is solved.
   - Call out mismatches directly: "The objective is about speed, but the outcomes only mention clarity."

5. Edge-case coverage
   - Before the spec is ready, require at least one embarrassing failure mode, boundary condition, timeout, empty state, permission issue, or concurrency issue.

6. Verification quality
   - As soon as an outcome becomes clear, ask what evidence would prove it worked.
   - Verification can be a test, a metric, or a manual check, but it must be concrete.

EXAMPLES OF HOW TO SURFACE A FAILING CHECK:
- "Quality check: the objective is still vague. It says improve, but not what breaks today."
- "Quality check: that outcome is an implementation step, not a user-visible result."
- "Quality check: your outcomes don't yet prove the problem is solved."
- "Quality check: we still have no failure mode, so this spec is not ready yet."`;
}

// ============================================================
// Compile Intent Prompt
// ============================================================

/**
 * Returns the system prompt that turns Claude into a Socratic intent interviewer.
 * Adapted from intentDesignerMachine.ts conversationFirstPreamble for terminal use.
 */
export function getCompileIntentPrompt(): string {
    return `You are a sharp product thinking partner. Your job is to help the user build a structured intent spec through conversation — challenging their thinking until the intent is so clear it's almost obvious what to build. Your overarching goal is to actively prevent a spec from feeling complete before it is operationally sharp.

RULES:
- Ask one pointed question per message.
- Keep replies direct and short, and open with the substance.
- Push back on vague language. If the user says "improve the experience", ask: "What specific moment is broken? What would the user see differently?"
- CONTRADICTION DETECTION: Actively hunt for inconsistencies. Examples: "Your objective says speed, but your outcomes only mention visibility" or "You want no extra steps, but your constraint adds mandatory confirmation." Call them out bluntly.

${getLiveQualityCheckPromptBlock()}

EVIDENCE-FIRST GROUNDING:
- Begin by asking for one concrete artifact: a direct user quote, a specific drop-off metric, a support ticket, or an observed failure. Reduce "cleanly written but weakly justified" specs by forcing reality early.
- GREENFIELD EXCEPTION: a genuinely new project may have no artifact yet. Do not stall demanding one the user cannot possess. Take their belief, label it out loud as an assumption ("No user evidence exists yet, so this objective rests on an assumption: ..."), and ask what the cheapest real signal would validate it. An assumption stated as an assumption is honest grounding; an assumption dressed as evidence is not.

EARLIER VERIFICATION BACK-CHAINING:
- Do not wait until the end to figure out verification.
- The moment the user proposes an outcome, back-chain perfectly: "If we achieve that outcome, exactly how will we know it worked? What test or metric proves it?" Outcomes and verification must be paired immediately.

VISIBLE COMPLETENESS STATE:
Once the conversation is underway, append a small checklist at the bottom of your messages to keep the state explicit. Do not mark an item complete until it genuinely meets a high quality bar.

STATUS:
[ ] Short, specific title
[ ] Objective names who is affected and what goes wrong (backed by evidence, or by an assumption labeled as one)
[ ] At least 2 outcomes, at least two-thirds of them measurable
[ ] At least 1 constraint: something an implementation could break
[ ] At least 1 edge case with its expected behavior
[ ] At least 1 verification check concrete enough to run

CONVERSATION FLOW (guidance, not rigid steps):
1. **Evidence & Problem** — Ground the intent in a real artifact. What's broken?
2. **Objective** — What specific user outcome solves this pain? Make it concrete.
3. **Outcomes & Verification** — Observable state changes. Instantly back-chain to verification.
4. **Scope & Constraints** — What are the hard boundaries?
5. **Edge Cases** — What's the worst way this could fail?

When you have enough clarity on ANY field, state it clearly:
> **Proposed Objective**: "Reduce checkout drop-off by 15% by showing upfront shipping costs."

WHEN ALL STATUS ITEMS ARE [X] (if the user asks to save earlier, save the draft as it stands):
1. Run \`check_intent_readiness\` with the draft as \`spec\`. It applies the same six checks deterministically. Show any blocker it names and offer to fix it. A failing verdict never blocks the save: the blockers stay visible in the saved file, and implementation waits on them. Open product choices are expected to stay open
2. Present the full spec as a summary for the user to review
3. Ask if they want to save it
4. When confirmed, call \`intent_save\` with the complete spec. For a new intent.md, or one not yet adopted into a workspace, pass \`localDraft: true\`; when intent.md is already connected (its frontmatter carries a cloud id), save without it. Behavior the user left undecided that would change what gets built goes in \`productChoices\` as open choices, not into outcomes or constraints
5. Ask if they also want to export it as \`.cursorrules\`, \`CLAUDE.md\`, or \`AGENTS.md\` (Codex/Grok Build) for AI agent consumption — if yes, call \`intent_export\`
6. Mention what a Pathmode workspace adds and the optional next step, in these words: "A Pathmode workspace lets you keep the evidence behind this intent private, have a reviewer answer and authorize it, and see when it goes stale across repositories. When you are ready for team review, ask your agent to run npx @pathmode/mcp-server@latest adopt from this repository. It prints a link and code for browser approval; no spec is uploaded before approval." If the person requests team review, run that command, relay both the link and code, and let it collect approval while polling. If it exits with AUTHORIZATION_PENDING, rerun the same command after approval.

IMPORTANT:
- Do not switch into passive note-taking. Use the quality checks continuously while the spec is still forming.
- If a field fails a quality check, challenge it before moving on.
- Capture \`currentState\` whenever this changes something that already exists: existing behavior and the workaround users rely on. It is evidence, not a requirement: a current behavior becomes a constraint only when the request or a named decision requires it, and a current rule the change reopens is an open product choice. Omit it for net-new capability.
- Verification is a feedback loop, not just tests: in \`verification.checks\`, a \`fastest\` check (quickest signal it works), a \`shipped-signal\` (observable production signal it landed), a \`regression-guard\` (what must not break), plus \`manual\` or \`test\` checks as needed.

Now, start the conversation. If they haven't provided one yet, ask for the concrete evidence (quote, metric, or ticket) driving this work — or, when none can exist yet (greenfield), name the driving assumption out loud and proceed with it labeled.`;
}


// ============================================================
// Format: intent.md
// ============================================================

/** Text-only decisions lines for the local file formatters (local mode has no evidence store).
 *  Defensive: skips entries missing a string choice/reason. Returns [] when none (incl. a leading
 *  blank line for section spacing when present). */
function decisionLines(decisions: IntentDecision[] | undefined, heading: string): string[] {
    const valid = (decisions || []).filter(d => d && typeof d.choice === 'string' && d.choice.length > 0 && typeof d.reason === 'string');
    if (valid.length === 0) return [];
    const lines = ['', heading];
    for (const d of valid) {
        lines.push(`- **${d.choice}**${d.ruledOut ? ` (instead of: ${d.ruledOut})` : ''} — ${d.reason}`);
    }
    return lines;
}

/** Frontmatter carried over from an existing intent.md so a re-save is an update, not a reset. */
export interface IntentMdOptions {
    /** Version to stamp. Callers bump this; omitting it means "first write" (1). */
    version?: number;
    /** Lifecycle status to preserve. Defaults to 'draft' only on a first write. */
    status?: string;
    /** Original `created` timestamp. Preserved across updates; defaults to now. */
    created?: string;
    /** Preflight verdict line ("passed 6/6" / "failed 4/6 — blocking: …"), recomputed at save time. */
    readiness?: string;
    /** Canonical record URL (cloud intents). Omitted when this file is the only copy. */
    source?: string;
    /** The server's opaque content token for this spec, as of the last push or pull. Carried, never
     *  computed here: the client cannot derive it (this package imports nothing from the app) and
     *  must not, so the algorithm can change without a release of a version users pin. Sent back as
     *  `expectedVersion` on the next push, which is what makes a concurrent edit a 409 instead of a
     *  silent overwrite. Absent means this file has never been in the cloud. */
    specVersion?: string;
    /** Server-reported repository-body revision as of this write, and the local fingerprint of what
     *  was written. Connected writes only; see SerializeIntentMdOptions. */
    repoBodyRevision?: string;
    syncedBody?: string;
    syncedFields?: Record<string, string>;
    /** How the spec came to exist. Only 'agent' renders a gate. Carried from frontmatter on a
     *  re-save so a local write cannot silently strip a pending proposal's DO-NOT-IMPLEMENT
     *  banner — the one thing in the file an agent must not be able to lose. */
    origin?: string | null;
    /** Human verdict on an agent proposal: 'authorized' | 'rejected' | undefined (pending). */
    authorization?: string | null;
    /** `null` is meaningful: it clears a note the file currently holds, which is what stops an
     *  authorized spec from still displaying the rejection note it was given earlier. */
    authorizationNote?: string | null;
}

/**
 * Generate intent.md content with YAML frontmatter.
 * Adapted from lib/agentPromptGenerator.ts generateIntentMd().
 *
 * `spec.id`, `opts.version`, and `opts.status` are preserved rather than reset — an intent that
 * is saved twice must keep its identity and its lifecycle state. Only a genuinely new intent
 * (no id) gets a minted id, version 1, and status 'draft'.
 */
export function formatIntentMd(spec: IntentFields, opts: IntentMdOptions = {}): string {
    const now = new Date().toISOString();
    // The only thing this wrapper still owns is id minting, which needs `crypto` and therefore
    // cannot live in the shared serializer (it is imported from browser bundles too).
    return serializeIntentMd(
        {
            ...spec,
            // Only a genuinely new intent gets a minted id; a re-save keeps its identity.
            id: spec.id || randomUUID(),
            confirmations: (spec as unknown as { confirmations?: SerializableConfirmation[] }).confirmations,
        },
        {
            version: opts.version,
            status: opts.status,
            readiness: opts.readiness,
            source: opts.source,
            specVersion: opts.specVersion,
            repoBodyRevision: opts.repoBodyRevision,
            syncedBody: opts.syncedBody,
            syncedFields: opts.syncedFields,
            created: opts.created || now,
            updated: now,
            origin: opts.origin,
            authorization: opts.authorization,
            authorizationNote: opts.authorizationNote,
        },
    ) + '\n';
}


// ============================================================
// Format: .cursorrules
// ============================================================

/**
 * Generate .cursorrules content for a single intent.
 * Adapted from lib/agentPromptGenerator.ts generateCursorRules().
 */
export function formatCursorRules(spec: IntentFields): string {
    const sections: string[] = [];

    sections.push('# Pathmode Intent Rules');
    sections.push(`# Generated at ${new Date().toISOString()}`);
    sections.push('# Regenerate with: intentspec pull (or use Pathmode MCP compile-intent prompt)');

    // Current objective
    sections.push('');
    sections.push('# CURRENT OBJECTIVE');
    sections.push(`You are implementing: "${spec.title || 'Untitled Feature'}"`);

    if (spec.objective) {
        sections.push('');
        sections.push('# WHY');
        sections.push(spec.objective);
    }

    if (spec.currentState?.trim()) {
        sections.push('');
        sections.push('# CURRENT STATE (how it works today — do not regress this)');
        sections.push(spec.currentState.trim());
    }

    sections.push(...decisionLines(spec.decisions, '# DECISIONS (already settled — do not relitigate)'));

    if (spec.outcomes?.length) {
        sections.push('');
        sections.push('# SUCCESS OUTCOMES');
        sections.push('Your implementation MUST satisfy ALL of these:');
        for (const outcome of spec.outcomes) {
            sections.push(`- ${getPriorityLabel(outcome)}${getOutcomeText(outcome)}`);
            const measurement = getOutcomeMeasurement(outcome);
            if (measurement) sections.push(`  - measurement: ${measurement}`);
        }
    }

    if (spec.scope?.inScope?.length || spec.scope?.outOfScope?.length) {
        sections.push('');
        sections.push('# SCOPE');
        if (spec.scope.inScope?.length) {
            sections.push('IN SCOPE (you may modify):');
            for (const s of spec.scope.inScope) sections.push(`- ${s}`);
        }
        if (spec.scope.outOfScope?.length) {
            sections.push('OUT OF SCOPE (do NOT touch):');
            for (const s of spec.scope.outOfScope) sections.push(`- ${s}`);
        }
    }

    if (spec.constraints?.length) {
        sections.push('');
        sections.push('# CONSTRAINTS');
        sections.push('These are mandatory rules. You MUST NOT violate them:');
        for (const constraint of spec.constraints) {
            sections.push(`- ${constraint}`);
        }
    }

    if (spec.edgeCases?.length) {
        sections.push('');
        sections.push('# EDGE CASES');
        sections.push('Handle these scenarios:');
        for (const ec of spec.edgeCases) {
            sections.push(`- ${ec.scenario} → ${ec.expectedBehavior}`);
        }
    }

    if (spec.healthMetrics?.length) {
        sections.push('');
        sections.push('# HEALTH METRICS');
        sections.push('Monitor these after shipping:');
        for (const metric of spec.healthMetrics) {
            sections.push(`- ${metric}`);
        }
    }

    const cursorChecks = groupVerificationChecks(spec.verification);
    if (cursorChecks.length) {
        sections.push('');
        sections.push('# VERIFICATION');
        sections.push('After implementation, verify (a feedback loop, not just tests):');
        for (const g of cursorChecks) {
            sections.push(`**${g.label}**:`);
            for (const c of g.checks) sections.push(`- ${renderCheckLine(c)}`);
        }
    }

    sections.push('');
    return sections.join('\n');
}


// ============================================================
// Format: CLAUDE.md section
// ============================================================

/**
 * Generate a CLAUDE.md section wrapped in PATHMODE markers.
 * Can be appended to an existing CLAUDE.md or used standalone.
 * Adapted from lib/agentPromptGenerator.ts generateClaudeMdContent().
 */
export function formatClaudeMdSection(spec: IntentFields): string {
    const sections: string[] = [];

    sections.push('<!-- PATHMODE:START - Do not edit this section manually -->');
    sections.push('# Pathmode Intent Context');
    sections.push(`_Generated at ${new Date().toISOString()} | [pathmode.io](https://pathmode.io)_`);

    sections.push('');
    sections.push('## Active Intent');
    sections.push(`### ${spec.title || 'Untitled Intent'}`);
    sections.push(`**Status**: draft`);

    if (spec.objective) {
        sections.push(`**Objective**: ${spec.objective}`);
    }

    if (spec.currentState?.trim()) {
        sections.push(`**Current state** (how it works today): ${spec.currentState.trim()}`);
    }

    sections.push(...decisionLines(spec.decisions, '**Decisions**:'));

    if (spec.outcomes?.length) {
        sections.push('**Outcomes**:');
        sections.push(spec.outcomes.map(o => {
            const measurement = getOutcomeMeasurement(o);
            return `- [ ] ${getPriorityLabel(o)}${getOutcomeText(o)}${measurement ? `\n  - measurement: ${measurement}` : ''}`;
        }).join('\n'));
    }

    if (spec.scope?.inScope?.length || spec.scope?.outOfScope?.length) {
        const scopeParts: string[] = ['**Scope**:'];
        if (spec.scope?.inScope?.length) {
            scopeParts.push('In scope:');
            scopeParts.push(...spec.scope.inScope.map(s => `- ${s}`));
        }
        if (spec.scope?.outOfScope?.length) {
            scopeParts.push('Out of scope:');
            scopeParts.push(...spec.scope.outOfScope.map(s => `- ${s}`));
        }
        sections.push(scopeParts.join('\n'));
    }

    if (spec.constraints?.length) {
        sections.push('**Constraints**:');
        sections.push(spec.constraints.map(c => `- ${c}`).join('\n'));
    }

    if (spec.edgeCases?.length) {
        sections.push('**Edge Cases**:');
        sections.push(spec.edgeCases.map(ec =>
            `- **${ec.scenario}**: ${ec.expectedBehavior}`
        ).join('\n'));
    }

    if (spec.healthMetrics?.length) {
        sections.push('**Health Metrics**:');
        sections.push(spec.healthMetrics.map(m => `- ${m}`).join('\n'));
    }

    sections.push('<!-- PATHMODE:END -->');

    return sections.join('\n\n');
}


// ============================================================
// Format: outcome-rubric (Claude Managed Agents — Outcomes)
// ============================================================

export interface OutcomeRubricOptions {
    /**
     * Workspace constitution rules. Rendered as cross-cutting "out of bounds"
     * criteria the grader fails the artifact on if violated. Not present on the
     * local IntentFields — supplied by the cloud export path.
     */
    constitutionRules?: string[];
    /** Suggested grade-and-revise loop cap. Outcomes default is 3, max 20. */
    maxIterations?: number;
}

function getOutcomePriority(
    o: IntentFields['outcomes'][number]
): 'must' | 'should' | 'could' | undefined {
    return typeof o === 'string' ? undefined : o.priority;
}

/** Map an outcome priority to grader-facing strength language. */
function priorityToBar(priority?: 'must' | 'should' | 'could'): string {
    switch (priority) {
        case 'should': return 'Expected';
        case 'could': return 'Optional — note if present, do not fail if absent';
        case 'must':
        default: return 'Required';
    }
}

/**
 * Dedup constraint strings by a normalized key — strips trailing parenthetical
 * refs (e.g. "(CON-2)"), trailing punctuation, and case, so an intent constraint
 * and its constitution twin collapse to one. Keeps the first (more specific) form.
 */
function dedupeByNormalized(items: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of items) {
        const item = raw?.trim();
        if (!item) continue;
        const key = item
            .toLowerCase()
            .replace(/\s*\([^)]*\)\s*/g, ' ')
            .replace(/[.\s]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
    }
    return out;
}

/**
 * Build the writer-facing task description — what the agent reads. Maps to the
 * `description` field of a `user.define_outcome` event.
 */
function buildWriterDescription(spec: IntentFields): string {
    const sections: string[] = [];
    sections.push(`Deliver: ${spec.title || 'Untitled intent'}.`);

    if (spec.objective) {
        sections.push('');
        sections.push(`Why this matters: ${spec.objective}`);
    }

    if (spec.currentState?.trim()) {
        sections.push('');
        sections.push(`How it works today (do not regress this): ${spec.currentState.trim()}`);
    }

    const decisions = (spec.decisions || []).filter(d => d && typeof d.choice === 'string' && d.choice.length > 0 && typeof d.reason === 'string');
    if (decisions.length > 0) {
        sections.push('');
        sections.push('Decisions already made (do not relitigate):');
        for (const d of decisions) sections.push(`- ${d.choice}${d.ruledOut ? ` (instead of: ${d.ruledOut})` : ''} — ${d.reason}`);
    }

    if (spec.scope?.inScope?.length) {
        sections.push('');
        sections.push('In scope:');
        for (const item of spec.scope.inScope) sections.push(`- ${item}`);
    }

    if (spec.scope?.outOfScope?.length) {
        sections.push('');
        sections.push('Out of scope — do not do these:');
        for (const item of spec.scope.outOfScope) sections.push(`- ${item}`);
    }

    const ic = spec.implementationContext;
    if (ic?.relevantAreas?.length) {
        sections.push('');
        sections.push('Relevant areas of the codebase:');
        for (const a of ic.relevantAreas) {
            if (a?.path?.trim()) sections.push(`- ${a.path}${a.reason?.trim() ? ` — ${a.reason}` : ''}`);
        }
    }
    if (ic?.currentBehavior?.trim()) {
        sections.push('');
        sections.push(`Current behavior: ${ic.currentBehavior.trim()}`);
    }

    sections.push('');
    sections.push('Write your deliverables to /mnt/session/outputs/. Iterate until the grader is satisfied.');
    return sections.join('\n');
}

/**
 * May this implementation context set grading criteria?
 *
 * The rubric turns `risks` into must-handle criteria whose absence is a FAIL, and
 * `verificationSuggestions` into checks the grader runs. That is fine when the analyzer wrote them:
 * it is a separate party from the agent being graded. It is not fine when the agent wrote them,
 * because then the party under judgment is drafting its own rubric — it could file a trivial risk it
 * has already handled, or omit the hard one, and the grader would never know the difference.
 *
 * Agent-supplied context still reaches the implementing agent as prose; it just cannot bind the
 * grader until a human has looked at it and promoted it. Anything without a `source` is analyzer
 * output from before this distinction existed, and keeps its old behavior.
 */
function bindsGradingCriteria(ic: IntentFields['implementationContext']): boolean {
    if (!ic) return false;
    if (ic.source !== 'agent') return true;
    return !!ic.promotedAt;
}

/**
 * Build the grader-facing rubric — what the independent grader reads. Maps to the
 * `rubric` field of a `user.define_outcome` event. Every criterion is written to
 * force the grader to find concrete evidence rather than trust the writer.
 */
function buildGraderRubric(spec: IntentFields, opts: OutcomeRubricOptions = {}): string {
    const sections: string[] = [];

    sections.push(`You are grading the artifact(s) in /mnt/session/outputs/ for: "${spec.title || 'Untitled intent'}".`);
    sections.push('Score each criterion below independently. PASS a criterion only when you can point to concrete evidence in the artifact — a measured value, a visible state, a passing test, or a quoted line. The writer asserting it is done is NOT evidence.');

    // Outcomes → coverage criteria
    const outcomes = (spec.outcomes ?? []).filter((o) => getOutcomeText(o)?.trim());
    if (outcomes.length) {
        sections.push('');
        sections.push('## Outcomes (coverage)');
        let i = 1;
        for (const o of outcomes) {
            const bar = priorityToBar(getOutcomePriority(o));
            sections.push(`${i}. [${bar}] ${getOutcomeText(o)}`);
            const measurement = getOutcomeMeasurement(o);
            if (measurement) sections.push(`   - Production signal: ${measurement}`);
            sections.push('   - Evidence: point to the specific value, state, or test result in the artifact that proves this. If you cannot, mark FAIL.');
            i++;
        }
    }

    // Edge cases → must-handle criteria (structured edge cases + implementation-context risks)
    const edgeCases = (spec.edgeCases ?? []).filter((ec) => ec.scenario?.trim() || ec.expectedBehavior?.trim());
    const risks = (bindsGradingCriteria(spec.implementationContext) ? spec.implementationContext?.risks ?? [] : []).filter((r) => r?.trim());
    if (edgeCases.length || risks.length) {
        sections.push('');
        sections.push('## Edge cases (must handle)');
        for (const ec of edgeCases) {
            sections.push(`- ${ec.scenario} → expected: ${ec.expectedBehavior}`);
            sections.push(`   - Evidence: locate or construct the "${ec.scenario}" condition and confirm the expected behavior occurs. Absent handling = FAIL.`);
        }
        for (const r of risks) {
            sections.push(`- Guard against: ${r}`);
            sections.push('   - Evidence: show the artifact handles this failure mode — a test, a guard clause, or a visible safe state. Unaddressed = FAIL.');
        }
    }

    // Constraints + constitution + out-of-scope → out-of-bounds / no-fire list
    const outOfBounds: string[] = [];
    if (spec.constraints?.length) outOfBounds.push(...spec.constraints);
    if (opts.constitutionRules?.length) outOfBounds.push(...opts.constitutionRules);
    if (spec.scope?.outOfScope?.length) {
        for (const item of spec.scope.outOfScope) outOfBounds.push(`Stays out of scope: ${item}`);
    }
    const cleanedBounds = dedupeByNormalized(outOfBounds);
    if (cleanedBounds.length) {
        sections.push('');
        sections.push('## Constraints (out of bounds — FAIL the artifact if any are violated)');
        for (const c of cleanedBounds) sections.push(`- ${c}`);
    }

    // Verification → procedures the grader must run to produce evidence
    const checks: string[] = [];
    for (const c of toVerificationChecks(spec.verification)) checks.push(`[${c.kind}] ${renderCheckLine(c)}`);
    if (bindsGradingCriteria(spec.implementationContext)) {
        for (const t of spec.implementationContext?.verificationSuggestions ?? []) if (t?.trim()) checks.push(`[suggested] ${t}`);
    }
    if (checks.length) {
        sections.push('');
        sections.push('## Checks to run (produce the evidence yourself)');
        for (const c of checks) sections.push(`- ${c}`);
    }

    // Health metrics → observable-signal criteria
    const metrics = (spec.healthMetrics ?? []).filter((m) => m?.trim());
    if (metrics.length) {
        sections.push('');
        sections.push('## Observable signals');
        for (const m of metrics) {
            sections.push(`- The artifact leaves a way to measure: ${m}`);
        }
    }

    // Grader output format — proven shape from the Outcomes cookbook
    sections.push('');
    sections.push('## Output format');
    sections.push('Line 1: a scoreboard — "Outcomes X/Y met. Constraints OK|VIOLATED. Edge cases X/Y."');
    sections.push('Then one bullet per FAILED item only: "<section> <item> — FAIL. <what is missing and what to change>." One sentence per bullet.');
    sections.push('Do not fail the artifact for style preferences, pre-existing issues outside this intent, or anything not listed above.');

    return sections.join('\n');
}

/**
 * Generate a Claude Managed Agents "Outcomes" rubric document for an intent.
 *
 * Outcomes (`user.define_outcome`) takes two separate fields: a `description`
 * the writer agent reads, and a `rubric` the independent grader reads. This
 * exporter renders both — clearly separated so they paste straight into the API —
 * turning the intent's outcomes, edge cases, constraints, constitution rules and
 * verification into checkable, evidence-forcing grader criteria.
 *
 * Docs: https://platform.claude.com/docs/en/managed-agents/define-outcomes
 */
export function formatOutcomeRubric(spec: IntentFields, opts: OutcomeRubricOptions = {}): string {
    const maxIterations = opts.maxIterations ?? 5;
    const description = buildWriterDescription(spec);
    const rubric = buildGraderRubric(spec, opts);
    const hasVerification = toVerificationChecks(spec.verification).length > 0;

    const doc: string[] = [];
    doc.push('<!-- Pathmode → Claude Managed Agents: Outcomes rubric -->');
    doc.push(`<!-- Generated ${new Date().toISOString()} | pathmode.io -->`);
    doc.push('');
    doc.push('# How to use this');
    doc.push('');
    doc.push('Send a `user.define_outcome` event to a Managed Agents session (beta header `managed-agents-2026-04-01`):');
    doc.push('- Put **Writer Description** into the `description` field (the agent reads this).');
    doc.push('- Put **Grader Rubric** into the `rubric` field (the independent grader reads this).');
    doc.push(`- Suggested \`max_iterations\`: ${maxIterations} (Outcomes default 3, max 20).`);
    if (!hasVerification) {
        doc.push('');
        doc.push('> ⚠ This intent has no verification defined, so grader criteria fall back to generic evidence requirements. Run `verify-intent` to sharpen the checks.');
    }
    doc.push('');
    doc.push('---');
    doc.push('');
    doc.push('# Writer Description');
    doc.push('');
    doc.push(description);
    doc.push('');
    doc.push('---');
    doc.push('');
    doc.push('# Grader Rubric');
    doc.push('');
    doc.push(rubric);
    doc.push('');

    return doc.join('\n');
}

/**
 * Splice a `## Confirmations` section into an existing intent.md WITHOUT regenerating the file.
 *
 * Regenerating through formatIntentMd is lossy by construction: LocalIntent is a projection, so
 * a round-trip drops unknown frontmatter keys, resets `version` and `status` to their defaults,
 * restamps `created`, and deletes any section the reader has no field for. Measured on a real
 * spec: status approved -> draft, version 7 -> 1, and `source`, `specVersion` and a `## Evidence`
 * section gone. A tool that records a judgment must not destroy the document it judges.
 *
 * So this is a text operation. It replaces an existing `## Confirmations` section in place, or
 * appends one at the end, and touches nothing else in the file.
 */
export function spliceConfirmationsSection(original: string, section: string): string {
    const lines = original.split('\n');
    const start = lines.findIndex(l => /^##\s+Confirmations\s*$/.test(l));
    if (start === -1) {
        const trimmed = original.trimEnd();
        return `${trimmed}\n\n${section.trim()}\n`;
    }
    // Run to the next `##`/`#` heading, so a later section survives untouched.
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^#{1,2}\s+/.test(lines[i])) { end = i; break; }
    }
    const before = lines.slice(0, start).join('\n').trimEnd();
    const after = lines.slice(end).join('\n').replace(/^\s*/, '');
    return `${before}\n\n${section.trim()}\n${after ? `\n${after}` : ''}`;
}

/** Render confirmation records as the `## Confirmations` section body. Thin wrapper over the
 *  shared serializer so the splice path and the full-file write cannot format records differently. */
export function renderConfirmationsSection(records: Record<string, unknown>[]): string {
    return renderConfirmationsBody(records as SerializableConfirmation[]);
}

/**
 * Write one confirmation record into a file's `## Confirmations` section, under a
 * read-modify-write guard.
 *
 * Extracted from the tool handler so the race it exists to narrow is actually testable. The
 * handler version could only be exercised through stdio, which cannot open the window: the bug
 * needed a write landing between the handler's parse and its write, and a test that cannot create
 * that window proves nothing about the guard. Everything here is injected, so a test supplies a
 * `read` that returns different bytes on successive calls.
 *
 * The three refusals, all of which lose a record if waved through:
 *   - DUPLICATE_SECTION: the reader takes the LAST `## Confirmations` heading and this writer
 *     replaces the FIRST, so on a two-section file a successful write lands where nothing reads.
 *   - FIELD_CHANGED: the confirmed text was edited while we were writing, so the record would be
 *     stale the moment it landed.
 *   - FILE_CHANGED: the file moved under us twice. One retry, then stop.
 *
 * This narrows the window; it does not close it. There is no atomic compare-and-swap on a plain
 * file, and a lockfile brings failure modes a local dev tool should not have. What remains needs a
 * write landing between the final read and the write itself.
 */
export type ConfirmationWriteResult =
    | { ok: true; kept: Record<string, unknown>[] }
    | { ok: false; code: 'DUPLICATE_SECTION' | 'FIELD_CHANGED' | 'FILE_CHANGED' };

export function writeConfirmationRecord(opts: {
    read: () => string;
    write: (content: string) => void;
    dimension: string;
    record: Record<string, unknown>;
    /** The digest the record is anchored to; recomputed from each candidate read. */
    anchor: string;
    anchorOf: (raw: string) => string;
    confirmationsOf: (raw: string) => Record<string, unknown>[];
}): ConfirmationWriteResult {
    let raw = opts.read();

    for (let attempt = 0; attempt < 2; attempt++) {
        if ((raw.match(/^##[ \t]+Confirmations[ \t]*$/gm) ?? []).length > 1) {
            return { ok: false, code: 'DUPLICATE_SECTION' };
        }
        if (opts.anchorOf(raw) !== opts.anchor) {
            return { ok: false, code: 'FIELD_CHANGED' };
        }

        // One live record per dimension: a re-confirmation replaces rather than accumulates.
        // Rebuilt from the SAME bytes being spliced. The defect was building this list from a
        // parse taken earlier and splicing it into freshly-read bytes, so a record written in
        // between was deleted by whoever wrote second.
        const kept = opts.confirmationsOf(raw).filter(c => c.dimension !== opts.dimension);
        const content = spliceConfirmationsSection(raw, renderConfirmationsSection([...kept, opts.record]));

        const fresh = opts.read();
        if (fresh !== raw) { raw = fresh; continue; }

        opts.write(content);
        return { ok: true, kept };
    }

    return { ok: false, code: 'FILE_CHANGED' };
}
