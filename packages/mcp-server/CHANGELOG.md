# Changelog

## 1.50.0 (2026-12-26)

Without a workspace, an answer you give on one change now reaches later changes in the same repository. Reconnect MCP clients after updating.

- After a local save, the server writes `intent/decisions.md` from the intent files. It lists each answer a person gave: the question, the decision, when to reopen it and the date, grouped under the intent file it came from. Your own words and the reasons stay in that intent file.
- Only accepted answers recorded with a person's own words are listed. An answer the agent settled itself is left out, and taking an answer back removes it. The file says the answers are not verified.
- Preflight on a later change tells the agent to read the file, and not to ask one of those questions again unless its reopen condition is met.
- The reply names every write to the file. A `decisions.md` you wrote yourself is left alone, and `AGENTS.md` and `CLAUDE.md` are never edited. The first time the file is written, the agent asks whether to add one line there that tells new sessions to read it.
- Nothing changes with a connected workspace, which already carries its approved decisions.
- The package description and keywords describe what the server does today.
- `@hono/node-server` moves to 2 and `hono` to 4.13.26.

## 1.49.1 (2026-12-24)

Preflight accepts the examples the IntentSpec specification gives as good. Nothing that passed before fails now. Reconnect MCP clients after updating.

- An objective that says somebody does the work "by hand" names a problem, as "manually" already did. "Analyst" counts as somebody affected, in English and Finnish.
- An outcome counts as measurable when something contains or includes only, or exactly, what a filter, a selection or the screen holds, such as "the currently filtered rows" or "the rows currently shown", in English and Finnish. "Only the required steps" still doesn't, because nothing says which steps those are.

## 1.49.0 (2026-12-24)

The server reads `intent.md` by the rules of IntentSpec v1.3 and names the text it does not read. Saves and pulls no longer drop text without saying so. Some files that passed preflight will fail until their lists are written as lists. Reconnect MCP clients after updating.

**Preflight**

- Outcomes, constraints, edge cases, health metrics and checks are list items that start with `-` or `*`. A paragraph or a numbered list in those sections used to count as an item, although `pathmode validate` never read it. Preflight now quotes it as not read, and a section with nothing else fails its check.
- It also names a heading that is misspelled (`## Edge cases`) or stands twice, and an edge case with no expected behavior.
- Checks keep the order they are written in, and a check under a label the server does not know is read. Before, it was left out.

**Approvals**

- An approved item with more than one paragraph is written on one line and read as one item. Before, each paragraph was read as an item of its own. If your file has such an item, the server asks for a pull before the build, and the pull rewrites it.
- If the workspace has moved on since that file was synced, the pull stops. Run it with `--discard-local` to take the workspace's version.

**Saves and pulls**

- Every file the server replaces is saved first under `~/.pathmode/backups`, and the reply says where. If the home folder takes no files, the copy goes to `.pathmode/backups` in the repository.
- A pull changes nothing when somebody typed text where no field reads it. It says where the text is. `--discard-local` replaces the file.
- A local save keeps optional fields the call leaves out, comments, and text beside the list items. It names what it removes.
- A file that is not UTF-8 is left alone, and the reply says so.

## 1.48.1 (2026-12-24)

An agent now sees the scope a file declares in its frontmatter. Reconnect MCP clients after updating.

- The server reads `scope` from the frontmatter, where IntentSpec defines it. Before, it read only a `## Scope` section, so an agent wasn't told what a hand-written file put out of scope.
- When a file has both and they differ, the frontmatter is the one in effect. If your frontmatter scope is out of date, correct or remove it.
- A local save leaves an unchanged scope in the frontmatter. If the save removes a `## Scope` section that wasn't in effect, it says so.

## 1.48.0 (2026-12-24)

Save an intent from a client that doesn't say which folder is open, such as Google Antigravity. Reconnect MCP clients after updating.

- `intent_save`, `confirm_intent_dimension` and `answer_product_choice` accept `repoRoot`, the absolute path of the repository, as preflight already did. The folder must be in a Git repository, and only the `intent.md` locations preflight reads are written there. Calls without `repoRoot` work as before.
- `repoRoot` stays inside the workspace roots the client declares. If the client supports roots but returns none, the save is refused. It never reaches hidden folders such as `.claude/` or `.git/`, a plugin's own folder, or a home directory that is itself a Git repository.
- Connected, a save or confirmation with `repoRoot` is refused when that repository belongs to a different Pathmode workspace than the one the server uses. `confirm_intent_dimension` confirms the intent in the named repository, not the workspace's current one.
- A server started in a plugin's own folder no longer treats it as your project. Before, preflight could pass on the plugin's own `intent.md` and say it was ready to build. Now preflight and saves ask for `repoRoot`, and exports refuse.
- When a named repository has no `intent.md`, preflight gives the save call that creates it there.

