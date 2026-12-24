import fs from 'node:fs';
import path from 'node:path';

/**
 * Why a write to `target` would land outside `root`, or null when it stays inside.
 *
 * Every write path is checked lexically first (no absolute path out, no `..`), and that is not
 * enough: a write follows symbolic links. Reproduced 2026-09-25 against the built server:
 * `repo/intent.md` linked to `outside/intent.md`, a save to the repository path passed the check
 * and overwrote the file outside. A symlinked folder (`repo/intent -> /elsewhere`) does the same
 * for every file under it.
 *
 * So the check is on the real path the write would reach:
 *   - an existing target is resolved through every link, the file's own included;
 *   - a target that does not exist yet is resolved through its nearest existing ancestor, so a
 *     write that creates folders (the OpenSpec export) is held to where they would be created;
 *   - a link that points nowhere is refused, because writing it creates a file wherever it points.
 * A `folder` target (a change folder a write creates files under) may already exist; a `file`
 * target may not be a folder.
 *
 * Inside the repository is not enough either (security audit 2026-12-23, S1-12): a committed link
 * from a file Pathmode writes to `.git/hooks/post-commit` or `package.json` stays inside, and an
 * ordinary save overwrote the hook, which the next commit ran. So nothing under a `.git` is ever
 * written, linked or not, and a link as the file itself must lead to the same kind of file: one of
 * the same name, or another agent instruction file (a CLAUDE.md linked to AGENTS.md is common).
 *
 * It narrows the window rather than closing it: a link swapped in between this check and the
 * write is not caught. That is a local attacker racing the user's own agent, which this server
 * does not defend against anywhere else either.
 */
export function writeEscapes(target: string, root: string, kind: 'file' | 'folder' = 'file'): string | null {
    const realRoot = realOrSelf(root);
    let real: string;
    let stat: fs.Stats | null = null;
    try { stat = fs.lstatSync(target); } catch { stat = null; }
    if (stat) {
        if (kind === 'file' && stat.isDirectory()) return `${target} is a folder, not a file.`;
        try {
            real = fs.realpathSync(target);
        } catch {
            return `${target} is a symbolic link to something that does not exist; writing it would create a file wherever the link points.`;
        }
    } else {
        let existing = path.dirname(target);
        const rest = [path.basename(target)];
        while (!exists(existing) && path.dirname(existing) !== existing) {
            rest.unshift(path.basename(existing));
            existing = path.dirname(existing);
        }
        try {
            real = path.join(fs.realpathSync(existing), ...rest);
        } catch {
            return `${existing} is a symbolic link to something that does not exist.`;
        }
    }
    const rel = path.relative(realRoot, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return `${target} resolves to ${real}, which is outside ${realRoot}. Pathmode writes only inside the repository and does not follow a symbolic link out of it.`;
    }
    // Any case: `.GIT` is the same folder on macOS and Windows.
    if (rel.split(path.sep).some(part => part.toLowerCase() === '.git')) {
        return `${target} resolves to ${real}, which belongs to Git. Pathmode never writes there.`;
    }
    if (kind === 'file' && stat?.isSymbolicLink() && !sameKindOfFile(target, real)) {
        return `${target} is a symbolic link to a different file, ${real}. Replace the link with a regular file.`;
    }
    return null;
}

/** Pathmode writes its own section in these and keeps the rest. `.cursorrules` is not one of them: it is
 *  replaced whole, so a link from it to AGENTS.md wiped AGENTS.md (review of 2026-12-24). */
const AGENT_INSTRUCTION_FILES = new Set(['claude.md', 'agents.md', 'gemini.md']);

function sameKindOfFile(link: string, real: string): boolean {
    const [from, to] = [link, real].map(p => path.basename(p).toLowerCase());
    return from === to || (AGENT_INSTRUCTION_FILES.has(from) && AGENT_INSTRUCTION_FILES.has(to));
}

/** lstat, not exists: a dangling link is still an entry to resolve, not a missing folder. */
function exists(p: string): boolean {
    try { fs.lstatSync(p); return true; } catch { return false; }
}

function realOrSelf(p: string): string {
    try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
