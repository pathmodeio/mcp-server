/**
 * OpenSpec detection and preflight projection.
 *
 * Fixtures are real directories in tmpdir rather than a mocked fs, because the thing under test
 * IS the filesystem shape: a store pointer with no local artifacts, an unreadable change, an
 * empty `changes/`. A mock would encode the layout I assumed instead of the one OpenSpec writes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    detectOpenSpec,
    readStorePointer,
    resolveStorePath,
    storeRegistryPath,
    openSpecChangeToSpec,
    formatOpenSpecFirstRun,
    localFirstRunInstructions,
    resolveOpenSpecSubject,
} from './openspec-reader';
import { computeReadinessVerdict, formatReadinessVerdict } from '../../packages/mcp-server/src/readiness';

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pm-openspec-'));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf-8');
    return full;
}

/** A change with real judgment content: measurable requirements, a prohibition, scenarios. */
const RICH_PROPOSAL = `## Why

Engineers who already plan with OpenSpec get no answer to whether the change deserved to be built,
so the one moment Pathmode could help them passes silently and they ship unexamined work.

## What Changes

- The first run detects an OpenSpec project.
- The preflight reads only judgment-bearing artifacts.

## Verification

- Unit tests over fixture repos covering local changes, store pointers, and malformed YAML
- Manual keyless run against the real 1.11.0 scaffold
`;

const RICH_SPEC = `## Purpose

Detecting an OpenSpec project during the keyless first run.

## ADDED Requirements

### Requirement: First run names the active change

The first run SHALL name the active change id so the user can see it. The generic empty-repo
guidance SHALL NOT appear in that case.

#### Scenario: Single active change

- **WHEN** the server starts in a repo with exactly one change
- **THEN** the guidance names that change id
- **AND** the generic guidance is absent

### Requirement: Detection is read-only

Detection SHALL make no network call. It MUST NOT write under the planning directory.

#### Scenario: No writes

- **WHEN** any first-run path runs
- **THEN** no file is created under the planning directory
`;

const RICH_DESIGN = `## Context

Some context.

## Non-Goals

- Adding a tool to the keyless surface
- Any write path or store mutation
`;

/**
 * `tasks.md` carries both kinds of line and the projection must separate them. Implementation
 * work items are execution planning and stay out. A section under a verification heading is
 * where these authors actually record their checks — 51 of 80 real changes put one here, against
 * 12 in `proposal.md` — so it goes in. The two markers below hold that line apart.
 */
const TASKS = `## 1. Detection

- [ ] 1.1 Create the reader module with a distinctive marker: ZZTASKMARKERZZ
- [ ] 1.2 Wire the instructions string

## 4. Verification

- [x] 4.1 Run \`npm run smoke:mcp\` and confirm 0 failures: ZZCHECKMARKERZZ
- [ ] 4.2 Open a real OpenSpec repo and confirm the greeting names the active change id
`;

function seedRichChange(id = 'detect-openspec-first-run') {
    write(`openspec/changes/${id}/proposal.md`, RICH_PROPOSAL);
    write(`openspec/changes/${id}/design.md`, RICH_DESIGN);
    write(`openspec/changes/${id}/specs/openspec-detection/spec.md`, RICH_SPEC);
    write(`openspec/changes/${id}/tasks.md`, TASKS);
}

// ── 1.1 Detection entry point ───────────────────────────────────────────────

