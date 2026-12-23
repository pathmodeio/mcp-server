// @vitest-environment node
/**
 * Guards the three setup defects found 2026-09-26:
 *  1. ~/.pathmode/config.json holds the API key and was written world-readable.
 *  2. Key validation hit GET /api/v1/workspace, which counts as usage and stamped
 *     last_used_at, so running setup inflated activation. It must use the verify endpoint.
 *  3. pm_test_ keys were accepted here and then 401'd, because the server only
 *     authenticates pm_live_. Refusing them must not fall through to local mode.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSetup } from './setup';

class ExitCalled extends Error {
    constructor(readonly code: number | undefined) { super(`process.exit(${code})`); }
}

const KEY = 'pm_live_' + 'k'.repeat(32);
const WORKSPACE_ID = '11111111-2222-4333-8444-555555555555';

let home: string;
let project: string;
let configDir: string;
let configFile: string;
let mcpJson: string;
const fetchMock = vi.fn();
let logSpy: ReturnType<typeof vi.spyOn>;
let savedUmask: number;

const argv = (...args: string[]) => ['node', 'pathmode-mcp', 'setup', ...args];
const output = () => logSpy.mock.calls.map(call => String(call[0])).join('\n');
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const verifyResponse = (body: unknown = { ok: true, workspaceId: WORKSPACE_ID, name: 'Acme', scopes: ['read'] }, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-setup-home-'));
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-setup-project-'));
    configDir = path.join(home, '.pathmode');
    configFile = path.join(configDir, 'config.json');
    mcpJson = path.join(project, '.mcp.json');
    // Pin the common default. Under a 077 umask, default-mode files come out 0600 anyway
    // and the creation test would pass without the fix.
    savedUmask = process.umask(0o022);

    // Every path setup touches is derived from these, so nothing reaches the real home or repo.
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    vi.stubEnv('APPDATA', home);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new ExitCalled(code); }) as never);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(verifyResponse());
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});

afterEach(() => {
    process.umask(savedUmask);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
});

describe('setup: key file permissions', () => {
    it('creates ~/.pathmode 0700 and config.json 0600', async () => {
        await runSetup(argv(KEY));

        expect(modeOf(configDir)).toBe(0o700);
        expect(modeOf(configFile)).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(configFile, 'utf-8'))).toEqual({
            apiKey: KEY,
            apiUrl: 'https://pathmode.io',
            workspaceId: WORKSPACE_ID,
        });
    });

    it('tightens an existing world-readable config.json before writing the new key into it', async () => {
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'pm_live_old' }));
        fs.chmodSync(configFile, 0o644);

        // The key goes into a temporary file that is renamed over the old one (replace-file.ts).
        // Whatever file receives it must be 0600 at that moment, not only afterwards.
        const realWrite = fs.writeFileSync;
        let modeWhenKeyWritten: number | undefined;
        vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
            if (String(rest[0]).includes(KEY) && String(rest[0]).includes('workspaceId')) modeWhenKeyWritten = (typeof file === 'number' ? fs.fstatSync(file) : fs.statSync(String(file))).mode & 0o777;
            return (realWrite as (...a: unknown[]) => void)(file, ...rest);
        }) as typeof fs.writeFileSync);

        await runSetup(argv(KEY));

        expect(modeWhenKeyWritten).toBe(0o600);
        expect(modeOf(configFile)).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(configFile, 'utf-8')).apiKey).toBe(KEY);
    });

    it('does not write the key when an existing file cannot be tightened', async () => {
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configFile, JSON.stringify({ apiKey: 'pm_live_old' }));
        fs.chmodSync(configFile, 0o644);
        vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        });

        await runSetup(argv(KEY));

        expect(JSON.parse(fs.readFileSync(configFile, 'utf-8')).apiKey).toBe('pm_live_old');
        expect(output()).toMatch(/Could not write .*config\.json: EPERM/);
        expect(output()).not.toMatch(/Config saved/);
    });

    it('leaves a keyless run from touching ~/.pathmode at all', async () => {
        await runSetup(argv());

        expect(fs.existsSync(configDir)).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('setup: key validation uses the verify endpoint', () => {
    it('POSTs to /api/v1/connection/verify and never calls /api/v1/workspace', async () => {
        await runSetup(argv(KEY));

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://pathmode.io/api/v1/connection/verify');
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/v1/workspace'))).toBe(false);
        expect(output()).toMatch(/Connected to ".*Acme/);
    });

    it('sends the check to staging with --staging and records that apiUrl', async () => {
        await runSetup(argv(KEY, '--staging'));

        expect(fetchMock.mock.calls[0][0]).toBe('https://staging.pathmode.io/api/v1/connection/verify');
        expect(JSON.parse(fs.readFileSync(configFile, 'utf-8')).apiUrl).toBe('https://staging.pathmode.io');
    });

    it('falls back to the workspace id when verify returns a null name', async () => {
        fetchMock.mockResolvedValue(verifyResponse({ ok: true, workspaceId: WORKSPACE_ID, name: null, scopes: [] }));

        await runSetup(argv(KEY));

        expect(output()).toContain(`Connected to "\x1b[1m${WORKSPACE_ID}`);
        expect(output()).not.toMatch(/"null"|undefined/);
    });

    it.each([401, 403])('exits 1 on %i, names the fix, and writes nothing', async (status) => {
        fetchMock.mockResolvedValue(verifyResponse({ error: 'Unauthorized' }, status));

        await expect(runSetup(argv(KEY))).rejects.toMatchObject({ code: 1 });

        expect(output()).toMatch(/Invalid or expired API key/);
        expect(output()).toMatch(/Settings → API Keys/);
        expect(fs.existsSync(configFile)).toBe(false);
        expect(fs.existsSync(mcpJson)).toBe(false);
    });

    it.each([
        ['ok missing', { workspaceId: WORKSPACE_ID, name: 'Acme' }],
        ['workspaceId missing', { ok: true, name: 'Acme' }],
        ['the old /workspace shape', { id: WORKSPACE_ID, name: 'Acme' }],
    ])('refuses a 200 with %s instead of saving an unscoped config', async (_label, body) => {
        fetchMock.mockResolvedValue(verifyResponse(body));

        await expect(runSetup(argv(KEY))).rejects.toMatchObject({ code: 1 });

        expect(output()).toMatch(/Connection failed: unexpected response from the key check/);
        expect(fs.existsSync(configFile)).toBe(false);
        expect(fs.existsSync(mcpJson)).toBe(false);
    });
});

describe('setup: only pm_live_ keys are accepted', () => {
    it.each([
        ['a pm_test_ key', 'pm_test_' + 't'.repeat(32), /pm_test_ keys are not accepted/],
        ['the settings-page placeholder', 'YOUR_PATHMODE_API_KEY', /Unrecognized argument/],
        ['an adopt token', 'pm_adopt_' + 'a'.repeat(32), /Unrecognized argument/],
    ])('refuses %s with exit 1 instead of falling back to local mode', async (_label, arg, message) => {
        await expect(runSetup(argv(arg))).rejects.toMatchObject({ code: 1 });

        expect(output()).toMatch(message);
        expect(output()).toMatch(/start with pm_live_/);
        expect(output()).not.toMatch(/local mode\b.*\(no API key given\)/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(fs.existsSync(mcpJson)).toBe(false);
        expect(fs.existsSync(configDir)).toBe(false);
    });

    it('refuses a stray argument even alongside a valid key', async () => {
        await expect(runSetup(argv(KEY, 'pm_test_extra'))).rejects.toMatchObject({ code: 1 });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(fs.existsSync(configDir)).toBe(false);
    });

    it('still configures keyless local mode with no key, and treats flags as flags', async () => {
        await runSetup(argv('--staging'));

        expect(output()).toMatch(/local mode/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(fs.readFileSync(mcpJson, 'utf-8')).mcpServers.pathmode).toEqual({
            command: 'npx',
            args: ['@pathmode/mcp-server'],
        });
    });

    it('keeps the key out of the committable .mcp.json in cloud mode', async () => {
        await runSetup(argv(KEY));

        expect(fs.readFileSync(mcpJson, 'utf-8')).not.toContain(KEY);
    });
});
