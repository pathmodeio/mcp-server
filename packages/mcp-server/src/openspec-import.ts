/**
 * OpenSpec change -> IntentFields: the import half of the bridge whose emit half is
 * openspec-writer.ts.
 *
 * This exists for the OpenSpec-first user, who arrives with changes already written. Without it,
 * signing up means re-typing judgment that already exists in their repo — the exact activation
 * wall for the persona the acquisition story is aimed at. With it, adopting a change is one tool
 * call, and the text is DETERMINISTICALLY EXTRACTED — never paraphrased by a model. That is a
 * weaker claim than byte-verbatim and deliberately so: the reader strips markdown structure and
 * HTML comments, and joins multi-line prose. What it never does is reword. The distinction that
 * matters is the digest: normalizeAnchor collapses whitespace, so the extracted text hashes to
 * the same digest as the author's, and a confirmation made after import survives exactly as long
 * as the imported claim does.
 *
 * The projection is openSpecChangeToSpec — the SAME reader the preflight grades with, so an
 * imported intent's verdict matches the preflight verdict of the change it came from on FIVE of
 * six gates. `goal` is the exception, by design: see the title note below. Pinned in
 * openspec-import.test.ts rather than asserted here.
 *
 * The one place import deliberately reads MORE than the grading projection: the title. The
 * reader derives title from the directory name (hyphens to spaces), because as an instrument it
 * must not reward pretty H1s — the corpus numbers depend on it staying frozen. An import is not a
 * measurement: if proposal.md opens with an H1, that is the author's own name for the change and
 * the intent should carry it. The grading projection is NOT changed for this; recalibrating the
 * corpus over a title heuristic would contaminate recorded numbers for zero judgment value.
 *
 * That is where the `goal` gate can diverge, and the divergence is reachable rather than
 * theoretical: a change directory named `wip`, `fix`, `update`, or `v2` fails the title gate as a
 * title while its H1 passes. The import is the more useful reading of the same change; the
 * preflight is the frozen instrument. Both are right for their job.
 *
 * What does not import, said out loud rather than silently dropped: design.md prose (their
 * technical context and decisions stay in the change folder, where their workflow owns them) and
 * tasks.md task lists (implementation state belongs to their flow; only the verification contract
 * is judgment and travels). The tool receipt names both.
 */

import fs from 'fs';
import path from 'path';
import { OpenSpecChangeRef } from '../../../scripts/openspec-corpus/openspec-reader';
import { readOpenSpecChangeForPathmode, isProductReadError } from './openspec-product-reader';
import { IntentFields, toVerificationChecks } from './intent-compiler';

export interface OpenSpecImport {
    fields: IntentFields;
    /** What the reader could not carry over — surfaced in the receipt, never silent. */
    notes: string[];
    /** False when nothing judgment-bearing was readable; the caller refuses instead of minting an empty intent. */
    hasContent: boolean;
    /**
     * Why the import produced nothing, when the reason is specific.
     *
     * Separate from `notes` because the tool handler prints its own generic sentence for an empty
     * import ("no readable proposal, design, or spec content"), which is actively WRONG when the
     * real cause is an unreadable change-local intent.md: it points the author at files that were
     * never the problem. A caller must prefer this string when it is set.
     */
    error?: string;
}

/** First `# ` heading in proposal.md, if the author gave the change a name of their own. */
function proposalTitle(dir: string): string | null {
    let raw: string;
    try {
        raw = fs.readFileSync(path.join(dir, 'proposal.md'), 'utf-8');
    } catch {
        return null;
    }
    let inFence = false;
    for (const line of raw.split('\n')) {
        if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        const h1 = line.match(/^#\s+(.+?)\s*$/);
        if (h1) return h1[1].trim();
        // Stop at the first section heading: an H1 below `## Why` is body content, not a name.
        if (/^##\s/.test(line)) break;
    }
    return null;
}

export function importOpenSpecChange(ref: OpenSpecChangeRef): OpenSpecImport {
    // Routed through the product adapter so import and preflight agree about which document
    // carries the judgment. A change written with the pathmode-intent schema has a change-local
    // intent.md, and that file wins; a standard OpenSpec change is read exactly as before.
    const read = readOpenSpecChangeForPathmode(ref);
    if (isProductReadError(read)) {
        return { fields: {} as IntentFields, notes: [], hasContent: false, error: read.error };
    }
    const projection = read.spec;
    const fromIntentMd = read.source === 'intent.md';

    const notes: string[] = [...read.notes];
    if (fromIntentMd) {
        // Named rather than silently dropped, per the evidence-reference decision: we do not
        // manufacture Pathmode EvidenceItems out of a text reference yet, because an anchor to
        // evidence that does not exist in the workspace is a broken promise, not provenance.
        notes.push('Evidence References in intent.md were preserved as text in the source file, not converted into linked evidence. Anchoring them to workspace evidence is a later step.');
    }
    if (!fromIntentMd && fs.existsSync(path.join(ref.dir, 'design.md'))) {
        notes.push('design.md prose (context, decisions) stays in the change folder; only its Non-Goals and verification headings were read.');
    }
    if (!fromIntentMd && fs.existsSync(path.join(ref.dir, 'tasks.md'))) {
        notes.push('tasks.md task lists stay with the OpenSpec workflow; only the verification contract was imported.');
    }

    const fields: IntentFields = {
        // intent.md carries its own H1, which the adapter already preferred; the proposal's H1 is
        // the fallback only when the artifacts are the source.
        title: fromIntentMd ? projection.title : (proposalTitle(ref.dir) ?? projection.title),
        objective: projection.objective,
        outcomes: projection.outcomes,
        constraints: projection.constraints,
        edgeCases: projection.edgeCases,
        // Kinds are preserved, not flattened. An OpenSpec change projects only `test`-shaped
        // checks because that is all its artifacts distinguish, but an intent.md records the
        // feedback loop it meant (fastest check, manual check, shipped signal, regression
        // guard), and rewriting all of those to `test` on import would lose the author's meaning
        // in the one direction where we control both ends.
        verification: {
            checks: toVerificationChecks(projection.verification as IntentFields['verification']).map((c, i) => ({
                id: `vc${i}`,
                kind: c.kind,
                status: c.status ?? ('unknown' as const),
                description: c.description,
                ...(c.verifies ? { verifies: c.verifies } : {}),
            })),
        },
    };

    // Confirmations ride along so a dimension confirmed in the file stays confirmed in the
    // imported intent, rather than being re-asked as if the author had never answered.
    if (projection.confirmations) {
        (fields as IntentFields & { confirmations?: unknown }).confirmations = projection.confirmations;
    }

    return { fields, notes, hasContent: projection.hasContent };
}
