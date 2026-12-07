import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { TemplateAccessService } from './template-access.service';
import WorkspaceAbilityFactory from '../../casl/abilities/workspace-ability.factory';
import SpaceAbilityFactory from '../../casl/abilities/space-ability.factory';
import { SpaceRole, UserRole } from '../../../common/helpers/types/permission';

const SPACE = 'space-1';
const OTHER_SPACE = 'space-2';

describe('TemplateAccessService', () => {
  // userId -> spaceId -> role
  let roles: Record<string, Record<string, SpaceRole>>;
  const spaceMemberRepo = {
    getUserSpaceRoles: jest.fn(async (userId: string, spaceId: string) => {
      const role = roles[userId]?.[spaceId];
      return role ? [{ userId, role }] : undefined;
    }),
    getUserRolesForSpaces: jest.fn(async (userId: string, spaceIds: string[]) =>
      spaceIds
        .filter((spaceId) => roles[userId]?.[spaceId])
        .map((spaceId) => ({ spaceId, role: roles[userId][spaceId] })),
    ),
  };
  const templateRepo = { findById: jest.fn() };
  const service = new TemplateAccessService(
    templateRepo as any,
    spaceMemberRepo as any,
    new SpaceAbilityFactory(spaceMemberRepo as any),
    new WorkspaceAbilityFactory(),
  );

  const admin = { id: 'admin', role: UserRole.ADMIN } as any;
  const writer = { id: 'writer', role: UserRole.MEMBER } as any;
  const reader = { id: 'reader', role: UserRole.MEMBER } as any;
  const outsider = { id: 'outsider', role: UserRole.MEMBER } as any;
  const workspace = (allowMemberTemplates: boolean) =>
    ({ id: 'ws', settings: { templates: { allowMemberTemplates } } }) as any;

  beforeEach(() => {
    jest.clearAllMocks();
    roles = {
      admin: { [SPACE]: SpaceRole.READER },
      writer: { [SPACE]: SpaceRole.WRITER, [OTHER_SPACE]: SpaceRole.ADMIN },
      reader: { [SPACE]: SpaceRole.READER },
    };
  });

  // [label, user, spaceId, allowMemberTemplates, expected canEdit]
  const matrix: Array<[string, any, string | null, boolean, boolean]> = [
    ['admin', admin, null, false, true],
    ['writer', writer, null, true, false],
    ['admin (space reader)', admin, SPACE, false, false],
    ['writer', writer, SPACE, false, false],
    ['writer', writer, SPACE, true, true],
    ['reader', reader, SPACE, true, false],
    ['outsider', outsider, SPACE, true, false],
  ];

  describe.each(matrix)('%s on %s, members allowed=%s', (_l, user, spaceId, allow, canEdit) => {
    it(`authorizeWrite ${canEdit ? 'allows' : 'refuses'}`, async () => {
      const result = service.authorizeWrite(spaceId, user, workspace(allow));
      if (canEdit) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toBeInstanceOf(ForbiddenException);
    });

    it(`withPermissions reports canEdit=${canEdit}`, async () => {
      const [result] = await service.withPermissions(
        [{ id: 't', spaceId }],
        user,
        workspace(allow),
      );
      expect(result).toEqual({ id: 't', spaceId, permissions: { canEdit } });
    });
  });

  it('computes a list with one membership query', async () => {
    const result = await service.withPermissions(
      [
        { id: 'a', spaceId: SPACE },
        { id: 'b', spaceId: OTHER_SPACE },
        { id: 'c', spaceId: SPACE },
        { id: 'd', spaceId: null },
      ],
      writer,
      workspace(true),
    );
    expect(result.map((t) => t.permissions.canEdit)).toEqual([true, true, true, false]);
    expect(spaceMemberRepo.getUserRolesForSpaces).toHaveBeenCalledTimes(1);
    expect(spaceMemberRepo.getUserRolesForSpaces).toHaveBeenCalledWith('writer', [
      SPACE,
      OTHER_SPACE,
    ]);
    expect(spaceMemberRepo.getUserSpaceRoles).not.toHaveBeenCalled();
  });

  describe('findEditableTemplate', () => {
    it('answers 404 for a template outside the workspace', async () => {
      templateRepo.findById.mockResolvedValue(undefined);
      await expect(
        service.findEditableTemplate('t', admin, workspace(true)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(templateRepo.findById).toHaveBeenCalledWith('t', 'ws');
    });

    it('returns a template the user may write', async () => {
      const template = { id: 't', spaceId: SPACE };
      templateRepo.findById.mockResolvedValue(template);
      await expect(
        service.findEditableTemplate('t', writer, workspace(true)),
      ).resolves.toBe(template);
      await expect(
        service.findEditableTemplate('t', writer, workspace(false)),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('authorizeRead', () => {
    it('lets every member read a global template', async () => {
      await expect(
        service.authorizeRead({ spaceId: null } as any, outsider),
      ).resolves.toBeUndefined();
    });

    it('requires membership of the template space', async () => {
      await expect(
        service.authorizeRead({ spaceId: SPACE } as any, reader),
      ).resolves.toBeUndefined();
      await expect(
        service.authorizeRead({ spaceId: SPACE } as any, outsider),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
