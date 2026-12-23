/**
 * OpenSpec change writer: the inverse of scripts/openspec-corpus/openspec-reader.ts.
 *
 * Pathmode emits a change folder that OpenSpec's own workflow can pick up: proposal.md,
 * tasks.md, and a spec delta. The write is judged by TWO contracts, and the scenario-placement
 * episode is why both are named: an emission can satisfy either one alone and still be wrong.
 *
 *  1. Round-trip fidelity, held by scripts/openspec-corpus/openspec-write-roundtrip.test.ts:
 *     reading the emitted change back through the OpenSpec reader reproduces the original spec's
 *     readiness verdict, dimension by dimension, with field digests intact. Digest intactness is
 *     what keeps a confirmation minted in Pathmode LIVE on the emitted change — the anchor is a
 *     digest of the field text, so the field must survive verbatim (whitespace collapse aside,
 *     which the digest normalizes anyway).
 *  2. Structural acceptance by OpenSpec's own tooling, verified empirically against 1.11.0:
 *     `openspec validate` accepts a structurally complete emission (the first version passed
 *     contract 1 while failing this one — every requirement must carry at least one scenario).
 *
 * Every placement below is dictated by where the reader looks, measured on 80 public repos:
 *  - objective  -> `## Why` in proposal.md (prose, read verbatim minus comment lines)
 *  - outcomes   -> `### Requirement:` bodies in the spec delta (requirements win over
 *                  `## What Changes` when both exist; What Changes is still emitted because
 *                  that is what a human skims)
 *  - constraints-> `## Non-Goals` bullets in proposal.md. OpenSpec has no first-class
 *                  constraints; prohibitions inside requirement prose are the other native form,
 *                  but prefixing SHALL NOT onto the author's text would rewrite it and kill its
 *                  digest. Non-Goals round-trips verbatim.
 *  - edge cases -> `#### Scenario:` blocks (scenario = header, expectedBehavior = the THEN line).
 *                  The reader takes THEN/AND clauses only, so WHEN is emitted for human readers
 *                  and ignored on the way back.
 *  - verification -> `## Verification` checklist in tasks.md, because that is where the corpus
 *                  showed real authors put it (the finding the whole audit started from).
 *
 * What is deliberately NOT emitted: evidence anchors and confirmations (they live in Pathmode's
 * record, and a file in someone's repo cannot vouch for itself), and fabricated implementation
 * tasks (their /opsx workflow authors those; we contribute the verification contract only).
 *
 * Known seams, asserted in the round-trip test rather than hidden:
 *  - An outcome containing "never"/"no writes" reads back as BOTH an outcome and a constraint,
 *    because the reader mines requirement prose for prohibition sentences.
 *  - Scenarios are distributed across requirements in sequential chunks to satisfy OpenSpec's
 *    scenario-per-requirement rule; the assignment is mechanical, not a claimed linkage, and
 *    requirements left bare (fewer edge cases than outcomes) are reported, never papered over.
 *  - A multi-line objective containing its own `## ` heading would split the Why section. Real
 *    objectives are prose; this is documented, not defended against.
 */

import { IntentFields, toVerificationChecks } from './intent-compiler';

export interface OpenSpecChangeFile {
    /** Relative to the change directory, e.g. "proposal.md" or "specs/<cap>/spec.md". */
    path: string;
    content: string;
}

export interface OpenSpecChange {
    changeId: string;
    files: OpenSpecChangeFile[];
    /**
     * Requirements OpenSpec's validator will flag: it requires at least one scenario per
     * requirement, and an intent with fewer edge cases than outcomes cannot cover them all
     * without fabricating a scenario, which this writer refuses to do. The caller surfaces
     * these so the author adds real edge cases instead of the tool inventing fake ones.
     */
    uncoveredRequirements: string[];
}

/** Kebab a title into a change id: diacritics folded, non-alphanumerics collapsed to hyphens. */
export function openSpecChangeId(title: string): string {
    const kebab = (title || 'change')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64)
        .replace(/-+$/g, '');
    return kebab || 'change';
}

const PROVENANCE = '<!-- Emitted by Pathmode (intent_export, format: openspec). Read-only origin: re-exporting refuses to write into an existing change directory. -->';

const oneLine = (s: string) => (s || '').replace(/\s+/g, ' ').trim();

const outcomeText = (o: unknown): string =>
    oneLine(typeof o === 'string' ? o : String((o as { text?: unknown })?.text ?? ''));

/** First words of an outcome as a requirement name; the body carries the verbatim text. */
function requirementName(text: string, index: number): string {
    const words = oneLine(text).split(' ').slice(0, 8).join(' ').replace(/[.,;:!?]+$/, '');
    return words || `Outcome ${index + 1}`;
}

