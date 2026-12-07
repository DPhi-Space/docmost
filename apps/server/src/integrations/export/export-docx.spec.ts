import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  CamelCasePlugin,
  CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import * as JSZip from 'jszip';
import { ExportController } from './export.controller';
import { ExportService } from './export.service';
import { PageAccessService } from '../../core/page/page-access/page-access.service';

jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (text: string) => text.toLowerCase().replace(/\s+/g, '-'),
}));

const WORKSPACE_ID = '019a4f3e-0000-7000-8000-000000000001';
const USER_ID = '019a4f3e-0000-7000-8000-000000000002';
const SPACE_ID = '019a4f3e-0000-7000-8000-000000000003';
const PAGE_ID = '019a4f3e-0000-7000-8000-000000000004';
const OTHER_PAGE_ID = '019a4f3e-0000-7000-8000-000000000005';
const IMAGE_ID = '019a4f3e-0000-7000-8000-000000000006';
const HIDDEN_IMAGE_ID = '019a4f3e-0000-7000-8000-000000000007';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=',
  'base64',
);

function image(id: string) {
  return {
    type: 'image',
    attrs: { src: `/api/files/${id}/pic.png`, attachmentId: id },
  };
}

const page = {
  id: PAGE_ID,
  slugId: 'slug',
  title: 'Quarterly Plan',
  spaceId: SPACE_ID,
  workspaceId: WORKSPACE_ID,
  parentPageId: null,
  deletedAt: null,
  content: {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'Body text here' }],
      },
      image(IMAGE_ID),
      image(HIDDEN_IMAGE_ID),
      { type: 'image', attrs: { src: 'https://example.com/x.png' } },
    ],
  },
};

// answers the attachments select with both images; the hidden one belongs to a
// page the user cannot open
const DEFAULT_ROWS = [
  {
    id: IMAGE_ID,
    file_name: 'pic.png',
    file_path: 'files/pic.png',
    file_size: PNG.length,
    page_id: PAGE_ID,
  },
  {
    id: HIDDEN_IMAGE_ID,
    file_name: 'pic.png',
    file_path: 'files/hidden.png',
    file_size: PNG.length,
    page_id: OTHER_PAGE_ID,
  },
];

function buildDb(rows: any[] = DEFAULT_ROWS) {
  const driver = new DummyDriver();
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => ({
        rows: query.sql.includes('from "attachments"') ? rows : [],
      }),
      streamQuery: async function* () {},
    }) as any;
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [new CamelCasePlugin()],
  });
}

function build(opts: {
  workspaceSettings?: any;
  spaceSettings?: any;
  canReadSpace?: boolean;
  canAccessPage?: boolean;
  foundPage?: any;
  attachmentRows?: any[];
}) {
  const storage = { read: jest.fn(async () => PNG) };
  const pageRepo = {
    findById: jest.fn(async () =>
      opts.foundPage === undefined ? page : opts.foundPage,
    ),
  };
  const exportService = new ExportService(
    pageRepo as any,
    {
      filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) =>
        pageIds.filter((id) => id === PAGE_ID),
    } as any,
    buildDb(opts.attachmentRows) as any,
    storage as any,
    {} as any,
    { getUrl: () => 'https://docs.example.com' } as any,
    {} as any,
    { findActiveNamesByIds: async () => [] } as any,
  );
  const pageAccessService = new PageAccessService(
    {
      canUserAccessPage: async () => opts.canAccessPage ?? true,
    } as any,
    {
      createForUser: async () => ({
        cannot: () => !(opts.canReadSpace ?? true),
      }),
    } as any,
    {
      findSettingsWithWorkspace: async () => ({
        workspaceSettings: opts.workspaceSettings ?? {},
        spaceSettings: opts.spaceSettings ?? {},
      }),
    } as any,
  );
  const audit = { log: jest.fn() };
  const controller = new ExportController(
    exportService,
    pageRepo as any,
    {} as any,
    pageAccessService,
    audit as any,
  );
  const res = { headers: jest.fn(), send: jest.fn() };
  const run = () =>
    controller.exportPageDocx(
      { pageId: PAGE_ID },
      { id: USER_ID, workspaceId: WORKSPACE_ID } as any,
      res as any,
    );
  return { run, res, storage, audit };
}

