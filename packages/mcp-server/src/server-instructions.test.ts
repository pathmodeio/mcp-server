/**
 * Regression, 2026-10-18. In a Claude Code desktop session the connected instructions reached the
 * model cut off after "If t… [truncated]": Claude Code caps server instructions at 2,048
 * characters, and the string was about 6,400 in source and 8,000 once the listener command was
 * interpolated. Preflight-before-product-code for an existing intent, the adopt flow, and the 401
 * fallback never reached the agent.
 *
 * The rules under test: each string the server sends fits the cap, the rules that must always land
 * come first and fit Codex's 1,000-byte cap for Agent Plugins servers, and nothing in either string
 * depends on how the server was launched. smoke-keyless-mcp.mjs measures the initialize response
 * of the built server as well.
 */
import { describe, it, expect } from 'vitest';
import {
    afterAdoptionSteps,
    CALLER_CHECK,
    CLOUD_MODE_INSTRUCTIONS,
    CLOUD_MODE_PRIORITY,
    differentChangeNote,
    INSTRUCTIONS_CHAR_CAP,
    LOCAL_MODE_INSTRUCTIONS,
    LOCAL_MODE_PRIORITY,
    noIntentWorkflow,
    OBSERVED_BEHAVIOR_RULE,
    PRIORITY_BYTE_CAP,
    reviewHandoffOffer,
} from './server-instructions';

const MODES = [
    { mode: 'local', instructions: LOCAL_MODE_INSTRUCTIONS, priority: LOCAL_MODE_PRIORITY },
    { mode: 'cloud', instructions: CLOUD_MODE_INSTRUCTIONS, priority: CLOUD_MODE_PRIORITY },
] as const;

