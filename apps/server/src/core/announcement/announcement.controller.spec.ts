import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import WorkspaceAbilityFactory from '../casl/abilities/workspace-ability.factory';
import { AnnouncementController } from './announcement.controller';

const workspace = { id: 'ws-1' } as any;
const member = { id: 'u-member', role: 'member' } as any;
const admin = { id: 'u-admin', role: 'admin' } as any;
const owner = { id: 'u-owner', role: 'owner' } as any;
const id = { announcementId: '0193b0b6-0000-7000-8000-000000000000' };

function build() {
  const service = {
    list: jest.fn().mockResolvedValue({ items: [] }),
    getVisible: jest.fn().mockResolvedValue({ now: 'x', items: [] }),
    create: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
    archive: jest.fn().mockResolvedValue({}),
    unarchive: jest.fn().mockResolvedValue({}),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new AnnouncementController(
    service as any,
    new WorkspaceAbilityFactory(),
  );
  return { controller, service };
}

const adminRoutes = (c: AnnouncementController, user: any) => [
  () => c.list({} as any, user, workspace),
  () => c.create({} as any, user, workspace),
  () => c.update({} as any, user, workspace),
  () => c.archive(id, user, workspace),
  () => c.unarchive(id, user, workspace),
  () => c.delete(id, user, workspace),
];

describe('AnnouncementController', () => {
  it('refuses every admin route to a member', async () => {
    const { controller, service } = build();
    for (const call of adminRoutes(controller, member)) {
      await expect(call()).rejects.toThrow(ForbiddenException);
    }
    for (const fn of [
      'list',
      'create',
      'update',
      'archive',
      'unarchive',
      'delete',
    ]) {
      expect((service as any)[fn]).not.toHaveBeenCalled();
    }
  });

  it.each([admin, owner])('allows admin routes to $role', async (user) => {
    const { controller } = build();
    for (const call of adminRoutes(controller, user)) {
      await expect(call()).resolves.not.toThrow();
    }
  });

  it('serves members the full banner set and the public route only "everyone"', async () => {
    const { controller, service } = build();
    await controller.visible(workspace);
    await controller.public(workspace);
    expect(service.getVisible).toHaveBeenNthCalledWith(1, 'ws-1', false);
    expect(service.getVisible).toHaveBeenNthCalledWith(2, 'ws-1', true);
  });

  it('marks only the public route as unauthenticated', () => {
    const reflector = new Reflector();
    const proto = AnnouncementController.prototype;
    expect(reflector.get(IS_PUBLIC_KEY, proto.public)).toBe(true);
    for (const handler of [
      proto.visible,
      proto.list,
      proto.create,
      proto.update,
      proto.archive,
      proto.unarchive,
      proto.delete,
    ]) {
      expect(reflector.get(IS_PUBLIC_KEY, handler)).toBeUndefined();
    }
  });
});
