/**
 * intent/decisions.md: the answers people have given in this repository, in one file a later build
 * reads (keyless local mode).
 *
 * Why it exists. A local answer is saved into that change's own intent.md. The next change gets a
 * new intent.md, and nothing read the earlier one, so a build two weeks later could contradict an
 * answer nobody thought to repeat. Founder decision 2026-12-26, reopening the 2026-11-22 choice in
 * intent/remember-decisions/intent.md that carried decisions for connected workspaces only.
 *
 * What it is. A view, regenerated from the intent files every time one is saved. The intent files
 * stay the record: this file holds nothing they do not, and a hand edit to it is replaced.
 *
 * What it lists. Only an accepted choice the answer tool recorded with the person's own words,
 * still bound to the choice text it answered and still backed by the spec (readBackedFileChoices).
 * A choice the agent settled itself, an excluded or delegated one, and anything in a file connected
 * to a workspace are left out: the first is exactly what should not be carried as settled, and a
 * workspace carries its own approved decisions.
 *
 * What an entry holds. The question, the decision, when to reopen it, and the intent file it came
 * from. The person's words, the alternative and the reasons stay in that file: with them, this
 * repository's 54 answers came to 9,100 words, too much to read before every change (2026-12-26).
 * A decision is never cut short, because its condition is often at the end.
 *
 * What it is not. Verified. The intent files are agent-editable and `humanApproved` is the agent's
 * assertion, so the file says so at the top.
 *
 * It is written only inside the repository, only to a file Pathmode generated (or a new one), and
 * every write is named in the tool reply. A decisions.md someone else wrote is left alone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hasChoiceAnswer, isNeutralExplanation, readBackedFileChoices, type BriefChoice } from '../../intentspec-format/briefChoices';
import { DECISIONS_FILE_NAME, INTENT_FILE_NAME, INTENT_FOLDER, intentFolderFiles } from './intent-file-location';
import { parseIntentMarkdown } from './local-reader';
import { replaceFile } from './replace-file';

/** As a person or an agent reads it: always with forward slashes. */
export const DECISIONS_FILE = `${INTENT_FOLDER}/${DECISIONS_FILE_NAME}`;
/** The first line of a file Pathmode generated. Without it the file is someone else's. */
export const DECISIONS_MARKER = '<!-- PATHMODE:DECISIONS generated from the intent files in this repository. Edit those, not this file: a change here is replaced. -->';
/** Agent instruction files a link to the decisions file can live in. */
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
/** The line a person is asked whether to add. Read by any agent, with or without Pathmode. */
export const DECISIONS_LINK_LINE = `Before planning a change, read ${DECISIONS_FILE}: it lists product decisions people have already made in this repository.`;

export interface CarriedLocalDecision {
    question: string;
    decision: string;
    reopenTrigger?: string;
    decidedAt?: number;
    /** The intent file it was answered in, relative to the repository, with forward slashes. */
    source: string;
    /** That intent's title. */
    title: string;
}

/** One line, so a value read from a file cannot start a heading or a list item of its own. */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The carried decisions in one parsed intent file. Empty for a file connected to a workspace. */
export function localDecisionsOf(intent: ReturnType<typeof parseIntentMarkdown>, source: string): CarriedLocalDecision[] {
    let choices: BriefChoice[];
    try {
        choices = readBackedFileChoices(intent);
    } catch {
        return [];
    }
    return choices.flatMap(choice => {
        if (choice.state !== 'accepted' || !hasChoiceAnswer(choice) || choice.assurance !== 'local-unverified' || !choice.answer) return [];
        const reopenTrigger = isNeutralExplanation('reopenTrigger', choice.reopenTrigger) ? '' : oneLine(choice.reopenTrigger ?? '');
        return [{
            question: oneLine(choice.question), decision: oneLine(choice.recommendation),
            ...(reopenTrigger ? { reopenTrigger } : {}),
            ...(choice.resolvedAt ? { decidedAt: choice.resolvedAt } : {}),
            source, title: oneLine(intent.title),
        }];
    });
}

