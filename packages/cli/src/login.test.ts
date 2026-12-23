// @vitest-environment node
/**
 * Guards the `pathmode login` defects found 2026-09-27, the same three setup.ts had:
 *  1. The key was tested with GET /api/v1/workspace, which authenticates as `usage`,
 *     stamped api_keys.last_used_at and fired api_call, so logging in inflated activation.
 *     It must use POST /api/v1/connection/verify.
 *  2. A failed check still saved the key ("Saving config anyway"), so a rejected key, or
 *     a 200 that never named a workspace, became the config.
 *  3. ~/.pathmode was created with default permissions, and an existing config.json was
 *     only chmod'ed AFTER the new key had been written into it.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAndSaveLogin } from './login';

const KEY = 'pm_live_' + 'k'.repeat(32);
const OLD_KEY = 'pm_live_' + 'o'.repeat(32);
const WORKSPACE_ID = '11111111-2222-4333-8444-555555555555';
const API_URL = 'https://pathmode.io';

let home: string;
let configDir: string;
let configFile: string;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let savedUmask: number;

const output = () => [...logSpy.mock.calls, ...errorSpy.mock.calls].map(call => String(call[0])).join('\n');
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const savedConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf-8'));
const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const verifyBody = { ok: true, workspaceId: WORKSPACE_ID, name: 'Acme', scopes: ['read'] };
const login = (workspaceId?: string) => verifyAndSaveLogin({ apiKey: KEY, apiUrl: API_URL, workspaceId });
const writeOldConfig = (mode = 0o600) => {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ apiKey: OLD_KEY, apiUrl: API_URL, workspaceId: 'old' }));
    fs.chmodSync(configFile, mode);
};

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-login-home-'));
    configDir = path.join(home, '.pathmode');
    configFile = path.join(configDir, 'config.json');
    // Pin the common default. Under a 077 umask, default-mode files come out 0600 anyway
    // and the permission tests would pass without the fix.
    savedUmask = process.umask(0o022);

    // saveConfig derives every path from the home directory, so nothing reaches the real one.
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => jsonResponse(verifyBody));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    process.umask(savedUmask);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
});

describe('login: the key check uses the verify endpoint', () => {
    it('POSTs to /api/v1/connection/verify and never calls /api/v1/workspace', async () => {
        await expect(login()).resolves.toBe(true);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://pathmode.io/api/v1/connection/verify');
        expect(init?.method).toBe('POST');
        expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
        expect(fetchMock.mock.calls.some(([u]) => u.includes('/api/v1/workspace'))).toBe(false);
        expect(output()).toContain('Connected to workspace: Acme');
    });

    it.each([['left blank', ''], ['not given', undefined]])(
        'saves the verified workspace id when the workspace was %s',
        async (_label, typed) => {
            await expect(login(typed)).resolves.toBe(true);

            expect(savedConfig()).toEqual({ apiKey: KEY, apiUrl: API_URL, workspaceId: WORKSPACE_ID });
        },
    );

    it('saves the id the key belongs to, and says so, when a different one was typed', async () => {
        await expect(login('someone-elses-workspace')).resolves.toBe(true);

        expect(savedConfig().workspaceId).toBe(WORKSPACE_ID);
        expect(output()).toContain(`This key belongs to workspace ${WORKSPACE_ID}, not someone-elses-workspace`);
    });

    it('falls back to the workspace id when verify returns a null name', async () => {
        fetchMock.mockImplementation(async () => jsonResponse({ ok: true, workspaceId: WORKSPACE_ID, name: null, scopes: [] }));

        await expect(login()).resolves.toBe(true);

        expect(output()).toContain(`Connected to workspace: ${WORKSPACE_ID}`);
        expect(output()).not.toMatch(/workspace: (null|undefined)/);
        expect(savedConfig().workspaceId).toBe(WORKSPACE_ID);
    });
});

describe('login: nothing is saved unless the key is confirmed', () => {
    it.each([401, 403])('returns false on %i, names the fix, and writes no config', async (status) => {
        fetchMock.mockImplementation(async () => jsonResponse({ error: 'Unauthorized' }, status));

        await expect(login()).resolves.toBe(false);

        expect(output()).toMatch(/Invalid or expired API key/);
        expect(output()).toMatch(/Settings → API Keys/);
        expect(output()).toMatch(/Nothing was saved/);
        expect(fs.existsSync(configFile)).toBe(false);
    });

    it('leaves an existing working config untouched when the new key is rejected', async () => {
        writeOldConfig();
        fetchMock.mockImplementation(async () => jsonResponse({ error: 'Unauthorized' }, 401));

        await expect(login()).resolves.toBe(false);

        expect(savedConfig().apiKey).toBe(OLD_KEY);
    });

    it.each([
        ['ok missing', { workspaceId: WORKSPACE_ID, name: 'Acme' }],
        ['ok false', { ok: false, workspaceId: WORKSPACE_ID, name: 'Acme' }],
        ['workspaceId missing', { ok: true, name: 'Acme' }],
        ['an empty workspaceId', { ok: true, workspaceId: '', name: 'Acme' }],
        ['a non-string workspaceId', { ok: true, workspaceId: 42, name: 'Acme' }],
        ['the old /workspace shape', { id: WORKSPACE_ID, name: 'Acme' }],
    ])('refuses a 200 with %s instead of saving an unscoped config', async (_label, body) => {
        fetchMock.mockImplementation(async () => jsonResponse(body));

        await expect(login()).resolves.toBe(false);

        expect(output()).toMatch(/Connection failed: unexpected response from the key check/);
        expect(output()).not.toMatch(/Configuration saved/);
        expect(fs.existsSync(configFile)).toBe(false);
    });

    it('refuses a 200 whose body is not JSON (a proxy or captive-portal page)', async () => {
        fetchMock.mockImplementation(async () => new Response('<html>Sign in to Wi-Fi</html>', { status: 200 }));

        await expect(login()).resolves.toBe(false);

        expect(output()).toMatch(/unexpected response from the key check/);
        expect(fs.existsSync(configFile)).toBe(false);
    });

    it('does not save the key when the server errors', async () => {
        fetchMock.mockImplementation(async () => jsonResponse({ error: 'Internal server error' }, 500));

        await expect(login()).resolves.toBe(false);

        expect(output()).toMatch(/Connection failed: API error \(500\)/);
        expect(fs.existsSync(configFile)).toBe(false);
    });

    it('does not save the key when the server cannot be reached', async () => {
        fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));

        await expect(login()).resolves.toBe(false);

        expect(output()).toMatch(/Could not reach https:\/\/pathmode\.io/);
        expect(fs.existsSync(configFile)).toBe(false);
    });
});

describe('login: key file permissions', () => {
    it('creates ~/.pathmode 0700 and config.json 0600', async () => {
        await expect(login()).resolves.toBe(true);

        expect(modeOf(configDir)).toBe(0o700);
        expect(modeOf(configFile)).toBe(0o600);
    });

    it('tightens an existing world-readable config.json before writing the new key into it', async () => {
        writeOldConfig(0o644);

        // writeFileSync ignores `mode` on an existing file, so the mode must already be 0600
        // at the moment the new key is written, not only afterwards.
        const realWrite = fs.writeFileSync;
        let modeWhenKeyWritten: number | undefined;
        vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
            if (file === configFile) modeWhenKeyWritten = modeOf(configFile);
            return (realWrite as (...a: unknown[]) => void)(file, ...rest);
        }) as typeof fs.writeFileSync);

        await expect(login()).resolves.toBe(true);

        expect(modeWhenKeyWritten).toBe(0o600);
        expect(modeOf(configFile)).toBe(0o600);
        expect(savedConfig().apiKey).toBe(KEY);
    });

    it('does not write the key, or claim it saved, when an existing file cannot be tightened', async () => {
        writeOldConfig(0o644);
        vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        });

        await expect(login()).resolves.toBe(false);

        expect(savedConfig().apiKey).toBe(OLD_KEY);
        expect(output()).toMatch(/Could not save ~\/\.pathmode\/config\.json: EPERM/);
        expect(output()).not.toMatch(/Configuration saved/);
    });
});