describe('detectOpenSpec', () => {
    it('returns null when there is no openspec/ directory', () => {
        expect(detectOpenSpec(root)).toBeNull();
    });

    it('costs exactly one existence check when openspec/ is absent', () => {
        // The no-OpenSpec path is the one every non-OpenSpec user pays for on every start.
        const exists = vi.spyOn(fs, 'existsSync');
        const readdir = vi.spyOn(fs, 'readdirSync');
        const readFile = vi.spyOn(fs, 'readFileSync');
        try {
            expect(detectOpenSpec(root)).toBeNull();
            expect(exists).toHaveBeenCalledTimes(1);
            expect(readdir).not.toHaveBeenCalled();
            expect(readFile).not.toHaveBeenCalled();
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('returns null when openspec exists but is a file, not a directory', () => {
        writeFileSync(join(root, 'openspec'), 'not a dir', 'utf-8');
        expect(detectOpenSpec(root)).toBeNull();
    });

    it('detects a project with an empty changes/ directory without erroring', () => {
        mkdirSync(join(root, 'openspec', 'changes'), { recursive: true });
        const ctx = detectOpenSpec(root);
        expect(ctx).not.toBeNull();
        expect(ctx!.changes).toEqual([]);
    });

    it('detects a project whose changes/ directory is absent entirely', () => {
        mkdirSync(join(root, 'openspec', 'specs'), { recursive: true });
        const ctx = detectOpenSpec(root);
        expect(ctx).not.toBeNull();
        expect(ctx!.changes).toEqual([]);
    });
});

// ── 1.2 store: pointer ──────────────────────────────────────────────────────

describe('readStorePointer', () => {
    it('reads a bare top-level scalar', () => {
        expect(readStorePointer('version: 1\nstore: pathmode-intents\n')).toBe('pathmode-intents');
    });

    it('reads a quoted scalar and strips a trailing comment', () => {
        expect(readStorePointer('store: "team-store"\n')).toBe('team-store');
        expect(readStorePointer('store: team-store # shared\n')).toBe('team-store');
    });

    it('returns null for a config with no pointer', () => {
        expect(readStorePointer('version: 1\nschema: spec-driven\n')).toBeNull();
    });

    it('ignores a nested store key so only the real pointer counts', () => {
        expect(readStorePointer('backend:\n  store: nested-not-the-pointer\n')).toBeNull();
    });

    it('returns null on malformed input rather than throwing', () => {
        expect(readStorePointer('{{{ not yaml at all ]]]')).toBeNull();
        expect(readStorePointer('store:\n')).toBeNull();
        expect(readStorePointer(null)).toBeNull();
    });
});

// ── 1.3 Store registry resolution ───────────────────────────────────────────

const REGISTRY = `version: 1
stores:
  pathmode-intents:
    backend:
      type: git
      local_path: /tmp/registered-store
  camel-store:
    backend:
      localPath: /tmp/camel-store
`;

describe('resolveStorePath', () => {
    it('resolves a snake_case local_path', () => {
        expect(resolveStorePath(REGISTRY, 'pathmode-intents')).toBe('/tmp/registered-store');
    });

    it('resolves the camelCase spelling too — the contract is documented beta', () => {
        expect(resolveStorePath(REGISTRY, 'camel-store')).toBe('/tmp/camel-store');
    });

    it('returns null for an unregistered id instead of throwing', () => {
        expect(resolveStorePath(REGISTRY, 'no-such-store')).toBeNull();
    });

    it('returns null on a malformed or empty registry', () => {
        expect(resolveStorePath('%%% garbage', 'pathmode-intents')).toBeNull();
        expect(resolveStorePath(null, 'pathmode-intents')).toBeNull();
        expect(resolveStorePath(REGISTRY, '')).toBeNull();
    });

    it('does not leak a path from a neighbouring store block', () => {
        const noPath = `stores:
  a:
    backend:
      type: git
  b:
    backend:
      local_path: /tmp/b
`;
        expect(resolveStorePath(noPath, 'a')).toBeNull();
    });

    it('honours XDG_DATA_HOME for the registry location', () => {
        expect(storeRegistryPath({ XDG_DATA_HOME: '/xdg' } as NodeJS.ProcessEnv))
            .toBe(join('/xdg', 'openspec', 'stores', 'registry.yaml'));
        expect(storeRegistryPath({} as NodeJS.ProcessEnv)).toMatch(/\.local[\\/]share[\\/]openspec/);
    });
});

// ── Externalized planning end to end ────────────────────────────────────────

describe('externalized planning', () => {
    function seedStore(storeDirName: string, changeId: string) {
        const storeRoot = join(root, storeDirName);
        mkdirSync(join(storeRoot, 'openspec', 'changes', changeId), { recursive: true });
        writeFileSync(join(storeRoot, 'openspec', 'changes', changeId, 'proposal.md'), RICH_PROPOSAL, 'utf-8');
        return storeRoot;
    }

    function seedRegistry(xdgHome: string, storeId: string, storeRoot: string) {
        const dir = join(xdgHome, 'openspec', 'stores');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'registry.yaml'), `version: 1\nstores:\n  ${storeId}:\n    backend:\n      type: git\n      local_path: ${storeRoot}\n`, 'utf-8');
    }

    it('detects a repo whose config.yaml carries only a store pointer, with no local specs or changes', () => {
        const repo = join(root, 'repo');
        mkdirSync(join(repo, 'openspec'), { recursive: true });
        writeFileSync(join(repo, 'openspec', 'config.yaml'), 'version: 1\nstore: team-store\n', 'utf-8');
        expect(fs.existsSync(join(repo, 'openspec', 'changes'))).toBe(false);
        expect(fs.existsSync(join(repo, 'openspec', 'specs'))).toBe(false);

        const storeRoot = seedStore('the-store', 'externalized-change');
        const xdg = join(root, 'xdg');
        seedRegistry(xdg, 'team-store', storeRoot);

        const ctx = detectOpenSpec(repo, { XDG_DATA_HOME: xdg } as NodeJS.ProcessEnv);
        expect(ctx).not.toBeNull();
        expect(ctx!.storeId).toBe('team-store');
        expect(ctx!.storeUnresolved).toBe(false);
        expect(ctx!.changes.map(c => c.id)).toEqual(['externalized-change']);
    });

    it('reports an unregistered store as unresolved, not as "no OpenSpec project"', () => {
        const repo = join(root, 'repo');
        mkdirSync(join(repo, 'openspec'), { recursive: true });
        writeFileSync(join(repo, 'openspec', 'config.yaml'), 'store: ghost-store\n', 'utf-8');
        const xdg = join(root, 'xdg-empty');

        const ctx = detectOpenSpec(repo, { XDG_DATA_HOME: xdg } as NodeJS.ProcessEnv);
        expect(ctx).not.toBeNull();
        expect(ctx!.storeId).toBe('ghost-store');
        expect(ctx!.storeUnresolved).toBe(true);

        const text = formatOpenSpecFirstRun(ctx!);
        expect(text).toContain('ghost-store');
        expect(text).not.toMatch(/no OpenSpec project/i);
    });

    it('treats a registered store whose directory is gone as unresolved', () => {
        const repo = join(root, 'repo');
        mkdirSync(join(repo, 'openspec'), { recursive: true });
        writeFileSync(join(repo, 'openspec', 'config.yaml'), 'store: vanished\n', 'utf-8');
        const xdg = join(root, 'xdg');
        seedRegistry(xdg, 'vanished', join(root, 'not-on-disk'));

        const ctx = detectOpenSpec(repo, { XDG_DATA_HOME: xdg } as NodeJS.ProcessEnv);
        expect(ctx!.storeUnresolved).toBe(true);
    });

    it('prefers local changes over the store when the repo has both', () => {
        const repo = join(root, 'repo');
        mkdirSync(join(repo, 'openspec', 'changes', 'local-change'), { recursive: true });
        writeFileSync(join(repo, 'openspec', 'config.yaml'), 'store: team-store\n', 'utf-8');
        const storeRoot = seedStore('the-store', 'store-change');
        const xdg = join(root, 'xdg');
        seedRegistry(xdg, 'team-store', storeRoot);

        const ctx = detectOpenSpec(repo, { XDG_DATA_HOME: xdg } as NodeJS.ProcessEnv);
        expect(ctx!.changes.map(c => c.id)).toEqual(['local-change']);
    });
});

// ── 1.4 Change enumeration ──────────────────────────────────────────────────

describe('change enumeration', () => {
    it('lists one change', () => {
        seedRichChange();
        expect(detectOpenSpec(root)!.changes.map(c => c.id)).toEqual(['detect-openspec-first-run']);
    });

    it('lists several changes in a stable order', () => {
        mkdirSync(join(root, 'openspec', 'changes', 'zebra'), { recursive: true });
        mkdirSync(join(root, 'openspec', 'changes', 'alpha'), { recursive: true });
        expect(detectOpenSpec(root)!.changes.map(c => c.id)).toEqual(['alpha', 'zebra']);
    });

    it('does not treat archive/ as an active change', () => {
        mkdirSync(join(root, 'openspec', 'changes', 'archive', 'old-thing'), { recursive: true });
        mkdirSync(join(root, 'openspec', 'changes', 'live-thing'), { recursive: true });
        expect(detectOpenSpec(root)!.changes.map(c => c.id)).toEqual(['live-thing']);
    });
});

// ── 2.1 / 2.2 Projection ────────────────────────────────────────────────────

describe('openSpecChangeToSpec', () => {
    it('maps objective, outcomes, constraints, edge cases and verification', () => {
        seedRichChange();
        const change = detectOpenSpec(root)!.changes[0];
        const spec = openSpecChangeToSpec(change);

        expect(spec.title).toBe('detect openspec first run');
        expect(spec.objective).toMatch(/Engineers who already plan with OpenSpec/);
        // Requirements win over `## What Changes` bullets when delta specs exist.
        expect(spec.outcomes.length).toBe(2);
        expect(spec.outcomes[0]).toMatch(/SHALL name the active change id/);
        expect(spec.constraints.some(c => /SHALL NOT/.test(c) || /MUST NOT/.test(c))).toBe(true);
        expect(spec.constraints).toContain('Any write path or store mutation');
        expect(spec.edgeCases.map(e => e.scenario)).toEqual(['Single active change', 'No writes']);
        expect(spec.edgeCases[0].expectedBehavior).toMatch(/names that change id/);
        // Two from the proposal's own verification section, two from the tasks.md one.
        expect(spec.verification.checks.length).toBe(4);
        expect(spec.hasContent).toBe(true);
    });

    it('reads verification sections from tasks.md but never implementation task text', () => {
        seedRichChange();
        const change = detectOpenSpec(root)!.changes[0];

        const readFile = vi.spyOn(fs, 'readFileSync');
        let spec: ReturnType<typeof openSpecChangeToSpec>;
        try {
            spec = openSpecChangeToSpec(change);
            const opened = readFile.mock.calls.map(c => String(c[0]));
            // An earlier version asserted the opposite, and 80 real changes showed that assertion
            // was the reason the verification gate fired on 94% of them. See grade.ts.
            expect(opened.some(p => p.endsWith('tasks.md'))).toBe(true);
        } finally {
            vi.restoreAllMocks();
        }

        const checks = spec.verification.checks.map(c => c.description);
        expect(checks.some(c => c.includes('ZZCHECKMARKERZZ'))).toBe(true);

        // Implementation work items are still execution planning and stay out of every field.
        expect(JSON.stringify(spec)).not.toContain('ZZTASKMARKERZZ');
        const verdict = computeReadinessVerdict(spec);
        expect(formatReadinessVerdict(verdict, spec.title)).not.toContain('ZZTASKMARKERZZ');
    });

    it('falls back to What Changes bullets when a change has no delta specs', () => {
        write('openspec/changes/no-specs/proposal.md', RICH_PROPOSAL);
        const change = detectOpenSpec(root)!.changes[0];
        const spec = openSpecChangeToSpec(change);
        expect(spec.outcomes).toEqual([
            'The first run detects an OpenSpec project.',
            'The preflight reads only judgment-bearing artifacts.',
        ]);
    });

    it('still lists a change whose artifacts are unreadable, and marks it not preflightable', () => {
        mkdirSync(join(root, 'openspec', 'changes', 'broken'), { recursive: true });
        const proposal = write('openspec/changes/broken/proposal.md', RICH_PROPOSAL);
        // Directory permissions are the portable way to make a read fail; skip where the test
        // process can read regardless (root, or a filesystem without POSIX modes).
        chmodSync(proposal, 0o000);
        let unreadable = true;
        try {
            readFileSync(proposal, 'utf-8');
            unreadable = false;
        } catch { /* expected */ }

        const ctx = detectOpenSpec(root)!;
        expect(ctx.changes.map(c => c.id)).toEqual(['broken']);
        const spec = openSpecChangeToSpec(ctx.changes[0]);
        if (unreadable) {
            expect(spec.hasContent).toBe(false);
            expect(resolveOpenSpecSubject(ctx).kind).toBe('message');
        }
        chmodSync(proposal, 0o600);
    });

    it('ignores template HTML comments so a scaffold does not read as content', () => {
        write('openspec/changes/scaffold/proposal.md', '## Why\n\n<!-- Explain the problem here -->\n');
        const spec = openSpecChangeToSpec(detectOpenSpec(root)!.changes[0]);
        expect(spec.objective).toBe('');
        expect(spec.hasContent).toBe(false);
    });
});

// ── 2.3 Verdict ─────────────────────────────────────────────────────────────

describe('preflight verdict', () => {
    it('names at least one specific blocker for a judgment-poor change', () => {
        write('openspec/changes/vague-thing/proposal.md', `## Why

We should make this better.

## What Changes

- Improve stuff
`);
        const spec = openSpecChangeToSpec(detectOpenSpec(root)!.changes[0]);
        const verdict = computeReadinessVerdict(spec);

        expect(verdict.ready).toBe(false);
        expect(verdict.failingBlockers.length).toBeGreaterThanOrEqual(1);
        expect(verdict.signals.objective).toBe(false);
        expect(verdict.signals.constraints).toBe(false);
        expect(verdict.signals.edgeCases).toBe(false);
        expect(verdict.signals.verification).toBe(false);

        const text = formatReadinessVerdict(verdict, spec.title);
        expect(text).toContain('✗ Preflight failed');
        expect(text).toContain('name at least one thing that must never happen');
    });

    it('passes gates the change actually earns, including verification when a section exists', () => {
        seedRichChange();
        const spec = openSpecChangeToSpec(detectOpenSpec(root)!.changes[0]);
        const verdict = computeReadinessVerdict(spec);
        expect(verdict.signals.goal).toBe(true);
        expect(verdict.signals.objective).toBe(true);
        expect(verdict.signals.constraints).toBe(true);
        expect(verdict.signals.edgeCases).toBe(true);
        expect(verdict.signals.verification).toBe(true);
    });

    it('fails the verification gate when the change records only scenarios', () => {
        // The sharp judgment call, pinned: scenarios say what must be true, not how you would
        // observe it after shipping. If this ever starts passing, the verdict has been hollowed.
        write('openspec/changes/scenarios-only/proposal.md', '## Why\n\nUsers cannot see the verdict, so they ship unexamined work and lose time.\n');
        write('openspec/changes/scenarios-only/specs/cap/spec.md', RICH_SPEC);
        const spec = openSpecChangeToSpec(detectOpenSpec(root)!.changes[0]);
        expect(spec.edgeCases.length).toBeGreaterThan(0);
        expect(spec.verification.checks).toEqual([]);
        expect(computeReadinessVerdict(spec).signals.verification).toBe(false);
    });
});

// ── 3.1 / 3.2 First-run guidance ────────────────────────────────────────────

describe('first-run guidance', () => {
    const SENTINEL = 'ORIGINAL GENERIC GUIDANCE — must survive byte-identical';

    it('returns the caller constant unchanged when there is no OpenSpec project', () => {
        expect(localFirstRunInstructions(SENTINEL, detectOpenSpec(root))).toBe(SENTINEL);
    });

    it('names the single change id and offers to preflight it', () => {
        seedRichChange();
        const text = localFirstRunInstructions(SENTINEL, detectOpenSpec(root));
        expect(text).toContain('detect-openspec-first-run');
        expect(text).toContain('check_intent_readiness');
        expect(text).not.toBe(SENTINEL);
        // The generic empty-repo path must not appear when detection fires.
        expect(text).not.toMatch(/If no intent exists yet, draft one/);
        expect(text).not.toContain(SENTINEL);
    });

    it('lists ids and refuses to pick when several changes exist', () => {
        mkdirSync(join(root, 'openspec', 'changes', 'alpha'), { recursive: true });
        mkdirSync(join(root, 'openspec', 'changes', 'beta'), { recursive: true });
        const text = localFirstRunInstructions(SENTINEL, detectOpenSpec(root));
        expect(text).toContain('alpha');
        expect(text).toContain('beta');
        expect(text).toMatch(/Ask the user which one/);
        expect(text).not.toMatch(/Active change:/);
    });

    it('reports OpenSpec present with no active change, as an offer and not an error', () => {
        mkdirSync(join(root, 'openspec', 'changes'), { recursive: true });
        const text = localFirstRunInstructions(SENTINEL, detectOpenSpec(root));
        expect(text).toMatch(/No active change yet/);
        expect(text).not.toMatch(/error|failed|cannot/i);
    });

    it('names the store when planning is externalized', () => {
        mkdirSync(join(root, 'openspec'), { recursive: true });
        writeFileSync(join(root, 'openspec', 'config.yaml'), 'store: team-store\n', 'utf-8');
        const text = localFirstRunInstructions(SENTINEL, detectOpenSpec(root, { XDG_DATA_HOME: join(root, 'nope') } as NodeJS.ProcessEnv));
        expect(text).toContain('team-store');
    });

    it('produces the verdict without an account, and mentions syncing only after the preflight offer', () => {
        seedRichChange();
        const ctx = detectOpenSpec(root);
        const text = localFirstRunInstructions(SENTINEL, ctx);
        // The workspace line is an optional next step, not a gate: it trails the preflight offer
        // and is the only mention of an account anywhere in the keyless path.
        expect(text.indexOf('setup pm_live_xxx')).toBeGreaterThan(text.indexOf('check_intent_readiness'));

        const res = resolveOpenSpecSubject(ctx);
        expect(res.kind).toBe('spec');
        if (res.kind !== 'spec') return;
        const verdict = formatReadinessVerdict(computeReadinessVerdict(res.spec), res.spec.title);
        expect(verdict).toMatch(/Preflight (passed|failed)/);
        expect(verdict).not.toMatch(/sign ?up|account|api key|pm_live/i);
    });
});

// ── 3.3 Subject resolution ──────────────────────────────────────────────────

describe('resolveOpenSpecSubject', () => {
    it('returns none when there is no OpenSpec project, leaving the caller untouched', () => {
        expect(resolveOpenSpecSubject(null).kind).toBe('none');
        expect(resolveOpenSpecSubject(null, 'anything').kind).toBe('none');
    });

    it('preflights the single change when called with no id', () => {
        seedRichChange();
        const res = resolveOpenSpecSubject(detectOpenSpec(root));
        expect(res.kind).toBe('spec');
        if (res.kind === 'spec') {
            expect(res.spec.title).toBe('detect openspec first run');
            expect(res.sourceNote).toContain('detect-openspec-first-run');
            expect(res.sourceNote).toContain('tasks.md is not read');
        }
    });

    it('resolves an explicit change id', () => {
        seedRichChange('alpha-change');
        seedRichChange('beta-change');
        const ctx = detectOpenSpec(root);
        const res = resolveOpenSpecSubject(ctx, 'beta-change');
        expect(res.kind).toBe('spec');
        if (res.kind === 'spec') expect(res.sourceNote).toContain('beta-change');
    });

    it('lists ids instead of guessing when several changes exist and no id was given', () => {
        seedRichChange('alpha-change');
        seedRichChange('beta-change');
        const res = resolveOpenSpecSubject(detectOpenSpec(root));
        expect(res.kind).toBe('message');
        if (res.kind === 'message') {
            expect(res.text).toContain('alpha-change');
            expect(res.text).toContain('beta-change');
        }
    });

    it('returns none for an id that matches no change, so the caller keeps its own message', () => {
        seedRichChange();
        expect(resolveOpenSpecSubject(detectOpenSpec(root), 'not-a-change').kind).toBe('none');
    });

    it('offers the next change rather than erroring when changes/ is empty', () => {
        mkdirSync(join(root, 'openspec', 'changes'), { recursive: true });
        const res = resolveOpenSpecSubject(detectOpenSpec(root));
        expect(res.kind).toBe('message');
        if (res.kind === 'message') expect(res.text).toMatch(/no active change/i);
    });
});

// ── 4.1 / 4.2 Guards ────────────────────────────────────────────────────────

describe('read-only, offline, no subprocess', () => {
    it('writes nothing across every first-run path', () => {
        seedRichChange('alpha-change');
        seedRichChange('beta-change');
        write('openspec/config.yaml', 'store: team-store\n');

        const writers = [
            'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync',
            'renameSync', 'copyFileSync', 'truncateSync', 'openSync', 'createWriteStream', 'chmodSync',
        ] as const;
        const spies = writers.map((name) => vi.spyOn(fs, name as keyof typeof fs) as unknown as ReturnType<typeof vi.fn>);

        try {
            for (const id of [undefined, 'alpha-change', 'nope']) {
                const ctx = detectOpenSpec(root);
                localFirstRunInstructions('fallback', ctx);
                const res = resolveOpenSpecSubject(ctx, id);
                if (res.kind === 'spec') formatReadinessVerdict(computeReadinessVerdict(res.spec), res.spec.title);
            }
            // And the no-OpenSpec path.
            localFirstRunInstructions('fallback', detectOpenSpec(join(root, 'elsewhere')));

            spies.forEach((spy, i) => {
                expect(spy, `${writers[i]} was called`).not.toHaveBeenCalled();
            });
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('spawns no subprocess and makes no network call — the openspec binary is irrelevant', () => {
        const source = readFileSync(join(__dirname, 'openspec-reader.ts'), 'utf-8');
        // Call syntax, not prose: the module's own comments discuss why it does not spawn.
        expect(source).not.toMatch(/from\s+['"]node:?(child_process|http|https|net)['"]/);
        expect(source).not.toMatch(/require\(\s*['"]node:?(child_process|http|https|net)['"]/);
        expect(source).not.toMatch(/\b(execFile|execFileSync|exec|execSync|spawn|spawnSync|fork)\s*\(/);
        expect(source).not.toMatch(/\bfetch\s*\(|\bXMLHttpRequest\b|\.request\s*\(/);

        // PATH emptied: if anything shelled out, this would change the result.
        seedRichChange();
        const originalPath = process.env.PATH;
        process.env.PATH = '';
        try {
            expect(detectOpenSpec(root)!.changes.map(c => c.id)).toEqual(['detect-openspec-first-run']);
        } finally {
            process.env.PATH = originalPath;
        }
    });

    it('prints nothing on a malformed layout — stdout is the transport and stderr is noise', () => {
        mkdirSync(join(root, 'openspec'), { recursive: true });
        writeFileSync(join(root, 'openspec', 'config.yaml'), '  {{{ not yaml', 'utf-8');
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        const out = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            expect(() => detectOpenSpec(root)).not.toThrow();
            expect(err).not.toHaveBeenCalled();
            expect(out).not.toHaveBeenCalled();
        } finally {
            vi.restoreAllMocks();
        }
    });
});
