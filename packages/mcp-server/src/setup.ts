/**
 * Pathmode MCP Setup Command
 *
 * Auto-detects AI tools (Claude Code, Claude Desktop, Grok Build (formerly Cursor), Windsurf)
 * and configures the MCP server with a single command.
 *
 * Usage:
 *   npx @pathmode/mcp-server setup pm_live_xxxxx
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { clientHeaders } from './client-identity';
import { replaceFile } from './replace-file';

// ─── Config file locations per tool ───────────────────────────

interface ToolConfig {
    name: string;
    paths: () => string[]; // multiple possible paths, first match wins
    configKey: string; // "mcpServers" for all current tools
    omitApiKey?: boolean; // for configs that may be committed to a repo — key is read from ~/.pathmode/config.json instead
}

function claudeDesktopPaths(): string[] {
    const platform = process.platform;
    if (platform === 'darwin') {
        return [path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')];
    }
    if (platform === 'win32') {
        return [path.join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json')];
    }
    // Linux
    return [path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json')];
}

function claudeCodePaths(): string[] {
    // Claude Code reads project-scoped MCP servers from .mcp.json in the
    // project root — not from .claude/settings.json or ~/.claude/settings.json.
    return [path.join(process.cwd(), '.mcp.json')];
}

function cursorPaths(): string[] {
    return [path.join(os.homedir(), '.cursor', 'mcp.json')];
}

function windsurfPaths(): string[] {
    const platform = process.platform;
    if (platform === 'darwin') {
        return [path.join(os.homedir(), '.codeium', 'windsurf', 'mcp_config.json')];
    }
    if (platform === 'win32') {
        return [path.join(process.env.APPDATA || '', 'Codeium', 'windsurf', 'mcp_config.json')];
    }
    return [path.join(os.homedir(), '.codeium', 'windsurf', 'mcp_config.json')];
}

const TOOLS: ToolConfig[] = [
    { name: 'Claude Code', paths: claudeCodePaths, configKey: 'mcpServers', omitApiKey: true },
    { name: 'Claude Desktop', paths: claudeDesktopPaths, configKey: 'mcpServers' },
    { name: 'Grok Build (formerly Cursor)', paths: cursorPaths, configKey: 'mcpServers' },
    { name: 'Windsurf', paths: windsurfPaths, configKey: 'mcpServers' },
];

// ─── Helpers ──────────────────────────────────────────────────

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

function log(msg: string) { console.log(msg); }
function success(msg: string) { console.log(`  ${GREEN}✓${RESET} ${msg}`); }
function warn(msg: string) { console.log(`  ${YELLOW}!${RESET} ${msg}`); }
function fail(msg: string) { console.log(`  ${RED}✗${RESET} ${msg}`); }

function getMcpServerBlock(apiKey: string | undefined, omitApiKey?: boolean) {
    // No key, or a config that may be committed to a repo: emit a bare block. The server infers
    // local mode when it finds no key, so this is a complete keyless setup, not a partial one.
    if (!apiKey || omitApiKey) {
        return {
            command: 'npx',
            args: ['@pathmode/mcp-server'],
        };
    }
    return {
        command: 'npx',
        args: ['@pathmode/mcp-server'],
        env: { PATHMODE_API_KEY: apiKey },
    };
}

type ReadResult =
    | { ok: true; data: Record<string, any> }
    | { ok: false; reason: 'not_found' }
    | { ok: false; reason: 'parse_error'; raw: string };

function readJsonFile(filePath: string): ReadResult {
    let raw: string;
    try {
        raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
        return { ok: false, reason: 'not_found' };
    }
    try {
        return { ok: true, data: JSON.parse(raw) };
    } catch {
        return { ok: false, reason: 'parse_error', raw };
    }
}

/**
 * `secret` is for a file holding the API key: owner-only, like adopt's
 * ~/.pathmode/workspaces/<id>@<origin>.json (project-config.ts) and the CLI's saveConfig.
 */
function writeJsonSafe(filePath: string, data: Record<string, any>, options: { secret?: boolean } = {}): boolean {
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true, ...(options.secret ? { mode: 0o700 } : {}) });
        }
        // Tighten an existing file BEFORE writing, so the new key never lands in a file other
        // users can read; if that fails, the key is not written at all.
        if (options.secret && fs.existsSync(filePath)) {
            fs.chmodSync(filePath, 0o600);
        }
        replaceFile(filePath, JSON.stringify(data, null, 2) + '\n', options.secret ? { mode: 0o600 } : {});
        return true;
    } catch (err: any) {
        fail(`Could not write ${filePath}: ${err.message}`);
        return false;
    }
}

