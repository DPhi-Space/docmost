import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Announcement, User, Workspace } from '@docmost/db/types/entity.types';
import { KyselyTransaction } from '@docmost/db/types/kysely.types';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { AnnouncementRepo } from './announcement.repo';
import {
  CreateAnnouncementDto,
  ListAnnouncementsDto,
  UpdateAnnouncementDto,
} from './dto/announcement.dto';
import {
  getAnnouncementStatus,
  getConflictSpan,
  isLive,
  isVisibleSoon,
  normalizeAnnouncementContent,
  normalizeAnnouncementTitle,
  toWindow,
  Window,
  windowsOverlap,
} from './announcement.utils';

const ONLY_ONE_MESSAGE = 'Only one announcement can show at a time';

/**
 * At most one announcement shows at a time. A later start takes over from an
 * earlier one only when the admin confirms (`replace`), which ends the earlier
 * one at the later one's start. Two live announcements starting at the same
 * instant, or an unarchive that overlaps, are refused outright.
 */
@Injectable()
export class AnnouncementService {
  constructor(
    private readonly announcementRepo: AnnouncementRepo,
    private readonly environmentService: EnvironmentService,
  ) {}

  async list(workspaceId: string, dto: ListAnnouncementsDto) {
    const now = new Date();
    const result = await this.announcementRepo.list(
      workspaceId,
      {
        status: dto.status ?? 'active',
        query: dto.query,
        limit: dto.limit,
        cursor: dto.cursor,
        beforeCursor: dto.beforeCursor,
      },
      now,
    );
    return {
      ...result,
      items: result.items.map((a) => toAnnouncement(a, now.getTime())),
    };
  }

  async getVisible(workspaceId: string, publicOnly: boolean) {
    const now = new Date();
    // Cloud shows announcements to logged-in users only
    if (publicOnly && this.environmentService.isCloud()) {
      return { now: now.toISOString(), items: [] };
    }
    const live = await this.announcementRepo.findLive(workspaceId, now);
    return {
      now: now.toISOString(),
      items: live
        .filter((a) => isVisibleSoon(a, now.getTime(), publicOnly))
        .map(toBanner),
    };
  }

  async create(dto: CreateAnnouncementDto, user: User, workspace: Workspace) {
    const values = this.normalizeInput(dto, null);
    return this.announcementRepo.transaction(workspace.id, async (trx) => {
      const window = await this.resolveOverlaps(
        workspace.id,
        null,
        values,
        dto.replace === true,
        user,
        trx,
      );
      const created = await this.announcementRepo.insert(
        {
          ...values,
          endsAt: window.end === null ? null : new Date(window.end),
          workspaceId: workspace.id,
          creatorId: user.id,
          lastUpdatedById: user.id,
        },
        trx,
      );
      return toAnnouncement(created, Date.now());
    });
  }

  async update(dto: UpdateAnnouncementDto, user: User, workspace: Workspace) {
    return this.announcementRepo.transaction(workspace.id, async (trx) => {
      const existing = await this.findOrThrow(
        dto.announcementId,
        workspace.id,
        trx,
      );
      const values = this.normalizeInput(dto, existing);
      const now = Date.now();
      let endsAt = values.endsAt;
      if (isLive({ archivedAt: existing.archivedAt, endsAt }, now)) {
        const window = await this.resolveOverlaps(
          workspace.id,
          existing.id,
          values,
          dto.replace === true,
          user,
          trx,
        );
        endsAt = window.end === null ? null : new Date(window.end);
      }
      const updated = await this.announcementRepo.update(
        existing.id,
        workspace.id,
        { ...values, endsAt, lastUpdatedById: user.id },
        trx,
      );
      return toAnnouncement(updated, Date.now());
    });
  }

  async archive(announcementId: string, user: User, workspaceId: string) {
    return this.announcementRepo.transaction(workspaceId, async (trx) => {
      const existing = await this.findOrThrow(announcementId, workspaceId, trx);
      if (existing.archivedAt) {
        return toAnnouncement(existing, Date.now());
      }
      const updated = await this.announcementRepo.update(
        existing.id,
        workspaceId,
        { archivedAt: new Date(), lastUpdatedById: user.id },
        trx,
      );
      return toAnnouncement(updated, Date.now());
    });
  }