describe('POST /docx-export', () => {
  it('sends a Word document with the title, body and accessible images', async () => {
    const { run, res, storage, audit } = build({});

    await run();

    expect(res.headers).toHaveBeenCalledWith({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': 'attachment; filename="Quarterly%20Plan.docx"',
    });
    const zip = await JSZip.loadAsync(res.send.mock.calls[0][0]);
    const xml = await zip.file('word/document.xml').async('string');
    expect(xml).toContain('Quarterly Plan');
    expect(xml).toContain('Body text here');

    const media = Object.keys(zip.files).filter((f) =>
      /^word\/media\/.+\.png$/.test(f),
    );
    expect(media).toHaveLength(1);
    expect(storage.read).toHaveBeenCalledTimes(1);
    expect(storage.read).toHaveBeenCalledWith('files/pic.png');

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: PAGE_ID,
        metadata: expect.objectContaining({ format: 'docx' }),
      }),
    );
  });

  it('refuses when export is disabled for the workspace', async () => {
    const { run, res } = build({
      workspaceSettings: { export: { disabled: true } },
    });

    await expect(run()).rejects.toThrow('Export is disabled in this workspace');
    expect(res.send).not.toHaveBeenCalled();
  });

  it('refuses when export is disabled for the space', async () => {
    const { run, res } = build({
      spaceSettings: { export: { disabled: true } },
    });

    await expect(run()).rejects.toThrow('Export is disabled in this space');
    expect(res.send).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a member of the space', async () => {
    const { run, res } = build({ canReadSpace: false });

    await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('refuses a user a page restriction keeps out', async () => {
    const { run, res } = build({ canAccessPage: false });

    await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
    expect(res.send).not.toHaveBeenCalled();
  });

  it('reports a trashed page as not found', async () => {
    const { run } = build({ foundPage: { ...page, deletedAt: new Date() } });

    await expect(run()).rejects.toBeInstanceOf(NotFoundException);
  });

  it('exports the editor block types without failing', async () => {
    const p = (text: string) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    });
    const { run, res } = build({
      foundPage: {
        ...page,
        content: {
          type: 'doc',
          content: [
            {
              type: 'bulletList',
              content: [{ type: 'listItem', content: [p('bullet')] }],
            },
            {
              type: 'orderedList',
              content: [{ type: 'listItem', content: [p('numbered')] }],
            },
            {
              type: 'taskList',
              content: [
                {
                  type: 'taskItem',
                  attrs: { checked: true },
                  content: [p('task')],
                },
              ],
            },
            {
              type: 'codeBlock',
              attrs: { language: 'd2' },
              content: [{ type: 'text', text: 'a -> b' }],
            },
            {
              type: 'callout',
              attrs: { type: 'info' },
              content: [p('callout')],
            },
            { type: 'blockquote', content: [p('quote')] },
            { type: 'horizontalRule' },
            {
              type: 'table',
              content: [
                {
                  type: 'tableRow',
                  content: [
                    { type: 'tableHeader', content: [p('head')] },
                    { type: 'tableCell', content: [p('cell')] },
                  ],
                },
              ],
            },
            {
              type: 'details',
              content: [
                {
                  type: 'detailsSummary',
                  content: [{ type: 'text', text: 'summary' }],
                },
                { type: 'detailsContent', content: [p('hidden')] },
              ],
            },
          ],
        },
      },
    });

    await run();

    const zip = await JSZip.loadAsync(res.send.mock.calls[0][0]);
    const xml = await zip.file('word/document.xml').async('string');
    for (const text of [
      'bullet',
      'numbered',
      'task',
      'a -&gt; b',
      'callout',
      'quote',
      'head',
      'cell',
      'summary',
      'hidden',
    ]) {
      expect(xml).toContain(text);
    }
  });

  describe('image budget', () => {
    const MB = 1024 * 1024;
    const idFor = (n: number) =>
      `019a4f3e-0000-7000-8000-${String(100 + n).padStart(12, '0')}`;
    const row = (id: string, fileSize: number) => ({
      id,
      file_name: 'pic.png',
      file_path: `files/${id}.png`,
      file_size: String(fileSize),
      page_id: PAGE_ID,
    });
    const withImages = (ids: string[]) => ({
      ...page,
      content: { type: 'doc', content: ids.map(image) },
    });
    const embeddedImages = async (res: any) => {
      const zip = await JSZip.loadAsync(res.send.mock.calls[0][0]);
      const xml = await zip.file('word/document.xml').async('string');
      return (xml.match(/r:embed=/g) ?? []).length;
    };

    it('reads an attachment used several times only once', async () => {
      const { run, res, storage } = build({
        foundPage: withImages([IMAGE_ID, IMAGE_ID, IMAGE_ID]),
      });

      await run();

      expect(storage.read).toHaveBeenCalledTimes(1);
      expect(await embeddedImages(res)).toBe(3);
    });

    it('skips an oversized image without reading it', async () => {
      const big = idFor(1);
      const { run, res, storage } = build({
        foundPage: withImages([big, IMAGE_ID]),
        attachmentRows: [row(big, 11 * MB), row(IMAGE_ID, PNG.length)],
      });

      await run();

      expect(storage.read).toHaveBeenCalledTimes(1);
      expect(storage.read).toHaveBeenCalledWith(`files/${IMAGE_ID}.png`);
      expect(await embeddedImages(res)).toBe(1);
    });

    it('stops embedding once the total budget is spent', async () => {
      const ids = [1, 2, 3, 4, 5, 6].map(idFor);
      const { run, res, storage } = build({
        foundPage: withImages(ids),
        attachmentRows: ids.map((id) => row(id, 9 * MB)),
      });

      await run();

      expect(storage.read).toHaveBeenCalledTimes(5);
      expect(storage.read).not.toHaveBeenCalledWith(`files/${ids[5]}.png`);
      expect(await embeddedImages(res)).toBe(5);
    });

    it('embeds the attachment a shared src names', async () => {
      const other = idFor(7);
      const { run, storage } = build({
        foundPage: {
          ...page,
          content: {
            type: 'doc',
            content: [
              image(IMAGE_ID),
              {
                type: 'image',
                attrs: {
                  src: `/api/files/${IMAGE_ID}/pic.png`,
                  attachmentId: other,
                },
              },
            ],
          },
        },
        attachmentRows: [row(IMAGE_ID, PNG.length), row(other, PNG.length)],
      });

      await run();

      expect(storage.read).toHaveBeenCalledTimes(1);
      expect(storage.read).toHaveBeenCalledWith(`files/${IMAGE_ID}.png`);
    });
  });
});
