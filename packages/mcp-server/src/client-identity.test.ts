/**
 * @vitest-environment node
 *
 * The client half of the delivery receipt (.claude/plans/delivery-receipt-contract.md, "The client
 * side"): every request names the client in a form the server records, and the revision header
 * travels only on an execute call whose local revision check passed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_HEADER, CLIENT_HEADER_PATTERN, REVISION_CHECK_HEADER, CHECKED_REVISION_HEADER } from '../../intentspec-format/executionDelivery';
import { PathmodeClient } from './api-client';
import { clientName } from './client-identity';

vi.mock('./project-config', () => ({ loadProjectConnection: () => null }));

const config = { apiKey: 'pm_live_test', apiUrl: 'https://pathmode.test', workspaceId: 'ws' };
const headersOf = (init: RequestInit | undefined) => new Headers(init?.headers as HeadersInit);

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('client identity', () => {
    it('names this package and its version in the form the server records', () => {
        const { version } = require('../package.json') as { version: string };
        expect(clientName()).toBe(`mcp-server/${version}`);
        // The server stores null for anything that fails this pattern; a mismatch would silently
        // erase every client name from the receipt.
        expect(clientName()).toMatch(CLIENT_HEADER_PATTERN);
    });

    it('is sent on ordinary API calls, beside the key', async () => {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: '11111111-1111-4111-8111-111111111111' }));
        vi.stubGlobal('fetch', fetchMock);
        await new PathmodeClient(config).getIntent('11111111-1111-4111-8111-111111111111');
        const headers = headersOf(fetchMock.mock.calls[0][1]);
        expect(headers.get(CLIENT_HEADER)).toBe(clientName());
        expect(headers.get('Authorization')).toBe('Bearer pm_live_test');
        expect(headers.get(REVISION_CHECK_HEADER)).toBeNull();
        expect(headers.get(CHECKED_REVISION_HEADER)).toBeNull();
    });

    it('sends the revision header only on an execute call whose local check passed', async () => {
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ prompt: 'p', json: {} }));
        vi.stubGlobal('fetch', fetchMock);
        const client = new PathmodeClient(config);
        const revision = 'a'.repeat(64);
        await client.getIntentPrompt('11111111-1111-4111-8111-111111111111', 'claude-code', 'execute', { checkedRevision: revision });
        await client.getIntentPrompt('11111111-1111-4111-8111-111111111111', 'claude-code', 'execute');
        await client.getIntentPrompt('11111111-1111-4111-8111-111111111111', 'claude-code', 'draft', { checkedRevision: revision });
        expect(headersOf(fetchMock.mock.calls[0][1]).get(REVISION_CHECK_HEADER)).toBe('matched');
        expect(headersOf(fetchMock.mock.calls[0][1]).get(CHECKED_REVISION_HEADER)).toBe(revision);
        expect(headersOf(fetchMock.mock.calls[0][1]).get(CLIENT_HEADER)).toBe(clientName());
        expect(headersOf(fetchMock.mock.calls[1][1]).get(REVISION_CHECK_HEADER)).toBeNull();
        expect(headersOf(fetchMock.mock.calls[1][1]).get(CHECKED_REVISION_HEADER)).toBeNull();
        expect(headersOf(fetchMock.mock.calls[2][1]).get(REVISION_CHECK_HEADER)).toBeNull();
        expect(headersOf(fetchMock.mock.calls[2][1]).get(CHECKED_REVISION_HEADER)).toBeNull();
    });
});
