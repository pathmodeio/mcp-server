/**
 * @vitest-environment node
 *
 * Regression, 2026-09-25 (Codex review of dac4f2de, reproduced on the built server):
 * `repo/intent.md` linked to `outside/intent.md`, and a save to the repository path overwrote the
 * file outside. The check resolved only the parent folder. The guard is the real path the write
 * reaches, for file links, folder links, links that point nowhere, and folders a write creates.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeEscapes } from './write-confinement';

const made: string[] = [];
function dir(prefix: string): string {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    made.push(d);
    return d;
}
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('writeEscapes', () => {
    it('allows an existing file, a new file, and new folders inside the repository', () => {
        const repo = dir('wc-repo-');
        fs.writeFileSync(path.join(repo, 'intent.md'), '# x');
        expect(writeEscapes(path.join(repo, 'intent.md'), repo)).toBeNull();
        expect(writeEscapes(path.join(repo, 'new.md'), repo)).toBeNull();
        expect(writeEscapes(path.join(repo, 'openspec', 'changes', 'add-x', 'proposal.md'), repo)).toBeNull();
    });

    it('refuses a file linked outside the repository', () => {
        const repo = dir('wc-repo-');
        const outside = dir('wc-outside-');
        fs.writeFileSync(path.join(outside, 'intent.md'), '# outside');
        fs.symlinkSync(path.join(outside, 'intent.md'), path.join(repo, 'intent.md'));
        expect(writeEscapes(path.join(repo, 'intent.md'), repo)).toMatch(/outside/);
    });

    it('allows a link that stays inside the repository', () => {
        const repo = dir('wc-repo-');
        fs.mkdirSync(path.join(repo, 'intent'));
        fs.writeFileSync(path.join(repo, 'intent', 'intent.md'), '# x');
        fs.symlinkSync(path.join(repo, 'intent', 'intent.md'), path.join(repo, 'intent.md'));
        expect(writeEscapes(path.join(repo, 'intent.md'), repo)).toBeNull();
    });

    // Security audit 2026-12-23, S1-12: a committed link let a save overwrite a Git hook.
    it('never writes under .git, by path, through a file link or through a folder link', () => {
        const repo = dir('wc-repo-');
        const hook = path.join(repo, '.git', 'hooks', 'post-commit');
        fs.mkdirSync(path.dirname(hook), { recursive: true });
        fs.writeFileSync(hook, '#!/bin/sh\n');
        fs.symlinkSync('.git/hooks/post-commit', path.join(repo, '.pathmode-handoff-asked.json'));
        fs.symlinkSync('.git/hooks', path.join(repo, 'intent'));
        for (const target of [hook, '.git/hooks/pre-push', '.GIT/config', '.pathmode-handoff-asked.json', 'intent/intent.md', 'vendor/lib/.git/config']) {
            expect(writeEscapes(path.resolve(repo, target), repo), target).toMatch(/belongs to Git/);
        }
        expect(writeEscapes(path.join(repo, '.git', 'x'), repo, 'folder')).toMatch(/belongs to Git/);
        expect(writeEscapes(path.join(repo, '.github', 'copilot-instructions.md'), repo)).toBeNull();
    });

    it('refuses a link to an unrelated file, and keeps one agent instruction file linked to another', () => {
        const repo = dir('wc-repo-');
        fs.writeFileSync(path.join(repo, 'package.json'), '{}');
        fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agents');
        for (const name of ['intent.md', 'CLAUDE.md', '.pathmode-handoff-asked.json']) {
            fs.symlinkSync('package.json', path.join(repo, name));
            expect(writeEscapes(path.join(repo, name), repo), name).toMatch(/different file/);
            fs.rmSync(path.join(repo, name));
        }
        fs.symlinkSync('AGENTS.md', path.join(repo, 'CLAUDE.md'));
        expect(writeEscapes(path.join(repo, 'CLAUDE.md'), repo)).toBeNull();
    });

    it('refuses existing files, new files and new folders under a folder linked outside', () => {
        const repo = dir('wc-repo-');
        const outside = dir('wc-outside-');
        fs.mkdirSync(path.join(outside, 'shipment'));
        fs.writeFileSync(path.join(outside, 'shipment', 'intent.md'), '# outside');
        fs.symlinkSync(outside, path.join(repo, 'intent'));
        expect(writeEscapes(path.join(repo, 'intent', 'shipment', 'intent.md'), repo)).toMatch(/outside/);
        expect(writeEscapes(path.join(repo, 'intent', 'returns.md'), repo)).toMatch(/outside/);
        expect(writeEscapes(path.join(repo, 'intent', 'a', 'b', 'intent.md'), repo)).toMatch(/outside/);
    });

    it('refuses a link that points nowhere, since writing it creates the file where it points', () => {
        const repo = dir('wc-repo-');
        const outside = dir('wc-outside-');
        fs.symlinkSync(path.join(outside, 'missing.md'), path.join(repo, 'intent.md'));
        expect(writeEscapes(path.join(repo, 'intent.md'), repo)).toMatch(/does not exist/);
        fs.symlinkSync(path.join(outside, 'missing-dir'), path.join(repo, 'openspec'));
        expect(writeEscapes(path.join(repo, 'openspec', 'changes', 'x.md'), repo)).toMatch(/does not exist/);
    });

    it('refuses a folder as a file target, and accepts an existing folder target inside', () => {
        const repo = dir('wc-repo-');
        fs.mkdirSync(path.join(repo, 'intent.md'));
        expect(writeEscapes(path.join(repo, 'intent.md'), repo)).toMatch(/folder/);
        expect(writeEscapes(path.join(repo, 'intent.md'), repo, 'folder')).toBeNull();
    });

    it('refuses a folder target linked outside the repository', () => {
        const repo = dir('wc-repo-');
        const outside = dir('wc-outside-');
        fs.mkdirSync(path.join(repo, 'openspec'));
        fs.symlinkSync(outside, path.join(repo, 'openspec', 'changes'));
        expect(writeEscapes(path.join(repo, 'openspec', 'changes'), repo, 'folder')).toMatch(/outside/);
        expect(writeEscapes(path.join(repo, 'openspec', 'changes', 'add-x'), repo, 'folder')).toMatch(/outside/);
    });
});
