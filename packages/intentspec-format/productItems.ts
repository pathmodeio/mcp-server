import { isListItem, itemText, splitEdgeCase } from './normalize';

/** What the product parsers read from list items beyond the format's own model (SPEC.md section 5). */

/**
 * An edge case, or an item that states only a scenario with an empty behavior. The second is not an
 * edge case, but readiness quotes it back and asks for the rest.
 */
export function edgeCaseOf(item: string): { scenario: string; expectedBehavior: string } {
    const scenarioOnly = item.match(/^\*\*(.+?)\*\*\s*:?$/)?.[1].replace(/:$/, '').trim();
    return splitEdgeCase(item) ?? { scenario: scenarioOnly || item, expectedBehavior: '' };
}

/**
 * Where each outcome that `outcomeMeasurements` counts stands among the items of its section.
 *
 * Exports before v1.3 wrote reviewed evidence as `  - backed by: …` under its outcome. That is an item
 * like any other, but the positions were counted without it, so every measurement after one was read
 * onto the wrong outcome (Codex review, 2026-12-24). Those files are in repositories.
 */
export function measuredOutcomes(lines: readonly string[]): number[] {
    return lines.filter(line => isListItem(line) && itemText(line))
        .flatMap((line, i) => (/^\s+- backed by: /.test(line) ? [] : [i]));
}
