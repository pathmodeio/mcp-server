import { acquireConnectLock, agentConnect, connectWait, pendingFile, recordPendingIdentity } from './agent-connect';
import { repoChoiceProposalsForAdoption, readRepoChoices } from '../../intentspec-format/repoChoices';
import type { BriefChoice } from '../../intentspec-format/briefChoices';
import { computeReadinessVerdict, formatReadinessFrontmatter } from './readiness';
import fs from 'fs';
import path from 'path';
import { loadConfig, PathmodeClient, type PathmodeConfig } from './api-client';
import { parseIntentMarkdown, readIntentFile, readIntentMeta } from './local-reader';
import { listRelative, locateIntentFile } from './intent-file-location';
import { replaceFile } from './replace-file';
import { writeEscapes } from './write-confinement';
import { pushSpec } from './push-spec';
import { ensureProjectMcpConfig, loadProjectConnection, saveProjectConnection, storedOriginCredentials } from './project-config';
import { clientHeaders } from './client-identity';
import { callCommand, cliCommand, shellArg } from './cli-command';
import { browserTabHandoff, guestQuestionHandoff, handoffMessages } from './handoff-messages';
import { bodyFingerprint, contentFingerprint, fieldFingerprints } from './intent-file-writer';
import { readingWarnings } from '../../intentspec-format/unreadText';

const CODE_RE = /^pm_adopt_[A-Za-z0-9_-]{32}$/;

export interface ExchangeResult {
    adoptedIntentId?: string;
    apiKey?: string | null;
    reusedCredential?: boolean;
    apiUrl: string;
    sessionId: string;
    workspaceId: string;
    workspaceName: string;
    productId: string;
    productName: string;
}

export function isAdoptCommand(argv = process.argv): boolean {
    return argv.includes('adopt');
}

function getAdoptCode(argv = process.argv): string | undefined {
    const index = argv.findIndex(arg => arg === 'adopt');
    return index < 0 ? undefined : argv.slice(index + 1).find(arg => CODE_RE.test(arg));
}

/**
 * The intent file to adopt: `--file=<path>` when given, else the one the preflight graded (the
 * root intent.md, else the single one in intent/). The file is written back, so a named path must
 * stay inside the directory adoption runs in.
 */
export function adoptTarget(argv = process.argv, cwd = process.cwd()): string {
    const fileArg = argv.find(arg => arg.startsWith('--file='));
    if (fileArg) {
        const target = path.resolve(cwd, fileArg.slice('--file='.length));
        const rel = path.relative(cwd, target);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('--file must name an intent file inside this directory.');
        }
        return target;
    }
    const located = locateIntentFile(cwd);
    if (located.kind === 'ambiguous') {
        throw new Error(`This repository keeps more than one intent file in intent/ (${listRelative(cwd, located.paths)}). `
            + `Pass the one to adopt with --file, e.g. ${shellArg(`--file=${listRelative(cwd, located.paths.slice(0, 1))}`)}`);
    }
    return located.kind === 'found' ? located.path : path.join(cwd, 'intent.md');
}

/**
 * `--handoff`: adopt was started because the person said a colleague decides the draft's open
 * choices (intent/local-handoff/intent.md). It needs `--request-file`, the person's original
 * request kept word for word beside the draft, which is attached to the hosted intent so the
 * colleague sees it beside the agent's reading. Both are checked before any approval is
 * requested, so a bad path never costs the person a browser round trip.
 */
