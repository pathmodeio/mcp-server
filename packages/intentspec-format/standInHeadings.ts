/**
 * Headings that plausibly stand in for a readiness field but are NOT read into it.
 *
 * Hint-only, and that is the whole contract. No parser reads these sections into a field, and
 * they are never listed in PARSED_SECTION_HEADINGS (packages/mcp-server/src/local-reader.ts), so
 * a save carries them across as author content. When the field one stands in for is absent, the
 * preflight names the section instead of reporting that nothing was written. Reading one would
 * change the IntentSpec format (SPEC.md section 2); naming one does not.
 *
 * `## What` is here rather than an outcomes alias because it usually states the solution
 * ("Build a dashboard"), and an outcome is the observable result (decided 2026-09-27). Held back:
 * reopen as an alias only if pilot teams or user reports show What/Why files in real use.
 *
 * Both parsers and both readiness gates import this one registry, so the hint cannot drift
 * between the CLI, the MCP server and the web preflight.
 */
export const STAND_IN_HEADINGS: Readonly<Record<string, { field: string; heading: string; content: string }>> = {
    What: { field: 'outcomes', heading: 'Outcomes', content: 'observable success criteria' },
};

function isStandIn(heading: string): boolean {
    return Object.prototype.hasOwnProperty.call(STAND_IN_HEADINGS, heading);
}

/** The stand-in headings a document carries with content, in document order. */
export function standInHeadingsIn(sections: ReadonlyMap<string, readonly string[]>): string[] {
    return [...sections]
        .filter(([heading, lines]) => isStandIn(heading) && lines.some(line => line.trim()))
        .map(([heading]) => heading);
}

/**
 * The hint for a readiness dimension that read nothing, or undefined when the document carries no
 * stand-in for it. `standIns` is what a parser recorded (`standInHeadings`); anything else yields
 * no hint, so a spec that never came from a file behaves exactly as before.
 */
export function standInHintFor(field: string, standIns: unknown): string | undefined {
    if (!Array.isArray(standIns)) return undefined;
    const hints = standIns
        .filter((heading): heading is string => typeof heading === 'string' && isStandIn(heading))
        .filter(heading => STAND_IN_HEADINGS[heading].field === field)
        .map(heading => {
            const { heading: into, content } = STAND_IN_HEADINGS[heading];
            return `The \`## ${heading}\` section wasn't evaluated. Put ${content} under \`## ${into}\`.`;
        });
    return hints.length ? hints.join(' ') : undefined;
}
