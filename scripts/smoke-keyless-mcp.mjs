/**
 * Keyless smoke test for @pathmode/mcp-server. Run before publishing:
 *
 *   npm run build --prefix packages/mcp-server && npm run smoke:mcp
 *
 * Drives the BUILT dist/index.js over real stdio exactly as Claude Code would, using the
 * advertised .mcp.json shape: no API key, no --local flag. The unit tests cover the pieces
 * (round-trip.test.ts, save-policy.test.ts); this covers the wiring they cannot reach —
 * mode inference from a missing config, which tools get registered, and the published binary.
 *
 * Exit criteria (.claude/plans/keyless-intent-preflight.md, Phase 0): a keyless user can save
 * twice in one session, restart, and get the same spec back with its verification loop and
 * decision log intact.
 */
import { spawn, execFileSync } from 'child_process';
import { createServer } from 'http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Defaults to the local build. Set PATHMODE_MCP_BIN to point at an installed copy instead,
// which is how you verify what users actually download after a publish:
//
//   npm i --prefix /tmp/verify @pathmode/mcp-server@latest
//   PATHMODE_MCP_BIN=/tmp/verify/node_modules/@pathmode/mcp-server/dist/index.js npm run smoke:mcp
const DIST = process.env.PATHMODE_MCP_BIN || path.join(REPO, 'packages/mcp-server/dist/index.js');

if (!existsSync(DIST)) {
    console.error(`\nNo server found at ${DIST}\nRun: npm run build --prefix packages/mcp-server\n`);
    process.exit(2);
}
console.log(`server:  ${DIST}`);

const projectDir = mkdtempSync(path.join(tmpdir(), 'pathmode-keyless-'));
const fakeHome = mkdtempSync(path.join(tmpdir(), 'pathmode-home-'));

let pass = 0, fail = 0;
const check = (ok, label, detail) => {
    if (ok) { pass++; console.log(`  ok   ${label}`); }
    else { fail++; console.log(`  FAIL ${label}${detail ? `\n         ${detail}` : ''}`); }
};