export function handoffRequest(argv = process.argv, cwd = process.cwd()): { title: string; text: string } | null {
    if (!argv.includes('--handoff')) return null;
    const arg = argv.find(item => item.startsWith('--request-file='));
    if (!arg) throw new Error('--handoff needs --request-file=<the file that holds the person\'s original request, word for word>.');
    const target = path.resolve(cwd, arg.slice('--request-file='.length));
    const rel = path.relative(cwd, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('--request-file must name a file inside this directory.');
    if (!fs.existsSync(target) || !fs.lstatSync(target).isFile()) throw new Error(`--request-file ${rel} is not a regular file.`);
    // A folder in the path can be a committed link: this file is sent to the workspace, so the real
    // one must be in the repository too (security audit 2026-12-23, S1-19).
    const real = path.relative(fs.realpathSync(cwd), fs.realpathSync(target));
    if (real.startsWith('..') || path.isAbsolute(real)) throw new Error(`--request-file ${rel} leads outside this directory through a symbolic link.`);
    const text = fs.readFileSync(target, 'utf8');
    if (!text.trim()) throw new Error(`--request-file ${rel} is empty; it must hold the person's original request.`);
    return { title: path.basename(target), text };
}

/** What the agent does once the handoff's review is in place. Read by the agent from stdout. */
export function handoffNextLines(opts: { sourceUrl: string; file: string; argv?: string[]; context?: unknown; /** This run ended in a browser approval, so its tab shows the question. */ approvalTab?: boolean }): string[] {
    const listen = `${cliCommand('watch-review', opts.argv ?? process.argv)} ${shellArg(`--file=${opts.file}`)} --keyless`;
    const inTab = opts.approvalTab ? browserTabHandoff(opts.sourceUrl, opts.context) : [];
    const messages = opts.approvalTab ? [] : handoffMessages(opts.sourceUrl, opts.context);
    return [
        `PATHMODE_HANDOFF_READY: the workspace proposal is at ${opts.sourceUrl}. `
            + (inTab.length ? 'The colleague gets the question from the browser tab, as below.'
                : messages.length ? 'Give the developer the paste-ready messages below to send to the colleague who decides each question. Do not answer those choices yourself.'
                : 'There are no question messages in this handoff. Open the workspace proposal to check the review.'),
        ...(inTab.length ? ['', ...inTab, ''] : []),
        ...(messages.length ? ['', messages.join('\n\n'), '', guestQuestionHandoff] : []),
        `Then, if you can run a background command, start "${listen} --build" in the background if the person asked you to implement the change, or "${listen} --no-build" if they asked only for a proposal, `
            + `tell the person you are listening for the answers, and end the turn; otherwise stop for review. Restart it without --build or --no-build when a line tells you to. `
            + 'The coding tool does not need a restart for this. Sent answers are not approval, and a prepared review never permits building.',
    ];
}

async function attachHandoffRequest(client: PathmodeClient, intentId: string, request: { title: string; text: string }, sourceUrl: string): Promise<void> {
    try {
        await client.attachOriginalRequest(intentId, request);
    } catch (error) {
        throw new Error(`The repository is connected and the open choices are at ${sourceUrl}, but the original request was not attached (${error instanceof Error ? error.message : String(error)}). `
            + 'Run the same adopt command again to attach it; nothing is duplicated. Do not give the person the link until it succeeds.');
    }
}

function apiOrigin(argv = process.argv): string {
    const apiArg = argv.find(arg => arg.startsWith('--api-url='));
    if (apiArg) return apiArg.slice('--api-url='.length).replace(/\/$/, '');
    return argv.includes('--staging') ? 'https://staging.pathmode.io' : 'https://pathmode.io';
}

async function exchangeCode(code: string, origin: string, existing?: PathmodeConfig | null): Promise<ExchangeResult> {
    const response = await fetch(`${origin}/api/v1/onboarding/repo/exchange`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...clientHeaders(),
            ...(existing?.apiKey ? { Authorization: `Bearer ${existing.apiKey}` } : {}),
        },
        body: JSON.stringify({ code }),
    });
    const body = await response.json().catch(() => ({})) as Partial<ExchangeResult> & { error?: string; code?: string };
    if (!response.ok || !body.sessionId || !body.workspaceId || !body.productId) {
        if (body.code === 'API_KEY_CAP_REACHED') {
            throw new Error('This workspace has reached its API key limit. Run adopt with PATHMODE_API_KEY set to an existing key owned by your user for this workspace with write access, or revoke an unused key in workspace settings and retry.');
        }
        throw new Error(body.error || `Adoption code exchange failed (${response.status})`);
    }
    if (!body.apiKey && !body.reusedCredential) throw new Error('The adoption exchange returned no credential.');
    return body as ExchangeResult;
}

/**
 * The keys this machine can present as already held at `origin`, best first: the configured key
 * when it is for this origin, then the ones earlier adoptions stored for other repositories at
 * this origin. A free plan has one key per workspace, so without them a person's second repository
 * was offered to replace (delete) the key their first repository uses. An empty PATHMODE_API_KEY
 * still yields the stored ones: it keeps MCP sessions keyless, while adopt is an explicit connect.
 */
export function heldCredentials(current: PathmodeConfig | null, origin: string, homeDir?: string): PathmodeConfig[] {
    const configured = current?.apiKey && current.apiUrl.replace(/\/$/, '') === origin ? [current] : [];
    return [...configured, ...storedOriginCredentials(origin, homeDir).filter(stored => stored.apiKey !== current?.apiKey)];
}