describe('MCP server instructions', () => {
    it('uses the cap Claude Code applies', () => {
        expect(INSTRUCTIONS_CHAR_CAP).toBe(2048);
        expect(PRIORITY_BYTE_CAP).toBe(1000);
    });

    for (const { mode, instructions, priority } of MODES) {
        describe(`${mode} mode`, () => {
            it(`fits within ${INSTRUCTIONS_CHAR_CAP} characters, so no client cap truncates it`, () => {
                // Claude Code compares String.length, so UTF-16 code units are the unit that counts.
                expect(instructions.length).toBeLessThanOrEqual(INSTRUCTIONS_CHAR_CAP);
            });

            it('opens with the rules that must always land, within the smallest cap', () => {
                expect(instructions.startsWith(priority)).toBe(true);
                expect(Buffer.byteLength(priority, 'utf8')).toBeLessThanOrEqual(PRIORITY_BYTE_CAP);
                expect(priority).toContain('first call check_intent_readiness with no arguments');
                expect(priority).toContain('Preflight comes before product-code changes for an existing intent.md too');
                expect(priority).toContain('Call intent_save with localDraft: true and the complete spec');
                expect(priority).toContain('STOP before changing product code');
            });

            // 2026-12-19: asked for an unrelated change, an agent got a passing verdict for the
            // repository's standing intent.md and had no rule telling it the verdict did not apply.
            it('says an intent.md for a different change does not cover the request', () => {
                expect(instructions).toContain('An intent.md for a different change does not cover the request: follow the note under its verdict.');
            });

            it('names no command that depends on how the server was launched', () => {
                // The listener and pull commands are interpolated where they are used, in tool replies.
                expect(instructions).not.toMatch(/watch-review|node \//);
            });
        });
    }
});

describe('sending a question to a colleague', () => {
    // Codex cut the save reply before the offer in 6 of 6 runs, so the only text every client
    // shows the agent names the whole command (docs/research/first-question-walk-2026-12-21).
    it('is named in full in the keyless instructions, ahead of local answers', () => {
        const text = LOCAL_MODE_INSTRUCTIONS;
        expect(text).toContain('run npx @pathmode/mcp-server@latest adopt --handoff --request-file=');
        expect(text).toContain("with the person's yes");
        expect(text).toContain('They can answer without signing in');
        expect(text.indexOf('--handoff')).toBeLessThan(text.indexOf('record each explicit answer with answer_product_choice'));
        expect(text).toContain('A local answer is unverified: do not claim team review or authorization.');
    });
});

describe('guidance moved out of the instructions', () => {
    it('sends a different change to its own intent file, leaving the existing one alone', () => {
        const note = differentChangeNote('Fix checkout payment timeout', 'intent.md');
        expect(note).toContain('This verdict covers "Fix checkout payment timeout" and nothing else.');
        expect(note).toContain('do not build from this verdict, and leave intent.md as it is');
        expect(note).toContain('open productChoices');
        expect(note).toContain('call intent_save with localDraft: true and path intent/<feature>/intent.md');
        expect(note).toContain('call check_intent_readiness with that path');
        expect(note).toContain('STOP before changing product code');
        // Replacing the file is the route for a finished intent only (finishedIntentLine).
        expect(note).not.toMatch(/overwrite/);
        // A file with no title is still named, by its path.
        expect(differentChangeNote(undefined, 'intent/shipment/intent.md')).toContain('This verdict covers the intent in intent/shipment/intent.md and nothing else.');
    });

    it('gives the no-intent proposal workflow with the refusal, in each mode', () => {
        for (const mode of ['local', 'cloud'] as const) {
            const text = noIntentWorkflow(mode);
            expect(text).toContain('question, recommendation, reason, alternative, cost, reopenTrigger, and contingent claims');
            expect(text).toContain('do not copy contingent claims into required outcomes');
            expect(text).toContain('a saved choice cannot be edited');
            expect(text).toContain('Call intent_save with localDraft: true');
            expect(text).toContain('verbatim original request in a separate file alongside intent.md');
        }
        expect(noIntentWorkflow('local')).toContain('answer_product_choice action change');
        expect(noIntentWorkflow('cloud')).toContain('the reviewer can change it in review');
    });

    // Drafting against existing code, agents wrote today's behavior back as constraints and closed
    // decisions the change reopened (docs/INHERITED_CONSTRAINT_CHECK_DESIGN.md). The rule was tested
    // on two change requests before it was wired in; these clauses are the ones that moved results.
    it('tells the drafting agent that observed behavior is evidence, in each mode', () => {
        for (const mode of ['local', 'cloud'] as const) {
            expect(noIntentWorkflow(mode)).toContain(OBSERVED_BEHAVIOR_RULE);
        }
        expect(OBSERVED_BEHAVIOR_RULE).toContain('Behavior you observed in the code is evidence: put it in currentState.');
        expect(OBSERVED_BEHAVIOR_RULE).toContain('edge cases');
        expect(OBSERVED_BEHAVIOR_RULE).toContain('A code comment counts as a recorded decision only when it names one');
        expect(OBSERVED_BEHAVIOR_RULE).toContain('raise it as an open productChoice');
        // The first version recommended "keep current behavior" by default, and every draft then
        // anchored on the status quo, some against the request itself.
        expect(OBSERVED_BEHAVIOR_RULE).toContain('Keeping current behavior is one option, not the default.');
        expect(OBSERVED_BEHAVIOR_RULE).not.toMatch(/"keep current behavior" as the recommendation/);
    });

    // Through the server, "who may do something" alone never made a drafting agent ask whether a
    // narrow ingest-only key may now change stored evidence (0 of 6). The caller kinds are named.
    it('asks the drafting agent to go through each kind of caller', () => {
        expect(OBSERVED_BEHAVIOR_RULE).toContain(CALLER_CHECK);
        expect(CALLER_CHECK).toContain('signed-in people by role, and API keys by each accepted scope');
        expect(CALLER_CHECK).toContain('a narrow scope or role whose stated purpose the change stretches is an open productChoice');
    });

    // The operator is often not the person who decides (Tomas runs the agent, Jarmo decides),
    // and before this nothing asked: the operator had to know to say "prepare this for review".
    it('has the agent offer the review to whoever decides, connected only', () => {
        expect(noIntentWorkflow('cloud')).toContain('offer to send the open choices for review');
        expect(noIntentWorkflow('cloud')).toContain('asking who decides them');
        expect(noIntentWorkflow('local')).not.toContain('offer to send');

        const draft = reviewHandoffOffer({});
        expect(draft).toContain('whether a colleague decides the open choices, by name if they already named one');
        expect(draft).toContain('never permits building');
        expect(draft).not.toContain('attach_original_request');

        const connected = reviewHandoffOffer({
            link: 'https://www.pathmode.io/intent/abc',
            context: { briefChoices: [{ kind: 'question', id: 'access', question: 'When does access end?', state: 'open' }] },
        });
        expect(connected).toContain('https://www.pathmode.io/intent/abc');
        // The attach reply is the only carrier of the listener steps, so the call is unconditional.
        expect(connected).toContain('call attach_original_request with their request word for word');
        expect(connected).not.toContain('unless it is attached already');
        expect(connected).toContain('Say you are listening only once the listener is running');
        expect(connected).toContain('sent answers are not approval');
        expect(connected).toContain('After attaching succeeds, give the developer the paste-ready question messages');
        expect(connected).toContain('When does access end?\nAnswer this question: https://www.pathmode.io/intent/abc?question=access');
    });

    it('names the listener the way the server was started, after adoption', () => {
        const text = afterAdoptionSteps('node /opt/pathmode/dist/index.js watch-review');
        expect(text).toContain('give the developer the paste-ready question messages if the handoff provided them');
        expect(text).toContain('node /opt/pathmode/dist/index.js watch-review --build in the background');
        expect(text).toContain('node /opt/pathmode/dist/index.js watch-review --no-build --declare');
        expect(text).toContain('Changing whether to build never means stopping the listener');
        expect(text).toContain('Add --renew only when the person asks you to listen again after PATHMODE_REVIEW_STOPPED');
        expect(text).toContain('build only once get_agent_prompt with mode "execute" succeeds');
    });
});
