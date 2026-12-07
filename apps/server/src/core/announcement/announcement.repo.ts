import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { dbOrTx } from '@docmost/db/utils';
import {
  Announcement,
  InsertableAnnouncement,
  UpdatableAnnouncement,
} from '@docmost/db/types/entity.types';
import { executeWithCursorPagination } from '@docmost/db/pagination/cursor-pagination';
import { AnnouncementListStatus } from './announcement.utils';

const FIELDS: Array<keyof Announcement> = [
  'id',
  'workspaceId',
  'type',
  'color',
  'content',
  'title',
  'textContent',
  'isDismissible',
  'audience',
  'startsAt',
  'endsAt',
  'archivedAt',
  'creatorId',
  'lastUpdatedById',
  'createdAt',
  'updatedAt',
];

@Injectable()
export class AnnouncementRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  // Serializes the overlap check and the write per workspace
  async transaction<T>(
    workspaceId: string,
    fn: (trx: KyselyTransaction) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('announcements'), hashtext(${workspaceId}))`.execute(
        trx,
      );
      return fn(trx);
    });
  }

  async findById(
    id: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<Announcement | undefined> {
    return dbOrTx(this.db, trx)
      .selectFrom('announcements')
      .select(FIELDS)
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst() as Promise<Announcement | undefined>;
  }

  // Not archived and not ended
  async findLive(
    workspaceId: string,
    now: Date,
    trx?: KyselyTransaction,
  ): Promise<Announcement[]> {
    return dbOrTx(this.db, trx)
      .selectFrom('announcements')
      .select(FIELDS)
      .where('workspaceId', '=', workspaceId)
      .where('archivedAt', 'is', null)
      .where((eb) => eb.or([eb('endsAt', 'is', null), eb('endsAt', '>', now)]))
      .orderBy('startsAt', 'desc')
      .execute() as Promise<Announcement[]>;
  }

  async insert(
    values: InsertableAnnouncement,
    trx?: KyselyTransaction,
  ): Promise<Announcement> {
    return dbOrTx(this.db, trx)
      .insertInto('announcements')
      .values(values)
      .returning(FIELDS)
      .executeTakeFirst() as Promise<Announcement>;
  }

  async update(
    id: string,
    workspaceId: string,
    values: UpdatableAnnouncement,
    trx?: KyselyTransaction,
  ): Promise<Announcement> {
    return dbOrTx(this.db, trx)
      .updateTable('announcements')
      .set({ ...values, updatedAt: new Date() })
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .returning(FIELDS)
      .executeTakeFirst() as Promise<Announcement>;
  }

  async delete(id: string, workspaceId: string): Promise<void> {
    await this.db
      .deleteFrom('announcements')
      .where('id', '=', id)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async list(
    workspaceId: string,
    opts: {
      status: AnnouncementListStatus;
      query?: string;
      limit: number;
      cursor?: string;
      beforeCursor?: string;
    },
    now: Date,
  ) {
    let query = this.db
      .selectFrom('announcements')
      .select(FIELDS)
      .where('workspaceId', '=', workspaceId);

    if (opts.status === 'active') {
      query = query
        .where('archivedAt', 'is', null)
        .where((eb) =>
          eb.or([eb('endsAt', 'is', null), eb('endsAt', '>', now)]),
        );
    } else if (opts.status === 'archived') {
      query = query.where((eb) =>
        eb.or([eb('archivedAt', 'is not', null), eb('endsAt', '<=', now)]),
      );
    }

    if (opts.query) {
      const pattern = `%${opts.query}%`;
      query = query.where((eb) =>
        eb(sql`f_unaccent(title)`, 'ilike', sql`f_unaccent(${pattern})`).or(
          sql`f_unaccent(text_content)`,
          'ilike',
          sql`f_unaccent(${pattern})`,
        ),
      );
    }

    return executeWithCursorPagination(query, {
      perPage: opts.limit,
      cursor: opts.cursor,
      beforeCursor: opts.beforeCursor,
      fields: [
        { expression: 'startsAt', direction: 'desc' },
        { expression: 'id', direction: 'desc' },
      ],
      parseCursor: (cursor) => ({
        startsAt: new Date(cursor.startsAt),
        id: cursor.id,
      }),
    });
  }
}