/** Every intent file in the repository, as the preflight finds them: the root one, then `intent/`. */
function intentFiles(root: string): string[] {
    const rootFile = path.join(root, INTENT_FILE_NAME);
    let hasRoot = false;
    try { hasRoot = fs.statSync(rootFile).isFile(); } catch { /* none */ }
    return [...(hasRoot ? [rootFile] : []), ...intentFolderFiles(root).candidates];
}

/**
 * The decisions to carry, newest first. `unreadable` names intent files that could not be parsed:
 * their answers are missing from the list, which is not the same as there being none.
 */
export function collectLocalDecisions(root: string): { decisions: CarriedLocalDecision[]; unreadable: string[] } {
    const decisions: CarriedLocalDecision[] = [], unreadable: string[] = [];
    for (const file of intentFiles(root)) {
        const source = path.relative(root, file).split(path.sep).join('/');
        try {
            decisions.push(...localDecisionsOf(parseIntentMarkdown(fs.readFileSync(file, 'utf8'), 'intent'), source));
        } catch {
            unreadable.push(source);
        }
    }
    decisions.sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0) || a.source.localeCompare(b.source) || a.question.localeCompare(b.question));
    return { decisions, unreadable };
}

const day = (time: number | undefined) => (time ? new Date(time).toISOString().slice(0, 10) : undefined);

