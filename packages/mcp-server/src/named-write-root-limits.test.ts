import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { otherWorkspaceBlocker, resolveNamedWriteTarget } from './named-write-root';

/** The limits from the 2026-12-23 security audit: S1-10, S1-11 and S1-15. */
let base: string;
let repo: string;
const mkdir = (...parts: string[]) => {
    const dir = path.join(...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};
type Context = Parameters<typeof resolveNamedWriteTarget>[3];
const attempt = (root: string, requested?: string, declared: string[] | null = null, context: Context = { env: {}, home: '/nobody' }) => {
    const result = resolveNamedWriteTarget(root, requested, declared, context);
    return 'error' in result ? result.error : `wrote ${path.relative(base, result.path)}`;
};

beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pm-named-limits-')));
    repo = path.join(base, 'repo');
    mkdir(repo, '.git/hooks');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('a client that supports roots but gives none', () => {
    it('refuses, where a client without roots support is allowed', () => {
        expect(attempt(repo, undefined, [])).toMatch(/^✗ Not written\. The MCP client supports workspace roots but returned none/);
        expect(attempt(repo, undefined, null)).toBe('wrote repo/intent.md');
    });
});

describe('folders a named repository is not written in', () => {
    const hidden = ['.claude/rules', '.claude/commands', '.clinerules', '.git', '.git/hooks'];

    it('refuses hidden folders, by path and as the named folder', () => {
        for (const folder of hidden) {
            const dir = mkdir(repo, folder);
            expect(attempt(repo, `${folder}/intent.md`), folder).toMatch(/writes only intent\.md, intent\/intent\.md|belongs to Git/);
            expect(attempt(dir), folder).toMatch(/hidden folder/);
        }
    });

    it('refuses a link into a hidden folder, for a file and for intent/ itself', () => {
        const rules = mkdir(repo, '.claude/rules');
        fs.symlinkSync(path.join(rules, 'intent.md'), path.join(repo, 'intent.md'));
        fs.writeFileSync(path.join(rules, 'intent.md'), 'rule');
        expect(attempt(repo)).toMatch(/hidden folder/);
        fs.rmSync(path.join(repo, 'intent.md'));
        fs.symlinkSync(rules, path.join(repo, 'intent'));
        expect(attempt(repo, 'intent/intent.md')).toMatch(/hidden folder/);
    });

    it('writes only where the preflight reads', () => {
        mkdir(repo, 'docs'); mkdir(repo, 'intent/a/b'); mkdir(repo, 'intent/.x');
        for (const requested of ['docs/intent.md', 'intent/a/b/intent.md', 'intent/.x/intent.md']) {
            expect(attempt(repo, requested), requested).toMatch(/writes only/);
        }
        for (const requested of ['intent.md', 'intent/intent.md', 'intent/a/intent.md']) {
            expect(attempt(repo, requested)).toBe(`wrote repo/${requested}`);
        }
    });

    it('accepts a checkout that itself lives under a hidden folder', () => {
        const worktree = mkdir(repo, '.claude/worktrees/task');
        fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ../../../.git/worktrees/task\n');
        expect(attempt(worktree)).toBe('wrote repo/.claude/worktrees/task/intent.md');
    });

    it('refuses the plugin folder and folders in it, unless the client has it open', () => {
        const env = { PLUGIN_ROOT: repo };
        const commands = mkdir(repo, 'commands');
        for (const dir of [repo, commands]) {
            expect(attempt(dir, undefined, null, { env })).toMatch(/plugin's own folder/);
            expect(attempt(dir, undefined, [base], { env }), 'a parent folder being open is not enough').toMatch(/plugin's own folder/);
        }
        expect(attempt(repo, undefined, [repo], { env })).toBe('wrote repo/intent.md');
    });

    it('refuses a home directory kept in Git, but not a repository inside it', () => {
        const home = mkdir(base, 'home');
        mkdir(home, '.git'); mkdir(home, 'notes'); mkdir(home, 'project/.git');
        expect(attempt(home, undefined, null, { env: {}, home })).toMatch(/whole home directory/);
        expect(attempt(path.join(home, 'notes'), undefined, null, { env: {}, home })).toMatch(/whole home directory/);
        expect(attempt(path.join(home, 'project'), undefined, null, { env: {}, home })).toBe('wrote home/project/intent.md');
    });

    it('does not take any file called .git for a repository', () => {
        const fake = mkdir(base, 'fake');
        fs.writeFileSync(path.join(fake, '.git'), 'not git\n');
        expect(attempt(fake)).toMatch(/not in a Git repository/);
    });
});

describe('otherWorkspaceBlocker', () => {
    const ours = '11111111-1111-4111-8111-111111111111';
    const other = '99999999-9999-4999-8999-999999999999';
    const bind = (binding: object) => fs.writeFileSync(path.join(mkdir(repo, '.pathmode'), 'config.json'), JSON.stringify(binding));
    const client = (own: string | null) => ({ apiUrl: 'https://pathmode.test', ownWorkspaceId: vi.fn(async () => own) });

    it('allows the same workspace, an older binding with no address, and an unbound repository', async () => {
        const asked = client(ours);
        expect(await otherWorkspaceBlocker(repo, asked)).toBeNull();
        expect(asked.ownWorkspaceId).not.toHaveBeenCalled();
        bind({ workspaceId: ours.toUpperCase(), apiUrl: 'https://pathmode.test/' });
        expect(await otherWorkspaceBlocker(repo, asked)).toBeNull();
        bind({ workspaceId: ours });
        expect(await otherWorkspaceBlocker(repo, asked)).toBeNull();
    });

    it('refuses another workspace, also when a folder inside the repository was named', async () => {
        bind({ workspaceId: other, apiUrl: 'https://pathmode.test' });
        expect(await otherWorkspaceBlocker(repo, client(ours))).toMatch(/different Pathmode workspace/);
        expect(await otherWorkspaceBlocker(mkdir(repo, 'packages/app'), client(ours))).toMatch(/different Pathmode workspace/);
    });

    it('refuses another or an unreadable address without asking the server anything', async () => {
        for (const apiUrl of ['https://elsewhere.test', 'nonsense']) {
            bind({ workspaceId: ours, apiUrl });
            const asked = client(ours);
            expect(await otherWorkspaceBlocker(repo, asked), apiUrl).toMatch(/different Pathmode workspace/);
            expect(asked.ownWorkspaceId).not.toHaveBeenCalled();
        }
    });

    it('refuses when the server cannot say which workspace its key belongs to', async () => {
        bind({ workspaceId: ours, apiUrl: 'https://pathmode.test' });
        expect(await otherWorkspaceBlocker(repo, client(null))).toMatch(/could not check/);
    });

    it('leaves the launch directory\'s own binding to startup', async () => {
        bind({ workspaceId: other, apiUrl: 'https://elsewhere.test' });
        expect(await otherWorkspaceBlocker(repo, client(ours), repo)).toBeNull();
    });
});