function shortenPath(p: string): string {
    const home = os.homedir();
    return p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

export function getSetupArgs(argv = process.argv): string[] {
    const setupIndex = argv.findIndex(arg => arg === 'setup');
    return setupIndex === -1 ? [] : argv.slice(setupIndex + 1);
}

export function isSetupCommand(argv = process.argv): boolean {
    return argv.includes('setup');
}

// ─── Main ─────────────────────────────────────────────────────

export async function runSetup(argv = process.argv) {
    const args = getSetupArgs(argv);
    // The only positional argument is the key, and the server authenticates only
    // `Bearer pm_live_` (lib/api-key-auth.ts). Anything else is refused rather than ignored:
    // a pm_test_ key used to pass here and then 401, and silently dropping a mistyped key
    // would fall through to local mode and report success.
    const positional = args.filter(a => !a.startsWith('-'));
    const apiKey = positional.find(a => a.startsWith('pm_live_'));
    const notAKey = positional.find(a => !a.startsWith('pm_live_'));
    const apiUrl = args.includes('--staging')
        ? 'https://staging.pathmode.io'
        : 'https://pathmode.io';

    log('');
    log(`${BOLD}Pathmode MCP Setup${RESET}`);
    log(`${DIM}──────────────────${RESET}`);
    log('');

    if (notAKey !== undefined) {
        fail(notAKey.startsWith('pm_test_')
            ? 'pm_test_ keys are not accepted. Pathmode API keys start with pm_live_.'
            : 'Unrecognized argument. Pathmode API keys start with pm_live_.');
        log(`  Get a key from ${CYAN}${apiUrl}${RESET} → Settings → API Keys, or run setup with no key for local mode.`);
        log('');
        process.exit(1);
    }

    // ─── Step 1: Validate key (cloud mode) ────────────────────
    //
    // No key is NOT an error. The skill pack's documented first command is `setup`, and this used
    // to exit(1) on every keyless user — the first command in the onboarding path was a wall.
    // Keyless setup configures local mode, which is a complete, working configuration.

    let workspaceName = '';
    let workspaceId = '';

    if (!apiKey) {
        success(`Configuring ${BOLD}local mode${RESET} (no API key given)`);
        log(`  ${DIM}Specs are written to intent.md in your project. Nothing leaves your machine.${RESET}`);
        log(`  ${DIM}When your intent.md is ready for team review, run from its repository: npx @pathmode/mcp-server@latest adopt${RESET}`);
        log('');
    } else {

    process.stdout.write(`  Validating API key...`);

    try {
        // The verify endpoint, not GET /workspace: a data endpoint authenticates as `usage`,
        // which stamps api_keys.last_used_at and fires api_call, so running setup would count
        // the key as an active agent connection. Verification stamps verified_at instead.
        const res = await fetch(`${apiUrl}/api/v1/connection/verify`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...clientHeaders(),
            },
        });

        if (!res.ok) {
            if (res.status === 401 || res.status === 403) {
                log(` ${RED}✗${RESET}`);
                log('');
                fail('Invalid or expired API key.');
                log(`  Get a new key from ${CYAN}${apiUrl}${RESET} → Settings → API Keys`);
                log('');
                process.exit(1);
            }
            throw new Error(`HTTP ${res.status}`);
        }

        const verified = await res.json() as { ok?: boolean; workspaceId?: unknown; name?: unknown };
        if (verified.ok !== true || typeof verified.workspaceId !== 'string' || !verified.workspaceId) {
            throw new Error('unexpected response from the key check');
        }
        workspaceId = verified.workspaceId;
        // The route returns a null name when the workspace lookup fails; the id still identifies it.
        workspaceName = typeof verified.name === 'string' && verified.name ? verified.name : workspaceId;
        log(` ${GREEN}✓${RESET}`);
        success(`Connected to "${BOLD}${workspaceName}${RESET}"`);
    } catch (err: any) {
        log(` ${RED}✗${RESET}`);
        log('');
        if (err.cause?.code === 'ENOTFOUND' || err.cause?.code === 'ECONNREFUSED') {
            fail('Could not reach pathmode.io. Check your internet connection.');
        } else {
            fail(`Connection failed: ${err.message}`);
        }
        log('');
        process.exit(1);
    }

    log('');

    }

    // ─── Step 2: Detect & configure tools ─────────────────────

    let configured = 0;

    for (const tool of TOOLS) {
        const possiblePaths = tool.paths();
        // Find existing config, or use first path to create
        const existingPath = possiblePaths.find(p => fs.existsSync(p));
        const configPath = existingPath || possiblePaths[0];

        // Only configure if the tool's config dir exists (tool is installed)
        // Exception: Claude Code — its .mcp.json lives in the project root, so always configure
        const configDir = path.dirname(configPath);
        const toolInstalled = tool.name === 'Claude Code' || fs.existsSync(configDir);

        if (!toolInstalled) {
            continue;
        }

        let config: Record<string, any> = {};

        if (existingPath) {
            const result = readJsonFile(configPath);
            if (result.ok) {
                config = result.data;
            } else if (result.reason === 'parse_error') {
                // Back up the corrupt file instead of silently overwriting
                const backupPath = configPath + '.backup';
                try {
                    fs.writeFileSync(backupPath, result.raw, 'utf-8');
                } catch { /* best effort */ }
                warn(`${tool.name}: ${DIM}${shortenPath(configPath)}${RESET} is not valid JSON — backed up to ${DIM}${shortenPath(backupPath)}${RESET}`);
                continue;
            }
        }

        // Deep merge: preserve other mcpServers, only set/overwrite "pathmode"
        if (!config[tool.configKey]) {
            config[tool.configKey] = {};
        }
        config[tool.configKey].pathmode = getMcpServerBlock(apiKey, tool.omitApiKey);

        if (writeJsonSafe(configPath, config)) {
            success(`${tool.name} → ${DIM}${shortenPath(configPath)}${RESET}`);
            configured++;
        }
    }

    // ─── Step 3: Save ~/.pathmode/config.json ─────────────────
    //
    // Only when we have a key. A keyless run must not touch this file: writing a keyless config
    // would silently disconnect a workspace the user set up earlier.

    if (apiKey) {
        const pathmodeConfigDir = path.join(os.homedir(), '.pathmode');
        const pathmodeConfigFile = path.join(pathmodeConfigDir, 'config.json');
        const pathmodeConfig = {
            apiKey,
            apiUrl,
            workspaceId,
        };

        if (writeJsonSafe(pathmodeConfigFile, pathmodeConfig, { secret: true })) {
            success(`Config saved → ${DIM}${shortenPath(pathmodeConfigFile)}${RESET}`);
        }
    }

    log('');

    // ─── Step 4: Summary ──────────────────────────────────────

    if (configured === 0) {
        log(`${YELLOW}No supported tools detected.${RESET} Add manually:`);
        log('');
        log(`  ${DIM}// .mcp.json (project root), ~/.cursor/mcp.json, or claude_desktop_config.json${RESET}`);
        log(`  ${CYAN}{${RESET}`);
        log(`  ${CYAN}  "mcpServers": {${RESET}`);
        log(`  ${CYAN}    "pathmode": {${RESET}`);
        log(`  ${CYAN}      "command": "npx",${RESET}`);
        log(`  ${CYAN}      "args": ["@pathmode/mcp-server"]${apiKey ? ',' : ''}${RESET}`);
        if (apiKey) {
            log(`  ${CYAN}      "env": { "PATHMODE_API_KEY": "${apiKey}" }${RESET}`);
        }
        log(`  ${CYAN}    }${RESET}`);
        log(`  ${CYAN}  }${RESET}`);
        log(`  ${CYAN}}${RESET}`);
        log('');
    } else {
        log(`${GREEN}Done!${RESET} Restart your tools to activate Pathmode.`);
        log('');
    }

    // ─── Step 5: The exact next step ──────────────────────────
    //
    // Setup that ends at "Done!" leaves the user to guess how to reach the product. Name the
    // phrase, because the skills auto-trigger on plain English rather than slash commands.

    log(`${BOLD}Next${RESET}`);
    log(`  1. Install the skill pack:  ${CYAN}npx @pathmode/mcp-server install-skills${RESET}`);
    log(`  2. Restart Claude Code, then say:`);
    log('');
    log(`     ${CYAN}"Help me write an intent spec for [the thing you're about to build]"${RESET}`);
    log('');
    if (apiKey) {
        log(`  ${DIM}Specs sync to "${workspaceName}" and are visible to your team and other agents.${RESET}`);
    } else {
        log(`  ${DIM}The spec is written to intent.md in your project root.${RESET}`);
    }
    log('');
}
