// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ASKED_FILE, recordOwnershipAsked, shouldAskOwnership } from './handoff-asked';
import { localHandoffOffer } from './server-instructions';

let dir: string;
let file: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'asked-'))); file = path.join(dir, 'intent.md'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ownership question, asked once per draft', () => {
    it('asks while nothing is remembered, and not again for the same choices', () => {
        expect(shouldAskOwnership(file, 'i1', ['a', 'b'])).toBe(true);
        recordOwnershipAsked(file, 'i1', ['a', 'b'], dir);
        expect(shouldAskOwnership(file, 'i1', ['a', 'b'])).toBe(false);
        expect(shouldAskOwnership(file, 'i1', ['b'])).toBe(false);
    });
    it('asks again for a new open choice or a different draft', () => {
        recordOwnershipAsked(file, 'i1', ['a'], dir);
        expect(shouldAskOwnership(file, 'i1', ['a', 'c'])).toBe(true);
        expect(shouldAskOwnership(file, 'i2', ['a'])).toBe(true);
    });
    it('never asks with no open choices', () => {
        expect(shouldAskOwnership(file, 'i1', [])).toBe(false);
    });
    it('keeps the memory beside the draft and treats a damaged file as not asked', () => {
        recordOwnershipAsked(file, 'i1', ['a'], dir);
        expect(fs.existsSync(path.join(dir, ASKED_FILE))).toBe(true);
        fs.writeFileSync(path.join(dir, ASKED_FILE), '{not json');
        expect(shouldAskOwnership(file, 'i1', ['a'])).toBe(true);
    });
});

describe('local handoff offer', () => {
    const text = localHandoffOffer({ adoptCommand: 'pathmode-mcp adopt --file=intent.md --handoff' });
    it('asks about ownership, with the approval only as the cost of sending', () => {
        expect(text).toMatch(/^Ask the person whether someone else needs to decide the open choices/);
        expect(text).toMatch(/Only on their yes, run pathmode-mcp adopt --file=intent\.md --handoff --request-file=/);
        expect(text).toMatch(/question was not sent/);
        // Adoption refuses a locally answered choice, so the question goes out first.
        expect(text).toMatch(/Run it before recording any local answer/);
        expect(text).toMatch(/can then answer from a private link without signing in/);
        // An agent may read only the start of a long tool reply.
        expect(text.indexOf('--handoff')).toBeLessThan(600);
        expect(text).not.toMatch(/sign ?up|free trial|account|upgrade|plan\b/i);
    });
});
