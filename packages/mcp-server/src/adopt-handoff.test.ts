import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const attach = vi.hoisted(() => vi.fn(async () => ({ created: true })));
const complete = vi.hoisted(() => vi.fn());
const draftContext = vi.hoisted(() => ({ context: undefined as unknown }));
vi.mock('./api-client', () => ({
    loadConfig: vi.fn(() => null),
    PathmodeClient: class {
        completeRepoOnboarding = complete;
        getWorkspace = vi.fn(async () => ({ capabilities: { repoChoiceReview: 1 } }));
        attachOriginalRequest = attach;
    },
}));
vi.mock('./local-reader', async importOriginal => ({
    ...await importOriginal<typeof import('./local-reader')>(),
    readIntentFile: () => ({ title: 'Intent', objective: 'Help users', outcomes: [], context: draftContext.context }),
    readIntentMeta: () => ({ id: 'local-intent' }),
}));
vi.mock('./project-config', () => ({
    saveProjectConnection: vi.fn(), ensureProjectMcpConfig: vi.fn(), storedOriginCredentials: vi.fn(() => []),
}));
vi.mock('./push-spec', () => ({
    pushSpec: vi.fn(async () => ({ ok: true, canonicalId: 'hosted-intent', sourceUrl: 'https://pathmode.io/intent/hosted-intent' })),
}));
import { handoffNextLines, handoffRequest, runAdopt } from './adopt';

let dir: string;
const fetchMock = vi.fn();
const exchange = {
    apiKey: 'pm_live_new', apiUrl: 'https://pathmode.io', sessionId: 'session-1', workspaceId: 'workspace-1',
    workspaceName: 'Workspace', productId: 'product-1', productName: 'Product',
};
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-handoff-'));
    vi.clearAllMocks();
    complete.mockResolvedValue({});
    draftContext.context = undefined;
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('handoff request file', () => {
    it('is not required without --handoff', () => {
        expect(handoffRequest(['node', 'pm', 'adopt'], dir)).toBeNull();
    });
    it('is required with --handoff, before any approval is requested', () => {
        expect(() => handoffRequest(['node', 'pm', 'adopt', '--handoff'], dir)).toThrow(/--request-file/);
    });
    it('must stay inside the directory and hold text', () => {
        expect(() => handoffRequest(['node', 'pm', 'adopt', '--handoff', '--request-file=../outside.md'], dir)).toThrow(/inside this directory/);
        fs.writeFileSync(path.join(dir, 'empty.md'), '  \n');
        expect(() => handoffRequest(['node', 'pm', 'adopt', '--handoff', '--request-file=empty.md'], dir)).toThrow(/empty/);
    });
    it('is read word for word', () => {
        fs.writeFileSync(path.join(dir, 'request.md'), 'Ask Maria  about refunds.\n');
        expect(handoffRequest(['node', 'pm', 'adopt', '--handoff', '--request-file=request.md'], dir))
            .toEqual({ title: 'request.md', text: 'Ask Maria  about refunds.\n' });
    });
});

describe('handoff next steps', () => {
    it('names a keyless listener for the same file and no coding-tool restart', () => {
        const lines = handoffNextLines({ sourceUrl: 'https://pathmode.io/intent/x', file: 'intent/a/intent.md', argv: ['node', '/usr/local/bin/pathmode-mcp', 'adopt'] });
        expect(lines[0]).toMatch(/^PATHMODE_HANDOFF_READY: .*https:\/\/pathmode\.io\/intent\/x/);
        expect(lines[1]).toContain('pathmode-mcp watch-review --file=intent/a/intent.md --keyless --build');
        expect(lines[1]).toContain('--keyless --no-build');
        expect(lines[1]).toMatch(/does not need a restart/);
        expect(lines.join(' ')).not.toMatch(/sign ?up|account|plan\b|trial/i);
    });

    it('gives the messages themselves when nothing was approved in this run', () => {
        const context = { briefChoices: [{
            id: 'access', question: 'When does access end?', state: 'open', recommendation: 'After the paid period.', alternative: 'Immediately.',
            reason: 'Keep paid access.', cost: 'Keep serving the customer.', reopenTrigger: 'The billing promise changes.',
            claims: [{ field: 'outcome', text: 'Access continues through the paid period.' }],
        }] };
        const options = { sourceUrl: 'https://pathmode.io/intent/x', file: 'intent.md', argv: ['node', '/usr/local/bin/pathmode-mcp', 'adopt'], context };
        expect(handoffNextLines(options).join('\n')).toContain('Answer this question: https://pathmode.io/intent/x?question=access');
        expect(handoffNextLines(options).join('\n')).not.toContain('browser tab');
        expect(handoffNextLines({ ...options, approvalTab: true }).join('\n')).not.toContain('Answer this question:');
    });
});

