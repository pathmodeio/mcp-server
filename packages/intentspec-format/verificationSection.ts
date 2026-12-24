import { isLabel, itemsOf } from './normalize';

export type VerificationKind = 'fastest' | 'manual' | 'shipped-signal' | 'regression-guard' | 'test';

export interface VerificationCheck {
    kind: VerificationKind;
    description: string;
    status?: 'unknown' | 'passing' | 'failing';
    verifies?: string;
}

/** What a frontmatter object or an older record can hold. A section is read into `checks` alone. */
export interface VerificationSection {
    checks?: VerificationCheck[];
    manualChecks?: string[];
    unitTests?: string[];
    e2eTests?: string[];
}

/** Canonical kind labels written by `VERIFICATION_KIND_LABELS` in intent-compiler.ts. */
const LABEL_TO_KIND: Readonly<Record<string, VerificationKind>> = {
    'fastest check': 'fastest',
    'shipped signal': 'shipped-signal',
    'regression guard': 'regression-guard',
    'manual check': 'manual',
    'automated test': 'test',
};

/** Labels from older intent.md files. */
const TEST_LABEL = /^(?:e2e|unit) tests?$/;

/** The kind of the checks under a label, in lower case. `ours`: a label some version of the writer used. */
export function kindUnderLabel(label: string): { kind: VerificationKind; ours: boolean } {
    if (Object.hasOwn(LABEL_TO_KIND, label)) return { kind: LABEL_TO_KIND[label], ours: true };
    return { kind: TEST_LABEL.test(label) ? 'test' : 'manual', ours: TEST_LABEL.test(label) || label === '' || label === 'manual checks' };
}

/** Inverse of `renderCheckLine()`: `description (verifies: X) [passing]`. */
function parseCheckLine(text: string): Omit<VerificationCheck, 'kind'> {
    let description = text.trim();
    const check: Partial<VerificationCheck> = {};

    const status = description.match(/\[(unknown|passing|failing)\]$/i);
    if (status) {
        check.status = status[1].toLowerCase() as VerificationCheck['status'];
        description = description.slice(0, status.index).trim();
    }

    if (description.endsWith(')')) {
        // Its value holds no `)`, so it starts after the one before last.
        const from = description.lastIndexOf(')', description.length - 2) + 1;
        const open = description.slice(from).search(/\(verifies:/i);
        if (open !== -1) {
            const value = description.slice(from + open + '(verifies:'.length, -1).trim();
            if (value) check.verifies = value;
            description = description.slice(0, from + open).trim();
        }
    }
    return { ...check, description };
}

/** The text of a label line, without its marks and its colon, which may stand inside the bold text. */
const labelText = (line: string) => line.trim().replace(/:$/, '').trim().slice(2, -2).trim().replace(/:$/, '').trim().toLowerCase();

/**
 * The checks in a Verification section, in document order. Labels are optional (SPEC.md section 5), so
 * an item under none, or under the author's own such as `**Smoke test**`, is a manual check rather than
 * nothing, and its text is kept as written: only a canonical label promises the `(verifies: X) [passing]`
 * form.
 *
 * Shared by the MCP server's parser and the browser's. While each had its own copy, a flat section
 * earned 6/6 from one and 5/6 from the other.
 */
export function verificationOf(lines: readonly string[]): VerificationSection {
    const groups: { label: string; lines: string[] }[] = [{ label: '', lines: [] }];
    for (const line of lines) {
        if (isLabel(line)) groups.push({ label: labelText(line), lines: [] });
        else groups[groups.length - 1].lines.push(line);
    }
    const checks = groups.flatMap(({ label, lines: grouped }) => itemsOf(grouped, true).map((item): VerificationCheck => {
        const kind = Object.hasOwn(LABEL_TO_KIND, label) ? LABEL_TO_KIND[label] : undefined;
        if (!kind) return { kind: kindUnderLabel(label).kind, description: item };
        const check = parseCheckLine(item);
        return { kind, ...(check.description ? check : { description: item }) };
    }));
    return checks.length ? { checks } : {};
}

export function hasVerificationContent(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const v = value as VerificationSection;
    return !!(v.checks?.length || v.e2eTests?.length || v.unitTests?.length || v.manualChecks?.length);
}
