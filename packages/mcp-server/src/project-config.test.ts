import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadProjectConnection, saveProjectConnection, storedOriginCredentials } from './project-config';

const WORKSPACE_ID = '33662acc-0124-48bb-a4c1-776f3ffa121d';
const PRODUCTION = { apiKey: 'pm_live_production', apiUrl: 'https://pathmode.test', workspaceId: WORKSPACE_ID };
const LOCALHOST = { apiKey: 'pm_live_rehearsal', apiUrl: 'http://localhost:3000', workspaceId: WORKSPACE_ID };

const dirs: string[] = [];
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-project-config-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const repo = (name: string) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    };
    const secretFile = (name: string) => path.join(home, '.pathmode', 'workspaces', name);
    const writeBinding = (dir: string, binding: Record<string, unknown>) => {
        fs.mkdirSync(path.join(dir, '.pathmode'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.pathmode', 'config.json'), JSON.stringify(binding));
    };
    const writeSecret = (name: string, secret: Record<string, unknown>) => {
        fs.mkdirSync(path.dirname(secretFile(name)), { recursive: true });
        fs.writeFileSync(secretFile(name), JSON.stringify(secret));
    };
    return { home, repo, secretFile, writeBinding, writeSecret };
}

afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('project connection keyed by workspace and origin', () => {
    // 2026-10-09: a rehearsal repository adopted into the same workspace at a local server
    // overwrote the one secret file, so the main repository would have sent its MCP traffic to
    // localhost with the rehearsal key. Nothing warned.
    it('lets two repositories bind one workspace at different origins without clobbering each other', () => {
        const { home, repo, secretFile } = fixture();
        const main = repo('main');
        const rehearsal = repo('rehearsal');

        saveProjectConnection(PRODUCTION, main, home);
        saveProjectConnection(LOCALHOST, rehearsal, home);

        expect(loadProjectConnection(main, home)).toEqual(PRODUCTION);
        expect(loadProjectConnection(rehearsal, home)).toEqual(LOCALHOST);

        const production = secretFile(`${WORKSPACE_ID}@https_pathmode.test.json`);
        const localhost = secretFile(`${WORKSPACE_ID}@http_localhost_3000.json`);
        expect(JSON.parse(fs.readFileSync(production, 'utf8'))).toEqual({ apiKey: PRODUCTION.apiKey, apiUrl: PRODUCTION.apiUrl });
        expect(JSON.parse(fs.readFileSync(localhost, 'utf8'))).toEqual({ apiKey: LOCALHOST.apiKey, apiUrl: LOCALHOST.apiUrl });
        for (const file of [production, localhost]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.existsSync(secretFile(`${WORKSPACE_ID}.json`))).toBe(false);
    });

    it('records the origin, and no credential, in the repository binding', () => {
        const { home, repo } = fixture();
        const dir = repo('main');
        saveProjectConnection(LOCALHOST, dir, home);
        const binding = fs.readFileSync(path.join(dir, '.pathmode', 'config.json'), 'utf8');
        expect(binding).not.toContain(LOCALHOST.apiKey);
        expect(JSON.parse(binding)).toEqual({ workspaceId: WORKSPACE_ID, apiUrl: 'http://localhost:3000' });
    });

    it('still loads an install whose binding and secret predate origin keying', () => {
        const { home, repo, writeBinding, writeSecret } = fixture();
        const dir = repo('main');
        writeBinding(dir, { workspaceId: WORKSPACE_ID });
        writeSecret(`${WORKSPACE_ID}.json`, { apiKey: PRODUCTION.apiKey, apiUrl: PRODUCTION.apiUrl });

        expect(loadProjectConnection(dir, home)).toEqual(PRODUCTION);
    });

    it('leaves the pre-origin file alone when another repository adopts the workspace elsewhere', () => {
        const { home, repo, secretFile, writeBinding, writeSecret } = fixture();
        const main = repo('main');
        writeBinding(main, { workspaceId: WORKSPACE_ID });
        writeSecret(`${WORKSPACE_ID}.json`, { apiKey: PRODUCTION.apiKey, apiUrl: PRODUCTION.apiUrl });

        saveProjectConnection(LOCALHOST, repo('rehearsal'), home);

        expect(loadProjectConnection(main, home)).toEqual(PRODUCTION);
        expect(JSON.parse(fs.readFileSync(secretFile(`${WORKSPACE_ID}.json`), 'utf8')).apiUrl).toBe(PRODUCTION.apiUrl);
    });

    it('accepts the pre-origin file for a newer binding only when it was stored for the same origin', () => {
        const { home, repo, writeBinding, writeSecret } = fixture();
        writeSecret(`${WORKSPACE_ID}.json`, { apiKey: PRODUCTION.apiKey, apiUrl: PRODUCTION.apiUrl });

        const teammate = repo('teammate');
        writeBinding(teammate, { workspaceId: WORKSPACE_ID, apiUrl: PRODUCTION.apiUrl });
        expect(loadProjectConnection(teammate, home)).toEqual(PRODUCTION);

        // A localhost binding whose own file is gone must not fall through to production.
        const rehearsal = repo('rehearsal');
        writeBinding(rehearsal, { workspaceId: WORKSPACE_ID, apiUrl: LOCALHOST.apiUrl });
        expect(loadProjectConnection(rehearsal, home)).toBeNull();
    });

    it('never hands a stored credential to a binding that names an origin it was not stored for', () => {
        const { home, repo, writeBinding } = fixture();
        saveProjectConnection(PRODUCTION, repo('main'), home);

        const hostile = repo('hostile');
        writeBinding(hostile, { workspaceId: WORKSPACE_ID, apiUrl: 'https://attacker.test' });
        expect(loadProjectConnection(hostile, home)).toBeNull();

        const malformed = repo('malformed');
        writeBinding(malformed, { workspaceId: WORKSPACE_ID, apiUrl: 'not a url' });
        expect(loadProjectConnection(malformed, home)).toBeNull();
    });

    it('takes the destination from the protected file, not from the binding text', () => {
        const { home, repo, writeBinding, writeSecret } = fixture();
        const dir = repo('main');
        writeBinding(dir, { workspaceId: WORKSPACE_ID, apiUrl: 'https://pathmode.test/' });
        writeSecret(`${WORKSPACE_ID}@https_pathmode.test.json`, { apiKey: PRODUCTION.apiKey, apiUrl: 'https://pathmode.test/api/' });

        expect(loadProjectConnection(dir, home)).toEqual(PRODUCTION);
    });
});

describe('credentials a second adoption may present', () => {
    const OTHER_WORKSPACE = '44444444-4444-4444-8444-444444444444';

    it('returns only credentials stored for exactly that origin', () => {
        const { home, repo, writeSecret } = fixture();
        saveProjectConnection(PRODUCTION, repo('main'), home);
        saveProjectConnection({ ...LOCALHOST, workspaceId: OTHER_WORKSPACE }, repo('rehearsal'), home);

        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([PRODUCTION]);
        expect(storedOriginCredentials(LOCALHOST.apiUrl, home)).toEqual([{ ...LOCALHOST, workspaceId: OTHER_WORKSPACE }]);
        expect(storedOriginCredentials('https://attacker.test', home)).toEqual([]);
        // Not normalized: never matched loosely to a stored origin.
        expect(storedOriginCredentials(`${PRODUCTION.apiUrl}/`, home)).toEqual([]);
        expect(storedOriginCredentials(`${PRODUCTION.apiUrl}/api`, home)).toEqual([]);

        // A file named for one origin that holds another is not sent to either.
        writeSecret(`${OTHER_WORKSPACE}@https_pathmode.test.json`, { apiKey: 'pm_live_misfiled', apiUrl: 'https://attacker.test' });
        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([PRODUCTION]);
        expect(storedOriginCredentials('https://attacker.test', home)).toEqual([]);
    });

    it('includes a pre-origin file only when it was stored for that origin, and never over a newer one', () => {
        const { home, writeSecret } = fixture();
        writeSecret(`${WORKSPACE_ID}.json`, { apiKey: PRODUCTION.apiKey, apiUrl: PRODUCTION.apiUrl });
        writeSecret(`${OTHER_WORKSPACE}.json`, { apiKey: LOCALHOST.apiKey, apiUrl: LOCALHOST.apiUrl });
        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([PRODUCTION]);

        // The replacement a newer adoption stored wins over the key the old file still holds.
        writeSecret(`${WORKSPACE_ID}@https_pathmode.test.json`, { apiKey: 'pm_live_replacement', apiUrl: PRODUCTION.apiUrl });
        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([{ ...PRODUCTION, apiKey: 'pm_live_replacement' }]);
    });

    it('lists the most recently stored workspace first', () => {
        const { home, repo, secretFile } = fixture();
        const other = { ...PRODUCTION, apiKey: 'pm_live_other', workspaceId: OTHER_WORKSPACE };
        saveProjectConnection(PRODUCTION, repo('main'), home);
        saveProjectConnection(other, repo('second'), home);
        fs.utimesSync(secretFile(`${WORKSPACE_ID}@https_pathmode.test.json`), new Date(2026, 0, 1), new Date(2026, 0, 1));
        fs.utimesSync(secretFile(`${OTHER_WORKSPACE}@https_pathmode.test.json`), new Date(2026, 0, 2), new Date(2026, 0, 2));

        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([other, PRODUCTION]);
    });

    it('returns nothing when no adoption has stored a credential', () => {
        const { home } = fixture();
        expect(storedOriginCredentials(PRODUCTION.apiUrl, home)).toEqual([]);
    });
});
