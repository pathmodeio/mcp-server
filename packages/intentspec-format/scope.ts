import { scopeOf } from './normalize';

export interface IntentScope { inScope?: string[]; outOfScope?: string[] }

function items(value: unknown): string[] {
    const list = Array.isArray(value) ? value : [value];
    return list.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
}

/**
 * The scope a file's frontmatter declares, or undefined when it names nothing.
 *
 * It wins over a `## Scope` section (SPEC.md section 5), which v1.2 did not define. Until 2026-12-24
 * the MCP reader ignored it and the browser reader let the section win, so an agent could be told a
 * different boundary than the file declared, or none. A bare string where a list belongs is read as one item: it is invalid, but
 * dropping it would lift a limit the author wrote.
 */
export function readFrontmatterScope(value: unknown): IntentScope | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const { inScope, outOfScope } = value as Record<string, unknown>;
    const scope: IntentScope = {};
    if (items(inScope).length) scope.inScope = items(inScope);
    if (items(outOfScope).length) scope.outOfScope = items(outOfScope);
    return scope.inScope || scope.outOfScope ? scope : undefined;
}

/** The scope a `## Scope` section lists, or null when it lists nothing. Same rules as normalize.ts. */
export function readScopeSection(lines: readonly string[]): IntentScope | null {
    const { scope } = scopeOf(lines);
    return scope.inScope || scope.outOfScope ? scope : null;
}
