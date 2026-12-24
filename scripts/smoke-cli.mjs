/**
 * Smoke test for @pathmode/cli. Run before publishing:
 *
 *   npm run build --prefix packages/cli && npm run smoke:cli
 *
 * Drives the BUILT dist/index.js the way a user and a GitHub Action runner would.
 * The bundle is dual-purpose: it is the `pathmode` binary on npm AND the entrypoint
 * `action.yml` runs, so this covers both paths plus the things a rename can silently
 * break — the advertised command list, the validate exit codes CI depends on, and the
 * logged-out error path.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_DIR = path.join(REPO, 'packages/cli');

// Defaults to the local build. Point at an installed copy to verify what users
// actually download after a publish:
//
//   npm i --prefix /tmp/verify @pathmode/cli@latest
//   PATHMODE_CLI_BIN=/tmp/verify/node_modules/@pathmode/cli/dist/index.js npm run smoke:cli
const DIST = process.env.PATHMODE_CLI_BIN || path.join(PKG_DIR, 'dist/index.js');

const EXPECTED_COMMANDS = ['validate', 'login', 'init', 'pull', 'push', 'status'];

let failures = 0;

function check(name, fn) {
    try {
        fn();
        console.log(`  ok   ${name}`);
    } catch (e) {
        failures++;
        console.error(`  FAIL ${name}\n       ${e.message}`);
    }
}

/** Run the built bundle with a scrubbed environment so no real config leaks in. */
function run(args, { env = {}, cwd = PKG_DIR } = {}) {
    const clean = { ...process.env };
    for (const k of ['PATHMODE_API_KEY', 'PATHMODE_API_URL', 'PATHMODE_WORKSPACE_ID', 'GITHUB_ACTIONS', 'INPUT_FILE']) {
        delete clean[k];
    }
    // Isolate ~/.pathmode/config.json so a logged-in developer still sees logged-out behavior.
    clean.HOME = mkdtempSync(path.join(tmpdir(), 'pathmode-smoke-'));
    const res = spawnSync(process.execPath, [DIST, ...args], {
        cwd,
        env: { ...clean, ...env },
        encoding: 'utf-8',
    });
    return { code: res.status, out: (res.stdout || '') + (res.stderr || '') };
}

function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

console.log(`\nSmoke testing ${DIST}\n`);

const pkg = JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf-8'));

check('bin is named `pathmode`', () => {
    assert(pkg.bin?.pathmode, `package.json bin is ${JSON.stringify(pkg.bin)}, expected a "pathmode" key`);
});

check('--version matches package.json', () => {
    const { code, out } = run(['--version']);
    assert(code === 0, `exit ${code}`);
    assert(out.trim() === pkg.version, `reported ${out.trim()}, package.json says ${pkg.version}`);
});

check('--help lists all six commands', () => {
    const { code, out } = run(['--help']);
    assert(code === 0, `exit ${code}`);
    for (const cmd of EXPECTED_COMMANDS) {
        assert(new RegExp(`^\\s+${cmd}[\\s\\[]`, 'm').test(out), `"${cmd}" missing from --help`);
    }
});

check('validate accepts a valid spec (exit 0)', () => {
    const { code, out } = run(['validate', 'test-valid.md']);
    assert(code === 0, `exit ${code}: ${out.trim()}`);
});

check('validate rejects an invalid spec (exit 1, names fields)', () => {
    const { code, out } = run(['validate', 'test-invalid.md']);
    assert(code === 1, `exit ${code}, expected 1`);
    for (const field of ['id', 'status', 'outcomes']) {
        assert(out.includes(field), `missing field "${field}" not reported`);
    }
});

// Body-authored specs are the local MCP writer's own output, so validate must accept a spec
// whose objective and outcomes live in Markdown sections rather than frontmatter. The fixture
// existed but nothing ran it, which is why the narrowing below could have gone unnoticed.
check('validate accepts a body-authored spec (exit 0)', () => {
    const { code, out } = run(['validate', 'test-valid-body.md']);
    assert(code === 0, `exit ${code}: ${out.trim()}`);
});

