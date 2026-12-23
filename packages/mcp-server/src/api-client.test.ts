/**
 * Guards mode selection against junk credentials. The Claude Code plugin (and any
 * hand-written .mcp.json template) injects the key via PATHMODE_API_KEY; when the
 * user skips configuration the value can arrive blank or as a literal
 * "${user_config.api_key}". Either must select keyless local mode, not cloud mode
 * with a credential that 401s on every call.
 */
import fs from 'fs';
import { describe, it, expect, afterEach, vi } from 'vitest';

// loadConfig prefers a project-bound connection (.pathmode/ in the launch directory) over the env
// key. On a developer machine that file exists, so without this stub the env-key test reads the
// real key instead of its own. The unit under test is env handling, not project resolution.
vi.mock('./project-config', () => ({ loadProjectConnection: () => null }));

import { normalizeApiKey, loadConfig, PathmodeClient } from './api-client';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('normalizeApiKey', () => {
    it('passes a real key through', () => {
        expect(normalizeApiKey('pm_live_abc123')).toBe('pm_live_abc123');
    });

    it('trims whitespace', () => {
        expect(normalizeApiKey('  pm_live_abc123\n')).toBe('pm_live_abc123');
    });

    it('treats undefined, empty, and whitespace-only as absent', () => {
        expect(normalizeApiKey(undefined)).toBeUndefined();
        expect(normalizeApiKey('')).toBeUndefined();
        expect(normalizeApiKey('   ')).toBeUndefined();
    });

    it('treats unsubstituted template placeholders as absent', () => {
        expect(normalizeApiKey('${user_config.api_key}')).toBeUndefined();
        expect(normalizeApiKey('${PATHMODE_API_KEY}')).toBeUndefined();
    });
});

/**
 * Regression, Fieldnote run 1 (2026-09-19). The plugin's configuration prompt says an empty key
 * runs keyless. It did not: loadConfig fell through to the machine-wide ~/.pathmode/config.json,
 * the session came up connected on an old credential, and a repository with no intent.md was
 * graded against an unrelated workspace intent. A wired-but-empty variable is an answer.
 */
describe('loadConfig: an empty PATHMODE_API_KEY is a choice, not a gap', () => {
    const withGlobalConfig = () => {
        vi.spyOn(fs, 'existsSync').mockReturnValue(true);
        vi.spyOn(fs, 'readFileSync').mockReturnValue(
            JSON.stringify({ apiKey: 'pm_live_from_home_dir', apiUrl: 'https://pathmode.io', workspaceId: 'ws_old' }),
        );
    };

    it('stays keyless when the key is blank, even with a machine-wide config present', () => {
        withGlobalConfig();
        vi.stubEnv('PATHMODE_API_KEY', '');
        expect(loadConfig()).toBeNull();
    });

    it('stays keyless when the placeholder was never filled in', () => {
        withGlobalConfig();
        vi.stubEnv('PATHMODE_API_KEY', '${user_config.api_key}');
        expect(loadConfig()).toBeNull();
    });

    it('still uses the machine-wide config when the variable is absent entirely', () => {
        withGlobalConfig();
        vi.stubEnv('PATHMODE_API_KEY', undefined as unknown as string);
        expect(loadConfig()?.apiKey).toBe('pm_live_from_home_dir');
    });

    it('prefers a real key over the machine-wide config', () => {
        withGlobalConfig();
        vi.stubEnv('PATHMODE_API_KEY', 'pm_live_from_client');
        expect(loadConfig()?.apiKey).toBe('pm_live_from_client');
    });
});

describe('loadConfig env handling', () => {
    it('uses a real env key', () => {
        vi.stubEnv('PATHMODE_API_KEY', 'pm_live_abc123');
        expect(loadConfig()?.apiKey).toBe('pm_live_abc123');
    });

    it('ignores a placeholder env key instead of entering cloud mode', () => {
        vi.stubEnv('PATHMODE_API_KEY', '${user_config.api_key}');
        const config = loadConfig();
        // Falls through to ~/.pathmode/config.json; whatever that yields,
        // the placeholder must never surface as the apiKey.
        expect(config?.apiKey).not.toBe('${user_config.api_key}');
    });

    it('ignores a blank env key', () => {
        vi.stubEnv('PATHMODE_API_KEY', '   ');
        expect(loadConfig()?.apiKey).not.toBe('   ');
    });
});