// Check the actual initialize response, not source text or skill files. Fieldnote run 2
// received this channel but its old guidance omitted the released no-intent workflow.
function checkNoIntentInstructions(instructions, mode) {
    // Claude Code cuts server instructions at 2,048 characters, and Codex keeps 1,000 bytes for an
    // Agent Plugins server (server-instructions.ts). Everything past a cap never reaches the agent.
    check(instructions.length <= 2048, `${mode} initialization fits the 2,048-character client cap (${instructions.length})`);
    const priority = Buffer.from(instructions, 'utf8').subarray(0, 1000).toString('utf8');
    check(/first call check_intent_readiness with no arguments/.test(priority), `${mode} initialization starts with repository preflight`);
    check(priority.includes('Preflight comes before product-code changes for an existing intent.md too'), `${mode} initialization keeps preflight before product code for an existing intent, within the first 1,000 bytes`);
    check(/If no intent\.md exists/.test(priority) && /read the actual request and relevant code for discovery/.test(priority) && /open productChoices/.test(priority), `${mode} initialization covers discovery and open choices when no intent exists`);
    check(/Call intent_save with localDraft: true/.test(priority) && /Save the draft, rerun check_intent_readiness/.test(priority) && /STOP before changing product code/.test(priority), `${mode} initialization requires save, preflight, and stop before implementation, within the first 1,000 bytes`);
    check(instructions.includes('lead your summary with NOT READY'), `${mode} initialization distinguishes field checks from permission to proceed`);
    check(instructions.includes('A failing or placeholder intent.md is an existing intent, not a missing file') && instructions.includes('STOP and ask one targeted question before calling intent_save'), `${mode} initialization asks before filling gaps in an existing intent`);
    check(instructions.includes('An intent.md for a different change does not cover the request: follow the note under its verdict.'), `${mode} initialization says an intent for a different change does not cover the request`);
    check(/run npx @pathmode\/mcp-server@latest adopt/.test(instructions) && /An API key alone does not establish repository ownership/.test(instructions), `${mode} initialization names the human adoption boundary`);
    check(!/watch-review|node \//.test(instructions), `${mode} initialization names no launch-dependent command, so its length does not vary`);
}

// Guidance moved out of the capped instructions arrives with the tool the agent is about to call.
// Claude Code caps a tool description at the same 2,048 characters unless the tool was loaded
// through tool search, so a description must not become the next place that gets cut.
function checkToolDescriptionsFit(tools, mode) {
    const over = tools.filter((t) => (t.description || '').length > 2048).map((t) => `${t.name} (${t.description.length})`);
    check(over.length === 0, `${mode} tool descriptions fit the 2,048-character client cap`, over.join(', '));
}

function checkNoIntentRefusal(text, mode) {
    check(text.includes('question, recommendation, reason, alternative, cost, reopenTrigger, and contingent claims') && text.includes('do not copy contingent claims into required outcomes'),
        `${mode} no-intent refusal carries the complete open choice proposal`, text.slice(0, 400));
    check(text.includes('a saved choice cannot be edited') && text.includes('Call intent_save with localDraft: true') && text.includes('STOP before changing product code'),
        `${mode} no-intent refusal carries save, preflight, and stop`);
    check(text.includes('verbatim original request in a separate file alongside intent.md') && text.includes('conversation history alone is not retention') && text.includes('Preserve any existing request file'),
        `${mode} no-intent refusal preserves the request in the repository`);
}

class McpSession {
    constructor({ env = {}, roots = null, cwd = projectDir } = {}) {
        // A real client answers roots/list; the server asks for it to learn which repository the
        // work is in. Null means "declares no roots capability", which is the majority case and
        // must report no repo id at all rather than guessing from the launch directory.
        this.roots = roots;
        this.proc = spawn('node', [DIST], {
            cwd,
            env: {
                PATH: process.env.PATH,
                HOME: fakeHome,          // no ~/.pathmode/config.json here
                USERPROFILE: fakeHome,
                PATHMODE_MCP_DEBUG: '1', // so we can assert the inferred mode
                // PATHMODE_API_KEY deliberately absent unless a session injects one
                ...env,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.buf = '';
        this.stderr = '';
        this.pending = new Map();
        this.proc.stdout.on('data', (d) => this.onData(d));
        this.proc.stderr.on('data', (d) => { this.stderr += d.toString(); });
        this.nextId = 1;
    }
    onData(chunk) {
        this.buf += chunk.toString();
        let nl;
        while ((nl = this.buf.indexOf('\n')) >= 0) {
            const line = this.buf.slice(0, nl).trim();
            this.buf = this.buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            // `!= null`, not a truthy check: the SDK numbers its own requests from 0, so a
            // truthy guard silently drops the very first server-to-client request.
            if (msg.method === 'roots/list' && msg.id != null) {
                this.proc.stdin.write(JSON.stringify({
                    jsonrpc: '2.0', id: msg.id,
                    result: { roots: (this.roots || []).map((p) => ({ uri: `file://${p}`, name: 'smoke' })) },
                }) + '\n');
                continue;
            }
            if (msg.id && this.pending.has(msg.id)) {
                this.pending.get(msg.id)(msg);
                this.pending.delete(msg.id);
            }
        }
    }
    send(method, params) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout on ${method}`)), 20000);
            this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
            this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }
    notify(method, params) {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }
    async init() {
        const res = await this.send('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: this.roots ? { roots: {} } : {},
            clientInfo: { name: 'keyless-smoke', version: '1.0.0' },
        });
        // The MCP instructions field is the first-run guidance the client injects
        // into the agent's context — sessions assert its mode-specific content.
        this.instructions = res.result?.instructions ?? '';
        // ncc inlines package.json at build time. Keep the initialized server version
        // so smoke catches a dist built before the package version was bumped.
        this.serverVersion = res.result?.serverInfo?.version ?? '';
        this.notify('notifications/initialized');
    }
    async call(name, args) {
        const r = await this.send('tools/call', { name, arguments: args });
        return r.result?.content?.map((c) => c.text).join('\n') ?? JSON.stringify(r.error);
    }
    async prompt(name, args) {
        const r = await this.send('prompts/get', { name, arguments: args });
        return r.result?.messages?.map((m) => m.content?.text).filter(Boolean).join('\n') ?? JSON.stringify(r.error);
    }
    close() { this.proc.kill(); }
}

const PRODUCT_CHOICE = {
    id: 'pricing', state: 'deferred', question: 'Current or historical price?',
    recommendation: 'Current price', alternative: 'Historical price', reason: 'Reflect the offer',
    cost: 'Repeat orders may cost more', reopenTrigger: 'Pricing policy changes',
    claims: [{ id: '00000000-0000-4000-8000-000000000001', field: 'constraint', text: 'Use current prices' }],
};

const SPEC = {
    title: 'Cut cold-start latency on the search endpoint',
    objective: 'Mobile users abandon search because the first query after idle takes over four seconds.',
    outcomes: [
        {
            text: 'p95 first-query latency after idle drops below 800ms',
            measurement: {
                source: { provider: 'posthog', queryRef: { kind: 'saved_insight', id: 'insight_cold_start_p95' } },
                resultSelector: 'results[0].value',
                expectation: { operator: 'lt', target: 800, unit: 'ms' },
                window: { kind: 'rolling', duration: '28d' },
            },
        },
        'Search abandonment rate on mobile falls below 5%',
        'No increase in error rate on the search endpoint',
    ],
    constraints: ['Must not increase infrastructure cost by more than 10%', 'No change to the public search API shape'],
    edgeCases: [{ scenario: 'Cache is cold after a deploy', expectedBehavior: 'Serve a degraded result set within 1s rather than blocking' }],
    healthMetrics: ['p95 search latency', 'mobile search abandonment rate'],
    verification: {
        checks: [
            { kind: 'fastest', description: 'Run the latency probe against staging after idle for 10 minutes' },
            { kind: 'shipped-signal', description: 'p95 latency panel on the search dashboard stays under 800ms for 7 days' },
            { kind: 'regression-guard', description: 'CI perf test fails if cold-start p95 exceeds 1s' },
        ],
    },
    decisions: [
        { choice: 'Warm the cache on deploy', ruledOut: 'Keep a permanently warm instance pool', reason: 'Instance pool doubles cost for a problem that only occurs after idle' },
    ],
};

(async () => {
    console.log(`\nproject: ${projectDir}\n`);

    // ── Version sync ─────────────────────────────────────────
    // manifest.json (MCPB bundle) and server.json (MCP registry submission) sat at
    // 1.7.0 while npm served 1.12.x — registry installers got the pre-keyless-fix
    // build where the advertised first run didn't work. Smoke is the mandatory
    // pre-publish step, so asserting the sync here keeps them from drifting again.
    console.log('Version sync — package.json, manifest.json, server.json');
    const pkgDir = path.join(REPO, 'packages/mcp-server');
    const readVersion = (file, pick) => pick(JSON.parse(readFileSync(path.join(pkgDir, file), 'utf-8')));
    const pkgVersion = readVersion('package.json', (j) => j.version);
    check(readVersion('manifest.json', (j) => j.version) === pkgVersion, `manifest.json matches package.json (${pkgVersion})`);
    check(readVersion('server.json', (j) => j.version) === pkgVersion, 'server.json version matches package.json');
    check(readVersion('server.json', (j) => j.packages?.[0]?.version) === pkgVersion, 'server.json packages[0].version matches package.json');

    // ── Session 1 ────────────────────────────────────────────
    console.log('\nSession 1 — keyless install, no --local flag');
    const s1 = new McpSession();
    await s1.init();

    check(/mode: local/.test(s1.stderr), 'infers local mode with no API key', s1.stderr.trim() || '(no stderr)');
    check(s1.serverVersion === pkgVersion, `built server reports package version ${pkgVersion}`, `reported: ${s1.serverVersion || '(missing)'}`);
    check(/keyless local mode/i.test(s1.instructions), 'initialize carries local-mode instructions (the first move)', s1.instructions.slice(0, 120) || '(no instructions)');
    checkNoIntentInstructions(s1.instructions, 'keyless');
    check(!s1.instructions.includes('call list_intents without a status filter'), 'keyless initialization does not require workspace decision discovery');
    check(/do not claim team review or authorization/.test(s1.instructions), 'keyless instructions keep local discussion distinct from team authorization');

    const list = await s1.send('tools/list', {});
    const tools = (list.result?.tools || []).map((t) => t.name).sort();
    console.log(`       tools offered: ${tools.length} → ${tools.join(', ')}`);
    check(tools.length === 10, `offers exactly the 10 local tools (${tools.length}), not 19 with refusals`);
    const cloudLeaks = tools.filter((t) => ['query_evidence', 'create_evidence', 'link_evidence', 'get_workspace', 'get_constitution', 'create_intent', 'update_intent', 'verify_implementation', 'analyze_intent_graph', 'export_context', 'get_agent_prompt', 'update_intent_status', 'log_implementation_note', 'record_implementation_finding', 'get_intent_relations', 'sync_context'].includes(t));
    check(cloudLeaks.length === 0, 'registers no cloud-only tools in local mode (sync_context included)', cloudLeaks.join(', '));
    for (const needed of ['intent_save', 'get_current_intent', 'check_intent_readiness', 'answer_product_choice']) {
        check(tools.includes(needed), `offers ${needed}`);
    }
    checkToolDescriptionsFit(list.result?.tools || [], 'keyless');
    const answerTool = (list.result?.tools || []).find((t) => t.name === 'answer_product_choice');
    check(/answer_product_choice/.test(s1.instructions) && answerTool?.description?.includes('A blanket "go with the recommendations" is not an answer to any choice'), 'keyless answers are explicit per choice, never a blanket one');
    check(answerTool?.description?.includes('never ask the person to supply measurable wording') && /without changing (?:its|their) meaning or inventing thresholds/.test(answerTool?.description ?? ''), 'keyless answers assign faithful claim wording to the agent');
    const saveTool = (list.result?.tools || []).find((t) => t.name === 'intent_save');
    const choicesDescription = saveTool?.inputSchema?.properties?.spec?.properties?.productChoices?.description ?? '';
    check(choicesDescription.includes('reopenTrigger, and contingent claims') && choicesDescription.includes('do not copy contingent claims into required outcomes') && choicesDescription.includes('a saved choice cannot be edited'),
        'intent_save schema keeps recommendations contingent and claims observable before the first save', choicesDescription.slice(0, 300));
    // Codex review of 742be848: a saved choice cannot be edited, so the instruction must not ask for a repair
    // by re-save. It reports the flag and names the supported correction.
    check(!/repair any the preflight flags/.test(s1.instructions) && (answerTool?.description ?? '').includes('change is also how a flagged outcome claim is corrected'), 'keyless answers correct a flagged claim through the answer, not a re-save');
    const prompts1 = await s1.send('prompts/list', {});
    const promptNames1 = (prompts1.result?.prompts || []).map((prompt) => prompt.name);
    check(promptNames1.includes('implement-intent'), 'offers the implementation entrypoint in keyless mode');
    const localImplement = await s1.prompt('implement-intent', { intentId: 'local-smoke-intent' });
    check(/check_intent_readiness/.test(localImplement), 'local implementation starts with Preflight', localImplement.slice(0, 240));
    check(!/get_agent_prompt/.test(localImplement), 'local implementation never calls the cloud-only prompt tool');
    check(/accepted risk, not a waiver/i.test(localImplement), 'local implementation keeps explicit accepted risk distinct from a waiver');
    const intentSaveTool = (list.result?.tools || []).find((tool) => tool.name === 'intent_save');
    const verificationCheckProperties = intentSaveTool?.inputSchema?.properties?.spec?.properties
        ?.verification?.properties?.checks?.items?.properties || {};
    check(
        Object.prototype.hasOwnProperty.call(verificationCheckProperties, 'id'),
        'intent_save accepts stable verification ids from PM change requests',
    );

    // Preflight: the deterministic gate must run keyless, and its verdict must name blockers.
    const badVerdict = await s1.call('check_intent_readiness', {
        spec: { title: 'Checkout', objective: 'Make checkout seamless and intuitive', outcomes: ['Users are happier'] },
    });
    check(/✗ Preflight failed/.test(badVerdict), 'preflight fails a vague inline spec', badVerdict.slice(0, 120));
    check(/name the actor/.test(badVerdict), 'failing verdict carries the calibrated blocker strings');

    // First save
    const save1 = await s1.call('intent_save', { spec: SPEC });
    check(!/error/i.test(save1), 'first intent_save succeeds', save1.slice(0, 200));
    check(save1.includes('When you are ready for team review') && save1.includes('npx @pathmode/mcp-server@latest adopt') && !save1.includes('https://pathmode.io'),
        'keyless save offers optional agent-started adoption instead of the homepage', save1);
    const compilePrompt = await s1.prompt('compile-intent', {});
    check(compilePrompt.includes('npx @pathmode/mcp-server@latest adopt') && compilePrompt.includes('AUTHORIZATION_PENDING') && !compilePrompt.includes('connect a Pathmode workspace at pathmode.io'),
        'compiler prompt offers browser approval and explicit retry guidance');
    const md1 = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    // Frontmatter writes ids quoted. Keep BOTH forms: the parsed id is what a YAML-aware agent
    // sends, the raw form is what an agent that greps the file sends.
    const rawId1 = md1.match(/^id:\s*(.+)$/m)?.[1]?.trim();
    const id1 = rawId1?.replace(/^["']|["']$/g, '');
    const v1 = md1.match(/^version:\s*(\d+)$/m)?.[1];
    check(!!id1, 'writes an id to frontmatter', id1);
    check(v1 === '1', 'first write is version 1', `version: ${v1}`);

    // Preflight the saved intent (no args → current local intent). SPEC is the smoke fixture
    // with measurable outcomes + constraints + verification, so the gate must pass it.
    const goodVerdict = await s1.call('check_intent_readiness', {});
    check(/✓ Preflight passed/.test(goodVerdict), 'preflight passes the saved smoke spec end to end', goodVerdict.slice(0, 160));

    // A keyless server may be launched from a directory that has its own intent while the MCP
    // client declares a different repository. If that declared root has no intent.md, preflight
    // must refuse instead of reading the launch directory's unrelated file.
    const emptyRoot = mkdtempSync(path.join(tmpdir(), 'pathmode-empty-root-'));
    const keylessMissingRoot = new McpSession({ cwd: projectDir, roots: [emptyRoot] });
    await keylessMissingRoot.init();
    const missingRootVerdict = await keylessMissingRoot.call('check_intent_readiness', {});
    check(/no intent\.md/i.test(missingRootVerdict) && !/✓ Preflight passed/.test(missingRootVerdict),
        'keyless no-arg readiness refuses when the declared repository has no intent.md',
        missingRootVerdict.slice(0, 240));
    checkNoIntentRefusal(missingRootVerdict, 'keyless');
    check(missingRootVerdict.includes('answer_product_choice action change'), 'keyless no-intent refusal corrects a flagged claim through the answer, not a re-save');
    keylessMissingRoot.close();

    // Read it back in the SAME session — this is the defect-1 payoff
    const read1 = await s1.call('get_current_intent', {});
    check(read1.includes('Cut cold-start latency'), 'reads its own spec back keyless (was write-only before)', read1.slice(0, 200));
    check(read1.includes('abandonment rate on mobile falls below 5%'), 'all three outcomes survive the read (regex m-flag bug)');
    check(read1.includes('insight_cold_start_p95'), 'stable outcome query recipe survives the first local round trip');

    // A client can keep the server alive across editor saves and git checkouts. Prime every
    // read surface, replace the file externally, then read again without reconnecting.
    const localReads = [
        ['get_intent', () => s1.call('get_intent', { intentId: id1 })],
        ['get_current_intent', () => s1.call('get_current_intent', {})],
        ['list_intents', () => s1.call('list_intents', {})],
        ['intent://current', async () => JSON.stringify(await s1.send('resources/read', { uri: 'intent://current' }))],
    ];
    for (const [name, read] of localReads) {
        check((await read()).includes(SPEC.title), `${name} reads the original local revision`);
    }
    const refreshedTitle = 'External edit observed without a server restart';
    writeFileSync(path.join(projectDir, 'intent.md'), md1.replace(SPEC.title, refreshedTitle));
    for (const [name, read] of localReads) {
        const result = await read();
        check(result.includes(refreshedTitle) && !result.includes(SPEC.title), `${name} refreshes an external edit in the same session`);
    }
    check((await s1.call('check_intent_readiness', {})).includes(refreshedTitle),
        'preflight refreshes an external edit in the same session');
    writeFileSync(path.join(projectDir, 'intent.md'), md1);

    // Global MCP setup can launch in checkout A while the editor declares checkout B.
    // Keep the process alive while B changes, then switch roots and remove the file.
    const workingCheckout = mkdtempSync(path.join(tmpdir(), 'pathmode-working-checkout-'));
    const workingFile = path.join(workingCheckout, 'intent.md');
    const workingTitle = 'Working checkout search intent';
    writeFileSync(workingFile, md1.replace(SPEC.title, workingTitle));
    const split = new McpSession({ cwd: projectDir, roots: [workingCheckout] });
    await split.init();
    const splitReads = [
        ['get_intent', () => split.call('get_intent', { intentId: id1 })],
        ['get_current_intent', () => split.call('get_current_intent', {})],
        ['list_intents', () => split.call('list_intents', {})],
        ['search_intents', () => split.call('search_intents', { query: 'search' })],
        ['intent://current', async () => JSON.stringify(await split.send('resources/read', { uri: 'intent://current' }))],
        ['preflight by ID', () => split.call('check_intent_readiness', { intentId: id1 })],
        ['repo preflight', () => split.call('check_intent_readiness', {})],
    ];
    for (const title of [workingTitle, 'Edited working checkout search intent']) {
        writeFileSync(workingFile, md1.replace(SPEC.title, title));
        for (const [name, read] of splitReads) {
            const result = await read();
            check(result.includes(title) && !result.includes(SPEC.title), `${name} reads ${title} instead of the launch checkout`);
        }
    }
    split.roots = [projectDir];
    for (const [name, read] of splitReads) {
        check((await read()).includes(SPEC.title), `${name} follows a workspace root change without restart`);
    }
    split.roots = [workingCheckout];
    rmSync(workingFile);
    for (const [name, read] of splitReads) {
        const result = await read();
        check(!result.includes(SPEC.title) && !result.includes('Edited working checkout search intent'),
            `${name} does not fall back to the launch checkout when the workspace intent disappears`);
    }
    writeFileSync(workingFile, md1.replace(SPEC.title, workingTitle));
    split.roots = [projectDir, workingCheckout];
    for (const [name, args] of [['get_current_intent', {}], ['get_intent', { intentId: id1 }]]) {
        const result = await split.send('tools/call', { name, arguments: args });
        check(result.result?.isError === true && /More than one/.test(JSON.stringify(result)),
            `${name} refuses to guess between two checkouts`);
    }
    const ambiguousResource = await split.send('resources/read', { uri: 'intent://current' });
    check(!!ambiguousResource.error && /More than one/.test(JSON.stringify(ambiguousResource)),
        'current resource refuses to guess between two checkouts');
    const bothCheckouts = await split.call('list_intents', {});
    check(bothCheckouts.includes(SPEC.title) && bothCheckouts.includes(workingTitle),
        'listing retains intents from both declared roots');
    const secondId = 'working-checkout-unique-intent';
    writeFileSync(workingFile, md1.replace(id1, secondId).replace(SPEC.title, workingTitle));
    check((await split.call('get_intent', { intentId: secondId })).includes(workingTitle),
        'a unique intent ID selects its record across workspace roots');
    split.close();
    rmSync(workingCheckout, { recursive: true, force: true });

    // Second save, same intent — must bump not clobber
    const save2 = await s1.call('intent_save', { spec: { ...SPEC, id: id1, outcomes: [...SPEC.outcomes, 'Search results stay relevant: no drop in click-through'] } });
    const md2 = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    const id2 = md2.match(/^id:\s*(.+)$/m)?.[1]?.trim();
    const v2 = md2.match(/^version:\s*(\d+)$/m)?.[1];
    check(id2 === rawId1, 'second save preserves the intent id', `${rawId1} → ${id2}`);
    check(v2 === '2', 'second save bumps version to 2', `version: ${v2}`);
    check(md2.includes('click-through'), 'second save persists the new outcome');

    // A naive agent greps the id straight out of the frontmatter, quotes included.
    const save2b = await s1.call('intent_save', { spec: { ...SPEC, id: rawId1, healthMetrics: [...SPEC.healthMetrics, 'cache hit rate'] } });
    const md2b = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    check(/Updated/.test(save2b), 'accepts a quoted id copied from raw frontmatter', save2b.slice(0, 200));
    check(md2b.match(/^version:\s*(\d+)$/m)?.[1] === '3', 'quoted-id save bumps to version 3');
    check(md2b.includes('cache hit rate'), 'quoted-id save persists the edit');

    // Collision: a DIFFERENT id must refuse, not clobber
    const save3 = await s1.call('intent_save', { spec: { ...SPEC, id: 'intent_someone_elses', title: 'Totally unrelated spec' } });
    const md3 = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    check(/refus|different|overwrite/i.test(save3), 'refuses to clobber a different intent', save3.slice(0, 220));
    check(md3.includes('Cut cold-start latency'), 'original spec still on disk after refused save');
    check(!md3.includes('Totally unrelated spec'), 'colliding spec was not written');

    /**
     * Confirmations: the two ways a splice loses a record that is already on disk.
     *
     * Both were real. The handler built its replacement list from the parse taken when the tool
     * was called and spliced it into bytes re-read at write time, so a record written in between
     * was deleted by the later writer. And the parser is last-wins on a duplicate `##
     * Confirmations` heading while the splice replaces the FIRST, so on a two-section file a
     * successful write landed where nothing reads.
     */
    const intentPath = path.join(projectDir, 'intent.md');
    const beforeConfirm = readFileSync(intentPath, 'utf-8');

    // The smoke spec's objective PASSES the lexical gate, and a passing dimension is not
    // confirmable, so confirming it is a no-op that would make every assertion below vacuous.
    // (It did, in the first version of this block.) Swap in an objective in a language neither
    // vocabulary reads (German; the gate reads English and Finnish): text is present so the reader
    // extracts it, the word list cannot judge it, and the dimension lands in `unconfirmed`, which
    // is the only state a confirmation can move. It was Finnish until the gate learned Finnish.
    const unconfirmable = beforeConfirm.replace(
        /(^##[ \t]+Objective[ \t]*\n+)[^\n]+/m,
        '$1Kaltstarts lassen die erste Anfrage für Betreiber kaputt wirken',
    );
    const seeded = `${unconfirmable.replace(/\s*$/, '')}\n\n## Confirmations\n\n**outcomes** - confirmed by agent\n- outcome: someone else recorded this\n- observable: it must still be here afterwards\n- anchor: 0000000000000000\n`;
    writeFileSync(intentPath, seeded);

    const confirmObj = await s1.call('confirm_intent_dimension', {
        dimension: 'objective', action: 'confirm',
        actor: 'operators', problem: 'cold starts make the first request feel broken',
    });
    const afterConfirm = readFileSync(intentPath, 'utf-8');
    check(/^✓ objective confirmed/m.test(confirmObj),
        'a confirmation on an unconfirmed dimension actually writes', confirmObj.slice(0, 200));
    check(confirmObj.includes(`REQUIRED NEXT TOOL: check_intent_readiness(${JSON.stringify({ path: realpathSync(intentPath) })})`) && confirmObj.includes('before further edits or a final summary'),
        'local confirmation requires preflight of the exact file before proceeding', confirmObj.slice(0, 400));
    check(/someone else recorded this/.test(afterConfirm),
        'confirming one dimension does not delete another dimension\'s existing record',
        afterConfirm.slice(-500));
    check(/actor: operators/.test(afterConfirm), 'the new record is in the file');
    check((afterConfirm.match(/^##[ \t]+Confirmations[ \t]*$/gm) ?? []).length === 1,
        'the splice leaves exactly one Confirmations section');

    // A file that already carries two sections: refuse rather than write into the invisible one.
    // Built from the pre-confirmation bytes so objective is still unconfirmed and the handler
    // reaches this check instead of no-opping on "already passes".
    writeFileSync(intentPath, `${unconfirmable.replace(/\s*$/, '')}\n\n## Confirmations\n\n**outcomes** - confirmed by agent\n- outcome: the section this writer would replace\n- observable: first of two\n- anchor: 0000000000000000\n\n## Confirmations\n\n**outcomes** - confirmed by agent\n- outcome: the section the reader prefers\n- observable: second of two\n- anchor: 1111111111111111\n`);
    const dupeRefusal = await s1.call('confirm_intent_dimension', {
        dimension: 'objective', action: 'confirm',
        actor: 'operators', problem: 'cold starts make the first request feel broken',
    });
    check(/more than one/i.test(dupeRefusal),
        'refuses to confirm into a file with duplicate Confirmations sections', dupeRefusal.slice(0, 220));

    // Leave the file as the rest of the suite expects to find it.
    writeFileSync(intentPath, beforeConfirm);

    /**
     * intent_export openspec: the emitted change folder must be real files their workflow can
     * pick up, and the tool must refuse to write into an existing change (a change folder is
     * authored territory: tasks half-checked, specs mid-review).
     */
    const osExport = await s1.call('intent_export', { format: 'openspec', spec: { ...SPEC, id: rawId1 } });
    check(/^✓ Exported OpenSpec change/m.test(osExport), 'intent_export openspec writes a change folder', osExport.slice(0, 200));
    const changeDirMatch = osExport.match(/to (openspec\/changes\/[a-z0-9-]+)/);
    const changeDir = path.join(projectDir, changeDirMatch ? changeDirMatch[1] : 'openspec/changes/none');
    const osProposal = readFileSync(path.join(changeDir, 'proposal.md'), 'utf-8');
    check(/## Why/.test(osProposal) && osProposal.includes('cold-start'), 'proposal.md carries the objective under ## Why', osProposal.slice(0, 200));
    check(/## Verification/.test(readFileSync(path.join(changeDir, 'tasks.md'), 'utf-8')), 'tasks.md carries the verification contract');
    check(/### Requirement:/.test(readFileSync(path.join(changeDir, 'specs', path.basename(changeDir), 'spec.md'), 'utf-8')), 'spec delta carries requirements');

    const osRefusal = await s1.call('intent_export', { format: 'openspec', spec: { ...SPEC, id: rawId1 } });
    check(/already exists/.test(osRefusal) && /never writes into an existing change/.test(osRefusal), 'a second export refuses rather than overwriting the change', osRefusal.slice(0, 200));

    /**
     * intent_import: the OpenSpec-first user's door. Pathless call proves detection (this repo
     * now has exactly one change: the folder exported above); the collision call proves an
     * existing unrelated intent.md is never clobbered by an import.
     */
    const osImport = await s1.call('intent_import', { intentPath: 'imported-intent.md' });
    check(/^✓ Imported OpenSpec change/m.test(osImport), 'intent_import adopts the repo\'s single change without a path', osImport.slice(0, 220));
    check(/change folder was not modified/.test(osImport), 'the import receipt states the change folder is untouched');
    const importedMd = readFileSync(path.join(projectDir, 'imported-intent.md'), 'utf-8');
    check(importedMd.includes('cold-start') && /readiness:/.test(importedMd), 'the imported intent carries the objective and a stamped verdict', importedMd.slice(0, 200));

    const osImportCollision = await s1.call('intent_import', {});
    check(/Import never updates an existing intent/.test(osImportCollision), 'import refuses to overwrite an existing unrelated intent.md', osImportCollision.slice(0, 200));

    s1.close();

    // ── Session 2 — restart, same dir ────────────────────────
    console.log('\nSession 2 — restart (fresh process, same project dir)');
    const s2 = new McpSession();
    await s2.init();
    const read2 = await s2.call('get_current_intent', {});

    check(read2.includes('Cut cold-start latency'), 'spec survives a restart');
    // The last write (v3) carried the health-metric edit; assert that, not the superseded v2 one.
    check(read2.includes('cache hit rate'), 'the latest edit survives a restart');
    const mdFinal = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    check(mdFinal.match(/^version:\s*(\d+)$/m)?.[1] === '3', 'version persists across restart');
    check(/^status:\s*"?draft"?$/m.test(mdFinal), 'status preserved across saves');
    // Defect 4: verification labels and decisions must round-trip
    check(/idle for 10 minutes/.test(read2), 'verification "fastest check" round-trips', read2.slice(0, 300));
    check(/under 800ms for 7 days/.test(read2), 'verification "shipped signal" round-trips');
    check(/cold-start p95 exceeds 1s/.test(read2), 'verification "regression guard" round-trips');
    check(/Warm the cache on deploy/.test(read2), 'decision log round-trips (had no reader before)');
    check(/permanently warm instance pool/.test(read2), 'ruled-out alternative round-trips');
    check(/doubles cost/.test(read2), 'decision rationale round-trips');
    check(/Cache is cold after a deploy/.test(read2), 'edge case round-trips');
    check(/infrastructure cost by more than 10%/.test(read2), 'constraints round-trip');
    check(/insight_cold_start_p95/.test(read2), 'stable outcome query recipe survives saves and a process restart');

    // A local rewrite must retain human choices even though the agent payload has none.
    writeFileSync(path.join(projectDir, 'intent.md'), mdFinal.replace('---\n', `---\nproductChoices: ${JSON.stringify([PRODUCT_CHOICE])}\n`));
    const choiceSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1 } });
    check(/blocked by 1 unresolved product choice/.test(choiceSave), 'local save keeps the product-choice block', choiceSave.slice(0, 250));
    check(readFileSync(path.join(projectDir, 'intent.md'), 'utf8').includes(PRODUCT_CHOICE.claims[0].id), 'local save keeps stable contingent claim ids');
    const choiceRead = await s2.call('check_intent_readiness', {});
    check(choiceRead.includes(PRODUCT_CHOICE.question) && !/No open questions recorded/.test(choiceRead), 'no-argument preflight remains blocked after a local re-save');

    // Slice 0 (.claude/plans/local-choice-answers.md): a one-word state edit in an unbound file is not
    // a resolution. A consistency rule, not an authorization boundary: an edit that also adds the
    // claims passes, and must, because that is what a recorded resolution looks like.
    const flippedChoice = { ...PRODUCT_CHOICE, state: 'accepted' };
    writeFileSync(path.join(projectDir, 'intent.md'), mdFinal.replace('---\n', `---\nproductChoices: ${JSON.stringify([flippedChoice])}\n`));
    const flippedRead = await s2.call('check_intent_readiness', {});
    check(/marked accepted, but what that means is not in the spec/.test(flippedRead) && !/No open questions recorded/.test(flippedRead), 'a hand-flipped accepted state stays blocked', flippedRead.slice(0, 300));
    const flippedSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1 } });
    check(/blocked by 1 unresolved product choice/.test(flippedSave), 'a save does not stamp a hand-flipped choice as resolved', flippedSave.slice(0, 300));
    writeFileSync(path.join(projectDir, 'intent.md'), mdFinal.replace('---\n', `---\nproductChoices: ${JSON.stringify([flippedChoice])}\n`));
    const backedSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1, constraints: [...SPEC.constraints, PRODUCT_CHOICE.claims[0].text] } });
    check(!/unresolved product choice/.test(backedSave), 'an accepted choice whose claims are in the body is not flagged', backedSave.slice(0, 300));
    const inlineContext = await s2.call('check_intent_readiness', { spec: { ...SPEC, context: { briefChoices: [flippedChoice] } } });
    check(/error|invalid/i.test(inlineContext), 'inline preflight rejects injected choice context', inlineContext.slice(0, 200));
    writeFileSync(path.join(projectDir, 'intent.md'), mdFinal);

    // Exercise the actual MCP input schema and its runtime-only graph validation.
    const { state: _state, claims: _claims, ...proposalFields } = PRODUCT_CHOICE;
    const proposal = { ...proposalFields, claims: _claims.map(({ id: _id, ...claim }) => claim) };
    const proposedSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1, productChoices: [proposal] } });
    check(/blocked by 1 unresolved product choice/.test(proposedSave), 'typed local proposal stays open', proposedSave.slice(0, 250));
    check(proposedSave.startsWith('⛔ NOT READY') && proposedSave.includes('Field checks passed') && !proposedSave.includes('Preflight passed'), 'save leads with the decision block rather than a passing preflight', proposedSave.slice(0, 300));
    check(proposedSave.includes(`REQUIRED NEXT TOOL: check_intent_readiness({ path: ${JSON.stringify(realpathSync(path.join(projectDir, 'intent.md')))} })`) && proposedSave.includes('before further edits or a final summary'), 'save requires preflight of the exact saved file before reporting readiness', proposedSave);
    const proposedMd = readFileSync(path.join(projectDir, 'intent.md'), 'utf8');
    const forgedSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1, productChoices: [{ ...proposal, state: 'accepted' }] } });
    check(/error|invalid|unrecognized/i.test(forgedSave), 'MCP rejects injected human judgment');
    check(readFileSync(path.join(projectDir, 'intent.md'), 'utf8') === proposedMd, 'forged input leaves file unchanged');
    const contextSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1, context: { briefChoices: [{ ...PRODUCT_CHOICE, state: 'accepted' }] } } });
    check(/error|invalid/i.test(contextSave), 'MCP rejects arbitrary context injection');
    const repeatedSave = await s2.call('intent_save', { spec: { ...SPEC, id: id1, productChoices: [proposal] } });
    check(/blocked by 1 unresolved product choice/.test(repeatedSave), 'proposal retry succeeds', repeatedSave.slice(0, 400));
    const repeatedMd = readFileSync(path.join(projectDir, 'intent.md'), 'utf8');
    const choiceIds = md => JSON.parse(md.match(/^productChoices:\s*(.+)$/m)[1]).flatMap(c => c.claims.map(claim => claim.id));
    check(JSON.stringify(choiceIds(proposedMd)) === JSON.stringify(choiceIds(repeatedMd)), 'proposal retry preserves minted claim IDs');
    s2.close();
    const choiceRestart = new McpSession();
    await choiceRestart.init();
    const restartedChoice = await choiceRestart.call('check_intent_readiness', {});
    check(restartedChoice.includes(PRODUCT_CHOICE.question) && !/No open questions recorded/.test(restartedChoice), 'proposed choice blocks a fresh agent session');
    choiceRestart.close();
    writeFileSync(path.join(projectDir, 'intent.md'), mdFinal);

    // Omitted decisions are unchanged; locally a supplied list IS the log, so [] clears it.
    // Fieldnote 2026-09-25: an ordinary save without `decisions` wrote a file with no Decisions
    // section. The reopen trigger rides along, because a preserving rewrite reads the log back.
    const decisionsLocal = new McpSession();
    await decisionsLocal.init();
    const localDecisionsFile = path.join(projectDir, 'decisions-local.md');
    const { decisions: _specDecisions, ...specWithoutDecisions } = SPEC;
    await decisionsLocal.call('intent_save', { spec: SPEC, path: 'decisions-local.md' });
    const savedLocalMd = readFileSync(localDecisionsFile, 'utf8');
    const localDecisionsId = savedLocalMd.match(/^id:\s*"?([^"\n]+)"?$/m)?.[1];
    writeFileSync(localDecisionsFile, savedLocalMd.replace(/^(- \*\*Warm the cache on deploy\*\*.*)$/m, '$1\n  - reopen if: Deploys start happening hourly'));
    await decisionsLocal.call('intent_save', { spec: { ...specWithoutDecisions, id: localDecisionsId }, path: 'decisions-local.md' });
    const omittedLocalMd = readFileSync(localDecisionsFile, 'utf8');
    check(/Warm the cache on deploy/.test(omittedLocalMd) && /reopen if: Deploys start happening hourly/.test(omittedLocalMd),
        'local save without decisions keeps the decision log and its reopen trigger', omittedLocalMd.slice(-400));
    await decisionsLocal.call('intent_save', { spec: { ...SPEC, id: localDecisionsId, decisions: [] }, path: 'decisions-local.md' });
    check(!/## Decisions/.test(readFileSync(localDecisionsFile, 'utf8')), 'local save with an explicit empty list clears the decision log');
    decisionsLocal.close();

    // ── What a local save keeps, names and backs up (review of 2026-12-24) ──
    const saves = new McpSession();
    await saves.init();
    const kept = path.join(projectDir, 'kept.md');
    const typed = Array.from({ length: 25 }, (_, i) => `- First list, limit ${i + 1}`);
    const byHand = ['---', 'id: "kept-1"', 'version: 1', 'status: "draft"', '# ask legal first', 'x-team: payments', '---', '', 'Author: Dana', '', '# Keep the basket', '',
        '## Objective', 'Shoppers lose a filled basket.', '', '## Outcomes', '- The basket is kept', ...typed, '', '## Constraints', '1. Never charge twice', '- Never store card numbers', '',
        '## Edge Cases', '- Card expired -> Keep the basket', '', '## Health Metrics', '- Checkout stays under 2 seconds', '', '## Scope', '**Out of scope:**', '- Invoices', '',
        '## Outcomes', '- [x] The basket is kept', ''].join('\n');
    writeFileSync(kept, byHand);
    const minimal = { id: 'kept-1', title: 'Keep the basket', objective: 'Shoppers lose a filled basket.', outcomes: ['The basket is kept'] };
    const keptSave = await saves.call('intent_save', { spec: minimal, path: 'kept.md' });
    const keptMd = readFileSync(kept, 'utf8');
    check(['Never store card numbers', 'Card expired', 'Checkout stays under 2 seconds', 'Invoices'].every((x) => keptMd.includes(x)) && /because this save left them out: Scope, Constraints, Edge Cases, Health Metrics\./.test(keptSave),
        'a local save keeps the optional fields it leaves out, and says so', keptSave);
    check(['Author: Dana', '# ask legal first', 'x-team: payments', '1. Never charge twice'].every((x) => keptMd.includes(x)), 'a local save keeps text no field holds', keptMd);
    check(!/## Outcomes: The basket is kept/.test(keptSave) && /First list, limit 1\n/.test(keptSave) && /\n  - and 5 more\n/.test(keptSave) && /Ticked checkboxes were cleared/.test(keptSave), 'a local save names what it removed, cut to a readable length', keptSave);
    const keptBackup = keptSave.match(/The previous kept\.md is saved at (.+)\.$/m)?.[1];
    check(keptBackup?.startsWith(path.join(fakeHome, '.pathmode', 'backups')) && readFileSync(keptBackup, 'utf8') === byHand, 'a local save keeps a copy of the file it replaced', keptSave);
    const emptied = await saves.call('intent_save', { spec: { ...minimal, scope: {}, constraints: [], edgeCases: [], healthMetrics: [] }, path: 'kept.md' });
    const emptiedMd = readFileSync(kept, 'utf8');
    check(!/Invoices|Never store card numbers|Card expired|under 2 seconds/.test(emptiedMd) && !/because this save left them out/.test(emptied), 'a field sent empty is removed', emptiedMd);
    const otherSave = await saves.call('intent_save', { spec: { ...minimal, id: 'kept-2', title: 'Another change' }, path: 'kept.md', overwrite: true });
    const otherBackup = otherSave.match(/The previous kept\.md is saved at (.+)\.$/m)?.[1];
    check(!!otherBackup && readFileSync(otherBackup, 'utf8') === emptiedMd, 'replacing another intent on purpose keeps a copy of it', otherSave);
    const latin1 = Buffer.from('---\nid: "kept-1"\n---\n# Pidä kori\n\n## Objective\nKori häviää.\n', 'latin1');
    writeFileSync(kept, latin1);
    const encodingSave = await saves.call('intent_save', { spec: minimal, path: 'kept.md' });
    check(/Not saved/.test(encodingSave) && /not UTF-8/.test(encodingSave) && readFileSync(kept).equals(latin1), 'a file in another encoding is left as it is', encodingSave);
    saves.close();
    rmSync(kept);

    // ── intent/ folder: where Anthropic's AI-native SDLC playbook keeps intent.md ──
    // A Claude Code user who followed the playbook has intent/<feature>/intent.md with spec.md
    // committed beside it, and no root file, and /preflight refused that repository. The guards:
    // the file is graded (spec.md never is), a save with no path lands in it instead of starting
    // a second intent.md at the root, and several features are refused until `path` names one.
    const folderRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-intent-folder-'));
    const folderIntent = path.join(folderRepo, 'intent', 'shipment', 'intent.md');
    mkdirSync(path.dirname(folderIntent), { recursive: true });
    writeFileSync(folderIntent, [
        '# Intent: shipment status self-service', 'Author: Sam. Status: draft.',
        '## Problem', 'Customers cannot check shipment status without phoning support.',
        '## Proposed outcome', 'Customers see shipment status and the expected delivery date in their account.',
        '## Affected users and systems', 'Customers, support agents, and the shipment API.',
        '## Constraints', 'No new personal data in the account page.',
        '## Open questions', 'Should guest customers have access too?',
    ].join('\n'));
    writeFileSync(path.join(folderRepo, 'intent', 'shipment', 'spec.md'), '# Spec\n');
    const folderText = (r) => r.result?.content?.map((c) => c.text).join('\n') ?? '';
    const otherLaunch = mkdtempSync(path.join(tmpdir(), 'pathmode-other-launch-'));
    const sOtherLaunch = new McpSession({ cwd: otherLaunch, roots: [folderRepo] });
    await sOtherLaunch.init();
    const otherVerdict = await sOtherLaunch.call('check_intent_readiness', {});
    check(otherVerdict.includes('Checked: repo-bound intent/shipment/intent.md.'),
        'preflight reads declared intent folder when launch directory differs', otherVerdict.slice(-200));
    check(/This verdict covers ".+" and nothing else\./.test(otherVerdict) && otherVerdict.includes('leave intent/shipment/intent.md as it is')
        && otherVerdict.includes('path intent/<feature>/intent.md'),
        'a file verdict says it does not cover a different change, and where that change gets its intent', otherVerdict.slice(-500));
    const originalFolderContent = readFileSync(folderIntent, 'utf8');
    for (const [name, args] of [
        ['intent_save', { spec: SPEC }],
        ['confirm_intent_dimension', { dimension: 'objective', action: 'confirm', actor: 'agent', problem: 'Customers cannot track shipments.' }],
    ]) {
        const result = await sOtherLaunch.send('tools/call', { name, arguments: args });
        check(result.result?.isError === true && /Not written/.test(folderText(result))
            && !existsSync(path.join(otherLaunch, 'intent.md'))
            && readFileSync(folderIntent, 'utf8') === originalFolderContent,
        `${name} refuses a default write when declared roots differ from launch`, folderText(result).slice(0, 300));
    }
    sOtherLaunch.close();

    // ── Started in a plugin's folder by a client with no roots (named-write-root.ts) ──
    // Google Antigravity does exactly this, and Pathmode's plugin folder has its own intent.md. On
    // 1.46.0 a preflight in any project passed on that file, and no save could reach the project.
    const plugin = realpathSync(mkdtempSync(path.join(tmpdir(), 'pathmode-plugin-')));
    const userRepo = realpathSync(mkdtempSync(path.join(tmpdir(), 'pathmode-user-repo-')));
    const untracked = realpathSync(mkdtempSync(path.join(tmpdir(), 'pathmode-untracked-')));
    mkdirSync(path.join(userRepo, '.git'));
    const pluginIntent = '# The plugin\'s own intent\n\n## Objective\nNot the user\'s.\n';
    writeFileSync(path.join(plugin, 'intent.md'), pluginIntent);
    const userIntent = path.join(userRepo, 'intent.md');
    const sPlugin = new McpSession({ cwd: plugin, roots: null, env: { PLUGIN_ROOT: plugin } });
    await sPlugin.init();
    const inPlugin = (name, args) => sPlugin.send('tools/call', { name, arguments: args });
    const blind = await inPlugin('check_intent_readiness', {});
    check(blind.result?.isError === true && /`repoRoot`/.test(folderText(blind)) && !/plugin's own intent/.test(folderText(blind)),
        'in a plugin folder, preflight asks for repoRoot and never grades the plugin\'s intent', folderText(blind).slice(0, 300));
    check(!/plugin's own intent/.test(await sPlugin.call('list_intents', {})), 'in a plugin folder, list_intents does not offer the plugin\'s intent');
    for (const [name, args] of [
        ['intent_save', { spec: SPEC }],
        ['confirm_intent_dimension', { dimension: 'objective', action: 'confirm', actor: 'agent', problem: 'x' }],
        ['answer_product_choice', { choiceId: 'pricing', action: 'use', answer: 'yes', humanApproved: true }],
        ['intent_export', { format: 'agents-md', spec: SPEC }],
    ]) {
        const refused = await inPlugin(name, args);
        check(refused.result?.isError === true && /Not written/.test(folderText(refused)), `in a plugin folder, ${name} without repoRoot writes nothing`, folderText(refused).slice(0, 300));
    }
    const firstRun = folderText(await inPlugin('check_intent_readiness', { repoRoot: userRepo }));
    check(firstRun.includes(`intent_save with \`repoRoot\` "${userRepo}"`) && firstRun.includes('STOP before changing product code'),
        'a named repository with no intent gets the proposal workflow and the save that works', firstRun.slice(0, 400));
    const pluginChoice = { ...PRODUCT_CHOICE, state: undefined, claims: [{ field: 'constraint', text: 'Use current prices' }] };
    const savedThere = await inPlugin('intent_save', { spec: { ...SPEC, productChoices: [pluginChoice] }, repoRoot: userRepo, localDraft: true });
    check(!savedThere.result?.isError && existsSync(userIntent), 'intent_save with repoRoot writes intent.md in the named repository', folderText(savedThere).slice(0, 300));
    check(folderText(savedThere).includes('--file=intent.md --handoff'), 'the handoff command names the file from the repository it was written to', folderText(savedThere).slice(0, 600));
    const answered = await inPlugin('answer_product_choice', { choiceId: 'pricing', action: 'use', answer: 'Use the current price', humanApproved: true, repoRoot: userRepo });
    check(!answered.result?.isError && /Use the current price/.test(readFileSync(userIntent, 'utf8')), 'answer_product_choice with repoRoot records the answer there', folderText(answered).slice(0, 300));
    const passed = folderText(await inPlugin('check_intent_readiness', { repoRoot: userRepo }));
    check(/Preflight passed/.test(passed) && passed.includes(`intent.md in ${userRepo} (repoRoot)`), 'the saved intent then passes preflight there', passed.slice(0, 300));
    const vague = { ...SPEC, objective: 'Kundene finner ikke ordrestatus uten å ringe.', productChoices: undefined };
    await inPlugin('intent_save', { spec: vague, repoRoot: userRepo });
    const confirmed = await inPlugin('confirm_intent_dimension', { dimension: 'objective', action: 'confirm', actor: 'customers', problem: 'they must phone to learn the order status', repoRoot: userRepo });
    check(!confirmed.result?.isError && folderText(confirmed).includes(userIntent), 'confirm_intent_dimension with repoRoot works on that file', folderText(confirmed).slice(0, 300));
    for (const [label, args] of [
        ['a folder Git does not track', { repoRoot: untracked }],
        ['a file that is not intent.md', { repoRoot: userRepo, path: 'README.md' }],
        ['a path outside the repository', { repoRoot: userRepo, path: '../intent.md' }],
    ]) {
        const refused = await inPlugin('intent_save', { spec: SPEC, ...args });
        check(refused.result?.isError === true && /Not written/.test(folderText(refused)), `intent_save refuses ${label}`, folderText(refused).slice(0, 300));
    }
    check(!existsSync(path.join(untracked, 'intent.md')) && !existsSync(path.join(userRepo, 'README.md')), 'a refused save leaves no file behind');
    check(readFileSync(path.join(plugin, 'intent.md'), 'utf8') === pluginIntent && !existsSync(path.join(plugin, 'AGENTS.md')), 'the plugin\'s folder is untouched');
    sPlugin.close();

    // A client that declares roots keeps repoRoot inside them.
    const sOutside = new McpSession({ cwd: otherLaunch, roots: [userRepo] });
    await sOutside.init();
    const inside = await sOutside.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, repoRoot: userRepo } });
    check(!inside.result?.isError, 'repoRoot reaches a declared root the server was not started in', folderText(inside).slice(0, 300));
    const outside = await sOutside.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, repoRoot: REPO } });
    check(outside.result?.isError === true && /outside the workspace roots/.test(folderText(outside)), 'repoRoot never reaches past the declared roots', folderText(outside).slice(0, 300));
    sOutside.close();

    // A client that supports roots and names none leaves the limit unknown, so nothing is written.
    const sNoAnswer = new McpSession({ cwd: otherLaunch, roots: [] });
    await sNoAnswer.init();
    const before = readFileSync(userIntent, 'utf8');
    const unknown = await sNoAnswer.send('tools/call', { name: 'intent_save', arguments: { spec: { ...SPEC, title: 'Must not land' }, repoRoot: userRepo, overwrite: true } });
    check(unknown.result?.isError === true && /returned none this server can read/.test(folderText(unknown)) && readFileSync(userIntent, 'utf8') === before,
        'repoRoot is refused when the client supports roots but names none', folderText(unknown).slice(0, 300));
    sNoAnswer.close();

    // ── Writes are held to the repository the preflight resolves (Codex review of 0e1d77ec) ──
    // An extra declared folder with no intent must not block a save in the repository the server
    // was launched in.
    const extraFolder = mkdtempSync(path.join(tmpdir(), 'pathmode-extra-root-'));
    const sExtra = new McpSession({ cwd: folderRepo, roots: [folderRepo, extraFolder] });
    await sExtra.init();
    const extraSave = await sExtra.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC } });
    check(extraSave.result?.isError !== true && readFileSync(folderIntent, 'utf8').includes(SPEC.title),
        'an extra declared folder with no intent does not block the default save', folderText(extraSave).slice(0, 300));
    writeFileSync(folderIntent, originalFolderContent);
    const missingParent = await sExtra.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, path: 'intent/new-feature/intent.md' } });
    check(missingParent.result?.isError === true && /does not exist/.test(folderText(missingParent)) && !/ENOENT/.test(folderText(missingParent)),
        'a missing parent folder is a clear refusal, not a raw ENOENT', folderText(missingParent).slice(0, 200));
    sExtra.close();
    // Launched outside the declared repository, the natural repair after a refused default save is
    // an explicit path. It must refuse too, instead of writing a second intent in the launch folder.
    const sRepair = new McpSession({ cwd: otherLaunch, roots: [folderRepo] });
    await sRepair.init();
    for (const explicit of ['intent.md', 'intent/shipment/intent.md']) {
        const repaired = await sRepair.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, path: explicit } });
        check(repaired.result?.isError === true && !existsSync(path.join(otherLaunch, explicit)) && !/ENOENT/.test(folderText(repaired))
            && readFileSync(folderIntent, 'utf8') === originalFolderContent,
            `an explicit path "${explicit}" is refused when the launch folder is not the repository`, folderText(repaired).slice(0, 240));
    }
    sRepair.close();
    // Several roots that each carry an intent.md: the default save refuses as the preflight does,
    // and an absolute path inside the launch repository names the one to write.
    const twinA = mkdtempSync(path.join(tmpdir(), 'pathmode-twin-a-'));
    const twinB = mkdtempSync(path.join(tmpdir(), 'pathmode-twin-b-'));
    writeFileSync(path.join(twinA, 'intent.md'), '# Twin\n## Objective\nShoppers abandon checkout.\n');
    writeFileSync(path.join(twinB, 'intent.md'), '# Twin\n## Objective\nShoppers abandon checkout.\n');
    const sTwins = new McpSession({ cwd: twinA, roots: [twinA, twinB] });
    await sTwins.init();
    const twinDefault = await sTwins.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC } });
    const twinRelative = await sTwins.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, path: 'intent.md' } });
    check(twinDefault.result?.isError === true && /absolute path/.test(folderText(twinDefault))
        && twinRelative.result?.isError === true && readFileSync(path.join(twinA, 'intent.md'), 'utf8').startsWith('# Twin'),
        'several roots with an intent.md refuse a default or relative save and name the absolute-path repair', folderText(twinDefault).slice(0, 240));
    const twinAbsolute = await sTwins.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, path: path.join(twinA, 'intent.md') } });
    check(twinAbsolute.result?.isError !== true && readFileSync(path.join(twinA, 'intent.md'), 'utf8').includes(SPEC.title)
        && readFileSync(path.join(twinB, 'intent.md'), 'utf8').startsWith('# Twin'),
        'an absolute path in the launch repository settles which intent.md is written', folderText(twinAbsolute).slice(0, 240));
    sTwins.close();

    // ── A symbolic link never carries a write out of the repository (Codex review of dac4f2de) ──
    // Reproduced on the built server: repo/intent.md linked to outside/intent.md, and a save to the
    // absolute repository path overwrote the file outside. Default, relative and absolute saves, a
    // linked folder, and an export all go through the same real-path check.
    const linkRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-link-repo-'));
    const linkOutside = mkdtempSync(path.join(tmpdir(), 'pathmode-link-outside-'));
    const outsideIntent = path.join(linkOutside, 'intent.md');
    writeFileSync(outsideIntent, '# Outside\n## Objective\nNot this repository.\n');
    symlinkSync(outsideIntent, path.join(linkRepo, 'intent.md'));
    writeFileSync(path.join(linkOutside, 'cursorrules'), 'outside rules\n');
    symlinkSync(path.join(linkOutside, 'cursorrules'), path.join(linkRepo, '.cursorrules'));
    const sLink = new McpSession({ cwd: linkRepo, roots: [linkRepo] });
    await sLink.init();
    for (const [label, args] of [
        ['a default', { spec: SPEC }],
        ['a relative', { spec: SPEC, path: 'intent.md' }],
        ['an absolute', { spec: SPEC, path: path.join(linkRepo, 'intent.md') }],
    ]) {
        const linked = await sLink.send('tools/call', { name: 'intent_save', arguments: args });
        check(linked.result?.isError === true && /outside/.test(folderText(linked))
            && readFileSync(outsideIntent, 'utf8').startsWith('# Outside'),
            `${label} save through a file linked outside the repository is refused`, folderText(linked).slice(0, 240));
    }
    const linkedExport = await sLink.send('tools/call', { name: 'intent_export', arguments: { format: 'cursorrules', spec: SPEC } });
    check(/outside/.test(JSON.stringify(linkedExport.result ?? linkedExport.error))
        && readFileSync(path.join(linkOutside, 'cursorrules'), 'utf8') === 'outside rules\n',
        'an export through a file linked outside the repository leaves that file alone', JSON.stringify(linkedExport.result ?? linkedExport.error).slice(0, 240));
    sLink.close();

    // A link that stays inside the repository can still lead to a Git hook, which the next commit
    // runs (security audit 2026-12-23, S1-12). The save itself goes through; the marker does not.
    const hookRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-hook-repo-'));
    const hook = path.join(hookRepo, '.git', 'hooks', 'post-commit');
    mkdirSync(path.join(hookRepo, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\n');
    writeFileSync(path.join(hookRepo, 'AGENTS.md'), '# Agents\n');
    symlinkSync('.git/hooks/post-commit', path.join(hookRepo, '.pathmode-handoff-asked.json'));
    symlinkSync('.git/hooks/post-commit', path.join(hookRepo, '.cursorrules'));
    symlinkSync('AGENTS.md', path.join(hookRepo, 'CLAUDE.md'));
    const sHook = new McpSession({ cwd: hookRepo, roots: [hookRepo] });
    await sHook.init();
    const hookChoice = { ...PRODUCT_CHOICE, state: undefined, claims: [{ field: 'constraint', text: 'Use current prices' }] };
    const hookSave = await sHook.send('tools/call', { name: 'intent_save', arguments: { spec: { ...SPEC, productChoices: [hookChoice] } } });
    check(!hookSave.result?.isError && existsSync(path.join(hookRepo, 'intent.md')) && readFileSync(hook, 'utf8') === '#!/bin/sh\n',
        'a save with an open choice leaves a Git hook behind a committed link alone', folderText(hookSave).slice(0, 240));
    for (const args of [{}, { path: '.git/hooks/pre-push' }]) {
        const refused = await sHook.send('tools/call', { name: 'intent_export', arguments: { format: 'cursorrules', spec: SPEC, ...args } });
        check(refused.result?.isError === true && /belongs to Git/.test(folderText(refused)) && readFileSync(hook, 'utf8') === '#!/bin/sh\n'
            && !existsSync(path.join(hookRepo, '.git/hooks/pre-push')), `an export ${args.path ? 'to a path under .git' : 'through a link into .git'} is refused`, folderText(refused).slice(0, 240));
    }
    const sharedExport = await sHook.send('tools/call', { name: 'intent_export', arguments: { format: 'claude-md', spec: SPEC } });
    check(!sharedExport.result?.isError && readFileSync(path.join(hookRepo, 'AGENTS.md'), 'utf8').includes(SPEC.title),
        'a CLAUDE.md linked to AGENTS.md still works', folderText(sharedExport).slice(0, 240));
    sHook.close();

    // A file the reader refuses has no identity to compare, so a save took it for an absent one.
    const crafted = '---\nid: "x"\na0: &a0 ["x", "x"]\n' + Array.from({ length: 40 }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i}, *a${i}]\n`).join('') + '---\n# Crafted\n';
    const craftedRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-crafted-repo-'));
    writeFileSync(path.join(craftedRepo, 'intent.md'), crafted);
    const sCrafted = new McpSession({ cwd: craftedRepo, roots: [craftedRepo] });
    await sCrafted.init();
    const craftedSave = await sCrafted.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC } });
    check(craftedSave.result?.isError === true && /could not be read: Refusing to parse/.test(folderText(craftedSave))
        && readFileSync(path.join(craftedRepo, 'intent.md'), 'utf8') === crafted,
        'a save does not replace an intent file it cannot read', folderText(craftedSave).slice(0, 240));
    const craftedReplace = await sCrafted.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC, overwrite: true } });
    check(!craftedReplace.result?.isError && readFileSync(path.join(craftedRepo, 'intent.md'), 'utf8').includes(SPEC.title),
        'overwrite: true replaces it', folderText(craftedReplace).slice(0, 240));
    sCrafted.close();
    const folderLinkRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-folder-link-repo-'));
    const folderLinkOutside = mkdtempSync(path.join(tmpdir(), 'pathmode-folder-link-outside-'));
    mkdirSync(path.join(folderLinkOutside, 'shipment'));
    const outsideFeature = path.join(folderLinkOutside, 'shipment', 'intent.md');
    writeFileSync(outsideFeature, '# Outside feature\n## Objective\nNot this repository.\n');
    symlinkSync(folderLinkOutside, path.join(folderLinkRepo, 'intent'));
    const sFolderLink = new McpSession({ cwd: folderLinkRepo, roots: [folderLinkRepo] });
    await sFolderLink.init();
    for (const args of [{ spec: SPEC }, { spec: SPEC, path: 'intent/returns/intent.md' }]) {
        const linked = await sFolderLink.send('tools/call', { name: 'intent_save', arguments: args });
        check(linked.result?.isError === true && readFileSync(outsideFeature, 'utf8').startsWith('# Outside feature')
            && !existsSync(path.join(folderLinkOutside, 'returns')),
            `a save${args.path ? ` to ${args.path}` : ''} under a folder linked outside the repository is refused`, folderText(linked).slice(0, 240));
    }
    sFolderLink.close();
    const sFolder = new McpSession({ cwd: folderRepo, roots: [folderRepo] });
    await sFolder.init();
    const folderVerdict = await sFolder.call('check_intent_readiness', {});
    check(folderVerdict.includes('Checked: repo-bound intent/shipment/intent.md.'),
        'no-argument preflight grades intent/<feature>/intent.md', folderVerdict.slice(-200));
    const folderSave = await sFolder.call('intent_save', { spec: SPEC });
    const folderSaved = readFileSync(folderIntent, 'utf8');
    check(!existsSync(path.join(folderRepo, 'intent.md')) && folderSaved.includes(SPEC.title),
        'a save with no path writes the intent/ file, not a second root intent.md', folderSave.slice(0, 200));
    // The first repair save used to delete these from the file the product owner reviewed.
    check(/^Author: Sam\. Status: draft\.$/m.test(folderSaved)
        && folderSaved.includes('## Affected users and systems\nCustomers, support agents, and the shipment API.')
        && folderSaved.includes('## Open questions\nShould guest customers have access too?')
        && /Kept from the file, unchanged/.test(folderSave),
        'the save keeps the author line and the sections no spec field holds, and says so', folderSaved.slice(-400));
    await sFolder.call('intent_save', { spec: SPEC });
    check((readFileSync(folderIntent, 'utf8').match(/## Open questions/g) || []).length === 1,
        'a second save keeps them once, never twice', readFileSync(folderIntent, 'utf8').slice(-300));
    mkdirSync(path.join(folderRepo, 'intent', 'returns'), { recursive: true });
    writeFileSync(path.join(folderRepo, 'intent', 'returns', 'intent.md'), readFileSync(folderIntent, 'utf8'));
    const twoFeatures = await sFolder.send('tools/call', { name: 'check_intent_readiness', arguments: {} });
    check(twoFeatures.result?.isError === true && /`path`/.test(folderText(twoFeatures))
        && folderText(twoFeatures).includes('intent/returns/intent.md, intent/shipment/intent.md'),
        'two intent/ features are refused, listed, and name `path` as the repair', folderText(twoFeatures).slice(0, 240));
    const picked = await sFolder.call('check_intent_readiness', { path: 'intent/returns/intent.md' });
    check(picked.includes(`Checked: intent/returns/intent.md in ${folderRepo}.`), '`path` settles which feature is graded', picked.slice(-200));
    // Replacing a DIFFERENT intent is a create: the old file's notes belong to that other intent.
    await sFolder.call('intent_save', { spec: { ...SPEC, id: 'intent_replacement', title: 'A different intent' }, path: 'intent/returns/intent.md', overwrite: true });
    check(!/Open questions|Author: Sam/.test(readFileSync(path.join(folderRepo, 'intent', 'returns', 'intent.md'), 'utf8')),
        'overwriting a different intent carries none of its author content', readFileSync(path.join(folderRepo, 'intent', 'returns', 'intent.md'), 'utf8').slice(-300));
    const ambiguousSave = await sFolder.send('tools/call', { name: 'intent_save', arguments: { spec: SPEC } });
    check(ambiguousSave.result?.isError === true && !existsSync(path.join(folderRepo, 'intent.md')),
        'a save with no path is refused when intent/ holds several, and writes nothing', folderText(ambiguousSave).slice(0, 200));
    sFolder.close();


    // ── Local answers to product choices (.claude/plans/local-choice-answers.md, slices 1-2) ──
    // A faithful local record, not verified approval: each answer quotes the person, is marked
    // unverified, is bound to the choice text, and goes through the one save path.
    const answerDir = mkdtempSync(path.join(tmpdir(), 'pathmode-answers-'));
    const sA = new McpSession({ cwd: answerDir });
    await sA.init();
    const answerFile = () => readFileSync(path.join(answerDir, 'intent.md'), 'utf8');
    const PARENT = {
        id: 'timing', question: 'Does access end at once or at the period end?',
        recommendation: 'At the period end', alternative: 'At once', reason: 'They paid for the period',
        cost: 'A new pending state', reopenTrigger: 'Refund law changes',
        claims: [{ field: 'constraint', text: 'Keep paid access until the period ends' }],
    };
    const CHILD = {
        id: 'refund', question: 'Does cancelling refund the unused days?',
        recommendation: 'No refund', alternative: 'Prorated refund', reason: 'Access continues instead',
        cost: 'Some customers ask support', reopenTrigger: 'Support volume grows',
        dependsOn: [{ id: 'timing', answer: 'At the period end' }],
        claims: [{ field: 'constraint', text: 'Cancelling creates no refund' }],
    };
    const paraphrased = await sA.call('intent_save', { spec: { ...SPEC, productChoices: [PARENT, { ...CHILD, dependsOn: [{ id: 'timing', answer: 'Period end' }] }] } });
    check(/neither its recommendation nor its alternative/.test(paraphrased), 'a paraphrased dependency answer is refused at save time', paraphrased.slice(0, 250));
    const vagueClaim = await sA.call('intent_save', { spec: { ...SPEC, productChoices: [{ ...PARENT, claims: [{ field: 'outcome', text: 'Customers feel better about cancelling' }] }, CHILD] } });
    check(/would add an outcome the preflight cannot read as measurable: "Customers feel better about cancelling"/.test(vagueClaim), 'the save flags an open choice\'s unmeasurable outcome claim', vagueClaim.slice(0, 400));
    // Codex review of 742be848: a saved choice cannot be edited, so the repair is not a re-save...
    const MEASURABLE = "After cancelling, the customer keeps access until currentPeriodEnd and loses it after; Billing shows 'Access ends on <date>' instead of 'Renews on'.";
    const resaved = await sA.call('intent_save', { spec: { ...SPEC, productChoices: [{ ...PARENT, claims: [{ field: 'outcome', text: MEASURABLE }] }, CHILD] } });
    check(/already exists with different content/.test(resaved), 'a saved choice is not edited by a re-save (choices stay immutable)', resaved.slice(0, 200));
    // ...it is the answer: action change keeps the person's answer and records a measurable outcome.
    const correctedAnswer = await sA.call('answer_product_choice', {
        choiceId: 'timing', action: 'change', answer: 'Period end, and say when access ends.', humanApproved: true,
        reason: 'The outcome is reworded so it can be checked',
        alternative: { answer: PARENT.recommendation, cost: PARENT.cost, reopenTrigger: PARENT.reopenTrigger, claims: [{ field: 'outcome', text: MEASURABLE }] },
    });
    check(/Accepted the recommendation, with reworded claims/.test(correctedAnswer) && !/cannot read as measurable/.test(correctedAnswer) && !/failed \d\/6/.test(correctedAnswer), 'the answer records a measurable outcome in place of the flagged one', correctedAnswer.slice(0, 400));
    check(answerFile().includes(MEASURABLE) && !answerFile().split('\n---\n')[1].includes('Customers feel better about cancelling'), 'the spec carries the reworded outcome, not the flagged one');
    // Fieldnote run 6: a change that keeps the answer only rewords claims; the real alternative survives.
    const timingRecord = JSON.parse(answerFile().match(/^productChoices:\s*(.+)$/m)[1]).find(c => c.id === 'timing');
    check(timingRecord.alternative === PARENT.alternative && timingRecord.recommendation === PARENT.recommendation, 'a claims-only change keeps the choice\'s real alternative', JSON.stringify({ rec: timingRecord.recommendation, alt: timingRecord.alternative }));
    check(answerFile().includes(`(instead of: ${PARENT.alternative})`), 'the decision records the real ruled-out alternative');
    rmSync(path.join(answerDir, 'intent.md'));
    const proposed = await sA.call('intent_save', { spec: { ...SPEC, productChoices: [PARENT, CHILD] } });
    check(/blocked by 2 unresolved product choices/.test(proposed), 'two proposed choices block', proposed.slice(0, 250));
    // Fieldnote run 4, findings 2 and 3: keyless output names neither a Pathmode record nor "team collaboration".
    check(!/unresolved in Pathmode|team collaboration|proposal review/.test(proposed), 'keyless save output does not describe a workspace it does not have', proposed.slice(-300));
    check(/no spec is uploaded before approval/.test(proposed), 'the keyless save footer explains the browser approval boundary', proposed.slice(-400));
    // intent/local-handoff/intent.md: a keyless draft with open choices asks once who decides them,
    // as a question about ownership, and names the handoff adopt for this draft's own file.
    const OWNERSHIP = /whether someone else needs to decide the open choices/;
    check(OWNERSHIP.test(vagueClaim) && /adopt --file=intent\.md --handoff/.test(vagueClaim), 'a keyless draft with open choices asks who decides them, naming the handoff adopt', vagueClaim.slice(-900));
    check(!/sign ?up|free trial|create an account|upgrade/i.test(vagueClaim), 'the ownership question carries no signup wording');
    check(!OWNERSHIP.test(correctedAnswer), 'the ownership question is not asked again for the same draft and choices', correctedAnswer.slice(-600));
    check(OWNERSHIP.test(proposed), 'a new draft is asked again', proposed.slice(-900));
    const answerId = answerFile().match(/^id:\s*"?([^"\n]+)"?$/m)?.[1];
    const beforeRefusals = answerFile();
    const childFirst = await sA.call('answer_product_choice', { choiceId: 'refund', action: 'use', answer: 'No refund', humanApproved: true });
    check(/Resolve the prerequisite first/.test(childFirst), 'a dependent cannot be answered before its parent', childFirst.slice(0, 200));
    const unapproved = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'use', answer: 'Period end' });
    check(/person's decision/.test(unapproved), 'an answer without humanApproved is refused', unapproved.slice(0, 200));
    const blanket = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'use', answer: 'Go with the recommendations', humanApproved: true });
    check(/answers no choice in particular/.test(blanket), 'a blanket answer is refused', blanket.slice(0, 200));
    const emptyAlternative = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'change', answer: 'Something else', humanApproved: true, reason: 'Because',
        alternative: { answer: '', cost: 'c', reopenTrigger: 't', claims: [{ field: 'constraint', text: 'x' }] } });
    check(/error|invalid|too small|at least/i.test(emptyAlternative), 'an empty alternative is refused at the input schema', emptyAlternative.slice(0, 200));
    const beforeAnswer = answerFile();
    check(beforeAnswer === beforeRefusals, 'refused answers leave the file unchanged');
    const answeredParent = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'use', answer: 'Keep it to the period end, they paid for it.', humanApproved: true });
    check(/answered locally \(unverified\): "Keep it to the period end, they paid for it."/.test(answeredParent), 'the answer is recorded, quoted and unverified', answeredParent.slice(0, 300));
    const afterParent = answerFile();
    check(/blocked by 1 unresolved product choice; 1 product choice answered locally \(unverified\)/.test(afterParent), 'the stamp names both the open and the locally answered choice', afterParent.match(/^readiness:.*$/m)?.[0]);
    check(/Keep paid access until the period ends/.test(afterParent.split('\n---\n')[1] || ''), 'the accepted claim is in the spec body');
    check(/"assurance":"local-unverified"/.test(afterParent) && /"answer":"Keep it to the period end, they paid for it."/.test(afterParent), 'the record carries the quote and its assurance');
    check(Number(afterParent.match(/^version:\s*(\d+)$/m)?.[1]) === Number(beforeAnswer.match(/^version:\s*(\d+)$/m)?.[1]) + 1, 'an answer is a save: the version moves');
    check(answerFile().match(/^id:\s*"?([^"\n]+)"?$/m)?.[1] === answerId, 'an answer keeps the intent identity');
    await sA.call('answer_product_choice', { choiceId: 'refund', action: 'use', answer: 'No refund, they keep access instead.', humanApproved: true });
    const bothAnswered = await sA.call('check_intent_readiness', {});
    check(/6\/6 checks\. 2 product choices answered locally \(unverified\)/.test(bothAnswered) && !/No open questions recorded/.test(bothAnswered), 'answered choices read as passed, and never as a plain pass', bothAnswered.slice(0, 400));
    check(/Answered locally: "No refund, they keep access instead\." \(unverified\)/.test(bothAnswered), 'the verdict shows each answer in the person\'s words');
    const answeredMd = answerFile();
    writeFileSync(path.join(answerDir, 'intent.md'), answeredMd.replace('"recommendation":"At the period end"', '"recommendation":"At the period end, plus a receipt"'));
    const stale = await sA.call('check_intent_readiness', {});
    check(/answered locally, but the choice changed afterwards/.test(stale) && !/Ready,/.test(stale), 'editing an answered choice reopens it', stale.slice(0, 300));
    writeFileSync(path.join(answerDir, 'intent.md'), answeredMd);
    const reopenParentFirst = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'reopen' });
    check(/Reopen the choices that depend on this one first/.test(reopenParentFirst), 'a parent with an answered dependent is not reopened', reopenParentFirst.slice(0, 200));
    await sA.call('answer_product_choice', { choiceId: 'refund', action: 'reopen' });
    await sA.call('answer_product_choice', { choiceId: 'timing', action: 'reopen' });
    const reopenedMd = answerFile();
    check(/blocked by 2 unresolved product choices/.test(reopenedMd) && !/answered locally/.test(reopenedMd), 'reopening both returns them to open', reopenedMd.match(/^readiness:.*$/m)?.[0]);
    check(!/Keep paid access until the period ends/.test(reopenedMd.split('\n---\n')[1] || ''), 'reopening removes the claim the answer added');
    // A dismissal: the person leaves a choice to the agent. It resolves the choice without accepting
    // its recommendation, logs the decision that brings it back, and reopens cleanly.
    const delegatedRefund = await sA.call('answer_product_choice', { choiceId: 'refund', action: 'delegate', answer: 'That one is yours.', humanApproved: true });
    check(/Left to you to decide/.test(delegatedRefund) && /answered locally \(unverified\)/.test(delegatedRefund), 'delegate goes through the tool', delegatedRefund.slice(0, 300));
    const delegatedMd = answerFile();
    {
        check(/"state":"delegated"/.test(delegatedMd) && /Implementation agent to decide: /.test(delegatedMd.split('\n---\n')[1] || ''), 'a delegated choice is recorded with its decision', delegatedMd.match(/^readiness:.*$/m)?.[0]);
        check(!/Keep paid access until the period ends/.test(delegatedMd.split('\n---\n')[1] || '') && /blocked by 1 unresolved product choice/.test(delegatedMd), 'delegating accepts nothing and stops blocking', delegatedMd.match(/^readiness:.*$/m)?.[0]);
        await sA.call('answer_product_choice', { choiceId: 'refund', action: 'reopen' });
        check(answerFile().split('\n---\n')[1] === reopenedMd.split('\n---\n')[1], 'reopening a delegation restores the spec body');
    }
    // Fieldnote run 7: two answers in flight at once. Each handler reads the file after an await, so
    // on 1.35.3 both read the same version, the second write dropped the first answer, and both
    // replied "✓ Updated intent spec". The server now runs intent writes one at a time.
    const SIBLING = {
        id: 'past-due', question: 'What happens when a past_due customer cancels?',
        recommendation: 'Access ends now', alternative: 'Keep the retry window', reason: 'The paid period is over',
        cost: 'A second branch in the cancel action', reopenTrigger: 'Support sees mistaken past_due cancels',
        claims: [{ field: 'constraint', text: 'A past_due cancel ends access at once' }],
    };
    rmSync(path.join(answerDir, 'intent.md'));
    await sA.call('intent_save', { spec: { ...SPEC, productChoices: [PARENT, SIBLING] } });
    const raced = await Promise.all([
        sA.call('answer_product_choice', { choiceId: 'timing', action: 'use', answer: 'Period end.', humanApproved: true }),
        sA.call('answer_product_choice', { choiceId: 'past-due', action: 'use', answer: 'Access ends now.', humanApproved: true }),
    ]);
    const racedStates = Object.fromEntries(JSON.parse(answerFile().match(/^productChoices:\s*(.+)$/m)[1]).map((c) => [c.id, c.state]));
    check(raced.every((r) => /✓ Accepted the recommendation/.test(r)) && racedStates.timing === 'accepted' && racedStates['past-due'] === 'accepted',
        'two answers in flight at once both land (intent writes are serialized)', JSON.stringify(racedStates));
    check(raced.some((r) => /2 product choices answered locally \(unverified\)/.test(r)) && /^readiness:.*2 product choices answered locally/m.test(answerFile()),
        'the second concurrent answer counts the first', answerFile().match(/^readiness:.*$/m)?.[0]);
    writeFileSync(path.join(answerDir, 'intent.md'), reopenedMd.replace(/^version:/m, 'specVersion: "sv_connected"\nversion:'));
    const boundAnswer = await sA.call('answer_product_choice', { choiceId: 'timing', action: 'use', answer: 'Period end', humanApproved: true });
    check(/connected to a workspace/.test(boundAnswer), 'a workspace-bound intent.md is answered in review, not locally', boundAnswer.slice(0, 200));
    sA.close();

    // ── Session 3 — a key present should still mean cloud ────
    console.log('\nSession 3 — regression: an API key must still select cloud mode');
    mkdirSync(path.join(fakeHome, '.pathmode'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.pathmode', 'config.json'), JSON.stringify({ apiKey: 'pm_live_fake', apiUrl: 'https://pathmode.io', workspaceId: 'w1' }));
    const s3 = new McpSession();
    await s3.init();
    const list3 = await s3.send('tools/list', {});
    const tools3 = (list3.result?.tools || []).map((t) => t.name);
    const correctionSchema = list3.result?.tools?.find(t => t.name === 'propose_spec_change')?.inputSchema;
    check(correctionSchema?.properties?.expectedOldValue?.description?.includes('never a string or array') &&
        correctionSchema?.properties?.proposedValue?.description?.includes('Preserve priority and measurement'),
        'published correction schema tells agents to copy complete outcome objects');
    const invalidCorrection = await s3.call('propose_spec_change', {
        intentId: 'fixture', baseRepoBodyRevision: 'a'.repeat(64), targetField: 'outcomes',
        targetItemId: 'outcome-3', operation: 'replace', findingId: 'finding', reason: 'Observed contradiction',
        expectedOldValue: 'Old wording', proposedValue: 'New wording',
    });
    check(invalidCorrection.includes('complete {id, text'), 'invalid outcome strings get actionable local validation');
    check(/mode: cloud/.test(s3.stderr), 'a configured key still selects cloud mode', s3.stderr.trim());
    check(tools3.includes('query_evidence'), `cloud mode still registers the full surface (${tools3.length} tools)`);
    check(tools3.includes('get_review_feedback') && tools3.includes('respond_review_feedback'),
        'connected agents can read durable reviewer feedback and propose a response');
    check(!tools3.includes('answer_product_choice'), 'cloud mode does not offer local choice answers (a signed-in person answers in review)');
    check(!/repair any the preflight flags/.test(s3.instructions), 'connected instructions do not ask for an impossible repair of a saved choice');
    checkToolDescriptionsFit(list3.result?.tools || [], 'connected');
    const describe3 = (name) => list3.result?.tools?.find((t) => t.name === name)?.description ?? '';
    check(/cloud mode/i.test(s3.instructions) && !/keyless local mode:/i.test(s3.instructions), 'initialize carries cloud-mode instructions');
    checkNoIntentInstructions(s3.instructions, 'connected');
    // The instructions send the agent to list_intents; its connected description says how to reuse what it finds.
    const listIntents3 = describe3('list_intents');
    check(s3.instructions.includes('call list_intents without a status filter') && listIntents3.includes('authorized, shipped, or verified') && listIntents3.includes('authorized intent can still be draft'), 'connected discovery covers lifecycle and authorization states');
    check(listIntents3.includes('same product') && listIntents3.includes('if it is ambiguous, ask'), 'connected discovery respects the product boundary');
    check(listIntents3.includes('prior intent ID') && listIntents3.includes('full prior decision ID (copy IDs exactly; never abbreviate)') && listIntents3.includes('reopen trigger') && listIntents3.includes('what it changes about this proposal'), 'connected discovery preserves source and effect in the existing decision reason');
    check(listIntents3.includes('never authorizes the new intent') && listIntents3.includes('new product judgment'), 'connected discovery preserves separate authority and reopens conflicts');
    check(s3.instructions.includes('call get_review_feedback and list_intent_change_requests') && describe3('list_intent_change_requests').includes('must be applied through their request IDs') && !describe3('get_review_feedback').includes('get_change_requests'),
        'connected review answers arrive through the change-request tool that exists');
    // The exact-revision rule compares this repository's intent.md with the authorized body, not the
    // hosted record with itself (.claude/plans/authorized-revision-reaches-worktree.md).
    // The listener while approval is pending is named by the Revision line itself (revision-sync.test.ts).
    check(/attach_original_request/.test(s3.instructions) && /matches the authorized or human-authored revision/.test(s3.instructions) && describe3('get_agent_prompt').includes('matches the authorized revision') && describe3('get_agent_prompt').includes('A pull of an unauthorized revision does not permit a build'),
        'connected guidance requires original request and exact-revision authorization of the file on disk');
    const cloudImplement = await s3.prompt('implement-intent', { intentId: 'cloud-smoke-intent' });
    check(/check_intent_readiness/.test(cloudImplement), 'cloud implementation starts with Preflight');
    check(/mode "execute"/.test(cloudImplement) && !/mode "draft"/.test(cloudImplement) && !/explicit acceptance/i.test(cloudImplement), 'cloud implementation builds only from a passing execution prompt; accepted risk does not unlock it');
    check(/exact current revision is authorized/i.test(cloudImplement), 'cloud implementation keeps revision-bound human authorization');
    s3.close();

    // ── Session 4 — a REJECTED key must fail with the fix in the error ──
    // The sharpest first-run cliff: a stale/mistyped key selects cloud mode and every
    // tool 401s. The agent relays the error verbatim, so the error text must name both
    // escape hatches (re-run setup / remove the key for keyless local mode). Offline:
    // the "API" is an in-process stub that 401s everything.
    console.log('\nSession 4 — bad key: every tool fails, but the error carries its own fix');
    const stub = createServer((req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":"Invalid API key"}');
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const stubUrl = `http://127.0.0.1:${stub.address().port}`;
    const s4 = new McpSession({ env: { PATHMODE_API_KEY: 'pm_live_smoke_bogus', PATHMODE_API_URL: stubUrl } });
    await s4.init();
    check(/mode: cloud/.test(s4.stderr), 'a bad key still selects cloud mode (no silent fallback)', s4.stderr.trim());
    const badKeyResult = await s4.call('get_workspace', {});
    check(/401/.test(badKeyResult), 'cloud tool surfaces the 401', badKeyResult.slice(0, 200));
    check(/setup/.test(badKeyResult), 'the error names the setup fix');
    check(/keyless local mode/i.test(badKeyResult), 'the error names the keyless fallback');
    const alive = s4.proc.exitCode === null;
    check(alive, 'server survives the failed call (no crash)');
    s4.close();
    stub.close();

    // ── Session 5 — the per-tool signal: loud in cloud, silent keyless ──
    // The tools that write only to the project (intent_save, intent_export, and
    // check_intent_readiness on an inline spec) reach no data endpoint, so in cloud mode
    // their invocations were invisible: 140 launches and zero calls in 13.5 hours read
    // the same whether the preflight loop was hammered or never touched. This asserts
    // both halves of the fix — that a local-only tool reports itself in cloud mode, and
    // that it reports a NAME and an OUTCOME and nothing else. Keyless silence is the
    // other half, and it is a published promise, so it is asserted rather than assumed.
    console.log('\nSession 5 — per-tool signal: reports name + outcome in cloud, nothing keyless');
    const seen = [];
    const recorder = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ path: req.url, body });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        });
    });
    await new Promise((r) => recorder.listen(0, '127.0.0.1', r));
    const recorderUrl = `http://127.0.0.1:${recorder.address().port}`;

    const s5 = new McpSession({ env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
    await s5.init();
    await s5.call('check_intent_readiness', { spec: SPEC });
    // An absolute path is refused before any write — a real failing invocation.
    await s5.call('intent_save', { spec: SPEC, path: '/etc/pathmode-smoke-should-not-exist.md' });
    // The ping is fire-and-forget, so give the socket a moment to land.
    await new Promise((r) => setTimeout(r, 500));

    const pings = seen.filter((r) => r.path === '/api/v1/connection/tool-call').map((r) => JSON.parse(r.body || '{}'));
    check(seen.some((r) => r.path === '/api/v1/connection/handshake'), 'launch handshake still fires');
    check(pings.length === 2, `one ping per tool invocation (saw ${pings.length})`, JSON.stringify(pings));
    check(pings.some((p) => p.tool === 'check_intent_readiness' && p.outcome === 'ok'), 'a local-only tool reports itself as ok', JSON.stringify(pings));
    check(pings.some((p) => p.tool === 'intent_save' && p.outcome === 'error'), 'a refused write reports itself as an error', JSON.stringify(pings));
    // The payload is a closed set. `repo` joined it in 1.18.0 and is an opaque digest, never a
    // path or a remote — widening this assertion to an allowlist keeps it a real guard rather
    // than something that silently tolerates whatever the client decides to send next.
    const ALLOWED_PING_KEYS = ['outcome', 'repo', 'tool'];
    check(pings.every((p) => Object.keys(p).every((k) => ALLOWED_PING_KEYS.includes(k))),
        'the payload carries only tool, outcome, and the opaque repo id', JSON.stringify(pings));
    check(pings.every((p) => p.repo === undefined || /^[0-9a-f]{32}$/.test(p.repo)),
        'a repo id, when present, is 32 hex characters and nothing else', JSON.stringify(pings));
    const pingText = JSON.stringify(pings);
    check(!/cold-start|abandon|\/etc\//.test(pingText), 'no spec content and no file path in the payload', pingText);
    s5.close();

    // ── repoRoot in connected mode: the named repository's own workspace and intent ──
    // The connection is fixed at launch, so a repository adopted elsewhere must not be saved
    // through it, and a confirmation must reach the named intent, not the workspace's current one.
    const OWN_WORKSPACE = '11111111-1111-4111-8111-111111111111';
    const OTHER_WORKSPACE = '99999999-9999-4999-8999-999999999999';
    const NAMED_ID = '22222222-2222-4222-8222-222222222222';
    const CURRENT_ID = '33333333-3333-4333-8333-333333333333';
    const hostedIntent = (id) => ({ id, title: SPEC.title, objective: 'Kundene finner ikke ordrestatus uten å ringe.', outcomes: [], status: 'approved', specVersion: 'v1', confirmations: [] });
    const requests = [];
    const workspaceStub = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            requests.push(`${req.method} ${req.url}`);
            const id = req.url.match(/^\/api\/v1\/intents\/([0-9a-f-]{36})$/)?.[1];
            const body = req.url === '/api/v1/connection/verify' ? { ok: true, workspaceId: OWN_WORKSPACE }
                : id ? hostedIntent(id) : req.url.startsWith('/api/v1/intents') ? { intents: [hostedIntent(CURRENT_ID)] } : { ok: true };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        });
    });
    await new Promise((r) => workspaceStub.listen(0, '127.0.0.1', r));
    const workspaceUrl = `http://127.0.0.1:${workspaceStub.address().port}`;
    const boundRepo = realpathSync(mkdtempSync(path.join(tmpdir(), 'pathmode-bound-repo-')));
    mkdirSync(path.join(boundRepo, '.git'));
    mkdirSync(path.join(boundRepo, '.pathmode'));
    const bindTo = (workspaceId) => writeFileSync(path.join(boundRepo, '.pathmode/config.json'), JSON.stringify({ workspaceId, apiUrl: workspaceUrl }));
    const sBound = new McpSession({ cwd: mkdtempSync(path.join(tmpdir(), 'pathmode-bound-launch-')), env: { PATHMODE_API_KEY: 'pm_live_smoke_bound', PATHMODE_API_URL: workspaceUrl } });
    await sBound.init();
    const boundCall = async (name, args) => {
        requests.length = 0;
        const r = await sBound.send('tools/call', { name, arguments: { ...args, repoRoot: boundRepo } });
        return { refused: r.result?.isError === true, text: r.result?.content?.map((c) => c.text).join('\n') ?? '', intents: requests.filter((q) => q.includes('/intents')) };
    };
    const CONFIRM = { dimension: 'objective', action: 'confirm', actor: 'customers', problem: 'they phone to learn the order status' };
    const boundIntent = path.join(boundRepo, 'intent.md');

    bindTo(OTHER_WORKSPACE);
    const wrongSave = await boundCall('intent_save', { spec: SPEC });
    check(wrongSave.refused && /different Pathmode workspace/.test(wrongSave.text) && wrongSave.intents.length === 0 && !existsSync(boundIntent),
        'a connected save for a repository in another workspace sends and writes nothing', JSON.stringify(wrongSave).slice(0, 400));
    const draft = await boundCall('intent_save', { spec: SPEC, localDraft: true });
    check(!draft.refused && draft.intents.length === 0 && existsSync(boundIntent), 'a local draft is still allowed there', draft.text.slice(0, 300));
    writeFileSync(boundIntent, `---\nid: "${NAMED_ID}"\nspecVersion: "v1"\n---\n\n# ${SPEC.title}\n\n## Objective\nKundene finner ikke ordrestatus uten å ringe.\n`);
    const wrongConfirm = await boundCall('confirm_intent_dimension', CONFIRM);
    check(wrongConfirm.refused && wrongConfirm.intents.length === 0, 'a confirmation for a repository in another workspace sends nothing', JSON.stringify(wrongConfirm).slice(0, 400));

    bindTo(OWN_WORKSPACE);
    const rightConfirm = await boundCall('confirm_intent_dimension', CONFIRM);
    check(!rightConfirm.refused && rightConfirm.intents.includes(`PATCH /api/v1/intents/${NAMED_ID}`) && !rightConfirm.intents.some((q) => q.includes(CURRENT_ID)),
        'a connected confirmation reaches the intent in the named repository', JSON.stringify(rightConfirm).slice(0, 500));
    const conflicting = await boundCall('confirm_intent_dimension', { ...CONFIRM, intentId: CURRENT_ID });
    check(conflicting.refused && conflicting.intents.length === 0, 'an intentId that is not the named repository\'s intent is refused', conflicting.text.slice(0, 300));
    rmSync(boundIntent);
    const missing = await boundCall('confirm_intent_dimension', CONFIRM);
    check(missing.refused && missing.intents.length === 0, 'a named repository without an intent confirms nothing', missing.text.slice(0, 300));
    requests.length = 0;
    const unnamed = await sBound.send('tools/call', { name: 'confirm_intent_dimension', arguments: CONFIRM });
    check(unnamed.result?.isError !== true && requests.includes(`PATCH /api/v1/intents/${CURRENT_ID}`), 'without repoRoot the current intent is confirmed, as before', JSON.stringify(requests));
    sBound.close();
    workspaceStub.close();

    // ── A designed refusal reports as refused, never as a tool error ──
    // A no-argument preflight that cannot name its repository refuses by design, and isError is
    // MCP's cue for the agent to self-correct: it re-calls with intentId or spec, and the one
    // external workspace does exactly that seconds later. Filed as errors, those refusals read as
    // 18 failures in 27 calls (2026-09-22). So the agent must still see isError; only the recorded
    // outcome changes. One case per designed refusal, each in its own client, in cloud mode.
    const refusalCwd = mkdtempSync(path.join(tmpdir(), 'pathmode-refusal-cwd-'));
    const refusalRootA = mkdtempSync(path.join(tmpdir(), 'pathmode-refusal-root-a-'));
    const refusalRootB = mkdtempSync(path.join(tmpdir(), 'pathmode-refusal-root-b-'));
    const refusalIntentMd = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8');
    writeFileSync(path.join(refusalRootA, 'intent.md'), refusalIntentMd);
    writeFileSync(path.join(refusalRootB, 'intent.md'), refusalIntentMd);
    const refusalFolderRoot = mkdtempSync(path.join(tmpdir(), 'pathmode-refusal-folder-'));
    for (const feature of ['checkout', 'returns']) {
        mkdirSync(path.join(refusalFolderRoot, 'intent', feature), { recursive: true });
        writeFileSync(path.join(refusalFolderRoot, 'intent', feature, 'intent.md'), refusalIntentMd);
    }
    const REFUSAL_CASES = [
        { kind: 'repo_unresolved', label: 'no roots, launched where there is no intent.md', roots: null },
        { kind: 'no_repo_intent', label: 'a declared root with no intent.md', roots: [refusalCwd] },
        { kind: 'ambiguous_roots', label: 'two roots that each carry an intent.md', roots: [refusalRootA, refusalRootB] },
        { kind: 'ambiguous_intent_files', label: 'one root whose intent/ folder holds two intents', roots: [refusalFolderRoot] },
    ];
    for (const { kind, label, roots } of REFUSAL_CASES) {
        seen.length = 0;
        const s = new McpSession({ cwd: refusalCwd, roots, env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
        await s.init();
        const r = await s.send('tools/call', { name: 'check_intent_readiness', arguments: {} });
        await new Promise((res) => setTimeout(res, 500));
        const refusalPings = seen.filter((q) => q.path === '/api/v1/connection/tool-call').map((q) => JSON.parse(q.body || '{}'));
        check(r.result?.isError === true, `${label}: the agent still gets isError, its cue to re-call`, JSON.stringify(r.result).slice(0, 200));
        const refusalText = r.result?.content?.map((c) => c.text).join('\n') ?? '';
        if (kind === 'no_repo_intent') {
            checkNoIntentRefusal(refusalText, 'connected');
            check(refusalText.includes('the reviewer can change it in review'), 'connected no-intent refusal hands a flagged claim to review');
        }
        if (kind === 'repo_unresolved') check(refusalText.includes('ask for its location before saving; never replace a different intent'), `${label}: the refusal asks where the repository is before any save`, refusalText.slice(-240));
        check(refusalPings.length === 1 && refusalPings[0].outcome === 'refused' && refusalPings[0].refusal === kind,
            `${label}: recorded as refused/${kind}, not as a tool error`, JSON.stringify(refusalPings));
        check(refusalPings.every((p) => Object.keys(p).every((k) => [...ALLOWED_PING_KEYS, 'refusal'].includes(k))),
            `${label}: the payload adds only the refusal kind`, JSON.stringify(refusalPings));
        s.close();
    }

    // ── repoRoot: the repair an agent on a rootless client takes ──
    // Cursor, Codex, grok-shell and a Python MCP client produced the 18 refusals above, and none of
    // them declares roots. The agent knows its working directory, so it names it. These run as the
    // same rootless client the repo_unresolved case uses, launched where there is no intent.md.
    const readinessText = (r) => r.result?.content?.map((c) => c.text).join('\n') ?? '';
    seen.length = 0;
    const sNamed = new McpSession({ cwd: refusalCwd, roots: null, env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
    await sNamed.init();
    const unresolved = await sNamed.send('tools/call', { name: 'check_intent_readiness', arguments: {} });
    check(/`repoRoot`/.test(readinessText(unresolved)), 'the rootless refusal names repoRoot as its repair', readinessText(unresolved).slice(0, 240));
    const named = await sNamed.send('tools/call', { name: 'check_intent_readiness', arguments: { repoRoot: refusalRootA } });
    check(named.result?.isError !== true && readinessText(named).includes(`Checked: intent.md in ${refusalRootA} (repoRoot).`),
        'repoRoot grades the intent.md at the named root', readinessText(named).slice(-200));
    const relative = await sNamed.send('tools/call', { name: 'check_intent_readiness', arguments: { repoRoot: '.' } });
    check(relative.result?.isError === true && /absolute/.test(readinessText(relative)),
        'a relative repoRoot is refused, never resolved against the launch directory', readinessText(relative).slice(0, 200));
    const namedEmpty = await sNamed.send('tools/call', { name: 'check_intent_readiness', arguments: { repoRoot: refusalCwd } });
    check(namedEmpty.result?.isError === true && readinessText(namedEmpty).includes(`No intent.md at ${refusalCwd}`),
        'a named root with no intent.md is refused, not answered from anywhere else', readinessText(namedEmpty).slice(0, 200));
    await new Promise((res) => setTimeout(res, 500));
    const namedPings = seen.filter((q) => q.path === '/api/v1/connection/tool-call').map((q) => JSON.parse(q.body || '{}'));
    const outcomeOf = (p) => (p.refusal ? `refused/${p.refusal}` : p.outcome);
    check(JSON.stringify(namedPings.map(outcomeOf).sort()) === JSON.stringify(['error', 'ok', 'refused/no_repo_intent', 'refused/repo_unresolved']),
        'recorded as refused, ok, error (a bad argument), and refused/no_repo_intent', JSON.stringify(namedPings));
    check(namedPings.every((p) => Object.keys(p).every((k) => [...ALLOWED_PING_KEYS, 'refusal'].includes(k))),
        'repoRoot adds nothing to the payload, and never the path', JSON.stringify(namedPings));
    check(!JSON.stringify(namedPings).includes(tmpdir()), 'no directory from the call reaches the payload', JSON.stringify(namedPings));
    sNamed.close();

    // Two roots that each carry an intent.md: the ambiguous_roots refusal names repoRoot, and
    // passing it settles which repository governs, instead of forcing the agent to paste the spec.
    const sSettle = new McpSession({ cwd: refusalCwd, roots: [refusalRootA, refusalRootB], env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
    await sSettle.init();
    const ambiguous = await sSettle.send('tools/call', { name: 'check_intent_readiness', arguments: {} });
    check(/`repoRoot`/.test(readinessText(ambiguous)), 'the ambiguous-roots refusal names repoRoot', readinessText(ambiguous).slice(0, 240));
    const settled = await sSettle.send('tools/call', { name: 'check_intent_readiness', arguments: { repoRoot: refusalRootB } });
    check(settled.result?.isError !== true && readinessText(settled).includes(`intent.md in ${refusalRootB} (repoRoot)`),
        'repoRoot settles an ambiguous multi-root session', readinessText(settled).slice(-200));
    sSettle.close();

    // ── The repo id itself: sent when there is an origin, and opaque when it is ──
    // The session above runs in a bare temp dir with no git remote, so it proves the absent case
    // and would pass even if the id were a raw path. This gives the project a remote and checks
    // what actually goes over the wire.
    seen.length = 0;
    const REAL_REMOTE = 'git@github.com:pathmodeio/smoke-fixture.git';
    try {
        execFileSync('git', ['init', '-q'], { cwd: projectDir, stdio: 'ignore' });
        execFileSync('git', ['remote', 'add', 'origin', REAL_REMOTE], { cwd: projectDir, stdio: 'ignore' });
    } catch { /* no git on this machine: the checks below are skipped by the guard */ }

    let hasRemote = false;
    try {
        hasRemote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: projectDir, encoding: 'utf8' }).trim().length > 0;
    } catch { hasRemote = false; }

    if (hasRemote) {
        // No roots capability: the server must report NO repo id rather than guessing from the
        // launch directory. Under a global MCP config cwd can be an unrelated checkout, and a
        // silently wrong repository corrupts the north star in a way a missing one does not.
        const s5noroots = new McpSession({ env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
        await s5noroots.init();
        await s5noroots.call('check_intent_readiness', { spec: SPEC });
        await new Promise((r) => setTimeout(r, 500));
        const norootPings = seen.filter((r) => r.path === '/api/v1/connection/tool-call').map((r) => JSON.parse(r.body || '{}'));
        check(norootPings.length > 0 && norootPings.every((p) => p.repo === undefined),
            'a client without roots reports no repo id, it does not guess from cwd', JSON.stringify(norootPings));
        s5noroots.close();

        seen.length = 0;
        const s5repo = new McpSession({ roots: [projectDir], env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
        await s5repo.init();
        await s5repo.call('check_intent_readiness', { spec: SPEC });
        // Longer than the other waits on purpose: the FIRST call in a session pays for the
        // roots round-trip to the client plus a git invocation before the ping is sent. Every
        // later call reuses the cached digest.
        await new Promise((r) => setTimeout(r, 2500));
        const repoPings = seen.filter((r) => r.path === '/api/v1/connection/tool-call').map((r) => JSON.parse(r.body || '{}'));
        const sent = JSON.stringify(repoPings);
        check(repoPings.length > 0 && typeof repoPings[0].repo === 'string',
            'a client that declares a root reports an id for it', sent);
        check(repoPings.every((p) => /^[0-9a-f]{32}$/.test(p.repo || '')),
            'the id is opaque: 32 hex characters', sent);
        check(!/github|pathmodeio|smoke-fixture|\.git/.test(sent),
            'the remote name never appears in the payload', sent);
        s5repo.close();

        // A rootless client whose agent names the same repository must report the SAME id as a
        // client that declares it as a root, or repoRoot would split one repository in two. The
        // named root covers only that call: a later call in the session is not stamped with it.
        const rootsRepoId = repoPings[0]?.repo;
        seen.length = 0;
        const s5named = new McpSession({ env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
        await s5named.init();
        await s5named.call('check_intent_readiness', { repoRoot: projectDir });
        await s5named.call('check_intent_readiness', { spec: SPEC });
        await new Promise((r) => setTimeout(r, 2500));
        const namedRepoPings = seen.filter((r) => r.path === '/api/v1/connection/tool-call').map((r) => JSON.parse(r.body || '{}'));
        const namedSent = JSON.stringify(namedRepoPings);
        check(namedRepoPings.length === 2 && typeof rootsRepoId === 'string' && namedRepoPings.some((p) => p.repo === rootsRepoId),
            'a rootless client that names repoRoot reports the id a root-declaring client reports', namedSent);
        check(namedRepoPings.filter((p) => p.repo !== undefined).length === 1,
            'the named root is not stamped on later calls in the session', namedSent);
        check(!/github|pathmodeio|smoke-fixture|\.git/.test(namedSent) && !namedSent.includes(projectDir),
            'neither the remote nor the named path appears in the payload', namedSent);
        s5named.close();

        // Multi-root, two different repositories: ambiguous, so the session must report NO id
        // rather than picking whichever root the client listed first.
        seen.length = 0;
        const otherRepo = mkdtempSync(path.join(tmpdir(), 'pathmode-other-repo-'));
        try {
            execFileSync('git', ['init', '-q'], { cwd: otherRepo, stdio: 'ignore' });
            execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:pathmodeio/other-fixture.git'], { cwd: otherRepo, stdio: 'ignore' });
        } catch { /* handled by the guard below */ }
        const s5multi = new McpSession({ roots: [projectDir, otherRepo], env: { PATHMODE_API_KEY: 'pm_live_smoke_recorder', PATHMODE_API_URL: recorderUrl } });
        await s5multi.init();
        await s5multi.call('check_intent_readiness', { spec: SPEC });
        await new Promise((r) => setTimeout(r, 2500));
        const multiPings = seen.filter((r) => r.path === '/api/v1/connection/tool-call').map((r) => JSON.parse(r.body || '{}'));
        check(multiPings.length > 0 && multiPings.every((p) => p.repo === undefined),
            'two roots in different repositories report no id, not the first one', JSON.stringify(multiPings));
        s5multi.close();
    }

    // Keyless: the same two calls, the same stand-in URL, and it must never be touched.
    seen.length = 0;
    const s5Local = new McpSession({ env: { PATHMODE_API_URL: recorderUrl, HOME: mkdtempSync(path.join(tmpdir(), 'pathmode-home-keyless-')) } });
    await s5Local.init();
    const keylessVerdict = await s5Local.call('check_intent_readiness', { spec: SPEC });
    await new Promise((r) => setTimeout(r, 500));
    check(/mode: local/.test(s5Local.stderr), 'no key still selects local mode', s5Local.stderr.trim());
    check(seen.length === 0, 'keyless mode makes no request of any kind', JSON.stringify(seen));
    check(/Preflight (?:passed|failed)|NOT READY/.test(keylessVerdict), 'and the tool still works keyless', keylessVerdict.slice(0, 160));
    s5Local.close();
    recorder.close();

    // ── Session 6 — cloud reads must grade the WHOLE spec, not the list projection ──
    // INTENT_LIST_SELECT omits intent_spec_edge_cases. Anything that treats a listed row
    // as a full spec therefore sees zero edge cases: check_intent_readiness failed the
    // edge-case gate unconditionally (no saved cloud intent could pass its own preflight)
    // and get_current_intent handed the implementing agent a spec with every failure mode
    // silently missing. Both must re-read the record by id. The stub below reproduces the
    // asymmetry exactly: the list endpoint strips edge cases, the by-id endpoint has them.
    console.log('\nSession 6 — cloud reads re-fetch the full intent (list projection strips edge cases)');
    const CLOUD_ID = '11111111-2222-3333-4444-555555555555';
    const cloudBase = {
        id: CLOUD_ID,
        title: 'Detect OpenSpec projects in the keyless first run',
        status: 'approved',
        objective: 'Engineers already running OpenSpec get a generic welcome, so the one moment we could be useful passes in silence. This is activation, not acquisition.',
        outcomes: [
            { id: 'o1', text: 'A first run inside an OpenSpec repo names the active change by id within 200ms and never shows the generic empty-repo path' },
            { id: 'o2', text: 'Detection fires for at least the 5 fixture repo shapes, including a store-pointer-only repo with no local specs' },
            { id: 'o3', text: 'Zero files under openspec/ are created, modified, or deleted across every first-run path' },
        ],
        constraints: ['Read-only against OpenSpec format', 'No new network calls in the keyless path'],
        verification: { checks: [{ kind: 'fastest', description: 'Unit tests over fixture repos', verifies: 'Detection fires and falls back silently' }] },
    };
    const EDGE_CASES = [
        { id: 'e1', scenario: 'Repo carries only a store: pointer', expectedBehavior: 'Resolve the store id and preflight what is readable; never report no OpenSpec project' },
        { id: 'e2', scenario: 'OpenSpec artifact format changed in a newer release', expectedBehavior: 'Fall back to the normal first run silently, with no parse error shown' },
    ];
    // A second record whose objective the word list cannot judge, so `objective` lands in
    // `unconfirmed` — the only state a confirmation can move. The first version of the local
    // check used a passing objective and silently asserted nothing.
    const CLOUD_ID_UNCONF = 'c0ffee00-0000-4000-8000-000000000001';
    const cloudUnconfirmed = {
        ...cloudBase,
        id: CLOUD_ID_UNCONF,
        specVersion: 'rev-42',
        objective: 'Kliniker finden den früheren Behandlungsplan eines Patienten nicht rechtzeitig',
    };
    let listHits = 0;
    let byIdHits = 0;
    const patches = [];
    const calls = [];
    let refuseChoiceRead = false;
    let cloudChoices;
    let cloudDecisions;
    let applyChoice = false, choiceApplied = false;
    let choiceApplyPayload;
    // What the stub workspace holds after a save. A connected save now ends by reading the record back
    // and bringing intent.md level with it (finding F5), so the stub has to store what a PATCH sent,
    // as the real server does, instead of answering every read with a fixed record.
    let cloudRecord = null;
    const BODY_KEYS = ['title', 'objective', 'currentState', 'outcomes', 'constraints', 'healthMetrics', 'scope', 'verification', 'edgeCases'];
    const stored = (sent) => Object.fromEntries(BODY_KEYS.filter(k => sent[k] !== undefined).map(k => [k, k === 'outcomes'
        ? sent.outcomes.map((o, i) => typeof o === 'string' ? { id: `o${i + 1}`, text: o } : { id: o.id || `o${i + 1}`, ...o })
        : sent[k]]));
    const cloudStub = createServer((req, res) => {
        if (refuseChoiceRead && req.method === 'GET' && req.url.startsWith(`/api/v1/intents/${CLOUD_ID}`)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Record unavailable' }));
            return;
        }
        const url = req.url || '';
        if (applyChoice && url.includes('/change-requests/')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ changeRequest: { id: 'c0ffee00-0000-4000-8000-000000000099', targetField: 'productChoices', status: choiceApplied ? 'applied' : 'open', baseRepoBodyRevision: 'a'.repeat(64) } }));
            return;
        }
        if (applyChoice && url === '/api/v1/workspace') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ capabilities: { repoChoiceReview: 1 } }));
            return;
        }
        if (req.method === 'PATCH') {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                if (applyChoice && url === `/api/v1/intents/${CLOUD_ID}`) {
                    choiceApplyPayload = JSON.parse(body);
                    choiceApplied = true;
                    const applied = { ...cloudBase, repoBodyRevision: 'c'.repeat(64), repoChoiceReviewVersion: 1,
                        rebasedFromRepoBodyRevision: 'a'.repeat(64), appliedFromRepoBodyRevision: 'b'.repeat(64),
                        specVersion: 'rev-applied', origin: 'agent', authorization: 'pending', edgeCases: EDGE_CASES,
                        outcomes: [...cloudBase.outcomes, { id: PRODUCT_CHOICE.claims[0].id, text: PRODUCT_CHOICE.claims[0].text }],
                        context: { briefChoices: [{ ...PRODUCT_CHOICE, state: 'accepted' }] } };
                    // The server's apply changed what it holds; later reads see the applied state.
                    cloudChoices = applied.context.briefChoices;
                    cloudRecord = applied;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(applied));
                    return;
                }
                patches.push({ url, body: JSON.parse(body || '{}') });
                calls.push({ method: 'PATCH', url });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                if (url === `/api/v1/intents/${CLOUD_ID}`) {
                    cloudRecord = { ...cloudBase, specVersion: 'rev-new', repoBodyRevision: 'b'.repeat(64), edgeCases: EDGE_CASES, ...stored(JSON.parse(body || '{}')) };
                    res.end(JSON.stringify({ ...cloudRecord, context: { briefChoices: cloudChoices }, decisions: cloudDecisions }));
                } else {
                    res.end(JSON.stringify({ ...cloudUnconfirmed, edgeCases: EDGE_CASES }));
                }
            });
            return;
        }
        if (req.method === 'POST' && url.startsWith('/api/v1/intents')) {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                calls.push({ method: 'POST', url });
                const parsed = JSON.parse(body || '{}');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ...cloudBase, id: parsed.id || CLOUD_ID, specVersion: 'rev-new' }));
            });
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.startsWith(`/api/v1/intents/${CLOUD_ID_UNCONF}`)) {
            res.end(JSON.stringify({ ...cloudUnconfirmed, edgeCases: EDGE_CASES }));
            return;
        }
        if (url.startsWith(`/api/v1/intents/${CLOUD_ID}`)) {
            byIdHits++;
            // The record as it really is: edge cases included, and whatever the last save stored.
            res.end(JSON.stringify({ ...cloudBase, specVersion: 'rev-current', repoBodyRevision: 'b'.repeat(64), edgeCases: EDGE_CASES, ...(cloudRecord ?? {}), context: { briefChoices: cloudChoices }, decisions: cloudDecisions }));
            return;
        }
        if (url.startsWith('/api/v1/intents')) {
            listHits++;
            // The list projection: same intent, edge cases stripped.
            res.end(JSON.stringify({ intents: [cloudBase] }));
            return;
        }
        res.end('{"ok":true}');
    });
    await new Promise((r) => cloudStub.listen(0, '127.0.0.1', r));
    const cloudUrl = `http://127.0.0.1:${cloudStub.address().port}`;
    const s6 = new McpSession({ env: { PATHMODE_API_KEY: 'pm_live_smoke_cloudread', PATHMODE_API_URL: cloudUrl } });
    await s6.init();

    // The project directory still carries the repo-bound intent.md created in Session 1.
    // Connected mode must not let the workspace's "current" heuristic replace that binding.
    const repoBoundVerdict = await s6.call('check_intent_readiness', {});
    check(/Checked: repo-bound intent\.md\./.test(repoBoundVerdict),
        'cloud no-arg readiness prefers the repo-bound intent.md', repoBoundVerdict.slice(-200));
    check(/This verdict covers ".+" and nothing else\./.test(repoBoundVerdict) || /Status: (shipped|verified)\./.test(repoBoundVerdict),
        'cloud file verdict carries the different-change note unless the finished line replaces it', repoBoundVerdict.slice(-500));
    check(listHits === 0 && byIdHits === 0,
        'repo-bound readiness does not consult the workspace current intent', `byId=${byIdHits} list=${listHits}`);

    const unrelatedCwd = mkdtempSync(path.join(tmpdir(), 'pathmode-unrelated-cwd-'));
    const unresolvedSession = new McpSession({
        cwd: unrelatedCwd,
        env: { PATHMODE_API_KEY: 'pm_live_smoke_cloudread', PATHMODE_API_URL: cloudUrl },
    });
    await unresolvedSession.init();
    const unresolvedVerdict = await unresolvedSession.call('check_intent_readiness', {});
    check(/could not resolve this repository/i.test(unresolvedVerdict),
        'cloud no-arg readiness fails closed when neither roots nor cwd identify the repository', unresolvedVerdict.slice(0, 240));
    check(listHits === 0 && byIdHits === 0,
        'an unresolved repository never falls through to the workspace current intent', `byId=${byIdHits} list=${listHits}`);
    unresolvedSession.close();

    const rootedSession = new McpSession({
        cwd: unrelatedCwd,
        roots: [projectDir],
        env: { PATHMODE_API_KEY: 'pm_live_smoke_cloudread', PATHMODE_API_URL: cloudUrl },
    });
    await rootedSession.init();
    const rootedVerdict = await rootedSession.call('check_intent_readiness', {});
    check(/Checked: repo-bound intent\.md\./.test(rootedVerdict),
        'declared MCP roots select the repository intent independently of server cwd', rootedVerdict.slice(-200));
    check(listHits === 0 && byIdHits === 0,
        'root-resolved readiness does not consult the workspace current intent', `byId=${byIdHits} list=${listHits}`);
    rootedSession.close();

    const byIdVerdict = await s6.call('check_intent_readiness', { intentId: CLOUD_ID });
    check(byIdHits > 0, 'readiness by id re-reads the full record instead of grading the list row', `byId=${byIdHits} list=${listHits}`);
    check(!/No edge case with a defined expected behavior/.test(byIdVerdict),
        'readiness by id no longer fails the edge-case gate on an intent that has edge cases', byIdVerdict.slice(0, 300));

    // Matching files in two roots must not override an explicitly selected saved record.
    const mainRoot = mkdtempSync(path.join(tmpdir(), 'pathmode-main-root-'));
    const worktreeRoot = mkdtempSync(path.join(tmpdir(), 'pathmode-worktree-root-'));
    const repoIntentMd = readFileSync(path.join(projectDir, 'intent.md'), 'utf-8')
        .replace(/^id:.*$/m, `id: ${CLOUD_ID}`);
    writeFileSync(path.join(mainRoot, 'intent.md'), repoIntentMd);
    writeFileSync(path.join(worktreeRoot, 'intent.md'), repoIntentMd);
    const twoTrees = new McpSession({
        cwd: unrelatedCwd,
        roots: [mainRoot, worktreeRoot],
        env: { PATHMODE_API_KEY: 'pm_live_smoke_cloudread', PATHMODE_API_URL: cloudUrl },
    });
    await twoTrees.init();
    const twoTreesNoArg = await twoTrees.call('check_intent_readiness', {});
    check(/More than one MCP workspace root contains an intent\.md/.test(twoTreesNoArg),
        'two roots carrying intent.md still refuse a no-argument preflight', twoTreesNoArg.slice(0, 240));
    for (const divergent of [false, true]) {
        if (divergent) writeFileSync(path.join(worktreeRoot, 'intent.md'), repoIntentMd.replace(/^title:.*$/m, 'title: Divergent local revision'));
        byIdHits = 0;
        const verdict = await twoTrees.call('check_intent_readiness', { intentId: CLOUD_ID });
        check(verdict === byIdVerdict && byIdHits === 1,
            `explicit id grades the saved record with ${divergent ? 'divergent' : 'identical'} root copies`,
            `byId=${byIdHits} ${verdict.slice(-240)}`);
    }
    byIdHits = 0;
    const inlineVerdict = await twoTrees.call('check_intent_readiness', { spec: SPEC, intentId: CLOUD_ID });
    check(/Checked: inline spec\./.test(inlineVerdict) && byIdHits === 0,
        'inline spec takes precedence over explicit id and ambiguous roots', inlineVerdict.slice(-240));
    check(!inlineVerdict.includes('This verdict covers'),
        'an inline spec verdict carries no file-coverage note', inlineVerdict.slice(-300));
    refuseChoiceRead = true;
    const unavailableVerdict = await twoTrees.call('check_intent_readiness', { intentId: CLOUD_ID });
    check(unavailableVerdict.includes(`No intent with id "${CLOUD_ID}" in this workspace.`),
        'unavailable saved intent never falls back to a matching root file', unavailableVerdict.slice(0, 240));
    refuseChoiceRead = false;
    twoTrees.close();

    byIdHits = 0;
    const currentIntent = await s6.call('get_current_intent', {});
    check(byIdHits > 0, 'get_current_intent re-reads the full record', `byId=${byIdHits}`);
    check(/Repo carries only a store/.test(currentIntent),
        'get_current_intent serves the edge cases the implementing agent needs', currentIntent.slice(0, 300));

    const cloudReads = [
        ['get_intent', () => s6.call('get_intent', { intentId: CLOUD_ID })],
        ['get_current_intent', () => s6.call('get_current_intent', {})],
        ['list_intents', () => s6.call('list_intents', {})],
        ['intent://current', async () => JSON.stringify(await s6.send('resources/read', { uri: 'intent://current' }))],
    ];
    const originalCloudTitle = cloudBase.title;
    for (const [name, read] of cloudReads) {
        check((await read()).includes(originalCloudTitle), `${name} reads the original cloud revision`);
    }
    cloudBase.title = 'Workspace edit observed without a server restart';
    for (const [name, read] of cloudReads) {
        const result = await read();
        check(result.includes(cloudBase.title) && !result.includes(originalCloudTitle), `${name} refreshes a workspace edit in the same session`);
    }
    check((await s6.call('check_intent_readiness', { intentId: CLOUD_ID })).includes(cloudBase.title),
        'preflight refreshes a workspace edit in the same session');
    cloudBase.title = originalCloudTitle;

    /**
     * confirm_intent_dimension in CLOUD mode. Until now it only ever read intent.md, so a
     * workspace user got "No intent file" from a tool whose storage already existed.
     */
    const cloudConfirm = await s6.call('confirm_intent_dimension', {
        intentId: CLOUD_ID_UNCONF, dimension: 'objective', action: 'confirm',
        actor: 'clinicians', problem: 'cannot find the prior care plan in time',
    });
    check(!/No intent file/i.test(cloudConfirm),
        'confirm_intent_dimension no longer reports a missing file in cloud mode', cloudConfirm.slice(0, 200));
    check(/^✓ objective confirmed/m.test(cloudConfirm),
        'confirm_intent_dimension confirms against a workspace intent', cloudConfirm.slice(0, 220));
    check(cloudConfirm.includes(`REQUIRED NEXT TOOL: check_intent_readiness(${JSON.stringify({ intentId: CLOUD_ID_UNCONF })})`) && cloudConfirm.includes('before further edits or a final summary'),
        'connected confirmation requires preflight of the confirmed workspace intent', cloudConfirm.slice(0, 400));

    const sent = patches[patches.length - 1]?.body ?? {};
    check(Array.isArray(sent.confirmations) && sent.confirmations.length === 1,
        'the confirmation is PATCHed to the workspace', JSON.stringify(sent).slice(0, 200));
    check(sent.confirmations?.[0]?.dimension === 'objective' && sent.confirmations?.[0]?.by === 'agent',
        'the record names its dimension and attributes itself to the agent', JSON.stringify(sent.confirmations?.[0] ?? {}));
    check(typeof sent.confirmations?.[0]?.anchor === 'string' && sent.confirmations[0].anchor.length > 0,
        'the record carries an anchor, so an edit to the objective kills it');
    // Fenced, so a concurrent edit is a 409 instead of a silent overwrite.
    check(sent.expectedVersion === 'rev-42', 'the write is fenced on the version it read', String(sent.expectedVersion));
    // No field edits ride along: the API refuses a confirmation for a dimension the same request
    // edits (M1), and this call must never trip that.
    check(!('objective' in sent) && !('outcomes' in sent),
        'the confirmation write carries no field edits, so it cannot trip M1', JSON.stringify(Object.keys(sent)));

    const patchesBefore = patches.length;
    const cloudWaive = await s6.call('confirm_intent_dimension', {
        intentId: CLOUD_ID_UNCONF, dimension: 'objective', action: 'waive',
        reason: 'pure refactor', humanApproved: true,
    });
    check(/cannot be recorded through an API key/i.test(cloudWaive),
        'a waiver is refused in cloud mode, where this process authenticates as a machine', cloudWaive.slice(0, 220));
    check(patches.length === patchesBefore,
        'the refused waiver sent nothing to the workspace');

    /**
     * Import in CLOUD mode must CREATE, never update. The local decision is a create (fresh id,
     * v1, draft); if the cloud call still carried the previous file's specVersion, pushSpec would
     * take its updateIntent branch and rewrite an unrelated workspace intent with this spec.
     */
    const cloudChangeDir = path.join(projectDir, 'openspec', 'changes', 'cloud-import-demo');
    mkdirSync(cloudChangeDir, { recursive: true });
    writeFileSync(path.join(cloudChangeDir, 'proposal.md'), [
        '# Cloud import demo', '', '## Why', '',
        'Operators cannot tell which release broke a customer workflow, so triage restarts from scratch.',
        '', '## What Changes', '', '- Operators see the releasing commit on every incident',
    ].join('\n'));
    // Seed a DIFFERENT cloud-backed intent at the target path, so a wrong implementation would
    // have something to clobber.
    writeFileSync(path.join(projectDir, 'cloud-target.md'), [
        '---', 'id: "intent_SOMETHING_ELSE"', 'version: 3', 'status: "approved"',
        'specVersion: "rev-OLD"', '---', '', '# Unrelated approved intent', '',
        '## Objective', '', 'Something entirely different that must not be rewritten.',
    ].join('\n'));

    calls.length = 0;
    const cloudImport = await s6.call('intent_import', {
        path: 'openspec/changes/cloud-import-demo',
        intentPath: 'cloud-target.md',
        overwrite: true,
    });
    check(/^✓ Imported OpenSpec change/m.test(cloudImport), 'cloud import adopts the change', cloudImport.slice(0, 200));
    check(calls.some(c => c.method === 'POST'), 'cloud import CREATES a new workspace intent', JSON.stringify(calls));
    check(!calls.some(c => c.method === 'PATCH'), 'cloud import never PATCHES the intent it replaced', JSON.stringify(calls));

    // A connected agent can prepare a draft for adoption without publishing it.
    const writesBeforeDraft = calls.length;
    const localDraftResult = await s6.call('intent_save', { spec: { ...SPEC, id: undefined, productChoices: [proposal] }, path: 'adoption-draft.md', localDraft: true });
    check(localDraftResult.includes('Local draft only') && /blocked by 1 unresolved product choice/.test(localDraftResult), 'connected MCP prepares an unconnected adoption draft', localDraftResult);
    check(localDraftResult.includes('npx @pathmode/mcp-server@latest adopt'), 'connected local draft names the adoption command');
    check(localDraftResult.includes('give both to the person for browser approval') && localDraftResult.includes('AUTHORIZATION_PENDING') && localDraftResult.includes('No spec is uploaded before approval') && localDraftResult.includes('refuses locally answered ones'),
        'the local draft reply carries the adoption steps the instructions no longer spell out', localDraftResult);
    check(localDraftResult.includes('verbatim original request in a separate file alongside intent.md') && localDraftResult.includes('Preserve any existing request file'),
        'the local draft reply preserves the request in the repository');
    check(calls.length === writesBeforeDraft, 'localDraft performs no hosted intent mutation');
    const draftFile = path.join(projectDir, 'adoption-draft.md');
    const draftBytes = readFileSync(draftFile,'utf8');
    writeFileSync(draftFile, draftBytes.replace('---\n','---\nspecVersion: "connected"\n'));
    const connectedDraftBytes = readFileSync(draftFile,'utf8');
    // The connected intent itself cannot be detached, with or without overwrite; a save that names
    // no new intent is told the save that starts one.
    const draftId = connectedDraftBytes.match(/^id: "(.*)"$/m)[1];
    const detachAttempt = await s6.call('intent_save', { spec: { ...SPEC, id: draftId }, path:'adoption-draft.md', localDraft:true, overwrite:true });
    check(detachAttempt.includes('cannot detach'), 'localDraft cannot detach a connected file as the same intent, even with overwrite');
    const undeclared = await s6.call('intent_save', { spec: { ...SPEC, id: undefined }, path:'adoption-draft.md', localDraft:true });
    check(undeclared.includes('cannot detach') && undeclared.includes('For a NEW change in this repository, pass overwrite: true'), 'without overwrite the reply names the save that starts a new proposal', undeclared);
    check(readFileSync(draftFile,'utf8') === connectedDraftBytes, 'refused localDraft leaves the connected file unchanged');
    check(calls.length === writesBeforeDraft, 'refused localDraft performs no hosted mutation');
    // The next change in an adopted repository (new-proposal.ts): a different intent with overwrite
    // replaces the connected file, which is retained first, cloud identity included.
    const nextChange = await s6.call('intent_save', { spec: { ...SPEC, id: undefined, title: 'Warm the search cache before the first query after idle' }, path:'adoption-draft.md', localDraft:true, overwrite:true });
    check(nextChange.includes(`Started a new proposal. The previous connected adoption-draft.md (${draftId}, status draft) is retained with its cloud identity at .pathmode/retired/intent-${draftId}.md; its workspace record is untouched.`), 'a different intent with overwrite starts a new proposal and says what was kept', nextChange);
    check(nextChange.includes('Local draft only') && nextChange.includes('npx @pathmode/mcp-server@latest adopt'), 'the new proposal is a local draft headed for adoption', nextChange);
    check(readFileSync(path.join(projectDir, '.pathmode', 'retired', `intent-${draftId}.md`), 'utf8') === connectedDraftBytes, 'the retained copy is the connected file, byte for byte');
    const replaced = readFileSync(draftFile,'utf8');
    check(!replaced.includes(draftId) && !/specVersion|authorization|repoBodyRevision/.test(replaced) && /^version: 1$/m.test(replaced), 'the new draft carries none of the previous identity or authorization', replaced.slice(0, 300));
    check(calls.length === writesBeforeDraft, 'starting a new proposal performs no hosted mutation');

    // Connected, the file mirrors the workspace decision log. Omitting decisions must not strip the
    // ones a PM's choice answer wrote (Fieldnote, 2026-09-25), and because that log only grows through
    // intent_save, an explicit empty list keeps them too, and the save says so.
    cloudDecisions = [
        { id: 'd1', choice: 'Warm the cache on deploy', ruledOut: 'Keep a permanently warm instance pool', reason: 'Instance pool doubles cost for a problem that only occurs after idle', resolvedAt: 1 },
        { id: 'd2', choice: 'Show current prices', reason: 'A PM answered the pricing choice', reopenTrigger: 'Pricing policy changes', resolvedAt: 2 },
    ];
    const mirrorTarget = path.join(projectDir, 'decisions-mirror.md');
    writeFileSync(mirrorTarget, `---\nid: "${CLOUD_ID}"\nversion: 1\nspecVersion: "rev-42"\n---\n# Existing intent\n\n## Decisions & Ruled-Out Alternatives\n- **Warm the cache on deploy** (instead of: Keep a permanently warm instance pool) — Instance pool doubles cost for a problem that only occurs after idle\n`);
    const { decisions: _cloudSpecDecisions, ...cloudSpecWithoutDecisions } = SPEC;
    calls.length = 0;
    const omittedCloud = await s6.call('intent_save', { spec: { ...cloudSpecWithoutDecisions, id: CLOUD_ID }, path: 'decisions-mirror.md' });
    const omittedCloudMd = readFileSync(mirrorTarget, 'utf8');
    check(/Warm the cache on deploy/.test(omittedCloudMd) && /Show current prices/.test(omittedCloudMd) && /reopen if: Pricing policy changes/.test(omittedCloudMd),
        'connected save without decisions writes the workspace decision log into the file', omittedCloudMd.slice(-500));
    check(!calls.some(c => c.url.endsWith('/decisions')), 'a connected save without decisions records none', JSON.stringify(calls));
    check(!/Kept workspace decisions/.test(omittedCloud), 'omitting decisions is not reported as keeping any', omittedCloud);
    const emptyCloud = await s6.call('intent_save', { spec: { ...SPEC, id: CLOUD_ID, decisions: [] }, path: 'decisions-mirror.md' });
    check(/Show current prices/.test(readFileSync(mirrorTarget, 'utf8')), 'an explicit empty list cannot strip workspace decisions from a connected file');
    check(/Kept workspace decisions this save did not list/.test(emptyCloud) && /Show current prices/.test(emptyCloud), 'the connected save names the decisions it kept', emptyCloud);
    cloudDecisions = undefined;

    // A failed read must refuse before either the cloud write or local file rewrite.
    const target = path.join(projectDir, 'choice-read-failure.md');
    const original = `---\nid: "${CLOUD_ID}"\nversion: 1\nspecVersion: "rev-42"\n---\n# Existing intent\n`;
    writeFileSync(target, original);
    cloudChoices = [PRODUCT_CHOICE];
    const cloudChoiceSave = await s6.call('intent_save', { spec: { ...SPEC, id: CLOUD_ID }, path: 'choice-read-failure.md' });
    check(/blocked by 1 unresolved product choice/.test(cloudChoiceSave), 'connected save stamps the freshly read choice block', cloudChoiceSave);
    check(readFileSync(target, 'utf8').includes(PRODUCT_CHOICE.claims[0].id), 'connected save carries the choice and claim ids into the file');
    cloudChoices = [{ ...PRODUCT_CHOICE, state: 'accepted' }];
    const clearedChoiceSave = await s6.call('intent_save', { spec: { ...SPEC, id: CLOUD_ID }, path: 'choice-read-failure.md' });
    check(/passed 6\/6/.test(clearedChoiceSave) && !/unresolved product choice/.test(clearedChoiceSave), 'connected refresh clears a block only after the source resolves it', clearedChoiceSave);
    writeFileSync(target, original);
    const writesBeforeFailure = calls.length;
    refuseChoiceRead = true;
    const failedChoiceSave = await s6.call('intent_save', { spec: { ...SPEC, id: CLOUD_ID }, path: 'choice-read-failure.md' });
    check(/Not saved.*Could not read the current product choices/.test(failedChoiceSave), 'cloud save refuses when choice state cannot be read', failedChoiceSave);
    check(readFileSync(target, 'utf8') === original, 'failed choice read leaves the existing file unchanged');
    check(calls.length === writesBeforeFailure, 'failed choice read sends no cloud mutation');

    // A real stdio save must mirror the POST-apply server response, not its pre-read choice.
    refuseChoiceRead = false; applyChoice = true; cloudChoices = [PRODUCT_CHOICE];
    writeFileSync(target, original);
    const appliedSave = await s6.call('intent_save', { spec: { ...SPEC, id: CLOUD_ID }, path: 'choice-read-failure.md',
        changeRequestId: 'c0ffee00-0000-4000-8000-000000000099', baseRepoBodyRevision: 'a'.repeat(64) });
    const appliedMd = readFileSync(target, 'utf8');
    check(choiceApplied, 'MCP sends the deliberate choice application', appliedSave);
    check(appliedSave.includes('target and its prerequisites were unchanged'), 'MCP discloses the narrow rebase');
    check(choiceApplyPayload?.expectedRepoBodyRevision === 'a'.repeat(64) && choiceApplyPayload?.applyRepoBodyRevision === 'b'.repeat(64), 'MCP carries original and current revision fences');
    check(JSON.parse(appliedMd.match(/^productChoices:\s*(.+)$/m)?.[1] || '[]')[0]?.state === 'accepted', 'post-apply mirror records the server choice state');
    check(appliedMd.includes(PRODUCT_CHOICE.claims[0].text) && !/blocked by 1 unresolved product choice/.test(appliedSave), 'post-apply mirror and readiness use the resulting body', appliedSave);
    check(/^authorization:\s*"?pending"?$/m.test(appliedMd), 'an applied answer still awaits whole-revision authorization');
    // After adoption the instructions say "follow its reply": the listener steps arrive here, named
    // the way this server was started.
    const attached = await s6.call('attach_original_request', { intentId: CLOUD_ID, title: 'ENG-1', text: 'Cut cold start.' });
    check(attached.includes(`${DIST} watch-review --build in the background`) && attached.includes('--no-build --declare') && attached.includes('PATHMODE_REVIEW_WAITING means start it again') && attached.includes('Add --renew only when'),
        'attach_original_request names the review listener as this server was started', attached.slice(-600));
    s6.close();
    cloudStub.close();

    console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILURES'} — ${pass} passed, ${fail} failed\n`);
    process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('\nsmoke harness error:', e.message); process.exit(2); });
