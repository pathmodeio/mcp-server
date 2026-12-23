/**
 * Naming a subcommand the way this process was started, kept free of imports so any module
 * (adopt included) can use it without loading the listener or the file sync code.
 */

/**
 * One shell argument, safe to paste. A repository chooses its folder names, and these commands are
 * printed for an agent or a person to run: `intent/$(touch${IFS}PWNED)/` ran as a command when the
 * path was printed bare, and double quotes do not stop `$(...)` (security audit 2026-12-23, S1-13).
 * Control characters are escaped too, so a line break in a name cannot forge a second output line.
 */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform): string {
    const windows = platform === 'win32';
    if ((windows ? /^[\w@+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(value)) return value;
    // Double quotes read the same in every shell, and are enough while nothing inside expands.
    if ((windows ? /^[\w@+=:,./\\ ()~-]+$/ : /^[\w@%+=:,./ -]+$/).test(value)) return `"${value}"`;
    // PowerShell, the default there: a single quote inside is doubled.
    if (windows) return `'${value.replace(/[\x00-\x1f\x7f]/g, '?').replace(/'/g, "''")}'`;
    if (/[\x00-\x1f\x7f]/.test(value)) {
        const escaped = value.replace(/[\\']/g, '\\$&')
            .replace(/[\x00-\x1f\x7f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
        return `$'${escaped}'`;
    }
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * One connected tool, run from the shell (call-tool.ts): what a session that started without a key
 * is told to run where a connected session is told the tool's name.
 */
export function callCommand(tool: string, argv = process.argv): string {
    const file = argv.find(arg => arg.startsWith('--file='));
    return `${cliCommand('call', argv)} ${tool}${file ? ` ${shellArg(file)}` : ''}`;
}

/** Any subcommand, named the way this process was started (see restartCommand). */
export function cliCommand(subcommand: string, argv = process.argv): string {
    const script = argv[1] || '';
    if (!script) return `npx @pathmode/mcp-server@latest ${subcommand}`;
    // An npx cache path can belong to a pinned or prerelease client. Reuse that script rather
    // than selecting @latest or a different global installation through its bin name.
    if (!/[\\/]_npx[\\/]/.test(script) && /^pathmode-mcp(\.cmd)?$/i.test(script.split(/[\\/]/).pop() || '')) return `pathmode-mcp ${subcommand}`;
    return `node ${shellArg(script, /^[A-Za-z]:\\/.test(script) ? 'win32' : process.platform)} ${subcommand}`;
}
