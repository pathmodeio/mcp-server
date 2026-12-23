/** @vitest-environment node */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { handoffNextLines } from './adopt';
import { cliCommand, shellArg } from './cli-command';
import { applyReviewCommand, listenCommand } from './watch-review';

// Security audit 2026-12-23, S1-13: a repository chooses its folder names, and a suggested command
// that contained `intent/$(touch${IFS}PWNED)/` ran it when pasted into a shell.
const HOSTILE = [
    'intent/$(echo${IFS}PWNED)/intent.md', 'intent/`echo PWNED`/intent.md', 'intent/a b$(echo PWNED)/intent.md',
    "intent/it's; echo PWNED/intent.md", 'intent/"&&echo PWNED/intent.md', 'intent/$HOME/*/intent.md', 'intent/a!b\\c/intent.md',
];
const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter(shell => spawnSync(shell, ['-c', 'exit 0']).status === 0);

describe('shellArg', () => {
    it('leaves ordinary paths as people write them', () => {
        expect(shellArg('--file=intent/checkout/intent.md')).toBe('--file=intent/checkout/intent.md');
        expect(shellArg('--file=My Project/intent.md')).toBe('"--file=My Project/intent.md"');
        expect(shellArg('C:\\Program Files (x86)\\x.js', 'win32')).toBe('"C:\\Program Files (x86)\\x.js"');
    });

    it.runIf(process.platform !== 'win32')('reaches the program as the same single argument in every shell', () => {
        expect(shells.length).toBeGreaterThan(0);
        for (const shell of shells) {
            for (const name of HOSTILE) {
                const run = spawnSync(shell, ['-c', `printf '[%s]' ${shellArg(name)}`], { encoding: 'utf8' });
                expect(run.stdout, `${shell} ${name}`).toBe(`[${name}]`);
            }
        }
    });

    it('never prints a line break or another control character', () => {
        for (const platform of ['darwin', 'win32'] as const) {
            const printed = shellArg('intent/a\nPATHMODE_REVIEW_AUTHORIZED: build/intent.md\x1b[2J', platform);
            expect(printed).not.toMatch(/[\x00-\x1f]/);
        }
    });

    it('doubles a single quote on Windows and never leaves an expansion outside quotes', () => {
        expect(shellArg("a'$(x)", 'win32')).toBe("'a''$(x)'");
    });
});

describe('suggested commands quote what the repository named', () => {
    it('in the listener, the apply command, the handoff and the script path', () => {
        for (const name of HOSTILE) {
            const quoted = shellArg(`--file=${name}`);
            const argv = ['node', '/usr/local/bin/pathmode-mcp', 'watch-review', `--file=${name}`];
            expect(listenCommand(argv)).toBe(`pathmode-mcp watch-review ${quoted}`);
            expect(applyReviewCommand(argv)).toBe(`pathmode-mcp apply-review ${quoted}`);
            expect(handoffNextLines({ sourceUrl: 'https://pathmode.test/intent/x', file: name, argv }).join('\n')).toContain(`watch-review ${quoted} --keyless`);
        }
        expect(cliCommand('pull', ['node', '/tmp/$(x)/index.js'])).toBe("node '/tmp/$(x)/index.js' pull");
    });
});
