// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyReviewCommand, buildDeclaration, cliCommand, declareBuild, isWatchReviewCommand, listenCommand, restartCommand, runWatchReview, watchReview, watchRunMs } from './watch-review';
import type { PullResult } from './revision-sync';
import { readIntentMetaFromContent } from './local-reader';
import { assessRevision } from './revision-sync';
import { editOutcome, hosted, ID as SYNC_ID, moved, R2, syncedFile } from './revision-sync.fixture';

// A pull saves the file it replaces under the home folder, which must not be the real one here.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-review-home-'));
const realHome = process.env.HOME;
beforeAll(() => { process.env.HOME = testHome; });
afterAll(() => { process.env.HOME = realHome; fs.rmSync(testHome, { recursive: true, force: true }); });

const INTENT_ID = '9c1e7a6b-5c4d-4e2a-8b4d-3f2a9c1e7a6b';
const KEY = 'pm_live_secret_key_value';
const config = { apiKey: KEY, apiUrl: 'https://pathmode.io', workspaceId: 'workspace-1' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const started = () => json({ watchId: 'watch-1', pollIntervalSeconds: 10 }, 201);

/** A clock that only moves when the command sleeps, so a run's length is exact. */
function harness(responses: Array<Response | Error>) {
    let clock = 0;
    const calls: { url: string; method: string; auth: string }[] = [];
    const sleeps: number[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, method: init.method || 'GET', auth: (init.headers as Record<string, string>).Authorization });
        const next = responses.shift();
        if (!next) throw new Error('no more responses');
        if (next instanceof Error) throw next;
        return next;
    });
    return {
        calls, sleeps,
        deps: {
            fetch: fetchMock as unknown as typeof fetch,
            sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
            now: () => clock,
        },
    };
}
const run = (h: ReturnType<typeof harness>, runMs = 1_800_000) => watchReview({ config, intentId: INTENT_ID, runMs }, h.deps);

