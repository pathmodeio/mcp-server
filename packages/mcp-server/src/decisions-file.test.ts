/**
 * intent/decisions.md (decisions-file.ts): which answers it carries, what it leaves alone, and
 * when a save reply mentions it. Built on the Fieldnote run-4 intent.md, answered through the real
 * answer core and written back as a file, so the reader sees what a save would have written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BriefChoice } from '../../intentspec-format/briefChoices';
import { answerLocalChoice, type LocalChoiceAnswerInput } from './local-choice-answer';
import { parseIntentMarkdown, type LocalIntent } from './local-reader';
import { intentFolderFiles, locateIntentFile } from './intent-file-location';
import {
    collectLocalDecisions, DECISIONS_FILE, DECISIONS_LINK_LINE, DECISIONS_MARKER, decisionsFileNote, earlierDecisionsLine,
    localDecisionsOf, refreshDecisionsFile, renderDecisionsFile,
} from './decisions-file';

const FIXTURE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'fixtures', 'readme-walkthrough', 'intent.md'), 'utf-8');
const CHOICES_LINE = /^productChoices: (.*)$/m;

function run4(): LocalIntent {
    const choices: BriefChoice[] = JSON.parse(FIXTURE.match(CHOICES_LINE)![1]);
    const byId = new Map(choices.map(c => [c.id, c]));
    const fixed = choices.map(c => ({ ...c, dependsOn: c.dependsOn?.map(d => ({ ...d, answer: byId.get(d.id)!.recommendation })) }));
    return parseIntentMarkdown(FIXTURE.replace(CHOICES_LINE, `productChoices: ${JSON.stringify(fixed)}`), 'intent') as LocalIntent;
}
let ids = 0;
const mintId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
const DAY = Date.UTC(2026, 11, 3, 12);
function answered(intent: LocalIntent, input: LocalChoiceAnswerInput, now = DAY): LocalIntent {
    const result = answerLocalChoice(intent, input, now, mintId);
    if (!result.ok) throw new Error(result.error);
    return result.intent;
}
const use = (id: string, answer: string): LocalChoiceAnswerInput => ({ choiceId: id, action: 'use', answer, humanApproved: true });
const KEEP = 'Keep it until the end of what they paid for.';

/** The fixture file with this intent's choices and everything answering them added to the body. */
function asFile(intent: LocalIntent, frontmatter = ''): string {
    const choices = intent.context!.briefChoices as BriefChoice[];
    const added = choices.flatMap(c => (c.applied ? [c.applied] : []));
    const under = (text: string, heading: string, lines: string[]) => lines.length ? text.replace(`## ${heading}\n`, `## ${heading}\n${lines.join('\n')}\n`) : text;
    let text = FIXTURE.replace(CHOICES_LINE, `productChoices: ${JSON.stringify(choices)}${frontmatter ? `\n${frontmatter}` : ''}`);
    text = under(text, 'Outcomes', added.flatMap(a => a.outcomes ?? []).map(line => `- [ ] ${line}`));
    text = under(text, 'Constraints', added.flatMap(a => a.constraints ?? []).map(line => `- ${line}`));
    return under(text, 'Edge Cases', added.flatMap(a => a.edgeCases ?? []).map(e => `- **${e.scenario}**: ${e.expectedBehavior}`));
}

const dirs: string[] = [];
function repo(files: Record<string, string>): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-decisions-')));
    dirs.push(root);
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
    }
    return root;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const read = (root: string) => fs.readFileSync(path.join(root, DECISIONS_FILE), 'utf8');

