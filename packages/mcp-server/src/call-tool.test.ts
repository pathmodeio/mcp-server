// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callTool, isCallCommand } from './call-tool';

const ID = '9c1e7a6b-5c4d-4e2a-8b4d-3f2a9c1e7a6b';
const REVISION = 'a'.repeat(64);
let dir: string;
let calls: { name: string; args: Record<string, unknown> }[];

function server() {
    const s = new McpServer({ name: 'pathmode', version: '1' });
    const tool = (name: string, inputSchema: Record<string, z.ZodType>, text = 'ok', isError = false) => s.registerTool(name, { description: `About ${name}`, inputSchema },
        async (args: Record<string, unknown>) => { calls.push({ name, args }); return { content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) }; });
    tool('get_review_feedback', { intentId: z.string() });
    tool('respond_review_feedback', { intentId: z.string(), feedbackId: z.string(), response: z.string(), expectedRevision: z.string() });
    tool('intent_save', { spec: z.object({ id: z.string().optional(), title: z.string() }), path: z.string().optional(), localDraft: z.boolean().optional(), overwrite: z.boolean().optional() });
    tool('check_intent_readiness', { intentId: z.string().optional(), path: z.string().optional() });
    tool('get_agent_prompt', { intentId: z.string(), mode: z.string().optional() }, 'Then call verify_implementation.');
    tool('refuses', {}, 'Not ready', true);
    return s;
}
const run = (args: string[], input?: unknown, connected = true) => callTool(server(), {
    version: '1', connected, cwd: dir, argv: ['node', '/usr/local/bin/pathmode-mcp', 'call', ...args], read: () => typeof input === 'string' ? input : JSON.stringify(input),
});

beforeEach(() => {
    calls = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-call-'));
    fs.writeFileSync(path.join(dir, 'intent.md'), `---\nid: "${ID}"\nspecVersion: "v1"\nrepoBodyRevision: "${REVISION}"\n---\n\n# Title\n`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('call <tool>', () => {
    it('claims only the subcommand', () => {
        expect(isCallCommand(['node', 'x', 'call', 'get_intent'])).toBe(true);
        expect(isCallCommand(['node', 'x', '--local'])).toBe(false);
    });

    it('takes the intent and the revision from intent.md', async () => {
        expect(await run(['get_review_feedback', '--file=intent.md'])).toEqual({ text: 'ok', failed: false });
        await run(['respond_review_feedback', '--file=intent.md', '--input=-'], { feedbackId: 'f1', response: 'Done' });
        expect(calls.map(c => c.args)).toEqual([{ intentId: ID }, { intentId: ID, feedbackId: 'f1', response: 'Done', expectedRevision: REVISION }]);
    });

    it('never replaces what the caller passed', async () => {
        await run(['respond_review_feedback', 'intentId=other', 'response=a=b', '--input=x.json'], { feedbackId: 'f1', response: 'Done', expectedRevision: 'r' });
        expect(calls[0].args).toEqual({ intentId: 'other', feedbackId: 'f1', response: 'a=b', expectedRevision: 'r' });
    });

    it('saves to the named file under its own id, and gives a new draft none', async () => {
        await run(['intent_save', '--file=intent.md', '--input=-'], { spec: { title: 'T' } });
        await run(['intent_save', '--input=-'], { spec: { title: 'T' }, localDraft: true, overwrite: true });
        expect(calls[0].args).toEqual({ spec: { title: 'T', id: ID }, path: path.join(dir, 'intent.md') });
        expect(calls[1].args).toEqual({ spec: { title: 'T' }, localDraft: true, overwrite: true });
    });

    it('checks the file, not the workspace copy', async () => {
        await run(['check_intent_readiness', '--file=intent.md']);
        expect(calls[0].args).toEqual({ path: path.join(dir, 'intent.md') });
    });

    it('says how to run the tools the execution prompt names', async () => {
        const { text } = await run(['get_agent_prompt', '--file=intent.md', 'mode=execute']);
        expect(calls[0].args).toEqual({ intentId: ID, mode: 'execute' });
        expect(text).toContain('Run each one as "pathmode-mcp call <tool> --file=intent.md"');
    });

    it('fails when the tool refuses, and passes its words through', async () => {
        expect(await run(['refuses'])).toEqual({ text: 'Not ready', failed: true });
    });

    it.each([
        ['no key', ['get_review_feedback'], undefined, false, /Run adopt first/],
        ['an unknown tool', ['nope'], undefined, true, /no tool named "nope"\. Tools: get_review_feedback/],
        ['no tool', [], undefined, true, /Name the tool to run/],
        ['bad JSON', ['intent_save', '--input=-'], '{', true, /could not be read as JSON/],
        ['a list', ['intent_save', '--input=-'], [], true, /one JSON object/],
        ['a stray word', ['get_agent_prompt', 'execute'], undefined, true, /Unexpected argument "execute"/],
        ['an unknown argument', ['get_agent_prompt', 'x=1'], undefined, true, /has no argument "x"/],
        ['a boolean as text', ['intent_save', 'localDraft=true'], undefined, true, /not a text argument/],
        ['a file outside', ['get_review_feedback', '--file=../intent.md'], undefined, true, /inside this directory/],
    ])('explains %s without running a tool', async (_name, args, input, connected, expected) => {
        const result = await run(args as string[], input, connected as boolean);
        expect(result.failed).toBe(true);
        expect(result.text).toMatch(expected as RegExp);
        expect(calls).toHaveLength(0);
    });

    it('reports arguments the tool does not accept', async () => {
        const result = await run(['respond_review_feedback', 'feedbackId=f1']);
        expect(result.failed).toBe(true);
        expect(result.text).toMatch(/response/);
        expect(calls).toHaveLength(0);
    });

    it('prints a tool’s arguments on request', async () => {
        const result = await run(['respond_review_feedback', '--schema']);
        expect(result.text).toContain('"feedbackId"');
        expect(calls).toHaveLength(0);
    });
});
