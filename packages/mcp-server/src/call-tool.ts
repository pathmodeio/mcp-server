import { readFileSync } from 'fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { adoptTarget } from './adopt';
import { callCommand } from './cli-command';
import { readIntentMeta } from './local-reader';

/**
 * `call <tool>`: run one connected Pathmode tool from the shell.
 *
 * A coding session chooses its tools when it starts. A first review connects the repository while
 * that session runs, so its server stays in local mode: it has no get_review_feedback, and its own
 * intent_save changes only the file. The key is on disk by then, so a new process can do the work.
 * This runs the real server and tool in one process; no check is copied here, and the tool refuses
 * what it would refuse over MCP.
 */

export function isCallCommand(argv = process.argv): boolean {
    return argv[2] === 'call';
}

export interface CallOutput {
    text: string;
    failed: boolean;
}

type Args = Record<string, unknown>;
interface ToolInfo { name: string; description?: string; inputSchema: { properties?: Record<string, unknown> } }

function record(value: unknown): Args | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Args : null;
}

/** `key=value` for text, `--input=<file>` or `--input=-` for JSON. A `key=value` wins. */
export function callArguments(argv: string[], tool: ToolInfo, read: (source: string) => string): Args {
    const input = argv.find(arg => arg.startsWith('--input='))?.slice('--input='.length);
    let args: Args = {};
    if (input !== undefined) {
        let parsed: unknown;
        try { parsed = JSON.parse(read(input === '-' ? '-' : input)); } catch (error) {
            throw new Error(`--input could not be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
        const object = record(parsed);
        if (!object) throw new Error('--input must hold one JSON object with the tool\'s arguments.');
        args = { ...object };
    }
    for (const arg of argv.slice(4)) {
        if (arg.startsWith('--')) continue;
        const at = arg.indexOf('=');
        if (at < 1) throw new Error(`Unexpected argument ${JSON.stringify(arg)}. Pass text as name=value and anything else with --input=<JSON file>.`);
        const name = arg.slice(0, at);
        const property = record(tool.inputSchema.properties?.[name]);
        if (!property) throw new Error(`${tool.name} has no argument ${JSON.stringify(name)}.`);
        if (property.type !== 'string') throw new Error(`${name} is not a text argument. Pass it with --input=<JSON file>.`);
        args[name] = arg.slice(at + 1);
    }
    return args;
}

/** What the intent file already says, so the agent does not copy ids and revisions by hand. */
export function fillFromIntentFile(tool: ToolInfo, args: Args, file: () => string, fileNamed: boolean): Args {
    const filled = { ...args };
    const has = (name: string) => !!tool.inputSchema.properties?.[name];
    const meta = () => readIntentMeta(file());
    // With an id, check_intent_readiness grades the workspace copy; here the file is the subject.
    if (has('intentId') && filled.intentId === undefined && tool.name !== 'check_intent_readiness') {
        const id = meta()?.id;
        if (id) filled.intentId = id;
    }
    if (fileNamed && filled.path === undefined && (tool.name === 'intent_save' || tool.name === 'check_intent_readiness')) filled.path = file();
    if (tool.name === 'respond_review_feedback' && filled.expectedRevision === undefined) {
        const revision = meta()?.repoBodyRevision;
        if (revision) filled.expectedRevision = revision;
    }
    // A draft or a replacement is a new intent, which must not take this one's id.
    const spec = tool.name === 'intent_save' && !filled.localDraft && !filled.overwrite ? record(filled.spec) : null;
    if (spec && spec.id === undefined) {
        const id = meta()?.id;
        if (id) filled.spec = { ...spec, id };
    }
    return filled;
}

export async function callTool(server: McpServer, options: { version: string; connected: boolean; argv?: string[]; cwd?: string; read?: (source: string) => string }): Promise<CallOutput> {
    const { version, connected, argv = process.argv, cwd = process.cwd() } = options;
    const read = options.read ?? ((source: string) => readFileSync(source === '-' ? 0 : source, 'utf8'));
    const failed = (why: string): CallOutput => ({ text: `PATHMODE_CALL_FAILED: ${why}`, failed: true });
    if (!connected) return failed('No Pathmode key is configured for this repository. Run adopt first.');
    const client = new Client({ name: 'pathmode-cli', version });
    const [near, far] = InMemoryTransport.createLinkedPair();
    try {
        await server.connect(far);
        await client.connect(near);
        const tools = (await client.listTools()).tools as ToolInfo[];
        const name = argv[3];
        const tool = tools.find(candidate => candidate.name === name);
        if (!tool) {
            return failed(`${name && !name.startsWith('--') ? `There is no tool named ${JSON.stringify(name)}` : 'Name the tool to run'}. Tools: ${tools.map(candidate => candidate.name).join(', ')}.`);
        }
        if (argv.includes('--schema')) return { text: `${tool.description ?? ''}\n${JSON.stringify(tool.inputSchema, null, 2)}`, failed: false };
        const args = fillFromIntentFile(tool, callArguments(argv, tool, read), () => adoptTarget(argv, cwd), argv.some(arg => arg.startsWith('--file=')));
        const result = await client.callTool({ name: tool.name, arguments: args });
        const text = (result.content as { type: string; text?: string }[]).map(part => part.text ?? `[${part.type}]`).join('\n');
        // The execution prompt goes on to name other connected tools this session does not have.
        const footer = tool.name === 'get_agent_prompt' && !result.isError
            ? `\n\n---\nThis session does not have the connected Pathmode tools the text above names. Run each one as "${callCommand('<tool>', argv)}", with text arguments as name=value and other arguments as JSON with --input=<file>. Add --schema to see a tool's arguments.`
            : '';
        return { text: text + footer, failed: result.isError === true };
    } catch (error) {
        return failed(error instanceof Error ? error.message : String(error));
    } finally {
        await client.close().catch(() => undefined);
    }
}
