import path from 'path';
import { loadConfig, PathmodeClient, type ApiIntent, type ApiIntentChangeRequest, type PathmodeConfig } from './api-client';
import { adoptTarget } from './adopt';
import { readIntentFile, readIntentMeta } from './local-reader';
import { guestResultLines, pushSpec, type PushSpecInput } from './push-spec';
import { pullIntentFile, type PullResult } from './revision-sync';
import { callCommand } from './cli-command';
import { APPLY_REVIEW_COMMAND, cliCommand, keylessSaveSteps, listenCommand, listenCursors, removalNote } from './watch-review';

/**
 * `apply-review`: apply a colleague's review answers to a connected intent.md from a coding session
 * that started keyless (intent/local-handoff/intent.md).
 *
 * After the open-choice handoff the session's MCP server is still in local mode: it never
 * registered get_agent_prompt, and its intent_save writes the file only. So the step the listener
 * names after PATHMODE_REVIEW_READY ("apply each with intent_save using its changeRequestId") could
 * not be taken there without restarting the coding tool, which is where a first-time handoff stops.
 *
 * Only requests the server applies from the request itself are applied here: product-choice
 * answers and decision-log edits. Those carry the reviewer's judgment exactly; the agent adds
 * nothing. A request that asks for spec text to change needs the agent's own edit and the
 * connected save, so it is named and left open with the `call` commands that make it (call-tool.ts),
 * never guessed at.
 */

export function isApplyReviewCommand(argv = process.argv): boolean {
    return argv[2] === APPLY_REVIEW_COMMAND;
}

/** Applied by the server from the request, without serializing local spec fields. */
const SERVER_APPLIED = new Set(['productChoices', 'decisions']);

export interface ApplyResult {
    kind: 'none' | 'done' | 'partial' | 'failed';
    applied: string[];
    left: ApiIntentChangeRequest[];
    line: string;
}

type ApplyClient = Pick<PathmodeClient, 'listIntentChangeRequests' | 'getIntent'> & PushSpecInput['client'];

