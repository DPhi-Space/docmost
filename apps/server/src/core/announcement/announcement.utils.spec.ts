import {
  isSafeAnnouncementHref,
  normalizeAnnouncementContent,
} from './announcement.utils';

const paragraph = (content?: unknown[]) => ({
  type: 'doc',
  content: [content ? { type: 'paragraph', content } : { type: 'paragraph' }],
});

describe('isSafeAnnouncementHref', () => {
  it.each([
    'https://example.com',
    'http://example.com/a?b=c',
    'mailto:it@example.com',
    '/s/space/p/page',
    '/api/files/x/y.pdf',
  ])('accepts %p', (href) => {
    expect(isSafeAnnouncementHref(href)).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    ' JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.com',
    '/\\evil.com',
    '/\t/evil.com',
    'relative/path',
    42,
  ])('refuses %p', (href) => {
    expect(isSafeAnnouncementHref(href)).toBe(false);
  });
});

describe('normalizeAnnouncementContent', () => {
  it('keeps text, the four marks and only the link href', () => {
    const { content, textContent } = normalizeAnnouncementContent(
      paragraph([
        { type: 'text', text: 'Read ', marks: [{ type: 'bold' }] },
        {
          type: 'text',
          text: 'the policy',
          marks: [
            {
              type: 'link',
              attrs: {
                href: 'https://example.com',
                target: '_blank',
                class: 'x',
              },
            },
            { type: 'underline' },
          ],
        },
        { type: 'text', text: '.', extra: 1 },
      ]),
    );

    expect(textContent).toBe('Read the policy.');
    expect(content).toEqual(
      paragraph([
        { type: 'text', text: 'Read ', marks: [{ type: 'bold' }] },
        {
          type: 'text',
          text: 'the policy',
          marks: [
            { type: 'link', attrs: { href: 'https://example.com' } },
            { type: 'underline' },
          ],
        },
        { type: 'text', text: '.' },
      ]),
    );
  });

  it('keeps only the first mark of each type', () => {
    const { content } = normalizeAnnouncementContent(
      paragraph([
        {
          type: 'text',
          text: 'x',
          marks: [
            { type: 'link', attrs: { href: 'https://a.example' } },
            { type: 'bold' },
            { type: 'bold' },
            { type: 'link', attrs: { href: 'https://b.example' } },
          ],
        },
      ]),
    );

    expect(content).toEqual(
      paragraph([
        {
          type: 'text',
          text: 'x',
          marks: [
            { type: 'link', attrs: { href: 'https://a.example' } },
            { type: 'bold' },
          ],
        },
      ]),
    );
  });

  it('refuses an unsafe link', () => {
    expect(() =>
      normalizeAnnouncementContent(
        paragraph([
          {
            type: 'text',
            text: 'x',
            marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
          },
        ]),
      ),
    ).toThrow('Unsupported link in announcement message');
  });

  it.each([
    ['an empty message', paragraph()],
    ['whitespace only', paragraph([{ type: 'text', text: '   ' }])],
    [
      'a message over 500 characters',
      paragraph([{ type: 'text', text: 'x'.repeat(501) }]),
    ],
    [
      'two paragraphs',
      { type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] },
    ],
    ['a heading', { type: 'doc', content: [{ type: 'heading' }] }],
    ['a non-text node', paragraph([{ type: 'image', attrs: { src: 'x' } }])],
    [
      'an unknown mark',
      paragraph([{ type: 'text', text: 'x', marks: [{ type: 'code' }] }]),
    ],
    ['a NUL character', paragraph([{ type: 'text', text: 'a\u0000b' }])],
    ['a lone surrogate', paragraph([{ type: 'text', text: 'a\ud800b' }])],
    ['not a document', 'hello'],
  ])('refuses %s', (_label, raw) => {
    expect(() => normalizeAnnouncementContent(raw)).toThrow();
  });
});