/** The code exchange, trying each held key in turn. A key for another workspace leaves the code unused. */
async function exchangeWithHeldKey(code: string, origin: string, held: PathmodeConfig[]): Promise<{ exchange: ExchangeResult; presented: PathmodeConfig | null }> {
    for (const candidate of held) {
        try {
            return { exchange: await exchangeCode(code, origin, candidate), presented: candidate };
        } catch (error) {
            // A valid key for a different workspace is not useful for this adoption, but it
            // must not block minting the correctly scoped project credential.
            if (!(error instanceof Error && (error.message.includes('different workspace') || error.message.includes('Invalid API key')))) throw error;
        }
    }
    return { exchange: await exchangeCode(code, origin, null), presented: null };
}

/** Add cloud identity to the existing frontmatter without reformatting the user's spec body. */
export function patchAdoptedIntentFrontmatter(
    filePath: string,
    values: { id: string; specVersion?: string; sourceUrl: string; origin?: string | null; authorization?: string | null; authorizationNote?: string | null; productChoices?: BriefChoice[]; readiness?: string;
        sync?: { draftFingerprint: string; repoBodyRevision: string } },
    /** The repository the write must stay inside, checked again here: a browser approval can take minutes. */
    root?: string,
): void {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
        throw new Error('Refusing to update a symbolic-link intent.md. Use a regular file inside the repository.');
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const newline = raw.includes('\r\n') ? '\r\n' : '\n';
    if (!raw.startsWith(`---${newline}`)) {
        throw new Error('intent.md must start with YAML frontmatter before it can be adopted.');
    }
    const close = raw.indexOf(`${newline}---`, 4);
    if (close < 0) throw new Error('intent.md has an unterminated YAML frontmatter block.');
    const headerEnd = 3 + newline.length;

    const managed = new Set(['id', 'specVersion', 'source', 'origin', 'authorization', 'authorizationNote']);
    if (values.productChoices !== undefined) { managed.add('productChoices'); managed.add('readiness'); }
    if (values.sync) {
        for (const key of ['repoBodyRevision', 'syncedBody', 'syncedFields']) managed.add(key);
    }
    let dropping = false;
    const lines = raw.slice(headerEnd, close).split(/\r?\n/).filter(line => {
        const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):/);
        if (match) dropping = managed.has(match[1]);
        return !dropping;
    });
    const add = (key: string, value: string | null | undefined) => {
        if (value !== undefined && value !== null && value !== '') lines.push(`${key}: ${JSON.stringify(value)}`);
    };
    add('id', values.id);
    add('specVersion', values.specVersion);
    add('source', values.sourceUrl);
    add('origin', values.origin);
    add('authorization', values.authorization);
    add('authorizationNote', values.authorizationNote);
    if (values.productChoices !== undefined) {
        lines.push(`productChoices: ${JSON.stringify(values.productChoices)}`);
        add('readiness', values.readiness);
    }

    const render = () => `---${newline}${lines.join(newline)}${raw.slice(close)}`;
    // This is the baseline for a later guarded pull, not authorization. Only mark it
    // when the managed fields still match the draft that was sent for adoption.
    if (values.sync && contentFingerprint(raw) === values.sync.draftFingerprint) {
        const patched = parseIntentMarkdown(render());
        add('repoBodyRevision', values.sync.repoBodyRevision);
        add('syncedBody', bodyFingerprint(patched));
        lines.push(`syncedFields: ${JSON.stringify(fieldFingerprints(patched))}`);
    }
    replaceFile(filePath, render(), { root });
}