## 1.47.1 (2026-12-24)

Saving an intent no longer deletes parts of the file it doesn't manage. Reconnect MCP clients after updating.

- A local save keeps frontmatter it does not manage, such as a team's own field or IntentSpec's `evidence` and `problemSeverity`. Before, it deleted those fields without saying so.
- It also keeps an explicit empty list such as `edgeCases: []`, and an outcome's measurement recipe while the outcome's text is unchanged. If a recipe is removed because the outcome was reworded or the recipe can't be read, the save says so.
- A connected save still removes frontmatter the workspace does not hold, because no reviewer saw it. It now names the fields it removed.

## 1.47.0 (2026-12-23)

A first review no longer needs a restart. The session that connects a repository can answer corrections and start the approved build. Update the client and restart any running listener.

- `call <tool>` runs one connected tool from the shell, with the same checks as in a connected session. It is for a session that started before the repository was connected, which has no connected tools of its own.
- A `--keyless` listener names those commands when the reviewer sends a correction, approves or rejects the proposal. Before, it asked for a restart of the coding tool. A build still needs the approval and the execution checks.
- `adopt` without `--handoff` names the command that attaches the original request, so the agent can go on in the same session.
- `apply-review` names the commands that apply or reject a request to change spec text, instead of asking for a restart.

## 1.46.3 (2026-12-23)

A reviewer's written corrections now reach the agent listening for them. Update the client and restart any running listener.

- `watch-review` prints `PATHMODE_REVIEW_FEEDBACK` when the reviewer uses "Correct this", asks for a change or answers "Still not right". Before, it reported answers and approvals only, so a correction could block approval while the agent heard nothing.
- The line tells the agent to read the exact words, revise the proposal and respond. The reviewer still closes each request and approves the revision.
- Each set of unanswered requests is reported once. The restart command carries `--after-feedback`, so listening again doesn't repeat it, and a new request or follow-up is still reported.
- A listener started with `--keyless` can't answer a correction, because its session has no Pathmode tools. It says so, and asks for a restart of the coding tool.
- The package no longer bundles the `undici` library, a fallback for Node versions before 18 that the package never supported. It is a smaller download, and nothing changes on Node 18 or later.

## 1.46.2 (2026-12-23)

License fix and clearer preflight wording. Reconnect MCP clients after updating.

- A passing preflight no longer says "Ready to hand to an agent". It says whether open questions are recorded, and that it doesn't check whether the plan is right. The six checks and what blocks a build are unchanged.
- The preflight skill tells the agent to save a decision it notices the request leaves open as an open product choice, even after a pass.
- The `LICENSE` file is Pathmode's MIT license, as `package.json` already said. It had been replaced by the Model Context Protocol project's own license text. Licenses of the bundled dependencies ship in `dist/licenses.txt`.

## 1.46.1 (2026-12-23)

Security fixes for working in a repository somebody else controls. Reconnect MCP clients after updating.

- Security: Pathmode never writes under `.git`, and no longer writes through a symbolic link to a different file. Before, a link committed to a repository could make an ordinary save replace a Git hook. A `CLAUDE.md` linked to `AGENTS.md` still works.
- Security: folder names in suggested commands are quoted, so a name such as `$(command)` can't run when the command is pasted into a shell.
- Security: frontmatter text and confirmations that the workspace record doesn't hold count as unreviewed, so the file no longer reads as matching the authorized revision. `pull` rewrites the frontmatter and brings the workspace's confirmations, replacing any the workspace doesn't hold.
- Security: a connected `intent.md` is checked against the workspace even when its `specVersion` was removed or the requested ID differs in letter case. `pull --discard-local` repairs such a file.
- Security: a crafted `intent.md` with nested YAML aliases or very long lines no longer hangs the server. Files over 512 KB are refused.
- `intent_save` no longer replaces an existing file it can't read. It says why, and `overwrite: true` replaces it.
- Security: `--request-file` refuses a file reached through a folder linked out of the repository.
- Files are replaced whole, so an interrupted write no longer truncates them, and the path is checked again right before the write.
- Advisory constitution rules are guidance everywhere. The outcome rubric leaves them out, verification and pre-merge results label them advisory, and `get_constitution` says which levels are mandatory. Needs an updated Pathmode server for the labels.
- An outcome with a spelled-out amount and a unit, such as "three days", counts as measurable, in English and Finnish. A bare count such as "two teams" still doesn't.
- The answer to a point a brief called undecided is a decision, not a success measure, so it no longer counts in the outcomes check when the spec has two other outcomes.

