/**
 * One intent-file write at a time, per server process.
 *
 * Every tool that writes intent.md reads it first, and an `await` sits between that read and the
 * write: resolveWriteTarget asks the client for its workspace roots, and a connected save pushes
 * the spec before the file is rewritten. Two calls in flight together therefore read the same
 * version, and the second write drops what the first added. Fieldnote run 7 (2026-09-26)
 * reproduced it on 1.35.3 with two answer_product_choice calls sent in one tick: both replied
 * "✓ Updated intent spec", v2 then v3, and the file kept one answer.
 *
 * The section is the whole tool handler, so one tool's read and write cannot be split by
 * another's. performIntentSave never takes the lock itself: answer_product_choice reads and
 * resolves before calling it, and that read has to sit inside the same section.
 *
 * In-process only. Another server, or the person's editor, writing the same file is outside what
 * this can see; writeConfirmationRecord's re-read narrows that window for confirmations.
 */
let tail: Promise<void> = Promise.resolve();

/**
 * Run `work` once every write queued before it has settled. Its result or rejection is the
 * caller's; a rejection never blocks the queue.
 */
export function withIntentFileLock<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work);
    tail = run.then(() => undefined, () => undefined);
    return run;
}
