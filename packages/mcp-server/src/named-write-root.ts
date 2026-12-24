import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PathmodeClient } from './api-client';
import { INTENT_FILE_NAME, INTENT_FOLDER, listRelative, locateIntentFile } from './intent-file-location';
import { readProjectBinding } from './project-config';
import { normalizeRepoRoot } from './repo-bound-preflight';
import { writeEscapes } from './write-confinement';

/**
 * Writing the intent of a repository the AGENT names, and refusing a plugin's own folder.
 *
 * Google Antigravity starts a plugin's server in the plugin's folder and declares no workspace
 * roots (measured 2026-12-22 against 2.42.0: roots/list answers "client does not support roots").
 * Pathmode's plugin repository carries an intent.md of its own, so on 1.46.0 a preflight in any
 * project passed on the plugin's intent, and no save could reach the project at all. `repoRoot`
 * already names the repository for a preflight; here it does so for a write.
 *
 * Naming a folder widens where this server writes, and the name comes from an agent that may have
 * been misled, so the widening is narrow (security audit 2026-12-23, S1-10 and S1-11):
 *   - a Git repository, and not one that is the whole home directory;
 *   - only the places the preflight reads an intent from, so never a folder that coding tools load
 *     as instructions (.claude/rules, .clinerules) or Git's own;
 *   - no symbolic link out, and never a plugin's folder;
 *   - when the client supports workspace roots, nothing outside them, and nothing at all when it
 *     cannot say what they are.
 * The launch directory keeps the rules it always had.
 */

/**
 * The workspace roots the client declared. `null`: it does not support roots, so there is nothing
 * to hold a write to. Empty: it supports them but answered with an error, too late, or with no
 * local folder. That is not the same as `null`: the limit exists and is unknown.
 */
export type DeclaredRoots = string[] | null;

/** Set by plugin hosts for the servers they start: Antigravity, Claude Code, Grok Build. */
const PLUGIN_FOLDER_VARIABLES = [
    'PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CURSOR_PLUGIN_ROOT',
];