## 1.46.0 (2026-12-22)

Send a question to someone else without the agent losing its place. Reconnect MCP clients after updating.

- The keyless instructions name the whole command for sending an open choice to a colleague, and the save reply opens with that offer. Some agents read only the start of a long reply, so they never saw it.
- The agent is told that the colleague can answer without signing in, and to send the question before recording the developer's own answers, because adoption refuses locally answered choices.
- After a browser approval, `adopt` points to that browser tab, which shows the question, creates a link the colleague can answer without signing in, and gives the message to send. It does this with or without `--handoff`, and lists the question pages in case the tab was closed. It no longer prints messages with sign-in links there.
- The guest link explanation says plainly that the printed links ask the colleague to sign in, and how to make one that doesn't.
- `watch-review` prints `PATHMODE_GUEST_REPLY` when a guest has replied and no workspace member has used the reply, with the page to open. It never carries the guest's name or words, and nothing is applied. Needs a Pathmode server that reports guest replies; older servers behave as before.
- After a guest's answer is applied, `apply-review` and `intent_save` print the result message for that guest, ready to send. Needs a Pathmode server that returns it.
- `answer_product_choice` accepts `delegate`, for when the person leaves a choice to the agent. The recommendation is not accepted and nothing is added to the spec. The agent decides within what is already agreed, and asks again if its choice would change user-visible behavior, scope or a hard boundary.
- A preflight verdict read from a repository file says it covers that intent only. For a request about a different change, it tells the agent to propose a new intent in `intent/<feature>/` and leave the existing file alone.
- Preflight recognizes more outcomes as observable, such as a list being replaced or a person exporting a file.
- Agents are told to suggest an observable change for when to revisit a decision, and never to invent thresholds or present the suggestion as the owner's.
- Updated `hono`, `@hono/node-server`, `body-parser`, `fast-uri`, `ip-address` and `cross-spawn` to patched versions.
- Setup output, help text, tool descriptions and exports call Cursor by its new name, Grok Build. Config paths, the `cursorrules` format and `.cursorrules` are unchanged.
- `sync_context` replaces the warnings above the Pathmode section in `CLAUDE.md` and `AGENTS.md` instead of adding another copy on every run, and clears copies already there. A run where nothing changed now reports no drift when there are warnings too.

## 1.45.0 (2026-11-22)

Ask one colleague one product question, and apply their answer from the same session. Reconnect MCP clients after updating.

- When the developer accepts a handoff, the agent gives one paste-ready message per open product choice: the question, the suggested answer, the alternative, and a link that opens on that question alone. This works in connected and keyless mode. Links to the whole proposal keep working.
- In keyless mode, the save reply asks once per draft whether a colleague needs to decide its open choices. `adopt --handoff --request-file=<file>` connects only after the developer approves in the browser, attaches the original request word for word, and prints the review link and a keyless listener instead of asking for a restart.
- New `apply-review` subcommand applies a reviewer's product-choice and decision answers to `intent.md` through their change requests, then pulls the file. It sends no local spec fields, so hosted details that Markdown cannot carry are kept. A request to change spec text is named and left open. After applying, it asks the developer to send the updated proposal, in the thread where they asked, to whoever approves it.
- `watch-review --keyless` names `apply-review` when answers arrive. Restarts keep `--file`, so a repository whose root `intent.md` is a different intent keeps listening to the right one.
- The handoff explains how to get a reply from someone without a Pathmode account, through a guest link created from the focused question, where the hosted feature is turned on. A guest answer is applied only after a workspace member chooses to use it. `apply-review` reports guest answers that are waiting and records both names, with the guest's marked as not verified.
- Review and proposal links point at the Pathmode environment the session is connected to, not always pathmode.io.
- Drafting guidance: behavior read from existing code belongs in `currentState`, and is a constraint only when the request or a recorded decision requires it. A change that reopens an existing rule becomes an open product choice. Agents are asked to go through each kind of caller a change reaches, signed-in roles and API keys by scope.

## 1.44.0 (2026-11-14)

Security fixes from the 2026-11-13 audit. Reconnect MCP clients after updating.

