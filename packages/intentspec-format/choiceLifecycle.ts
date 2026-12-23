/** Answer provenance and reversal shared by hosted intake and the keyless tool. */
import { isResolvedChoice, type BriefChoice } from './briefChoices';
import type { ChoiceResolutionSpec } from './choiceResolution';

type Body = ChoiceResolutionSpec;

const squash = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const outcomeText = (outcome: unknown): string =>
    squash(typeof outcome === 'string' ? outcome : (outcome as { text?: unknown } | null)?.text);

type Applied = NonNullable<BriefChoice['applied']>;
const property = (value: unknown, key: string): unknown => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
const edgeCaseKey = (e: unknown) => `${squash(property(e, 'scenario'))}\n${squash(property(e, 'expectedBehavior'))}`;

/** What resolving added to the body: everything in `after` that `before` did not have, by value. */
export function appliedBetween(before: Body, after: Body): Applied {
    const added = <T>(was: T[] | undefined, now: T[] | undefined, key: (value: T) => string): T[] => {
        const remaining = new Map<string, number>();
        for (const value of was || []) remaining.set(key(value), (remaining.get(key(value)) || 0) + 1);
        return (now || []).filter(value => {
            const k = key(value);
            const left = remaining.get(k) || 0;
            if (left > 0) { remaining.set(k, left - 1); return false; }
            return true;
        });
    };
    const applied: Applied = {};
    const outcomes = added(before.outcomes, after.outcomes, outcomeText).map(outcomeText);
    const constraints = added(before.constraints, after.constraints, squash).map(squash);
    const edgeCases = added(before.edgeCases, after.edgeCases, edgeCaseKey)
        .map(e => ({ scenario: squash(property(e, 'scenario')), expectedBehavior: squash(property(e, 'expectedBehavior')) }));
    const outOfScope = added(before.scope?.outOfScope, after.scope?.outOfScope, squash).map(squash);
    const decisions = added(before.decisions, after.decisions, d => squash(property(d, 'choice'))).map(d => squash(property(d, 'choice')));
    if (outcomes.length) applied.outcomes = outcomes;
    if (constraints.length) applied.constraints = constraints;
    if (edgeCases.length) applied.edgeCases = edgeCases;
    if (outOfScope.length) applied.outOfScope = outOfScope;
    if (decisions.length) applied.decisions = decisions;
    return applied;
}

type ClaimField = 'outcome' | 'constraint' | 'edgeCase';

/**
 * Remove one occurrence of each recorded value, from the end. A value another answered choice
 * still promises is kept and handed to that choice (`inherited`), so the last answer standing
 * removes it: dropping the only record of who added a shared requirement is how one outlived
 * every answer that asked for it (Codex review of 358112a9). `missing` counts values the person
 * has edited since, which are left in place.
 */
function removeRecorded<T>(
    list: T[], recorded: string[] | undefined, key: (value: T) => string, heirOf: (value: string) => string | undefined,
): { list: T[]; missing: number; inherited: { heir: string; value: string }[] } {
    const next = [...list];
    let missing = 0;
    const inherited: { heir: string; value: string }[] = [];
    for (const value of recorded || []) {
        const keys = next.map(key);
        const index = keys.lastIndexOf(value);
        if (index === -1) { missing++; continue; }
        // Keep it only when this is the last copy and another answer still needs it. A second copy
        // (one that pre-dated the answer, or a hand-edited duplicate) still backs the other choice,
        // so this answer's copy can go.
        const heir = heirOf(value);
        if (heir && keys.filter(k => k === value).length === 1) { inherited.push({ heir, value }); continue; }
        next.splice(index, 1);
    }
    return { list: next, missing, inherited };
}

