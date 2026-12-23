import { guestQuestionHandoff, handoffMessages } from './handoff-messages';

/**
 * The guidance this server sends in the MCP initialize response, and the steps that used to follow
 * it there and now arrive with the tool call they are about.
 *
 * Clients cap the initialize `instructions` string, and the cap is not the same everywhere:
 *   - Claude Code 2.1.295 cuts it at CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH, default 2048 JS
 *     characters, and appends "… [truncated]". On 2026-10-18 that cut the connected text after
 *     "If t", so the rules for an existing intent and the 401 fallback never reached the agent.
 *   - Codex keeps 512 KiB, or 1,000 UTF-8 bytes, with no marker, when the server comes from an
 *     Agent Plugins plugin.json (codex-rs/core/src/tools/handlers/mcp.rs).
 *   - OpenCode applies no cap. Cursor does not document whether it reads the field at all.
 *
 * So each string fits in INSTRUCTIONS_CHAR_CAP, the rules that must always land come first and
 * fit in PRIORITY_BYTE_CAP, and neither string interpolates anything that depends on how the
 * server was launched. server-instructions.test.ts enforces all three.
 *
 * Priority, highest first: (1) the first move is check_intent_readiness; (2) preflight comes
 * before product code for an existing intent too; (3) with no intent, save the open choices as a
 * localDraft and stop. Then the shorter rules below. Everything else lives where the agent meets it:
 *   - no-intent proposal detail: the no-intent.md refusal (noIntentWorkflow) and the
 *     productChoices schema of intent_save
 *   - observed code behavior versus requirement: OBSERVED_BEHAVIOR_RULE in the no-intent refusal, a
 *     short form in the currentState and constraints field descriptions, and the failing verdict
 *     (docs/INHERITED_CONSTRAINT_CHECK_DESIGN.md, layer 1)
 *   - failing or placeholder intent repair: the failing verdict (readiness.ts)
 *   - an intent.md about a different change than the request: every verdict read from a
 *     repository file (differentChangeNote)
 *   - flagged claim wording: the verdict's warning line and answer_product_choice
 *   - per-choice local answers: answer_product_choice
 *   - adoption detail: the intent_save local-draft reply and the adopt command's own errors
 *   - offering the review to whoever decides: the intent_save reply with open choices
 *     (reviewHandoffOffer), connected or local draft
 *   - after adoption, listening for review: attach_original_request's reply (afterAdoptionSteps)
 *     and each watch-review line
 *   - earlier decisions: list_intents (connected); review feedback and choice answers:
 *     get_review_feedback and list_intent_change_requests
 *   - which revision may be built: the Revision line (revision-sync.ts) and get_agent_prompt
 *   - a rejected API key: the 401/403 error itself (api-client.ts)
 */

/** Claude Code's default cap on server instructions, in JS string length. */
export const INSTRUCTIONS_CHAR_CAP = 2048;

/** Codex's cap for an Agent Plugins server, in UTF-8 bytes. The rules that must land fit here. */
export const PRIORITY_BYTE_CAP = 1000;

const NO_INTENT_CORE =
    'If no intent.md exists, read the actual request and relevant code for discovery, then propose an intent for that request, with consequential behavior it leaves undecided as open productChoices. ' +
    'Call intent_save with localDraft: true and the complete spec, including those productChoices. Save the draft, rerun check_intent_readiness, explain the open choices, and STOP before changing product code. A terminal question or a plan alone does not preserve the choice. ';

const recheckAfter = (tools: string) =>
    `After every ${tools}, call check_intent_readiness on the saved file before further edits or a final summary. If choices remain unresolved, lead your summary with NOT READY, even when all six field checks pass. `;

const EXISTING_INTENT =
    'A failing or placeholder intent.md is an existing intent, not a missing file: if the request does not supply the missing product facts, STOP and ask one targeted question before calling intent_save. ';

/**
 * An intent.md about some other change passes preflight like any other file. Until 2026-12-19 no
 * rule covered that: asked for an unrelated change in a repository whose root intent.md passed,
 * an agent read "Ready to hand to an agent" and went on to build. The cap leaves room for one
 * sentence here, so the steps arrive with the verdict (differentChangeNote).
 */
