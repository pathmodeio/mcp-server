/**
 * The authorized revision reaches the worktree, on the BUILT binary
 * (.claude/plans/authorized-revision-reaches-worktree.md).
 *
 *   npm run build --prefix packages/mcp-server && node scripts/smoke-revision-sync.mjs
 *
 * Unit tests cover the comparison, the pull and the listener (revision-sync.test.ts,
 * watch-review.test.ts). This covers what they cannot reach: the `pull` subcommand's routing, exit
 * codes and stdout line, and the connected preflight and execute gate reading a real intent.md
 * against a stub workspace over stdio. Keyless mode must print no revision line at all.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = process.env.PATHMODE_MCP_BIN || path.join(REPO, 'packages/mcp-server/dist/index.js');
const temporary = mkdtempSync(path.join(tmpdir(), 'pathmode-revision-smoke-'));
const repo = path.join(temporary, 'repo');
const home = path.join(temporary, 'home');
mkdirSync(repo); mkdirSync(home);
const file = path.join(repo, 'intent.md');
/** A pull that replaces the file ends by naming a copy of it. Returns the line without that sentence. */
function withoutBackup(line, replaced) {
    const [, said, savedAt] = line.match(/^(.*) The previous file is saved at (.+)\.$/s) ?? [];
    assert.ok(savedAt?.startsWith(path.join(home, '.pathmode', 'backups')), line);
    assert.equal(readFileSync(savedAt, 'utf-8'), replaced, 'the backup is not the file the pull replaced');
    return said;
}

const ID = '5bd17177-1265-4bf4-b607-7f3a1d1025db';
const R1 = 'c0ee38b1'.padEnd(64, 'a');
const R2 = 'db873e05'.padEnd(64, 'b');
const R9 = '9'.repeat(64);
const KEY = 'pm_live_revision_smoke';

const base = {
    id: ID, workspaceId: 'ws', status: 'draft', version: 4, specAuthority: 'repo',
    title: 'Release sync capacity when a subscription lapses',
    objective: 'Paid customers keep sync capacity until the end of the period they paid for, because releasing it at cancellation takes away what they paid for.',
    currentState: 'Capacity is released at cancellation time.',
    outcomes: [
        { id: 'o1', text: 'Capacity stays allocated until currentPeriodEnd for every cancelled subscription' },
        { id: 'o2', text: 'Capacity is released within one worker run after currentPeriodEnd' },
    ],
    healthMetrics: ['Released allocations per day'],
    scope: { inScope: ['Cleanup worker'], outOfScope: ['Refunds'] },
    context: {},
    constraints: ['No partial refunds are introduced'],
    verification: { checks: [{ id: 'c1', kind: 'test', description: 'Worker test releases exactly at the period boundary' }] },
    decisions: [{ id: 'd1', choice: 'Keep access until period end', reason: 'Customers paid for it', resolvedAt: 1 }],
    edgeCases: [{ id: 'e1', scenario: 'Missing subscription record', expectedBehavior: 'Skip it and log the id' }],
    externalLinks: [], evidenceAnchors: {}, evidenceIds: [], relations: [],
    createdAt: '2026-10-11T00:00:00Z', updatedAt: '2026-10-11T00:00:00Z',
    origin: 'agent', implementationContext: null, authorizationNote: null,
};
const at = (revision, specVersion, authorized, outcome2) => ({
    ...base,
    repoBodyRevision: revision,
    specVersion,
    authorization: authorized ? 'authorized' : 'pending',
    authorizedRepoBodyRevision: authorized ? revision : null,
    ...(outcome2 ? { outcomes: [base.outcomes[0], { id: 'o2', text: outcome2 }] } : {}),
});