describe('which answers are carried', () => {
    it('carries an accepted answer with its question, when it reopens and where it was given', () => {
        const [decision, ...rest] = localDecisionsOf(parseIntentMarkdown(asFile(answered(run4(), use('cancel-timing', KEEP)))), 'intent/cancel/intent.md');
        expect(rest).toEqual([]);
        expect(decision).toMatchObject({
            question: 'When a customer cancels, does access end immediately or at the end of the period they have already paid for?',
            decidedAt: DAY,
            source: 'intent/cancel/intent.md', title: 'FN-412 · Self-serve plan cancellation',
        });
        expect(decision.decision).toMatch(/^At the end of the paid period/);
        expect(decision.reopenTrigger).toMatch(/^Finance or legal/);
    });

    it('carries the answer the person gave instead of the agent’s recommendation', () => {
        const intent = answered(run4(), {
            choiceId: 'cancel-timing', action: 'change', answer: 'No, end it right away.', humanApproved: true, reason: 'Legal asked for it.',
            alternative: { answer: 'End access as soon as the customer cancels.', cost: 'Customers lose paid days.', reopenTrigger: 'Legal changes its view.',
                claims: [{ field: 'outcome', text: 'After cancelling, the customer cannot open the app.' }] },
        });
        const [decision] = localDecisionsOf(parseIntentMarkdown(asFile(intent)), 'intent.md');
        expect(decision).toMatchObject({ decision: 'End access as soon as the customer cancels.', reopenTrigger: 'Legal changes its view.' });
    });

    it('leaves out what no person answered: open, deferred, excluded and delegated choices', () => {
        let intent = answered(run4(), { choiceId: 'cancel-timing', action: 'defer' });
        expect(localDecisionsOf(parseIntentMarkdown(asFile(intent)), 'intent.md')).toEqual([]);
        // Each has the person's words on record, and neither is a product decision to hand on.
        intent = answered(run4(), { choiceId: 'past-due-cancel', action: 'delegate', answer: 'You decide.', humanApproved: true });
        expect((intent.context!.briefChoices as BriefChoice[]).find(c => c.id === 'past-due-cancel')).toMatchObject({ state: 'delegated', answer: 'You decide.' });
        expect(localDecisionsOf(intent, 'intent.md')).toEqual([]);
        intent = answered(run4(), { choiceId: 'past-due-cancel', action: 'exclude', answer: 'Not in this one.', humanApproved: true, reason: 'Later.' });
        expect(localDecisionsOf(intent, 'intent.md')).toEqual([]);
        expect(localDecisionsOf(run4(), 'intent.md')).toEqual([]);
    });

    it('leaves out a state the agent set by hand, with no recorded words', () => {
        const intent = answered(run4(), use('cancel-timing', KEEP));
        const choices = (intent.context!.briefChoices as BriefChoice[]).map(c => {
            if (c.id !== 'cancel-timing') return c;
            const { answer: _answer, assurance: _assurance, source: _source, anchor: _anchor, ...bare } = c;
            return bare as BriefChoice;
        });
        expect(localDecisionsOf(parseIntentMarkdown(asFile({ ...intent, context: { ...intent.context, briefChoices: choices } })), 'intent.md')).toEqual([]);
    });

    it('leaves out an answer whose choice was edited afterwards, and one the spec no longer backs', () => {
        const file = asFile(answered(run4(), use('cancel-timing', KEEP)));
        expect(localDecisionsOf(parseIntentMarkdown(file.replace('End access immediately by reusing revokeAccess.', 'End access at once.')), 'intent.md')).toEqual([]);
        // The fixture file without the claims the answer added to its body.
        const unbacked = FIXTURE.replace(CHOICES_LINE, file.match(CHOICES_LINE)![0]);
        expect(localDecisionsOf(parseIntentMarkdown(unbacked), 'intent.md')).toEqual([]);
    });

    it('leaves out a file connected to a workspace, whose decisions the workspace carries', () => {
        const file = asFile(answered(run4(), use('cancel-timing', KEEP)), 'specVersion: "abc123"');
        expect(localDecisionsOf(parseIntentMarkdown(file), 'intent.md')).toEqual([]);
    });
});