export function formatOpenSpecChange(fields: IntentFields): OpenSpecChange {
    const changeId = openSpecChangeId(fields.title);
    const outcomes = (fields.outcomes ?? []).map(outcomeText).filter(Boolean);
    const constraints = (fields.constraints ?? []).map(oneLine).filter(Boolean);
    const edgeCases = (fields.edgeCases ?? [])
        .map(ec => ({ scenario: oneLine(ec?.scenario ?? ''), expectedBehavior: oneLine(ec?.expectedBehavior ?? '') }))
        .filter(ec => ec.scenario);
    const checks = toVerificationChecks(fields.verification).map(c => oneLine(c.description)).filter(Boolean);

    const files: OpenSpecChangeFile[] = [];
    let uncoveredRequirements: string[] = [];

    // ── proposal.md ─────────────────────────────────────────────────────────
    const proposal: string[] = [PROVENANCE, '', `# ${oneLine(fields.title) || changeId}`, '', '## Why', ''];
    // Verbatim, not oneLine'd: Why is a prose section and the reader returns it whole. The
    // digest collapses whitespace, so paragraph structure is free.
    proposal.push((fields.objective ?? '').trim() || '(not yet stated)');
    if (outcomes.length) {
        proposal.push('', '## What Changes', '');
        for (const o of outcomes) proposal.push(`- ${o}`);
    }
    if (constraints.length) {
        proposal.push('', '## Non-Goals', '');
        for (const c of constraints) proposal.push(`- ${c}`);
    }
    files.push({ path: 'proposal.md', content: proposal.join('\n') + '\n' });

    // ── specs/<capability>/spec.md ──────────────────────────────────────────
    if (outcomes.length || edgeCases.length) {
        const spec: string[] = [PROVENANCE, '', '## ADDED Requirements'];
        /**
         * OpenSpec's validator (verified against 1.11.0) errors on any requirement without at
         * least one `#### Scenario:` block. Edge cases are assigned to requirements in
         * SEQUENTIAL CHUNKS: the first outcomes get one each, the last gets the remainder. Two
         * properties hang on that: document order of scenarios equals the original edge-case
         * order, so the round-trip reads them back exactly (the reader scans linewise); and the
         * assignment is visibly mechanical, so a reviewer re-homes a scenario in their own
         * editing pass rather than trusting an inferred linkage we never had. When there are
         * fewer edge cases than outcomes, the tail requirements stay bare and are reported in
         * `uncoveredRequirements` — a fabricated scenario would satisfy the validator by lying.
         */
        const uncovered: string[] = [];
        if (outcomes.length) {
            const perReq: { scenario: string; expectedBehavior: string }[][] = outcomes.map(() => []);
            edgeCases.forEach((ec, i) => {
                perReq[Math.min(i, outcomes.length - 1)].push(ec);
            });
            outcomes.forEach((o, i) => {
                const name = requirementName(o, i);
                spec.push('', `### Requirement: ${name}`, '', o);
                if (!perReq[i].length) uncovered.push(name);
                for (const ec of perReq[i]) {
                    spec.push('', `#### Scenario: ${ec.scenario}`, '');
                    spec.push(`- **WHEN** ${ec.scenario}`);
                    if (ec.expectedBehavior) spec.push(`- **THEN** ${ec.expectedBehavior}`);
                }
            });
        } else {
            // Edge cases with no outcomes: no requirement to hang them on. The reader still
            // finds them; OpenSpec's validator will ask for a requirement, which is the honest
            // message — this spec is missing its outcomes.
            for (const ec of edgeCases) {
                spec.push('', `#### Scenario: ${ec.scenario}`, '');
                spec.push(`- **WHEN** ${ec.scenario}`);
                if (ec.expectedBehavior) spec.push(`- **THEN** ${ec.expectedBehavior}`);
            }
        }
        files.push({ path: `specs/${changeId}/spec.md`, content: spec.join('\n') + '\n' });
        uncoveredRequirements = uncovered;
    }

    // ── tasks.md ────────────────────────────────────────────────────────────
    if (checks.length) {
        const tasks: string[] = [
            PROVENANCE,
            '',
            '# Tasks',
            '',
            '<!-- Implementation tasks are authored in your OpenSpec workflow; Pathmode contributes the verification contract below. -->',
            '',
            '## Verification',
            '',
        ];
        for (const c of checks) tasks.push(`- [ ] ${c}`);
        files.push({ path: 'tasks.md', content: tasks.join('\n') + '\n' });
    }

    // ── design.md — human context the reader deliberately does not grade ────
    const decisions = (fields.decisions ?? []).filter(d => d && (d.choice || d.reason));
    const scopeIn = (fields.scope?.inScope ?? []).map(oneLine).filter(Boolean);
    const scopeOut = (fields.scope?.outOfScope ?? []).map(oneLine).filter(Boolean);
    const health = (fields.healthMetrics ?? []).map(oneLine).filter(Boolean);
    const currentState = (fields.currentState ?? '').trim();
    if (decisions.length || scopeIn.length || scopeOut.length || health.length || currentState) {
        const design: string[] = [PROVENANCE, '', '# Design notes'];
        if (currentState) design.push('', '## Context', '', currentState);
        if (decisions.length) {
            design.push('', '## Decisions', '');
            for (const d of decisions) {
                const ruled = d.ruledOut ? ` (ruled out: ${oneLine(d.ruledOut)})` : '';
                design.push(`- ${oneLine(d.choice)}: ${oneLine(d.reason)}${ruled}`);
            }
        }
        if (scopeIn.length || scopeOut.length) {
            design.push('', '## Scope', '');
            for (const s of scopeIn) design.push(`- In scope: ${s}`);
            for (const s of scopeOut) design.push(`- Out of scope: ${s}`);
        }
        if (health.length) {
            design.push('', '## Health Metrics', '');
            for (const h of health) design.push(`- ${h}`);
        }
        files.push({ path: 'design.md', content: design.join('\n') + '\n' });
    }

    return { changeId, files, uncoveredRequirements };
}