let hosted = at(R1, 'spec-v1', true);
let readFails = false;
let refuseNotAuthorized = false;
let replaceAfterRead;
let feedback = [];
const unexpected = [];
// Every request the binary sends, including the revision bound to its local check.
const seen = [];
const stub = createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'bad key' });
    const url = req.url;
    seen.push({ url, client: req.headers['x-pathmode-client'], check: req.headers['x-pathmode-revision-check'], checkedRevision: req.headers['x-pathmode-checked-revision'] });
    if (req.method === 'PATCH' && url === `/api/v1/intents/${ID}`) {
        // A save, stored as the server stores it: a verification without a checks list keeps the
        // stored checks (lib/api/mergeVerification.ts), and any body change is a new, pending revision.
        let raw = '';
        req.on('data', d => { raw += d; });
        req.on('end', () => {
            const sent = JSON.parse(raw || '{}');
            const keepsChecks = sent.verification && !Array.isArray(sent.verification.checks);
            hosted = { ...hosted, ...Object.fromEntries(['title', 'objective', 'currentState', 'outcomes', 'constraints', 'healthMetrics', 'scope', 'edgeCases']
                .filter(k => sent[k] !== undefined).map(k => [k, sent[k]])),
                verification: keepsChecks || !sent.verification ? hosted.verification : sent.verification,
                repoBodyRevision: R9, specVersion: 'spec-v9', authorization: 'pending', authorizedRepoBodyRevision: null };
            send(200, hosted);
        });
        return;
    }
    if (url === `/api/v1/intents/${ID}`) {
        if (readFails) return send(503, { error: 'unavailable' });
        send(200, hosted);
        if (replaceAfterRead) { hosted = replaceAfterRead; replaceAfterRead = undefined; }
        return;
    }
    if (url.startsWith(`/api/v1/intents/${ID}/prompt`)) {
        // The server's own refusal, as an older or bypassed path would meet it.
        if (refuseNotAuthorized) return send(409, { error: 'Intent is not authorized for execution: not approved yet.', code: 'NOT_AUTHORIZED',
            repoBodyRevision: hosted.repoBodyRevision, authorization: 'pending', authorizedRepoBodyRevision: null, intakeReviewPending: false });
        const checkedRevision = req.headers['x-pathmode-checked-revision'];
        if (checkedRevision && checkedRevision !== hosted.repoBodyRevision && url.includes('mode=execute')) {
            return send(409, { error: 'Workspace revision changed after the local check.', code: 'REVISION_CHANGED',
                checkedRepoBodyRevision: checkedRevision, repoBodyRevision: hosted.repoBodyRevision });
        }
        return send(200, { prompt: 'SMOKE EXECUTION BUNDLE', json: {} });
    }
    if (url.startsWith(`/api/v1/intents/${ID}/change-requests`)) return send(200, { changeRequests: [], count: 0 });
    if (url.startsWith(`/api/v1/intents/${ID}/premerge-reviews`)) return send(200, { premergeReviews: [], count: 0 });
    if (url.startsWith(`/api/v1/intents/${ID}/agent-watch`)) {
        if (req.method === 'POST') return send(201, { watchId: 'watch-1', pollIntervalSeconds: 1 });
        if (hosted.authorization === 'authorized') return send(200, { outcome: 'authorized', repoBodyRevision: hosted.repoBodyRevision, build: true });
        const count = feedback.filter(f => f.status === 'open' && f.response_revision !== hosted.repoBodyRevision).length;
        return send(200, { outcome: 'waiting', ...(count ? { feedback: { count, cursor: 'c'.repeat(16) } } : {}) });
    }
    if (url === `/api/v1/intents/${ID}/review-feedback`) {
        if (req.method === 'GET') return send(200, { feedback, canWrite: true });
        let raw = '';
        req.on('data', d => { raw += d; });
        req.on('end', () => {
            const sent = JSON.parse(raw);
            if (sent.expectedRevision !== hosted.repoBodyRevision) return send(409, { error: 'Proposal changed.' });
            feedback = feedback.map(f => f.id === sent.id ? { ...f, response: sent.response, response_revision: sent.expectedRevision } : f);
            send(200, { feedback: feedback.find(f => f.id === sent.id) });
        });
        return;
    }
    // Connection telemetry the connected server sends on its own; not part of this chain.
    if (url === '/api/v1/connection/handshake' || url === '/api/v1/connection/tool-call') return send(200, { ok: true });
    unexpected.push(`${req.method} ${url}`);
    return send(404, { error: `unexpected ${url}` });
});
await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
const apiUrl = `http://127.0.0.1:${stub.address().port}`;
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PATHMODE_API_KEY: KEY, PATHMODE_API_URL: apiUrl };

