import { describe, it, expect } from 'vitest';
import { isVersionCommand, isHelpCommand, formatVersion, formatHelp } from './cli-info';

/** argv as Node builds it: [execPath, scriptPath, ...args]. */
const argv = (...args: string[]) => ['/usr/bin/node', '/x/dist/index.js', ...args];

describe('isVersionCommand', () => {
    it('claims --version and -v', () => {
        expect(isVersionCommand(argv('--version'))).toBe(true);
        expect(isVersionCommand(argv('-v'))).toBe(true);
    });

    it('ignores the bare server invocation an MCP client uses', () => {
        expect(isVersionCommand(argv())).toBe(false);
    });

    it('does not claim --local, setup, or install-skills', () => {
        expect(isVersionCommand(argv('--local'))).toBe(false);
        expect(isVersionCommand(argv('setup', 'pm_live_abc'))).toBe(false);
        expect(isVersionCommand(argv('install-skills'))).toBe(false);
    });

    it('does not match the node executable or script path', () => {
        // The regression this guards: matching across the whole argv would let a script
        // path or interpreter flag containing "-v" exit instead of starting the server.
        expect(isVersionCommand(['/usr/bin/node', '/opt/-v/dist/index.js'])).toBe(false);
    });

    it('does not match an unrelated flag that merely contains a version flag', () => {
        expect(isVersionCommand(argv('--verbose'))).toBe(false);
        expect(isVersionCommand(argv('--version-check'))).toBe(false);
    });
});

describe('isHelpCommand', () => {
    it('claims --help and -h', () => {
        expect(isHelpCommand(argv('--help'))).toBe(true);
        expect(isHelpCommand(argv('-h'))).toBe(true);
    });

    it('leaves everything else to the server or the other subcommands', () => {
        expect(isHelpCommand(argv())).toBe(false);
        expect(isHelpCommand(argv('--local'))).toBe(false);
        expect(isHelpCommand(argv('setup'))).toBe(false);
        expect(isHelpCommand(argv('--helpful'))).toBe(false);
    });
});

describe('an unrecognized flag still starts the server', () => {
    it('is claimed by neither handler', () => {
        // A client passing something we do not know about must get a working server,
        // not usage text on stdout — that would corrupt the JSON-RPC stream.
        for (const flag of ['--experimental', '-x', '--transport=stdio']) {
            expect(isVersionCommand(argv(flag))).toBe(false);
            expect(isHelpCommand(argv(flag))).toBe(false);
        }
    });
});

describe('output', () => {
    it('formatVersion names the package and the version', () => {
        expect(formatVersion('1.12.1')).toBe('@pathmode/mcp-server 1.12.1');
    });

    it('formatHelp leads with the version and covers both modes and every subcommand', () => {
        const help = formatHelp('1.12.1');
        expect(help.split('\n')[0]).toBe('@pathmode/mcp-server 1.12.1');
        expect(help).toContain('setup');
        expect(help).toContain('install-skills');
        expect(help).toContain('--local');
        expect(help).toContain('PATHMODE_API_KEY');
        expect(help).toContain('PATHMODE_MCP_DEBUG');
        // The bare invocation waiting on stdin is the thing that confused people.
        expect(help).toContain('waits on stdin by design');
    });
});
