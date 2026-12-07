import { BadRequestException, ConflictException } from '@nestjs/common';
import { TemplateService } from './template.service';

jest.mock('../../page/services/page.service', () => ({ PageService: class {} }));
jest.mock('../../attachment/services/attachment.service', () => ({
  AttachmentService: class {},
}));

const TEMPLATE_FILE = '0195f9d2-7d3e-7b1a-9c3f-000000000001';
const OLD_REVISION = '0195f9d2-7d3e-7b1a-9c3f-000000000002';
const FOREIGN_FILE = '0195f9d2-7d3e-7b1a-9c3f-000000000003';
const VAR_ID = '11111111-1111-4111-8111-111111111111';
const UPDATED_AT = new Date('2026-12-01T10:00:00.123Z');

const image = (id: string) => ({
  type: 'image',
  attrs: { src: `/api/files/${id}/a.png`, attachmentId: id },
});

const template = (content: any) =>
  ({
    id: 'tpl-1',
    title: 'Brief',
    icon: null,
    spaceId: 'space-1',
    updatedAt: UPDATED_AT,
    content,
  }) as any;

const content = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        {
          type: 'templateVariable',
          attrs: { id: VAR_ID, name: 'Project', fieldType: 'text', options: [] },
        },
      ],
    },
    image(TEMPLATE_FILE),
    image(FOREIGN_FILE),
  ],
};

describe('TemplateService', () => {
  const templateRepo = {};
  const spaceMemberRepo = { getUserSpaceIds: jest.fn(async () => ['space-1']) };
  const pageService = {
    create: jest.fn(
      async (..._args: any[]): Promise<any> => ({ id: 'page-new', spaceId: 'space-1' }),
    ),
  };
  const attachmentRepo = {
    findByTemplateId: jest.fn(async () => [
      { id: TEMPLATE_FILE, filePath: `ws/files/${TEMPLATE_FILE}/a.png` },
      { id: OLD_REVISION, filePath: `ws/files/${OLD_REVISION}/a.png` },
    ]),
  };
  const attachmentService = { copyAttachmentsToPage: jest.fn() };
  const queue = { add: jest.fn() };
  const findTemplates = jest.fn();
  let service: TemplateService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TemplateService(
      { findTemplates, deleteTemplate: jest.fn() } as any,
      spaceMemberRepo as any,
      pageService as any,
      attachmentRepo as any,
      attachmentService as any,
      queue as any,
    );
  });

  describe('apply', () => {
    const page = { id: 'page-1', spaceId: 'space-1' };

    it('fills variables and copies the referenced template files under new ids', async () => {
      const result = await service.apply('user-1', template(content), page, {
        templateId: 'tpl-1',
        pageId: 'page-1',
        variableValues: { [VAR_ID]: 'Atlas' },
        templateUpdatedAt: UPDATED_AT.toISOString(),
      });

      const [attachments, idMap, target, userId] =
        attachmentService.copyAttachmentsToPage.mock.calls[0];
      expect(attachments.map((a: any) => a.id)).toEqual([TEMPLATE_FILE]);
      expect(target).toBe(page);
      expect(userId).toBe('user-1');

      const newId = idMap.get(TEMPLATE_FILE);
      expect(newId).toBeDefined();
      expect(newId).not.toBe(TEMPLATE_FILE);
      expect((result.content as any).content).toEqual([
        { type: 'paragraph', content: [{ type: 'text', text: 'Atlas' }] },
        image(newId),
        // not this template's file: left as it is
        image(FOREIGN_FILE),
      ]);
      expect(JSON.stringify(content)).toContain('templateVariable');
    });

    it('refuses a stale template revision with 409', async () => {
      await expect(
        service.apply('user-1', template(content), page, {
          templateId: 'tpl-1',
          pageId: 'page-1',
          templateUpdatedAt: '2026-12-01T10:00:00.122Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(attachmentService.copyAttachmentsToPage).not.toHaveBeenCalled();
    });

    it('refuses invalid values before copying anything', async () => {
      await expect(
        service.apply('user-1', template(content), page, {
          templateId: 'tpl-1',
          pageId: 'page-1',
          variableValues: { [VAR_ID]: 1 } as any,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(attachmentService.copyAttachmentsToPage).not.toHaveBeenCalled();
    });

    it('skips the file lookup when the content shows no files', async () => {
      const plain = { type: 'doc', content: [{ type: 'paragraph' }] };
      const result = await service.apply('user-1', template(plain), page, {
        templateId: 'tpl-1',
        pageId: 'page-1',
      });
      expect(result.content).toEqual(plain);
      expect(attachmentRepo.findByTemplateId).not.toHaveBeenCalled();
    });
  });

  describe('use', () => {
    it('creates the page from filled, remapped content, then copies files to it', async () => {
      const page = await service.use('user-1', 'ws', template(content), {
        templateId: 'tpl-1',
        spaceId: 'space-1',
        parentPageId: 'parent-1',
        variableValues: { [VAR_ID]: 'Atlas' },
      });

      expect(page).toEqual({ id: 'page-new', spaceId: 'space-1' });
      const [, idMap, target] =
        attachmentService.copyAttachmentsToPage.mock.calls[0];
      expect(target).toBe(page);
      const dto = pageService.create.mock.calls[0][2];
      expect(dto).toEqual(
        expect.objectContaining({
          title: 'Brief',
          spaceId: 'space-1',
          parentPageId: 'parent-1',
          format: 'json',
        }),
      );
      expect(dto.content.content[0].content).toEqual([
        { type: 'text', text: 'Atlas' },
      ]);
      expect(dto.content.content[1].attrs.attachmentId).toBe(
        idMap.get(TEMPLATE_FILE),
      );
    });

    it('creates an empty page from a template without content', async () => {
      await service.use('user-1', 'ws', template(null), {
        templateId: 'tpl-1',
        spaceId: 'space-1',
      });
      expect(pageService.create.mock.calls[0][2].content).toBeUndefined();
      expect(attachmentService.copyAttachmentsToPage).toHaveBeenCalledWith(
        [],
        new Map(),
        expect.anything(),
        'user-1',
      );
    });
  });

  it('queues deletion of the template files on delete', async () => {
    await service.delete('ws', 'tpl-1');
    expect(queue.add).toHaveBeenCalledWith(
      'delete-template-attachments',
      { templateId: 'tpl-1' },
      expect.any(Object),
    );
  });

  describe('list', () => {
    it('leaves out archived spaces except the current one when unfiltered', async () => {
      await service.list('user-1', 'ws', { currentSpaceId: 'space-9' } as any);
      expect(spaceMemberRepo.getUserSpaceIds).toHaveBeenCalledWith('user-1', {
        excludeArchived: true,
        keepArchivedSpaceId: 'space-9',
      });
    });

    it('keeps an explicitly filtered space even when archived', async () => {
      await service.list('user-1', 'ws', { spaceId: 'space-1' } as any);
      expect(spaceMemberRepo.getUserSpaceIds).toHaveBeenCalledWith(
        'user-1',
        undefined,
      );
    });
  });
});
