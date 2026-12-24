/**
 * PARSED_SECTION_HEADINGS decides what a save treats as spec and what it carries across as author
 * content (author-content.ts). A heading the parser reads but the list omits would be carried AND
 * rewritten, doubling it; one the list names but the parser ignores would be dropped. So each
 * listed heading must change what the parser reads, and the aliases must be listed.
 */
import { describe, expect, it } from 'vitest';
import { SECTION_ALIASES } from '../../intentspec-format/normalize';
import { parseIntentMarkdown, PARSED_SECTION_HEADINGS, readSectionHeadings } from './local-reader';
import { carryAuthorContent } from './author-content';
import { STAND_IN_HEADINGS } from '../../intentspec-format/standInHeadings';

const empty = parseIntentMarkdown('# Title');

describe('PARSED_SECTION_HEADINGS', () => {
    // Content in the shape each extractor reads; the writer's own format for decisions and scope.
    const SAMPLE: Record<string, string> = {
        'Decisions & Ruled-Out Alternatives': '- **Retry once** (instead of: retry forever) — avoids double charges',
        Scope: '**In scope:**\n- The payment step',
    };
    it.each(PARSED_SECTION_HEADINGS.filter(h => h !== 'Confirmations'))('the parser reads ## %s', (heading) => {
        const body = SAMPLE[heading] ?? '- **Checkout retry**: Customers see the payment step within 3 seconds';
        expect(parseIntentMarkdown(`# Title\n## ${heading}\n${body}`)).not.toEqual(empty);
    });

    it('the parser reads ## Confirmations', () => {
        expect(PARSED_SECTION_HEADINGS).toContain('Confirmations');
    });

    it('lists the proto-spec aliases the parser accepts', () => {
        expect(PARSED_SECTION_HEADINGS).toEqual(expect.arrayContaining(['Problem', 'Why', 'Proposed outcome']));
    });

    it('does not list a heading the parser ignores', () => {
        expect(parseIntentMarkdown('# Title\n## Open questions\n- Should guests see it?')).toEqual(empty);
    });
});

/**
 * readSectionHeadings must answer exactly what the parser does, or a save drops text (unread but
 * treated as spec) or doubles it (read but carried). For a list field the answer turns on whether
 * the section holds a list item: a list overrides frontmatter, prose does not.
 */
describe('readSectionHeadings', () => {
    it.each([
        ['Outcomes', 'outcomes'],
        ['Proposed outcome', 'outcomes'],
        ['Constraints', 'constraints'],
        ['Health Metrics', 'healthMetrics'],
    ] as const)('## %s is read for a list, and unread for prose beside frontmatter %s', (heading, key) => {
        const fm = `---\n${key}:\n  - from frontmatter\n---\n# Title\n## ${heading}\n`;
        const prose = `${fm}Only prose here.\n`;
        const listed = `${fm}- from the section\n`;
        expect(parseIntentMarkdown(prose)[key]).toEqual(['from frontmatter']);
        expect(readSectionHeadings(prose).has(heading)).toBe(false);
        expect(parseIntentMarkdown(listed)[key]).toEqual(['from the section']);
        expect(readSectionHeadings(listed).has(heading)).toBe(true);
    });

    it('ignores a heading inside a fenced block, as the parser does', () => {
        expect(readSectionHeadings('# Title\n```\n## Problem\nnot a section\n```\n').has('Problem')).toBe(false);
    });
});

/**
 * Stand-in headings (`## What`) are named by the readiness hint and never read. The two lists must
 * stay disjoint: a heading in both would be read AND hinted as unread, and listing a stand-in in
 * PARSED_SECTION_HEADINGS would make a save treat its section as spec and drop it.
 */
describe('STAND_IN_HEADINGS', () => {
    const standIns = Object.keys(STAND_IN_HEADINGS);
    const aliases = Object.values(SECTION_ALIASES).flat();

    it.each(standIns)('## %s is neither a parsed heading nor an alias', (heading) => {
        expect(PARSED_SECTION_HEADINGS).not.toContain(heading);
        expect(aliases).not.toContain(heading);
    });

    it.each(standIns)('## %s is recorded but read into no field', (heading) => {
        const parsed = parseIntentMarkdown(`# Title\n## ${heading}\n- Build a dashboard for customer insights`);
        expect(parsed.standInHeadings).toEqual([heading]);
        const { standInHeadings: _recorded, ...fields } = parsed;
        expect(fields).toEqual(empty);
    });

    it.each(standIns)('## %s is carried across an update save as author content', (heading) => {
        const previous = `# Title\n\n## ${heading}\nBuild a dashboard for customer insights.\n\n## Objective\nAnalysts re-filter the export by hand.\n`;
        const next = '# Title\n\n## Objective\nAnalysts re-filter the export by hand.\n';
        const { content, carried } = carryAuthorContent(previous, next);
        expect(carried).toContain(heading);
        expect(content).toContain('Build a dashboard for customer insights.');
    });

    it('keeps a ## Why that an earlier alias shadows across an update save', () => {
        // Aliases never merge: `## Problem` outranks `## Why`, so Why is unread and must be carried.
        const previous = '# Title\n\n## Problem\nAnalysts re-filter the export by hand.\n\n## Why\nIt costs a day a week.\n';
        expect(parseIntentMarkdown(previous).objective).toBe('Analysts re-filter the export by hand.');
        const next = '# Title\n\n## Objective\nAnalysts re-filter the export by hand.\n';
        const { content, carried } = carryAuthorContent(previous, next);
        expect(carried).toContain('Why');
        expect(content).toContain('It costs a day a week.');
    });

    it('records nothing for a document without a stand-in, keeping the parsed shape unchanged', () => {
        expect(parseIntentMarkdown('# Title\n## Open questions\n- Should guests see it?')).not.toHaveProperty('standInHeadings');
    });
});