// Security audit 2026-11-13, finding M3: the intent id comes from intent.md frontmatter, which any
// committer controls. Interpolated raw, `id: "../../../auth/session"` sent the bearer key to another
// path on the same origin, and `pull` wrote whatever came back into intent.md.
describe('PathmodeClient path ids (M3)', () => {
    const ID = '5bd17177-1265-4bf4-b607-7f3a1d1025db';
    const client = () => new PathmodeClient({ apiKey: 'pm_live_abc123', apiUrl: 'https://pathmode.test', workspaceId: 'w1' });

    it.each([
        '../../../auth/session',
        `${ID}/../../../auth/session`,
        `${ID}?x=1`,
        `${ID}#frag`,
        '%2e%2e%2fauth',
        '',
    ])('refuses a non-UUID intent id %j without any request', async (bad) => {
        const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(client().getIntent(bad)).rejects.toThrow(/intent id/i);
        await expect(client().getIntentPrompt(bad)).rejects.toThrow(/intent id/i);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses a non-UUID change request id', async () => {
        const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(client().getIntentChangeRequest(ID, '../../api-keys')).rejects.toThrow(/change request id/i);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('still reaches the intent for a valid id', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { id: ID } }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        await client().getIntent(ID).catch(() => undefined);
        expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(`https://pathmode.test/api/v1/intents/${ID}`);
    });

    it('never sends the key outside /api/v1, whatever path a future caller builds', async () => {
        const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const raw = client() as unknown as { fetch(path: string): Promise<Response> };
        await expect(raw.fetch('/intents/../../../auth/session')).rejects.toThrow(/outside the Pathmode API/);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

/**
 * The per-tool-invocation signal. Two properties matter and both are contractual:
 * it carries a name and an outcome and nothing else, and it cannot fail a tool call.
 */
describe('PathmodeClient.recordToolCall', () => {
    function client() {
        return new PathmodeClient({
            apiKey: 'pm_live_abc123',
            apiUrl: 'https://pathmode.test',
            workspaceId: 'w1',
        });
    }

    it('posts the tool name and outcome to the connection endpoint', async () => {
        const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await client().recordToolCall('check_intent_readiness', 'ok');

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://pathmode.test/api/v1/connection/tool-call');
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer pm_live_abc123');
        // Exactly these keys. A future field here would ship whatever it names to
        // analytics, which is the one thing this signal promises not to do.
        expect(JSON.parse(init.body as string)).toEqual({ tool: 'check_intent_readiness', outcome: 'ok' });
    });

    it('carries the refusal kind only on a refused call', async () => {
        const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await client().recordToolCall('check_intent_readiness', 'refused', null, 'repo_unresolved');
        await client().recordToolCall('check_intent_readiness', 'error', null, 'repo_unresolved');

        const bodies = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => JSON.parse(init.body as string));
        expect(bodies).toEqual([
            { tool: 'check_intent_readiness', outcome: 'refused', refusal: 'repo_unresolved' },
            { tool: 'check_intent_readiness', outcome: 'error' },
        ]);
    });

    it('stays silent when the endpoint fails — a tool call must not depend on it', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));

        await expect(client().recordToolCall('intent_save', 'error')).resolves.toBeUndefined();
    });

    it('stays silent on a non-2xx response', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429 })));

        await expect(client().recordToolCall('intent_export', 'ok')).resolves.toBeUndefined();
    });
});

describe('PathmodeClient.getIntentEvidence', () => {
    it('resolves the exact intent-scoped evidence endpoint', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            intentId: '11111111-1111-4111-8111-111111111111',
            evidence: [],
            evidenceTiers: { backing: 0, unreviewed: 0, assumption: 0, excluded: 0 },
            unresolvedEvidenceIds: [],
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new PathmodeClient({
            apiKey: 'pm_live_abc123',
            apiUrl: 'https://pathmode.test',
            workspaceId: 'w1',
        });

        const result = await client.getIntentEvidence('11111111-1111-4111-8111-111111111111');

        expect(fetchMock.mock.calls[0]?.[0]).toBe('https://pathmode.test/api/v1/intents/11111111-1111-4111-8111-111111111111/evidence');
        expect(result.evidenceTiers.excluded).toBe(0);
    });
});