- `intent.md` is only certified as matching the authorized revision when it holds nothing but that body. Text a reviewer never saw (an extra section, an HTML comment, prose under the title) now gives an `UNREVIEWED` Revision line and "Do not build", and `get_agent_prompt` in execute mode refuses. The line names the section and line number without repeating the text. Previously only the parsed fields were compared, so such text passed.
- `pull --discard-local` now writes the workspace body only and says what it removed, author notes included. A plain `pull` still keeps author notes but reports them, and the review listener prints `PATHMODE_REVIEW_BLOCKED` rather than authorized while they remain.
- `pull` and the review listener refuse a symbolic-link `intent.md`, or one whose real path leaves the repository, as `adopt` and `intent_save` already did.
- Intent and change request ids are validated as UUIDs before any request, and the client refuses any request outside the Pathmode API path, so a crafted id in `intent.md` can no longer send the API key to another path. Tools given a non-UUID id now answer "Invalid intent id".
- A retained previous `intent.md` is named from its id only when that id is a UUID; replies no longer repeat a non-UUID id or status from the file.
- `@modelcontextprotocol/sdk` 1.32.2 and `zod` 4.6.7.

## 1.43.3 (2026-10-20)

- Connected agents are instructed to offer colleague review when a saved proposal has unresolved product choices, naming the reviewer when the operator has identified one. After acceptance, they attach the original request verbatim, provide the review link for the operator to share, and start the listener where supported. Automatic reviewer notifications are not included; sending answers still requires separate approval of the revised proposal.
- Start a new proposal in an already-connected repository with `intent_save` using `localDraft: true`, `overwrite: true`, and a spec without an id. Before replacement, the previous file is retained byte for byte under `.pathmode/retired/`; its hosted record is untouched. The new draft inherits no authorization or sync metadata and needs its own browser adoption. Adoption reuses a valid existing credential for the same workspace and API origin.
- Connected preflight uses the workspace's current lifecycle status when explaining that a shipped or verified intent's authorization does not cover a new change, even when the local file still says draft. Verification, measurements, and notes about the finished change continue to use that intent.
- Reconnect MCP clients after updating. The Claude Code plugin's skill mirror and server pin also need syncing after the package release.

## 1.43.0 (2026-10-13)

- After a person approves, the background `watch-review` listener brings `intent.md` in the directory your agent runs in to the approved revision, so a fresh worktree no longer needs the file copied over by hand. If the file cannot be brought level (local edits in its spec fields, a failed read), the listener prints `PATHMODE_REVIEW_BLOCKED` with no instruction to build.
- New `pull` subcommand brings a connected `intent.md` to the workspace body. It never overwrites local edits in spec fields and re-reads the file just before writing; `pull --discard-local` replaces them on purpose and names the fields it discarded.
- In a connected repository, `check_intent_readiness` prints a `Revision:` line saying whether `intent.md` matches the authorized revision, and `get_agent_prompt` with `mode: "execute"` returns the bundle only when it does. Stale, pending, conflicting or unreadable states refuse and name the repair. When the version waits for a person's approval, the line names the listener to start instead of polling. Commands are named as this server was started, so a pinned or local build is not sent to `@latest`.
- A connected save now ends with `intent.md` matching the settled workspace body, and says when the workspace kept or normalized something the save sent differently (for example a verification with no checks list keeps the stored checks).
- Authorization follows the app's rule exactly: a repository intent needs the exact revision approved whatever its origin, and a pending intake review blocks.
- Requests name the client (`X-Pathmode-Client`), and the execute call states the revision it checked locally; the server refuses execution context for an unauthorized revision or one that changed after the check, and those refusals read as "do not implement".
- Reconnect MCP clients after updating.

## 1.42.0 (2026-10-12)

- New `get_review_feedback` and `respond_review_feedback` tools, and feedback in connected `get_intent` for repository agent proposals. A reviewer's general change requests are kept verbatim in a durable ledger; they block approval and survive proposal saves. The agent revises the proposal through the existing body tools, then explains the change with `respond_review_feedback`. Only the reviewer closes a request, and closing never authorizes implementation. Product-choice answers continue through the existing human change-request contract, including reviewer-written alternatives. Reconnect MCP clients after updating.
- `get_review_feedback` returns each request's `thread`: earlier responses and the reviewer's follow-ups, oldest first. When the newest entry is a reviewer follow-up and `response` is empty, that follow-up is what remains unaddressed; a reviewer disputing an out-of-scope reading has not accepted the boundary. The thread stays empty until the follow-up migration is applied on the server.
- Document `choice:<id>` and `briefClaim:<id>` targets on `record_implementation_finding`. These explicit references let the proposal review show a finding with the product choice it concerns. Existing findings and prose/body-claim targets are not relinked automatically; unknown targets remain separate review items.

Released by founder decision before the PM comparison read that `docs/REVIEWER_PAGE_ROLLOUT.md` names; that read is still open.
