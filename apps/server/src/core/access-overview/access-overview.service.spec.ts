import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AccessOverviewService } from './access-overview.service';
import WorkspaceAbilityFactory from '../casl/abilities/workspace-ability.factory';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';

describe('AccessOverviewService', () => {
  const workspace = { id: 'ws-1' } as any;
  const admin = { id: 'admin', role: 'admin', workspaceId: 'ws-1' } as any;
  const owner = { id: 'owner', role: 'owner', workspaceId: 'ws-1' } as any;
  const member = { id: 'member', role: 'member', workspaceId: 'ws-1' } as any;
  const meta = {
    limit: 20,
    hasNextPage: true,
    hasPrevPage: false,
    nextCursor: 'next',
    prevCursor: null,
  };
  const page = (query?: string, cursor?: string) =>
    Object.assign(new PaginationOptions(), { limit: 20, query, cursor });

  function build() {
    const userRepo = {
      findById: jest.fn(async (id: string, workspaceId: string) =>
        id === 'target' && workspaceId === 'ws-1' ? { id } : undefined,
      ),
    };
    const groupRepo = {
      findById: jest.fn(async (id: string, workspaceId: string) =>
        id === 'group-1' && workspaceId === 'ws-1'
          ? { id, memberCount: '4' }
          : undefined,
      ),
      countUserGroups: jest.fn(async () => '2'),
      getUserGroupsPaginated: jest.fn(async () => ({
        items: [
          {
            id: 'g1',
            name: 'Eng',
            isDefault: false,
            memberCount: '3',
            spaceCount: '5',
          },
        ],
        meta,
      })),
    };
    const spaceMemberRepo = {
      countUserSpaces: jest.fn(async () => '7'),
      countGroupSpaces: jest.fn(async () => '1'),
      getUserSpaceAccessPaginated: jest.fn(async () => ({
        items: [
          {
            id: 's1',
            name: 'Docs',
            slug: 'docs',
            logo: null,
            archivedAt: null,
            isPersonal: false,
            roles: ['reader', 'admin', 'writer'],
            isDirect: true,
            groups: [{ id: 'g1', name: 'Eng' }],
          },
          {
            id: 's2',
            name: 'Sam',
            slug: 'sam',
            logo: null,
            archivedAt: null,
            isPersonal: true,
            roles: ['writer'],
            isDirect: false,
            groups: [{ id: 'g2', name: 'Ops' }],
          },
        ],
        meta,
      })),
      getGroupSpacesPaginated: jest.fn(async () => ({
        items: [{ id: 's1', name: 'Docs', role: 'writer' }],
        meta,
      })),
    };
    const service = new AccessOverviewService(
      userRepo as any,
      groupRepo as any,
      spaceMemberRepo as any,
      new WorkspaceAbilityFactory(),
    );
    return { service, userRepo, groupRepo, spaceMemberRepo };
  }

  describe('authorization', () => {
    const calls: Array<[string, (s: AccessOverviewService, u: any) => any]> = [
      ['user summary', (s, u) => s.getUserSummary(u, workspace, 'target')],
      [
        'user spaces',
        (s, u) => s.getUserSpaces(u, workspace, 'target', page()),
      ],
      [
        'user groups',
        (s, u) => s.getUserGroups(u, workspace, 'target', page()),
      ],
      ['group summary', (s, u) => s.getGroupSummary(u, workspace, 'group-1')],
      [
        'group spaces',
        (s, u) => s.getGroupSpaces(u, workspace, 'group-1', page()),
      ],
    ];

    it.each(calls)('%s: forbids a workspace member', async (_n, call) => {
      const { service, userRepo, groupRepo } = build();
      await expect(call(service, member)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(userRepo.findById).not.toHaveBeenCalled();
      expect(groupRepo.findById).not.toHaveBeenCalled();
    });

    it.each(calls)('%s: allows admin and owner', async (_n, call) => {
      const { service } = build();
      await expect(call(service, admin)).resolves.toBeDefined();
      await expect(call(service, owner)).resolves.toBeDefined();
    });
  });

  describe('target lookup', () => {
    it('reports a user outside the caller workspace as not found', async () => {
      const { service, userRepo, spaceMemberRepo } = build();
      await expect(
        service.getUserSpaces(admin, workspace, 'other-ws-user', page()),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.getUserSummary(admin, workspace, 'other-ws-user'),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.getUserGroups(admin, workspace, 'other-ws-user', page()),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(userRepo.findById).toHaveBeenCalledWith('other-ws-user', 'ws-1');
      expect(
        spaceMemberRepo.getUserSpaceAccessPaginated,
      ).not.toHaveBeenCalled();
    });

    it('reports a group outside the caller workspace as not found', async () => {
      const { service, groupRepo, spaceMemberRepo } = build();
      await expect(
        service.getGroupSpaces(admin, workspace, 'other-ws-group', page()),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.getGroupSummary(admin, workspace, 'other-ws-group'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(groupRepo.findById).toHaveBeenCalledWith(
        'other-ws-group',
        'ws-1',
        expect.anything(),
      );
      expect(spaceMemberRepo.getGroupSpacesPaginated).not.toHaveBeenCalled();
    });
  });

  it('summarises a user with numeric counts', async () => {
    const { service } = build();
    await expect(
      service.getUserSummary(admin, workspace, 'target'),
    ).resolves.toEqual({ spaceCount: 7, groupCount: 2 });
  });

  it('reports the highest role and the direct/group routes per space', async () => {
    const { service, spaceMemberRepo } = build();
    const pagination = page('do', 'cursor-1');

    const result = await service.getUserSpaces(
      admin,
      workspace,
      'target',
      pagination,
    );

    expect(spaceMemberRepo.getUserSpaceAccessPaginated).toHaveBeenCalledWith(
      'target',
      'ws-1',
      pagination,
    );
    expect(result.meta).toEqual(meta);
    expect(result.items).toEqual([
      {
        id: 's1',
        name: 'Docs',
        slug: 'docs',
        logo: null,
        archivedAt: null,
        isPersonal: false,
        role: 'admin',
        isDirect: true,
        groups: [{ id: 'g1', name: 'Eng' }],
      },
      {
        id: 's2',
        name: 'Sam',
        slug: 'sam',
        logo: null,
        archivedAt: null,
        isPersonal: true,
        role: 'writer',
        isDirect: false,
        groups: [{ id: 'g2', name: 'Ops' }],
      },
    ]);
  });

  it('lists a user groups with numeric counts and passes pagination through', async () => {
    const { service, groupRepo } = build();
    const pagination = page('en');

    const result = await service.getUserGroups(
      admin,
      workspace,
      'target',
      pagination,
    );

    expect(groupRepo.getUserGroupsPaginated).toHaveBeenCalledWith(
      'target',
      'ws-1',
      pagination,
    );
    expect(result).toEqual({
      items: [
        {
          id: 'g1',
          name: 'Eng',
          isDefault: false,
          memberCount: 3,
          spaceCount: 5,
        },
      ],
      meta,
    });
  });

  it('summarises a group, counting deactivated members like the admin views', async () => {
    const { service, groupRepo } = build();
    await expect(
      service.getGroupSummary(admin, workspace, 'group-1'),
    ).resolves.toEqual({ spaceCount: 1, memberCount: 4 });
    expect(groupRepo.findById).toHaveBeenCalledWith('group-1', 'ws-1', {
      includeMemberCount: true,
      adminView: true,
    });
  });

  it('lists a group spaces with pagination passed through', async () => {
    const { service, spaceMemberRepo } = build();
    const pagination = page('do', 'c');
    const result = await service.getGroupSpaces(
      admin,
      workspace,
      'group-1',
      pagination,
    );
    expect(spaceMemberRepo.getGroupSpacesPaginated).toHaveBeenCalledWith(
      'group-1',
      'ws-1',
      pagination,
    );
    expect(result.items).toEqual([{ id: 's1', name: 'Docs', role: 'writer' }]);
  });
});
