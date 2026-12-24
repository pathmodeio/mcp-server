import fs from 'fs';
import { plainText } from '../../intentspec-format/normalize';
import { carryAuthorContent } from '../../mcp-server/src/author-content';
import { carryAuthorFrontmatter } from '../../mcp-server/src/author-frontmatter';
import { renderConfirmationsSection, spliceConfirmationsSection } from '../../mcp-server/src/intent-compiler';
import { contentFingerprint } from '../../mcp-server/src/intent-file-writer';
import { parseFrontmatter, parseIntentMarkdown } from '../../mcp-server/src/local-reader';
import { removedText, type RemovedText } from '../../mcp-server/src/removed-text';
import { replaceWithBackup, type WriteResult } from '../../mcp-server/src/replace-with-backup';

/**
 * How `pathmode pull` and `pathmode init` replace an existing intent.md.
 *
 * Both used to write the workspace export over whatever was there and print "Updated". Reproduced
 * 2026-12-24: an author line, an `x-team` key, an "Open questions" section and an outcome typed by
 * hand all vanished without a word. IntentSpec v1.3 forbids that: a tool that rewrites the file
 * keeps what it does not understand or says what it removed.
 *
 *   - The same intent: the workspace wins for the spec fields, and text no field holds is kept, by
 *     the same code as the MCP server's save and pull. Every line that is no longer in the file is
 *     printed (removed-text.ts), because nothing in the file says whether it was a local edit or an
 *     old copy.
 *   - A different intent, or a file Pathmode never wrote: nothing to merge into. It is replaced only
 *     when the workspace still holds everything in it. Otherwise nothing is written.
 *   - `--discard-local` replaces the file in both cases, and still says what went.
 *   - Whatever the case, a file that changes is backed up first (replace-with-backup.ts).
 */

export type IntentFilePlan =
    | { kind: 'create' | 'unchanged'; content: string }
    /** `unreviewed`: the file keeps text beside an agent's proposal that no reviewer saw. */
    | { kind: 'update'; content: string; before: string; kept: string[]; removed: RemovedText[]; unlinked: string[]; unreviewed?: boolean }
    /** Another intent was in the file, and the workspace holds all of it. */
    | { kind: 'switch'; content: string; before: string; previousTitle: string; hadCheckedBoxes: boolean }
    | { kind: 'refused'; reason: string };

const idOf = (content: string): string | null => {
    const { id } = parseFrontmatter(content).data;
    return id === undefined || id === null || id === '' ? null : String(id);
};