const OTHER_CHANGE =
    'An intent.md for a different change does not cover the request: follow the note under its verdict. ';

export const LOCAL_MODE_PRIORITY =
    'Pathmode is running in keyless local mode: specs live in intent.md in this repo and nothing leaves the machine. ' +
    'When asked to build, implement, fix, or change product code, first call check_intent_readiness with no arguments for this repository. ' +
    'Preflight comes before product-code changes for an existing intent.md too: do not implement while product choices are open, or from a failing verdict unless the person explicitly accepts the named risk. ' +
    NO_INTENT_CORE;

export const LOCAL_MODE_INSTRUCTIONS =
    LOCAL_MODE_PRIORITY +
    recheckAfter('intent_save, confirm_intent_dimension, or answer_product_choice') +
    EXISTING_INTENT +
    OTHER_CHANGE +
    'Keep the verbatim original request in a file beside intent.md. ' +
    'If the repository is unclear, ask; never replace a different intent. ' +
    // The whole command, not a pointer to the save reply: Codex cuts long tool replies itself, and
    // in 6 of 6 runs it never saw the offer there (docs/research/first-question-walk-2026-12-21).
    'If someone else decides an open choice, offer to send it: with the person\'s yes, run npx @pathmode/mcp-server@latest adopt --handoff --request-file=<that file> before recording local answers. They can answer without signing in. ' +
    'If the person decides, record each explicit answer with answer_product_choice. A local answer is unverified: do not claim team review or authorization. ' +
    'An API key alone does not establish repository ownership.';

export const CLOUD_MODE_PRIORITY =
    'Pathmode is connected to a workspace (cloud mode). ' +
    'When asked to build, implement, fix, or change product code, first call check_intent_readiness with no arguments for this repository; never substitute the workspace current intent. ' +
    'Preflight comes before product-code changes for an existing intent.md too: build only when its verdict passes, its Revision line says intent.md matches the authorized or human-authored revision, and get_agent_prompt with mode "execute" succeeds. Accepted risk does not make a failing verdict pass. ' +
    NO_INTENT_CORE;

export const CLOUD_MODE_INSTRUCTIONS =
    CLOUD_MODE_PRIORITY +
    'Before proposing, call list_intents without a status filter and reuse earlier decisions on the same product as its description says. ' +
    recheckAfter('intent_save or confirm_intent_dimension') +
    EXISTING_INTENT +
    OTHER_CHANGE +
    'Before revising or implementing a repository proposal, call get_review_feedback and list_intent_change_requests. ' +
    'For team review, run npx @pathmode/mcp-server@latest adopt in the repository; once it succeeds, call attach_original_request with the verbatim request and follow its reply. An API key alone does not establish repository ownership.';

/**
 * Drafting against existing code, agents read today's behavior and write it back as a constraint,
 * closing a decision the change reopens without anyone making it. Tested on two unrelated change
 * requests before it was wired in (docs/research/rea-onboarding-pilot-2026-11-21/layer1-rerun and
 * layer1-case2): the reopened rule became an open choice or a properly cited one in 3 of 3 drafts
 * on each case, against 1 of 3 and 0 of 3 without it, and recommendations stopped defaulting to the
 * status quo. Too long for the initialize instructions, so it arrives with the proposal workflow.
 * Keep it worded as tested: "Keeping current behavior is one option, not the default" replaced a
 * keep-current default recommendation that anchored every draft on the status quo.
 */
/**
 * "Who may do something" alone did not make agents enumerate callers once the rule reached them
 * through the server: 0 of 6 drafts asked whether a narrow ingest-only API key may now change stored
 * evidence, against 3 of 3 when the rule sat in the agent's brief
 * (docs/research/rea-onboarding-pilot-2026-11-21/layer1-mcp-path). Naming the caller kinds is the
 * concrete version. Also carried, shorter, by the productChoices description.
 */
export const CALLER_CHECK =
    'For every kind of caller that can reach the changed behavior (signed-in people by role, and API keys by each accepted scope), ask whether it should be able to do the new thing; a narrow scope or role whose stated purpose the change stretches is an open productChoice, not a carried-over constraint. ';

