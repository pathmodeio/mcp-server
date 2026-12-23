/** @vitest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { patchAdoptedIntentFrontmatter } from './adopt';
import { replaceFile } from './replace-file';

// Security audit 2026-12-23, S1-20: files were truncated and rewritten in place, and the path was
// not checked again after a network wait.
describe('replaceFile', () => {
    let repo: string;
    let file: string;
    beforeEach(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-replace-'));
        file = path.join(repo, 'intent.md');
        fs.writeFileSync(file, 'before');
    });
    afterEach(() => {
        vi.restoreAllMocks();
        fs.chmodSync(repo, 0o755);
        fs.rmSync(repo, { recursive: true, force: true });
    });
    const failure = (code: string) => Object.assign(new Error(code), { code });
    const posix = process.platform !== 'win32' && process.getuid?.() !== 0;

    it('creates and replaces a file, leaving nothing else behind', () => {
        replaceFile(file, 'after', { root: repo });
        replaceFile(path.join(repo, 'new.md'), 'new', { root: repo });
        expect(fs.readFileSync(file, 'utf8')).toBe('after');
        expect(fs.readdirSync(repo).sort()).toEqual(['intent.md', 'new.md']);
    });

    it.each(['fsyncSync', 'renameSync'] as const)('keeps the old file whole when %s fails', step => {
        vi.spyOn(fs, step).mockImplementation(() => { throw failure('ENOSPC'); });
        expect(() => replaceFile(file, 'after')).toThrow('ENOSPC');
        expect(fs.readFileSync(file, 'utf8')).toBe('before');
        expect(fs.readdirSync(repo)).toEqual(['intent.md']);
    });

    it('refuses a path that became a link out of the repository, or into .git', () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-replace-out-'));
        fs.writeFileSync(path.join(outside, 'intent.md'), 'outside');
        fs.rmSync(file);
        fs.symlinkSync(path.join(outside, 'intent.md'), file);
        expect(() => replaceFile(file, 'after', { root: repo })).toThrow(/Not written/);
        const adopted = { id: 'x', sourceUrl: 'https://pathmode.test/intent/x' };
        const folder = path.join(repo, 'intent');
        fs.symlinkSync(outside, folder);
        fs.writeFileSync(path.join(outside, 'intent.md'), '---\nid: "x"\n---\n# T\n');
        expect(() => patchAdoptedIntentFrontmatter(path.join(folder, 'intent.md'), adopted, repo)).toThrow(/Not written/);
        expect(fs.readFileSync(path.join(outside, 'intent.md'), 'utf8')).toBe('---\nid: "x"\n---\n# T\n');
        fs.rmSync(outside, { recursive: true, force: true });
    });

    it('updates the target of an allowed link and keeps the link', () => {
        fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'before');
        fs.symlinkSync('AGENTS.md', path.join(repo, 'CLAUDE.md'));
        replaceFile(path.join(repo, 'CLAUDE.md'), 'after', { root: repo });
        expect(fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8')).toBe('after');
        expect(fs.lstatSync(path.join(repo, 'CLAUDE.md')).isSymbolicLink()).toBe(true);
    });

    it.runIf(posix)('keeps permissions, takes a requested mode and refuses a read-only file', () => {
        fs.chmodSync(file, 0o664);
        replaceFile(file, 'after');
        expect(fs.statSync(file).mode & 0o777).toBe(0o664);
        replaceFile(path.join(repo, 'secret'), 'key', { mode: 0o600 });
        expect(fs.statSync(path.join(repo, 'secret')).mode & 0o777).toBe(0o600);
        fs.chmodSync(file, 0o444);
        expect(() => replaceFile(file, 'again')).toThrow(/EACCES/);
        expect(fs.readFileSync(file, 'utf8')).toBe('after');
    });

    it.runIf(posix)('writes in place when the folder takes no new files', () => {
        fs.chmodSync(repo, 0o555);
        replaceFile(file, 'after', { root: repo });
        expect(fs.readFileSync(file, 'utf8')).toBe('after');
    });
});
