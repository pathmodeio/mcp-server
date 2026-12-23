import path from 'path';
import { loadConfig, PathmodeClient, type PathmodeConfig } from './api-client';
import { adoptTarget } from './adopt';
import { pullIntentFile, type PullResult } from './revision-sync';
import { cliCommand } from './watch-review';

/**
 * `pull`: bring this repository's connected intent.md to the workspace body.
 *
 * The listener runs the same pull when a person authorizes (watch-review.ts); this is the command
 * the preflight's STALE line names, and `--discard-local` is the one way to replace local edits in
 * the spec fields on purpose. It prints one line, prefixed so an agent can tell the outcomes apart,
 * and exits non-zero whenever the file was not brought to the workspace body.
 */
export const PULL_COMMAND = 'pull';

export function isPullCommand(argv = process.argv): boolean {
    return argv[2] === PULL_COMMAND;
}

export function pullLine(result: PullResult): string {
    const prefix = {
        updated: 'PATHMODE_PULL_UPDATED',
        unchanged: 'PATHMODE_PULL_UNCHANGED',
        conflict: 'PATHMODE_PULL_CONFLICT',
        unsynced: 'PATHMODE_PULL_CONFLICT',
        failed: 'PATHMODE_PULL_FAILED',
    }[result.kind];
    return `${prefix}: ${result.line}`;
}

/** 0 when the file now holds the workspace body; 2 when local edits stopped it; 1 on failure. */
export function pullExitCode(result: PullResult): number {
    if (result.kind === 'updated' || result.kind === 'unchanged') return 0;
    return result.kind === 'failed' ? 1 : 2;
}

export async function runPull(argv = process.argv, cwd = process.cwd(), load: () => PathmodeConfig | null = loadConfig): Promise<PullResult> {
    const config = load();
    if (!config?.apiKey) {
        return { kind: 'failed', line: 'No Pathmode key is configured for this repository, so there is no workspace to pull from.' };
    }
    const file = adoptTarget(argv, cwd);
    const client = new PathmodeClient(config);
    return pullIntentFile({
        file,
        root: cwd,
        apiUrl: client.apiUrl,
        getIntent: id => client.getIntent(id),
        discardLocal: argv.includes('--discard-local'),
        label: path.relative(cwd, file) || file,
        pullCommand: cliCommand(PULL_COMMAND, argv),
    });
}
