import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { AnnouncementService } from './announcement.service';

const HOUR = 60 * 60 * 1000;
const WS = 'ws-1';
const OTHER_WS = 'ws-2';
const admin = { id: 'admin-1' } as any;
const workspace = { id: WS } as any;

const doc = (text = 'Maintenance tonight') => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

let seq = 0;

function row(overrides: Record<string, any> = {}) {
  const now = Date.now();
  return {
    id: `a-${++seq}`,
    workspaceId: WS,
    type: 'info',
    color: 'blue',
    content: doc(),
    title: `Announcement ${seq}`,
    textContent: 'Maintenance tonight',
    isDismissible: false,
    audience: 'members',
    startsAt: new Date(now - HOUR),
    endsAt: null,
    archivedAt: null,
    creatorId: null,
    lastUpdatedById: null,
    createdAt: new Date(now - HOUR),
    updatedAt: new Date(now - HOUR),
    ...overrides,
  };
}

// Mirrors AnnouncementRepo's SQL filters over an in-memory table
function fakeRepo(rows: any[]) {
  return {
    rows,
    transaction: jest.fn((_ws: string, fn: (trx: any) => any) => fn({})),
    findById: jest.fn(async (id: string, ws: string) =>
      rows.find((r) => r.id === id && r.workspaceId === ws),
    ),
    findLive: jest.fn(async (ws: string, now: Date) =>
      rows.filter(
        (r) =>
          r.workspaceId === ws &&
          r.archivedAt === null &&
          (r.endsAt === null || r.endsAt > now),
      ),
    ),
    insert: jest.fn(async (values: any) => {
      const created = row(values);
      rows.push(created);
      return created;
    }),
    update: jest.fn(async (id: string, ws: string, values: any) => {
      const target = rows.find((r) => r.id === id && r.workspaceId === ws);
      Object.assign(target, values, { updatedAt: new Date() });
      return target;
    }),
    delete: jest.fn(async (id: string, ws: string) => {
      const index = rows.findIndex((r) => r.id === id && r.workspaceId === ws);
      if (index >= 0) rows.splice(index, 1);
    }),
  };
}

function build(rows: any[] = [], cloud = false) {
  const repo = fakeRepo(rows);
  const environment = { isCloud: () => cloud };
  const service = new AnnouncementService(repo as any, environment as any);
  return { service, repo };
}