const sentence = (text: string) => (/[.!?…]["”’)]?$/.test(text) ? text : `${text}.`);
/** An entry starts like this and nothing else in the file does, so entries can be counted. */
const ENTRY = '- **';

/** The whole file, one section per intent file, the one answered last first. No timestamp of its
 *  own, so the same answers always give the same bytes. */
export function renderDecisionsFile(decisions: CarriedLocalDecision[]): string {
    const bySource = new Map<string, CarriedLocalDecision[]>();
    for (const d of decisions) bySource.set(d.source, [...(bySource.get(d.source) ?? []), d]);
    const sections = [...bySource].flatMap(([source, entries]) => [
        `## ${entries[0].title ? `${entries[0].title} (${source})` : source}`,
        '',
        ...entries.map(d => `${ENTRY}${d.question}** ${sentence(d.decision)} `
            + (d.reopenTrigger ? `Reopen if: ${sentence(d.reopenTrigger)}` : 'No reopen condition recorded.')
            + (day(d.decidedAt) ? ` (${day(d.decidedAt)})` : '')),
        '',
    ]);
    return [
        DECISIONS_MARKER,
        '# Decisions already made in this repository',
        '',
        'Answers people gave to product questions, as a coding agent recorded them. Nobody’s identity was checked, so treat them as the team’s last known answers, not as verified approval. The intent file named above each group has the person’s words and the reasons. To change a decision, reopen it there.',
        '',
        'If you are a coding agent, before you plan or build:',
        '',
        '- Judge which of these apply to your work. Most will not.',
        '- Do not ask again what one of them settles, unless its reopen condition is met. If it is, say which one and why.',
        '- Do not build anything that contradicts one that applies. Leave that part out, carry on with the rest, and tell the person which decision it contradicts and where it is recorded.',
        '',
        ...(sections.length ? sections : ['No answers are recorded at the moment.', '']),
    ].join('\n');
}

export type DecisionsFileResult =
    /** `linkIn`: where to offer a link, when the file is new and no instruction file mentions it. */
    | { status: 'created' | 'updated'; count: number; unreadable: string[]; linkIn?: string }
    | { status: 'unchanged' | 'none'; count: number; unreadable: string[] }
    /** A decisions.md that Pathmode did not generate. Never overwritten. */
    | { status: 'not_ours'; count: number; unreadable: string[] }
    | { status: 'failed'; count: number; unreadable: string[]; reason: string };

function linked(root: string): boolean {
    return INSTRUCTION_FILES.some(name => {
        try { return fs.readFileSync(path.join(root, name), 'utf8').includes(DECISIONS_FILE); } catch { return false; }
    });
}
/** The instruction files this repository has, or both names when it has neither. */
function instructionFiles(root: string): string {
    const present = INSTRUCTION_FILES.filter(name => { try { return fs.statSync(path.join(root, name)).isFile(); } catch { return false; } });
    return (present.length ? present : [...INSTRUCTION_FILES]).join(' or ');
}

/**
 * Bring intent/decisions.md in line with the intent files. Never throws: the save it follows has
 * already happened, and a decisions file that could not be written must not read as a failed save.
 */
export function refreshDecisionsFile(root: string): DecisionsFileResult {
    const { decisions, unreadable } = collectLocalDecisions(root);
    const base = { count: decisions.length, unreadable };
    const file = path.join(root, INTENT_FOLDER, DECISIONS_FILE_NAME);
    let existing: string | undefined;
    try { existing = fs.readFileSync(file, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'failed', ...base, reason: error instanceof Error ? error.message : String(error) };
    }
    if (existing === undefined && !decisions.length) return { status: 'none', ...base };
    if (existing !== undefined && !existing.startsWith(DECISIONS_MARKER)) return { status: 'not_ours', ...base };
    const content = renderDecisionsFile(decisions);
    if (existing === content) return { status: 'unchanged', ...base };
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        replaceFile(file, content, { root });
    } catch (error) {
        return { status: 'failed', ...base, reason: error instanceof Error ? error.message : String(error) };
    }
    if (existing !== undefined) return { status: 'updated', ...base };
    return { status: 'created', ...base, ...(linked(root) ? {} : { linkIn: instructionFiles(root) }) };
}

/** What a save reply says about the decisions file. Nothing when it did not change. */
export function decisionsFileNote(result: DecisionsFileResult): string[] {
    const answers = `${result.count} ${result.count === 1 ? 'answer' : 'answers'}`;
    const missing = result.unreadable.length && result.status !== 'none' && result.status !== 'unchanged'
        ? [`  Not read, so their answers are missing from it: ${result.unreadable.join(', ')}.`] : [];
    switch (result.status) {
        case 'none': case 'unchanged': return [];
        case 'created': return [
            `✓ Wrote ${DECISIONS_FILE}: ${answers} people have given in this repository, for later builds to read. It is generated from the intent files.`,
            ...missing,
            ...(result.linkIn ? [
                `  Nothing tells a new session to read it. Ask the person once whether to add this line to ${result.linkIn}, and add it only if they say yes:`,
                `  ${DECISIONS_LINK_LINE}`,
            ] : []),
        ];
        case 'updated': return [`✓ Updated ${DECISIONS_FILE}: it now lists ${answers}.`, ...missing];
        case 'not_ours': return result.count
            ? [`${DECISIONS_FILE} was not generated by Pathmode, so it was left as it is. The ${answers} recorded in the intent files are not copied into it.`]
            : [];
        case 'failed': return [`${DECISIONS_FILE} could not be updated (${result.reason}). The intent file itself is saved.`];
    }
}

/** For a preflight reply: where earlier answers are, when Pathmode keeps the file and it has any. */
export function earlierDecisionsLine(root: string): string | null {
    try {
        const existing = fs.readFileSync(path.join(root, INTENT_FOLDER, DECISIONS_FILE_NAME), 'utf8');
        if (!existing.startsWith(DECISIONS_MARKER)) return null;
        const count = existing.split('\n').filter(line => line.startsWith(ENTRY)).length;
        if (!count) return null;
        return `Before you propose open choices for a new change, read ${DECISIONS_FILE}: it lists ${count} ${count === 1 ? 'answer' : 'answers'} people have already given in this repository. `
            + 'Do not ask one of them again unless its reopen condition is met.';
    } catch {
        return null;
    }
}