export const OBSERVED_BEHAVIOR_RULE =
    'Behavior you observed in the code is evidence: put it in currentState. ' +
    'Anywhere else in the spec (constraints, outcomes, edge cases, verification), state a current behavior as required only if the request or a recorded decision requires it, and name which. ' +
    'A code comment counts as a recorded decision only when it names one (an audit, an ADR, a decision record); a comment that only explains behavior is evidence. ' +
    'If the change reopens a current rule (who may do something, what is disclosed, what happens at a boundary), raise it as an open productChoice. ' +
    CALLER_CHECK +
    'Recommend the option the request and evidence best support, and give the reason; if the request is silent, say so. Keeping current behavior is one option, not the default. ';

/**
 * Appended to the preflight's refusal when the repository has no intent.md: the first call the
 * instructions require returns the proposal workflow at the moment it applies.
 */
export function noIntentWorkflow(mode: 'local' | 'cloud'): string {
    return 'No intent.md yet: propose one for the actual request. ' +
        'Record consequential behavior the request leaves undecided as open productChoices: question, recommendation, reason, alternative, cost, reopenTrigger, and contingent claims. ' +
        'Keep recommendations distinct from supplied requirements; do not copy contingent claims into required outcomes or invent choices when the request already settles them. ' +
        OBSERVED_BEHAVIOR_RULE +
        'Word each contingent outcome claim as an observable result before the first save: a saved choice cannot be edited. ' +
        (mode === 'local'
            ? 'If the preflight flags one as not measurable, say so when you explain the open choices: when the person answers, record it with answer_product_choice action change, keeping their answer and giving a measurable outcome in alternative.claims. '
            : 'If the preflight flags one as not measurable, say so when you explain the open choices and hand off for review: accepted as written it can fail the outcomes check, and the reviewer can change it in review. ') +
        'Call intent_save with localDraft: true and the complete spec, rerun check_intent_readiness, explain the open choices, and STOP before changing product code. ' +
        'Retain the verbatim original request in a separate file alongside intent.md before reporting the draft; conversation history alone is not retention. Preserve any existing request file.' +
        (mode === 'cloud'
            ? ' Then offer to send the open choices for review, naming the colleague if the person already named one and otherwise asking who decides them; the save reply says how. A prepared review never permits building.'
            : ' If the save reply asks who decides the open choices, ask the person as it says.');
}

/**
 * Appended to every preflight verdict read from a repository file. The six checks grade the text
 * of the file; they cannot tell whether the file is about what the person just asked for, so a
 * pass on an unrelated intent reads exactly like a pass on the right one.
 *
 * The route is a second file, not a replacement: the existing intent may be live work, and
 * intent_save, adopt and the review listener all take a path. A finished intent gets
 * finishedIntentLine instead, which sends new work to a new proposal in place of the file, so the
 * caller leaves this note out there rather than give two routes.
 */
export function differentChangeNote(title: string | undefined, file: string): string {
    const subject = title ? `"${title}"` : `the intent in ${file}`;
    return `This verdict covers ${subject} and nothing else. If the request is a different change, it has no intent yet: do not build from this verdict, and leave ${file} as it is. ` +
        'Propose an intent for the request as you would with no intent.md, with what it leaves undecided as open productChoices. ' +
        'Create a folder intent/<feature>/ and call intent_save with localDraft: true and path intent/<feature>/intent.md. ' +
        'Then call check_intent_readiness with that path, explain the open choices, and STOP before changing product code.';
}

/**
 * Returned with a connected-mode intent_save that leaves product choices open: the offer the agent
 * makes before anyone has to know the handoff mechanics. The person who ran the agent is often not
 * the one who decides (an operator with a clinician, an engineer with a PM), and nothing else in
 * the flow asks who is. Without it the operator had to know to say "prepare this for review".
 *
 * `link` is the proposal's workspace page, the same link adopt prints, and is only known once the
 * proposal is connected; a local draft gets the offer alone and the adopt sentence that follows it.
 */