function input(overrides: Record<string, any> = {}) {
  return {
    title: '  Maintenance  ',
    type: 'warning',
    color: 'yellow',
    content: doc(),
    isDismissible: true,
    audience: 'members',
    startsAt: null,
    endsAt: null,
    ...overrides,
  } as any;
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('AnnouncementService', () => {
  describe('create', () => {
    it('stores a normalized announcement starting now', async () => {
      const { service, repo } = build();
      const before = Date.now();

      const created = await service.create(input(), admin, workspace);

      expect(created).toMatchObject({
        title: 'Maintenance',
        type: 'warning',
        status: 'active',
        archivedAt: null,
        endsAt: null,
      });
      expect(new Date(created.startsAt).getTime()).toBeGreaterThanOrEqual(
        before,
      );
      expect(repo.rows[0]).toMatchObject({
        workspaceId: WS,
        creatorId: admin.id,
        textContent: 'Maintenance tonight',
      });
    });

    it('reports a future start as scheduled', async () => {
      const { service } = build();
      const created = await service.create(
        input({ startsAt: new Date(Date.now() + HOUR).toISOString() }),
        admin,
        workspace,
      );
      expect(created.status).toBe('scheduled');
    });

    it('refuses an end in the past or before the start', async () => {
      const { service } = build();
      await expect(
        service.create(
          input({ endsAt: new Date(Date.now() - 1000).toISOString() }),
          admin,
          workspace,
        ),
      ).rejects.toThrow('End time must be in the future');
      await expect(
        service.create(
          input({
            startsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
            endsAt: new Date(Date.now() + HOUR).toISOString(),
          }),
          admin,
          workspace,
        ),
      ).rejects.toThrow('End time must be after the start time');
    });

    it('asks for confirmation before taking over the current announcement', async () => {
      const current = row({ title: 'Policy' });
      const { service, repo } = build([current]);
      const startsAt = new Date(Date.now() + HOUR).toISOString();

      const error = await rejection(
        service.create(input({ startsAt }), admin, workspace),
      );

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({
        replaces: [{ id: current.id, title: 'Policy', at: startsAt }],
        replacedBy: [],
      });
      expect(repo.insert).not.toHaveBeenCalled();
      expect(current.endsAt).toBeNull();
    });

    it('with replace, ends the current one when the new one starts', async () => {
      const current = row();
      const { service } = build([current]);
      const startsAt = new Date(Date.now() + HOUR).toISOString();

      await service.create(
        input({ startsAt, replace: true }),
        admin,
        workspace,
      );

      expect(current.endsAt.toISOString()).toBe(startsAt);
    });

    it('with replace, ends the new one when a later one starts', async () => {
      const later = row({ startsAt: new Date(Date.now() + 2 * HOUR) });
      const { service } = build([later]);

      const error = await rejection(service.create(input(), admin, workspace));
      expect(error.getResponse()).toMatchObject({
        replaces: [],
        replacedBy: [{ id: later.id, at: later.startsAt.toISOString() }],
      });

      const created = await service.create(
        input({ replace: true }),
        admin,
        workspace,
      );
      expect(new Date(created.endsAt).getTime()).toBe(later.startsAt.getTime());
    });

    it('refuses two announcements starting at the same instant', async () => {
      const startsAt = new Date(Date.now() + HOUR);
      const existing = row({ startsAt, title: 'Holiday hours' });
      const { service } = build([existing]);

      const error = await rejection(
        service.create(
          input({ startsAt: startsAt.toISOString(), replace: true }),
          admin,
          workspace,
        ),
      );

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({
        conflict: {
          from: startsAt.toISOString(),
          to: null,
          announcements: [{ id: existing.id, title: 'Holiday hours' }],
        },
      });
    });

    it('ignores archived, expired and other-workspace announcements', async () => {
      const { service } = build([
        row({ archivedAt: new Date() }),
        row({ endsAt: new Date(Date.now() - 1000) }),
        row({ workspaceId: OTHER_WS }),
      ]);
      await expect(
        service.create(input(), admin, workspace),
      ).resolves.toMatchObject({ status: 'active' });
    });
  });

  describe('update', () => {
    it('keeps a stored end that has since passed', async () => {
      const endsAt = new Date(Date.now() - HOUR);
      const existing = row({
        startsAt: new Date(Date.now() - 2 * HOUR),
        endsAt,
      });
      const { service } = build([existing]);

      const updated = await service.update(
        {
          ...input({
            startsAt: existing.startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
          }),
          announcementId: existing.id,
        },
        admin,
        workspace,
      );

      expect(updated).toMatchObject({
        title: 'Maintenance',
        status: 'archived',
      });
    });

    it('does not count itself as an overlap', async () => {
      const existing = row();
      const { service } = build([existing]);
      await expect(
        service.update(
          {
            ...input({ startsAt: existing.startsAt.toISOString() }),
            announcementId: existing.id,
          },
          admin,
          workspace,
        ),
      ).resolves.toMatchObject({ id: existing.id, status: 'active' });
    });

    it('treats another workspace as not found', async () => {
      const foreign = row({ workspaceId: OTHER_WS });
      const { service, repo } = build([foreign]);
      await expect(
        service.update(
          { ...input(), announcementId: foreign.id },
          admin,
          workspace,
        ),
      ).rejects.toThrow(NotFoundException);
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  describe('archive, unarchive and delete', () => {
    it('archives and unarchives', async () => {
      const existing = row();
      const { service } = build([existing]);

      await expect(
        service.archive(existing.id, admin, WS),
      ).resolves.toMatchObject({ status: 'archived' });
      expect(existing.archivedAt).toBeInstanceOf(Date);

      await expect(
        service.unarchive(existing.id, admin, WS),
      ).resolves.toMatchObject({ status: 'active', archivedAt: null });
    });

    it('refuses to unarchive over a live announcement', async () => {
      const archived = row({ archivedAt: new Date() });
      const live = row({ title: 'Live' });
      const { service } = build([archived, live]);

      const error = await rejection(service.unarchive(archived.id, admin, WS));

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse().conflict.announcements).toEqual([
        { id: live.id, title: 'Live' },
      ]);
      expect(archived.archivedAt).not.toBeNull();
    });

    it('refuses to unarchive an ended announcement', async () => {
      const ended = row({
        archivedAt: new Date(),
        endsAt: new Date(Date.now() - 1000),
      });
      const { service } = build([ended]);
      await expect(service.unarchive(ended.id, admin, WS)).rejects.toThrow(
        BadRequestException,
      );
    });

    it.each(['archive', 'unarchive', 'delete'] as const)(
      '%s treats another workspace as not found',
      async (method) => {
        const foreign = row({ workspaceId: OTHER_WS, archivedAt: new Date() });
        const { service, repo } = build([foreign]);
        const call =
          method === 'delete'
            ? service.delete(foreign.id, WS)
            : service[method](foreign.id, admin, WS);
        await expect(call).rejects.toThrow(NotFoundException);
        expect(repo.update).not.toHaveBeenCalled();
        expect(repo.delete).not.toHaveBeenCalled();
      },
    );

    it('deletes', async () => {
      const existing = row({ archivedAt: new Date() });
      const { service, repo } = build([existing]);
      await service.delete(existing.id, WS);
      expect(repo.rows).toHaveLength(0);
    });
  });

  describe('getVisible', () => {
    const current = () => row({ id: 'current' });

    it('returns live announcements starting soon, without admin fields', async () => {
      const { service } = build([
        current(),
        row({ id: 'soon', startsAt: new Date(Date.now() + 5 * 60 * 1000) }),
        row({ id: 'later', startsAt: new Date(Date.now() + 2 * HOUR) }),
        row({ id: 'archived', archivedAt: new Date() }),
        row({ id: 'expired', endsAt: new Date(Date.now() - 1000) }),
        row({ id: 'foreign', workspaceId: OTHER_WS }),
      ]);

      const result = await service.getVisible(WS, false);

      expect(result.items.map((a) => a.id).sort()).toEqual(['current', 'soon']);
      expect(Object.keys(result.items[0]).sort()).toEqual(
        [
          'color',
          'content',
          'endsAt',
          'id',
          'isDismissible',
          'startsAt',
          'type',
        ].sort(),
      );
      expect(Date.parse(result.now)).not.toBeNaN();
    });

    it('public returns only audience "everyone"', async () => {
      const { service } = build([
        current(),
        row({ id: 'everyone', audience: 'everyone' }),
      ]);

      const members = await service.getVisible(WS, false);
      const publicItems = await service.getVisible(WS, true);

      expect(members.items.map((a) => a.id).sort()).toEqual([
        'current',
        'everyone',
      ]);
      expect(publicItems.items.map((a) => a.id)).toEqual(['everyone']);
    });

    it('public returns nothing on cloud', async () => {
      const { service, repo } = build([row({ audience: 'everyone' })], true);
      await expect(service.getVisible(WS, true)).resolves.toMatchObject({
        items: [],
      });
      expect(repo.findLive).not.toHaveBeenCalled();
    });
  });
});
