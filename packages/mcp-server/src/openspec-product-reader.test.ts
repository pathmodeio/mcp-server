/**
 * The adapter that lets an OpenSpec change carry its product judgment in a change-local
 * `intent.md`, without touching the frozen corpus reader.
 *
 * The measurement that motivated it: before this existed, a change authored faithfully through
 * the `pathmode-intent` schema graded "nothing found" on five of six dimensions, because the
 * corpus reader looks only at proposal/design/specs/tasks. These tests pin the four precedence
 * rules and the one property that must never regress: a standard OpenSpec change is graded
 * exactly as it was before.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openSpecChangeToSpec } from '../../../scripts/openspec-corpus/openspec-reader';
import { readOpenSpecChangeForPathmode, isProductReadError, CHANGE_LOCAL_INTENT_FILE } from './openspec-product-reader';
import { importOpenSpecChange } from './openspec-import';
import { computeReadinessVerdict } from './readiness';

let dir: string;

const INTENT_MD = `# Retry failed evidence syncs automatically

## Objective

Support engineers on the integrations rota lose the first twenty minutes of every shift
reconciling overnight sync failures by hand, because a failed run leaves no retry and no alert.

## Outcomes

- [ ] A failed connector run is retried within one minute with no human touch
- [ ] Morning reconciliation drops from about twenty minutes to zero on days with no permanent failure

## Constraints

- Permanent failures must never retry silently forever

## Edge Cases

- **Connector credentials expired**: retry stops after one attempt and the run is marked needs-attention

## Evidence References

- Ticket INT-4471 and its three linked duplicates

## Verification

**Fastest check**:
- [ ] Run npm test, all green
`;

const PROPOSAL_MD = `## Why

Something entirely different, written to answer another question.

## What Changes

- A change the intent.md never mentions
`;

function write(rel: string, content: string) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
}

const ref = () => ({ id: 'retry-failed-syncs', dir });

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openspec-product-'));
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('precedence', () => {
    it('prefers a change-local intent.md over the OpenSpec artifacts', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);

        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);

        expect(read.source).toBe('intent.md');
        expect(read.spec.title).toBe('Retry failed evidence syncs automatically');
        expect(read.spec.objective).toMatch(/integrations rota/);
        // The proposal's competing Why must not leak in.
        expect(read.spec.objective).not.toMatch(/entirely different/);
        expect(read.spec.outcomes).toHaveLength(2);
        expect(read.spec.constraints).toEqual(['Permanent failures must never retry silently forever']);
        expect(read.spec.edgeCases).toEqual([
            { scenario: 'Connector credentials expired', expectedBehavior: 'retry stops after one attempt and the run is marked needs-attention' },
        ]);
        expect(read.spec.verification.checks.map(c => c.description)).toEqual(['Run npm test, all green']);
    });

    it('says which document the verdict is about', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);
        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.notes.join(' ')).toMatch(/proposal\.md.*were not merged/i);
    });

    it('never backfills a blank intent field from proposal.md', () => {
        // Rule 4. An unfinished judgment must read as unfinished; merging the proposal over the
        // gap would manufacture a pass out of a document written to answer another question.
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, '# Title only\n\n## Outcomes\n\n- [ ] Something observable happens\n');

        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.source).toBe('intent.md');
        expect(read.spec.objective).toBe('');
        expect(read.notes.join(' ')).toMatch(/left objective, constraints, edge cases, verification empty/);
    });
});

describe('fallback to the OpenSpec artifacts', () => {
    it('is byte-identical to the frozen reader when no intent.md exists', () => {
        // The guarantee for every standard OpenSpec repo: this adapter changed nothing for them.
        write('proposal.md', PROPOSAL_MD);
        write('specs/sync/spec.md', '## ADDED Requirements\n\n### Requirement: Retries\nThe system SHALL retry.\n\n#### Scenario: A failure\n- **WHEN** it fails\n- **THEN** it retries\n');
        write('tasks.md', '## Verification\n\n- [ ] Run npm test, all green\n');

        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.source).toBe('openspec-artifacts');
        expect(read.spec).toEqual(openSpecChangeToSpec(ref()));
        expect(read.notes).toEqual([]);
    });
});

describe('an intent.md that cannot be read is an error, never a silent fallback', () => {
    it('reports a read failure and does not grade proposal.md instead', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);

        const read = readOpenSpecChangeForPathmode(ref(), {
            readFile: () => { throw new Error('EACCES: permission denied'); },
        });
        expect(isProductReadError(read)).toBe(true);
        if (!isProductReadError(read)) return;
        expect(read.error).toMatch(/could not read it/i);
        expect(read.error).toMatch(/EACCES/);
        expect(read.intentPath).toBe(path.join(dir, CHANGE_LOCAL_INTENT_FILE));
    });

    it('reports malformed frontmatter rather than falling through', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, '---\nobjective: "unterminated\n---\n\n## Objective\n\nSomething.\n');

        const read = readOpenSpecChangeForPathmode(ref());
        expect(isProductReadError(read)).toBe(true);
        if (!isProductReadError(read)) return;
        expect(read.error).toMatch(/could not parse it/i);
    });

    it('reports an intent.md carrying no product judgment, and names the headings', () => {
        // The likely real-world case: an author renamed a heading, so every section vanished.
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, '# A title\n\n## Why this matters\n\nFriendly heading the parser does not know.\n');

        const read = readOpenSpecChangeForPathmode(ref());
        expect(isProductReadError(read)).toBe(true);
        if (!isProductReadError(read)) return;
        expect(read.error).toMatch(/no product judgment/i);
        expect(read.error).toMatch(/## Objective/);
        expect(read.error).toMatch(/Renaming a heading/);
    });

    it('grades sections whose text it did not read, and does not call them empty', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, '# A title\n\n## Outcomes\nThe basket is kept.\n\n## Constraints\nNever charge twice.\n');
        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.notes.join(' ')).toContain('left objective, edge cases, verification empty');
        const verdict = computeReadinessVerdict(read.spec as never);
        expect(verdict.executionReady).toBe(false);
        expect(verdict.detail.constraints.hint).toContain('"Never charge twice."');
    });
});

describe('read-only', () => {
    it('writes nothing, anywhere, on any path', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);

        // Spy only around the calls under test: the fixture teardown between them uses the same
        // fs functions, and counting those would fail the assertion on the test's own setup.
        const assertNoWrites = (run: () => void) => {
            const writers = [
                vi.spyOn(fs, 'writeFileSync'),
                vi.spyOn(fs, 'appendFileSync'),
                vi.spyOn(fs, 'mkdirSync'),
                vi.spyOn(fs, 'rmSync'),
                vi.spyOn(fs, 'unlinkSync'),
            ];
            try {
                run();
                for (const spy of writers) expect(spy).not.toHaveBeenCalled();
            } finally {
                for (const spy of writers) spy.mockRestore();
            }
        };

        assertNoWrites(() => readOpenSpecChangeForPathmode(ref()));
        fs.rmSync(path.join(dir, CHANGE_LOCAL_INTENT_FILE));
        assertNoWrites(() => readOpenSpecChangeForPathmode(ref()));
    });
});

describe('intent.md semantics survive the adapter', () => {
    it('keeps verification kinds instead of flattening them to test', () => {
        // The kinds ARE the feedback loop the author recorded. Flattening a shipped signal and a
        // fastest check both to `test` throws away the distinction the file exists to carry, and
        // import would then write it back wrong.
        write(CHANGE_LOCAL_INTENT_FILE, `# Kinds

## Objective

Support engineers lose twenty minutes a shift to manual reconciliation.

## Verification

**Fastest check**:
- [ ] Run npm test, all green

**Manual check**:
- [ ] Force a failure in staging and confirm the retry fires

**Shipped signal**:
- [ ] Retry-success rate above 95 percent after one week
`);
        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);

        const kinds = (read.spec.verification as { checks: { kind: string }[] }).checks.map(c => c.kind);
        expect(kinds).toEqual(['fastest', 'manual', 'shipped-signal']);

        const imported = importOpenSpecChange(ref());
        expect(imported.fields.verification!.checks!.map(c => c.kind)).toEqual(['fastest', 'manual', 'shipped-signal']);
    });

    it('carries confirmations through, so a confirmed dimension is not re-blocked', async () => {
        // Without this the gate re-accuses someone who already did the work to answer it, which
        // is the failure this whole program exists to remove, aimed at the most engaged user.
        const { computeReadinessVerdict, fieldDigest } = await import('./readiness');

        const objective = 'Kirjanpitäjät menettävät aikaa täsmäytykseen joka aamu.';
        write(CHANGE_LOCAL_INTENT_FILE, `# Confirmed in another language

## Objective

${objective}

## Outcomes

- [ ] Täsmäytys vie alle minuutin
- [ ] Virheilmoitukset katoavat aamuraportista

## Confirmations

**objective** — confirmed by human
- actor: kirjanpitäjät
- problem: manuaalinen täsmäytys joka aamu
- anchor: ${fieldDigest(objective)}
`);
        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.spec.confirmations).toBeDefined();

        // The lexical gate cannot read Finnish; the confirmation is what makes it pass.
        const withConfirmation = computeReadinessVerdict(read.spec as never);
        const withoutConfirmation = computeReadinessVerdict({ ...read.spec, confirmations: undefined } as never);

        expect(withoutConfirmation.detail.objective.state).not.toBe('pass');
        expect(withConfirmation.detail.objective.state).toBe('pass');
    });

    it('does not hand an untouched scaffold a passing title from the directory name', async () => {
        // Caught live rather than by the unit test that was supposed to cover it: an earlier
        // version fell back to the change-directory name whenever the title was still the
        // 'Untitled Intent' placeholder. Directories are always named something, so the title
        // gate could never report an unnamed change, and a completely unfilled scaffold showed
        // "✓ goal". The parser-only test missed it because the fallback lives here, not there.
        const { computeReadinessVerdict } = await import('./readiness');
        const scaffold = fs.readFileSync(
            path.join(__dirname, '../../openspec-schema/pathmode-intent/templates/product-intent.md'),
            'utf-8'
        );
        // Give it enough content to be recognized, but leave the title untouched.
        write(CHANGE_LOCAL_INTENT_FILE, scaffold.replace('## Objective\n', '## Objective\n\nSomeone is affected by something.\n'));

        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect(read.spec.title).toBe('Untitled Intent');
        expect(computeReadinessVerdict(read.spec as never).detail.goal.state).not.toBe('pass');
    });

    it('omits the confirmations key entirely when the file has none', () => {
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);
        const read = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(read)) throw new Error(read.error);
        expect('confirmations' in read.spec).toBe(false);
    });
});

describe('import and preflight agree', () => {
    it('imports the intent.md fields, not the proposal, and names the evidence limitation', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, INTENT_MD);

        const imported = importOpenSpecChange(ref());
        const preflighted = readOpenSpecChangeForPathmode(ref());
        if (isProductReadError(preflighted)) throw new Error(preflighted.error);

        expect(imported.hasContent).toBe(true);
        expect(imported.fields.title).toBe(preflighted.spec.title);
        expect(imported.fields.objective).toBe(preflighted.spec.objective);
        expect(imported.fields.outcomes).toEqual(preflighted.spec.outcomes);
        expect(imported.fields.constraints).toEqual(preflighted.spec.constraints);
        expect(imported.fields.edgeCases).toEqual(preflighted.spec.edgeCases);

        // Evidence references travel as text in the source file; no EvidenceItem is manufactured.
        expect(imported.notes.join(' ')).toMatch(/Evidence References.*not converted into linked evidence/i);
    });

    it('refuses the import when intent.md is unreadable, rather than importing the proposal', () => {
        write('proposal.md', PROPOSAL_MD);
        write(CHANGE_LOCAL_INTENT_FILE, '# A title\n\n## Why this matters\n\nRenamed heading.\n');

        const imported = importOpenSpecChange(ref());
        expect(imported.hasContent).toBe(false);
        // The reason travels in `error`, not `notes`, because the tool handler prints its own
        // generic "no readable proposal, design, or spec content" line for an empty import and
        // that sentence is wrong here: the proposal was fine, the intent.md was not.
        expect(imported.error).toMatch(/no product judgment/i);
        expect(imported.notes).toEqual([]);
    });
});
