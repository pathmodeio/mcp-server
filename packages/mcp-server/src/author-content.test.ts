/**
 * @vitest-environment node
 *
 * Regression, 2026-09-25. intent_save rebuilt a hand-written intent.md from the spec and dropped
 * everything the spec has no field for. Probed on the built server: after one repair save, an
 * Anthropic-format intent.md lost its Author/Status line and its "Affected users and systems"
 * and "Open questions" sections, silently, in the file the product owner reviewed.
 *
 * The guards: a save that edits a recognized field leaves the author's other content intact, a
 * second save never doubles it, what the parser reads is unchanged by carrying, and content the
 * new save replaced (the old field sections and the writer's own generated sections) is not
 * brought back. Unknown peer sections remain independent of Implementation Context.
 */
import { describe, expect, it } from 'vitest';
import { carryAuthorContent } from './author-content';
import { formatIntentMd } from './intent-compiler';
import { SECTION_ALIASES } from '../../intentspec-format/normalize';
import { parseIntentMarkdown } from './local-reader';

const ANTHROPIC_DRAFT = `# Intent: shipment status self-service
Author: Sam. Status: draft.
## Problem
Customers cannot check shipment status without phoning support.
## Proposed outcome
Customers see shipment status and the expected delivery date in their account.
## Affected users and systems
Customers, support agents, and the shipment API.
## Constraints
No new personal data in the account page. Existing authentication only.
## Open questions
Should guest customers have access too?`;

const repaired = (overrides: Record<string, unknown> = {}) => formatIntentMd({
    id: 'intent-1',
    title: 'Shipment status self-service',
    objective: 'Customers phone support to learn where their shipment is, 400 calls a week.',
    outcomes: ['Customers see shipment status in their account', 'Status calls to support drop by 30% within a month'],
    constraints: ['No new personal data in the account page.'],
    edgeCases: [{ scenario: 'Shipment API is down', expectedBehavior: 'Show the last known status with its time' }],
    verification: { checks: [{ kind: 'fastest', description: 'Unit test renders status for a shipped order' }] },
    ...overrides,
} as never, { version: 2, status: 'draft' });

/** The field values a reader gets, without the id and version bookkeeping. */
const fieldsOf = (content: string) => {
    const { id: _id, version: _version, unreadText: _unread, notInEffect: _scope, ...rest } = parseIntentMarkdown(content);
    return rest;
};

