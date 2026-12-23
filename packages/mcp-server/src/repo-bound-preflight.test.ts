/**
 * Regression, Fieldnote run 1 (2026-09-19). A fresh agent ran check_intent_readiness in a
 * repository with no intent.md. The client had declared roots, so the repository was known; the
 * server still answered with the workspace's heuristic "current" intent, a demo shoe-return spec
 * from an unrelated repository. The agent noticed and set it aside. A less careful one implements
 * a shoe return.
 *
 * The rule under test: knowing which repository we are in, and knowing it has no intent, is a fact
 * about this repository — never licence to answer about another one.
 *
 * Second regression, 2026-09-20. A main checkout and a git worktree of the same repository both
 * carried intent.md, the client declared both as roots, and check_intent_readiness with the
 * explicit intentId from that file was refused with "More than one MCP workspace root contains an
 * intent.md ... Pass intentId or spec explicitly" — the repair it named was the argument it had
 * been given. The rule under test: an explicit id is never a question about which repository
 * governs the preflight, so only the saved record is consulted.
 */
import { describe, it, expect } from 'vitest';
import {
    ambiguousIntentFilesRefusal,
    ambiguousRootsRefusal,
    explicitRootAbsentRefusal,
    repoBoundPreflightRefusal,
    resolveExplicitIntent,
    resolveExplicitRepoRoot,
    resolveNamedIntentPath,
} from './repo-bound-preflight';
import type { IntentFileLocation } from './intent-file-location';

const absent = (rootsInspected: boolean) => ({ kind: 'absent' as const, rootsInspected });

describe('repoBoundPreflightRefusal', () => {
    it('refuses when the repository is known and has no intent.md', () => {
        const refusal = repoBoundPreflightRefusal(absent(true));
        expect(refusal).toBeTruthy();
        expect(refusal).toMatch(/no intent\.md/i);
        expect(refusal).toMatch(/intent_save/);
    });

    it('says the current intent was not used, so the agent does not go looking for it', () => {
        expect(repoBoundPreflightRefusal(absent(true))).toMatch(/current intent was not used/i);
        expect(repoBoundPreflightRefusal(absent(false))).toMatch(/current intent was not used/i);
    });

    it('refuses when the repository cannot be identified at all', () => {
        expect(repoBoundPreflightRefusal(absent(false))).toMatch(/could not resolve this repository/i);
    });

    it('distinguishes the two absences, because the repair differs', () => {
        expect(repoBoundPreflightRefusal(absent(true))).not.toBe(repoBoundPreflightRefusal(absent(false)));
    });

    // 2026-09-17..22: the one active external workspace ran Cursor, Codex, grok-shell and a
    // Python MCP client, none of which declare roots, and 18 of 27 preflights were refused here.
    // The refusal is the agent's only cue, so it must name the argument that repairs it.
    it('names repoRoot as the repair when the repository cannot be identified', () => {
        expect(repoBoundPreflightRefusal(absent(false))).toMatch(/`repoRoot`/);
    });

    it('names repoRoot as the repair for ambiguous roots, and still lists them', () => {
        const text = ambiguousRootsRefusal(['/a/intent.md', '/b/intent.md']);
        expect(text).toMatch(/`repoRoot`/);
        expect(text).toContain('/a/intent.md, /b/intent.md');
    });

    // intent/shipment-status.md is a plausible name under Anthropic's playbook. It is not read as
    // the intent, so the refusal has to say it was seen and name the argument that reads it.
    it('names the Markdown it found in intent/ and `path` as the repair', () => {
        const text = repoBoundPreflightRefusal({
            kind: 'absent', rootsInspected: true,
            otherMarkdown: { dir: '/work/app', paths: ['/work/app/intent/shipment-status.md'] },
        });
        expect(text).toContain('intent/shipment-status.md');
        expect(text).toMatch(/`path`/);
    });
});

