/**
 * Is this decision one the intent already records?
 *
 * `intent_save` re-posts the spec's whole decision list on every push, because the local file is the
 * source and it carries all of them. The endpoint minted a fresh UUID per POST, so ordinary
 * refinement — save, tweak a sentence, save again — duplicated the entire audit log each time and
 * marched it toward the 100-entry cap, after which further appends vanish silently.
 *
 * Content is the identity, not an id: local specs carry no decision ids to send, and the natural key
 * of a decision is what was chosen and why. Comparing normalised text makes a repeated push a no-op
 * without a schema change or a client release.
 *
 * Whitespace and case are normalised because a re-save can reflow text without changing the decision.
 * `reopenTrigger` and `evidenceIds` are deliberately NOT part of the key: adding either to a decision
 * that already exists is an enrichment of the same call, not a new one.
 */

export interface DecisionLike {
    id?: string;
    choice?: string;
    reason?: string;
    ruledOut?: string;
}

function norm(value: string | undefined): string {
    return (value ?? '').trim().replace(/[\s]+/g, ' ').toLowerCase();
}

export function decisionKey(d: DecisionLike): string {
    return [norm(d.choice), norm(d.reason), norm(d.ruledOut)].join(' :: ');
}

export function findMatchingDecision<T extends DecisionLike>(existing: T[], incoming: DecisionLike): T | undefined {
    const key = decisionKey(incoming);
    return existing.find((d) => decisionKey(d) === key);
}

/**
 * The log `POST /decisions` leaves after `incoming` is posted onto `existing`, one at a time: each
 * decision lands at the end unless one with the same key is already there. A connected intent_save
 * mirrors this into intent.md, because through that path the workspace log only grows, and the file
 * must not claim a removal the record never made.
 */
export function appendDecisions<T extends DecisionLike>(existing: readonly T[], incoming: readonly T[]): T[] {
    const next = [...existing];
    for (const d of incoming) {
        if (!findMatchingDecision(next, d)) next.push(d);
    }
    return next;
}
