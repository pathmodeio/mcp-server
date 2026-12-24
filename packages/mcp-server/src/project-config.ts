import fs from 'fs';
import os from 'os';
import path from 'path';
import type { PathmodeConfig } from './api-client';
import { replaceFile } from './replace-file';

export interface ProjectBinding {
    workspaceId: string;
    /** The API origin this repository was adopted at. Older bindings omit it. */
    apiUrl?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const workspacesDir = (homeDir: string) => path.join(homeDir, '.pathmode', 'workspaces');

/**
 * The pre-origin layout kept one file per workspace. On 2026-10-09 a rehearsal repository adopted
 * into a workspace at http://localhost:3000 overwrote that file, and the main repository bound to
 * the same workspace would have sent its traffic to localhost with the rehearsal key. Read for
 * installs that still have one; never written again.
 */
const legacyWorkspaceFile = (workspaceId: string, homeDir: string) =>
    path.join(workspacesDir(homeDir), `${workspaceId}.json`);

/**
 * One file per (workspace, origin): `<workspaceId>@<scheme>_<host>[_<port>].json`, for example
 * `…@https_pathmode.io.json` or `…@http_localhost_3000.json`. Distinct origins always map to
 * distinct names, so adopting at a second origin cannot clobber the first.
 */
function workspaceSecretFile(workspaceId: string, origin: string, homeDir: string): string {
    const url = new URL(origin);
    const host = url.hostname.replace(/[^A-Za-z0-9.-]/g, '_');
    const key = `${url.protocol.slice(0, -1)}_${host}${url.port ? `_${url.port}` : ''}`;
    return path.join(workspacesDir(homeDir), `${workspaceId}@${key}.json`);
}

export function projectBindingFile(cwd = process.cwd()): string {
    return path.join(cwd, '.pathmode', 'config.json');
}

function readJson(filePath: string): Record<string, unknown> | null {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
        return null;
    }
}

function normalizeApiUrl(raw: unknown): string | null {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
        const url = new URL(raw.trim());
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.origin;
    } catch {
        return null;
    }
}

function readSecret(filePath: string): { apiKey: string; apiUrl: string } | null {
    const secret = readJson(filePath);
    const apiKey = typeof secret?.apiKey === 'string' ? secret.apiKey.trim() : '';
    const apiUrl = normalizeApiUrl(secret?.apiUrl);
    return apiKey && apiUrl ? { apiKey, apiUrl } : null;
}