export function reopenChoice<T extends ChoiceResolutionSpec>(intent: T, choices: BriefChoice[], choice: BriefChoice):
    { ok: true; intent: T; choice: BriefChoice; summary: string } | { ok: false; error: string } {
    if (choice.state === 'open') return { ok: false, error: `"${choice.question}" is already open.` };
    const dependents = choices.filter(other => other.id !== choice.id && isResolvedChoice(other)
        && (other.dependsOn || []).some(dependency => dependency.id === choice.id));
    if (dependents.length) {
        return { ok: false, error: `Reopen the choices that depend on this one first: ${dependents.map(d => `"${d.question}" (${d.id})`).join(', ')}.` };
    }
    // Only what this answer recorded adding is removed: never text reconstructed from the claims,
    // which may have been edited since or may name a requirement that existed before the answer.
    const applied = choice.applied || {};
    const heir = (field: Exclude<ClaimField, 'edgeCase'>) => (text: string) => choices.find(other => other.id !== choice.id
        && (other.state === 'accepted' || other.state === 'settled')
        && other.claims.some(claim => claim.field === field && squash(claim.text) === text))?.id;
    const outcomes = removeRecorded(intent.outcomes || [], applied.outcomes, outcomeText, heir('outcome'));
    const constraints = removeRecorded(intent.constraints || [], applied.constraints, squash, heir('constraint'));
    // An edge case is its scenario and its behavior: another choice inherits one only when it
    // promises both, the scenario as applyChoiceClaims writes it (the claim's, else the question).
    const edgeCaseHeir = (key: string) => choices.find(other => other.id !== choice.id
        && (other.state === 'accepted' || other.state === 'settled')
        && other.claims.some(claim => claim.field === 'edgeCase'
            && edgeCaseKey({ scenario: claim.scenario || other.question, expectedBehavior: claim.text }) === key))?.id;
    const edgeCases = removeRecorded(intent.edgeCases || [], applied.edgeCases?.map(edgeCaseKey), edgeCaseKey, edgeCaseHeir);
    const none = () => undefined;
    const outOfScope = removeRecorded(intent.scope?.outOfScope || [], applied.outOfScope, squash, none);
    const decisions = removeRecorded(intent.decisions || [], applied.decisions, d => squash(property(d, 'choice')), none);

    // Hand each kept requirement to the answered choice that still promises it.
    const inheritedBy = new Map<string, NonNullable<BriefChoice['applied']>>();
    const inherit = (entries: { heir: string; value: string }[], add: (record: NonNullable<BriefChoice['applied']>, value: string) => void) => {
        for (const { heir: id, value } of entries) {
            const current = inheritedBy.get(id) ?? structuredClone(choices.find(c => c.id === id)!.applied ?? {});
            add(current, value);
            inheritedBy.set(id, current);
        }
    };
    const addUnique = (list: string[] | undefined, value: string) => (list || []).includes(value) ? (list || []) : [...(list || []), value];
    inherit(outcomes.inherited, (record, value) => { record.outcomes = addUnique(record.outcomes, value); });
    inherit(constraints.inherited, (record, value) => { record.constraints = addUnique(record.constraints, value); });
    inherit(edgeCases.inherited, (record, value) => {
        const [scenario, expectedBehavior] = [value.slice(0, value.indexOf('\n')), value.slice(value.indexOf('\n') + 1)];
        if (!(record.edgeCases || []).some(e => edgeCaseKey(e) === value)) record.edgeCases = [...(record.edgeCases || []), { scenario, expectedBehavior }];
    });

    const {
        resolvedBy: _by, resolvedAt: _at, resolutionReason: _reason, answer: _answer,
        assurance: _assurance, source: _source, anchor: _anchor, settledBy: _settledBy, applied: _applied, ...rest
    } = choice;
    const reopened: BriefChoice = choice.kind === 'answer'
        ? { kind: 'question', id: choice.id, question: choice.question, state: 'open', dependsOn: choice.dependsOn, previousAnswer: choice.recommendation }
        : { ...rest, state: 'open' };
    const missing = outcomes.missing + constraints.missing + edgeCases.missing + outOfScope.missing + decisions.missing;
    const kept = outcomes.inherited.length + constraints.inherited.length + edgeCases.inherited.length;
    const notes = [
        !choice.applied ? ' It was resolved without an answer record, so nothing was removed from the spec.' : '',
        missing ? ` ${missing} requirement${missing === 1 ? '' : 's'} it added ${missing === 1 ? 'was' : 'were'} edited since and left in place.` : '',
        kept ? ` ${kept} requirement${kept === 1 ? '' : 's'} another answered choice also needs ${kept === 1 ? 'was' : 'were'} kept; that choice removes ${kept === 1 ? 'it' : 'them'} if it is reopened.` : '',
    ].join('');
    return {
        ok: true,
        choice: reopened,
        intent: {
            ...intent,
            outcomes: outcomes.list,
            constraints: constraints.list,
            edgeCases: edgeCases.list,
            scope: intent.scope ? { ...intent.scope, outOfScope: outOfScope.list } : intent.scope,
            decisions: decisions.list,
            context: {
                ...intent.context,
                briefChoices: choices.map(c => c.id === choice.id ? reopened
                    : inheritedBy.has(c.id) ? { ...c, applied: inheritedBy.get(c.id) } : c),
            },
        },
        summary: `✓ Reopened "${choice.question}". Its recorded answer and what it added to the spec were removed; it blocks the preflight again until a person answers it.${notes}`,
    };
}