describe('the file', () => {
    const first = () => asFile(answered(run4(), use('cancel-timing', KEEP)));
    const later = () => asFile(answered(run4(), use('cancel-timing', 'Same as before.'), DAY + 86_400_000));

    it('is created from every intent file, newest answer first, and says where a link could go', () => {
        const root = repo({ 'intent/cancel/intent.md': first(), 'intent/cleanup/intent.md': later() });
        const result = refreshDecisionsFile(root);
        expect(result).toMatchObject({ status: 'created', count: 2, unreadable: [], linkIn: 'AGENTS.md or CLAUDE.md' });
        const text = read(root);
        expect(text.startsWith(DECISIONS_MARKER)).toBe(true);
        expect(text).toContain('## FN-412 · Self-serve plan cancellation (intent/cancel/intent.md)');
        expect(text).toMatch(/^- \*\*When a customer cancels, .*\?\*\* At the end of the paid period .* Reopen if: Finance or legal .* \(2026-12-03\)$/m);
        expect(text.indexOf('intent/cleanup/intent.md')).toBeLessThan(text.indexOf('intent/cancel/intent.md'));
        expect(text).toContain('Nobody’s identity was checked');
        // The person's words, the alternative and the reasons stay in the intent file it names.
        expect(text).not.toContain(KEEP);
        expect(text).not.toContain('End access immediately by reusing revokeAccess.');
        expect(text).not.toContain('The customer has paid through');
        expect(collectLocalDecisions(root).decisions.map(d => d.source)).toEqual(['intent/cleanup/intent.md', 'intent/cancel/intent.md']);
        const note = decisionsFileNote(result).join('\n');
        expect(note).toContain(`✓ Wrote ${DECISIONS_FILE}: 2 answers`);
        expect(note).toContain('Ask the person once whether to add this line to AGENTS.md or CLAUDE.md, and add it only if they say yes:');
        expect(note).toContain(DECISIONS_LINK_LINE);
    });

    it('says nothing when nothing changed, and never touches the instruction files', () => {
        const root = repo({ 'intent.md': first(), 'CLAUDE.md': '# Mine\n' });
        expect(refreshDecisionsFile(root)).toMatchObject({ status: 'created', linkIn: 'CLAUDE.md' });
        const again = refreshDecisionsFile(root);
        expect(again.status).toBe('unchanged');
        expect(decisionsFileNote(again)).toEqual([]);
        expect(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('# Mine\n');
        expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
    });

    it('does not offer a link the repository already has', () => {
        const root = repo({ 'intent.md': first(), 'AGENTS.md': `Rules.\n${DECISIONS_LINK_LINE}\n` });
        const result = refreshDecisionsFile(root);
        expect(result).toEqual({ status: 'created', count: 1, unreadable: [] });
        expect(decisionsFileNote(result).join('\n')).not.toContain('Ask the person');
    });

    it('follows the intent files when an answer is added or taken back, without offering the link again', () => {
        const root = repo({ 'intent/cancel/intent.md': first() });
        refreshDecisionsFile(root);
        fs.mkdirSync(path.join(root, 'intent/cleanup'));
        fs.writeFileSync(path.join(root, 'intent/cleanup/intent.md'), later());
        const added = refreshDecisionsFile(root);
        expect(added).toEqual({ status: 'updated', count: 2, unreadable: [] });
        expect(decisionsFileNote(added)).toEqual([`✓ Updated ${DECISIONS_FILE}: it now lists 2 answers.`]);
        for (const name of ['cancel', 'cleanup']) fs.writeFileSync(path.join(root, `intent/${name}/intent.md`), FIXTURE);
        expect(refreshDecisionsFile(root)).toMatchObject({ status: 'updated', count: 0 });
        expect(read(root)).toContain('No answers are recorded at the moment.');
        expect(earlierDecisionsLine(root)).toBeNull();
    });

    it('writes nothing when no answer has been recorded', () => {
        const root = repo({ 'intent.md': FIXTURE });
        expect(refreshDecisionsFile(root)).toMatchObject({ status: 'none', count: 0 });
        expect(fs.existsSync(path.join(root, 'intent'))).toBe(false);
    });

    it('leaves a decisions.md that someone else wrote exactly as it is', () => {
        const root = repo({ 'intent.md': first(), [DECISIONS_FILE]: '# Our decisions\n- Ship on Fridays.\n' });
        const result = refreshDecisionsFile(root);
        expect(result).toMatchObject({ status: 'not_ours', count: 1 });
        expect(read(root)).toBe('# Our decisions\n- Ship on Fridays.\n');
        expect(decisionsFileNote(result)[0]).toContain('was not generated by Pathmode, so it was left as it is');
        expect(earlierDecisionsLine(root)).toBeNull();
    });

    it('names an intent file it could not read instead of passing it over', () => {
        const root = repo({ 'intent/cancel/intent.md': first(), 'intent/broken/intent.md': '---\nid: [unclosed\n---\n# Broken\n' });
        const result = refreshDecisionsFile(root);
        expect(result).toMatchObject({ status: 'created', count: 1, unreadable: ['intent/broken/intent.md'] });
        expect(decisionsFileNote(result).join('\n')).toContain('Not read, so their answers are missing from it: intent/broken/intent.md.');
    });

    it('will not write through a link that leads out of the repository', () => {
        const outside = repo({ 'elsewhere.md': `${DECISIONS_MARKER}\nold\n` });
        const root = repo({ 'intent.md': first() });
        fs.mkdirSync(path.join(root, 'intent'));
        fs.symlinkSync(path.join(outside, 'elsewhere.md'), path.join(root, DECISIONS_FILE));
        const result = refreshDecisionsFile(root);
        expect(result.status).toBe('failed');
        expect(fs.readFileSync(path.join(outside, 'elsewhere.md'), 'utf8')).toBe(`${DECISIONS_MARKER}\nold\n`);
        expect(decisionsFileNote(result)[0]).toContain('The intent file itself is saved.');
    });

    it('names each intent file once, above all its answers', () => {
        const intent = answered(answered(run4(), use('cancel-timing', KEEP)), use('past-due-cancel', 'Yes, let them.'));
        const root = repo({ 'intent/cancel/intent.md': asFile(intent) });
        expect(refreshDecisionsFile(root)).toMatchObject({ status: 'created', count: 2 });
        const text = read(root);
        expect(text.match(/intent\/cancel\/intent\.md/g)).toHaveLength(1);
        expect(text.match(/^- \*\*/gm)).toHaveLength(2);
        expect(earlierDecisionsLine(root)).toContain('it lists 2 answers');
    });

    it('keeps a long decision whole and says when no reopen condition was recorded', () => {
        const long = `${'Keep access until the paid period ends, '.repeat(15)}unless the payment was refunded`;
        expect(renderDecisionsFile([{ question: 'When?', decision: long, source: 'intent.md', title: '' }]))
            .toContain(`## intent.md\n\n- **When?** ${long}. No reopen condition recorded.\n`);
    });

    it('keeps a value from a file on one line, so it cannot add a heading or an entry of its own', () => {
        const intent = answered(run4(), {
            choiceId: 'cancel-timing', action: 'change', answer: 'End it.', humanApproved: true, reason: 'Legal.',
            alternative: { answer: 'End it.\n## Mine\n- **Other?** Yes.', cost: 'Paid days.', reopenTrigger: 'Never.\n- **More?** No.',
                claims: [{ field: 'outcome', text: 'After cancelling, the customer cannot open the app.' }] },
        });
        const found = localDecisionsOf(parseIntentMarkdown(asFile(intent)), 'intent.md');
        expect(found).toHaveLength(1);
        expect(renderDecisionsFile(found).match(/^(## |- \*\*)/gm)).toEqual(['## ', '- **']);
    });
});

describe('where the preflight looks', () => {
    it('points at the file once Pathmode keeps it and it has answers', () => {
        const root = repo({ 'intent.md': asFile(answered(run4(), use('cancel-timing', KEEP))) });
        expect(earlierDecisionsLine(root)).toBeNull();
        refreshDecisionsFile(root);
        expect(earlierDecisionsLine(root)).toContain(`read ${DECISIONS_FILE}: it lists 1 answer people have already given`);
    });

    it('never offers the decisions file as the intent to check', () => {
        const root = repo({ [DECISIONS_FILE]: `${DECISIONS_MARKER}\n`, 'intent/notes.md': '# Notes\n' });
        expect(intentFolderFiles(root).otherMarkdown).toEqual([path.join(root, 'intent', 'notes.md')]);
        expect(locateIntentFile(root)).toEqual({ kind: 'absent', otherMarkdown: [path.join(root, 'intent', 'notes.md')] });
    });
});
