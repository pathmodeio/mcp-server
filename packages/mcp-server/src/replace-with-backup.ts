import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { replaceFile } from './replace-file';
import { writeEscapes } from './write-confinement';

/**
 * Every existing file the CLI or this server rewrites is copied first, whatever the change is.
 *
 * The backup used to depend on removed-text.ts finding a loss, and two kinds of loss got past it
 * (Codex review, 2026-12-24). What was removed is worth printing, but it must not decide whether the
 * old file survives. The server had no backup at all: a save or a pull deleted text that no spec
 * field holds, and nothing kept it (review of 2026-12-24).
 */

/**
 * Copy the file, byte for byte, to ~/.pathmode/backups. A printed line is gone with the terminal, or
 * never read when the pull runs on a schedule. Outside the repository, so it is never committed;
 * readable only by its owner, like the rest of ~/.pathmode. Nothing deletes them.
 *
 * An agent's shell may be allowed to write only inside the repository. There the copy goes to
 * `.pathmode/backups`, with a .gitignore of its own.
 */
function backUp(file: string, bytes: Buffer, root: string): string {
    const folder = path.dirname(path.resolve(file));
    const name = `${path.basename(folder).replace(/[^\w.-]+/g, '-') || 'root'}-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}`;
    try {
        return copyTo(path.join(os.homedir(), '.pathmode', 'backups', name), file, bytes);
    } catch (error) {
        const dir = path.join(root, '.pathmode', 'backups');
        const ignore = path.join(dir, '.gitignore');
        if (writeEscapes(ignore, root)) throw error;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
        return copyTo(dir, file, bytes);
    }
}

function copyTo(dir: string, file: string, bytes: Buffer): string {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (let n = 0; ; n++) {
        const target = path.join(dir, `${stamp}${n ? `-${n}` : ''}-${path.basename(file)}`);
        try {
            fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
            return target;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }
}

/**
 * The repository `cwd` is in, or `cwd` itself. A command run in a package's folder may update a
 * CLAUDE.md that links to the one at the top. No write follows a link out of the repository.
 */
export function writeRoot(cwd: string): string {
    for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
        if (fs.existsSync(path.join(folder, '.git'))) return folder;
        if (path.dirname(folder) === folder) return cwd;
    }
}

/** Text read as UTF-8 that is something else loses its letters when it is written back. */
export function isUtf8(bytes: Buffer): boolean {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}

export const NOT_UTF8 = 'it is not UTF-8 text, and writing it back would damage its letters. Convert it to UTF-8, then run this again.';

export type WriteResult = { ok: true; backup?: string } | { ok: false; reason: string };

/** Write the file inside `root`. One that already has text is backed up first, or not touched. `whole`:
 *  `content` takes nothing from the old file, so its encoding does not matter. */
export function replaceWithBackup(file: string, content: string, root: string, { whole = false } = {}): WriteResult {
    const name = path.basename(file);
    const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
    const escape = writeEscapes(file, root);
    if (escape) return { ok: false, reason: `${name} was not written. ${escape}` };
    let before: Buffer | undefined;
    try { before = fs.readFileSync(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: `${name} was not changed, because it could not be read: ${said(error)}` };
    }
    let backup: string | undefined;
    if (before) {
        if (!whole && !isUtf8(before)) return { ok: false, reason: `${name} was not changed, because ${NOT_UTF8}` };
        if (before.equals(Buffer.from(content, 'utf8'))) return { ok: true };
        try {
            if (before.toString('utf8').trim()) backup = backUp(file, before, root);
        } catch (error) {
            return { ok: false, reason: `${name} was not changed, because no backup could be saved: ${said(error)}` };
        }
    }
    try {
        replaceFile(file, content, { root });
        return { ok: true, backup };
    } catch (error) {
        return { ok: false, reason: `${name} was not written: ${said(error)}` };
    }
}
