import { repoChoiceSnapshotFields } from './repoChoices';

/**
 * Canonical semantic body for repository-authority intents.
 *
 * This is intentionally narrower than `specVersion`: hosted evidence/judgment and live
 * verification verdicts must not invalidate a human's authorization of the repository decision.
 * It is also intentionally independent of the Open IntentSpec format. The persisted revision is
 * service metadata used to bind change requests and authorization to exact content.
 *
 * Keep this shape in lock-step with `intent_repo_body_snapshot` in
 * `migrations/20260831_add_repo_body_revisions.sql`. Postgres owns persisted revisions; this pure
 * implementation gives server code and tests the same semantic contract without teaching clients
 * to calculate or trust revision values.
 *
 * Lives in this package so the MCP server can project an intent.md through the same field
 * selection the service hashes without importing `lib`. The hash stays in `lib/repoBodyRevision.ts`:
 * a client may compare two bodies with this projection, but it never computes or asserts a
 * revision (packages/mcp-server/src/api-client.ts, `repoBodyRevision`).
 */

export interface RepoBodySnapshot {
    productChoices?: unknown[];
    productChoiceReadinessUnknown?: boolean;
    title: string;
    severity: string | null;
    objective: string;
    currentState: string;
    outcomes: unknown[];
    scope: { inScope: string[]; outOfScope: string[] } | null;
    constraints: string[];
    healthMetrics: string[];
    edgeCases: Array<{ scenario: string; expectedBehavior: string }>;
    decisions: Array<{
        choice: string;
        ruledOut?: string;
        reason: string;
        reopenTrigger?: string;
    }>;
    verification: Array<{
        id?: string;
        kind: string;
        description: string;
        verifies?: string;
    }>;
    implementationContext: {
        relevantAreas: Array<{ path: string; reason: string }>;
        currentBehavior: string;
        risks: string[];
        verificationSuggestions: string[];
    } | null;
}

export interface RepoBodyRevisionInput {
    context?: unknown;
    user_goal?: unknown;
    title?: unknown;
    problem_severity?: unknown;
    problemSeverity?: unknown;
    objective?: unknown;
    current_state?: unknown;
    currentState?: unknown;
    outcomes_v2?: unknown;
    outcomes?: unknown;
    scope?: unknown;
    constraints?: unknown;
    health_metrics?: unknown;
    healthMetrics?: unknown;
    intent_spec_edge_cases?: unknown;
    edgeCases?: unknown;
    decisions?: unknown;
    verification?: unknown;
    implementation_context?: unknown;
    implementationContext?: unknown;
    // Explicitly accepted but intentionally excluded hosted/operational fields. Naming them here
    // makes accidental inclusion a reviewable contract change instead of a type escape hatch.
    evidence_anchors?: unknown;
    evidenceAnchors?: unknown;
    confirmations?: unknown;
    authorization_status?: unknown;
    authorizationStatus?: unknown;
    status?: unknown;
    implementation_findings?: unknown;
    implementationFindings?: unknown;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function strings(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map(text).filter(Boolean);
}

function jsonValue(value: unknown): unknown {
    if (value === undefined) return null;
    return JSON.parse(JSON.stringify(value));
}

function outcomesOf(input: RepoBodyRevisionInput): unknown[] {
    const raw = input.outcomes_v2 ?? input.outcomes;
    if (!Array.isArray(raw)) return [];
    return raw.map((outcome) => jsonValue(outcome));
}

function scopeOf(value: unknown): RepoBodySnapshot['scope'] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const scope = value as Record<string, unknown>;
    return {
        inScope: strings(scope.inScope),
        outOfScope: strings(scope.outOfScope),
    };
}

function edgeCasesOf(input: RepoBodyRevisionInput): RepoBodySnapshot['edgeCases'] {
    const raw = input.intent_spec_edge_cases ?? input.edgeCases;
    if (!Array.isArray(raw)) return [];

    // The database relation carries `position`; domain-shaped callers are already ordered.
    const ordered = raw.every((item) => item && typeof item === 'object' && typeof (item as any).position === 'number')
        ? [...raw].sort((a: any, b: any) => a.position - b.position)
        : raw;

    return ordered.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const edgeCase = item as Record<string, unknown>;
        const scenario = text(edgeCase.scenario);
        const expectedBehavior = text(edgeCase.expected_behavior ?? edgeCase.expectedBehavior);
        return scenario && expectedBehavior ? [{ scenario, expectedBehavior }] : [];
    });
}

function decisionsOf(value: unknown): RepoBodySnapshot['decisions'] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const decision = item as Record<string, unknown>;
        const choice = text(decision.choice);
        const reason = text(decision.reason);
        if (!choice || !reason) return [];
        const ruledOut = text(decision.ruledOut);
        const reopenTrigger = text(decision.reopenTrigger);
        return [{
            choice,
            ...(ruledOut ? { ruledOut } : {}),
            reason,
            ...(reopenTrigger ? { reopenTrigger } : {}),
        }];
    });
}

function verificationOf(value: unknown): RepoBodySnapshot['verification'] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const verification = value as Record<string, unknown>;
    const definitions: RepoBodySnapshot['verification'] = [];

    if (Array.isArray(verification.checks)) {
        for (const item of verification.checks) {
            if (!item || typeof item !== 'object') continue;
            const check = item as Record<string, unknown>;
            const description = text(check.description);
            if (!description) continue;
            const id = text(check.id);
            const verifies = text(check.verifies);
            definitions.push({
                ...(id ? { id } : {}),
                kind: text(check.kind) || 'test',
                description,
                ...(verifies ? { verifies } : {}),
            });
        }
    }

    for (const [field, kind] of [
        ['e2eTests', 'test'],
        ['unitTests', 'test'],
        ['manualChecks', 'manual'],
    ] as const) {
        for (const description of strings(verification[field])) {
            definitions.push({ kind, description });
        }
    }

    return definitions;
}

function implementationContextOf(value: unknown): RepoBodySnapshot['implementationContext'] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const context = value as Record<string, unknown>;
    const relevantAreas = Array.isArray(context.relevantAreas)
        ? context.relevantAreas.flatMap((item) => {
            if (!item || typeof item !== 'object') return [];
            const area = item as Record<string, unknown>;
            const path = text(area.path);
            if (!path) return [];
            return [{ path, reason: text(area.reason) }];
        })
        : [];

    return {
        relevantAreas,
        currentBehavior: text(context.currentBehavior),
        risks: strings(context.risks),
        verificationSuggestions: strings(context.verificationSuggestions),
    };
}

export function canonicalRepoBodySnapshot(input: RepoBodyRevisionInput): RepoBodySnapshot {
    return {
        ...repoChoiceSnapshotFields(input.context),
        title: text(input.user_goal ?? input.title),
        severity: text(input.problem_severity ?? input.problemSeverity) || null,
        objective: text(input.objective),
        currentState: text(input.current_state ?? input.currentState),
        outcomes: outcomesOf(input),
        scope: scopeOf(input.scope),
        constraints: strings(input.constraints),
        healthMetrics: strings(input.health_metrics ?? input.healthMetrics),
        edgeCases: edgeCasesOf(input),
        decisions: decisionsOf(input.decisions),
        verification: verificationOf(input.verification),
        implementationContext: implementationContextOf(
            input.implementation_context ?? input.implementationContext,
        ),
    };
}
