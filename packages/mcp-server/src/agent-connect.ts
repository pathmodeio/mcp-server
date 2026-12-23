import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import type { PathmodeConfig } from './api-client';
import type { ExchangeResult } from './adopt';
import { clientHeaders } from './client-identity';

export type ConnectTrigger = 'open_choice_handoff';

interface Pending {
    deviceSecret: string; userCode: string; expiresAt: string; apiUrl: string;
    exchange?: ExchangeResult;
    redemptionKey?: string;
    intentId: string;
    canonicalIntentId?: string;
}
export function pendingFile(repoRoot: string, home = os.homedir()) {
    const id = crypto.createHash('sha256').update(fs.realpathSync(repoRoot)).digest('hex');
    return path.join(home, '.pathmode', 'pending', `${id}.json`);
}
function readPending(file: string): Pending | null {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Pending; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new Error('Cannot read the pending connection. Restore or remove the damaged pending file before retrying.');
    }
}
function savePending(file: string, value: Pending) {
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
}
export function recordPendingIdentity(file: string, canonicalIntentId: string) {
    const pending = readPending(file);
    if (!pending?.exchange) throw new Error('The connection receipt is missing.');
    savePending(file, { ...pending, canonicalIntentId });
}
export function acquireConnectLock(file: string): () => void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = `${file}.lock`;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = fs.openSync(lock, 'wx', 0o600);
            const owner = { pid: process.pid, nonce: crypto.randomBytes(16).toString('hex') };
            fs.writeFileSync(fd, JSON.stringify(owner)); fs.closeSync(fd);
            return () => {
                try {
                    if (JSON.parse(fs.readFileSync(lock, 'utf8')).nonce === owner.nonce) fs.unlinkSync(lock);
                } catch { /* already released */ }
            };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            let owner: { pid: number };
            try { owner = JSON.parse(fs.readFileSync(lock, 'utf8')); }
            catch { throw new Error('ANOTHER_ADOPT_WAITING: another adopt is starting. Retry shortly.'); }
            try { process.kill(owner.pid, 0); }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code === 'ESRCH') { fs.unlinkSync(lock); continue; }
            }
            const pending = readPending(file);
            if (pending) printApproval(pending);
            throw new Error('ANOTHER_ADOPT_WAITING: another adopt is already waiting in this repository.');
        }
    }
    throw new Error('ANOTHER_ADOPT_WAITING: retry shortly.');
}
function printApproval(pending: Pending) {
    console.log(`Open ${pending.apiUrl}/onboarding/repo?user_code=${pending.userCode}`);
    console.log(`Approve code ${pending.userCode}. Check that the browser shows this same code.`);
}
export function connectWait(argv: string[]) {
    const raw = argv.find(arg => arg.startsWith('--wait='))?.slice(7) ?? '100';
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 900) throw new Error('--wait must be between 0 and 900 seconds.');
    return value * 1000;
}
async function post(origin: string, action: string, body: unknown, apiKey?: string, timeout = 10_000) {
    const response = await fetch(`${origin}/api/v1/onboarding/repo/connect/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...clientHeaders(), ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, timeout)),
    });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { response, data };
}
type TokenCheck = { exchange: ExchangeResult } | { status: number; code: unknown; error: unknown };
/** One token poll: the collected connection, or the server's answer when there is none yet. */
async function checkToken(origin: string, pending: Pending, existing: PathmodeConfig | null, timeout = 10_000): Promise<TokenCheck> {
    const key = pending.exchange?.apiKey || existing?.apiKey;
    const redemptionKey = pending.exchange?.apiKey || pending.redemptionKey;
    const { response, data } = await post(origin, 'token', { deviceSecret: pending.deviceSecret, redemptionKey, ...(pending.exchange ? { sessionId: pending.exchange.sessionId } : {}) }, key, timeout);
    if (response.ok && typeof data.sessionId === 'string' && typeof data.workspaceId === 'string'
        && typeof data.productId === 'string' && (typeof data.apiKey === 'string' || data.reusedCredential && (data.clientGeneratedCredential ? redemptionKey : key))) {
        if (data.apiUrl !== origin) throw new Error('Connection returned an unexpected API origin.');
        return { exchange: { ...data, apiKey: data.apiKey || (data.clientGeneratedCredential ? redemptionKey : key) } as unknown as ExchangeResult };
    }
    return { status: response.status, code: data.code, error: data.error };
}
/** Caller holds the lock until upload and completion finish, not merely until redemption. */
export async function agentConnect(options: {
    file: string; intentId: string; origin: string; existing: PathmodeConfig | null; waitMs: number;
    /** Why the agent is connecting, recorded on repo_connect_started. Only the open-choice handoff sets it. */
    trigger?: ConnectTrigger;
}): Promise<ExchangeResult> {
    const { file, origin, intentId, existing } = options;
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
        throw new Error('Use an HTTPS API origin (or localhost for development).');
    }
    let pending = readPending(file);
    if (pending && pending.apiUrl !== origin)
        throw new Error('The pending connection belongs to another API origin. Finish that request before starting another.');
    if (pending && pending.intentId !== intentId && pending.canonicalIntentId !== intentId) {
        // Clean up receipts left by older versions, but never discard an unfinished
        // upload merely because the local file has been replaced.
        if (pending.exchange) {
            const { response, data } = await post(origin, 'token', {
                deviceSecret: pending.deviceSecret, redemptionKey: pending.exchange?.apiKey || pending.redemptionKey,
                ...(pending.exchange ? { sessionId: pending.exchange.sessionId } : {}),
            }, pending.exchange?.apiKey || existing?.apiKey);
            if ((response.ok && data.adoptedIntentId) || [401, 403, 410].includes(response.status)) {
                fs.unlinkSync(file); pending = null;
            }
        } else if (!pending.redemptionKey && Date.parse(pending.expiresAt) <= Date.now()) {
            fs.unlinkSync(file); pending = null;
        }
        if (pending) throw new Error(`An unfinished connection belongs to another intent. Restore that intent to finish it, or remove ${file} to abandon local recovery state.`);
    }
    // A lapsed request can no longer be approved, so its code must not be shown again. Check it
    // once, silently, before replacing it: a redemption that committed just before expiry is
    // still collectable with the saved key, and a slow local clock can make a live request look
    // lapsed. Only a definitive answer replaces it; a transient failure keeps it for the next run.
    if (pending && !pending.exchange && Date.parse(pending.expiresAt) <= Date.now()) {
        const result = pending.redemptionKey ? await checkToken(origin, pending, existing) : null;
        if (result && 'exchange' in result) {
            savePending(file, { ...pending, exchange: result.exchange });
            return result.exchange;
        }
        const live = result?.code === 'AUTHORIZATION_PENDING' || result?.code === 'SLOW_DOWN';
        if (result && !live && (result.status >= 500 || result.status === 429))
            throw new Error(`${String(result.code || 'CONNECT_FAILED')}: ${String(result.error || 'Could not check the previous request. Run adopt again.')}`);
        if (!live) {
            fs.unlinkSync(file); pending = null;
            console.log('The previous approval request expired. Starting a new one.');
        }
    }
    if (!pending) {
        const start = { client: 'mcp-server', clientVersion: require('../package.json').version };
        let { response, data } = await post(origin, 'start', { ...start, ...(options.trigger ? { trigger: options.trigger } : {}) }, existing?.apiKey);
        // A server older than the trigger field refuses the whole body (strict schema). The
        // connection matters more than its attribution, so start it again without the field.
        if (options.trigger && response.status === 400) ({ response, data } = await post(origin, 'start', start, existing?.apiKey));
        if (!response.ok || typeof data.deviceSecret !== 'string' || !/^pm_pair_[\w-]{43}$/.test(data.deviceSecret)
            || typeof data.userCode !== 'string' || !/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/.test(data.userCode)
            || typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt)))
            throw new Error(typeof data.error === 'string' ? data.error : 'Could not start repository connection.');
        pending = { deviceSecret: data.deviceSecret, userCode: data.userCode, expiresAt: data.expiresAt, apiUrl: origin, intentId };
        savePending(file, pending);
    }
    // Persist before the server can commit: a lost response must not lose the key.
    if (!pending.redemptionKey && !pending.exchange) {
        pending = { ...pending, redemptionKey: `pm_live_${crypto.randomBytes(32).toString('hex')}` };
        savePending(file, pending);
    }
    printApproval(pending);
    const deadline = Date.now() + options.waitMs;
    let interval = 5_000;
    // Always do the first poll, even with --wait=0, so a completed approval can be collected.
    do {
        const result = await checkToken(origin, pending, existing,
            options.waitMs ? Math.min(10_000, Math.max(1, deadline - Date.now())) : 10_000);
        if ('exchange' in result) {
            // Save the credential before writing any repo files or uploading content.
            savePending(file, { ...pending, exchange: result.exchange });
            return result.exchange;
        }
        const { status, code } = result;
        // Keep transport/5xx failures recoverable. Definitive client errors end this attempt.
        if (status >= 400 && status < 500 && status !== 429) fs.unlinkSync(file);
        if (code !== 'AUTHORIZATION_PENDING' && code !== 'SLOW_DOWN')
            throw new Error(`${String(code || 'CONNECT_FAILED')}: ${String(result.error || 'Connection failed. Run adopt again.')}`);
        if (code === 'SLOW_DOWN') interval = Math.min(30_000, interval + 5_000);
        if (Date.now() + interval >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, interval));
    } while (Date.now() < deadline);
    throw new Error('AUTHORIZATION_PENDING: still waiting. Approve in your browser, then run the same adopt command again.');
}
