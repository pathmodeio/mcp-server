import { describe, it, expect } from 'vitest';
import { normalizeRemote, computeRemoteDigest, resolveWorkspaceDirs, resolveRepoDigest } from './repo-id';

describe('normalizeRemote', () => {
    it('collapses the ssh and https forms of one repository to one identity', () => {
        // A repo cloned two ways must not count as two repos, or the falsifier gets easier to
        // pass by accident.
        const a = normalizeRemote('git@github.com:pathmodeio/intentspec.git');
        expect(a).toBe('github.com/pathmodeio/intentspec');
        expect(normalizeRemote('https://github.com/pathmodeio/intentspec')).toBe(a);
        expect(normalizeRemote('https://github.com/pathmodeio/intentspec.git/')).toBe(a);
        expect(normalizeRemote('ssh://git@github.com/pathmodeio/intentspec.git')).toBe(a);
    });

    it('strips embedded credentials, the worst thing that could reach a hash input', () => {
        expect(normalizeRemote('https://user:ghp_secrettoken@github.com/org/repo.git'))
            .toBe('github.com/org/repo');
    });

    it('is case-insensitive, since hosts and forge paths are', () => {
        expect(normalizeRemote('https://GitHub.com/Org/Repo')).toBe('github.com/org/repo');
    });

    it('handles self-hosted and nested-group remotes', () => {
        expect(normalizeRemote('git@git.internal.corp:team/service.git'))
            .toBe('git.internal.corp/team/service');
        expect(normalizeRemote('ssh://git@gitlab.com/group/sub/project.git'))
            .toBe('gitlab.com/group/sub/project');
    });

    it('REJECTS local remotes, which would be machine-specific identities', () => {
        // A local clone identifies a path on one machine, so the same project cloned locally by
        // two people would register as two repositories. Rejecting it also keeps anything
        // path-shaped out of the hash input entirely.
        for (const local of [
            '/Users/alice/repo.git',
            'file:///Users/alice/repo.git',
            '../repo.git',
            './repo',
            '~/code/repo',
            'C:/dev/repo',
            'C:\\dev\\repo',
        ]) {
            expect(normalizeRemote(local), local).toBeNull();
        }
    });

    it('returns null for anything that is not a remote, rather than inventing an identity', () => {
        for (const bad of ['', '   ', undefined, null, 'origin', 'not-a-remote', 'host-with-no-path']) {
            expect(normalizeRemote(bad as any)).toBeNull();
        }
    });
});

describe('computeRemoteDigest', () => {
    const REMOTE = 'github.com/pathmodeio/intentspec';

    it('is stable, so one repository is one repository on every machine', () => {
        expect(computeRemoteDigest(REMOTE)).toBe(computeRemoteDigest(REMOTE));
    });

    it('is 32 lowercase hex characters, the shape the endpoint validates', () => {
        expect(computeRemoteDigest(REMOTE)).toMatch(/^[0-9a-f]{32}$/);
    });

    it('separates different repositories', () => {
        expect(computeRemoteDigest(REMOTE)).not.toBe(computeRemoteDigest('github.com/pathmodeio/other'));
    });

    it('does not depend on the API key, so concurrent keys cannot split one repo', () => {
        // The property this replaced a key-derived digest to get: a Team workspace may hold 20
        // concurrent keys, and three developers on one repo must be one repository, not three.
        // Nothing key-shaped is an input here, which is what makes that true.
        expect(computeRemoteDigest(REMOTE)).toBe(computeRemoteDigest(REMOTE));
        expect(computeRemoteDigest.length).toBe(1);
    });

    it('does not leak the remote in the output', () => {
        const id = computeRemoteDigest(REMOTE);
        for (const fragment of ['github', 'intentspec', 'pathmodeio', '/']) {
            expect(id).not.toContain(fragment);
        }
    });
});