// The parser is total: a missing `## Objective` reads back as '' and missing `## Outcomes` as [].
// Filling the validation subject with those unconditionally satisfied `required` with nothing, so
// a spec with no objective in either representation was reported VALID. A validator that says
// "valid" over a missing objective is worse than no validator.
check('validate names a field absent from both frontmatter and body', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pathmode-validate-'));
    const file = path.join(dir, 'intent.md');
    writeFileSync(file, [
        '---', 'id: "t"', 'status: "draft"',
        'outcomes:', '  - "Something observable happens"',
        '---', '', '# No objective anywhere', '',
    ].join('\n'));
    const { code, out } = run(['validate', file]);
    assert(code === 1, `exit ${code}, expected 1`);
    assert(out.includes('objective'), `missing field "objective" not reported: ${out.trim()}`);
});

check('validate warns about a misspelt field without failing (exit 0)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pathmode-validate-'));
    const file = path.join(dir, 'intent.md');
    writeFileSync(file, [
        '---', 'id: "t"', 'status: "draft"', 'objective: "Someone is blocked"',
        'outcomes:', '  - "Something observable happens"', 'edgecases: []', '---', '',
    ].join('\n'));
    const { code, out } = run(['validate', file]);
    assert(code === 0, `exit ${code}: ${out.trim()}`);
    assert(out.includes('Did you mean "edgeCases"?'), `no warning for "edgecases": ${out.trim()}`);
});

for (const [name, lines, code, expected] of [
    ['rejects an empty outcomes list', ['outcomes: []'], 1, '/outcomes'],
    ['accepts an empty frontmatter list beside a section with items', ['outcomes: []', '---', '## Outcomes', '- Something observable happens'], 0, 'valid'],
    ['rejects evidence that is a number', ['outcomes: [x]', 'evidence: 3'], 1, '/evidence'],
    ['rejects verification that is not a list of text', ['outcomes: [x]', 'verification: {checks: []}'], 1, '/verification'],
    ['rejects an anchor to an item that does not exist', ['outcomes: [x]', 'evidence: [{type: friction, excerpt: T-1, anchors: ["outcome:3"]}]'], 1, '"outcome:3" does not resolve'],
    ['accepts an anchor to an outcome in the body', ['evidence: [{type: friction, excerpt: T-1, anchors: ["outcome:0"]}]', '---', '## Outcomes', '- Something observable happens'], 0, 'valid'],
]) {
    check(`validate ${name} (v1.2)`, () => {
        const file = path.join(mkdtempSync(path.join(tmpdir(), 'pathmode-validate-')), 'intent.md');
        writeFileSync(file, ['---', 'id: "t"', 'status: "draft"', 'objective: "Someone is blocked"', ...lines, ...(lines.includes('---') ? [] : ['---']), ''].join('\n'));
        const result = run(['validate', file]);
        assert(result.code === code, `exit ${result.code}, expected ${code}: ${result.out.trim()}`);
        assert(result.out.includes(expected), `output missing ${expected}: ${result.out.trim()}`);
    });
}

// 2.9.0 let a frontmatter list beat its section, the reverse of the spec and the GitHub Action, and
// accepted frontmatter that never ends.
for (const [name, content, expected, says] of [
    ['reads a section list before the frontmatter list',
        '---\nid: x\nstatus: draft\nobjective: o\noutcomes: [a]\nevidence:\n  - {type: metric, excerpt: e, anchors: ["outcome:1"]}\n---\n## Outcomes\n- one\n- two\n', 0, 'valid IntentSpec'],
    ['rejects an anchor past the end of the section list',
        '---\nid: x\nstatus: draft\nobjective: o\noutcomes: [a, b]\nevidence:\n  - {type: metric, excerpt: e, anchors: ["outcome:1"]}\n---\n## Outcomes\n- one\n', 1, 'does not resolve'],
    ['rejects frontmatter that is never closed',
        '---\nid: x\nstatus: draft\nobjective: o\noutcomes: [a]\n', 1, 'not closed'],
]) {
    check(`validate ${name}`, () => {
        const file = path.join(mkdtempSync(path.join(tmpdir(), 'pathmode-validate-')), 'intent.md');
        writeFileSync(file, content);
        const result = run(['validate', file]);
        assert(result.code === expected, `exit ${result.code}, expected ${expected}: ${result.out.trim()}`);
        assert(result.out.includes(says), `output missing ${says}: ${result.out.trim()}`);
    });
}