export async function planIntentFile(options: {
    file: string;
    exported: string;
    /** The workspace's own copy of an intent, as it would be pulled. */
    exportIntent: (id: string) => Promise<string>;
    discardLocal?: boolean;
}): Promise<IntentFilePlan> {
    const { file, exported } = options;
    let before: string;
    try {
        before = fs.readFileSync(file, 'utf-8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'create', content: exported };
        return { kind: 'refused', reason: `intent.md could not be read (${error instanceof Error ? error.message : String(error)}).` };
    }
    if (!before.trim()) return { kind: 'create', content: exported };
    if (before === exported) return { kind: 'unchanged', content: exported };

    let id: string | null;
    try {
        id = idOf(before);
    } catch (error) {
        if (options.discardLocal) {
            return { kind: 'update', content: exported, before, kept: [], unlinked: [], removed: [{ section: 'The whole previous file: its frontmatter could not be read', lines: [] }] };
        }
        return { kind: 'refused', reason: `The frontmatter of intent.md could not be read, so what a replacement would remove is unknown (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). Fix it, or move the file away, then run this again.` };
    }
    if (options.discardLocal) {
        return { kind: 'update', content: exported, before, kept: [], unlinked: [], removed: removedText(before, exported) };
    }

    const newId = idOf(exported);
    if (!id || id.toLowerCase() !== newId?.toLowerCase()) return planSwitch(before, id, options);

    // The workspace holds an agent proposal's text for a person to authorize. Frontmatter and
    // confirmations it does not hold are ones no reviewer saw, and they block the build
    // (revision-sync.ts), so there they are removed and listed, as the MCP server's pull does.
    const gated = parseFrontmatter(exported).data.authorization !== undefined;
    const previous = plainText(before);
    let content = exported;
    const kept: string[] = [];
    const confirmations = parseIntentMarkdown(previous).confirmations ?? [];
    if (!gated && confirmations.length && !parseIntentMarkdown(exported).confirmations?.length) {
        content = spliceConfirmationsSection(content, renderConfirmationsSection(confirmations as never));
        kept.push('Confirmations');
    }
    const header = carryAuthorFrontmatter(previous, content, !gated, { fromExport: true });
    const body = carryAuthorContent(previous, header.content, { keepInFields: !gated });
    content = body.content;
    kept.push(...header.carried, ...body.carried);
    if (content === previous) return { kind: 'unchanged', content };
    // Kept text must never change what the file says. No known case does.
    if (contentFingerprint(content) !== contentFingerprint(exported)) {
        return { kind: 'refused', reason: `intent.md was not changed: keeping your own text (${kept.join(', ')}) would change how the spec reads. Move that text to another file, or run this again with --discard-local.` };
    }
    return { kind: 'update', content, before, kept, unlinked: header.unlinked, removed: removedText(previous, content), unreviewed: gated && body.carried.length > 0 };
}

/**
 * The file holds another document. Replace it only when the workspace has all of it, which is judged
 * against the workspace's own copy of that intent, section by section. Checking the spec fields
 * alone let a note written by hand under `## Supporting Evidence` go (Codex review, 2026-12-24).
 */
async function planSwitch(before: string, id: string | null, options: Parameters<typeof planIntentFile>[0]): Promise<IntentFilePlan> {
    const overwrite = 'To replace it anyway, run this again with --discard-local.';
    if (!id) {
        return { kind: 'refused', reason: `intent.md has no id, so it did not come from this workspace, and replacing it would delete it. Move it to another name first. ${overwrite}` };
    }
    const title = parseIntentMarkdown(before).title || id;
    const name = `intent.md holds a different intent, "${title}" (${id})`;
    let workspace: string;
    try {
        workspace = await options.exportIntent(id);
    } catch (error) {
        return { kind: 'refused', reason: `${name}, and the workspace copy of it could not be read to compare (${error instanceof Error ? error.message : String(error)}). ${overwrite}` };
    }
    const unticked = before.replace(/^(\s*[-*+]\s+)\[[xX]\]/gm, '$1[ ]');
    const own = [...new Set(removedText(unticked, workspace).map(({ section }) => section))];
    if (own.length) {
        return { kind: 'refused', reason: `${name}, and it differs from the workspace in: ${own.join('; ')}. To update that intent instead, add --intent ${id}. ${overwrite}` };
    }
    return { kind: 'switch', content: options.exported, before, previousTitle: title, hadCheckedBoxes: unticked !== before };
}

/** Write what was planned, unless the file changed since. */
export function writeIntentFile(file: string, plan: Exclude<IntentFilePlan, { kind: 'refused' }>, root: string): WriteResult {
    if (plan.kind === 'unchanged') return { ok: true };
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    if ('before' in plan ? current !== plan.before : current.trim()) {
        return { ok: false, reason: 'intent.md changed while it was being updated, so it was left as it is. Run this again.' };
    }
    return replaceWithBackup(file, plan.content, root);
}

/** Text from a file can carry terminal control codes. */
const printable = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** What the plan does to the file, for the person running the command. */
export function describePlan(plan: IntentFilePlan): string[] {
    if (plan.kind === 'refused') return [printable(plan.reason)];
    if (plan.kind === 'switch') {
        return [printable(`It held "${plan.previousTitle}", which the workspace still holds.${plan.hadCheckedBoxes ? ' Its ticked checkboxes are not kept there.' : ''}`)];
    }
    if (plan.kind !== 'update') return [];
    const lines: string[] = [];
    if (plan.kept.length) lines.push(`Kept, because the workspace has no field for it: ${plan.kept.join(', ')}.`);
    if (plan.unreviewed) {
        lines.push('An agent proposed this spec, and that text is not in what a person reviewed. A connected agent will not build from the file while it is there. Move it to another file, or run this again with --discard-local.');
    }
    if (plan.unlinked.length) {
        lines.push('Evidence that no longer points at an item, because no single item in the new version has the same text:', ...plan.unlinked.map(link => `  - ${link}`));
    }
    if (plan.removed.length) {
        lines.push('No longer in intent.md:');
        for (const { section, lines: gone } of plan.removed) {
            lines.push(`  ${section}${gone.length ? '' : ' (heading)'}`, ...gone.map(line => `    - ${line.replace(/^[-*+]\s+/, '')}`));
        }
    }
    return lines.map(printable);
}