describe('ambiguousIntentFilesRefusal', () => {
    it('lists the intent/ files relative to the repository and names `path` as the repair', () => {
        const text = ambiguousIntentFilesRefusal('/work/app', ['/work/app/intent/a/intent.md', '/work/app/intent/b/intent.md']);
        expect(text).toContain('intent/a/intent.md, intent/b/intent.md');
        expect(text).toMatch(/`path`/);
        expect(text).toMatch(/will not pick one/);
    });
});

describe('resolveNamedIntentPath', () => {
    const existing = new Set(['/work/app/intent/a/intent.md', '/work/wt/intent/a/intent.md', '/abs/intent.md']);
    const isFile = (p: string) => existing.has(p);

    it('uses an absolute path as is', () => {
        expect(resolveNamedIntentPath('/abs/intent.md', ['/work/app'], isFile)).toEqual({ kind: 'found', path: '/abs/intent.md' });
    });

    it('resolves a relative path against the one repository that has it, and names that repository', () => {
        expect(resolveNamedIntentPath('intent/a/intent.md', ['/work/app', '/work/other'], isFile))
            .toEqual({ kind: 'found', path: '/work/app/intent/a/intent.md', dir: '/work/app' });
    });

    // A worktree and its main checkout both carry the file. Arrival order is not an answer.
    it('refuses a relative path that exists in several repositories', () => {
        expect(resolveNamedIntentPath('intent/a/intent.md', ['/work/app', '/work/wt'], isFile)).toEqual({
            kind: 'ambiguous', paths: ['/work/app/intent/a/intent.md', '/work/wt/intent/a/intent.md'],
        });
    });

    it('reports a missing file and names repoRoot as the repair', () => {
        const result = resolveNamedIntentPath('intent/nope.md', ['/work/app'], isFile);
        expect(result.kind).toBe('missing');
        expect(result.kind === 'missing' && result.message).toMatch(/`repoRoot`/);
        expect(resolveNamedIntentPath('  ', ['/work/app'], isFile).kind).toBe('missing');
    });
});

describe('resolveExplicitRepoRoot', () => {
    const intent = { title: 'Named repo intent' };
    const fsWith = (dirs: string[], files: Record<string, typeof intent>, located?: IntentFileLocation) => {
        const read: string[] = [];
        return {
            read,
            io: {
                isDirectory: (dir: string) => dirs.includes(dir),
                locate: (dir: string): IntentFileLocation => located
                    ?? (`${dir}/intent.md` in files
                        ? { kind: 'found', path: `${dir}/intent.md` }
                        : { kind: 'absent', otherMarkdown: [] }),
                readIntent: (path: string) => { read.push(path); return files[path] ?? null; },
            },
        };
    };

    it('reads the intent.md at the named root', () => {
        const { io } = fsWith(['/work/app'], { '/work/app/intent.md': intent });
        expect(resolveExplicitRepoRoot('/work/app', io)).toEqual({
            kind: 'found', dir: '/work/app', path: '/work/app/intent.md', intent,
        });
    });

    it('reports a named root with no intent.md as absent, not as some other intent', () => {
        const { io } = fsWith(['/work/app'], { '/elsewhere/intent.md': intent });
        expect(resolveExplicitRepoRoot('/work/app', io)).toEqual({ kind: 'absent', dir: '/work/app', otherMarkdown: [] });
    });

    it('reads the intent/ file the lookup found in the named root', () => {
        const path = '/work/app/intent/checkout/intent.md';
        const { io } = fsWith(['/work/app'], { [path]: intent }, { kind: 'found', path });
        expect(resolveExplicitRepoRoot('/work/app', io)).toEqual({ kind: 'found', dir: '/work/app', path, intent });
    });

    it('reports several intent/ files as ambiguous without reading any of them', () => {
        const paths = ['/work/app/intent/a/intent.md', '/work/app/intent/b/intent.md'];
        const { io, read } = fsWith(['/work/app'], {}, { kind: 'ambiguous', paths });
        expect(resolveExplicitRepoRoot('/work/app', io)).toEqual({ kind: 'ambiguous', dir: '/work/app', paths });
        expect(read).toEqual([]);
    });

    // A relative path resolves against the launch directory, the exact guess repoRoot replaces.
    // The guard is that nothing is read at all, not merely that the answer says "invalid".
    it('refuses a relative path without reading anything', () => {
        const { io, read } = fsWith([process.cwd()], { [`${process.cwd()}/intent.md`]: intent });
        const result = resolveExplicitRepoRoot('.', io);
        expect(result.kind).toBe('invalid');
        expect(result.kind === 'invalid' && result.message).toMatch(/absolute/);
        expect(read).toEqual([]);
    });

    it('refuses an empty argument without reading anything', () => {
        const { io, read } = fsWith([], {});
        expect(resolveExplicitRepoRoot('   ', io).kind).toBe('invalid');
        expect(read).toEqual([]);
    });

    it('refuses a path that is not a directory on this machine', () => {
        const { io, read } = fsWith([], {});
        const result = resolveExplicitRepoRoot('/work/app/intent.md', io);
        expect(result.kind).toBe('invalid');
        expect(result.kind === 'invalid' && result.message).toMatch(/not a directory/);
        expect(read).toEqual([]);
    });

    it('accepts a file:// URI, since roots arrive in that form and an agent may echo one', () => {
        const { io } = fsWith(['/work/my app'], { '/work/my app/intent.md': intent });
        expect(resolveExplicitRepoRoot('file:///work/my%20app', io)).toMatchObject({ kind: 'found', dir: '/work/my app' });
    });

    it('normalizes the path before looking, so the verdict names one directory', () => {
        const { io } = fsWith(['/work/app'], { '/work/app/intent.md': intent });
        expect(resolveExplicitRepoRoot('/work/app/src/../', io)).toMatchObject({ kind: 'found', dir: '/work/app' });
    });
});

