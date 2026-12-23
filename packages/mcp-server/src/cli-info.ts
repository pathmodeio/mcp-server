/**
 * `--version` / `--help` handling.
 *
 * Without this, any argument that is not a known subcommand falls through to
 * StdioServerTransport, which waits on stdin forever. `npx @pathmode/mcp-server --version`
 * — the first thing someone types after installing — looked like a hang.
 *
 * Deliberately narrow: only these exact flags are claimed. An unrecognized flag still
 * starts the server, because an MCP client passing something we do not know about must
 * get a working server, not a usage screen on stdout (which would corrupt the JSON-RPC
 * stream). Like the other subcommands, these print to stdout and must run before the
 * transport claims it.
 */

const VERSION_FLAGS = new Set(['--version', '-v']);
const HELP_FLAGS = new Set(['--help', '-h']);

export function isVersionCommand(argv = process.argv): boolean {
    return argv.slice(2).some((a) => VERSION_FLAGS.has(a));
}

export function isHelpCommand(argv = process.argv): boolean {
    return argv.slice(2).some((a) => HELP_FLAGS.has(a));
}

export function formatVersion(version: string): string {
    return `@pathmode/mcp-server ${version}`;
}

export function formatHelp(version: string): string {
    return [
        formatVersion(version),
        '',
        'MCP server for Pathmode — intent specs your coding agent can read.',
        '',
        'USAGE',
        '  npx @pathmode/mcp-server                 Start the server (stdio). This is what an',
        '                                           MCP client runs; it waits on stdin by design.',
        '  npx @pathmode/mcp-server setup [key]     Configure Claude Code/Desktop, Grok Build (formerly Cursor), Windsurf.',
        '  npx @pathmode/mcp-server adopt [code]    Adopt this repo\'s existing intent.md.',
        '  npx @pathmode/mcp-server watch-review    Listen for review answers on this repo\'s',
        '                                           intent; prints one line when there is work.',
        '  npx @pathmode/mcp-server pull            Bring this repo\'s connected intent.md to the',
        '                                           workspace body. Never overwrites local edits.',
        '  npx @pathmode/mcp-server apply-review    Apply a colleague\'s choice and decision answers',
        '                                           to this repo\'s connected intent.md.',
        '  npx @pathmode/mcp-server call <tool>     Run one connected tool, for a session that started',
        '                                           before this repo was connected.',
        '  npx @pathmode/mcp-server install-skills  Install the skill pack into this project.',
        '  npx @pathmode/mcp-server --version       Print the version.',
        '  npx @pathmode/mcp-server --help          Print this help.',
        '',
        'MODES',
        '  Local (default, no key)  Specs live in intent.md in your repo. Nothing leaves the machine.',
        '  Cloud (with a key)       Syncs intent and evidence with a Pathmode workspace.',
        '                           Set PATHMODE_API_KEY, or run setup with a pm_live_ key.',
        '',
        'FLAGS',
        '  --local                  Force local mode even when an API key is configured.',
        '',
        'ENVIRONMENT',
        '  PATHMODE_API_KEY         Workspace key (pm_live_…). Absent means local mode.',
        '  PATHMODE_API_URL         Override the API base URL. Defaults to https://pathmode.io',
        '  PATHMODE_MCP_DEBUG=1     Log the inferred mode to stderr on startup.',
        '',
        '  adopt without a code prints a browser approval link. --wait=100 bounds polling; rerun to resume.',
        '  watch-review --wait=1800 bounds one run; rerun it to keep listening, up to the review\'s limit.',
        '  watch-review --renew starts a new listening allowance; only when the person asks to listen again.',
        '  watch-review --build builds on authorization (the request was to implement); --no-build asks first.',
        '  watch-review --build --declare / --no-build --declare changes that for the current review and exits;',
        '  a listener already running keeps listening. A build still needs the execution checks to pass.',
        '  watch-review pulls intent.md when the person authorizes; a pull that cannot land blocks the build.',
        '  call takes text as name=value and JSON with --input=<file> or --input=- (standard input);',
        '  --schema prints a tool\'s arguments. The intent and revision come from intent.md.',
        '  pull --discard-local replaces local edits in the spec fields with the workspace body.',
        'Docs: https://pathmode.io/developers · Preflight: https://preflight.pathmode.io',
    ].join('\n');
}
