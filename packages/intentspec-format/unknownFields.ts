/**
 * Unknown top-level frontmatter fields, as warnings.
 *
 * IntentSpec section 4 says a validator SHOULD warn about these to catch typos. None did until
 * 2026-12-24: `edgecases` for `edgeCases` validated clean, so the edge cases were never read.
 *
 * pathmodeio/validate-intentspec-action keeps a copy of this file as src/unknownFields.ts. Change
 * both together.
 */

/** Every top-level field IntentSpec v1.2 defines. unknownFields.test.ts holds this to the published schema. */
export const INTENTSPEC_FIELDS: readonly string[] = [
    'id', 'status', 'version', 'objective', 'problemSeverity', 'userGoal', 'outcomes', 'healthMetrics',
    'verification', 'scope', 'constraints', 'edgeCases', 'evidence', 'strategicAlignment',
    'alignmentNotes', 'createdAt', 'updatedAt',
];

/** Defined outside schema.json: the title (SPEC.md section 2), the published intent.md profile, and
 *  the bookkeeping Pathmode writes. unknownFields.test.ts holds this to the writer's own list. */
export const FIELDS_BEYOND_SCHEMA: readonly string[] = [
    'title', 'stage',
    'readiness', 'source', 'specVersion', 'repoBodyRevision', 'syncedBody', 'syncedFields',
    'origin', 'authorization', 'authorizationNote', 'outcomeMeasurements', 'productChoices',
    'productChoiceReadinessUnknown', 'intakeReview', 'evidenceCount', 'space', 'severity', 'created', 'updated',
];

function editDistance(a: string, b: string): number {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        row = next;
    }
    return row[b.length];
}

const plain = (field: string) => field.toLowerCase().replace(/[^a-z0-9]/g, '');

function closestField(field: string): string | undefined {
    const name = plain(field);
    const same = INTENTSPEC_FIELDS.find(candidate => plain(candidate) === name);
    if (same || name.length < 4 || name.length > 40) return same;
    return INTENTSPEC_FIELDS
        .map(candidate => ({ candidate, distance: editDistance(name, plain(candidate)) }))
        .filter(({ candidate, distance }) => distance <= (plain(candidate).length > 5 ? 2 : 1))
        .sort((a, b) => a.distance - b.distance)[0]?.candidate;
}

/** One sentence per unknown field, in document order. */
export function unknownFieldWarnings(frontmatter: Record<string, unknown>): string[] {
    const known = new Set([...INTENTSPEC_FIELDS, ...FIELDS_BEYOND_SCHEMA]);
    return Object.keys(frontmatter).filter(field => !known.has(field)).map(field => {
        const closest = closestField(field);
        return `Unknown field ${JSON.stringify(field)}. ${closest
            ? `Did you mean "${closest}"?`
            : 'IntentSpec does not define it, so other tools may ignore it.'}`;
    });
}
