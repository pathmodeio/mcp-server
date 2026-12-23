# Contributing

This repository holds the source of two npm packages:

| Folder | What it is |
|---|---|
| `packages/mcp-server` | `@pathmode/mcp-server` |
| `packages/cli` | `@pathmode/cli` |
| `packages/intentspec-format` | Code both packages and the Pathmode app share: reading, writing and checking `intent.md` |
| `scripts` | Smoke checks, and the OpenSpec reader both packages use |

## Run it

You need Node 20 or later. No account or key.

```bash
npm run setup
npm run typecheck
npm test
npm run build
npm run smoke
```

## How changes land

Pathmode develops these packages in a private repository, because its app uses the same code.
`packages/` and `scripts/` are copied here from the commit each release was published from, so what
you read matches what npm serves.

Pull requests are welcome. We can't merge changes to those two folders here, because the next copy
would overwrite them. We apply an accepted change in the private repository, credit you in the
commit, and close the pull request when the release that carries it is copied here. For anything
larger than a small fix, open an issue first.

A few tests stay private because they compare these packages with the app or its database. Some
comments mention files such as `lib/intentReadiness.ts` that are part of the app and are not here.

## Security

Email security@pathmode.io. Please don't open a public issue for a vulnerability.