  async unarchive(announcementId: string, user: User, workspaceId: string) {
    return this.announcementRepo.transaction(workspaceId, async (trx) => {
      const existing = await this.findOrThrow(announcementId, workspaceId, trx);
      const now = Date.now();
      if (!existing.archivedAt) {
        return toAnnouncement(existing, now);
      }
      if (existing.endsAt && existing.endsAt.getTime() <= now) {
        throw new BadRequestException(
          'This announcement has ended; set a later end time first',
        );
      }
      const window = toWindow(existing);
      const clashes = (
        await this.announcementRepo.findLive(workspaceId, new Date(now), trx)
      ).filter(
        (a) => a.id !== existing.id && windowsOverlap(window, toWindow(a)),
      );
      if (clashes.length > 0) {
        throw limitConflict(window, clashes);
      }
      const updated = await this.announcementRepo.update(
        existing.id,
        workspaceId,
        { archivedAt: null, lastUpdatedById: user.id },
        trx,
      );
      return toAnnouncement(updated, Date.now());
    });
  }

  async delete(announcementId: string, workspaceId: string): Promise<void> {
    await this.findOrThrow(announcementId, workspaceId);
    await this.announcementRepo.delete(announcementId, workspaceId);
  }

  private async findOrThrow(
    id: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<Announcement> {
    const announcement = await this.announcementRepo.findById(
      id,
      workspaceId,
      trx,
    );
    if (!announcement) {
      throw new NotFoundException('Announcement not found');
    }
    return announcement;
  }

  private normalizeInput(
    dto: CreateAnnouncementDto,
    existing: Announcement | null,
  ) {
    const now = Date.now();
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : new Date(now);
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (endsAt) {
      // An end left as stored may already have passed
      const endChanged =
        !existing?.endsAt || existing.endsAt.getTime() !== endsAt.getTime();
      if (endChanged && endsAt.getTime() <= now) {
        throw new BadRequestException('End time must be in the future');
      }
      if (endsAt.getTime() <= startsAt.getTime()) {
        throw new BadRequestException('End time must be after the start time');
      }
    }
    const { content, textContent } = normalizeAnnouncementContent(dto.content);
    return {
      title: normalizeAnnouncementTitle(dto.title),
      type: dto.type,
      color: dto.color,
      content,
      textContent,
      isDismissible: dto.isDismissible,
      audience: dto.audience,
      startsAt,
      endsAt,
    };
  }

  /**
   * Checks the window against every other live announcement. With `replace`,
   * ends the one showing at this start and returns this window cut at the next
   * start; without it, throws the takeovers for the admin to confirm.
   */
  private async resolveOverlaps(
    workspaceId: string,
    selfId: string | null,
    values: { startsAt: Date; endsAt: Date | null },
    replace: boolean,
    user: User,
    trx: KyselyTransaction,
  ): Promise<Window> {
    const window: Window = {
      start: values.startsAt.getTime(),
      end: values.endsAt ? values.endsAt.getTime() : null,
    };
    const clashes = (
      await this.announcementRepo.findLive(workspaceId, new Date(), trx)
    ).filter((a) => a.id !== selfId && windowsOverlap(window, toWindow(a)));
    if (clashes.length === 0) {
      return window;
    }

    const sameStart = clashes.filter(
      (a) => a.startsAt.getTime() === window.start,
    );
    if (sameStart.length > 0) {
      throw limitConflict(window, sameStart);
    }

    const replaces = clashes.filter((a) => a.startsAt.getTime() < window.start);
    const [replacedBy] = clashes
      .filter((a) => a.startsAt.getTime() > window.start)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());

    if (!replace) {
      const at = new Date(window.start).toISOString();
      throw new ConflictException({
        message: 'This replaces another announcement',
        replaces: replaces.map((a) => ({ id: a.id, title: a.title, at })),
        replacedBy: replacedBy
          ? [
              {
                id: replacedBy.id,
                title: replacedBy.title,
                at: replacedBy.startsAt.toISOString(),
              },
            ]
          : [],
      });
    }

    for (const a of replaces) {
      await this.announcementRepo.update(
        a.id,
        workspaceId,
        { endsAt: new Date(window.start), lastUpdatedById: user.id },
        trx,
      );
    }
    return replacedBy
      ? { start: window.start, end: replacedBy.startsAt.getTime() }
      : window;
  }
}

function limitConflict(
  window: Window,
  clashes: Announcement[],
): ConflictException {
  return new ConflictException({
    message: ONLY_ONE_MESSAGE,
    conflict: {
      ...getConflictSpan(window, clashes),
      announcements: clashes.map((a) => ({ id: a.id, title: a.title })),
    },
  });
}

function toBanner(a: Announcement) {
  return {
    id: a.id,
    type: a.type,
    color: a.color,
    content: a.content,
    isDismissible: a.isDismissible,
    startsAt: a.startsAt,
    endsAt: a.endsAt,
  };
}

function toAnnouncement(a: Announcement, now: number) {
  return {
    ...toBanner(a),
    title: a.title,
    audience: a.audience,
    archivedAt: a.archivedAt,
    status: getAnnouncementStatus(a, now),
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}