const realOf = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** `child` is `parent` or inside it. Both real paths. */
function within(child: string, parent: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The plugin's install or data folder that holds `dir`, or undefined. */
function pluginFolderOf(dir: string, env: NodeJS.ProcessEnv): string | undefined {
    return PLUGIN_FOLDER_VARIABLES
        .map(name => env[name]?.trim())
        .filter((folder): folder is string => !!folder && path.isAbsolute(folder))
        .map(realOf)
        .find(folder => within(realOf(dir), folder));
}

/** The launch directory is a plugin's install or data folder, so it says nothing about the work. */
export function launchedInPluginFolder(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): boolean {
    return pluginFolderOf(cwd, env) !== undefined;
}

/** A `.git` folder in a checkout, or the file Git writes in a worktree or submodule. */
function isGitEntry(entry: string): boolean {
    try {
        const stat = fs.statSync(entry);
        return stat.isDirectory() || (stat.isFile() && stat.size < 8192 && fs.readFileSync(entry, 'utf8').startsWith('gitdir:'));
    } catch {
        return false;
    }
}

/** The nearest folder, here or above, that is a Git checkout. A real path. */
function gitRootOf(dir: string): string | null {
    for (let at = realOf(dir); ; at = path.dirname(at)) {
        if (isGitEntry(path.join(at, '.git'))) return at;
        if (path.dirname(at) === at) return null;
    }
}

/** intent.md, intent/intent.md or intent/<feature>/intent.md: what locateIntentFile reads. */
function isIntentLocation(relative: string): boolean {
    const folders = relative.split(path.sep).slice(0, -1);
    return folders.length === 0
        || (folders[0] === INTENT_FOLDER && folders.length <= 2 && !folders.some(folder => folder.startsWith('.')));
}

export const PASS_REPO_ROOT = 'Pass `repoRoot` with the absolute path of the repository you are working in.';

/** Why nothing may be written for `dir` when an agent names it, or null when it may. */
export function namedRootWriteBlocker(
    dir: string,
    declaredRoots: DeclaredRoots,
    { env = process.env, home = os.homedir() }: { env?: NodeJS.ProcessEnv; home?: string } = {},
): string | null {
    if (declaredRoots?.length === 0) {
        return `The MCP client supports workspace roots but returned none this server can read, so Pathmode cannot tell whether repoRoot ${dir} is one of them. `
            + 'Try again, open the repository as a workspace folder, or restart the MCP server in it.';
    }
    if (declaredRoots && !declaredRoots.some(root => within(realOf(dir), realOf(root)))) {
        return `repoRoot ${dir} is outside the workspace roots this session is about (${declaredRoots.join(', ')}).`;
    }
    // Someone working on the plugin itself has its folder open, and the client says so.
    const plugin = pluginFolderOf(dir, env);
    if (plugin && !declaredRoots?.some(root => within(realOf(root), plugin))) {
        return `repoRoot ${dir} is in a plugin's own folder, not in your project.`;
    }
    const gitRoot = gitRootOf(dir);
    if (!gitRoot) {
        return `repoRoot ${dir} is not in a Git repository. Pathmode writes to a folder you name only when Git tracks it.`;
    }
    if (gitRoot === realOf(home)) {
        return `The Git repository around repoRoot ${dir} is your whole home directory, so it does not say which project this is. `
            + 'Name a project that is its own repository, or restart the MCP server in that folder.';
    }
    if (hiddenFolderIn(gitRoot, realOf(dir))) {
        return `repoRoot ${dir} is in a hidden folder of its repository. Name the repository itself.`;
    }
    return null;
}

/** A folder starting with a dot between the repository and `target`: Git's, or a tool's settings. */
function hiddenFolderIn(gitRoot: string, target: string): boolean {
    return path.relative(gitRoot, target).split(path.sep).some(part => part.startsWith('.'));
}

/**
 * Why a connected save or confirmation for the repository `dir` may not use this server's
 * workspace, or null when it may (S1-15). The connection is fixed when the server starts, from its
 * launch directory; a named repository adopted into another workspace, or at another address,
 * would have its intent sent to the wrong one. The launch directory's own binding is not checked:
 * startup already decided what it means.
 */
export async function otherWorkspaceBlocker(
    dir: string,
    client: Pick<PathmodeClient, 'apiUrl' | 'ownWorkspaceId'>,
    launch = process.cwd(),
): Promise<string | null> {
    const gitRoot = gitRootOf(dir);
    let at = realOf(dir);
    let binding = readProjectBinding(at);
    while (!binding && at !== gitRoot && path.dirname(at) !== at) {
        at = path.dirname(at);
        binding = readProjectBinding(at);
    }
    if (!binding || at === realOf(launch)) return null;
    const repair = 'Nothing was sent or changed. Restart the MCP server in that repository.';
    const elsewhere = `${at} is connected to a different Pathmode workspace from the one this server uses. ${repair}`;
    if (binding.apiUrl && binding.apiUrl !== new URL(client.apiUrl).origin) return elsewhere;
    const own = await client.ownWorkspaceId();
    if (!own) return `${at} is connected to a Pathmode workspace, and this server could not check that it uses the same one. ${repair}`;
    return own.toLowerCase() === binding.workspaceId.toLowerCase() ? null : elsewhere;
}

/**
 * The intent file to write in the repository the agent named. Reads the same location a preflight
 * with this `repoRoot` reads.
 */
export function resolveNamedWriteTarget(
    repoRoot: string,
    requested: string | undefined,
    declaredRoots: DeclaredRoots,
    context: { env?: NodeJS.ProcessEnv; home?: string } = {},
): { path: string; root: string } | { error: string } {
    const refuse = (why: string) => ({ error: `✗ Not written. ${why}` });
    const named = normalizeRepoRoot(repoRoot, dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } });
    if ('message' in named) return refuse(named.message);
    const { dir } = named;
    const blocker = namedRootWriteBlocker(dir, declaredRoots, context);
    if (blocker) return refuse(blocker);

    let target: string;
    if (requested === undefined) {
        const location = locateIntentFile(dir);
        if (location.kind === 'ambiguous') {
            return refuse(`This repository keeps more than one intent file in intent/ (${listRelative(dir, location.paths)}). `
                + 'Pass the one to write as `path`; Pathmode will not pick one by folder order.');
        }
        target = location.kind === 'found' ? location.path : path.join(dir, INTENT_FILE_NAME);
    } else {
        target = path.resolve(dir, requested);
        if (path.basename(target) !== INTENT_FILE_NAME) {
            return refuse(`In a repository named with repoRoot, Pathmode writes only files called ${INTENT_FILE_NAME}, not ${path.basename(target)}.`);
        }
    }
    const folder = path.dirname(target);
    if (!fs.existsSync(folder)) return refuse(`The folder ${folder} does not exist. Create it, or pass a path in an existing folder.`);
    // The real path the write reaches, so `..`, an absolute path elsewhere and a link are one check.
    const escape = writeEscapes(target, dir);
    if (escape) return refuse(escape);
    // `intent/` may itself be a link inside the repository, so either spelling of the path counts.
    const spellings = [path.relative(dir, target), path.relative(realOf(dir), path.join(realOf(folder), path.basename(target)))];
    if (!spellings.some(isIntentLocation)) {
        return refuse(`In a repository named with repoRoot, Pathmode writes only ${INTENT_FILE_NAME}, ${INTENT_FOLDER}/${INTENT_FILE_NAME} or `
            + `${INTENT_FOLDER}/<feature>/${INTENT_FILE_NAME}. For a project in a subfolder, pass that folder as repoRoot.`);
    }
    // A link inside the repository passes that check, and could still aim the save at another file.
    if (fs.existsSync(target) && path.basename(fs.realpathSync(target)) !== INTENT_FILE_NAME) {
        return refuse(`${target} is a symbolic link to ${fs.realpathSync(target)}, which is not an ${INTENT_FILE_NAME}.`);
    }
    const gitRoot = gitRootOf(dir);
    const real = fs.existsSync(target) ? fs.realpathSync(target) : path.join(realOf(folder), path.basename(target));
    if (gitRoot && hiddenFolderIn(gitRoot, real)) {
        return refuse(`${target} resolves to ${real}, in a hidden folder of the repository.`);
    }
    return { path: target, root: dir };
}