check('validate reports a missing file (exit 1)', () => {
    const { code, out } = run(['validate', 'does-not-exist.md']);
    assert(code === 1, `exit ${code}, expected 1`);
    assert(/not found/i.test(out), `unexpected output: ${out.trim()}`);
});

check('GitHub Action mode runs via INPUT_FILE', () => {
    const { code, out } = run([], { env: { INPUT_FILE: 'test-valid.md', GITHUB_ACTIONS: 'true' } });
    assert(code === 0, `exit ${code}: ${out.trim()}`);
    assert(/valid IntentSpec/i.test(out), `unexpected output: ${out.trim()}`);
});

check('action.yml entrypoint matches the built bundle', () => {
    const action = readFileSync(path.join(PKG_DIR, 'action.yml'), 'utf-8');
    const main = action.match(/main:\s*'?"?([^'"\n]+)/)?.[1]?.trim();
    assert(main === 'dist/index.js', `action.yml main is "${main}", expected dist/index.js`);
});

for (const cmd of ['status', 'pull', 'push', 'init']) {
    check(`${cmd} fails cleanly when logged out`, () => {
        const { code, out } = run([cmd]);
        assert(code === 1, `exit ${code}, expected 1`);
        assert(/not logged in/i.test(out), `expected a "Not logged in" message, got: ${out.trim()}`);
    });
}


// ── preflight (D0): both input formats, discovery, CI, and refusals ─────────
// These exist because the 2.1.0 release review found preflight entirely uncovered: a
// frontmatter-only spec graded as "nothing found", and GITHUB_ACTIONS=true swallowed the
// command. Every case here is a fixed release blocker, kept fixed.

function makeFixtureDir() {
    return mkdtempSync(path.join(tmpdir(), 'pathmode-preflight-'));
}

check('preflight blocks unresolved, unbacked, and legacy-stamped choices, and permits a backed resolution', () => {
    const dir = makeFixtureDir();
    const choice = {
        id: 'pricing', state: 'open', question: 'Current or historical price?',
        recommendation: 'Current price', alternative: 'Historical price', reason: 'Reflect the offer',
        cost: 'Orders may cost more', reopenTrigger: 'Pricing policy changes',
        claims: [{ field: 'constraint', text: 'Apply current prices' }],
    };
    const body = [
        '# Checkout payment retry', '', '## Objective',
        'Shoppers abandon checkout when the payment step times out after 3 seconds with no feedback, losing carts they already filled',
        '', '## Outcomes', '- Payment completes in under 3 seconds at p95', '- Failed payments show a retry action within 2 seconds',
        '', '## Constraints', '- Never double-charge a card on retry', '', '## Edge Cases',
        '- **Network drops mid-payment**: Hold the order and show a resume link, no duplicate charge',
        '', '## Verification', '- Run the payment flow twice with a simulated timeout and confirm exactly one charge',
    ].join('\n');
    // An accepted choice counts only when its claims are in the body (readUnbackedProductChoices).
    // The bare state is the one-word edit, which must not read as a decision.
    const backedBody = body.replace('- Never double-charge a card on retry', '- Never double-charge a card on retry\n- Apply current prices');
    for (const [frontmatter, expected, text] of [
        [`productChoices: ${JSON.stringify([choice])}`, 1, body],
        [`productChoices: ${JSON.stringify([{ ...choice, state: 'accepted' }])}`, 0, backedBody],
        [`productChoices: ${JSON.stringify([{ ...choice, state: 'accepted' }])}`, 1, body],
        ['readiness: "passed 6/6 — blocked by 1 unresolved product choice"', 1, body],
    ]) {
        writeFileSync(path.join(dir, 'intent.md'), `---\nid: choices\n${frontmatter}\n---\n${text}`);
        const { code, out } = run(['preflight'], { cwd: dir });
        assert(code === expected, `exit ${code}, expected ${expected}: ${out}`);
        if (expected === 1) assert(!/No open questions recorded/.test(out), `incorrect clearance: ${out}`);
    }
});

check('preflight grades a prose intent.md and exits 1 on a failing gate', () => {
    const dir = makeFixtureDir();
    writeFileSync(path.join(dir, 'intent.md'), [
        '---', 'id: t', '---', '# Bound the fallback', '',
        '## Objective',
        'A requested key missing everywhere triggers a request per call, so deleted flags scale billed traffic.',
    ].join('\n'));
    const { code, out } = run(['preflight'], { cwd: dir });
    assert(code === 1, `exit ${code}, expected 1 (failing gate)`);
    assert(/unconfirmed|could not confirm|\? objective/i.test(out), `expected an unconfirmed objective, got: ${out.trim()}`);
});

check('preflight reads the selected proto-spec in intent/ without selecting or modifying another file', () => {
    const dir = makeFixtureDir();
    mkdirSync(path.join(dir, 'intent'));
    const source = [
        '# Shipment status', '## Problem',
        'Customers cannot check shipment status without phoning support.',
        '## Proposed outcome',
        'Customers see shipment status and the expected delivery date in their account.',
        '## Constraints', 'No new personal data in the account page.',
        '## Open questions', 'Should guest customers have access too?',
    ].join('\n');
    const selected = path.join(dir, 'intent', 'shipment.md');
    const other = path.join(dir, 'intent', 'other.md');
    const root = path.join(dir, 'intent.md');
    writeFileSync(selected, source);
    writeFileSync(other, '# Unrelated billing change');
    writeFileSync(root, '# Unrelated root intent');
    const { code, out } = run(['preflight', 'intent/shipment.md'], { cwd: dir });
    assert(code === 1, `expected an incomplete spec (exit 1), got ${code}: ${out}`);
    assert(out.includes('intent/shipment.md'), `wrong source: ${out}`);
    assert(!/objective\s+nothing found|outcomes\s+nothing found/.test(out), `written fields lost: ${out}`);
    assert(/Customers see shipment status/.test(out), `outcome not quoted: ${out}`);
    assert(/edgeCases\s+nothing found/.test(out), `missing edge cases invented: ${out}`);
    assert(readFileSync(selected, 'utf8') === source, 'selected source was changed');
    assert(readFileSync(other, 'utf8') === '# Unrelated billing change', 'other source was changed');
    assert(readFileSync(root, 'utf8') === '# Unrelated root intent', 'root intent was changed');
});

// Anthropic's AI-native SDLC playbook keeps intent.md in an intent/ folder with spec.md beside it.
// With no argument, preflight must find that file, never grade spec.md, and never pick between two.
check('preflight with no argument finds intent/<feature>/intent.md and ignores spec.md beside it', () => {
    const dir = makeFixtureDir();
    mkdirSync(path.join(dir, 'intent', 'shipment'), { recursive: true });
    writeFileSync(path.join(dir, 'intent', 'shipment', 'intent.md'), [
        '# Shipment status', '## Problem', 'Customers cannot check shipment status without phoning support.',
        '## Proposed outcome', 'Customers see shipment status and the expected delivery date in their account.',
    ].join('\n'));
    writeFileSync(path.join(dir, 'intent', 'shipment', 'spec.md'), '# Spec\n## Objective\nNot the intent.');
    const { code, out } = run(['preflight'], { cwd: dir });
    assert(code === 1, `expected an incomplete spec (exit 1), got ${code}: ${out}`);
    assert(out.includes('intent/shipment/intent.md'), `wrong source: ${out}`);
    assert(/Customers see shipment status/.test(out), `outcome not quoted: ${out}`);
    assert(!/Not the intent/.test(out), `graded spec.md: ${out}`);
});

check('preflight with no argument refuses to pick between two intent/ features, and names the repair', () => {
    const dir = makeFixtureDir();
    for (const feature of ['checkout', 'returns']) {
        mkdirSync(path.join(dir, 'intent', feature), { recursive: true });
        writeFileSync(path.join(dir, 'intent', feature, 'intent.md'), '# Feature\n## Problem\nSomething.');
    }
    const { code, out } = run(['preflight'], { cwd: dir });
    assert(code === 2, `exit ${code}, expected 2: ${out}`);
    assert(out.includes('intent/checkout/intent.md, intent/returns/intent.md'), `candidates not listed: ${out}`);
    assert(out.includes('pathmode preflight intent/checkout/intent.md'), `repair not named: ${out}`);
});

check('preflight names a differently named intent/ file instead of guessing it is the intent', () => {
    const dir = makeFixtureDir();
    mkdirSync(path.join(dir, 'intent'));
    writeFileSync(path.join(dir, 'intent', 'shipment.md'), '# Shipment\n## Problem\nSomething.');
    const { code, out } = run(['preflight'], { cwd: dir });
    assert(code === 2, `exit ${code}, expected 2: ${out}`);
    assert(out.includes('pathmode preflight intent/shipment.md'), `repair not named: ${out}`);
});

check('preflight reads frontmatter-only outcomes (validate and preflight must agree a field exists)', () => {
    const dir = makeFixtureDir();
    writeFileSync(path.join(dir, 'intent.md'), [
        '---', 'id: t', 'title: Bound the fallback', 'status: draft',
        'objective: Operators cannot see failed syncs, so they reconcile by hand.',
        'outcomes:', '  - Failed syncs appear in the dashboard within one minute',
        '  - Support tickets about invisible syncs drop to zero',
        'constraints:', '  - must never drop a sync record',
        'edgeCases:', '  - scenario: a sync fails mid-write', '    expectedBehavior: retried, never lost',
        'verification:', '  - force a failure, confirm it appears within a minute',
        '---', '',
    ].join('\n'));
    const { out } = run(['preflight'], { cwd: dir });
    assert(!/outcomes\s+nothing found/i.test(out), `frontmatter outcomes reported as nothing found: ${out.trim()}`);
    assert(/✓ outcomes|✓ verification/.test(out), `expected frontmatter fields to grade, got: ${out.trim()}`);
});

check('preflight grades an OpenSpec change directory by path', () => {
    const dir = makeFixtureDir();
    const change = path.join(dir, 'openspec', 'changes', 'demo');
    mkdirSync(change, { recursive: true });
    writeFileSync(path.join(change, 'proposal.md'), '## Why\nOperators cannot see failed syncs.\n\n## What Changes\n- Add a dashboard row\n');
    const { code, out } = run(['preflight', change], { cwd: dir });
    assert(/Read OpenSpec change/.test(out), `expected OpenSpec mode, got: ${out.trim()}`);
    // The notice wraps mid-sentence, so match the single-line repair hint instead.
    assert(/read-only view/i.test(out), 'missing the read-only notice');
    assert(code === 1, `exit ${code}, expected 1`);
});

check('preflight with an explicit command is NOT swallowed by GITHUB_ACTIONS=true', () => {
    const dir = makeFixtureDir();
    const change = path.join(dir, 'openspec', 'changes', 'demo');
    mkdirSync(change, { recursive: true });
    writeFileSync(path.join(change, 'proposal.md'), '## Why\nx\n');
    // The regression: this used to run legacy frontmatter validation of ./intent.md and could exit 0.
    const { out } = run(['preflight', change], { cwd: dir, env: { GITHUB_ACTIONS: 'true' } });
    assert(/Read OpenSpec change/.test(out), `legacy action path swallowed the command: ${out.trim()}`);
    assert(!/Running in GitHub Actions/.test(out), 'legacy banner printed for an explicit command');
});

check('preflight refuses to guess between multiple OpenSpec changes', () => {
    const dir = makeFixtureDir();
    for (const id of ['alpha', 'beta']) {
        mkdirSync(path.join(dir, 'openspec', 'changes', id), { recursive: true });
        writeFileSync(path.join(dir, 'openspec', 'changes', id, 'proposal.md'), '## Why\nx\n');
    }
    const { code, out } = run(['preflight'], { cwd: dir });
    assert(code === 2, `exit ${code}, expected 2 (refusal, not a verdict)`);
    assert(/alpha.*beta|beta.*alpha/s.test(out), `expected the change list, got: ${out.trim()}`);
});

check('preflight with nothing to grade exits 2, distinct from a failing gate', () => {
    const dir = makeFixtureDir();
    const { code } = run(['preflight'], { cwd: dir });
    assert(code === 2, `exit ${code}, expected 2`);
});

console.log('');
if (failures) {
    console.error(`${failures} check(s) failed. Do not publish.\n`);
    process.exit(1);
}
console.log('All checks passed.\n');
