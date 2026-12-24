import { load, YAMLException } from 'js-yaml';
import { refuseExpandingAliases, refuseOversizedFile } from './frontmatterGuards';
import { normalizeIntentMd, splitFrontmatter, type NormalizeResult } from './normalize';

/** Said when required fields are missing, because the file may hold them where nothing reads them. */
export const NO_FRONTMATTER = 'The file has no frontmatter. Line 1 must be exactly ---, with no blank line before it.';

export const hasFrontmatter = (content: string) => splitFrontmatter(content).yaml !== null;

/**
 * A whole file read for validation, by `pathmode validate` and the checker on intentspec.org.
 *
 * js-yaml 4 reads YAML 1.2, which is what the format names (SPEC.md section 3) and what the GitHub
 * Action reads. gray-matter, which the product parsers use, brings js-yaml 3 and YAML 1.1: there
 * `id: 08` is text and here it is a number, so the same file passed one validator and failed another.
 *
 * `line` is the line in the file a YAML error points at, counted from 1.
 */
export function readDocument(content: string): NormalizeResult & { line?: number } {
    try {
        refuseOversizedFile(content);
    } catch (e) {
        return { ok: false, error: (e as Error).message };
    }
    let line: number | undefined;
    const result = normalizeIntentMd(content, yaml => {
        try {
            const data = load(yaml);
            refuseExpandingAliases(data);
            return data;
        } catch (e) {
            // The mark counts from 0 and leaves out the opening delimiter.
            if (e instanceof YAMLException && e.mark) line = e.mark.line + 2;
            throw e instanceof YAMLException ? new Error(e.reason) : e;
        }
    });
    return line === undefined ? result : { ...result, line };
}