export function reviewHandoffOffer(opts: { link?: string; context?: unknown }): string {
    const ask = 'Ask the person whether a colleague decides the open choices, by name if they already named one, and offer to prepare the review for that person. ';
    if (!opts.link) return ask + 'Preparing a review never permits building.';
    const messages = handoffMessages(opts.link, opts.context);
    return `The open choices wait on the workspace proposal at ${opts.link}. ` + ask
        // Always the attach call, even when the request is attached already: its reply is the only
        // carrier of the listener steps, and a duplicate attach stores nothing and still returns them.
        + 'If they accept: call attach_original_request with their request word for word (an already attached request is not duplicated, and the reply still says how to continue). '
        + (messages.length ? `After attaching succeeds, give the developer the paste-ready question messages below to send. ${guestQuestionHandoff} `
            : 'If no question messages are listed, give the developer the workspace proposal link for review after attaching succeeds. ')
        + 'Follow the reply to listen for the answers. Say you are listening only once the listener is running. Preparing a review never permits building, and sent answers are not approval.'
        + (messages.length ? `\n\n${messages.join('\n\n')}` : '');
}

/**
 * Returned once per draft with a keyless-mode save that leaves product choices open
 * (intent/local-handoff/intent.md). The connected offer above was switched off here, so a
 * developer whose choice belongs to someone else had no way to send it. The question is about who
 * owns the decision, never about an account: the browser approval is mentioned only after the
 * person says a colleague decides, as the cost of sending the question.
 *
 * `adoptCommand` already names the draft's file and the handoff; the agent adds the request file.
 *
 * It opens the save reply, and the command comes early in it, because an agent may read only the
 * start of a long reply. Sending comes before local answers because adoption refuses those.
 */
export function localHandoffOffer(opts: { adoptCommand: string }): string {
    return 'Ask the person whether someone else needs to decide the open choices, by name if they already named one. Ask this once for this draft and respect the answer. '
        + 'If a colleague decides any of them, tell the person in one sentence that sending the question needs one browser approval that connects this repository to a Pathmode workspace, and that the colleague can then answer from a private link without signing in. '
        + `Only on their yes, run ${opts.adoptCommand} --request-file=<the file that holds their original request, word for word>. `
        + 'Run it before recording any local answer: a locally answered choice cannot be sent, and the person confirms their own answers on the connected proposal. Follow its output, which says where the person gets the message to send. '
        + 'If they decide all the choices themselves, get an explicit answer to each and record it with answer_product_choice; nothing is sent anywhere. '
        + 'If it reports AUTHORIZATION_PENDING, stop and rerun the same command after the person approves. '
        + 'If the approval is closed, declined or expires, tell the person the question was not sent, and offer to try again or to record their own answers here. '
        + 'Preparing a review never permits building.';
}

/**
 * Returned by attach_original_request, the step the connected instructions name once adoption
 * succeeds. `watchCommand` is the listener named the way this server was started
 * (watch-review.ts, restartCommand), so it is interpolated here rather than in the instructions.
 */
export function afterAdoptionSteps(watchCommand: string): string {
    return 'If this is the repository intent.md under review, give the developer the paste-ready question messages if the handoff provided them. Otherwise give them the proposal review link. Then, if you can run a background command, start ' +
        `${watchCommand} --build in the background if the person asked you to implement the change, or ${watchCommand} --no-build if they asked only for a proposal, ` +
        'tell the person you are listening for their answers, and end the turn; otherwise stop for review. Restart it without either flag after applying answers. ' +
        `If the person changes their mind about building, for example "hold off", leave the background listener running and run ${watchCommand} --build --declare or ${watchCommand} --no-build --declare beside it: ` +
        'it records the change for this review and exits, and the listener still reports their answers and verdict. Changing whether to build never means stopping the listener. ' +
        'When it prints a line, follow it: PATHMODE_REVIEW_READY names change requests to apply or reject, then start it again; PATHMODE_REVIEW_FEEDBACK means the reviewer asked for a change in their own words, so read and answer it; PATHMODE_REVIEW_WAITING means start it again; the other lines end listening and say what to do. ' +
        'Add --renew only when the person asks you to listen again after PATHMODE_REVIEW_STOPPED. ' +
        'After any authorization, build only once get_agent_prompt with mode "execute" succeeds: if it refuses as not ready, tell the person the blockers it names and do not implement, because an authorization does not accept failed execution checks.';
}
