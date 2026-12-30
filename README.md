# @pathmode/mcp-server

[![pathmodeio/mcp-server MCP server](https://glama.ai/mcp/servers/pathmodeio/mcp-server/badges/score.svg)](https://glama.ai/mcp/servers/pathmodeio/mcp-server)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-pathmodeio-mcp-server-6e9ac89f/badge.svg)](https://www.tensorblock.co/mcp/servers/github-pathmodeio-mcp-server-6e9ac89f)


Find the product decisions a request leaves open, before your coding agent builds. A deterministic
preflight: six calibrated checks, keyless, no model call.

This repository dogfoods the same workflow: [read its intent.md](intent.md).

This is the source of the server, in [`packages/mcp-server`](packages/mcp-server), and of the
[`pathmode` CLI](packages/cli). It is copied from the commit each release was published from. To run
it or suggest a change, see [CONTRIBUTING.md](CONTRIBUTING.md). The hosted Pathmode app is not open
source.

## Install

Add to `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "pathmode": {
      "command": "npx",
      "args": ["@pathmode/mcp-server"]
    }
  }
}
```

In Kiro, add it in one click:

[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=pathmode&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40pathmode%2Fmcp-server%40latest%22%5D%7D)

No account and no API key. Specs live in `intent.md` in your repo, as plain markdown you own. Set
`PATHMODE_API_KEY` to sync intent and evidence across a team.

## See it work

Given one instruction, `implement FN-412`, in [Fieldnote](https://github.com/pathmodeio/fieldnote)
(a fictional billing app whose ticket asks for a `Cancel plan` button), an agent with this server
wrote no product code. It found that the only cancel code in the repository was written for
refunds and would take paid days away from every customer who cancels, drafted an `intent.md` with
four open product choices, and stopped: preflight passed 6/6, still blocked by those choices.
[The recorded run](https://github.com/pathmodeio/fieldnote/blob/run-4/fn-412-keyless-proposal/RUN.md)
lists every tool call, and `npx -y @pathmode/cli preflight` on that branch reproduces the verdict.

## Links

- [npm package](https://www.npmjs.com/package/@pathmode/mcp-server): the published server, always current
- [IntentSpec](https://intentspec.org/spec): the open specification for the `intent.md` files this server writes
- [The intent.md profile](https://intentspec.org/intent-md): the six checks `check_intent_readiness` scores against
- [Pathmode](https://pathmode.io): the platform for teams
- Listed in the [MCP registry](https://registry.modelcontextprotocol.io/v0/servers?search=pathmode)

## Privacy and support

Without an API key, the server makes no network request and sends no usage data. With one, it reads
and writes your Pathmode workspace and reports which tools ran and whether they succeeded, never your
prompts, files or specs as usage data. The package's
[privacy section](packages/mcp-server/README.md#privacy-policy) lists every signal.

- [Privacy policy](https://pathmode.io/privacy)
- [Terms of service](https://pathmode.io/terms)
- Support: [support@pathmode.io](mailto:support@pathmode.io)

## Issues

Bug reports and feature requests belong in [Issues](https://github.com/pathmodeio/mcp-server/issues).
Include the output of `npx @pathmode/mcp-server --version` and the client you are running.

## License

MIT
