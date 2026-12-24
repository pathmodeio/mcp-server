/**
 * @vitest-environment node
 *
 * Anthropic's AI-native SDLC playbook keeps intent.md in an `intent/` folder and commits spec.md
 * alongside it. Before this lookup, a Claude Code user who followed it and ran /preflight was
 * refused for having no intent.md. The guards under test: the root file still wins, only a file
 * named intent.md is ever the intent (never spec.md or plan.md), and several candidates are
 * ambiguous rather than picked by folder order.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { locateIntentFile, otherMarkdownHint } from './intent-file-location';
import { readIntentFile } from './local-reader';
import { computeReadinessVerdict } from './readiness';
import { adoptTarget } from './adopt';

const made: string[] = [];
function repo(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pathmode-intent-location-'));
    made.push(dir);
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
}
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// Same document structure as Claude Academy's "Capture as intent.md" lesson, in original wording.
const ANTHROPIC_DRAFT = `# Intent: shipment status self-service
Author: Sam. Status: draft.
## Problem
Customers cannot check shipment status without phoning support.
## Proposed outcome
Customers see shipment status and the expected delivery date in their account.
## Affected users and systems
Customers, support agents, and the shipment API.
## Constraints
No new personal data in the account page. Existing authentication only.
## Open questions
Should guest customers have access too?`;

describe('locateIntentFile', () => {
    it('prefers the root intent.md over one in intent/', () => {
        const dir = repo({ 'intent.md': '# Root', 'intent/checkout/intent.md': '# Folder' });
        expect(locateIntentFile(dir)).toEqual({ kind: 'found', path: path.join(dir, 'intent.md') });
    });

    it('finds intent/intent.md', () => {
        const dir = repo({ 'intent/intent.md': '# Folder', 'intent/spec.md': '# Spec' });
        expect(locateIntentFile(dir)).toEqual({ kind: 'found', path: path.join(dir, 'intent/intent.md') });
    });

    it('finds intent/<feature>/intent.md and ignores the spec.md and plan.md committed alongside it', () => {
        const dir = repo({
            'intent/checkout/intent.md': '# Checkout',
            'intent/checkout/spec.md': '# Spec',
            'intent/checkout/plan.md': '# Plan',
        });
        expect(locateIntentFile(dir)).toEqual({ kind: 'found', path: path.join(dir, 'intent/checkout/intent.md') });
    });

    it('reports several features as ambiguous, in a stable order, instead of picking one', () => {
        const dir = repo({ 'intent/returns/intent.md': '# B', 'intent/checkout/intent.md': '# A' });
        expect(locateIntentFile(dir)).toEqual({
            kind: 'ambiguous',
            paths: [path.join(dir, 'intent/checkout/intent.md'), path.join(dir, 'intent/returns/intent.md')],
        });
    });

    it('never reads spec.md or a differently named file as the intent, and says what it saw', () => {
        const dir = repo({ 'intent/shipment-status.md': ANTHROPIC_DRAFT, 'intent/checkout/spec.md': '# Spec' });
        const location = locateIntentFile(dir);
        expect(location).toEqual({
            kind: 'absent',
            otherMarkdown: [path.join(dir, 'intent/checkout/spec.md'), path.join(dir, 'intent/shipment-status.md')],
        });
        const hint = otherMarkdownHint(dir, location.kind === 'absent' ? location.otherMarkdown : [], 'Pass one.');
        expect(hint).toContain('intent/checkout/spec.md, intent/shipment-status.md');
        expect(hint).toMatch(/no file named intent\.md/);
    });

    it('looks one folder deep only, and skips hidden folders', () => {
        const dir = repo({ 'intent/a/b/intent.md': '# Too deep', 'intent/.drafts/intent.md': '# Hidden' });
        expect(locateIntentFile(dir)).toEqual({ kind: 'absent', otherMarkdown: [] });
    });

    it('reports a repository with neither as absent', () => {
        expect(locateIntentFile(repo({ 'README.md': '# Readme' }))).toEqual({ kind: 'absent', otherMarkdown: [] });
    });

    // The first run this exists for: the file is found and graded, not refused. Grading it is not
    // passing it: the playbook's proto-spec has no edge cases or verification yet.
    it('grades an Anthropic-format intent/ file on the first run', () => {
        const dir = repo({ 'intent/shipment/intent.md': ANTHROPIC_DRAFT, 'intent/shipment/spec.md': '# Spec' });
        const location = locateIntentFile(dir);
        expect(location.kind).toBe('found');
        const intent = readIntentFile(location.kind === 'found' ? location.path : '');
        expect(intent?.objective).toBe('Customers cannot check shipment status without phoning support.');
        const verdict = computeReadinessVerdict(intent!);
        expect(verdict.detail.objective?.state).not.toBe('absent');
        // Its outcomes are a paragraph, which is quoted back rather than counted (SPEC.md section 5).
        expect(verdict.detail.outcomes?.hint).toMatch(/^Not read in "## Proposed outcome", .*: "Customers see /);
        expect(verdict.detail.edgeCases?.state).toBe('absent');
        expect(verdict.ready).toBe(false);
    });
});

describe('adoptTarget', () => {
    const argv = ['node', 'pathmode', 'adopt', `pm_adopt_${'a'.repeat(32)}`];

    it('adopts the intent/ file the preflight graded, not a new root file', () => {
        const dir = repo({ 'intent/checkout/intent.md': '# Checkout' });
        expect(adoptTarget(argv, dir)).toBe(path.join(dir, 'intent/checkout/intent.md'));
    });

    it('names --file as the repair when intent/ holds several', () => {
        const dir = repo({ 'intent/a/intent.md': '# A', 'intent/b/intent.md': '# B' });
        expect(() => adoptTarget(argv, dir)).toThrow(/--file=intent\/a\/intent\.md/);
        expect(adoptTarget([...argv, '--file=intent/b/intent.md'], dir)).toBe(path.join(dir, 'intent/b/intent.md'));
    });

    it('refuses a --file outside the directory, because adoption writes to it', () => {
        const dir = repo({});
        expect(() => adoptTarget([...argv, '--file=../elsewhere/intent.md'], dir)).toThrow(/inside this directory/);
    });
});
