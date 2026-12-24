import { describe, expect, it } from 'vitest';
import { parseIntentMarkdown } from './local-reader';
import { formatIntentMd } from './intent-compiler';

const context = [
    'Call the existing worker:', '', '  ```ts',
    '  const comment = "<!-- preserve this literal -->";',
    '  runCleanup(candidates, now);', '  ```', '',
    '~~~md', '# Example title', '## Outcomes', '- Fake outcome',
    '## Implementation Context', 'Not a new field', '~~~', '',
    '### Existing behavior', 'Preserve the paid period.',
].join('\n');
const markdown = [
    '# Cleanup', '## Objective', 'Free ended allocations.',
    '## Implementation Context', context,
    '## Outcomes', '- Only ended allocations are released.',
    '## Verification', '- Run the boundary check.',
].join('\n');

describe('implementation context with fenced code', () => {
    it('preserves code verbatim without interpreting its headings and lists as spec fields', () => {
        const spec = parseIntentMarkdown(markdown);
        expect(spec.implementationContext).toBe(context);
        expect(spec.title).toBe('Cleanup');
        expect(spec.outcomes).toEqual(['Only ended allocations are released.']);
        expect(spec.verification.checks).toEqual([{ kind: 'manual', description: 'Run the boundary check.' }]);
    });

    it('does not restore lost code on a later save: read, write and reread agree', () => {
        const first = parseIntentMarkdown(markdown);
        const saved = formatIntentMd({
            ...first, implementationContextText: first.implementationContext,
        });
        const second = parseIntentMarkdown(saved);
        expect(second.implementationContext).toBe(context);
        expect(second.outcomes).toEqual(first.outcomes);
    });

    it('ignores hidden headings and preserves comment syntax inside fences', () => {
        const hidden = '<!--\n## Implementation Context\nHidden template\n-->\n';
        expect(parseIntentMarkdown(markdown + '\n' + hidden).implementationContext).toBe(context);
    });

    it('does not close a longer fence with a short marker or a marker carrying text', () => {
        const text = ['````md', '```', '## Outcomes', '- Example', '````not-a-close', '## Constraints', '- Example', '````', 'After code.'].join('\n');
        const spec = parseIntentMarkdown('# Title\n## Implementation Context\n' + text + '\n## Outcomes\n- Real outcome');
        expect(spec.implementationContext).toBe(text);
        expect(spec.outcomes).toEqual(['Real outcome']);
    });
});