describe('resolveWorkspaceDirs', () => {
    it('prefers the client-declared root over the launch directory', async () => {
        // The launch directory is only the user's repo when the client starts the server there.
        // Claude Desktop, Cursor and Windsurf are configured GLOBALLY, so cwd is arbitrary and
        // could even be a different checkout, which would attribute calls to the wrong repo.
        const dirs = await resolveWorkspaceDirs(async () => ({
            roots: [{ uri: 'file:///Users/alice/work/my-repo' }],
        }));
        expect(dirs).toEqual(['/Users/alice/work/my-repo']);
    });

    it('decodes percent-encoding in the root uri', async () => {
        const dirs = await resolveWorkspaceDirs(async () => ({
            roots: [{ uri: 'file:///Users/alice/my%20repo' }],
        }));
        expect(dirs).toEqual(['/Users/alice/my repo']);
    });

    it('skips non-file roots rather than treating them as paths', async () => {
        const dirs = await resolveWorkspaceDirs(async () => ({
            roots: [{ uri: 'https://example.com/thing' }, { uri: 'file:///real/path' }],
        }));
        expect(dirs).toEqual(['/real/path']);
    });

    it('returns NULL when the client does not support roots, rather than guessing from cwd', async () => {
        // The guess is the failure this function exists to remove. Under a global MCP config cwd
        // is usually not a repository (harmless) but can be a DIFFERENT one — a home directory
        // kept in git is the ordinary way that happens — and then every call is attributed to the
        // wrong repo. A missing repository shows up in the coverage line; a wrong one does not.
        const dirs = await resolveWorkspaceDirs(async () => { throw new Error('no roots capability'); });
        expect(dirs).toEqual([]);
    });

    it('returns null when the client answers with no roots', async () => {
        expect(await resolveWorkspaceDirs(async () => ({ roots: [] }))).toEqual([]);
    });

    it('returns null when the only roots are non-file uris', async () => {
        expect(await resolveWorkspaceDirs(async () => ({ roots: [{ uri: 'https://example.com/x' }] }))).toEqual([]);
    });

    it('uses cwd only when the fallback is explicitly opted into', async () => {
        const noRoots = async () => { throw new Error('none'); };
        expect(await resolveWorkspaceDirs(noRoots, { PATHMODE_REPO_FROM_CWD: '1' } as any)).toEqual([process.cwd()]);
        // Any other value stays off: this is opt-in, not merely "not disabled".
        expect(await resolveWorkspaceDirs(noRoots, { PATHMODE_REPO_FROM_CWD: 'true' } as any)).toEqual([]);
        expect(await resolveWorkspaceDirs(noRoots, {} as any)).toEqual([]);
    });
});

describe('resolveRepoDigest — the ambiguity rule', () => {
    const roots = (...paths: string[]) => async () => ({ roots: paths.map(p => ({ uri: `file://${p}` })) });
    // Stand-in for git: /repo-a and /repo-b are checkouts, /notes is not.
    const fakeDigest = (dir: string): string | null =>
        dir.startsWith('/repo-a') ? 'a'.repeat(32)
            : dir.startsWith('/repo-b') ? 'b'.repeat(32)
                : null;

    it('reports the repository when there is exactly one', async () => {
        expect(await resolveRepoDigest(roots('/repo-a'), {} as any, fakeDigest)).toBe('a'.repeat(32));
    });

    it('reports it when several roots are subfolders of the SAME repository', async () => {
        // Agreement, not arrival order: two folders of one checkout are still one repository.
        expect(await resolveRepoDigest(roots('/repo-a/api', '/repo-a/web'), {} as any, fakeDigest))
            .toBe('a'.repeat(32));
    });

    it('reports NOTHING when roots span different repositories', async () => {
        // The hole this rule closes: taking the first root would have attributed the whole
        // session to whichever folder the client happened to list first.
        expect(await resolveRepoDigest(roots('/repo-a', '/repo-b'), {} as any, fakeDigest)).toBeNull();
        // Order must not change the answer.
        expect(await resolveRepoDigest(roots('/repo-b', '/repo-a'), {} as any, fakeDigest)).toBeNull();
    });

    it('still reports when the only repository sits beside a non-repository folder', async () => {
        // A checkout plus a notes directory is an ordinary multi-root setup and is not ambiguous:
        // there is exactly one repository in the session.
        expect(await resolveRepoDigest(roots('/repo-a', '/notes'), {} as any, fakeDigest))
            .toBe('a'.repeat(32));
    });

    it('reports nothing when no root is a repository', async () => {
        expect(await resolveRepoDigest(roots('/notes', '/scratch'), {} as any, fakeDigest)).toBeNull();
    });

    it('reports nothing when the client has no roots at all', async () => {
        expect(await resolveRepoDigest(async () => ({ roots: [] }), {} as any, fakeDigest)).toBeNull();
    });
});
