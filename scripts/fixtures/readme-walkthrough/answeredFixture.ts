/**
 * The Fieldnote run-4 intent.md as answer_product_choice leaves it after a person answers all four
 * choices: the tool's core (packages/mcp-server/src/local-choice-answer.ts) on the recorded file,
 * written by the serializer the save uses. The dependents' `dependsOn` answers are made to quote
 * the parent exactly, as the save path now requires; run 4's agent paraphrased them.
 *
 * Test-only. Built, not stored, so it follows the tool when the tool changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatIntentMd } from '../../../packages/mcp-server/src/intent-compiler';
import { answerLocalChoice } from '../../../packages/mcp-server/src/local-choice-answer';
import { parseIntentMarkdown, type LocalIntent } from '../../../packages/mcp-server/src/local-reader';
import { computeReadinessVerdict, formatReadinessFrontmatter } from '../../../packages/mcp-server/src/readiness';

const CHOICES_LINE = /^productChoices: (.*)$/m;

export const ANSWERS: ReadonlyArray<readonly [string, string]> = [
    ['cancel-timing', 'Period end.'], ['refund-on-cancel', 'No refund.'], ['undo-cancel', 'Yes.'], ['past-due-cancel', 'Same rule.'],
];

export function answeredRun4File(): string {
    const text = fs.readFileSync(path.join(__dirname, 'intent.md'), 'utf-8');
    const choices: Array<{ id: string; recommendation: string; dependsOn?: Array<{ id: string; answer: string }> }> = JSON.parse(text.match(CHOICES_LINE)![1]);
    const exact = choices.map(c => ({ ...c, dependsOn: c.dependsOn?.map(d => ({ ...d, answer: choices.find(p => p.id === d.id)!.recommendation })) }));
    let intent = parseIntentMarkdown(text.replace(CHOICES_LINE, `productChoices: ${JSON.stringify(exact)}`), 'intent') as LocalIntent;
    let n = 0;
    const mintId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    for (const [choiceId, answer] of ANSWERS) {
        const result = answerLocalChoice(intent, { choiceId, action: 'use', answer, humanApproved: true }, Date.UTC(2026, 8, 25), mintId);
        if (!result.ok) throw new Error(result.error);
        intent = result.intent;
    }
    return formatIntentMd(intent as never, { status: 'draft', readiness: formatReadinessFrontmatter(computeReadinessVerdict(intent as never)) });
}