describe('adopt --handoff', () => {
    it('prints a focused message from the canonical choice after adoption and attachment', async () => {
        const name = `.handoff-intent-${process.pid}.md`;
        const intentPath = path.join(process.cwd(), name);
        const local = {
            id: 'access', question: 'Local wording', state: 'open',
            recommendation: 'After the paid period.', alternative: 'Immediately.',
            reason: 'Keep paid access.', cost: 'Keep serving the customer.', reopenTrigger: 'The billing promise changes.',
            claims: [{ field: 'outcome', text: 'Access continues through the paid period.' }],
        };
        const canonical = { ...local, question: 'When does access end?' };
        draftContext.context = { briefChoices: [local] };
        complete.mockResolvedValueOnce({ adoptedIntent: {
            id: 'hosted-intent', specAuthority: 'repo', repoChoiceReviewVersion: 1,
            title: 'Intent', objective: 'Help users', outcomes: [], context: { briefChoices: [canonical] },
        } });
        fs.writeFileSync(intentPath, '---\nid: local-intent\n---\nOriginal request.\n');
        try {
            fetchMock.mockResolvedValue(new Response(JSON.stringify(exchange)));
            await runAdopt(['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`, '--handoff', `--file=${name}`, `--request-file=${name}`]);
            const printed = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
            expect(printed).toContain('PATHMODE_HANDOFF_READY');
            expect(printed).toContain('go to that tab, select Create link for a teammate');
            expect(printed).toContain('- When does access end? https://pathmode.io/intent/hosted-intent?question=access');
            // A ready-made message here would carry a link that asks the colleague to sign in.
            expect(printed).not.toContain('Answer this question:');
            expect(printed).not.toContain('Local wording');
            expect(printed).not.toContain('Original request.');
        } finally { fs.rmSync(intentPath, { force: true }); }
    });

    it('points a plain adopt to the browser tab too, with the question pages as a fallback', async () => {
        const choice = {
            id: 'access', question: 'When does access end?', state: 'open',
            recommendation: 'After the paid period.', alternative: 'Immediately.',
            reason: 'Keep paid access.', cost: 'Keep serving the customer.', reopenTrigger: 'The billing promise changes.',
            claims: [{ field: 'outcome', text: 'Access continues through the paid period.' }],
        };
        const name = `.plain-adopt-${process.pid}.md`;
        const intentPath = path.join(process.cwd(), name);
        fs.writeFileSync(intentPath, '---\nid: local-intent\n---\nDraft.\n');
        draftContext.context = { briefChoices: [choice] };
        complete.mockResolvedValueOnce({ adoptedIntent: {
            id: 'hosted-intent', specAuthority: 'repo', repoChoiceReviewVersion: 1,
            title: 'Intent', objective: 'Help users', outcomes: [], context: { briefChoices: [choice] },
        } });
        try {
            fetchMock.mockResolvedValue(new Response(JSON.stringify(exchange)));
            await runAdopt(['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`, `--file=${name}`]);
            const printed = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
            expect(printed).toContain('Questions to send');
            expect(printed).toContain('select Create link for a teammate');
            expect(printed).toContain('- When does access end? https://pathmode.io/intent/hosted-intent?question=access');
            expect(attach).not.toHaveBeenCalled();
            expect(printed).toContain(`call attach_original_request --file=${name} --input=<JSON file>"`);
        } finally { fs.rmSync(intentPath, { force: true }); }
    });

    it('attaches the original request after linking and prints the handoff steps', async () => {
        const name = `.handoff-request-${process.pid}.md`;
        const requestPath = path.join(process.cwd(), name);
        fs.writeFileSync(requestPath, 'The original request.');
        try {
            fetchMock.mockResolvedValue(new Response(JSON.stringify(exchange)));
            await runAdopt(['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`, '--handoff', `--request-file=${name}`]);
            expect(attach).toHaveBeenCalledWith('hosted-intent', { title: name, text: 'The original request.' });
            const printed = vi.mocked(console.log).mock.calls.map(call => String(call[0]));
            expect(printed.some(line => line.startsWith('PATHMODE_HANDOFF_READY'))).toBe(true);
            expect(printed.some(line => line.includes('Restart your coding tool'))).toBe(false);
        } finally { fs.rmSync(requestPath, { force: true }); }
    });

    it('reports a failed attach as retryable and withholds the link', async () => {
        const name = `.handoff-request-fail-${process.pid}.md`;
        const requestPath = path.join(process.cwd(), name);
        fs.writeFileSync(requestPath, 'The original request.');
        attach.mockRejectedValueOnce(new Error('503'));
        try {
            fetchMock.mockResolvedValue(new Response(JSON.stringify(exchange)));
            await expect(runAdopt(['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`, '--handoff', `--request-file=${name}`]))
                .rejects.toThrow(/not attached.*Run the same adopt command again/);
            const printed = vi.mocked(console.log).mock.calls.map(call => String(call[0]));
            expect(printed.some(line => line.startsWith('PATHMODE_HANDOFF_READY'))).toBe(false);
        } finally { fs.rmSync(requestPath, { force: true }); }
    });
});
