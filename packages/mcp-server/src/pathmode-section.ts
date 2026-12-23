/**
 * Idempotent merge of a Pathmode-generated section into an existing agent-instructions file
 * (CLAUDE.md / AGENTS.md). The section is wrapped in <!-- PATHMODE:START ... --> / <!-- PATHMODE:END -->
 * markers (both the local formatClaudeMdSection and the cloud generateClaudeMdContent emit them),
 * so re-running replaces the marked block in place instead of appending a duplicate. This is the
 * no-drift guarantee of the round-trip: the repo's Pathmode context is regenerated from the
 * canonical source, never hand-maintained.
 */

/** Matches the whole PATHMODE block, tolerant of the suffixed start marker
 *  (`<!-- PATHMODE:START - Do not edit... -->`). Not global — there is one block per file.
 *
 *  The export API puts its warnings in a block of their own AHEAD of the start marker, so the match
 *  takes in any warnings blocks directly before the section. Without that, each sync left the old
 *  warnings behind and added another copy. `*` also clears copies that had already piled up. */
const PATHMODE_SECTION_RE =
    /(?:<!-- PATHMODE:WARNINGS:START -->(?:(?!<!-- PATHMODE:)[\s\S])*<!-- PATHMODE:WARNINGS:END -->\s*)*<!-- PATHMODE:START[\s\S]*?-->[\s\S]*?<!-- PATHMODE:END -->/;

/** The section embeds a volatile `_Generated at <timestamp>_` line. Strip it so a re-generated
 *  section that differs ONLY by a fresher timestamp still compares equal (reports 'unchanged' →
 *  caller skips the write → no noisy timestamp-only diff that would mask real drift). */
const GENERATED_AT_RE = /^_Generated at .*$/m;
const withoutTimestamp = (s: string): string => s.replace(GENERATED_AT_RE, '');

export type PathmodeMergeAction = 'created' | 'replaced' | 'appended' | 'unchanged';

export interface PathmodeMergeResult {
    content: string;
    action: PathmodeMergeAction;
}

/**
 * Merge `section` (a marker-wrapped Pathmode block) into `existing` file content.
 * - empty file        -> the section becomes the whole file ('created')
 * - has a PATHMODE block, byte-identical to `section` -> no change ('unchanged' — proven no drift)
 * - has a PATHMODE block, different -> replace it in place ('replaced')
 * - no PATHMODE block  -> append it after the existing content ('appended')
 * Pure; callers decide whether to actually write (skip the write when 'unchanged').
 */
export function mergePathmodeSection(existing: string, section: string): PathmodeMergeResult {
    if (!existing) return { content: section, action: 'created' };

    const match = existing.match(PATHMODE_SECTION_RE);
    if (match) {
        if (withoutTimestamp(match[0]) === withoutTimestamp(section)) {
            return { content: existing, action: 'unchanged' };
        }
        // Replacer FUNCTION, not a string: `section` may contain `$&`, `$$`, `` $` ``, `$'`, `$1`
        // (a user's spec text), which String.replace would otherwise interpret as special patterns
        // and corrupt the merged file. The function form substitutes `section` verbatim.
        return { content: existing.replace(PATHMODE_SECTION_RE, () => section), action: 'replaced' };
    }

    // No existing block: append, separated by a blank line, normalizing trailing whitespace so
    // re-runs stay stable (the next run finds the marker and replaces in place).
    return { content: `${existing.replace(/\s*$/, '')}\n\n${section}\n`, action: 'appended' };
}
