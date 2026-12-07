import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { MaxBodyDepth } from '../../../common/decorators/max-body-depth.decorator';
import {
  ANNOUNCEMENT_AUDIENCES,
  ANNOUNCEMENT_COLORS,
  ANNOUNCEMENT_LIST_STATUSES,
  ANNOUNCEMENT_TYPES,
  AnnouncementListStatus,
} from '../announcement.utils';

export class AnnouncementIdDto {
  @IsUUID()
  announcementId: string;
}

export class ListAnnouncementsDto extends PaginationOptions {
  @IsOptional()
  @IsIn(ANNOUNCEMENT_LIST_STATUSES)
  status?: AnnouncementListStatus;
}

// The message's text marks sit nine containers deep
@MaxBodyDepth(10)
export class CreateAnnouncementDto {
  @IsString()
  title: string;

  @IsIn(ANNOUNCEMENT_TYPES)
  type: string;

  @IsIn(ANNOUNCEMENT_COLORS)
  color: string;

  // Shape is checked by normalizeAnnouncementContent
  @IsObject()
  content: Record<string, unknown>;

  @IsBoolean()
  isDismissible: boolean;

  @IsIn(ANNOUNCEMENT_AUDIENCES)
  audience: string;

  // Null means now
  @IsOptional()
  @IsDateString()
  startsAt: string | null;

  // Null means no end
  @IsOptional()
  @IsDateString()
  endsAt: string | null;

  // Confirms archiving the announcements this one overlaps
  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}

export class UpdateAnnouncementDto extends CreateAnnouncementDto {
  @IsUUID()
  announcementId: string;
}
