# @pathmode/cli

Find the product decisions a request leaves open, before your coding agent builds.
`pathmode preflight` grades an `intent.md`, or an OpenSpec change, against six readiness checks.
No account, no model call, and nothing leaves your machine.

## Try it on a real example

[Fieldnote](https://github.com/pathmodeio/fieldnote) is a small fictional billing app. Its ticket
FN-412 asks for one thing: a `Cancel plan` button. A coding agent running the
[Pathmode plugin](https://github.com/pathmodeio/claude-plugin) was given one instruction,
`implement FN-412`, and changed no product code. It wrote an `intent.md` and stopped
([what the agent did and said](https://github.com/pathmodeio/fieldnote/blob/run-4/fn-412-keyless-proposal/RUN.md)).
Check that file yourself:

```bash
git clone -b run-4/fn-412-keyless-proposal https://github.com/pathmodeio/fieldnote
cd fieldnote
npx -y @pathmode/cli preflight
```

<!-- walkthrough-verdict:start -->
```text
Read intent.md at intent.md

  ✓ goal
  ✓ objective
  ✓ outcomes
  ✓ constraints
  ✓ edgeCases
  ✓ verification

⛔ NOT READY — 4 unresolved product choices require human decisions. Do not implement.
✓ Field checks passed. 6/6 checks.
  ⛔ When a customer cancels, does access end immediately or at the end of the period they have already paid for?
  ⛔ Does cancelling refund any unused part of the current period?
  ⛔ Can a customer undo a scheduled cancellation before the period ends?
  ⛔ What happens when a past-due (payment failed) customer cancels?
  A recommendation attached to an open choice is an assumption, not a requirement. A person answers or explicitly excludes each one before implementing.

✓ Title  ✓ Objective  ✓ Outcomes  ✓ Constraints  ✓ Edge cases  ✓ Verification
```
<!-- walkthrough-verdict:end -->

The spec itself is complete, and it is still not ready. The ticket never says whether a customer
who cancels keeps the rest of the month they paid for, and the only cancel code in the repository
was written for refunds: it ends access on the spot. Building the button on it would take paid days
away from every customer who cancels. The agent recorded that as an open choice, with its
recommendation, the alternative, and what each costs, and left the decision to a person. The exit
code is `1` while any choice is open, so the same command works as a CI gate.

## What a pass means

- **Validation** (`pathmode validate`, or the [GitHub Action](https://github.com/pathmodeio/validate-intentspec-action))
  checks structure: the file is well-formed [IntentSpec](https://intentspec.org/spec).
- **Preflight** checks readiness: a specific title, an objective with an actor and a concrete problem,
  at least two observable outcomes, a hard constraint, an edge case with its expected behavior, a
  check specific enough to run, and no open product choice. It reads your text against a fixed
  vocabulary, so a `?` can mean the check missed valid phrasing. It cannot tell you the decision
  is right.
- **A person decides** each open choice. Until then a recommendation is an assumption, not a
  requirement. Without a workspace, you answer the agent, and it records each answer in
  `intent.md` with your words for that choice, marked answered locally (unverified): a faithful
  record of the conversation that nobody else has seen or signed. With a workspace, a reviewer
  answers from a review link, and the answer and their authorization of that exact revision are
  recorded against their name.
- **Verification** after the build tests whether the outcomes actually happened.

## Install

```bash
npm i -g @pathmode/cli
```

This installs the `pathmode` binary (`pathmode --version` to check). Or run any command without
installing, as above, with `npx -y @pathmode/cli <command>`.

`preflight` and `validate` need no account and make no network request.

## Connect a workspace

The other five commands talk to the Pathmode API and need a key. Connect when the evidence behind a
decision cannot be committed to the repository, or when someone who is not in the repository needs
to review and authorize a spec.

```bash
pathmode login          # paste your pm_live_ API key
pathmode init           # write intent.md, .cursorrules, CLAUDE.md
```

### Authentication

1. Open your Pathmode workspace, go to **Workspace Settings > API Keys**, and create a key. Keys start with `pm_live_`.
2. Run `pathmode login`. With no flags it prompts for the key and workspace ID, verifies them against the API, and reports the workspace it connected to.

```bash
pathmode login
# or non-interactively:
pathmode login --key pm_live_xxx --workspace <workspace-id>
```

Credentials are written to `~/.pathmode/config.json` with `0600` permissions.

#### Environment variables

Environment variables take precedence over the config file, so use them in CI instead of committing a config:

| Variable | Purpose | Default |
|---|---|---|
| `PATHMODE_API_KEY` | API key (`pm_live_...`) | none |
| `PATHMODE_API_URL` | API base URL | `https://pathmode.io` |
| `PATHMODE_WORKSPACE_ID` | Workspace ID | none |

## Commands

| Command | What it does | Needs auth |
|---|---|---|
| [`preflight`](#preflight-path) | Run the readiness gate on an intent.md or OpenSpec change | No |
| [`validate`](#validate-file) | Check a spec against the IntentSpec schema | No |
| [`login`](#login) | Store and verify your API key | Sets it up |
| [`init`](#init) | Scaffold intent files in a fresh repo | Yes |
| [`pull`](#pull) | Refresh local context files from the workspace | Yes |
| [`push`](#push) | Send status changes and notes back | Yes |
| [`status`](#status) | List workspace intents and their status | Yes |

### `preflight [path]`

```bash
pathmode preflight                             # ./intent.md, else intent/**/intent.md, else the active OpenSpec change
pathmode preflight specs/login.md              # a specific intent file
pathmode preflight intent/checkout/intent.md   # one feature when intent/ holds several
pathmode preflight openspec/changes/add-auth   # an OpenSpec change directory
```

Six deterministic checks: title, objective, outcomes, constraints, edge cases, verification. Pure
functions, no model call, no network; the same spec always gets the same verdict. A `?` means the
check read your text and could not confirm it, which is often the check's fixed vocabulary rather
than your writing. Reading an OpenSpec change writes nothing.

Exit codes: `0` ready, `1` the gate blocks, `2` nothing to grade. With several OpenSpec changes
present it refuses to guess and lists them.

Markdown proto-specs may use `## Problem` or `## Why` in place of `## Objective`, and
`## Proposed outcome` in place of `## Outcomes`; YAML frontmatter is optional for preflight.
Canonical sections win if both are present. A written outcome is preserved even if
it does not yet pass the gate. A `## What` section is not read as outcomes; when outcomes
are missing, the verdict names it and says where success criteria belong. Open questions still need human resolution before
implementation.

With no path, preflight reads `./intent.md`, or, when there is none, the single file
named `intent.md` in an `intent/` folder (`intent/intent.md` or `intent/<feature>/intent.md`),
where Anthropic's AI-native SDLC playbook keeps it. The `spec.md` and `plan.md` beside it are
never graded as the intent. With several features in `intent/`, or a file there named something
else, it exits `2` and names the command to run. Preflight never modifies the source file.

### `validate [file]`

Validates an `intent.md` against [IntentSpec](https://intentspec.org/spec): its frontmatter and its `##` sections together, as one document. It reads Markdown in both of the forms the standard defines, and does not read JSON files. Exits `0` when valid and `1` when not, printing each failed field, so it works as a CI gate.

```bash
pathmode validate                 # defaults to intent.md
pathmode validate specs/login.md
```

Required fields are `id`, `status`, `objective`, and `outcomes`. `status` must be one of `draft`, `validated`, `approved`, `shipped`, or `verified`. See the [full standard](https://intentspec.org/spec) for the optional fields.

Files are checked against IntentSpec v1.3, the same rules as the GitHub Action: at least one outcome, well-formed `evidence`, `scope` and `verification`, and evidence anchors that point at an item that exists.

A frontmatter field IntentSpec does not define gets a warning, with a suggestion when it looks like a typo. So does a `## Scope` section that differs from the frontmatter `scope`, which is the one in effect. Warnings do not change the exit code.

### `login`

| Option | Description | Default |
|---|---|---|
| `--key <key>` | API key, starting with `pm_live_` | prompts |
| `--workspace <id>` | Workspace ID | prompts |
| `--url <url>` | Pathmode API URL | `https://pathmode.io` |

If the connection test fails the config is still saved, so you can fix the network and retry with `pathmode pull`.

### `init`

Pulls your workspace context and writes three files into the current directory:

- `intent.md`, the current intent spec
- `.cursorrules`, rules for Grok Build (formerly Cursor)
- `CLAUDE.md`, workspace context for Claude Code

```bash
pathmode init
pathmode init --dry-run           # preview without writing
pathmode init --intent abc-123    # use a specific intent
```

| Option | Description |
|---|---|
| `--intent <id>` | Use a specific intent instead of the current approved one |
| `--dry-run` | Print what would be written and exit |
| `--discard-local` | Replace `intent.md` even if text only it holds is lost |

If `intent.md` already exists, see [How intent.md is updated](#how-intentmd-is-updated).

### `pull`

Re-syncs the files `init` created. Run it whenever the spec changes upstream.

```bash
pathmode pull
pathmode pull --only claude-md,intent-md
pathmode pull --only agents-md
```

| Option | Description |
|---|---|
| `--intent <id>` | Pull a specific intent |
| `--only <files>` | Comma-separated subset of `claude-md`, `agents-md`, `cursorrules`, `intent-md` |
| `--discard-local` | Replace `intent.md` even if text only it holds is lost |

`AGENTS.md` is opt-in. It carries the same context as `CLAUDE.md`, so syncing it by default would only duplicate that file. Request it with `--only agents-md` if you use OpenAI Codex or Grok Build.

### `push`

Reports progress back to the workspace. The intent ID comes from the `id` in your local `intent.md` frontmatter unless you pass `--intent`.

```bash
pathmode push --shipped
pathmode push --verified
pathmode push --note "Rate limiting added in middleware, not the route handler"
```

| Option | Description |
|---|---|
| `--shipped` | Mark the intent as shipped |
| `--verified` | Mark the intent as verified |
| `--note <text>` | Log an implementation note against the intent |
| `--intent <id>` | Target a specific intent |

### `status`

Lists the workspace's intents with their status, severity, and stage.

```bash
pathmode status
pathmode status --filter approved
```

| Option | Description |
|---|---|
| `--filter <status>` | One of `draft`, `validated`, `approved`, `shipped`, `verified` |

## How CLAUDE.md is updated

`init` and `pull` do not overwrite `CLAUDE.md` or `AGENTS.md`. They replace only the block between these markers, leaving your own notes and conventions intact:

```markdown
<!-- PATHMODE:START - Do not edit this section manually -->
... generated content ...
<!-- PATHMODE:END -->
```

Warnings about your workspace sit in a block just above the section and are replaced with it. If nothing but the generated time has changed, the file is left alone.

If the markers are absent the section is appended. `.cursorrules` is fully replaced when it changes. Before `init` or `pull` changes any file that already exists, it saves a copy under `~/.pathmode/backups` and prints where. If the home folder takes no files, the copy goes to `.pathmode/backups` in the repository, which Git ignores. A `.cursorrules` that is a link to `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` is skipped. If one file cannot be written, the others still are, and the command names it and exits with code 1.

## How intent.md is updated

When `intent.md` already holds the intent you are pulling, `init` and `pull` take the spec fields from the workspace and keep the rest: text under the title, sections of your own such as `## Open questions`, and frontmatter keys of your own such as `x-team`. Every line that is no longer in the file is printed. Whatever the change, the previous file is saved under `~/.pathmode/backups`, outside your repository:

```text
✅ Updated: intent.md
Kept, because the workspace has no field for it: x-team, Open questions.
No longer in intent.md:
  Outcomes
    - [ ] An outcome typed by hand
The previous intent.md is saved at /Users/you/.pathmode/backups/my-app-1f3a9c20/2026-12-24T15-04-05-000Z-intent.md
```

To get it back, copy that file over `intent.md`. Pathmode never deletes these copies. On a CI runner they go away with the machine, so there the copy in Git is the one to rely on.

Evidence in the frontmatter points at items by position (`outcome:0`). When the workspace reorders the items, the link follows the text it pointed at. If no single item has that text any more, or the field is gone, the evidence stays, the link is taken off, and the command says so.

For a spec an agent proposed, frontmatter keys and confirmations the workspace does not hold are removed and listed, because no reviewer saw them.

When `intent.md` holds something else, it is replaced only if the workspace's own copy of that intent has everything in it. Otherwise the command stops with exit code 1, writes no file, and says what would be lost. This covers a file with no `id`, a different intent with local edits, and frontmatter that cannot be read. `--discard-local` replaces the file anyway, after saving the same backup.

## Using it in CI

Validate every spec on a pull request:

```yaml
- uses: actions/checkout@v4
- run: npx @pathmode/cli validate intent.md
```

Keep context files fresh on a schedule, using repository secrets for the credentials:

```yaml
- run: npm i -g @pathmode/cli
- run: pathmode pull
  env:
    PATHMODE_API_KEY: ${{ secrets.PATHMODE_API_KEY }}
    PATHMODE_WORKSPACE_ID: ${{ secrets.PATHMODE_WORKSPACE_ID }}
```

This package also ships an `action.yml`, so the same bundle runs directly as a GitHub Action that validates a spec. It reads the `file` input, defaulting to `intent.md`.

```yaml
- uses: pathmodeio/validate-intentspec-action@v1
  with:
    file: 'intent.md'
```

## IntentSpec

`validate` checks against IntentSpec, the open standard for describing what a change is supposed to accomplish before an agent writes the code.

- Standard: <https://intentspec.org/spec>
- JSON Schema: <https://intentspec.org/schema.json>

## License

MIT