export async function applyReview(options: {
    client: ApplyClient;
    file: string;
    root: string;
    label: string;
    listen: string;
    pullCommand: string;
    /** A connected tool, named as the shell command this session can run. */
    call?: (tool: string) => string;
}, deps: { push?: typeof pushSpec; pull?: typeof pullIntentFile } = {}): Promise<ApplyResult> {
    const push = deps.push ?? pushSpec;
    const pull = deps.pull ?? pullIntentFile;
    const { client, file, label, listen } = options;
    const call = options.call ?? (tool => callCommand(tool));
    const attribution: string[] = [];
    let waiting = '';
    const failed = (applied: string[], why: string): ApplyResult => ({
        kind: 'failed', applied, left: [],
        line: `PATHMODE_APPLY_FAILED: ${applied.length ? `applied ${applied.join(', ')}, then ` : ''}${why} `
            + attribution.join(' ') + (attribution.length ? ' ' : '') + waiting
            + 'Tell the person what failed. Do not edit intent.md by hand and do not answer the choices yourself.',
    });

    const meta = readIntentMeta(file);
    if (!meta?.id || !meta.specVersion) return failed([], `${label} is not connected to Pathmode, so there are no review answers for it.`);

    const review = await client.listIntentChangeRequests(meta.id, 'open');
    const waitingCount = review.guestAnswersWaiting ?? 0;
    if (waitingCount > 0) {
        waiting = waitingCount === 1 ? 'A guest answer is waiting for a workspace member to use it. '
            : `${waitingCount} guest answers are waiting for a workspace member to use them. `;
    }
    const guestQuestionIdsWaiting = new Set(review.guestQuestionIdsWaiting);
    const open = (review.changeRequests ?? []).filter(request => {
        if (request.guestAnswer) return request.authorPrincipal === 'session' && !!request.authorUserId && request.consumable === true;
        return request.targetField !== 'productChoices' || !request.targetItemId || !guestQuestionIdsWaiting.has(request.targetItemId)
            || (request.proposedValue as { action?: string } | undefined)?.action !== 'defer';
    });
    const applicable = open.filter(request => SERVER_APPLIED.has(request.targetField));
    const left = open.filter(request => !SERVER_APPLIED.has(request.targetField));
    if (!open.length) {
        return { kind: 'none', applied: [], left: [], line: `PATHMODE_APPLY_NONE: there are no open answers to apply. ${waiting}Run "${listen}" in the background again.` };
    }

    const applied: string[] = [];
    for (const request of applicable) {
        const intent = readIntentFile(file);
        const current = readIntentMeta(file);
        if (!intent || !current?.id || !current.specVersion) return failed(applied, `${label} could not be read.`);
        const result = await push({
            client,
            id: current.id,
            existingSpecVersion: current.specVersion,
            // Markdown can lose hosted details such as verification check IDs when parsed.
            // The exact request and revision fences tell the server what to apply.
            payload: {},
            changeRequest: { id: request.id, baseRepoBodyRevision: request.baseRepoBodyRevision },
            // The file is brought to the settled workspace body by the pull below, with the same
            // guarded writer the listener uses, rather than rendered from what was sent.
            onIdentitySettled: () => undefined,
        });
        if (!result.ok) return failed(applied, `the workspace refused ${request.id} (${request.targetField}): ${result.error}`);
        attribution.push(...guestResultLines(result));
        const pulled: PullResult = await pull({
            file, root: options.root, label, pullCommand: options.pullCommand, apiUrl: client.apiUrl,
            getIntent: (id: string) => client.getIntent(id) as Promise<ApiIntent>,
        }).catch((error): PullResult => ({ kind: 'failed', line: error instanceof Error ? error.message : String(error) }));
        applied.push(request.id);
        if (request.guestAnswer) {
            const { name, adoptedBy } = request.guestAnswer;
            const inline = (value: string) => JSON.stringify(value.replace(/\s+/g, ' ').trim());
            attribution.push(`Guest answer from ${inline(name)} (name not verified). Used by ${inline(adoptedBy)}.`);
        }
        if (pulled.kind !== 'updated' && pulled.kind !== 'unchanged') {
            return failed(applied, `${label} was not brought to the workspace body: ${pulled.line}`);
        }
        const removal = removalNote(pulled).trim();
        if (removal) attribution.push(removal);
    }

    // The reviewer was told their part is done and that the updated proposal will be sent to them, so
    // the follow-up is the person's to send, in the thread where the question was asked.
    const proposal = new URL(`/intent/${encodeURIComponent(meta.id)}`, client.apiUrl ?? 'https://www.pathmode.io').href;
    const done = applied.length
        ? `applied ${applied.length} ${applied.length === 1 ? 'answer' : 'answers'} from review to ${label} (${applied.join(', ')}). Rerun check_intent_readiness on ${label} and tell the person what changed. `
            + `Ask them to send the updated proposal, ${proposal}, in the same thread where they asked the question, to whoever approves it. Pathmode does not send it. `
        : '';
    const guest = (attribution.length ? attribution.join(' ') + ' ' : '') + waiting;
    if (!left.length) {
        return { kind: 'done', applied, left, line: `PATHMODE_APPLY_DONE: ${done}${guest}Then run "${listen}" in the background again.` };
    }
    const named = left.map(request => `${request.id} (${request.operation} ${request.targetField})`).join(', ');
    return {
        kind: 'partial', applied, left,
        line: `PATHMODE_APPLY_PARTIAL: ${done}${guest}${left.length} ${left.length === 1 ? 'request asks' : 'requests ask'} for the spec text to change: ${named}. `
            + `Tell the person, then read each one with "${call('list_intent_change_requests')}". `
            + `To apply one, ${keylessSaveSteps(call)} Add its exact changeRequestId and baseRepoBodyRevision beside spec, and change only what it asks for. `
            + `To turn one down, run "${call('reject_intent_change_request')}" with requestId=<id> and a concrete reason=<why>. `
            + `No restart is needed. Then run "${listen}" in the background again.`,
    };
}

/** The CLI entry. One line on stdout whatever happens; non-zero when nothing could be applied. */
export async function runApplyReview(argv = process.argv, cwd = process.cwd(), load: () => PathmodeConfig | null = loadConfig): Promise<ApplyResult> {
    const config = load();
    if (!config?.apiKey) {
        return { kind: 'failed', applied: [], left: [], line: 'PATHMODE_APPLY_FAILED: No Pathmode key is configured for this repository. Run adopt first.' };
    }
    const file = adoptTarget(argv, cwd);
    const listenArgv = [...argv.slice(0, 2), 'watch-review', ...argv.filter(arg => arg.startsWith('--file=')), ...listenCursors(argv), '--keyless'];
    return applyReview({
        client: new PathmodeClient(config) as unknown as ApplyClient,
        file, root: cwd, label: path.relative(cwd, file) || file,
        listen: listenCommand(listenArgv),
        pullCommand: cliCommand('pull', argv),
        call: tool => callCommand(tool, argv),
    });
}