export async function runAdopt(argv = process.argv): Promise<void> {
    const code = getAdoptCode(argv);
    const positional = argv.slice(argv.indexOf('adopt') + 1).filter(arg => !arg.startsWith('--'));
    if (!code && positional.length) throw new Error('Invalid adoption code. Run adopt without a code to request browser approval.');
    const waitMs = connectWait(argv);
    const handoff = handoffRequest(argv);

    const filePath = adoptTarget(argv);
    // Adoption writes the file back; a symlinked folder must not carry that write elsewhere.
    const escape = writeEscapes(filePath, process.cwd());
    if (escape) throw new Error(`Refusing to adopt: ${escape}`);
    if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
        throw new Error('Refusing to adopt a symbolic-link intent.md. Use a regular file inside the repository.');
    }
    const intent = readIntentFile(filePath);
    const meta = readIntentMeta(filePath);
    if (!intent || !meta?.id) {
        throw new Error('No valid intent.md with an id was found in this directory or its intent/ folder.');
    }
    const draftFingerprint = handoff ? bodyFingerprint(intent) : undefined;
    console.log('');
    console.log('Pathmode repo adoption');
    console.log('──────────────────────');
    console.log(`  ✓ Read ${listRelative(process.cwd(), [filePath])} — ${intent.title}`);
    // Only fields are uploaded, so say now what the workspace will not get.
    const notUploaded = readingWarnings(intent, []);
    if (notUploaded.length) console.log(['  ⚠ This text is in no spec field, so it is not uploaded:', ...notUploaded].join('\n    - '));
    process.stdout.write('  Connecting…');

    const origin = apiOrigin(argv);
    const current = loadConfig();
    const pending = pendingFile(path.dirname(filePath));
    const release = !code ? acquireConnectLock(pending) : () => {};
    try {
        // A completed adoption has no pending receipt. Verify the bound record without
        // replaying its body; revoked credentials can start a fresh approval instead.
        if (!code && !fs.existsSync(pending) && meta.specVersion) {
            const bound = loadProjectConnection();
            if (bound?.apiUrl.replace(/\/$/, '') === origin) {
                const response = await fetch(`${origin}/api/v1/intents/${encodeURIComponent(meta.id)}`, {
                    headers: { Authorization: `Bearer ${bound.apiKey}`, ...clientHeaders() }, signal: AbortSignal.timeout(10_000),
                });
                if (response.ok) {
                    const record = await response.json() as { id?: string; specAuthority?: string; context?: unknown };
                    if (record.id === meta.id && record.specAuthority === 'repo') {
                        console.log(` Already connected — ${origin}/intent/${meta.id}`);
                        // A handoff retried after the request failed to attach lands here: attach
                        // it now (an attached request is not duplicated) and give the next steps.
                        if (handoff) {
                            const sourceUrl = `${origin}/intent/${meta.id}`;
                            await attachHandoffRequest(new PathmodeClient(bound), meta.id, handoff, sourceUrl);
                            console.log('');
                            for (const next of handoffNextLines({ sourceUrl, file: path.relative(process.cwd(), filePath), argv, context: record.context })) console.log(next);
                        }
                        return;
                    }
                } else if (![401, 403, 404].includes(response.status)) {
                    throw new Error(`Could not verify the existing connection (${response.status}). Retry adopt; no new request was started.`);
                }
            }
        }
        const productChoices = repoChoiceProposalsForAdoption(intent.context);
        const held = heldCredentials(current, origin);
        // Agent-started connect records one held key at start, so it presents the best one.
        const { exchange, presented } = code
            ? await exchangeWithHeldKey(code, origin, held)
            : { exchange: await agentConnect({ file: pending, intentId: meta.id, origin, existing: held[0] ?? null, waitMs, ...(handoff ? { trigger: 'open_choice_handoff' as const } : {}) }), presented: held[0] ?? null };
        console.log(' ✓');
        console.log(`  ✓ Destination confirmed — ${exchange.workspaceName} / ${exchange.productName}`);
        const apiKey = exchange.apiKey || presented?.apiKey;
        if (!apiKey) throw new Error('No repository credential is available after adoption exchange.');
        const config: PathmodeConfig = {
            apiKey,
            apiUrl: exchange.apiUrl,
            workspaceId: exchange.workspaceId,
        };
        // Persist immediately after the one-time exchange. If a later network call fails, the
        // credential remains recoverable from this repo without minting a duplicate key.
        saveProjectConnection(config);
        ensureProjectMcpConfig();
        console.log('  ✓ Credential stored outside the repository');
        console.log('  ✓ Pathmode project entries added without the credential');

        const client = new PathmodeClient(config);
        if (productChoices && (await client.getWorkspace()).capabilities?.repoChoiceReview !== 1) {
            throw new Error('This server cannot adopt open choices yet. Your local choices were preserved; retry after the release.');
        }
        console.log('  • Creating and linking the hosted intent…');
        let linked: { canonicalId: string; sourceUrl: string; context?: unknown } | undefined;
        try {
            if (exchange.adoptedIntentId && exchange.adoptedIntentId !== meta.id) {
                throw new Error('This adoption session belongs to a different intent. Use its original intent.md.');
            }
            // A committed completion may lose its response. Do not replay the old local body
            // over the adopted revision just to repair its choice frontmatter.
            const pushed = exchange.adoptedIntentId
                ? { ok: true as const, canonicalId: exchange.adoptedIntentId, sourceUrl: `${origin}/intent/${exchange.adoptedIntentId}` }
                : await pushSpec({
                client,
                id: meta.id,
                ...(meta.specVersion ? { existingSpecVersion: meta.specVersion } : {}),
                destinationWorkspaceId: exchange.workspaceId,
                payload: {
                    title: intent.title,
                    objective: intent.objective,
                    ...(intent.currentState ? { currentState: intent.currentState } : {}),
                    outcomes: intent.outcomes,
                    constraints: intent.constraints,
                    healthMetrics: intent.healthMetrics,
                    edgeCases: intent.edgeCases,
                    verification: intent.verification,
                    ...(intent.scope ? { scope: intent.scope } : {}),
                    productId: exchange.productId,
                },
                decisions: intent.decisions,
                implementationContext: intent.implementationContext,
                onIdentitySettled: settled => {
                    if (!code) recordPendingIdentity(pending, settled.canonicalId);
                    patchAdoptedIntentFrontmatter(filePath, {
                        id: settled.canonicalId,
                        specVersion: settled.specVersion,
                        sourceUrl: settled.sourceUrl,
                        origin: settled.origin,
                        authorization: settled.authorization,
                        authorizationNote: settled.authorizationNote,
                    }, process.cwd());
                },
            });

            if (!pushed.ok) throw new Error(pushed.error);
            const completed = await client.completeRepoOnboarding(exchange.sessionId, pushed.canonicalId, productChoices);
            if (productChoices) {
                const canonical = completed.adoptedIntent;
                if (!canonical || canonical.repoChoiceReviewVersion !== 1 || canonical.specAuthority !== 'repo') {
                    throw new Error('Adoption did not return its canonical choices. Retry the same adoption; local choices were preserved.');
                }
                const choices = readRepoChoices(canonical.context);
                if (!productChoices.every(proposal => choices.some(choice => choice.id === proposal.id))) {
                    throw new Error('The adopted response omitted a choice. Retry the same adoption; local choices were preserved.');
                }
                patchAdoptedIntentFrontmatter(filePath, {
                    id: canonical.id, specVersion: canonical.specVersion, sourceUrl: pushed.sourceUrl,
                    origin: canonical.origin, authorization: canonical.authorization, authorizationNote: canonical.authorizationNote,
                    productChoices: choices, readiness: formatReadinessFrontmatter(computeReadinessVerdict(canonical)),
                    ...(draftFingerprint && canonical.repoBodyRevision && !exchange.adoptedIntentId
                        ? { sync: { draftFingerprint, repoBodyRevision: canonical.repoBodyRevision } } : {}),
                }, process.cwd());
            }

            if (!code) fs.rmSync(pending, { force: true });
            console.log('  ✓ Hosted intent linked');
            console.log(`  ${pushed.sourceUrl}`);
            linked = { ...pushed, context: completed.adoptedIntent?.context };
        } catch (error) {
            // This cannot repair the CLI's error, but it turns the browser's indefinite spinner
            // into an actionable terminal state. Do not hide the original failure if reporting fails.
            if (code && !productChoices) await client.failRepoOnboarding(exchange.sessionId).catch(() => undefined);
            throw error;
        }

        // Outside the onboarding's failure handler: adoption is complete by now, so a failed attach
        // must not mark it failed. With the receipt gone, rerunning adopt takes the
        // already-connected path above, which attaches without replaying the onboarding.
        if (handoff && linked) {
            await attachHandoffRequest(client, linked.canonicalId, handoff, linked.sourceUrl);
            console.log('  ✓ Original request attached');
            console.log('');
            for (const next of handoffNextLines({ sourceUrl: linked.sourceUrl, file: path.relative(process.cwd(), filePath), argv, context: linked.context, approvalTab: true })) console.log(next);
            return;
        }

        // Open choices are what the connection was for, whether or not the agent remembered --handoff.
        const inTab = linked ? browserTabHandoff(linked.sourceUrl, linked.context) : [];
        if (inTab.length) {
            console.log('');
            console.log('Questions to send');
            for (const next of inTab) console.log(next);
        }

        console.log('');
        console.log('What changed');
        console.log(productChoices ? '  • intent.md remains authoritative; cloud identity and canonical choice frontmatter were updated' : '  • intent.md remains authoritative; only its cloud identity frontmatter changed');
        console.log('  • Project connection files contain no Pathmode credential');
        console.log('  • The hosted record is ready for human review and authorization');
        console.log('');
        console.log('Next');
        console.log('  Keep the browser page open; it moves on automatically.');
        // The session that ran this has no connected tools yet, but it can finish the review anyway.
        const attach = callCommand('attach_original_request', [...argv.slice(0, 2), 'adopt', `--file=${path.relative(process.cwd(), filePath)}`]);
        console.log(`  An agent can go on in this session without a restart: run "${attach} --input=<JSON file>" with {"title": "...", "text": "<the original request, word for word>"}, and follow its reply.`);
        console.log('  Restart your coding tool when it suits you, so new sessions load the connected Pathmode tools.');
        console.log('');
    } finally { release(); }
}
