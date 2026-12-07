import {
  IsDateString,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';

export class TemplateIdDto {
  @IsUUID()
  templateId: string;
}

export class ListTemplatesDto extends PaginationOptions {
  // Optional space filter. When omitted, the repo returns global templates plus
  // templates in every space the caller can access.
  @IsOptional()
  @IsUUID()
  spaceId?: string;

  // Without a space filter, templates of archived spaces are left out except
  // this one (the space the picker was opened from).
  @IsOptional()
  @IsUUID()
  currentSpaceId?: string;
}

export class CreateTemplateDto {
  @IsString()
  title: string;

  // Omitted / undefined => workspace-global template (admin only).
  @IsOptional()
  @IsUUID()
  spaceId?: string;
}

export class UpdateTemplateDto {
  @IsUUID()
  templateId: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  icon?: string;

  // Prosemirror JSON document. Kept as an opaque object (matches CreatePageDto).
  @IsOptional()
  content?: any;

  // `null` moves the template to workspace-global scope (admin only); a uuid
  // scopes it to that space. `@IsOptional()` treats null/undefined as "missing"
  // so `@IsUUID()` only runs for a real space id.
  @IsOptional()
  @IsUUID()
  spaceId?: string | null;
}

class FillTemplateDto {
  @IsUUID()
  templateId: string;

  // Keyed by variable id; value types are checked by substituteTemplateVariables.
  @IsOptional()
  @IsObject()
  variableValues?: Record<string, string>;

  // The revision the user filled in; a newer template is refused with 409.
  @IsOptional()
  @IsDateString()
  templateUpdatedAt?: string;
}

export class UseTemplateDto extends FillTemplateDto {
  @IsUUID()
  spaceId: string;

  @IsOptional()
  @IsUUID()
  parentPageId?: string;
}

export class ApplyTemplateDto extends FillTemplateDto {
  @IsUUID()
  pageId: string;
}
