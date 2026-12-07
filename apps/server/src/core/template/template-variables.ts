import { BadRequestException } from '@nestjs/common';
import type { JSONContent } from '@tiptap/core';
import {
  getTemplateVariables,
  templateVariableNameKey,
  type TemplateVariable,
} from '@docmost/editor-ext';

// Characters inserted across all variable nodes; a repeated variable counts once per node.
export const MAX_FILLED_CHARS = 1_000_000;
// Nodes inserted for filled values; each line of a multiline value adds a hardBreak.
export const MAX_FILLED_NODES = 10_000;

const TOO_LARGE =
  'The filled template is too large. Shorten the variable values and try again.';

/**
 * Replaces every `templateVariable` node with text. `values` is keyed by the id
 * of the variable's first occurrence (what `getTemplateVariables` returns, and
 * what the client form sends). A missing or blank value leaves the variable's
 * name as text; values for unknown ids are ignored.
 */
export function substituteTemplateVariables(
  content: JSONContent | null | undefined,
  values?: unknown,
): JSONContent | null | undefined {
  if (
    values != null &&
    (typeof values !== 'object' ||
      Array.isArray(values) ||
      Object.values(values).some((value) => typeof value !== 'string'))
  ) {
    throw new BadRequestException('Invalid template variable values');
  }
  if (!content) return content;

  let fields: TemplateVariable[];
  try {
    fields = getTemplateVariables(content);
  } catch (err) {
    throw new BadRequestException((err as Error).message);
  }
  if (!fields.length) return content;

  const byName = new Map(
    fields.map((field) => [templateVariableNameKey(field.name), field]),
  );
  const given = (values ?? {}) as Record<string, string>;
  let filled = 0;
  let filledNodes = 0;

  const fill = (node: JSONContent): JSONContent[] => {
    const field = byName.get(templateVariableNameKey(node.attrs.name));
    const raw = Object.prototype.hasOwnProperty.call(given, field.id)
      ? given[field.id]
      : '';

    if (!raw.trim()) {
      return [text(node.attrs.name, node.marks)];
    }
    if (field.fieldType === 'select' && !field.options.includes(raw)) {
      throw new BadRequestException('Invalid template variable');
    }

    filled += raw.length;
    if (filled > MAX_FILLED_CHARS) {
      throw new BadRequestException(TOO_LARGE);
    }

    const lines = raw.split(/\r\n|\r|\n/);
    const inserted =
      field.fieldType !== 'multiline'
        ? [text(lines.join(' '), node.marks)]
        : lines.flatMap((line, i) => [
            ...(i > 0 ? [{ type: 'hardBreak' }] : []),
            ...(line ? [text(line, node.marks)] : []),
          ]);
    filledNodes += inserted.length;
    if (filledNodes > MAX_FILLED_NODES) {
      throw new BadRequestException(TOO_LARGE);
    }
    return inserted;
  };

  const visit = (node: JSONContent): JSONContent[] => {
    if (node?.type === 'templateVariable') return fill(node);
    if (!Array.isArray(node?.content)) return [node];
    return [{ ...node, content: node.content.flatMap(visit) }];
  };

  return visit(content)[0];
}

function text(value: string, marks?: JSONContent['marks']): JSONContent {
  return marks?.length
    ? { type: 'text', text: value, marks }
    : { type: 'text', text: value };
}
