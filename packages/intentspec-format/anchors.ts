// Anchor resolution for IntentSpec evidence, beyond the schema's pattern check:
// anchors must point at sections that exist. Mirrors the check in
// validate-intentspec-action (src/index.ts) so the browser validator and CI
// return the same verdict on the same spec.
//
// The Pathmode CLI runs this same function. The two implementations are held together by public/intentspec.anchors-corpus.json:
// intentspecAnchorsCorpus.test.ts runs it through this function, the action's
// test/run.js runs the same file through its CLI, and the action's weekly drift job
// re-fetches it from intentspec.org. Change the behavior here and that corpus has to
// change too, which is what makes the action's tests go red.

const INDEXED_SECTIONS: Record<string, string> = {
    outcome: 'outcomes',
    edgeCase: 'edgeCases',
    constraint: 'constraints',
    healthMetric: 'healthMetrics',
};

export function resolveAnchorErrors(data: unknown): string[] {
    const errors: string[] = [];
    if (data === null || typeof data !== 'object') return errors;
    const spec = data as Record<string, unknown>;
    const evidence = Array.isArray(spec.evidence) ? spec.evidence : [];
    const lengthOf = (section: string): number => {
        const value = spec[INDEXED_SECTIONS[section]];
        return Array.isArray(value) ? value.length : 0;
    };
    evidence.forEach((item, i) => {
        const anchors = Array.isArray(item?.anchors) ? item.anchors : [];
        anchors.forEach((anchor: unknown) => {
            if (typeof anchor !== 'string') return;
            if (anchor === 'objective' || anchor === 'userGoal') {
                if (!spec[anchor]) {
                    errors.push(`/evidence/${i}/anchors "${anchor}" targets a field that is not present in this spec`);
                }
                return;
            }
            const match = anchor.match(/^(outcome|edgeCase|constraint|healthMetric):(\d+)$/);
            if (!match) return; // format itself is enforced by the schema
            const [, section, index] = match;
            const count = lengthOf(section);
            if (Number(index) >= count) {
                errors.push(`/evidence/${i}/anchors "${anchor}" does not resolve: this spec has ${count} ${section} entr${count === 1 ? 'y' : 'ies'}`);
            }
        });
    });
    return errors;
}