/** Repository files are attacker-controlled when a project or branch is first opened. */
function assertSafeProjectWrite(cwd: string, filePath: string): void {
    const root = path.resolve(cwd);
    const target = path.resolve(filePath);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Refusing to write outside the repository: ${filePath}`);
    }

    let current = root;
    for (const segment of relative.split(path.sep)) {
        current = path.join(current, segment);
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
            throw new Error(`Refusing to write through a symbolic link: ${current}`);
        }
    }
}

function writeProjectFile(cwd: string, filePath: string, contents: string): void {
    assertSafeProjectWrite(cwd, filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Re-check after creating a missing parent so a checked-in symlink is never followed.
    assertSafeProjectWrite(cwd, filePath);
    replaceFile(filePath, contents);
}

/**
 * The credential stored for (workspace, origin) and the file it came from. A pre-origin file is
 * acceptable only when it was stored for this same origin, so a lost localhost file can never fall
 * through to the production credential in silence.
 */
function storedCredential(workspaceId: string, origin: string, homeDir: string): { config: PathmodeConfig; file: string } | null {
    for (const file of [workspaceSecretFile(workspaceId, origin, homeDir), legacyWorkspaceFile(workspaceId, homeDir)]) {
        const secret = readSecret(file);
        if (secret) return secret.apiUrl === origin ? { config: { ...secret, workspaceId }, file } : null;
    }
    return null;
}

/** The workspace and address a repository was adopted into, whether or not a credential is stored. */
export function readProjectBinding(cwd = process.cwd()): ProjectBinding | null {
    const binding = readJson(projectBindingFile(cwd));
    const workspaceId = typeof binding?.workspaceId === 'string' ? binding.workspaceId.trim() : '';
    if (!UUID_RE.test(workspaceId)) return null;
    return binding?.apiUrl === undefined ? { workspaceId } : { workspaceId, apiUrl: normalizeApiUrl(binding.apiUrl) ?? 'invalid' };
}

export function loadProjectConnection(cwd = process.cwd(), homeDir = os.homedir()): PathmodeConfig | null {
    const binding = readProjectBinding(cwd);
    if (!binding) return null;
    const { workspaceId } = binding;

    // The repository chooses the workspace and may name the origin it was adopted at. It never
    // chooses where a credential is sent: each protected home file is stored for exactly one
    // (workspace, origin) pair and carries its own destination. A malicious branch can therefore
    // at most select among credentials this user already stored, and a binding that names an
    // origin with no stored credential connects nowhere.
    if (binding.apiUrl === undefined) {
        // An older binding: the single pre-origin file is all this repository was ever bound to.
        const secret = readSecret(legacyWorkspaceFile(workspaceId, homeDir));
        return secret ? { ...secret, workspaceId } : null;
    }
    const origin = normalizeApiUrl(binding.apiUrl);
    return origin ? storedCredential(workspaceId, origin, homeDir)?.config ?? null : null;
}

/**
 * Every credential earlier adoptions stored on this machine for exactly `origin`, one per
 * workspace, most recently stored first. Adopting a second repository presents these, so a person
 * whose first repository holds the workspace's only key reuses it instead of being offered to
 * replace it. The destination comes from inside each protected file, never from its name, and a
 * credential stored for any other origin is never returned.
 */
export function storedOriginCredentials(origin: string, homeDir = os.homedir()): PathmodeConfig[] {
    if (normalizeApiUrl(origin) !== origin) return [];
    let names: string[];
    try { names = fs.readdirSync(workspacesDir(homeDir)); } catch { return []; }
    const workspaceIds = new Set(names.map(name => name.match(/^([^@]+)(?:@[^@]+)?\.json$/)?.[1] ?? '').filter(id => UUID_RE.test(id)));
    return [...workspaceIds]
        .map(workspaceId => storedCredential(workspaceId, origin, homeDir))
        .filter((stored): stored is NonNullable<typeof stored> => stored !== null)
        .map(stored => ({ ...stored, storedAt: fs.statSync(stored.file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
        .sort((a, b) => b.storedAt - a.storedAt)
        .map(stored => stored.config);
}

export function saveProjectConnection(config: PathmodeConfig, cwd = process.cwd(), homeDir = os.homedir()): void {
    if (!UUID_RE.test(config.workspaceId)) throw new Error('Cannot save a project connection with an invalid workspace id.');
    const apiUrl = normalizeApiUrl(config.apiUrl);
    if (!apiUrl) throw new Error('Cannot save a project connection with an invalid API URL.');

    const bindingPath = projectBindingFile(cwd);
    writeProjectFile(cwd, bindingPath, JSON.stringify({
        workspaceId: config.workspaceId,
        apiUrl,
    } satisfies ProjectBinding, null, 2) + '\n');

    // Another repository adopted into this workspace at a different origin keeps its own file,
    // and a pre-origin file stays untouched for the older bindings that still read it.
    const secretPath = workspaceSecretFile(config.workspaceId, apiUrl, homeDir);
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    replaceFile(secretPath, JSON.stringify({
        apiKey: config.apiKey,
        apiUrl,
    }, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(secretPath, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
}

/** Ensure the repository has a keyless MCP declaration. The credential is resolved
 * from the project binding at runtime and is never written into a committable file. */
export function ensureProjectMcpConfig(cwd = process.cwd()): void {
    const configPath = path.join(cwd, '.mcp.json');
    assertSafeProjectWrite(cwd, configPath);
    const existing = fs.existsSync(configPath) ? readJson(configPath) : {};
    if (!existing) throw new Error(`${configPath} is not valid JSON; fix it before adopting.`);
    const servers = existing.mcpServers && typeof existing.mcpServers === 'object'
        ? existing.mcpServers as Record<string, unknown>
        : {};
    servers.pathmode = { command: 'npx', args: ['@pathmode/mcp-server'] };
    writeProjectFile(cwd, configPath, JSON.stringify({ ...existing, mcpServers: servers }, null, 2) + '\n');
}
