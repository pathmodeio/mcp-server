import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeEscapes } from './write-confinement';

/**
 * Replace a file's content whole or not at all (security audit 2026-12-23, S1-20).
 *
 * A direct write truncates first, so a crash or a full disk in the middle lost the file. This
 * writes a temporary file beside the target and renames it over. `root` is the repository the write
 * must stay inside: it is checked here, right before the write, because the callers' own check can
 * be a network request or a browser approval old, and the path can have become a link since.
 *
 * What a direct write did is kept: a link that is allowed stays a link and its target is updated,
 * permissions carry over, and a read-only file is refused.
 */
export function replaceFile(file: string, content: string, options: { root?: string; mode?: number } = {}): void {
    if (options.root !== undefined) {
        const escape = writeEscapes(file, options.root);
        if (escape) throw new Error(`Not written. ${escape}`);
    }
    let target = file;
    let mode = options.mode;
    let exists = true;
    try { target = fs.realpathSync(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        exists = false;
    }
    if (exists) {
        // Renaming over a read-only file would succeed where writing to it does not.
        fs.accessSync(target, fs.constants.W_OK);
        mode ??= fs.statSync(target).mode & 0o777;
    }

    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
        const fd = fs.openSync(temporary, 'wx', mode ?? 0o666);
        try {
            fs.writeFileSync(fd, content, 'utf8');
            // The process umask may have narrowed the mode the file had.
            if (mode !== undefined) try { fs.fchmodSync(fd, mode); } catch { /* not a POSIX filesystem */ }
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, target);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        // A folder that takes no new files, or a file another program holds open on Windows: the
        // file itself may still be writable, so write it in place as before.
        if (!['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        fs.writeFileSync(target, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    }
}
