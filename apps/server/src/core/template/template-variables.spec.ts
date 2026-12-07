import { BadRequestException } from '@nestjs/common';
import {
  MAX_FILLED_CHARS,
  MAX_FILLED_NODES,
  substituteTemplateVariables,
} from './template-variables';

const ID = {
  project: '11111111-1111-4111-8111-111111111111',
  status: '22222222-2222-4222-8222-222222222222',
  summary: '33333333-3333-4333-8333-333333333333',
  repeat: '44444444-4444-4444-8444-444444444444',
};

const variable = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {},
  marks?: any[],
) => ({
  type: 'templateVariable',
  attrs: { id, name, fieldType: 'text', options: [], ...extra },
  ...(marks && { marks }),
});

const paragraph = (...content: any[]) => ({ type: 'paragraph', content });
const doc = (...content: any[]) => ({ type: 'doc', content });

describe('substituteTemplateVariables', () => {
  it('replaces a text variable keeping its marks', () => {
    const bold = [{ type: 'bold' }];
    const result = substituteTemplateVariables(
      doc(paragraph({ type: 'text', text: 'For ' }, variable(ID.project, 'Project', {}, bold))),
      { [ID.project]: 'Atlas' },
    );
    expect(result).toEqual(
      doc(paragraph({ type: 'text', text: 'For ' }, { type: 'text', text: 'Atlas', marks: bold })),
    );
  });

  it('fills every occurrence of a name from the first occurrence id', () => {
    const result = substituteTemplateVariables(
      doc(
        paragraph(variable(ID.project, 'Project')),
        { type: 'blockquote', content: [paragraph(variable(ID.repeat, ' project '))] },
      ),
      { [ID.project]: 'Atlas', [ID.repeat]: 'ignored' },
    );
    expect(JSON.stringify(result)).not.toContain('ignored');
    expect(result.content[1].content[0].content).toEqual([
      { type: 'text', text: 'Atlas' },
    ]);
  });

  it('accepts a select value from its options and refuses others', () => {
    const content = doc(
      paragraph(variable(ID.status, 'Status', { fieldType: 'select', options: ['Draft', 'Ready'] })),
    );
    expect(
      substituteTemplateVariables(content, { [ID.status]: 'Ready' }).content[0].content,
    ).toEqual([{ type: 'text', text: 'Ready' }]);
    expect(() =>
      substituteTemplateVariables(content, { [ID.status]: 'Bogus' }),
    ).toThrow(BadRequestException);
  });

  it('turns multiline values into hard breaks, without empty text nodes', () => {
    const italic = [{ type: 'italic' }];
    const result = substituteTemplateVariables(
      doc(paragraph(variable(ID.summary, 'Summary', { fieldType: 'multiline' }, italic))),
      { [ID.summary]: 'one\r\n\nthree' },
    );
    expect(result.content[0].content).toEqual([
      { type: 'text', text: 'one', marks: italic },
      { type: 'hardBreak' },
      { type: 'hardBreak' },
      { type: 'text', text: 'three', marks: italic },
    ]);
  });

  it('joins lines of a single-line value', () => {
    const result = substituteTemplateVariables(
      doc(paragraph(variable(ID.project, 'Project'))),
      { [ID.project]: 'a\nb' },
    );
    expect(result.content[0].content).toEqual([{ type: 'text', text: 'a b' }]);
  });

  it.each([undefined, null, {}, { [ID.project]: '' }, { [ID.project]: '  ' }])(
    'leaves the variable name when the value is missing or blank (%p)',
    (values) => {
      const result = substituteTemplateVariables(
        doc(paragraph(variable(ID.project, 'Project'))),
        values,
      );
      expect(result.content[0].content).toEqual([{ type: 'text', text: 'Project' }]);
    },
  );

  it('ignores values for unknown ids', () => {
    const result = substituteTemplateVariables(
      doc(paragraph(variable(ID.project, 'Project'))),
      { '99999999-9999-4999-8999-999999999999': 'x', __proto__: 'y' },
    );
    expect(result.content[0].content).toEqual([{ type: 'text', text: 'Project' }]);
  });

  it.each([
    ['a non-string value', { [ID.project]: 5 }],
    ['an array', ['Atlas']],
    ['a string', 'Atlas'],
  ])('refuses %s', (_label, values) => {
    expect(() =>
      substituteTemplateVariables(doc(paragraph(variable(ID.project, 'Project'))), values),
    ).toThrow(BadRequestException);
  });

  it.each([
    ['a missing id', { name: 'Project', fieldType: 'text', options: [] }],
    ['an unknown field type', { id: ID.project, name: 'Project', fieldType: 'date', options: [] }],
    ['a select without options', { id: ID.project, name: 'Project', fieldType: 'select', options: [] }],
  ])('refuses an invalid variable node (%s)', (_label, attrs) => {
    expect(() =>
      substituteTemplateVariables(doc(paragraph({ type: 'templateVariable', attrs })), {}),
    ).toThrow('Invalid template variable');
  });

  it('refuses one id used under two names', () => {
    expect(() =>
      substituteTemplateVariables(
        doc(paragraph(variable(ID.project, 'Project'), variable(ID.project, 'Other'))),
        {},
      ),
    ).toThrow('Conflicting template variable names');
  });

  it('caps the inserted text across repeated variables', () => {
    const value = 'x'.repeat(MAX_FILLED_CHARS / 2 + 1);
    expect(() =>
      substituteTemplateVariables(
        doc(paragraph(variable(ID.project, 'Project'), variable(ID.repeat, 'Project'))),
        { [ID.project]: value },
      ),
    ).toThrow('The filled template is too large');
  });

  it('caps the nodes inserted for multiline values', () => {
    const content = doc(
      paragraph(variable(ID.summary, 'Summary', { fieldType: 'multiline' })),
    );
    // one text node followed by n - 1 hard breaks
    const nodes = (n: number) => 'x' + '\n'.repeat(n - 1);
    expect(
      substituteTemplateVariables(content, {
        [ID.summary]: nodes(MAX_FILLED_NODES),
      }).content[0].content,
    ).toHaveLength(MAX_FILLED_NODES);
    expect(() =>
      substituteTemplateVariables(content, {
        [ID.summary]: nodes(MAX_FILLED_NODES + 1),
      }),
    ).toThrow(
      'The filled template is too large. Shorten the variable values and try again.',
    );
  });

  it('returns content without variables unchanged and does not mutate its input', () => {
    const plain = doc(paragraph({ type: 'text', text: 'hi' }));
    expect(substituteTemplateVariables(plain, { [ID.project]: 'x' })).toBe(plain);

    const content = doc(paragraph(variable(ID.project, 'Project')));
    const before = JSON.stringify(content);
    substituteTemplateVariables(content, { [ID.project]: 'Atlas' });
    expect(JSON.stringify(content)).toBe(before);
    expect(substituteTemplateVariables(null, {})).toBeNull();
  });
});