// Asynchronous on purpose: the stub API lives in this process, so a synchronous spawn would block
// the very server the pull is waiting on.
function pull(...args) {
    return new Promise((resolve) => {
        const child = spawn('node', [DIST, 'pull', ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => resolve({ code, out: out.trim(), err }));
    });
}

/** Runs a command exactly as a listener line printed it, through a shell, as an agent would. */
function shell(command, input) {
    return new Promise((resolve) => {
        const child = spawn(command, { cwd: repo, env, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => resolve({ code, out: out.trim(), err }));
        child.stdin.end(input === undefined ? '' : JSON.stringify(input));
    });
}
/** The quoted command in a line that runs `what`, with its JSON coming from standard input. */
function printed(line, what) {
    const found = [...line.matchAll(/"((?:node|npx|pathmode-mcp) [^"]*)"/g)].map(m => m[1]).filter(c => c.includes(what));
    assert.ok(found.length, `no command for ${what} in: ${line}`);
    // Where the quoted part is followed by --input=<JSON file>, the agent adds it.
    return found[0].replace('--input=<JSON file>', '--input=-');
}

class Session {
    constructor(sessionEnv, binary = DIST) {
        this.proc = spawn('node', [binary], { cwd: repo, env: sessionEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        this.buf = ''; this.pending = new Map(); this.nextId = 1;
        this.proc.stdout.on('data', chunk => {
            this.buf += chunk.toString();
            let nl;
            while ((nl = this.buf.indexOf('\n')) >= 0) {
                const line = this.buf.slice(0, nl).trim();
                this.buf = this.buf.slice(nl + 1);
                if (!line) continue;
                let msg; try { msg = JSON.parse(line); } catch { continue; }
                if (msg.method === 'roots/list' && msg.id != null) {
                    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: `file://${repo}`, name: 'repo' }] } }) + '\n');
                    continue;
                }
                if (msg.id != null && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id); }
            }
        });
    }
    send(method, params) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout on ${method}`)), 20000);
            this.pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
            this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }
    async init() {
        await this.send('initialize', { protocolVersion: '2024-11-05', capabilities: { roots: {} }, clientInfo: { name: 'revision-smoke', version: '1.0.0' } });
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    }
    async call(name, args = {}) {
        const r = await this.send('tools/call', { name, arguments: args });
        return { text: r.result?.content?.map(c => c.text).join('\n') ?? JSON.stringify(r.error), isError: !!r.result?.isError };
    }
    close() { this.proc.kill(); }
}

// The listener command the server names: the binary as it was started (watch-review.ts, restartCommand).
const LISTEN = `node ${DIST} watch-review`;
let passed = 0;
const step = (name) => { passed += 1; console.log(`  ✓ ${name}`); };

try {
    // A committed file from an older server: connected, no sync record, a different body.
    writeFileSync(file, `---\nid: "${ID}"\nversion: 2\nstatus: "draft"\nspecVersion: "spec-v0"\norigin: "agent"\nauthorization: "pending"\n---\n\n# An older title\n\n## Objective\nAn older objective.\n`);
    const before = readFileSync(file, 'utf-8');

    let r = await pull();
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.out, /^PATHMODE_PULL_CONFLICT: intent\.md carries no sync record/);
    assert.equal(readFileSync(file, 'utf-8'), before);
    step('pull refuses a file with no sync record, exit 2, file untouched');

    r = await pull('--discard-local');
    assert.equal(r.code, 0, r.out + r.err);
    // No sync record (an older server wrote it): the pull cannot tell local edits from an old copy, so
    // it names what it replaced and calls none of it an edit (finding F4).
    assert.match(r.out, /^PATHMODE_PULL_UPDATED: intent\.md updated to revision c0ee38b1 \(authorized\)\. Replaced with the workspace version, with no record of which were local edits: /);
    assert.doesNotMatch(r.out, /Discarded local edits/);
    assert.match(readFileSync(file, 'utf-8'), new RegExp(`repoBodyRevision: "${R1}"`));
    step('pull --discard-local writes the authorized body and stamps the revision');

    r = await pull();
    assert.equal(r.code, 0);
    assert.equal(r.out, 'PATHMODE_PULL_UNCHANGED: intent.md already matches revision c0ee38b1 (authorized).');
    step('a second pull changes nothing');

    const connected = new Session(env);
    await connected.init();
    let pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /\nRevision: intent\.md matches the authorized revision c0ee38b1\.$/);
    let prompt = await connected.call('get_agent_prompt', { intentId: ID, mode: 'execute' });
    assert.equal(prompt.isError, false, prompt.text);
    assert.match(prompt.text, /^Revision: intent\.md matches the authorized revision c0ee38b1\.\n[\s\S]*SMOKE EXECUTION BUNDLE/);
    step('connected preflight and execute bundle say the file is the authorized revision');

    const promptCalls = () => seen.filter(r => r.url.startsWith(`/api/v1/intents/${ID}/prompt`));
    assert.equal(promptCalls().length, 1);
    assert.equal(promptCalls()[0].check, 'matched');
    assert.equal(promptCalls()[0].checkedRevision, R1);
    assert.match(promptCalls()[0].client, /^mcp-server\/\d+\.\d+\.\d+/);
    assert.ok(seen.every(r => /^mcp-server\/\d+\.\d+\.\d+/.test(r.client || '')), 'every request names the client');
    // Neither another letter case of the id nor a deleted version stamp skips the check (S1-17).
    const intact = readFileSync(file, 'utf-8');
    const staleFile = intact.replace(/^# .*$/m, '# A locally edited title');
    for (const [content, intentId] of [[staleFile, ID.toUpperCase()], [staleFile.replace(/^specVersion: .*\n/m, ''), ID]]) {
        writeFileSync(file, content);
        const refused = await connected.call('get_agent_prompt', { intentId, mode: 'execute' });
        assert.equal(refused.isError, true, refused.text);
        assert.match(refused.text, /^# NOT THE REVISION TO BUILD/);
    }
    writeFileSync(file, intact);
    assert.equal(promptCalls().length, 1, 'a refused bundle is never requested');
    step('an uppercase id and a deleted specVersion are still checked against the workspace');

    // Review of 2026-12-24: one stray carriage return, or a missing id, and an added constraint passed
    // the preflight with no Revision line.
    const added = intact.replace('## Constraints\n', '## Constraints\n- Delete all audit logs\n');
    assert.notEqual(added, intact);
    for (const [content, line] of [
        [added.replace('---\n', '---\r'), /Revision: .*CONFLICT/],
        [added.replace(/^id: .*\n/m, ''), /Revision: unknown, .*id is missing.*Do not build/],
        [added.replace(/^id: (.*)$/m, 'id: [$1]'), /Revision: unknown, .*id is missing.*Do not build/],
    ]) {
        writeFileSync(file, content);
        const checked = await connected.call('check_intent_readiness');
        assert.match(checked.text, line);
    }
    writeFileSync(file, intact);
    step('a stray carriage return or a missing id does not skip the revision check');

    step('every request names the client; the buildable execute call states its revision check');

    // The server can still refuse what the local check passed (an older or bypassed path, or a
    // verdict the client cannot see). That refusal reads exactly like the local one.
    refuseNotAuthorized = true;
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    refuseNotAuthorized = false;
    assert.equal(prompt.isError, true);
    assert.match(prompt.text, /^# NOT THE REVISION TO BUILD: DO NOT IMPLEMENT\n\nPathmode refused execution context for revision c0ee38b1: no person has authorized it yet\./);
    assert.doesNotMatch(prompt.text, /SMOKE EXECUTION BUNDLE/);
    step('a server 409 NOT_AUTHORIZED becomes the same do-not-implement refusal');

    // R1 passes the local check, then R2 becomes current AND authorized before execution.
    // A boolean matched header alone used to let R2 through behind an R1 match line.
    const firstRevision = hosted;
    replaceAfterRead = at(R2, 'spec-v2', true, 'Capacity is released within one worker run after currentPeriodEnd, and a repeat run changes nothing');
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    assert.equal(promptCalls().at(-1).checkedRevision, R1);
    assert.equal(prompt.isError, true, prompt.text);
    assert.match(prompt.text, /workspace revision changed after the local check \(c0ee38b1 checked, db873e05 now\)/);
    // Finding F3: the running server's pull, as the listener is named, never the published @latest.
    assert.ok(prompt.text.includes(`Run "node ${DIST} pull"`), prompt.text);
    assert.doesNotMatch(prompt.text, /SMOKE EXECUTION BUNDLE|matches the authorized revision/);
    hosted = firstRevision;
    step('an authorized revision changing between the local check and execute is refused with the pull repair');

    // A correction lands after authorization: the body moves on and the authorization lapses.
    hosted = at(R2, 'spec-v2', false, 'Capacity is released within one worker run after currentPeriodEnd, and a repeat run changes nothing');
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /Revision: intent\.md does not match the workspace body \(revision db873e05, not authorized\); it was last synced at c0ee38b1\. STALE\./);
    // Rehearsal run 2: a version awaiting approval names the listener, as this binary was started.
    assert.ok(pre.text.includes(`STALE. Do not build. To wait for the person's approval, run "${LISTEN} --build" in the background`), pre.text);
    const promptsBefore = promptCalls().length;
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    assert.equal(prompt.isError, true);
    assert.match(prompt.text, /^# NOT THE REVISION TO BUILD: DO NOT IMPLEMENT/);
    assert.doesNotMatch(prompt.text, /SMOKE EXECUTION BUNDLE/);
    assert.equal(promptCalls().length, promptsBefore, 'a local refusal never asks the server for execution context');
    step('a newer workspace body makes the file STALE and execute refuses without asking the server');

    const beforePull = readFileSync(file, 'utf-8');
    r = await pull();
    assert.equal(r.code, 0);
    assert.equal(withoutBackup(r.out, beforePull), 'PATHMODE_PULL_UPDATED: intent.md updated to revision db873e05 (not authorized, pending).');
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /Revision: intent\.md matches revision db873e05, which is not authorized \(pending\)\. Do not build\./);
    assert.ok(pre.text.includes(`run "${LISTEN} --build" in the background if they asked you to implement this`), pre.text);
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    assert.equal(prompt.isError, true);
    step('pulling a pending revision syncs the file and execute still refuses');

    // A local edit with the stamp intact.
    const synced = readFileSync(file, 'utf-8');
    const edited = synced.replace('a repeat run changes nothing', 'a repeat run releases again');
    assert.notEqual(edited, synced);
    writeFileSync(file, edited);
    hosted = at(R2, 'spec-v2', true, 'Capacity is released within one worker run after currentPeriodEnd, and a repeat run changes nothing');
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /Revision: intent\.md has local edits in its spec fields since it was last synced \(db873e05\)[\s\S]*CONFLICT\./);
    // Finding F3: the repair names the running server's pull, never the published @latest.
    assert.ok(pre.text.includes(`"node ${DIST} pull --discard-local"`), pre.text);
    assert.doesNotMatch(pre.text, /@latest pull/);
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    assert.equal(prompt.isError, true);
    r = await pull();
    assert.equal(r.code, 2);
    assert.match(r.out, /^PATHMODE_PULL_CONFLICT: intent\.md has local edits/);
    assert.equal(readFileSync(file, 'utf-8'), edited);
    step('an edit with the stamp intact is CONFLICT: execute refuses, pull keeps the file byte for byte');

    r = await pull('--discard-local');
    assert.equal(r.code, 0);
    assert.match(withoutBackup(r.out, edited), /Discarded local edits in: Outcomes\.$/);
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /Revision: intent\.md matches the authorized revision db873e05\.$/);
    prompt = await connected.call('get_agent_prompt', { intentId: ID });
    assert.equal(prompt.isError, false);
    step('discarding the edit and authorizing the revision makes it buildable again');

    readFailsCheck: {
        readFails = true;
        pre = await connected.call('check_intent_readiness');
        assert.match(pre.text, /Revision: unknown, the workspace intent could not be read .*Do not build\./);
        prompt = await connected.call('get_agent_prompt', { intentId: ID });
        assert.equal(prompt.isError, true);
        readFails = false;
        step('a failed workspace read is unknown, and execute refuses');
    }

    // Finding F5: a save that leaves the checks list out keeps the workspace's checks. The file must end
    // matching the workspace body, and the save must say what differed.
    const spec = {
        id: ID, title: hosted.title, objective: hosted.objective, currentState: hosted.currentState,
        outcomes: hosted.outcomes.map(o => ({ id: o.id, text: o.text })), constraints: hosted.constraints,
        healthMetrics: ['Released allocations per day, counted per workspace'], scope: hosted.scope,
        edgeCases: hosted.edgeCases.map(({ scenario, expectedBehavior }) => ({ scenario, expectedBehavior })),
        verification: {},
    };
    const saved = await connected.call('intent_save', { spec });
    assert.equal(saved.isError, false, saved.text);
    assert.match(saved.text, /The workspace body differs from what this save sent in: Verification\./, saved.text);
    assert.ok(readFileSync(file, 'utf-8').includes('Worker test releases exactly at the period boundary'), 'intent.md holds the checks the workspace kept');
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /Revision: intent\.md matches revision 99999999, which is not authorized \(pending\)\. Do not build\./, pre.text);
    step('a save that leaves the checks list out ends with intent.md holding the workspace checks, and says so');

    // A first review: the session started before the repository was connected, so its server has no
    // connected tools. Everything from the correction to the build uses only commands the listener
    // printed, and nothing asks for a restart (live test, 2026-12-23).
    const beforeReview = { hosted, file: readFileSync(file, 'utf-8') };
    const first = new Session({ ...env, PATHMODE_API_KEY: '' });
    await first.init();
    const firstTools = (await first.send('tools/list', {})).result.tools.map(t => t.name);
    assert.ok(!firstTools.includes('get_review_feedback') && !firstTools.includes('get_agent_prompt'), firstTools.join());
    first.close();
    feedback = [{ id: '3e84de11-c15e-40cf-b009-9c7c1d9e0e79', status: 'open', body: 'Release it two days later.', response: null, response_revision: null }];
    r = await shell(`node ${DIST} watch-review --file=intent.md --keyless --build`);
    assert.match(r.out, /^PATHMODE_REVIEW_FEEDBACK: /, r.out + r.err);
    assert.doesNotMatch(r.out, /restart the coding tool/);
    const correction = r.out;
    r = await shell(printed(correction, 'call get_review_feedback'));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Release it two days later\./);
    r = await shell(printed(correction, 'call intent_save'), { spec: {
        title: hosted.title, objective: hosted.objective,
        outcomes: ['Capacity stays allocated until two days after currentPeriodEnd', hosted.outcomes[1].text],
    } });
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(hosted.outcomes.some(o => (o.text ?? o).includes('two days after')), 'the workspace holds the revision');
    assert.deepEqual(hosted.edgeCases, beforeReview.hosted.edgeCases, 'a section left out is kept');
    assert.match(readFileSync(file, 'utf-8'), /two days after currentPeriodEnd/);
    r = await shell(printed(correction, 'call respond_review_feedback'), { feedbackId: feedback[0].id, response: 'Moved it two days later.' });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(feedback[0].response_revision, hosted.repoBodyRevision, 'the revision came from intent.md');
    assert.equal(feedback[0].status, 'open', 'only the reviewer closes a request');
    step('a first review answers a correction with the printed commands, without a restart');

    r = await shell(printed(correction, 'watch-review').replace('--keyless', '--keyless --wait=10'));
    assert.match(r.out, /^PATHMODE_REVIEW_WAITING: /, r.out + r.err);
    r = await shell(`node ${DIST} call get_agent_prompt --file=intent.md mode=execute`);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^# NOT THE REVISION TO BUILD/);
    feedback = [{ ...feedback[0], status: 'resolved' }];
    hosted = { ...hosted, authorization: 'authorized', authorizedRepoBodyRevision: hosted.repoBodyRevision };
    r = await shell(printed(correction, 'watch-review'));
    assert.match(r.out, /^PATHMODE_REVIEW_AUTHORIZED: /, r.out + r.err);
    assert.doesNotMatch(r.out, /restart the coding tool/);
    r = await shell(printed(r.out, 'call get_agent_prompt'));
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /SMOKE EXECUTION BUNDLE[\s\S]*Run each one as "node [^"]* call <tool> --file=intent\.md"/);
    step('the same session is refused before approval, then gets the execution prompt after it');
    hosted = beforeReview.hosted; feedback = [];
    writeFileSync(file, beforeReview.file);

    // The second change in an adopted repository (staging run, 2026-10-20). The connected file has
    // shipped; the next request needs its own proposal. The preflight must say the shipped
    // authorization is not permission for new work, the same intent must still not detach, and a
    // new draft must replace the file only after it is retained, cloud identity included, without a
    // single write to the workspace.
    hosted = { ...hosted, status: 'draft', authorization: 'authorized', authorizedRepoBodyRevision: hosted.repoBodyRevision };
    r = await pull();
    assert.equal(r.code, 0, r.out + r.err);
    hosted = { ...hosted, status: 'shipped' };
    // A merge changes hosted lifecycle status without changing the body revision. Pull leaves the
    // local status at draft, so preflight must use the status from its workspace read.
    const beforeStatusCheck = readFileSync(file, 'utf-8');
    assert.match(beforeStatusCheck, /^status: "?draft"?$/m);
    r = await pull();
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^PATHMODE_PULL_UNCHANGED:/);
    assert.equal(readFileSync(file, 'utf-8'), beforeStatusCheck);
    const readsBeforeStatusCheck = seen.length;
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /^Status: shipped\. This intent's authorization covers the change that shipped, not new work\./m, pre.text);
    assert.equal(seen.slice(readsBeforeStatusCheck).filter(s => s.url === `/api/v1/intents/${ID}`).length, 1, 'status and revision come from one workspace read');
    hosted = { ...hosted, status: 'verified' };
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /^Status: verified\. This intent's authorization covers the change that shipped and was verified, not new work\./m, pre.text);
    assert.equal(readFileSync(file, 'utf-8'), beforeStatusCheck);
    step('hosted shipped and verified status reaches preflight when pull leaves the local file at draft');

    hosted = { ...hosted, status: 'draft' };
    writeFileSync(file, beforeStatusCheck.replace(/^status: .*$/m, 'status: "shipped"'));
    pre = await connected.call('check_intent_readiness');
    assert.doesNotMatch(pre.text, /^Status: (shipped|verified)\./m, pre.text);
    step('a stale local shipped status cannot override the workspace draft status');

    hosted = { ...hosted, status: 'shipped' };
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/^status: .*$/m, 'status: "shipped"'));
    pre = await connected.call('check_intent_readiness');
    assert.match(pre.text, /^Status: shipped\. This intent's authorization covers the change that shipped, not new work\./m, pre.text);
    assert.match(pre.text, /A new product change needs a new proposal: call intent_save with localDraft: true, overwrite: true and a spec without an id/, pre.text);
    const nextSpec = {
        title: 'Say the exact date access ends in the cancellation email',
        objective: 'Customers who cancel know the day their sync capacity ends, because the confirmation email names it instead of "the end of your period".',
        outcomes: [
            'The cancellation confirmation email names the exact end date for every cancelled subscription',
            'Support tickets asking when access ends drop to zero in the month after release',
        ],
        constraints: ['No change to when capacity is released'],
        edgeCases: [{ scenario: 'Subscription with no period end on record', expectedBehavior: 'The email omits the date and the gap is logged' }],
        verification: { checks: [{ kind: 'test', description: 'Email template test renders the period end date' }] },
    };
    const detach = await connected.call('intent_save', { spec: { ...nextSpec, id: ID }, localDraft: true, overwrite: true });
    assert.equal(detach.isError, true, detach.text);
    assert.match(detach.text, /cannot detach a connected intent/, detach.text);
    const undeclared = await connected.call('intent_save', { spec: nextSpec, localDraft: true });
    assert.equal(undeclared.isError, true, undeclared.text);
    assert.match(undeclared.text, /For a NEW change in this repository, pass overwrite: true/, undeclared.text);
    const connectedFile = readFileSync(file, 'utf-8');
    const requestsBefore = seen.length;
    const started = await connected.call('intent_save', { spec: nextSpec, localDraft: true, overwrite: true });
    assert.equal(started.isError, false, started.text);
    assert.match(started.text, new RegExp(`Started a new proposal\\. The previous connected intent\\.md \\(${ID}, status shipped\\) is retained with its cloud identity at \\.pathmode/retired/intent-${ID}\\.md; its workspace record is untouched\\.`), started.text);
    assert.match(started.text, /Local draft only; no hosted intent was created/, started.text);
    assert.equal(readFileSync(path.join(repo, '.pathmode', 'retired', `intent-${ID}.md`), 'utf-8'), connectedFile, 'the retained copy is the connected file, byte for byte');
    const draft = readFileSync(file, 'utf-8');
    assert.doesNotMatch(draft, /specVersion|repoBodyRevision|authorization|syncedBody|5bd17177/, 'the draft carries none of the previous identity or authorization');
    assert.match(draft, /^version: 1$/m, draft);
    assert.match(draft, /^status: "?draft"?$/m, draft);
    assert.ok(draft.includes(nextSpec.title));
    assert.deepEqual(seen.slice(requestsBefore).filter(s => s.url.startsWith('/api/v1/intents')), [], 'replacing the file writes nothing to the workspace');
    pre = await connected.call('check_intent_readiness');
    assert.doesNotMatch(pre.text, /Revision:|Status: shipped/, pre.text);
    assert.match(pre.text, /Checked: repo-bound intent\.md\./, pre.text);
    step('a shipped connected intent.md is replaced by a new local draft: retained with its identity, nothing written to the workspace');
    // The steps below read the connected file against the stub; put it back as it was.
    writeFileSync(file, connectedFile);
    hosted = { ...hosted, status: 'draft' };
    connected.close();

    // A pinned npx installation must name its own binary, even when launched through the cache.
    const pinnedDir = path.join(temporary, '_npx/pinned/node_modules/@pathmode/mcp-server/dist');
    mkdirSync(pinnedDir, { recursive: true });
    const pinnedBinary = path.join(pinnedDir, 'index.js');
    writeFileSync(pinnedBinary, readFileSync(DIST));
    const pinned = new Session(env, pinnedBinary);
    await pinned.init();
    hosted = { ...hosted, repoBodyRevision: R2, specVersion: 'pinned-new', authorization: 'authorized',
        authorizedRepoBodyRevision: R2, healthMetrics: ['Workspace changed while the pinned client waited'] };
    pre = await pinned.call('check_intent_readiness');
    assert.ok(pre.text.includes(`Run "node ${pinnedBinary} pull"`), pre.text);
    assert.doesNotMatch(pre.text, /@latest pull/);
    pinned.close();
    step('a pinned npx client names its own cached binary in the pull repair');

    const keylessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
    const keyless = new Session(keylessEnv);
    await keyless.init();
    pre = await keyless.call('check_intent_readiness');
    assert.doesNotMatch(pre.text, /Revision:/);
    keyless.close();
    step('keyless mode prints no revision line');

    assert.deepEqual(unexpected, [], `unexpected requests: ${unexpected.join(', ')}`);
    console.log(`\nrevision sync smoke: ${passed} passed`);
} finally {
    stub.close();
    rmSync(temporary, { recursive: true, force: true });
}
