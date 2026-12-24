// What keeps a crafted file from hanging whoever reads it. Shared by the MCP server and CLI
// (local-reader.ts) and by `validate` and the checker on intentspec.org (readDocument.ts).

/** Over ten times the largest intent.md seen. A crafted file must not hang the server (S1-18). */
const MAX_FILE_CHARS = 512 * 1024;

export function refuseOversizedFile(content: string): void {
    if (content.length > MAX_FILE_CHARS) {
        throw new Error(`Refusing to parse a file of ${content.length} characters: the limit is ${MAX_FILE_CHARS}.`);
    }
}

/**
 * YAML aliases share one value in memory, but everything that walks or prints the front matter
 * visits it once per reference: 40 lines of `a2: [*a1, *a1]` are 2^40 visits and hung the server
 * (security audit 2026-12-23, S1-18). So the written-out size is bounded, whatever it is made of.
 */
export function refuseExpandingAliases(data: unknown): void {
    let budget = 4 * MAX_FILE_CHARS;
    const pending: unknown[] = [data];
    while (pending.length) {
        const value = pending.pop();
        budget -= typeof value === 'string' ? value.length + 1 : 1;
        if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) { budget -= key.length; pending.push(child); if (budget < 0) break; }
        }
        if (budget < 0) throw new Error('Refusing to parse front matter that expands far beyond its written size through YAML aliases.');
    }
}
