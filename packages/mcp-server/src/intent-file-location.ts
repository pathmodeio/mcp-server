import fs from 'node:fs';
import path from 'node:path';

/**
 * Where a repository keeps its intent file.
 *
 * Pathmode writes one intent.md at the repository root. Anthropic's AI-native SDLC playbook puts
 * it in an `intent/` folder instead, and commits spec.md (and later plan.md) alongside it. A
 * Claude Code user who followed that playbook and ran /preflight was refused for having no
 * intent.md, on the first run.
 *
 * The rule: a root intent.md wins. Otherwise, a file named exactly intent.md in `intent/` or one
 * folder below it (`intent/<feature>/intent.md`). Only that name, because matching any Markdown
 * file would grade spec.md or plan.md as the intent. Several candidates are ambiguous: the caller
 * asks for a path, and folder order never picks one.
 *
 * Every reader and writer resolves through this, so a save lands in the file the preflight read
 * instead of starting a second intent.md at the root, which the next preflight would then refuse
 * as ambiguous.
 */

export const INTENT_FILE_NAME = 'intent.md';
export const INTENT_FOLDER = 'intent';
/** Generated beside the intents (decisions-file.ts). Never an intent, so no refusal offers it as one. */
export const DECISIONS_FILE_NAME = 'decisions.md';

export type IntentFileLocation =
    | { kind: 'found'; path: string }
    | { kind: 'ambiguous'; paths: string[] }
    /** `otherMarkdown` is what `intent/` holds instead, so a refusal can name the file to pass. */
    | { kind: 'absent'; otherMarkdown: string[] };

export interface IntentFileIO {
    isFile(p: string): boolean;
    /** A directory's entries. Empty when it does not exist or cannot be read. */
    list(dir: string): { name: string; isDirectory: boolean }[];
}

export const fsIntentFileIO: IntentFileIO = {
    isFile: p => {
        try { return fs.statSync(p).isFile(); } catch { return false; }
    },
    list: dir => {
        try {
            return fs.readdirSync(dir, { withFileTypes: true })
                .map(entry => ({ name: entry.name, isDirectory: entry.isDirectory() }));
        } catch {
            return [];
        }
    },
};

/** Every intent.md under `<dir>/intent/`, plus the other Markdown files found there. Sorted. */
export function intentFolderFiles(dir: string, io: IntentFileIO = fsIntentFileIO) {
    const candidates: string[] = [];
    const otherMarkdown: string[] = [];
    const visit = (folder: string, depth: number) => {
        const entries = io.list(folder).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const full = path.join(folder, entry.name);
            if (entry.isDirectory) {
                if (depth === 0) visit(full, 1);
            } else if (entry.name === INTENT_FILE_NAME) {
                candidates.push(full);
            } else if (/\.md$/i.test(entry.name) && !(depth === 0 && entry.name === DECISIONS_FILE_NAME)) {
                otherMarkdown.push(full);
            }
        }
    };
    visit(path.join(dir, INTENT_FOLDER), 0);
    return { candidates, otherMarkdown };
}

export function locateIntentFile(dir: string, io: IntentFileIO = fsIntentFileIO): IntentFileLocation {
    const root = path.join(dir, INTENT_FILE_NAME);
    if (io.isFile(root)) return { kind: 'found', path: root };
    const { candidates, otherMarkdown } = intentFolderFiles(dir, io);
    if (candidates.length === 1) return { kind: 'found', path: candidates[0] };
    if (candidates.length > 1) return { kind: 'ambiguous', paths: candidates };
    return { kind: 'absent', otherMarkdown };
}

/** Paths as the person reads them: relative to the repository when inside it. */
export function listRelative(dir: string, paths: string[]): string {
    return paths.map(p => {
        const rel = path.relative(dir, p);
        return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
    }).join(', ');
}

/** The sentence a refusal adds when `intent/` holds Markdown but no file named intent.md. */
export function otherMarkdownHint(dir: string, otherMarkdown: string[], repair: string): string {
    if (otherMarkdown.length === 0) return '';
    return ` ${INTENT_FOLDER}/ has ${listRelative(dir, otherMarkdown)} but no file named ${INTENT_FILE_NAME}, `
        + `so none of them was read as the intent. ${repair}`;
}
