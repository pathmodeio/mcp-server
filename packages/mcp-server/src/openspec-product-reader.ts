/**
 * The product-judgment adapter for an OpenSpec change.
 *
 * WHY THIS IS A SEPARATE LAYER. `scripts/openspec-corpus/openspec-reader.ts` is a frozen
 * instrument: the corpus measurements in docs/research/openspec-corpus-audit.md are only
 * reproducible while it keeps reading exactly what it read then (that is also why it derives the
 * title from the directory name rather than an H1, and why `openspec-import.ts` layers the nicer
 * title on top instead of editing it). Teaching that file about `intent.md` would silently
 * invalidate every recorded rate. So preference lives here, above it, and the reader stays
 * untouched.
 *
 * WHAT THIS FIXES. The `pathmode-intent` schema writes the product judgment to a change-local
 * `intent.md`, ahead of the proposal. The corpus reader has never heard of that file, so before
 * this adapter existed, a change authored faithfully through our own schema graded as
 * "nothing found" on five of six dimensions: we would have shipped a schema whose output our own
 * gate accused of having no product judgment. That is the false-accusation failure the whole
 * unconfirmed-not-absent program exists to remove, so it must not be reintroduced by two of our
 * own tools disagreeing about where judgment lives.
 *
 * THE PRECEDENCE RULES, and each one is a decision rather than a default:
 *
 *  1. A recognized change-local `intent.md` is AUTHORITATIVE for the product fields. It was
 *     written to answer exactly these questions, in a format built for them.
 *  2. No `intent.md` -> fall back to `openSpecChangeToSpec()` unchanged, so a standard OpenSpec
 *     repo grades exactly as it did before this file existed. Pinned by test.
 *  3. An `intent.md` that exists but cannot be read is an ERROR, never a silent fallback. Quietly
 *     grading proposal.md instead would report a verdict about a document the author did not
 *     write, and hide the broken file that caused it.
 *  4. Blank fields are NEVER backfilled from proposal.md. A missing objective in an intent.md is
 *     an unfinished product judgment, and the gate saying so is the product working. Merging the
 *     proposal's `## Why` over the gap would manufacture a pass out of a document written to
 *     answer a different question.
 *
 * Read-only throughout: nothing here writes, moves, or creates a file.
 */

import fs from 'fs';
import path from 'path';
import { openSpecChangeToSpec, OpenSpecChangeRef, OpenSpecProjection } from '../../../scripts/openspec-corpus/openspec-reader';
import { hasVerificationContent } from '../../intentspec-format/verificationSection';
import { parseIntentMarkdown } from './local-reader';

/** The file the `pathmode-intent` schema's `product-intent` artifact generates. */
export const CHANGE_LOCAL_INTENT_FILE = 'intent.md';

export type OpenSpecProductSource = 'intent.md' | 'openspec-artifacts';

/**
 * What the adapter hands back.
 *
 * `verification` and `confirmations` are passed through VERBATIM rather than normalized, and both
 * are load-bearing:
 *
 *  - Verification kinds carry the feedback-loop semantics of intent.md. Flattening a
 *    `Fastest check` and a `Shipped signal` both to `test` throws away the distinction the file
 *    was written to record, and import would then write it back wrong.
 *  - Confirmations are what make the four-state gate work at all. `computeReadinessVerdict` reads
 *    `spec.confirmations` to lift a dimension the lexical test could not confirm. Dropping them
 *    re-blocks a dimension a human already confirmed, which is the exact accusation this whole
 *    program exists to stop, aimed at someone who did the extra work to answer it.
 */
export interface PathmodeProductSpec extends Omit<OpenSpecProjection, 'verification'> {
    /** The parsed verification object, kinds intact. */
    verification: unknown;
    /** Present only when the source file carried a `## Confirmations` section. */
    confirmations?: unknown;
}

export interface OpenSpecProductRead {
    /** Same shape either way, so every caller is source-agnostic. */
    spec: PathmodeProductSpec;
    source: OpenSpecProductSource;
    /** Absolute path of the intent.md that won, when one did. */
    intentPath?: string;
    /** Losses and limitations, surfaced in receipts rather than left silent. */
    notes: string[];
}

export interface OpenSpecProductError {
    error: string;
    intentPath: string;
}

export type OpenSpecProductResult = OpenSpecProductRead | OpenSpecProductError;

export function isProductReadError(r: OpenSpecProductResult): r is OpenSpecProductError {
    return (r as OpenSpecProductError).error !== undefined;
}

/**
 * Does this parse carry any product judgment at all?
 *
 * Title alone does not count: `parseIntentMarkdown` defaults it to 'Untitled Intent', so a file
 * of pure comments would otherwise read as "recognized" and grade as five empty gates. Text that was
 * not read does count: the verdict quotes it, which helps more than saying the sections are missing.
 */
function carriesJudgment(intent: ReturnType<typeof parseIntentMarkdown>): boolean {
    return Boolean(
        (intent.objective || '').trim() ||
        (intent.outcomes || []).length ||
        (intent.constraints || []).length ||
        (intent.edgeCases || []).length ||
        hasVerificationContent(intent.verification) ||
        (intent.unreadText || []).length ||
        (intent.notInEffect || []).length
    );
}

