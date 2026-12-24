/** @vitest-environment node */
import { describe, expect, it } from 'vitest';
import schema from '../cli/src/schema.json';
import { INTENT_MD_FRONTMATTER_KEYS } from './serializeIntentMd';
import { INTENTSPEC_FIELDS, unknownFieldWarnings } from './unknownFields';

const warn = (...fields: string[]) => unknownFieldWarnings(Object.fromEntries(fields.map(f => [f, 1])));

describe('unknownFieldWarnings', () => {
    it('lists exactly the fields the published schema defines', () => {
        expect([...INTENTSPEC_FIELDS].sort()).toEqual(Object.keys(schema.properties).sort());
    });

    it('never warns about a field the schema defines or our own writer emits', () => {
        expect(warn(...INTENTSPEC_FIELDS, ...INTENT_MD_FRONTMATTER_KEYS, 'title')).toEqual([]);
    });

    it.each([
        ['edgecases', 'edgeCases'], ['edge_cases', 'edgeCases'], ['outcome', 'outcomes'],
        ['contraints', 'constraints'], ['verfication', 'verification'], ['Scope', 'scope'],
    ])('suggests the field %s was meant to be', (typo, field) => {
        expect(warn(typo)).toEqual([`Unknown field "${typo}". Did you mean "${field}"?`]);
    });

    it.each(['x-team', 'owner', 'priority', 'ids'])('warns about %s without guessing', field => {
        expect(warn(field)).toEqual([`Unknown field "${field}". IntentSpec does not define it, so other tools may ignore it.`]);
    });
});
