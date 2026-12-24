import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchedInPluginFolder, resolveNamedWriteTarget } from './named-write-root';

let base: string;
let repo: string;
const file = (p: string, text = '# An intent\n') => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
};
const errorOf = (result: ReturnType<typeof resolveNamedWriteTarget>) => ('error' in result ? result.error : `wrote ${result.path}`);

beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-named-root-')));
    repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('resolveNamedWriteTarget', () => {
    it('starts intent.md at the root of a repository that has none', () => {
        expect(resolveNamedWriteTarget(repo, undefined, null)).toEqual({ path: path.join(repo, 'intent.md'), root: repo });
    });

    it('writes the file the preflight reads', () => {
        file(path.join(repo, 'intent/checkout/intent.md'));
        expect(resolveNamedWriteTarget(repo, undefined, null)).toMatchObject({ path: path.join(repo, 'intent/checkout/intent.md') });
        file(path.join(repo, 'intent/refund/intent.md'));
        expect(errorOf(resolveNamedWriteTarget(repo, undefined, null))).toMatch(/more than one intent file/);
    });

    it('takes a relative or an absolute path inside the repository', () => {
        fs.mkdirSync(path.join(repo, 'intent/refund'), { recursive: true });
        const target = path.join(repo, 'intent/refund/intent.md');
        expect(resolveNamedWriteTarget(repo, 'intent/refund/intent.md', null)).toMatchObject({ path: target });
        expect(resolveNamedWriteTarget(repo, target, null)).toMatchObject({ path: target });
    });

    it('accepts a worktree, whose .git is a file, and a folder inside a repository', () => {
        const worktree = path.join(base, 'worktree');
        file(path.join(worktree, '.git'), 'gitdir: elsewhere\n');
        expect(resolveNamedWriteTarget(worktree, undefined, null)).toMatchObject({ root: worktree });
        fs.mkdirSync(path.join(repo, 'packages/app'), { recursive: true });
        expect(resolveNamedWriteTarget(path.join(repo, 'packages/app'), undefined, null)).toMatchObject({ root: path.join(repo, 'packages/app') });
    });

    it('refuses a folder Git does not track', () => {
        const plain = path.join(base, 'plain');
        fs.mkdirSync(plain);
        expect(errorOf(resolveNamedWriteTarget(plain, undefined, null))).toMatch(/not in a Git repository/);
    });

    it('refuses any file not called intent.md', () => {
        for (const name of ['README.md', '.git/config', 'src/index.ts']) {
            expect(errorOf(resolveNamedWriteTarget(repo, name, null)), name).toMatch(/writes only files called intent\.md/);
        }
    });

    it('refuses a path outside the repository, and a missing folder', () => {
        file(path.join(base, 'intent.md'));
        expect(errorOf(resolveNamedWriteTarget(repo, '../intent.md', null))).toMatch(/outside/);
        expect(errorOf(resolveNamedWriteTarget(repo, path.join(base, 'intent.md'), null))).toMatch(/outside/);
        expect(errorOf(resolveNamedWriteTarget(repo, 'intent/new/intent.md', null))).toMatch(/does not exist/);
    });

    it('refuses a link out of the repository, and a link to another file inside it', () => {
        file(path.join(base, 'elsewhere/intent.md'));
        fs.symlinkSync(path.join(base, 'elsewhere/intent.md'), path.join(repo, 'intent.md'));
        expect(errorOf(resolveNamedWriteTarget(repo, undefined, null))).toMatch(/outside/);
        fs.rmSync(path.join(repo, 'intent.md'));
        file(path.join(repo, '.git/hooks/pre-commit'));
        fs.symlinkSync('.git/hooks/pre-commit', path.join(repo, 'intent.md'));
        expect(errorOf(resolveNamedWriteTarget(repo, undefined, null))).toMatch(/belongs to Git/);
    });

    it('stays inside the workspace roots when the client declares them', () => {
        expect(resolveNamedWriteTarget(repo, undefined, [repo])).toMatchObject({ root: repo });
        expect(resolveNamedWriteTarget(repo, undefined, [base])).toMatchObject({ root: repo });
        expect(errorOf(resolveNamedWriteTarget(repo, undefined, [path.join(base, 'other')]))).toMatch(/outside the workspace roots/);
        // A sibling whose name starts the same is not inside.
        expect(errorOf(resolveNamedWriteTarget(repo, undefined, [path.join(base, 're')]))).toMatch(/outside the workspace roots/);
    });

    it('refuses a relative, empty or missing repoRoot', () => {
        for (const bad of ['repo', '', path.join(base, 'gone')]) {
            expect(errorOf(resolveNamedWriteTarget(bad, undefined, null)), bad).toMatch(/^✗ Not written\. repoRoot/);
        }
    });
});

describe('launchedInPluginFolder', () => {
    it.each(['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CURSOR_PLUGIN_ROOT'])('recognises %s and folders inside it', (name) => {
        const plugin = path.join(base, 'plugin');
        fs.mkdirSync(path.join(plugin, 'data'), { recursive: true });
        expect(launchedInPluginFolder(plugin, { [name]: plugin })).toBe(true);
        expect(launchedInPluginFolder(path.join(plugin, 'data'), { [name]: plugin })).toBe(true);
    });

    // Claude Code exports its variable too, and starts the server in the project.
    it('leaves a server started in the project alone, even with the plugin installed inside it', () => {
        const plugin = path.join(repo, '.agents/plugins/pathmode');
        fs.mkdirSync(plugin, { recursive: true });
        expect(launchedInPluginFolder(repo, { CLAUDE_PLUGIN_ROOT: plugin, PLUGIN_DATA: '' })).toBe(false);
        expect(launchedInPluginFolder(repo, {})).toBe(false);
    });
});
