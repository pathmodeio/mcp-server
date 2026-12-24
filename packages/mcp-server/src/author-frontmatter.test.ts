/**
 * @vitest-environment node
 *
 * Regression, 2026-12-24 (pathmodeio/intentspec#11). intent_save rebuilt the frontmatter from the
 * keys it writes, so a team's own key, and IntentSpec fields such as `evidence`, were deleted.
 */
import { describe, expect, it } from 'vitest';
import { carryAuthorFrontmatter, keepMeasurements, unreadableMeasurements } from './author-frontmatter';
import { renderIntentFile } from './intent-file-writer';
import { parseFrontmatter, parseIntentMarkdown } from './local-reader';

const FIELDS = {
    title: 'Filtered export',
    objective: 'Analysts re-filter the weekly export by hand every Monday.',
    outcomes: ['Export contains only filtered rows', 'User sees a file'],
    constraints: ['Must never include PII columns'],
};
const save = (previous: string, options: Record<string, unknown> = {}) => renderIntentFile({
    fields: FIELDS as never, id: 'rt', version: 2, status: 'draft', created: '2026-01-01T00:00:00.000Z',
    previous, keepAuthorFrontmatter: true, ...options,
});
const file = (frontmatter: string) => `---\nid: rt\nstatus: draft\n${frontmatter}\n---\n# Filtered export\n\n## Outcomes\n- Export contains only filtered rows\n- User sees a file\n`;
const dataOf = (content: string) => parseFrontmatter(content).data;

describe('frontmatter a local save keeps', () => {
    it('keeps a team key and the IntentSpec fields no section holds, as written', () => {
        const own = [
            '# owned by payments',
            'x-team: payments',
            'strategicAlignment: high',
            'evidence:',
            '  - type: friction',
            '    # ticket, not a quote',
            '    excerpt: "Ticket 4421"',
            '    anchors: ["outcome:0"]',
            'x-notes: |',
            '  first',
            '',
            '  # not a comment',
        ].join('\n');
        const result = save(file(own));
        expect(result.content).toContain(own);
        expect(result.keptFrontmatter).toEqual(['x-team', 'strategicAlignment', 'evidence', 'x-notes']);
        expect(result.removedFrontmatter).toEqual([]);
        expect(dataOf(result.content)).toMatchObject({ 'x-team': 'payments', version: 2 });
    });

    it('moves an evidence link with its item, and unlinks it when the item is gone', () => {
        const linked = file('evidence:\n  - type: friction\n    excerpt: "Ticket 4421"\n    anchors: ["outcome:0"]');
        const at = (outcomes: string[]) => {
            const result = save(linked, { fields: { ...FIELDS, outcomes } });
            return { anchors: (dataOf(result.content).evidence as { anchors?: string[] }[])[0].anchors, unlinked: result.unlinkedEvidence };
        };
        expect(at(['User sees a file', 'Export contains only filtered rows'])).toEqual({ anchors: ['outcome:1'], unlinked: [] });
        expect(at(['User sees a file'])).toEqual({ anchors: undefined, unlinked: ['"Ticket 4421" (was outcome:0)'] });
    });

    it('keeps a userGoal in the words of the title, and unlinks evidence from one it removes', () => {
        const goal = (said: string) => save(file(`userGoal: ${said}\nevidence:\n  - {type: quote, excerpt: Asked twice, anchors: [userGoal]}`));
        const same = goal('Filtered export');
        expect(dataOf(same.content)).toMatchObject({ userGoal: 'Filtered export', evidence: [{ anchors: ['userGoal'] }] });
        expect([same.removedFrontmatter, same.unlinkedEvidence]).toEqual([[], []]);
        const other = goal('Export faster');
        expect(dataOf(other.content).userGoal).toBeUndefined();
        expect((dataOf(other.content).evidence as { anchors?: string[] }[])[0].anchors).toBeUndefined();
        expect([other.removedFrontmatter, other.unlinkedEvidence]).toEqual([['userGoal'], ['"Asked twice" (was userGoal)']]);
    });

    it('names edge-case ids, which the section has no place for', () => {
        const edgeCases = [{ scenario: 'No rows', expectedBehavior: 'Say so' }];
        const result = save(file('edgeCases:\n  - {id: ec-1, scenario: No rows, expectedBehavior: Say so}'), { fields: { ...FIELDS, edgeCases } });
        expect(result.removedFrontmatter).toEqual(['edgeCases, id: ec-1']);
    });

    it('does not change what the reader gets, and a second save changes nothing', () => {
        const first = save(file('x-team: payments\nseverity: high'));
        const plain = save(file('x-other: 1'), { keepAuthorFrontmatter: false });
        const fields = (content: string) => ({ ...parseIntentMarkdown(content), severity: undefined });
        expect(fields(first.content)).toEqual(fields(plain.content));
        const stable = (content: string) => content.replace(/^updated: .*$/m, '');
        expect(stable(save(first.content).content)).toBe(stable(first.content));
    });

    it('writes the value when the text alone would not read back the same', () => {
        const aliased = save(file('objective: &why Because\nx-reason: *why'));
        expect(dataOf(aliased.content)['x-reason']).toBe('Because');
        const json = save('---json\n{"id":"rt","status":"draft","x-team":{"name":"payments"}}\n---\n# Filtered export\n');
        expect(dataOf(json.content)['x-team']).toEqual({ name: 'payments' });
    });

    it.each(['"x team": 1', "'x:team': 1", 'x-date: 2026-01-01', 'x-list:\n- a\n- b', '-x: 1'])('reads back %s', own => {
        const previous = file(own);
        const [key] = Object.keys(dataOf(previous)).filter(k => k !== 'id' && k !== 'status');
        const result = save(previous);
        expect(result.keptFrontmatter).toEqual([key]);
        expect(dataOf(result.content)[key]).toEqual(dataOf(previous)[key]);
    });

    it('works on a file with Windows line endings', () => {
        expect(dataOf(save(file('x-team: payments').replace(/\n/g, '\r\n')).content)['x-team']).toBe('payments');
    });
});