describe('watch-review', () => {
    it('hands work over at the first poll, so answers sent before the watch are not missed', async () => {
        const h = harness([started(), json({ outcome: 'work', requestIds: ['r1', 'r2'] })]);
        const result = await run(h);
        expect(result.kind).toBe('ready');
        expect(result.line).toMatch(/^PATHMODE_REVIEW_READY: 2 change requests from review to apply \(r1, r2\)\./);
        expect(result.line).toContain('watch-review" in the background again');
        // Rehearsal 2026-10-09: the default execute mode answered 422 on a proposal under review.
        expect(result.line).toContain('get_agent_prompt for this intent with mode "draft"');
        expect(h.sleeps).toEqual([]);
        expect(h.calls.map(call => call.method)).toEqual(['POST', 'GET']);
        expect(h.calls[1].url).toBe(`https://pathmode.io/api/v1/intents/${INTENT_ID}/agent-watch/watch-1`);
    });

    it('keeps polling at the server’s interval until there is work', async () => {
        const h = harness([started(), json({ outcome: 'waiting' }), json({ outcome: 'waiting' }), json({ outcome: 'work', requestIds: ['r1'] })]);
        expect((await run(h)).kind).toBe('ready');
        expect(h.sleeps).toEqual([10_000, 10_000]);
    });

    describe('a reviewer’s written request', () => {
        const C1 = 'a'.repeat(16), C2 = 'b'.repeat(16);
        const waiting = (cursor: unknown, count: unknown = 1, extra = {}) => json({ outcome: 'waiting', feedback: { count, cursor }, ...extra });

        it('wakes a connected agent with the tools to use, and forbids closing or building', async () => {
            const result = await run(harness([started(), waiting(C1)]));
            expect(result.kind).toBe('feedback');
            expect(result.line).toMatch(/^PATHMODE_REVIEW_FEEDBACK: the reviewer has 1 written request on this proposal that you have not answered\. Tell the person, then run get_review_feedback/);
            expect(result.line).toContain('respond_review_feedback');
            expect(result.line).toContain('Do not close a request, change an answered product choice or implement anything');
            expect(result.line).toContain(`watch-review --after-feedback=${C1}" in the background.`);
        });

        it('gives a keyless session a command for every step, and keeps its listener keyless', async () => {
            const result = await watchReview({ config, intentId: INTENT_ID, runMs: 1_800_000, applyCommand: 'pathmode-mcp apply-review --file=intent.md', callTool: tool => `pathmode-mcp call ${tool} --file=intent.md`, command: 'pathmode-mcp watch-review --file=intent.md --keyless' },
                harness([started(), waiting(C1, 2)]).deps);
            expect(result.line).toContain('the reviewer has 2 written requests');
            expect(result.line).toContain('no restart is needed');
            for (const tool of ['get_review_feedback', 'intent_save', 'respond_review_feedback']) expect(result.line).toContain(`"pathmode-mcp call ${tool} --file=intent.md`);
            expect(result.line).toContain("Do not use this session's own intent_save");
            expect(result.line).toContain('Do not close a request, change an answered product choice or implement anything');
            expect(result.line).toContain(`"pathmode-mcp watch-review --file=intent.md --keyless --after-feedback=${C1}"`);
            expect(result.line).not.toMatch(/restart the coding tool/);
        });

        it('reports the same requests once, and keeps a guest’s place when it reports new ones', async () => {
            const h = harness([started(), waiting(C1), waiting(C2)]);
            const result = await watchReview({ config, intentId: INTENT_ID, runMs: 1_800_000, afterFeedback: C1, command: `pathmode-mcp watch-review --after-guest-reply=2026-12-21T10:00:00Z --after-feedback=${C1}` }, h.deps);
            expect(h.sleeps).toEqual([10_000]);
            expect(result.line).toContain(`"pathmode-mcp watch-review --after-guest-reply=2026-12-21T10:00:00Z --after-feedback=${C2}"`);
        });

        it('ignores a malformed note, and a server that sends none', async () => {
            const h = harness([started(), waiting('x"; echo'), waiting(C1, 0), waiting(C1, '1'), json({ outcome: 'waiting' }), json({ outcome: 'work', requestIds: ['r1'] })]);
            expect((await run(h)).kind).toBe('ready');
        });

        it('keeps the place through every command the agent is told to run next', () => {
            const argv = ['node', '/usr/local/bin/pathmode-mcp', 'watch-review', '--file=intent.md', '--keyless', `--after-feedback=${C1}`];
            expect(listenCommand(argv)).toBe(`pathmode-mcp watch-review --file=intent.md --keyless --after-feedback=${C1}`);
            expect(applyReviewCommand(argv)).toBe(`pathmode-mcp apply-review --file=intent.md --after-feedback=${C1}`);
            expect(() => listenCommand([...argv.slice(0, 5), '--after-feedback=x"; echo'])).toThrow(/PATHMODE_REVIEW_FEEDBACK/);
        });
    });

    describe('a guest reply no member has used', () => {
        const T1 = '2026-12-21T10:00:00.123456+00:00', T2 = '2026-12-21T11:00:00+00:00';
        const waiting = (latest: unknown, questionIds: unknown = ['access']) => json({ outcome: 'waiting', guestReplies: { questionIds, latest } });

        it('wakes the agent with the page to open, and nothing the guest typed', async () => {
            const h = harness([started(), waiting(T1)]);
            const result = await run(h);
            expect(result.kind).toBe('guest');
            expect(result.line).toMatch(/^PATHMODE_GUEST_REPLY: a guest replied to a question on this proposal\. The reply is not the decision yet\./);
            expect(result.line).toContain(`https://pathmode.io/intent/${INTENT_ID}?question=access`);
            expect(result.line).toContain('name is not verified');
            expect(result.line).toContain('Do not apply it, answer the question yourself or build.');
            expect(result.line).toContain(`watch-review --after-guest-reply=${T1}" in the background again`);
        });

        it('reports each reply once: a restart waits for a newer one', async () => {
            const h = harness([started(), waiting(T1), waiting(T2)]);
            const result = await watchReview({ config, intentId: INTENT_ID, runMs: 1_800_000, afterGuestReply: T1, command: `pathmode-mcp watch-review --keyless --after-guest-reply=${T1}` }, h.deps);
            expect(h.sleeps).toEqual([10_000]);
            expect(result.line).toContain(`"pathmode-mcp watch-review --keyless --after-guest-reply=${T2}"`);
            expect(result.line).not.toContain(T1);
        });

        it('ignores a malformed note instead of printing it', async () => {
            const h = harness([started(), waiting('now; rm -rf'), waiting(T1, ['a b', '../x']), waiting(T1, 'access'), json({ outcome: 'work', requestIds: ['r1'] })]);
            expect((await run(h)).kind).toBe('ready');
        });

        it('keeps the place through every command the agent is told to run next', () => {
            const argv = ['node', '/usr/local/bin/pathmode-mcp', 'watch-review', '--file=intent.md', '--keyless', `--after-guest-reply=${T1}`];
            expect(listenCommand(argv)).toBe(`pathmode-mcp watch-review --file=intent.md --keyless --after-guest-reply=${T1}`);
            expect(applyReviewCommand(argv)).toBe(`pathmode-mcp apply-review --file=intent.md --after-guest-reply=${T1}`);
            expect(() => listenCommand([...argv.slice(0, 5), '--after-guest-reply=x"; echo'])).toThrow(/timestamp/);
        });
    });

    it('backs off through 429, 5xx and network errors, keeps listening, and returns to the base interval', async () => {
        const h = harness([started(), json({}, 429), json({}, 503), new TypeError('fetch failed'), json({ outcome: 'waiting' }), json({ outcome: 'work', requestIds: ['r1'] })]);
        expect((await run(h)).kind).toBe('ready');
        expect(h.sleeps).toEqual([15_000, 20_000, 25_000, 10_000]);
    });

    it('ends a run with one line telling the agent to listen again, marking the last poll', async () => {
        const h = harness([started(), json({ outcome: 'waiting' }), json({ outcome: 'waiting' }), json({ outcome: 'waiting' })]);
        const result = await run(h, 25_000);
        expect(result.kind).toBe('waiting');
        expect(result.line).toMatch(/^PATHMODE_REVIEW_WAITING: .*watch-review" in the background again to keep listening\.$/);
        expect(h.calls.at(-1)?.url).toMatch(/\?final=1$/);
        expect(h.calls.slice(0, -1).some(call => call.url.includes('final'))).toBe(false);
    });

    it('reports a verdict and stops, asking before implementation', async () => {
        const h = harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abcdef0123456789' })]);
        const result = await run(h);
        expect(result.kind).toBe('authorized');
        expect(result.line).toMatch(/^PATHMODE_REVIEW_AUTHORIZED: revision abcdef01 is authorized for implementation\. Tell the person, and ask before you start implementing\. When they say go, run get_agent_prompt for this intent with mode "execute" first\. If it refuses/);
        expect(result.line).toContain('do not implement anything');
        const rejected = await run(harness([started(), json({ outcome: 'ended', endReason: 'rejected' })]));
        expect(rejected.kind).toBe('rejected');
    });

    // Slice 4: authorizing is the last decision only when the person's request asked for the build.
    it('builds on authorization only when the review declared the request was to implement', async () => {
        const build = await run(harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abcdef0123456789', build: true })]));
        expect(build.line).toMatch(/^PATHMODE_REVIEW_AUTHORIZED: revision abcdef01 is authorized, and the person's request asked you to implement it\. Run get_agent_prompt for this intent with mode "execute" now\. If it returns the prompt, tell the person you are starting, implement only the authorized scope without asking again/);
        const ask = await run(harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abcdef0123456789', build: false })]));
        expect(ask.line).toContain('ask before you start implementing');
        expect(ask.line).not.toContain('without asking again');
        const ended = await run(harness([started(), json({ outcome: 'ended', endReason: 'authorized', build: true })]));
        expect(ended.line).toContain('without asking again');
        const rejected = await run(harness([started(), json({ outcome: 'rejected', build: true })]));
        expect(rejected.line).not.toContain('without asking again');
    });

    // Run 4 (2026-10-09): told to build, the agent met a 422 from the execution prompt and built
    // anyway. The build line must make that refusal a stop, and must never read as a waiver.
    it('makes a refusal from the execution checks a stop, never a side issue', async () => {
        const build = await run(harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abcdef0123456789', build: true })]));
        expect(build.line).toContain('If it refuses, for example 422 "not ready for agent execution", do not implement anything: tell the person the blockers it names, and stop.');
        expect(build.line).toContain('Authorizing the revision does not accept them.');
    });

    it('tells the agent not to build an authorized revision that fails the execution checks, naming why', async () => {
        const blocked = await run(harness([started(), json({
            outcome: 'authorized', repoBodyRevision: 'abcdef0123456789', build: false,
            buildBlockers: ['Intent objective is missing or too thin to guide implementation.', 'Resolve or exclude this product choice: Who sees it?', 7],
        })]));
        expect(blocked.kind).toBe('authorized');
        expect(blocked.line).toBe("PATHMODE_REVIEW_AUTHORIZED: revision abcdef01 is authorized, and the person's request asked you to implement it, but it does not pass the execution checks, so do not implement it. "
            + 'Blocking: Intent objective is missing or too thin to guide implementation; Resolve or exclude this product choice: Who sees it?. '
            + 'Tell the person what blocks the build, and stop. Authorizing the revision does not accept these blockers.');
        expect(blocked.line).not.toContain('without asking again');
        // A server that sends a build alongside blockers is still not obeyed into building.
        const both = await run(harness([started(), json({ outcome: 'ended', endReason: 'authorized', build: true, buildBlockers: ['No hard constraint.'] })]));
        expect(both.line).toContain('so do not implement it');
        expect(both.line).not.toContain('without asking again');
    });

    it('sends the declaration only when it was made, so a restart keeps it', async () => {
        const bodyOf = (h: ReturnType<typeof harness>) => JSON.parse(String((h.deps.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body));
        for (const [build, expected] of [[true, { build: true }], [false, { build: false }], [undefined, {}]] as const) {
            const h = harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]);
            await watchReview({ config, intentId: INTENT_ID, runMs: 60_000, build }, h.deps);
            expect(bodyOf(h)).toEqual(expected);
        }
    });

    // "Hold off" mid-review: change the declaration without a second listener.
    it('declares a change for the current review and exits without listening', async () => {
        const h = harness([json({ watchId: 'watch-1', buildOnAuthorization: false }, 201)]);
        const result = await declareBuild({ config, intentId: INTENT_ID, build: false }, h.deps);
        expect(result).toMatchObject({ kind: 'declared' });
        expect(result.line).toBe('PATHMODE_REVIEW_DECLARED: this review now asks the person before building, even after they authorize it. '
            + 'Keep your background listener running: it still reports the person\'s answers and their verdict. Do not stop it or start a second one. '
            + 'If none is running, start "npx @pathmode/mcp-server@latest watch-review" in the background.');
        expect(h.calls.map(call => call.method)).toEqual(['POST']);
        expect(JSON.parse(String((h.deps.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body))).toEqual({ build: false, declare: true });
        const on = await declareBuild({ config, intentId: INTENT_ID, build: true }, harness([json({ watchId: 'watch-1', buildOnAuthorization: true }, 201)]).deps);
        expect(on.line).toMatch(/now builds as soon as the person authorizes it/);
        // Run 4: the hold-off stopped the listener, and the authorization that followed was lost.
        expect(on.line).toContain('Keep your background listener running');
    });

    // Codex review: a declaration that did not take effect must never read as one that did.
    it('reports a declaration that was not saved, or not confirmed, as an error', async () => {
        await expect(declareBuild({ config, intentId: INTENT_ID, build: false },
            harness([json({ code: 'BUILD_DECLARATION_NOT_SAVED', error: 'not saved' }, 500)]).deps)).rejects.toThrow(/could not be saved/);
        await expect(declareBuild({ config, intentId: INTENT_ID, build: false },
            harness([json({ watchId: 'watch-1', buildOnAuthorization: true }, 200)]).deps)).rejects.toThrow(/did not confirm/);
        await expect(declareBuild({ config, intentId: INTENT_ID, build: false },
            harness([json({ code: 'NO_REVIEW', error: 'No review of this intent has listened on this key' }, 409)]).deps)).rejects.toThrow(/No review/);
        await expect(run(harness([json({ code: 'BUILD_DECLARATION_NOT_SAVED' }, 500)]))).rejects.toThrow(/could not be saved/);
    });

    it('stops when the review’s listening time is used up', async () => {
        expect((await run(harness([started(), json({ outcome: 'deadline' })]))).kind).toBe('stopped');
        const ended = await run(harness([started(), json({ outcome: 'ended', endReason: 'deadline' })]));
        expect(ended.line).toMatch(/^PATHMODE_REVIEW_STOPPED: .*do not start listening again on your own\. .*watch-review --renew" in the background, adding --build if their request was to implement the change\.$/);
    });

    // A restart after the deadline is not a new allowance; only --renew (the person asking) is.
    it('reports stopped, not an error, when a restart finds the listening time used up', async () => {
        const h = harness([json({ code: 'WATCH_DEADLINE_PASSED', error: 'used up' }, 409)]);
        expect((await run(h)).kind).toBe('stopped');
        expect(JSON.parse(String((h.deps.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body))).toEqual({});
    });

    it('asks for a new allowance only with --renew', async () => {
        const h = harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]);
        await watchReview({ config, intentId: INTENT_ID, runMs: 60_000, renew: true }, h.deps);
        expect(JSON.parse(String((h.deps.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body))).toEqual({ renew: true });
    });

    it('names the client on every call, so the receipt can tell which clients check revisions', async () => {
        const h = harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]);
        await run(h);
        const fetchMock = h.deps.fetch as unknown as ReturnType<typeof vi.fn>;
        for (const [, init] of fetchMock.mock.calls) {
            expect((init as RequestInit).headers).toMatchObject({ 'X-Pathmode-Client': expect.stringMatching(/^mcp-server\/\d+\.\d+\.\d+/) });
        }
    });

    it('stops at once on a refused key, without printing it', async () => {
        const h = harness([started(), json({ error: 'Invalid API key' }, 401)]);
        const error = await run(h).catch((e: Error) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/refused this key \(401\)/);
        expect((error as Error).message).not.toContain(KEY);
        expect(h.calls.every(call => call.auth === `Bearer ${KEY}`)).toBe(true);
    });

    it('stops at once when the server cannot listen yet, and says what to do instead', async () => {
        const h = harness([json({ code: 'SCHEMA_MIGRATION_PENDING' }, 503)]);
        await expect(run(h)).rejects.toThrow(/answer in Pathmode and then ask you to apply their answers/);
    });

    it('retries a start that failed for a transient reason', async () => {
        const h = harness([json({}, 502), started(), json({ outcome: 'work', requestIds: ['r1'] })]);
        expect((await run(h)).kind).toBe('ready');
        expect(h.calls.filter(call => call.method === 'POST')).toHaveLength(2);
    });
});

// The agent reruns whatever the printed line names. A local build told to rerun the published
// @latest would run a version without watch-review, which starts the MCP server and hangs.
describe('watch-review brings intent.md to the authorized revision (authorized-revision-reaches-worktree)', () => {
    const authorized = () => json({ outcome: 'authorized', repoBodyRevision: 'abcdef0123456789', build: true });
    const listen = (h: ReturnType<typeof harness>, pull: () => Promise<PullResult>) =>
        watchReview({ config, intentId: INTENT_ID, runMs: 1_800_000, pull, pullCommand: 'pathmode-mcp pull' }, h.deps);
    const forbidden = [/get_agent_prompt/, /mode "execute"/, /implement only/, /^PATHMODE_REVIEW_AUTHORIZED/];

    it('says AUTHORIZED only once the file matches an authorized body, and says so', async () => {
        const record = hosted();
        const result = await listen(harness([started(), authorized()]), async () => ({ kind: 'updated', revision: record.repoBodyRevision, hosted: record, discarded: [], line: 'intent.md updated' }));
        expect(result.kind).toBe('authorized');
        expect(result.line).toMatch(/^PATHMODE_REVIEW_AUTHORIZED: revision c0ee38b1 is authorized and intent.md in this repository now matches it, and the person's request asked you to implement it\. /);
    });

    for (const [name, pulled] of [
        ['local edits', { kind: 'conflict', line: 'intent.md has local edits in its spec fields since it was last synced (c0ee38b1). Nothing was changed.' }],
        ['no sync record', { kind: 'unsynced', line: 'intent.md carries no sync record. Nothing was changed.' }],
        ['a failed read', { kind: 'failed', line: 'the workspace intent could not be read (503); intent.md was not changed.' }],
    ] as const) {
        it(`RELEASE CONDITION: a pull stopped by ${name} is BLOCKED with no build instruction, even when building was asked for`, async () => {
            const result = await listen(harness([started(), authorized()]), async () => pulled as PullResult);
            expect(result.kind).toBe('blocked');
            expect(result.line).toMatch(/^PATHMODE_REVIEW_BLOCKED: revision abcdef01 is authorized, but intent\.md in this repository was not brought to it: /);
            expect(result.line).toContain(pulled.line);
            expect(result.line).toContain('Do not implement anything.');
            for (const pattern of forbidden) expect(result.line).not.toMatch(pattern);
        });
    }

    // Security audit 2026-11-13, M1: a plain pull keeps author notes, which no reviewer saw.
    it('is BLOCKED when the pulled file still holds text the person did not authorize', async () => {
        const record = hosted();
        const result = await listen(harness([started(), authorized()]), async () => ({
            kind: 'updated', revision: record.repoBodyRevision, hosted: record, discarded: [], replaced: [], changed: [],
            unreviewed: { sections: ['Notes for the implementer'], line: 42 }, line: 'intent.md updated',
        }));
        expect(result.kind).toBe('blocked');
        expect(result.line).toMatch(/^PATHMODE_REVIEW_BLOCKED: revision c0ee38b1 is authorized and intent\.md in this repository matches it in its spec fields/);
        expect(result.line).toContain('from line 42');
        expect(result.line).toContain('"pathmode-mcp pull --discard-local"');
        for (const pattern of forbidden) expect(result.line).not.toMatch(pattern);
    });

    it('names the repair command only when the pull failed for a reason the person must fix first', async () => {
        const failed = await listen(harness([started(), authorized()]), async () => ({ kind: 'failed', line: 'x.' }));
        expect(failed.line).toContain('Once the cause is fixed, run "pathmode-mcp pull" in this repository.');
    });

    it('is BLOCKED, naming the newer revision, when the proposal changed after the authorization', async () => {
        const later = moved();
        const result = await listen(harness([started(), authorized()]), async () => ({ kind: 'updated', revision: later.repoBodyRevision, hosted: later, discarded: [], line: '' }));
        expect(result.kind).toBe('blocked');
        expect(result.line).toContain('has since changed to revision db873e05, which is not authorized');
        expect(result.line).toContain('watch-review" in the background again');
        for (const pattern of forbidden) expect(result.line).not.toMatch(pattern);
    });

    it('is BLOCKED without claiming a change when the same revision still cannot be built', async () => {
        const record = hosted({ context: { intakeReview: { anchor: 'reviewed-an-older-draft' } } });
        const h = harness([started(), json({ outcome: 'authorized', repoBodyRevision: record.repoBodyRevision, build: true })]);
        const result = await listen(h, async () => ({ kind: 'unchanged', revision: record.repoBodyRevision, hosted: record, discarded: [], line: '' }));
        expect(result.kind).toBe('blocked');
        expect(result.line).toBe('PATHMODE_REVIEW_BLOCKED: revision c0ee38b1 is authorized and intent.md in this repository matches it, but it cannot be built yet: intake review pending. Do not implement anything. Tell the person what blocks the build.');
        for (const pattern of forbidden) expect(result.line).not.toMatch(pattern);
    });

    it('treats a pull that throws as BLOCKED, never as a network blip to poll through', async () => {
        const h = harness([started(), authorized()]);
        const result = await listen(h, async () => { throw new Error('disk full'); });
        expect(result).toMatchObject({ kind: 'blocked' });
        expect(result.line).toContain('the pull stopped unexpectedly (disk full)');
        expect(h.calls).toHaveLength(2);
    });

    it('does not pull for answers to apply or for a rejection', async () => {
        const pull = vi.fn();
        await listen(harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]), pull);
        await listen(harness([started(), json({ outcome: 'rejected', repoBodyRevision: 'abc' })]), pull);
        expect(pull).not.toHaveBeenCalled();
    });
});

describe('runWatchReview pulls into the directory it runs in', () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-review-pull-'));
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function serve(intent: ReturnType<typeof hosted>) {
        const fetchMock = vi.fn(async (url: string) => {
            if (url.endsWith(`/intents/${SYNC_ID}/agent-watch`)) return json({ watchId: 'watch-1' }, 201);
            if (url.includes('/agent-watch/')) return json({ outcome: 'authorized', repoBodyRevision: intent.repoBodyRevision, build: false });
            if (url.endsWith(`/api/v1/intents/${SYNC_ID}`)) return json(intent);
            throw new Error(`unexpected ${url}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
    }

    it('writes the authorized body into a stale worktree file with no keystroke, then reports AUTHORIZED', async () => {
        const file = path.join(dir, 'intent.md');
        fs.writeFileSync(file, syncedFile(hosted()));
        const authorizedLater = { ...moved(), authorization: 'authorized' as const, authorizedRepoBodyRevision: R2 };
        serve(authorizedLater);
        await runWatchReview(['node', 'pathmode-mcp', 'watch-review'], dir, () => config);
        const written = fs.readFileSync(file, 'utf-8');
        expect(readIntentMetaFromContent(written)).toMatchObject({ repoBodyRevision: R2, authorization: 'authorized' });
        expect(assessRevision(written, authorizedLater).kind).toBe('buildable');
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^PATHMODE_REVIEW_AUTHORIZED: revision db873e05 is authorized for implementation and intent\.md in this repository now matches it\. /));
    });

    it('keeps a locally edited file byte for byte and reports BLOCKED', async () => {
        const file = path.join(dir, 'intent.md');
        const edited = editOutcome(syncedFile(hosted()));
        fs.writeFileSync(file, edited);
        serve({ ...moved(), authorization: 'authorized' as const, authorizedRepoBodyRevision: R2 });
        await runWatchReview(['node', 'pathmode-mcp', 'watch-review'], dir, () => config);
        expect(fs.readFileSync(file, 'utf-8')).toBe(edited);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^PATHMODE_REVIEW_BLOCKED: .*local edits.*Do not implement anything\./));
    });
});

describe('the restart command the agent is told to run', () => {
    it.each([
        ['/Users/me/.npm/_npx/pinned/node_modules/.bin/pathmode-mcp', 'node /Users/me/.npm/_npx/pinned/node_modules/.bin/pathmode-mcp'],
        ['/Users/me/.npm/_npx/pinned/node_modules/@pathmode/mcp-server/dist/index.js', 'node /Users/me/.npm/_npx/pinned/node_modules/@pathmode/mcp-server/dist/index.js'],
        ['C:\\Users\\me\\npm-cache\\_npx\\pinned\\node_modules\\@pathmode\\mcp-server\\dist\\index.js', 'node C:\\Users\\me\\npm-cache\\_npx\\pinned\\node_modules\\@pathmode\\mcp-server\\dist\\index.js'],
        ['/Users/My Name/.npm/_npx/pinned/node_modules/.bin/pathmode-mcp', 'node "/Users/My Name/.npm/_npx/pinned/node_modules/.bin/pathmode-mcp"'],
    ])('keeps the npx-installed script for both pull and listening: %s', (script, command) => {
        expect(cliCommand('pull', ['node', script])).toBe(`${command} pull`);
        expect(restartCommand(['node', script])).toBe(`${command} watch-review`);
    });

    it('names the command this run was started with', () => {
        expect(restartCommand(['node', '/Users/me/.npm/_npx/4f1c/node_modules/.bin/pathmode-mcp', 'watch-review'])).toBe('node /Users/me/.npm/_npx/4f1c/node_modules/.bin/pathmode-mcp watch-review');
        expect(restartCommand(['node', 'C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\4f1c\\node_modules\\@pathmode\\mcp-server\\dist\\index.js'])).toBe('node C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\4f1c\\node_modules\\@pathmode\\mcp-server\\dist\\index.js watch-review');
        expect(restartCommand(['node', '/usr/local/bin/pathmode-mcp', 'watch-review'])).toBe('pathmode-mcp watch-review');
        expect(restartCommand(['node', '/Users/me/code/Pathmode/packages/mcp-server/dist/index.js', 'watch-review'])).toBe('node /Users/me/code/Pathmode/packages/mcp-server/dist/index.js watch-review');
        expect(restartCommand(['node', '/Users/me/My Code/dist/index.js', 'watch-review'])).toBe('node "/Users/me/My Code/dist/index.js" watch-review');
        expect(restartCommand(['node'])).toBe('npx @pathmode/mcp-server@latest watch-review');
    });

    it('puts that command in every line that asks the agent to run it again', async () => {
        const command = 'node /local/dist/index.js watch-review';
        const ready = await watchReview({ config, intentId: INTENT_ID, runMs: 60_000, command }, harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]).deps);
        expect(ready.line).toContain(`"${command}" in the background again`);
        const waiting = await watchReview({ config, intentId: INTENT_ID, runMs: 15_000, command }, harness([started(), json({ outcome: 'waiting' }), json({ outcome: 'waiting' })]).deps);
        expect(waiting.line).toContain(`"${command}" in the background again to keep listening`);
        const stopped = await watchReview({ config, intentId: INTENT_ID, runMs: 60_000, command }, harness([started(), json({ outcome: 'deadline' })]).deps);
        expect(stopped.line).toContain(`"${command} --renew"`);
        expect([ready.line, waiting.line, stopped.line].join(' ')).not.toContain('npx');
    });
});

describe('watch-review arguments', () => {
    it('is its own subcommand with a bounded run', () => {
        expect(isWatchReviewCommand(['node', 'pathmode-mcp', 'watch-review'])).toBe(true);
        expect(isWatchReviewCommand(['node', 'pathmode-mcp', 'adopt'])).toBe(false);
        expect(watchRunMs(['watch-review'])).toBe(1_800_000);
        expect(watchRunMs(['watch-review', '--wait=60'])).toBe(60_000);
        expect(() => watchRunMs(['watch-review', '--wait=7200'])).toThrow(/between 10 and 1800/);
        expect(buildDeclaration(['watch-review', '--build'])).toBe(true);
        expect(buildDeclaration(['watch-review', '--no-build'])).toBe(false);
        expect(buildDeclaration(['watch-review'])).toBeUndefined();
        expect(() => buildDeclaration(['watch-review', '--build', '--no-build'])).toThrow(/not both/);
    });
});

describe('runWatchReview: which intent', () => {
    let dir: string;
    // Injected, so the test never reads this machine's real Pathmode configuration.
    const configured = () => config;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-review-'));
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('listens on the intent this repository’s intent.md is adopted as', async () => {
        fs.writeFileSync(path.join(dir, 'intent.md'), `---\nid: "${INTENT_ID}"\nsource: "https://pathmode.io/intent/${INTENT_ID}"\n---\n\n# Objective\n`);
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(json({ watchId: 'watch-1' }, 201))
            .mockResolvedValueOnce(json({ outcome: 'work', requestIds: ['r1'] }));
        vi.stubGlobal('fetch', fetchMock);
        await runWatchReview(['node', 'pathmode-mcp', 'watch-review'], dir, configured);
        expect(fetchMock.mock.calls[0][0]).toBe(`https://pathmode.io/api/v1/intents/${INTENT_ID}/agent-watch`);
        expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^PATHMODE_REVIEW_READY: 1 change request /));
    });

    it('requires a declaration with --declare', async () => {
        fs.writeFileSync(path.join(dir, 'intent.md'), `---\nid: "${INTENT_ID}"\n---\n`);
        await expect(runWatchReview(['node', 'pathmode-mcp', 'watch-review', '--declare'], dir, configured)).rejects.toThrow(/--build or --no-build with --declare/);
    });

    it('refuses an intent.md that is not adopted', async () => {
        fs.writeFileSync(path.join(dir, 'intent.md'), '---\nid: local-draft\n---\n\n# Objective\n');
        await expect(runWatchReview(['node', 'pathmode-mcp', 'watch-review'], dir, configured)).rejects.toThrow(/is not connected to Pathmode/);
    });

    it('refuses to listen without a key', async () => {
        fs.writeFileSync(path.join(dir, 'intent.md'), `---\nid: "${INTENT_ID}"\n---\n`);
        await expect(runWatchReview(['node', 'pathmode-mcp', 'watch-review'], dir, () => null)).rejects.toThrow(/No Pathmode key/);
    });
});

describe('watch-review from a keyless session (--keyless)', () => {
    const apply = 'pathmode-mcp apply-review --file=intent/a/intent.md';
    const keyless = (h: ReturnType<typeof harness>) => watchReview({ config, intentId: INTENT_ID, runMs: 1_800_000, applyCommand: apply, callTool: tool => `pathmode-mcp call ${tool} --file=intent/a/intent.md`, command: 'pathmode-mcp watch-review --file=intent/a/intent.md --keyless' }, h.deps);

    it('names apply-review for answers instead of tools the session does not have', async () => {
        const result = await keyless(harness([started(), json({ outcome: 'work', requestIds: ['r1'] })]));
        expect(result.kind).toBe('ready');
        expect(result.line).toContain(`Run "${apply}" now`);
        expect(result.line).not.toContain('get_agent_prompt');
        expect(result.line).toContain('watch-review --file=intent/a/intent.md --keyless" in the background again');
    });

    it.each([true, false])('runs the execution check from the shell before any build (build declared: %s)', async build => {
        const result = await keyless(harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abc12345', build })]));
        expect(result.kind).toBe('authorized');
        expect(result.line).toContain('call get_agent_prompt --file=intent/a/intent.md mode=execute"');
        expect(result.line).toContain('If it refuses, for example 422 "not ready for agent execution", do not implement anything');
        expect(result.line).not.toMatch(/restart the coding tool/);
        if (build) expect(result.line).toContain('call verify_implementation --file=intent/a/intent.md"');
        else expect(result.line).toContain('ask before you start implementing');
    });

    it('still refuses a build the server says is not ready', async () => {
        const result = await keyless(harness([started(), json({ outcome: 'authorized', repoBodyRevision: 'abc12345', build: true, buildBlockers: ['No outcome.'] })]));
        expect(result.line).toContain('do not implement it');
        expect(result.line).not.toContain('mode=execute');
    });

    it('reads a rejection from the shell too', async () => {
        const result = await keyless(harness([started(), json({ outcome: 'rejected', repoBodyRevision: 'abc12345' })]));
        expect(result.line).toMatch(/^PATHMODE_REVIEW_REJECTED: .*call get_agent_prompt --file=intent\/a\/intent\.md mode=draft"/);
        expect(result.line).not.toMatch(/restart the coding tool/);
    });
});

describe('listen and apply commands', () => {
    it('carry --file and --keyless into the restart, so a restart listens to the same intent', async () => {
        const { listenCommand, applyReviewCommand } = await import('./watch-review');
        const argv = ['node', '/usr/local/bin/pathmode-mcp', 'watch-review', '--file=intent/a/intent.md', '--keyless', '--build'];
        expect(listenCommand(argv)).toBe('pathmode-mcp watch-review --file=intent/a/intent.md --keyless');
        expect(applyReviewCommand(argv)).toBe('pathmode-mcp apply-review --file=intent/a/intent.md');
        expect(listenCommand(['node', '/usr/local/bin/pathmode-mcp', 'watch-review'])).toBe('pathmode-mcp watch-review');
    });
});
