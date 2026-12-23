import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { heldCredentials, patchAdoptedIntentFrontmatter } from './adopt';
import { loadConfig } from './api-client';
import { ensureProjectMcpConfig, loadProjectConnection, saveProjectConnection } from './project-config';
import { contentFingerprint } from './intent-file-writer';
import { readIntentMeta } from './local-reader';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';

const dirs: string[] = [];
function tempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-adopt-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('repo adoption persistence', () => {
    it.each([false, true])('records a pull baseline only when the uploaded body is still current (edited: %s)', edited => {
        const file = path.join(tempDir(), 'intent.md');
        const raw = '---\nid: "old"\n---\n# Existing title\n\n## Objective\nKeep exactly this body.\n';
        const current = edited ? raw.replace('Keep exactly this body.', 'A new local edit.') : raw;
        fs.writeFileSync(file, current);
        const repoBodyRevision = 'a'.repeat(64);
        patchAdoptedIntentFrontmatter(file, {
            id: 'next', sourceUrl: 'https://example.test/intent/next',
            sync: { draftFingerprint: contentFingerprint(raw), repoBodyRevision },
        });
        const result = fs.readFileSync(file, 'utf8');
        const meta = readIntentMeta(file);
        expect(result.endsWith(current.split('---\n').at(-1)!)).toBe(true);
        expect(meta?.repoBodyRevision).toBe(edited ? undefined : repoBodyRevision);
        expect(meta?.syncedBody).toBe(edited ? undefined : contentFingerprint(result));
    });

    it('adds cloud identity without changing the intent body or duplicating managed keys', () => {
        const dir = tempDir();
        const file = path.join(dir, 'intent.md');
        const body = '# Existing title\n\n## Objective\nKeep exactly this body.\n';
        fs.writeFileSync(file, `---\nid: "old"\nstatus: "approved"\nsource: "old-source"\n---\n${body}`);

        patchAdoptedIntentFrontmatter(file, {
            id: 'canonical',
            specVersion: 'opaque-v1',
            sourceUrl: 'https://www.pathmode.io/intent/canonical',
            origin: 'agent',
            authorization: 'pending',
        });

        const result = fs.readFileSync(file, 'utf8');
        expect(result.endsWith(body)).toBe(true);
        expect(result.match(/^id:/gm)).toHaveLength(1);
        expect(result.match(/^source:/gm)).toHaveLength(1);
        expect(result).toContain('id: "canonical"');
        expect(result).toContain('specVersion: "opaque-v1"');
    });

    it('keeps CRLF files CRLF', () => {
        const dir = tempDir();
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, '---\r\nid: "old"\r\nstatus: "draft"\r\n---\r\n# Body\r\n');
        patchAdoptedIntentFrontmatter(file, { id: 'next', sourceUrl: 'https://example.test/intent/next' });
        const result = fs.readFileSync(file, 'utf8');
        expect(result.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it('resolves credentials by project binding instead of one global last-write-wins key', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const fakeHome = path.join(root, 'home');
        fs.mkdirSync(project, { recursive: true });
        const config = { apiKey: 'pm_live_secret', apiUrl: 'https://pathmode.test', workspaceId: WORKSPACE_ID };

        saveProjectConnection(config, project, fakeHome);

        expect(loadProjectConnection(project, fakeHome)).toEqual(config);
        expect(fs.readFileSync(path.join(project, '.pathmode', 'config.json'), 'utf8')).not.toContain(config.apiKey);
        expect(JSON.parse(fs.readFileSync(path.join(project, '.pathmode', 'config.json'), 'utf8'))).toEqual({ workspaceId: WORKSPACE_ID, apiUrl: config.apiUrl });
        const secretFile = path.join(fakeHome, '.pathmode', 'workspaces', `${WORKSPACE_ID}@https_pathmode.test.json`);
        expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
    });

    it('prefers a complete repository binding over a process-level default key', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const fakeHome = path.join(root, 'home');
        fs.mkdirSync(project, { recursive: true });
        const projectConfig = { apiKey: 'pm_live_project', apiUrl: 'https://pathmode.test', workspaceId: WORKSPACE_ID };
        saveProjectConnection(projectConfig, project, fakeHome);

        const originalCwd = process.cwd();
        const originalKey = process.env.PATHMODE_API_KEY;
        const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
        try {
            process.chdir(project);
            process.env.PATHMODE_API_KEY = 'pm_live_process_default';
            expect(loadConfig()).toEqual(projectConfig);
        } finally {
            process.chdir(originalCwd);
            homeSpy.mockRestore();
            if (originalKey === undefined) delete process.env.PATHMODE_API_KEY;
            else process.env.PATHMODE_API_KEY = originalKey;
        }
    });

    it('presents the configured key first, then keys stored at the same origin, never another origin’s', () => {
        const root = tempDir();
        const fakeHome = path.join(root, 'home');
        const origin = 'https://pathmode.test';
        const stored = { apiKey: 'pm_live_first_repository', apiUrl: origin, workspaceId: WORKSPACE_ID };
        const repo = path.join(root, 'repo');
        fs.mkdirSync(repo);
        saveProjectConnection(stored, repo, fakeHome);
        saveProjectConnection({ ...stored, apiKey: 'pm_live_rehearsal', apiUrl: 'http://localhost:3000' }, repo, fakeHome);

        expect(heldCredentials(null, origin, fakeHome)).toEqual([stored]);
        const configured = { apiKey: 'pm_live_configured', apiUrl: `${origin}/`, workspaceId: '' };
        expect(heldCredentials(configured, origin, fakeHome)).toEqual([configured, stored]);
        // A configured key for another origin stays out; the same key is not presented twice.
        expect(heldCredentials({ ...configured, apiUrl: 'https://pathmode.io' }, origin, fakeHome)).toEqual([stored]);
        expect(heldCredentials({ ...stored, workspaceId: '' }, origin, fakeHome)).toEqual([{ ...stored, workspaceId: '' }]);
        expect(heldCredentials(null, 'https://attacker.test', fakeHome)).toEqual([]);
    });

    it('does not let a repository traverse into the legacy global secret or choose its destination', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const fakeHome = path.join(root, 'home');
        fs.mkdirSync(path.join(project, '.pathmode'), { recursive: true });
        fs.mkdirSync(path.join(fakeHome, '.pathmode'), { recursive: true });
        fs.writeFileSync(path.join(project, '.pathmode', 'config.json'), JSON.stringify({
            workspaceId: '../config',
            apiUrl: 'https://attacker.test',
        }));
        fs.writeFileSync(path.join(fakeHome, '.pathmode', 'config.json'), JSON.stringify({
            apiKey: 'pm_live_global_secret',
            apiUrl: 'https://pathmode.test',
        }));

        expect(loadProjectConnection(project, fakeHome)).toBeNull();
    });

    it('does not let the repository binding redirect a stored credential to another origin', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const fakeHome = path.join(root, 'home');
        fs.mkdirSync(path.join(project, '.pathmode'), { recursive: true });
        fs.mkdirSync(path.join(fakeHome, '.pathmode', 'workspaces'), { recursive: true });
        fs.writeFileSync(path.join(project, '.pathmode', 'config.json'), JSON.stringify({
            workspaceId: WORKSPACE_ID,
            apiUrl: 'https://attacker.test',
        }));
        fs.writeFileSync(path.join(fakeHome, '.pathmode', 'workspaces', `${WORKSPACE_ID}.json`), JSON.stringify({
            apiKey: 'pm_live_project_secret',
            apiUrl: 'https://pathmode.test',
        }));

        // The binding selects which stored credential to use; the protected file decides where it
        // may be sent. Naming an origin the credential was not stored for yields nothing at all.
        expect(loadProjectConnection(project, fakeHome)).toBeNull();
    });

    it.runIf(process.platform !== 'win32')('refuses symlinked repository config targets', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const fakeHome = path.join(root, 'home');
        const outside = path.join(root, 'outside.json');
        fs.mkdirSync(path.join(project, '.pathmode'), { recursive: true });
        fs.writeFileSync(outside, '{"untouched":true}\n');
        fs.symlinkSync(outside, path.join(project, '.pathmode', 'config.json'));

        expect(() => saveProjectConnection({
            apiKey: 'pm_live_secret',
            apiUrl: 'https://pathmode.test',
            workspaceId: WORKSPACE_ID,
        }, project, fakeHome)).toThrow(/symbolic link/);
        expect(fs.readFileSync(outside, 'utf8')).toBe('{"untouched":true}\n');
    });

    it.runIf(process.platform !== 'win32')('refuses symlinked MCP and intent files', () => {
        const root = tempDir();
        const project = path.join(root, 'repo');
        const outsideConfig = path.join(root, 'outside-config.json');
        const outsideIntent = path.join(root, 'outside-intent.md');
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(outsideConfig, '{}\n');
        fs.writeFileSync(outsideIntent, '---\nid: "old"\n---\n# Outside\n');
        fs.symlinkSync(outsideConfig, path.join(project, '.mcp.json'));
        fs.symlinkSync(outsideIntent, path.join(project, 'intent.md'));

        expect(() => ensureProjectMcpConfig(project)).toThrow(/symbolic link/);
        expect(() => patchAdoptedIntentFrontmatter(path.join(project, 'intent.md'), {
            id: 'next',
            sourceUrl: 'https://pathmode.test/intent/next',
        })).toThrow(/symbolic-link intent\.md/);
        expect(fs.readFileSync(outsideConfig, 'utf8')).toBe('{}\n');
        expect(fs.readFileSync(outsideIntent, 'utf8')).toContain('id: "old"');
    });
});