describe('frontmatter a save must not bring back', () => {
    it('leaves out keys it regenerates and fields the spec replaced', () => {
        const result = save(file('authorizationNote: old\noutcomes: [Old]\nobjective: Old\ntitle: Old\nreadiness: passed 6/6'));
        expect(result.keptFrontmatter).toEqual([]);
        expect(result.removedFrontmatter).toEqual([]);
        expect(dataOf(result.content)).not.toHaveProperty('authorizationNote');
        expect(parseIntentMarkdown(result.content)).toMatchObject({ title: FIELDS.title, objective: FIELDS.objective });
    });

    it('reports userGoal, which would rename the intent, and a scope the save replaced', () => {
        const previous = file('userGoal: Export faster\nscope:\n  outOfScope: [Cart]');
        expect(save(previous)).toMatchObject({ keptFrontmatter: ['scope'], removedFrontmatter: ['userGoal'] });
        const scoped = save(previous, { fields: { ...FIELDS, scope: { outOfScope: ['Billing'] } } });
        expect(scoped.removedFrontmatter).toEqual(['userGoal', 'scope']);
        expect(parseIntentMarkdown(scoped.content).title).toBe(FIELDS.title);
        // Sent empty, the scope is gone. Left out, it stayed above.
        const cleared = save(previous, { fields: { ...FIELDS, scope: { inScope: [], outOfScope: [] } } });
        expect(cleared.removedFrontmatter).toEqual(['userGoal', 'scope']);
        expect(parseIntentMarkdown(cleared.content).scope).toBeUndefined();
    });

    it('names a comment inside a key it had to rewrite', () => {
        const evidence = 'edgeCases: []\nevidence:\n  # why this quote\n  - type: quote\n    excerpt: Too slow\n    anchors: [objective, "edgeCase:3"]';
        const result = save(file(evidence));
        expect(result.content.includes('# why this quote') || result.removedFrontmatter.includes('# why this quote')).toBe(true);
    });

    it('a connected save removes unreviewed keys and names them', () => {
        const result = save(file('x-team: payments'), { keepAuthorFrontmatter: false });
        expect(result.content).not.toContain('x-team');
        expect(result.removedFrontmatter).toEqual(['x-team']);
    });

    it('carries nothing from frontmatter it cannot parse', () => {
        expect(carryAuthorFrontmatter('---\na: [\n---\n', '---\nid: rt\n---\n', true)).toEqual({ content: '---\nid: rt\n---\n', carried: [], removed: [], unlinked: [] });
    });
});

describe('an explicit empty list', () => {
    it('stays while the save has nothing for that field', () => {
        const result = save(file('edgeCases: []\nhealthMetrics: []\nverification: []\nproblemSeverity: high'));
        expect(result.keptFrontmatter).toEqual(['edgeCases', 'healthMetrics', 'verification', 'problemSeverity']);
        expect(dataOf(result.content)).toMatchObject({ edgeCases: [], healthMetrics: [], verification: [], problemSeverity: 'high' });
        expect(save(result.content).keptFrontmatter).toEqual(['edgeCases', 'healthMetrics', 'verification', 'problemSeverity']);
    });

    it('goes once the save fills the field', () => {
        const edgeCases = [{ scenario: 'Empty dataset', expectedBehavior: 'Show a message' }];
        const result = save(file('edgeCases: []'), { fields: { ...FIELDS, edgeCases } });
        expect(dataOf(result.content)).not.toHaveProperty('edgeCases');
        expect(parseIntentMarkdown(result.content).edgeCases).toEqual(edgeCases);
    });

    it('does not carry the evidence count an older export wrote', () => {
        expect(save(file('evidence: 3')).content).not.toContain('evidence');
    });
});

describe('keepMeasurements', () => {
    const measurement = { source: { provider: 'posthog', queryRef: { kind: 'saved_insight', id: 'abc' } }, expectation: { operator: 'lt', target: 5 } } as never;
    const previous = [{ text: 'A', measurement }, 'B'];

    it('follows the outcome by text when the list is reordered', () => {
        expect(keepMeasurements(['B', 'A'], previous)).toEqual({ outcomes: ['B', { text: 'A', measurement }], lost: [] });
    });

    it('never moves a recipe to a different outcome, and names the one it lost', () => {
        expect(keepMeasurements(['A, reworded', 'B'], previous)).toEqual({ outcomes: ['A, reworded', 'B'], lost: ['A'] });
    });

    it('lets the save clear a recipe', () => {
        const cleared = [{ text: 'A', measurement: null }] as never;
        expect(keepMeasurements(cleared, previous)).toEqual({ outcomes: cleared, lost: [] });
    });

    it('counts recipes the reader cannot use', () => {
        const whole = { ...(measurement as object), window: { kind: 'rolling', duration: '28d' } };
        const withRecipes = (...entries: object[]) => file(`outcomeMeasurements: ${JSON.stringify(entries)}`);
        expect(unreadableMeasurements(withRecipes({ outcome: 0, ...whole }))).toBe(0);
        expect(unreadableMeasurements(withRecipes({ outcome: 0, ...whole }, { outcome: 0 }))).toBe(1);
        expect(unreadableMeasurements(file('x: 1'))).toBe(0);
    });
});