describe('explicitRootAbsentRefusal', () => {
    it('offers intent_save only when saving would create the file in the named root', () => {
        expect(explicitRootAbsentRefusal('/work/app', '/work/app', true)).toMatch(/intent_save\)/);
    });

    // intent_save writes relative to the launch directory. Under a global MCP config that is not
    // the repository, and recommending it would put the new intent.md in the wrong folder.
    it('does not recommend intent_save when the server was launched elsewhere, and says why', () => {
        const text = explicitRootAbsentRefusal('/work/app', '/Users/me', false);
        expect(text).not.toMatch(/Write the intent first/);
        expect(text).toContain('/Users/me');
        expect(text).toMatch(/not to repoRoot/);
    });

    it('says the current intent was not used', () => {
        expect(explicitRootAbsentRefusal('/work/app', '/Users/me', false)).toMatch(/current intent was not used/i);
    });

    it('names the Markdown it found in intent/', () => {
        expect(explicitRootAbsentRefusal('/work/app', '/work/app', true, ['/work/app/intent/checkout.md']))
            .toContain('intent/checkout.md');
    });
});

describe('resolveExplicitIntent', () => {
    it.each(['cloud', 'local'] as const)('reads the selected saved record in %s mode', async (mode) => {
        const saved = { id: 'intent-1', title: 'Saved intent' };
        const consulted: string[] = [];
        const result = await resolveExplicitIntent(saved.id, mode, async (id) => {
            consulted.push(id);
            return saved;
        });
        expect(consulted).toEqual([saved.id]);
        expect(result).toEqual({
            kind: 'found', intent: saved,
            sourceNote: mode === 'local' ? 'local intent intent-1' : 'intent intent-1',
        });
    });

    it.each(['cloud', 'local'] as const)('reports a missing saved id in %s mode', async (mode) => {
        const result = await resolveExplicitIntent('missing', mode, async () => undefined);
        expect(result).toEqual({
            kind: 'unresolved', isError: false,
            message: mode === 'local'
                ? 'No local intent with id "missing". Check intent.md or .pathmode/intents/.'
                : 'No intent with id "missing" in this workspace.',
        });
    });
});