/** Project a parsed intent.md onto the six-gate shape, keeping what makes it an intent.md. */
function intentToProjection(intent: ReturnType<typeof parseIntentMarkdown>): PathmodeProductSpec {
    const spec: PathmodeProductSpec = {
        // The title is taken as written, with NO fallback to the change-directory name. An
        // earlier version substituted the directory name whenever it saw the 'Untitled Intent'
        // placeholder, which quietly handed a passing title gate to a scaffold nobody had filled
        // in: the directory is always named something, so the gate could never report an
        // unnamed change. `parseIntentMarkdown` already defaults a title-less file to 'Untitled
        // Intent', and the gate knows that string is a placeholder, so passing it through is
        // what makes an unfinished file read as unfinished.
        title: intent.title || '',
        objective: (intent.objective || '').trim(),
        outcomes: (intent.outcomes || []).map(o => (typeof o === 'string' ? o : String((o as { text?: unknown })?.text ?? ''))).filter(Boolean),
        constraints: (intent.constraints || []).map(c => (typeof c === 'string' ? c : String(c ?? ''))).filter(Boolean),
        edgeCases: (intent.edgeCases || [])
            .map(ec => ({ scenario: String(ec?.scenario ?? '').trim(), expectedBehavior: String(ec?.expectedBehavior ?? '').trim() }))
            .filter(ec => ec.scenario || ec.expectedBehavior),
        // Verbatim: kinds are semantics, not decoration.
        verification: intent.verification ?? {},
        hasContent: true,
    };
    // Only set the key when the file actually carried one, so a spec with no Confirmations
    // section is indistinguishable from one that never had the concept.
    if (intent.confirmations?.length) spec.confirmations = intent.confirmations;
    // What the parser saw and did not read, so this preflight names it too.
    const { standInHeadings, notInEffect, unreadText } = intent;
    return Object.assign(spec, standInHeadings && { standInHeadings }, notInEffect && { notInEffect }, unreadText && { unreadText });
}

/**
 * Read a change's product judgment, preferring a change-local intent.md.
 *
 * `readFile` is injectable so tests can simulate an unreadable file (a permissions error, a
 * directory where a file belongs) without depending on the filesystem to misbehave on cue.
 */
export function readOpenSpecChangeForPathmode(
    ref: OpenSpecChangeRef,
    io: { exists?: (p: string) => boolean; readFile?: (p: string) => string } = {}
): OpenSpecProductResult {
    const exists = io.exists ?? ((p: string) => { try { return fs.existsSync(p); } catch { return false; } });
    const readFile = io.readFile ?? ((p: string) => fs.readFileSync(p, 'utf-8'));

    const intentPath = path.join(ref.dir, CHANGE_LOCAL_INTENT_FILE);
    if (!exists(intentPath)) {
        // Rule 2: a standard OpenSpec repo is graded exactly as before.
        return { spec: openSpecChangeToSpec(ref), source: 'openspec-artifacts', notes: [] };
    }

    let raw: string;
    try {
        raw = readFile(intentPath);
    } catch (e) {
        // Rule 3. Name the file and the reason; do not grade something else instead.
        return { error: `Found ${CHANGE_LOCAL_INTENT_FILE} in this change but could not read it: ${e instanceof Error ? e.message : String(e)}`, intentPath };
    }

    let intent: ReturnType<typeof parseIntentMarkdown>;
    try {
        intent = parseIntentMarkdown(raw, ref.id);
    } catch (e) {
        // gray-matter throws on malformed frontmatter. Same rule: an explicit failure beats a
        // verdict about a different document.
        return { error: `Found ${CHANGE_LOCAL_INTENT_FILE} in this change but could not parse it: ${e instanceof Error ? e.message : String(e)}`, intentPath };
    }

    if (!carriesJudgment(intent)) {
        return {
            error: `Found ${CHANGE_LOCAL_INTENT_FILE} in this change but read no product judgment from it. Expected at least one of ## Objective, ## Outcomes, ## Constraints, ## Edge Cases, or ## Verification. Renaming a heading makes its section invisible.`,
            intentPath,
        };
    }

    const notes = [
        `Product judgment read from ${CHANGE_LOCAL_INTENT_FILE}; proposal.md, design.md, spec deltas, and tasks.md were not merged into these fields.`,
    ];
    // Rule 4, said out loud rather than inferred from an empty verdict line.
    const unread = new Set<string>((intent.unreadText || []).map(({ field }) => field));
    const blank = [
        !(intent.objective || '').trim() && 'objective',
        !(intent.outcomes || []).length && !unread.has('outcomes') && 'outcomes',
        !(intent.constraints || []).length && !unread.has('constraints') && 'constraints',
        !(intent.edgeCases || []).length && !unread.has('edgeCases') && 'edge cases',
        !hasVerificationContent(intent.verification) && !unread.has('verification') && 'verification',
    ].filter(Boolean) as string[];
    if (blank.length) {
        notes.push(`${CHANGE_LOCAL_INTENT_FILE} left ${blank.join(', ')} empty. These are reported as missing rather than filled in from proposal.md, because an unfinished product judgment is the thing worth seeing.`);
    }

    return { spec: intentToProjection(intent), source: 'intent.md', intentPath, notes };
}
