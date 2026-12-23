/**
 * Pathmode API Client
 * Used by both @pathmode/cli and @pathmode/mcp-server
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

export interface PathmodeConfig {
    apiKey: string;
    apiUrl: string;
    workspaceId: string;
}

export interface ApiIntent {
    id: string;
    /** Which side owns the spec body. Absent only when talking to an older server. */
    specAuthority?: 'cloud' | 'repo';
    repoBodyRevision?: string | null;
    workspaceId: string;
    stageName?: string;
    status: string;
    version: number;
    objective: string;
    problemSeverity?: string;
    title: string;
    outcomes: string[];
    healthMetrics: string[];
    strategicAlignment?: string;
    alignmentNotes?: string;
    context: Record<string, any>;
    constraints: string[];
    verification: Record<string, any>;
    externalLinks: any[];
    createdAt: string;
    updatedAt: string;
    shippedAt?: string;
    verifiedAt?: string;
    edgeCases: { id: string; scenario: string; expectedBehavior: string }[];
    evidenceIds: string[];
    relations: { targetId: string; type: string }[];
}

/** What POST /api/v1/connection/verify confirms about a key. */
export interface ConnectionVerification {
    workspaceId: string;
    /** Null when the server could not look the workspace up; the id still identifies it. */
    name: string | null;
}

/** A non-2xx API response, carrying the status so callers can tell a bad key from an outage. */
export class PathmodeApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

/** Resolved per call, not at import, so the home directory is read when the config is. */
function configPaths(): { dir: string; file: string } {
    const dir = path.join(os.homedir(), '.pathmode');
    return { dir, file: path.join(dir, 'config.json') };
}

/**
 * Load config from ~/.pathmode/config.json or environment variables.
 */
export function loadConfig(): PathmodeConfig | null {
    // Env vars take precedence
    if (process.env.PATHMODE_API_KEY) {
        return {
            apiKey: process.env.PATHMODE_API_KEY,
            apiUrl: process.env.PATHMODE_API_URL || 'https://pathmode.io',
            workspaceId: process.env.PATHMODE_WORKSPACE_ID || '',
        };
    }

    // Try config file
    const { file } = configPaths();
    if (fs.existsSync(file)) {
        try {
            const raw = fs.readFileSync(file, 'utf-8');
            return JSON.parse(raw);
        } catch {
            return null;
        }
    }

    return null;
}

/**
 * Save config to ~/.pathmode/config.json. The file holds the API key, so it is owner-only.
 */
export function saveConfig(config: PathmodeConfig): void {
    const { dir, file } = configPaths();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // writeFileSync's `mode` applies only when it creates the file. Tighten an existing
    // file BEFORE writing, so the new key never lands in a file other users can read;
    // if that fails, the key is not written at all.
    if (fs.existsSync(file)) {
        fs.chmodSync(file, 0o600);
    }
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * Pathmode API client class.
 */
export class PathmodeClient {
    private apiKey: string;
    private apiUrl: string;
    private workspaceId: string;

    constructor(config: PathmodeConfig) {
        this.apiKey = config.apiKey;
        this.apiUrl = config.apiUrl.replace(/\/$/, ''); // Strip trailing slash
        this.workspaceId = config.workspaceId;
    }

    private async fetch(path: string, options: RequestInit = {}): Promise<Response> {
        const url = `${this.apiUrl}/api/v1${path}`;
        const response = await fetch(url, {
            ...options,
            headers: {
                'Authorization': `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json',
                ...options.headers,
            },
        });

        if (!response.ok) {
            const body = await response.json().catch(() => ({ error: response.statusText }));
            throw new PathmodeApiError(response.status, `API error (${response.status}): ${body.error || response.statusText}`);
        }

        return response;
    }

    /** List intents, optionally filtered by status */
    async listIntents(status?: string): Promise<ApiIntent[]> {
        const params = status ? `?status=${status}` : '';
        const res = await this.fetch(`/intents${params}`);
        const data = await res.json();
        return data.intents;
    }

    /** Get a single intent by ID */
    async getIntent(id: string): Promise<ApiIntent> {
        const res = await this.fetch(`/intents/${id}`);
        return res.json();
    }

    /** Get formatted agent prompt for an intent */
    async getIntentPrompt(id: string, agentType = 'claude-code', mode = 'execute'): Promise<{ prompt: string; json: object }> {
        const res = await this.fetch(`/intents/${id}/prompt?agent_type=${agentType}&mode=${mode}`);
        return res.json();
    }

    /** Update intent status */
    async updateIntentStatus(id: string, status: string): Promise<any> {
        const res = await this.fetch(`/intents/${id}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
        return res.json();
    }

    /** Log an implementation note */
    async logNote(intentId: string, note: string, source = 'cli'): Promise<any> {
        const res = await this.fetch(`/intents/${intentId}/notes`, {
            method: 'POST',
            body: JSON.stringify({ note, source }),
        });
        return res.json();
    }

    /**
     * Confirm the key authenticates, without counting as usage. A data endpoint such as
     * GET /workspace authenticates as `usage`, which stamps api_keys.last_used_at and fires
     * api_call, so testing a key there counted it as an active agent connection. The verify
     * endpoint stamps verified_at instead.
     *
     * A 200 that is not the verify shape is refused rather than trusted: saving a key
     * against an unconfirmed workspace is how a wrong config gets written quietly.
     */
    async verifyConnection(): Promise<ConnectionVerification> {
        const res = await this.fetch('/connection/verify', { method: 'POST' });
        const body = await res.json().catch(() => null) as { ok?: unknown; workspaceId?: unknown; name?: unknown } | null;
        if (body?.ok !== true || typeof body.workspaceId !== 'string' || !body.workspaceId) {
            throw new Error('unexpected response from the key check');
        }
        return {
            workspaceId: body.workspaceId,
            name: typeof body.name === 'string' && body.name ? body.name : null,
        };
    }

    /** Get constitution rules */
    async getConstitution(): Promise<any> {
        const res = await this.fetch('/workspace/constitution');
        return res.json();
    }

    /** Export CLAUDE.md content */
    async exportClaudeMd(): Promise<string> {
        const res = await this.fetch('/export?format=claude-md');
        return res.text();
    }

    /** Export AGENTS.md content (same workspace context as CLAUDE.md, for Codex / Grok Build) */
    async exportAgentsMd(): Promise<string> {
        const res = await this.fetch('/export?format=agents-md');
        return res.text();
    }

    /** Export .cursorrules content */
    async exportCursorRules(intentId?: string): Promise<string> {
        const params = intentId ? `?format=cursorrules&intent_id=${intentId}` : '?format=cursorrules';
        const res = await this.fetch(`/export${params}`);
        return res.text();
    }

    /** Export intent.md content */
    async exportIntentMd(intentId?: string): Promise<string> {
        const params = intentId ? `?format=intent-md&intent_id=${intentId}` : '?format=intent-md';
        const res = await this.fetch(`/export${params}`);
        return res.text();
    }

    /** Get implementation notes for an intent */
    async getIntentNotes(intentId: string): Promise<any> {
        const res = await this.fetch(`/intents/${intentId}/notes`);
        return res.json();
    }
}
