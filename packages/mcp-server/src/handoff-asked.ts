import fs from 'fs';
import path from 'path';
import { replaceFile } from './replace-file';
import { writeEscapes } from './write-confinement';

/**
 * Ask-once memory for the local-mode ownership question (intent/local-handoff/intent.md, choice
 * "ask-once"): after the agent has asked who decides a draft's open choices, later saves and
 * restarts of the coding tool do not ask again, unless a new open choice appears.
 *
 * Kept in a small file beside the draft, as the accepted answer says, and never sent anywhere:
 * keyless local mode makes no network request. Any failure to read or write it means asking again,
 * never a failed save.
 */
export const ASKED_FILE = '.pathmode-handoff-asked.json';

interface Asked { intentId: string; choices: string[] }

function markerPath(intentFile: string): string {
    return path.join(path.dirname(intentFile), ASKED_FILE);
}

function read(intentFile: string): Asked | null {
    try {
        const value = JSON.parse(fs.readFileSync(markerPath(intentFile), 'utf8')) as Asked;
        return typeof value.intentId === 'string' && Array.isArray(value.choices) ? value : null;
    } catch {
        return null;
    }
}

/** True unless this draft's ownership question was already asked for every one of these choices. */
export function shouldAskOwnership(intentFile: string, intentId: string, openChoices: string[]): boolean {
    if (!openChoices.length) return false;
    const asked = read(intentFile);
    if (!asked || asked.intentId !== intentId) return true;
    return openChoices.some(choice => !asked.choices.includes(choice));
}

/** Remember that the question was asked for these choices. Best effort, confined to the repository. */
export function recordOwnershipAsked(intentFile: string, intentId: string, openChoices: string[], root: string): void {
    const target = markerPath(intentFile);
    if (writeEscapes(target, root)) return;
    const previous = read(intentFile);
    const choices = [...new Set([...(previous?.intentId === intentId ? previous.choices : []), ...openChoices])];
    try {
        replaceFile(target, `${JSON.stringify({ intentId, choices }, null, 2)}\n`, { root });
    } catch {
        // Unwritable folder: the question is asked again next time, which is the safe side.
    }
}
