// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireConnectLock, agentConnect, connectWait, pendingFile } from './agent-connect';
let dir: string;
let file: string;
const origin = 'https://pathmode.io';
const secret = `pm_pair_${'a'.repeat(43)}`;
const start = { deviceSecret: secret, userCode: 'BCDF-GHJK', expiresAt: new Date(Date.now()+900_000).toISOString() };
const exchange = { sessionId: 'session', workspaceId: 'workspace', workspaceName: 'Workspace', productId: 'product', productName: 'Product', apiUrl: origin, apiKey: 'pm_live_new' };
const pending = { code: 'AUTHORIZATION_PENDING' };
const fetchMock = vi.fn();
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const options = () => ({ file, origin, intentId: 'intent', existing: null, waitMs: 0 });
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(),'agent-connect-'));
    file = pendingFile(dir,dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    vi.stubGlobal('fetch',fetchMock); fetchMock.mockReset();
    vi.spyOn(console,'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); fs.rmSync(dir,{ recursive:true,force:true }); });
describe('resumable agent pairing', () => {
    it('starts once, persists only outside the repo and resumes the same code', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(file,'utf8')).deviceSecret).toBe(secret);
        fetchMock.mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(1);
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(secret));
    });
    it('sends the handoff trigger on start, and only when asked', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect({ ...options(), trigger: 'open_choice_handoff' })).rejects.toThrow('AUTHORIZATION_PENDING');
        const startBody = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/start'))![1].body);
        expect(startBody.trigger).toBe('open_choice_handoff');
        fs.rmSync(file); fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/start'))![1].body)).not.toHaveProperty('trigger');
    });
    it('starts again without the trigger when an older server refuses the field', async () => {
        fetchMock.mockResolvedValueOnce(response({ error: 'Invalid client' }, 400)).mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect({ ...options(), trigger: 'open_choice_handoff' })).rejects.toThrow('AUTHORIZATION_PENDING');
        const starts = fetchMock.mock.calls.filter(([url]) => url.endsWith('/start')).map(([, init]) => JSON.parse(init.body));
        expect(starts).toHaveLength(2);
        expect(starts[1]).not.toHaveProperty('trigger');
    });
    it('retains the candidate before a lost redemption response and recovers after expiry', async () => {
        let candidate = '';
        fetchMock.mockResolvedValueOnce(response(start)).mockImplementationOnce(async (_url, init) => {
            const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
            candidate = JSON.parse(init.body).redemptionKey;
            expect(candidate).toMatch(/^pm_live_[a-f0-9]{64}$/);
            expect(stored.redemptionKey).toBe(candidate);
            expect(fs.statSync(file).mode & 0o777).toBe(0o600);
            throw new TypeError('Lost response after commit');
        });
        await expect(agentConnect(options())).rejects.toThrow('Lost response');
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...stored, expiresAt: '2000-01-01' }));
        fetchMock.mockResolvedValueOnce(response({ ...exchange, apiKey: null, reusedCredential: true, clientGeneratedCredential: true }));
        expect((await agentConnect(options())).apiKey).toBe(candidate);
        expect(JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body).redemptionKey).toBe(candidate);
        expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(1);
        expect(JSON.parse(fs.readFileSync(file,'utf8')).exchange.apiKey).toBe(candidate);
    });
    it('preserves a pending candidate when session lookup returns a retryable failure', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response({error:'Could not check connection'},503));
        await expect(agentConnect(options())).rejects.toThrow('Could not check connection');
        const candidate = JSON.parse(fs.readFileSync(file,'utf8')).redemptionKey;
        fetchMock.mockResolvedValueOnce(response({ ...exchange, apiKey: candidate }));
        expect((await agentConnect(options())).apiKey).toBe(candidate);
        expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(1);
    });
    it('collects approval made after the previous command exited', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        fetchMock.mockResolvedValueOnce(response(exchange));
        expect(await agentConnect(options())).toEqual(exchange);
        expect(JSON.parse(fs.readFileSync(file,'utf8')).exchange.apiKey).toBe(exchange.apiKey);
    });
    it('resumes after failed upload using the exact saved key and session, even after expiry', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(exchange));
        await agentConnect(options());
        const stored = JSON.parse(fs.readFileSync(file,'utf8')); stored.expiresAt='2000-01-01'; fs.writeFileSync(file,JSON.stringify(stored));
        fetchMock.mockResolvedValueOnce(response({ ...exchange, apiKey: null, reusedCredential: true, adoptedIntentId: 'intent' }));
        expect((await agentConnect(options())).adoptedIntentId).toBe('intent');
        expect(fetchMock.mock.calls.at(-1)?.[1].headers.Authorization).toBe('Bearer pm_live_new');
        expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(1);
    });
    it('starts fresh after expiry without discarding a redeemed credential', async () => {
        fs.writeFileSync(file,JSON.stringify({ ...start, expiresAt:'2000-01-01', apiUrl:origin,intentId:'intent' }));
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(fetchMock.mock.calls[0][0]).toMatch(/start$/);
    });
    // 2026-10-02: an approval landed after the agent's run had stopped polling, so nothing
    // collected it. The rerun after expiry printed the dead code again, then failed, and only
    // the run after that started a new request.
    describe('a rerun after the request lapsed', () => {
        const fresh = { deviceSecret: `pm_pair_${'b'.repeat(43)}`, userCode: 'MNPQ-RSTV', expiresAt: new Date(Date.now()+900_000).toISOString() };
        const lapse = async () => {
            fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
            await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
            const stored = JSON.parse(fs.readFileSync(file,'utf8'));
            expect(stored.redemptionKey).toMatch(/^pm_live_/);
            fs.writeFileSync(file, JSON.stringify({ ...stored, expiresAt: '2000-01-01' }));
            vi.mocked(console.log).mockClear(); fetchMock.mockClear();
        };
        it.each([
            ['the server expires it', { code: 'EXPIRED' }, 410],
            ['the nightly cleanup already closed it', { code: 'ACCESS_DENIED' }, 403],
            ['it was purged', { code: 'INVALID_REQUEST' }, 409],
        ])('starts a new request in the same run when %s, without showing the dead code', async (_case, answer, status) => {
            await lapse();
            fetchMock.mockResolvedValueOnce(response(answer, status))
                .mockResolvedValueOnce(response(fresh)).mockResolvedValueOnce(response(pending,202));
            await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
            expect(fetchMock.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['token', 'start', 'token']);
            const printed = vi.mocked(console.log).mock.calls.flat().join('\n');
            expect(printed).not.toContain(start.userCode);
            expect(printed).toContain(fresh.userCode);
            expect(JSON.parse(fs.readFileSync(file,'utf8')).deviceSecret).toBe(fresh.deviceSecret);
        });
        it('keeps waiting on the same request when the server says it is still live', async () => {
            await lapse();
            fetchMock.mockResolvedValueOnce(response(pending,202)).mockResolvedValueOnce(response(pending,202));
            await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
            expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(0);
            expect(JSON.parse(fs.readFileSync(file,'utf8')).deviceSecret).toBe(secret);
        });
        it('keeps the request on a transient failure, so a committed redemption is not lost', async () => {
            await lapse();
            const candidate = JSON.parse(fs.readFileSync(file,'utf8')).redemptionKey;
            fetchMock.mockResolvedValueOnce(response({ error: 'Could not check connection' }, 503));
            await expect(agentConnect(options())).rejects.toThrow('Could not check connection');
            expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(0);
            expect(JSON.parse(fs.readFileSync(file,'utf8')).redemptionKey).toBe(candidate);
        });
    });
    it('deletes a denied request so the next run can start fresh', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response({ code:'ACCESS_DENIED' },403));
        await expect(agentConnect(options())).rejects.toThrow('ACCESS_DENIED'); expect(fs.existsSync(file)).toBe(false);
    });
    it.each([['KEY_CHOICE_CHANGED',409],['FORBIDDEN',403],['PRODUCT_REQUIRED',409],['INVALID_REQUEST',409]])('clears terminal %s so rerunning starts fresh', async (code,status) => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response({code},Number(status)));
        await expect(agentConnect(options())).rejects.toThrow(String(code)); expect(fs.existsSync(file)).toBe(false);
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/start'))).toHaveLength(2);
    });
    it('preserves a collected credential on a transient server failure', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(exchange));
        await agentConnect(options());
        fetchMock.mockResolvedValueOnce(response({error:'Temporary failure'},503));
        await expect(agentConnect(options())).rejects.toThrow('Temporary failure');
        expect(JSON.parse(fs.readFileSync(file,'utf8')).exchange.apiKey).toBe(exchange.apiKey);
    });
    it('retires an older completed receipt when the folder gets another intent', async () => {
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(exchange));
        await agentConnect(options());
        fetchMock.mockResolvedValueOnce(response({...exchange,adoptedIntentId:'intent'}))
            .mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response(pending,202));
        await expect(agentConnect({...options(),intentId:'new-intent'})).rejects.toThrow('AUTHORIZATION_PENDING');
        expect(JSON.parse(fs.readFileSync(file,'utf8')).intentId).toBe('new-intent');
    });
    it('bounds waiting and handles SLOW_DOWN', async () => {
        expect(connectWait([])).toBe(100_000); expect(() => connectWait(['--wait=Infinity'])).toThrow();
        fetchMock.mockResolvedValueOnce(response(start)).mockResolvedValueOnce(response({ code:'SLOW_DOWN' },429));
        await expect(agentConnect(options())).rejects.toThrow('AUTHORIZATION_PENDING');
    });
    it('does not send a held secret to another API origin', async () => {
        fs.writeFileSync(file,JSON.stringify({ ...start,apiUrl:'https://other.test',intentId:'intent' }));
        await expect(agentConnect(options())).rejects.toThrow('another API origin'); expect(fetchMock).not.toHaveBeenCalled();
    });
    it('different repos have separate pending files', () => {
        fs.mkdirSync(path.join(dir,'second')); expect(pendingFile(path.join(dir,'second'),dir)).not.toBe(file);
    });
    it('serializes two real processes in one repo and releases after exit', async () => {
        const source = path.resolve('packages/mcp-server/src/agent-connect.ts');
        // The package is CommonJS, so the child requires the source the same way. An ESM named
        // import of tsx-compiled CommonJS depends on Node's export detection: it passes on Node 24+
        // and fails on CI's Node 22 with "does not provide an export named".
        const code = `const { acquireConnectLock } = require(${JSON.stringify(source)}); const release=acquireConnectLock(${JSON.stringify(file)}); console.log('locked'); process.stdin.once('data',()=>{release();process.exit(0)});`;
        const child = spawn(process.execPath,['--import','tsx','-e',code],{stdio:['pipe','pipe','pipe']});
        try {
            const errorChunks: string[] = []; child.stderr.on('data',chunk => errorChunks.push(String(chunk)));
            const event = await Promise.race([once(child.stdout,'data').then(()=>'locked'),once(child,'exit').then(()=>errorChunks.join(''))]);
            expect(event).toBe('locked');
            expect(() => acquireConnectLock(file)).toThrow('ANOTHER_ADOPT_WAITING');
            child.stdin.write('release'); await once(child,'exit');
            const release = acquireConnectLock(file); release(); expect(fs.existsSync(file+'.lock')).toBe(false);
        } finally { child.kill(); }
    },30_000);
});
