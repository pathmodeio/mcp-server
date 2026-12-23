import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAdopt } from './adopt';
import { loadConfig } from './api-client';
import { saveProjectConnection } from './project-config';
import { pushSpec } from './push-spec';

vi.mock('./api-client', () => ({
    loadConfig: vi.fn(() => null),
    PathmodeClient: class { completeRepoOnboarding = vi.fn(async () => ({})); },
}));
vi.mock('./local-reader', async importOriginal => ({
    ...await importOriginal<typeof import('./local-reader')>(),
    readIntentFile: () => ({ title: 'Intent', objective: 'Help users', outcomes: [] }),
    readIntentMeta: () => ({ id: 'local-intent' }),
}));
vi.mock('./project-config', () => ({
    saveProjectConnection: vi.fn(), ensureProjectMcpConfig: vi.fn(), storedOriginCredentials: vi.fn(() => []),
}));
vi.mock('./push-spec', () => ({
    pushSpec: vi.fn(async () => ({ ok: true, canonicalId: 'hosted-intent', sourceUrl: 'https://pathmode.io/intent/hosted-intent' })),
}));

const fetchMock = vi.fn();
const argv = ['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`];
beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadConfig).mockReturnValue(null);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('adopt command exchange', () => {
    it('explains how to recover from the key cap with no configured credential', async () => {
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'API_KEY_CAP_REACHED', error: 'cap' }), { status: 403 }));
        await expect(runAdopt(argv)).rejects.toThrow(/PATHMODE_API_KEY.*write access.*revoke an unused key/);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
        expect(saveProjectConnection).not.toHaveBeenCalled();
        expect(pushSpec).not.toHaveBeenCalled();
    });

    it('sends and persists the existing credential when exchange reuses it', async () => {
        const config = { apiKey: 'pm_live_existing', apiUrl: 'https://pathmode.io', workspaceId: 'workspace-1' };
        vi.mocked(loadConfig).mockReturnValue(config);
        fetchMock.mockResolvedValue(new Response(JSON.stringify({
            apiKey: null, reusedCredential: true, apiUrl: config.apiUrl,
            sessionId: 'session-1', workspaceId: config.workspaceId, workspaceName: 'Workspace',
            productId: 'product-1', productName: 'Product',
        })));
        await runAdopt(argv);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer pm_live_existing');
        expect(saveProjectConnection).toHaveBeenCalledWith(config);
        expect(pushSpec).toHaveBeenCalledTimes(1);
    });
});
