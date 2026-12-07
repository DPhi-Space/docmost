import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TemplateController } from './template.controller';

jest.mock('./services/template.service', () => ({ TemplateService: class {} }));

const USER = { id: 'user-1' } as any;
const WORKSPACE = { id: 'ws' } as any;
const TEMPLATE = { id: 'tpl-1', spaceId: 'space-1', content: null };

describe('TemplateController', () => {
  const templateService = {
    apply: jest.fn(async () => ({ id: 'tpl-1', content: {} })),
    use: jest.fn(async () => ({ id: 'page-new' })),
  };
  const templateRepo = { findById: jest.fn(async () => TEMPLATE) };
  const spaceAbility = {
    createForUser: jest.fn(async () => ({ cannot: () => false })),
  };
  const templateAccess = {
    authorizeRead: jest.fn(),
    withPermissions: jest.fn(async (templates) =>
      templates.map((t) => ({ ...t, permissions: { canEdit: true } })),
    ),
  };
  const pageRepo = { findById: jest.fn() };
  const pageAccessService = { validateCanEdit: jest.fn() };
  const controller = new TemplateController(
    templateService as any,
    templateRepo as any,
    spaceAbility as any,
    templateAccess as any,
    pageRepo as any,
    pageAccessService as any,
  );

  const page = { id: 'page-1', spaceId: 'space-1', workspaceId: 'ws' };

  beforeEach(() => {
    jest.clearAllMocks();
    pageRepo.findById.mockResolvedValue(page);
    pageAccessService.validateCanEdit.mockResolvedValue({});
  });

  describe('apply', () => {
    const apply = () =>
      controller.apply({ templateId: 'tpl-1', pageId: 'page-1' }, USER, WORKSPACE);

    it('checks template read and page edit before applying', async () => {
      await apply();
      expect(templateAccess.authorizeRead).toHaveBeenCalledWith(TEMPLATE, USER);
      expect(pageAccessService.validateCanEdit).toHaveBeenCalledWith(page, USER);
      expect(templateService.apply).toHaveBeenCalledWith(
        'user-1',
        TEMPLATE,
        page,
        expect.objectContaining({ pageId: 'page-1' }),
      );
    });

    // validateCanEdit folds in read-only space roles, page restrictions and the page lock.
    it('refuses a page the user cannot edit', async () => {
      pageAccessService.validateCanEdit.mockRejectedValue(new ForbiddenException());
      await expect(apply()).rejects.toBeInstanceOf(ForbiddenException);
      expect(templateService.apply).not.toHaveBeenCalled();
    });

    it.each([
      ['missing', undefined],
      ['in another workspace', { ...page, workspaceId: 'other' }],
      ['in the trash', { ...page, deletedAt: new Date() }],
    ])('answers 404 for a page %s', async (_label, found) => {
      pageRepo.findById.mockResolvedValue(found);
      await expect(apply()).rejects.toBeInstanceOf(NotFoundException);
      expect(pageAccessService.validateCanEdit).not.toHaveBeenCalled();
      expect(templateService.apply).not.toHaveBeenCalled();
    });

    it('refuses a template the user cannot read', async () => {
      templateAccess.authorizeRead.mockRejectedValueOnce(new ForbiddenException());
      await expect(apply()).rejects.toBeInstanceOf(ForbiddenException);
      expect(templateService.apply).not.toHaveBeenCalled();
    });

    it('answers 404 for a template outside the workspace', async () => {
      templateRepo.findById.mockResolvedValueOnce(undefined);
      await expect(apply()).rejects.toBeInstanceOf(NotFoundException);
      expect(templateRepo.findById).toHaveBeenCalledWith('tpl-1', 'ws', {
        includeContent: true,
      });
    });
  });

  describe('use', () => {
    const use = (parentPageId?: string) =>
      controller.use(
        { templateId: 'tpl-1', spaceId: 'space-1', parentPageId },
        USER,
        WORKSPACE,
      );

    it('requires space-level Create at the space root', async () => {
      await use();
      expect(spaceAbility.createForUser).toHaveBeenCalledWith(USER, 'space-1');
      expect(pageAccessService.validateCanEdit).not.toHaveBeenCalled();
      expect(templateService.use).toHaveBeenCalled();
    });

    it('requires edit on the parent page under a parent', async () => {
      pageAccessService.validateCanEdit.mockRejectedValue(new ForbiddenException());
      await expect(use('page-1')).rejects.toBeInstanceOf(ForbiddenException);
      expect(pageAccessService.validateCanEdit).toHaveBeenCalledWith(page, USER);
      expect(templateService.use).not.toHaveBeenCalled();
    });

    it('answers 404 for a parent in another space', async () => {
      pageRepo.findById.mockResolvedValue({ ...page, spaceId: 'space-2' });
      await expect(use('page-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(templateService.use).not.toHaveBeenCalled();
    });
  });

  it('adds permissions to info', async () => {
    await expect(
      controller.info({ templateId: 'tpl-1' }, USER, WORKSPACE),
    ).resolves.toEqual({ ...TEMPLATE, permissions: { canEdit: true } });
  });
});