describe('PathmodeClient.failRepoOnboarding', () => {
    it('reports a post-exchange CLI failure to the exact onboarding endpoint', async () => {
        const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new PathmodeClient({
            apiKey: 'pm_live_abc123',
            apiUrl: 'https://pathmode.test',
            workspaceId: 'w1',
        });

        await client.failRepoOnboarding('11111111-1111-4111-8111-111111111111');

        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://pathmode.test/api/v1/onboarding/repo/fail');
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body as string)).toEqual({ sessionId: '11111111-1111-4111-8111-111111111111' });
    });
});

describe('PathmodeClient adoption recovery', () => {
    it('steers a rejected choice-bearing create to a local draft without retrying or losing the server code', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const body = { code: 'REPO_ADOPTION_REQUIRED', error: 'Adopt the repository first' };
        const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 409 }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new PathmodeClient({ apiKey: 'pm_live_test', apiUrl: 'https://pathmode.test', workspaceId: 'w1' });
        await expect(client.createIntent({ title: 'Test', objective: 'Test adoption recovery', productChoices: [] })).rejects.toMatchObject({
            status: 409, code: body.code, body,
            message: expect.stringContaining('intent_save with localDraft: true'),
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('PathmodeClient billing errors', () => {
    it('preserves the quota details instead of describing a plan limit as a rejected key', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            error: 'plan_limit_reached',
            metric: 'intents',
            current: 3,
            limit: 3,
            plan: 'free',
        }), { status: 403 })));
        const client = new PathmodeClient({
            apiKey: 'pm_live_abc123',
            apiUrl: 'https://pathmode.test',
            workspaceId: 'w1',
        });

        await expect(client.createIntent({
            title: 'Test',
            objective: 'Test the limit response',
        })).rejects.toMatchObject({
            status: 403,
            code: 'plan_limit_reached',
            body: {
                metric: 'intents',
                current: 3,
                limit: 3,
                plan: 'free',
            },
            message: expect.stringContaining('3 of 3 used on the free plan'),
        });
        expect(consoleError).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });
});

describe('get_intent review-feedback deployment compatibility', () => {
    const intent = { id: '11111111-1111-4111-8111-111111111111', origin: 'agent', specAuthority: 'repo', title: 'Cancellation' };
    const client = () => new PathmodeClient({ apiUrl: 'http://fixture.test', apiKey: 'test-key', workspaceId: 'workspace' });
    it('keeps the proposal readable on an older server without treating a missing ledger as empty', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/review-feedback')
            ? Response.json({ error: 'Not found' }, { status: 404 }) : Response.json(intent)));
        expect(await client().getIntentWithReviewFeedback(intent.id)).toMatchObject({ ...intent, reviewFeedback: { available: false, reason: expect.stringContaining('Do not assume') } });
    });
    it('includes real feedback and does not suppress an unavailable ledger or a missing intent', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/review-feedback') ? { feedback: [{ body: 'Keep the date' }] } : intent));
        vi.stubGlobal('fetch', fetch);
        expect(await client().getIntentWithReviewFeedback(intent.id)).toMatchObject({ reviewFeedback: { feedback: [{ body: 'Keep the date' }] } });
        fetch.mockImplementation(async url => url.endsWith('/review-feedback') ? Response.json({ error: 'Unavailable' }, { status: 503 }) : Response.json(intent));
        await expect(client().getIntentWithReviewFeedback(intent.id)).rejects.toMatchObject({ status: 503 });
        fetch.mockImplementation(async () => Response.json({ error: 'Not found' }, { status: 404 }));
        await expect(client().getIntentWithReviewFeedback(intent.id)).rejects.toMatchObject({ status: 404 });
    });
});