describe('carryAuthorContent', () => {
    describe.each(['Problem', 'Why'])('## %s shadowed by a frontmatter objective', alias => {
        const previous = `---\nobjective: Analysts cannot reconcile exports.\n---\n# Export reconciliation\n\n## ${alias}\nEach reconciliation costs four hours.\n`;

        it.each([
            '# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n',
            '---\nobjective: Analysts cannot reconcile exports.\n---\n# Export reconciliation\n',
        ])('preserves the unread section when the saved objective still shadows it (%s)', next => {
            const result = carryAuthorContent(previous, next);
            expect(result.content).toContain(`## ${alias}\nEach reconciliation costs four hours.`);
            expect(result.carried).toEqual([alias]);
            expect(result.dropped).toEqual([]);
            expect(fieldsOf(result.content)).toEqual(fieldsOf(next));
            expect(carryAuthorContent(result.content, next).content).toBe(result.content);
        });

        it('reports the section when clearing the objective would activate it', () => {
            const next = '# Export reconciliation\n';
            expect(carryAuthorContent(previous, next)).toEqual({ content: next, carried: [], dropped: [alias], lost: [] });
        });
    });

    describe('## Proposed outcome beside frontmatter outcomes', () => {
        // A section list overrides frontmatter; section prose does not. So prose here is unread,
        // and before 2026-09-27 a save dropped it with nothing in `dropped`.
        const frontmatter = '---\noutcomes:\n  - Exports reconcile in under ten minutes\n  - Zero manual re-filtering per week\n---\n';
        const previous = `${frontmatter}# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n\n## Proposed outcome\nAnalysts stop dreading Mondays.\n`;

        it('the parser reads the frontmatter list, not the prose', () => {
            expect(parseIntentMarkdown(previous).outcomes).toEqual(['Exports reconcile in under ten minutes', 'Zero manual re-filtering per week']);
        });

        it.each([
            '# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n\n## Outcomes\n- Exports reconcile in under ten minutes\n- Zero manual re-filtering per week\n',
            `${frontmatter}# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n`,
        ])('preserves the prose while the saved file still shadows it, without changing the saved spec (%s)', next => {
            const result = carryAuthorContent(previous, next);
            expect(result.content).toContain('## Proposed outcome\nAnalysts stop dreading Mondays.');
            expect(result.carried).toEqual(['Proposed outcome']);
            expect(result.dropped).toEqual([]);
            expect(fieldsOf(result.content)).toEqual(fieldsOf(next));
            expect(carryAuthorContent(result.content, next).content).toBe(result.content);
        });

        it('keeps the prose when nothing shadows it any more, because a paragraph is never an outcome', () => {
            const next = '# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n';
            const { content, carried, dropped } = carryAuthorContent(previous, next);
            expect([carried, dropped]).toEqual([['Proposed outcome'], []]);
            expect(parseIntentMarkdown(content).outcomes).toEqual([]);
        });

        it('treats a list under it as spec, since a section list overrides frontmatter', () => {
            const listed = `${frontmatter}# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n\n## Proposed outcome\n- Analysts reconcile an export in one pass\n`;
            expect(parseIntentMarkdown(listed).outcomes).toEqual(['Analysts reconcile an export in one pass']);
            const next = '# Export reconciliation\n\n## Objective\nAnalysts cannot reconcile exports.\n\n## Outcomes\n- Analysts reconcile an export in one pass\n';
            expect(carryAuthorContent(listed, next)).toEqual({ content: next, carried: [], dropped: [], lost: [] });
        });
    });

    it('keeps the author text and unread sections when a save edits a recognized field', () => {
        const next = repaired();
        const { content, carried } = carryAuthorContent(ANTHROPIC_DRAFT, next);

        expect(content).toMatch(/^# Shipment status self-service\n\nAuthor: Sam\. Status: draft\.\n\n## Objective$/m);
        expect(content).toContain('## Affected users and systems\nCustomers, support agents, and the shipment API.');
        expect(content).toContain('## Open questions\nShould guest customers have access too?');
        expect(carried).toEqual(['text under the title', 'Affected users and systems', 'Open questions']);

        // The edited field is the new text; the fields the spec replaced are not brought back.
        expect(content).toContain('400 calls a week');
        expect(content).not.toContain('## Problem');
        expect(content).not.toContain('## Proposed outcome');
        expect(content).not.toContain('Existing authentication only.');
    });

    it('never changes what the parser reads', () => {
        const next = repaired();
        expect(fieldsOf(carryAuthorContent(ANTHROPIC_DRAFT, next).content)).toEqual(fieldsOf(next));
    });

    it('is idempotent across saves: carried content is kept again, never doubled', () => {
        // One writer output for both saves: it stamps `updated` to the millisecond.
        const next = repaired();
        const first = carryAuthorContent(ANTHROPIC_DRAFT, next).content;
        const second = carryAuthorContent(first, next).content;
        expect(second).toBe(first);
        expect(second.match(/## Open questions/g)).toHaveLength(1);
        expect(second.match(/Author: Sam/g)).toHaveLength(1);
    });

    it('keeps Confirmations last, with carried sections before it', () => {
        const next = `${repaired()}\n\n## Confirmations\n- objective: confirmed`;
        const { content } = carryAuthorContent(ANTHROPIC_DRAFT, next);
        expect(content.indexOf('## Open questions')).toBeLessThan(content.indexOf('## Confirmations'));
        expect(content.trimEnd().endsWith('- objective: confirmed')).toBe(true);
    });

    // A peer heading is not owned by Implementation Context merely because it follows it.
    it('preserves unknown peer sections following Implementation Context', () => {
        // The shape the writer produced before it nested field headings, so the sub-heading is a
        // `##` section in the file.
        const previous = `${repaired({ implementationContextText: 'PLACEHOLDER' }).replace('PLACEHOLDER', '## Where the contracts live\n- old notes')}\n\n## Team notes\nKeep this.`;
        expect(previous).toContain('## Implementation Context\n## Where the contracts live');
        const { content } = carryAuthorContent(previous, repaired({ implementationContextText: 'New context.' }));
        expect(content).toContain('Where the contracts live');
        expect(content).toContain('old notes');
        expect(content).toContain('## Team notes\nKeep this.');
    });

    it('preserves distinct content even when the new file has the same heading', () => {
        const previous = `${ANTHROPIC_DRAFT}\n## Rollout\nOld rollout.`;
        const next = repaired({ implementationContextText: '## Rollout\nNew rollout.' });
        const { content } = carryAuthorContent(previous, next);
        expect(content.match(/^## Rollout$/gm)).toHaveLength(1);
        expect(content).toContain('### Rollout\nNew rollout.');
        expect(content).toContain('Old rollout.');
    });


    it('keeps open questions after implementation context and beside a same-name nested heading', () => {
        const previous = '# Shipment\n## Implementation Context\nUse API.\n## Open questions\nShould guests have access?\n## Constraints\nNo PII.';
        const next = repaired({ implementationContextText: '### Open questions\nWhich API version?' });
        const first = carryAuthorContent(previous, next).content;
        expect(first).toContain('## Open questions\nShould guests have access?');
        expect(first).toContain('### Open questions\nWhich API version?');
        expect(carryAuthorContent(first, next).content).toBe(first);
    });

    // The writer nests field headings, so the same text inside a field is not the author's `##`
    // section and does not replace it. The author's section stays, once.
    it('keeps the author\'s section, once, when the same text is nested in a field', () => {
        const previous = `${ANTHROPIC_DRAFT}\n## Rollout\nKeep this rollout.`;
        const next = repaired({ implementationContextText: '## Rollout\nKeep this rollout.' });
        const first = carryAuthorContent(previous, next).content;
        expect(first.match(/^## Rollout$/gm)).toHaveLength(1);
        expect(first.match(/^### Rollout$/gm)).toHaveLength(1);
        expect(carryAuthorContent(first, next).content).toBe(first);
    });

    it('does not duplicate a complete section already present in the new file', () => {
        const previous = `${ANTHROPIC_DRAFT}\n## Rollout\nKeep this rollout.`;
        const next = `${repaired()}\n## Rollout\nKeep this rollout.\n`;
        expect(carryAuthorContent(previous, next).content.match(/^## Rollout$/gm)).toHaveLength(1);
    });

    it('does not carry sections the writer generates', () => {
        const previous = `${repaired()}\n\n## Supporting Evidence\n- 3 quotes\n\n## Space Context\n**North Star**: x`;
        expect(carryAuthorContent(previous, repaired()).carried).toEqual([]);
    });

    it('keeps a fenced block verbatim, and a heading inside a fence is not a section', () => {
        const previous = `${ANTHROPIC_DRAFT}\n## Example payload\n\`\`\`md\n## Not a heading\n\`\`\`\n## Constraints\nNo PII.`;
        const { content, carried } = carryAuthorContent(previous, repaired());
        expect(content).toContain('## Example payload\n```md\n## Not a heading\n```');
        expect(carried).not.toContain('Not a heading');
    });

    // An unclosed comment or fence runs to the end of the file, so carried as it was it hid the whole
    // new spec, and every later save appended another copy.
    it.each([
        ['comment under the title', '# T\n\n<!-- never closed\n\n## Objective\nOld text.\n'],
        ['fence under the title', '# T\n\n```yaml\n- never closed\n\n## Objective\nOld text.\n'],
        ['fence in a section', '# T\n\n## Notes\n````md\nnever closed\n```\n'],
        ['comment in a section', '# T\n\n## Notes\nText <!-- never closed\n'],
        ['fence inside an unclosed comment', '# T\n\n## Notes\n<!--\n~~~\nnever closed\n'],
        ['fence that only looks closed', '# T\n\n```\none\n```js\ntwo\n'],
    ])('keeps an unclosed %s without hiding the new spec, once', (_name, previous) => {
        const next = repaired();
        const first = carryAuthorContent(previous, next);
        expect(first.content).toContain(previous.trim().split('\n').pop());
        expect(fieldsOf(first.content)).toEqual(fieldsOf(next));
        expect(carryAuthorContent(first.content, next).content).toBe(first.content);
    });

    it('reads a heading as the parser does when a comment shares its line', () => {
        const previous = '# T\n\n## Constraints <!-- hard limits only -->\n- Old limit\n\n<!-- a\n## Not a section\n-->\n';
        const { carried, content } = carryAuthorContent(previous, repaired());
        expect(carried).toEqual([]);
        expect(content).not.toContain('Old limit');
    });

    it('names scope items that counted for nothing and are gone, and not ones the save moved', () => {
        const previous = '# T\n\n## Scope\n**Out of scope:**\n- Billing\n**Not now:**\n- Exports\n- Refunds\n';
        const next = '# T\n\n## Scope\n**Out of scope:**\n- Billing\n- Refunds\n';
        expect(carryAuthorContent(previous, next).lost).toEqual([{ heading: 'Scope', text: ['Exports'] }]);
    });

    describe('text in a field\'s section that no field holds', () => {
        const previous = [
            '# T', '', '## Objective', 'Shoppers lose their cart.', '<!-- ask Sam -->', '', '## Constraints', 'These matter most to support.', '',
            '- Keep the cart for 30 days', '', '1. Never charge twice', '', '## Constraints', 'These matter most to support.', '',
            '- Keep the cart for 30 days', '', '```', 'cart.ttl = 30d', '```', '1. Never charge twice', '',
        ].join('\n');
        const same = '# T\n\n## Objective\nShoppers lose their cart.\n\n## Constraints\n- Keep the cart for 30 days\n';
        const changed = same.replace('30 days', '60 days');

        it('stays exactly as written when the save did not change the field', () => {
            const { content, carried, lost } = carryAuthorContent(previous, same, { keepInFields: true });
            expect(content).toContain('Shoppers lose their cart.\n<!-- ask Sam -->');
            expect(content).toContain('## Constraints\nThese matter most to support.\n\n- Keep the cart for 30 days\n\n```\ncart.ttl = 30d\n```\n1. Never charge twice');
            expect(content.match(/^## Constraints$/gm)).toHaveLength(1);
            expect(carried).toEqual(['text in Objective', 'text in Constraints']);
            // The reader takes the last of two equal headings, so the earlier one goes, and is named.
            expect(lost).toEqual([{ heading: 'Constraints', text: ['These matter most to support.', '1. Never charge twice'] }]);
            expect(fieldsOf(content)).toEqual(fieldsOf(same));
            expect(carryAuthorContent(content, same, { keepInFields: true }).content).toBe(content);
        });

        it('stays around the new items when the save changed the field, apart from text that became an item', () => {
            const next = `${changed}- Never charge twice\n`;
            const { content, carried, lost } = carryAuthorContent(previous, next, { keepInFields: true });
            const items = next.slice(next.indexOf('## Constraints\n') + '## Constraints\n'.length).trim();
            expect(content).toContain(`## Constraints\nThese matter most to support.\n\n${items}\n\n\`\`\`\ncart.ttl = 30d\n\`\`\`\n`);
            expect(content).not.toContain('1. Never charge twice');
            expect(carried).toEqual(['text in Objective', 'text in Constraints']);
            expect(lost).toHaveLength(1);
            expect(fieldsOf(content)).toEqual(fieldsOf(next));
            expect(carryAuthorContent(content, next, { keepInFields: true }).content).toBe(content);
        });

        it('keeps numbered limits when an answered choice adds the first item', () => {
            const before = '# T\n\n## Constraints\n1. Never charge twice\n2. Never store card numbers\n';
            const { content, lost } = carryAuthorContent(before, '# T\n\n## Constraints\n- Apply current prices\n', { keepInFields: true });
            expect(content).toBe('# T\n\n## Constraints\n1. Never charge twice\n2. Never store card numbers\n\n- Apply current prices\n');
            expect(lost).toEqual([]);
        });

        it('is never kept in a connected file, where no reviewer saw it', () => {
            const { content, carried, lost } = carryAuthorContent(previous, same);
            expect(content).toBe(same);
            expect(carried).toEqual([]);
            expect(lost.map(({ heading }) => heading)).toEqual(['Objective', 'Constraints', 'Constraints']);
        });

        it('covers decisions the reader cannot parse, and a wrapped reason', () => {
            const log = '# T\n\n## Decisions & Ruled-Out Alternatives\n- **Keep carts** — people come back\n  within a month\n- We also picked Redis\n';
            const next = '# T\n\n## Decisions & Ruled-Out Alternatives\n- **Keep carts** — people come back\n';
            expect(carryAuthorContent(log, next, { keepInFields: true }).content).toContain('within a month\n- We also picked Redis');
            expect(carryAuthorContent(log, next).lost).toEqual([{ heading: 'Decisions & Ruled-Out Alternatives', text: ['within a month', '- We also picked Redis'] }]);
        });

        it('writes nothing into a code block that shows a spec', () => {
            const example = '## Implementation Context\n```md\n# T\n## Constraints\n- From the example\n## Confirmations\n```\n';
            const before = `# T\n\n${example}\n## Constraints\nHouse rules:\n- Old limit\n`;
            const after = `# T\n\n${example}\n## Constraints\n- New limit\n`;
            const { content } = carryAuthorContent(before, after, { keepInFields: true });
            expect(content).toBe(`# T\n\n${example}\n## Constraints\nHouse rules:\n\n- New limit\n`);
            expect(carryAuthorContent(`Above.\n${before}\n## Notes\nMine.\n`, after).content).toContain('# T\n\nAbove.\n\n## Implementation Context\n```md\n# T\n## Constraints');
        });

        it('keeps the start of a comment that an item opens, so what it hides stays hidden', () => {
            const before = '# T\n\n## Constraints\n- Old limit <!-- was:\n- Never refund\n-->\n';
            const { content } = carryAuthorContent(before, '# T\n\n## Constraints\n- New limit\n', { keepInFields: true });
            expect(content).toBe('# T\n\n## Constraints\n- New limit\n\n<!-- was:\n- Never refund\n-->\n');
            expect(parseIntentMarkdown(content).constraints).toEqual(['New limit']);
        });

        it('keeps a bold line that groups nothing, and text after an empty marker', () => {
            const before = '# T\n\n## Constraints\n**Money:**\n- Old limit\n-\nAsk legal.\n';
            expect(carryAuthorContent(before, '# T\n\n## Constraints\n- New limit\n', { keepInFields: true }).content)
                .toBe('# T\n\n## Constraints\n**Money:**\n\n- New limit\n\nAsk legal.\n');
        });

        it('keeps a workspace section that a local save cannot write', () => {
            const exported = `${same}\n## Supporting Evidence\n- Six tickets in May\n`;
            expect(carryAuthorContent(exported, same, { keepInFields: true }).content).toContain('## Supporting Evidence\n- Six tickets in May');
        });
    });

    it('returns the new file unchanged when there is nothing to carry', () => {
        const next = repaired();
        expect(carryAuthorContent(repaired({ objective: 'Older objective text for the same intent.' }), next))
            .toEqual({ content: next, carried: [], dropped: [], lost: [] });
    });

    // Regression, 2026-09-27. The reader reads an alias only when its canonical heading is absent,
    // so `## Problem` beside `## Objective` was never read. Its heading is still one the parser
    // knows, and the save treated it as spec and deleted text no field held. Driven by the reader's
    // alias table, so an alias added there is guarded here without a new test.
    describe.each(Object.entries(SECTION_ALIASES).flatMap(([field, aliases]) => aliases.map(alias => [field, alias])))(
        'an alias its canonical heading shadows (## %s over ## %s)',
        (field, alias) => {
            const next = `# T\n\n## ${field}\n- Canonical text.\n`;
            const previous = `${next}\n## ${alias}\n- Shadowed text.\n`;

            it('is carried, verbatim and listed, and the parser still reads the canonical section', () => {
                const { content, carried, dropped } = carryAuthorContent(previous, next);
                expect(content).toContain(`## ${alias}\n- Shadowed text.`);
                expect(carried).toEqual([alias]);
                expect(dropped).toEqual([]);
                expect(fieldsOf(content)).toEqual(fieldsOf(next));
            });

            it('is carried again on the next save, never doubled', () => {
                const first = carryAuthorContent(previous, next).content;
                expect(carryAuthorContent(first, next).content).toBe(first);
            });

            // The save emptied the field, so the writer left its heading out. Carried, the alias
            // would become that field, and the file would not hold the spec the save wrote.
            it('is reported, not carried, when the new file would read it', () => {
                const emptied = '# T\n';
                expect(carryAuthorContent(previous, emptied)).toEqual({ content: emptied, carried: [], dropped: [alias], lost: [] });
            });
        },
    );

    it('keeps a shadowed Problem across a real save, and reports it when the save empties the objective', () => {
        const saved = repaired();
        const previous = `${saved}\n\n## Problem\nSupport logs 400 status calls a week.`;
        const kept = carryAuthorContent(previous, saved);
        expect(kept.content).toContain('## Problem\nSupport logs 400 status calls a week.');
        expect(kept.carried).toEqual(['Problem']);
        expect(fieldsOf(kept.content)).toEqual(fieldsOf(saved));

        const next = repaired({ objective: '' });
        expect(next).not.toContain('## Objective');
        const emptied = carryAuthorContent(previous, next);
        expect(emptied.content).not.toContain('400 status calls');
        expect(emptied.dropped).toEqual(['Problem']);
        expect(fieldsOf(emptied.content)).toEqual(fieldsOf(next));
    });
});
