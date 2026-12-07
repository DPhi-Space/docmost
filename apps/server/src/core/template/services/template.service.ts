import { ConflictException, Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { v7 as uuid7 } from 'uuid';
import { TemplateRepo } from '@docmost/db/repos/template/template.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { PageService } from '../../page/services/page.service';
import { AttachmentService } from '../../attachment/services/attachment.service';
import {
  Attachment,
  Page,
  Template,
  UpdatableTemplate,
} from '@docmost/db/types/entity.types';
import { jsonToText } from 'src/collaboration/collaboration.util';
import {
  getAttachmentIds,
  replaceAttachmentIds,
} from '../../../common/helpers/prosemirror/utils';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import {
  ApplyTemplateDto,
  CreateTemplateDto,
  ListTemplatesDto,
  UpdateTemplateDto,
  UseTemplateDto,
} from '../dto/template.dto';
import { substituteTemplateVariables } from '../template-variables';

type FilledTemplate = {
  content: any;
  attachments: Attachment[];
  idMap: Map<string, string>;
};

@Injectable()
export class TemplateService {
  constructor(
    private readonly templateRepo: TemplateRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
    private readonly pageService: PageService,
    private readonly attachmentRepo: AttachmentRepo,
    private readonly attachmentService: AttachmentService,
    @InjectQueue(QueueName.ATTACHMENT_QUEUE) private attachmentQueue: Queue,
  ) {}

  async list(userId: string, workspaceId: string, dto: ListTemplatesDto) {
    // Spaces the user belongs to (directly or via a group). The repo ORs these
    // with global (spaceId = null) templates and applies the optional filter.
    const accessibleSpaceIds = await this.spaceMemberRepo.getUserSpaceIds(
      userId,
      dto.spaceId
        ? undefined
        : { excludeArchived: true, keepArchivedSpaceId: dto.currentSpaceId },
    );

    return this.templateRepo.findTemplates(
      workspaceId,
      accessibleSpaceIds,
      dto,
      { spaceId: dto.spaceId },
    );
  }

  async create(
    userId: string,
    workspaceId: string,
    dto: CreateTemplateDto,
  ): Promise<Template> {
    const { id } = await this.templateRepo.insertTemplate({
      title: dto.title,
      spaceId: dto.spaceId ?? null,
      workspaceId,
      creatorId: userId,
      lastUpdatedById: userId,
    });

    return this.templateRepo.findById(id, workspaceId, {
      includeContent: true,
    });
  }

  async update(
    userId: string,
    workspaceId: string,
    dto: UpdateTemplateDto,
  ): Promise<Template> {
    const updatable: UpdatableTemplate = {
      lastUpdatedById: userId,
    };

    if (dto.title !== undefined) {
      updatable.title = dto.title;
    }
    if (dto.icon !== undefined) {
      updatable.icon = dto.icon;
    }
    if (dto.spaceId !== undefined) {
      // null => move to workspace-global scope.
      updatable.spaceId = dto.spaceId ?? null;
    }
    if (dto.content !== undefined) {
      updatable.content = dto.content;
      // Feed the tsv trigger so full-text search stays in sync with content.
      updatable.textContent = jsonToText(dto.content);
    }

    await this.templateRepo.updateTemplate(updatable, dto.templateId, workspaceId);

    return this.templateRepo.findById(dto.templateId, workspaceId, {
      includeContent: true,
    });
  }

  async delete(workspaceId: string, templateId: string): Promise<void> {
    await this.templateRepo.deleteTemplate(templateId, workspaceId);
    await this.attachmentQueue.add(
      QueueJob.DELETE_TEMPLATE_ATTACHMENTS,
      { templateId },
      {
        jobId: `delete-template-attachments-${templateId}`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      },
    );
  }

  /**
   * Instantiates a page from the template through PageService.create(), so the
   * page gets a fresh ydoc like any created page. The template's files are
   * copied to the page under new ids.
   */
  async use(
    userId: string,
    workspaceId: string,
    template: Template,
    dto: UseTemplateDto,
  ): Promise<Page> {
    const filled = await this.fill(template, dto);
    const page = await this.pageService.create(userId, workspaceId, {
      title: template.title ?? undefined,
      icon: template.icon ?? undefined,
      spaceId: dto.spaceId,
      parentPageId: dto.parentPageId,
      content: filled.content ?? undefined,
      format: 'json',
    });
    await this.attachmentService.copyAttachmentsToPage(
      filled.attachments,
      filled.idMap,
      page,
      userId,
    );
    return page;
  }

  /**
   * Returns the filled template for the client to insert into the open page's
   * collaborative editor; the page's document is never written here. The
   * template's files are copied to the page first, so the returned content
   * already points at the page's own copies.
   */
  async apply(
    userId: string,
    template: Template,
    page: Pick<Page, 'id' | 'spaceId'>,
    dto: ApplyTemplateDto,
  ): Promise<Template> {
    const filled = await this.fill(template, dto);
    await this.attachmentService.copyAttachmentsToPage(
      filled.attachments,
      filled.idMap,
      page,
      userId,
    );
    return { ...template, content: filled.content };
  }

  private async fill(
    template: Template,
    dto: { variableValues?: unknown; templateUpdatedAt?: string },
  ): Promise<FilledTemplate> {
    if (
      dto.templateUpdatedAt !== undefined &&
      new Date(dto.templateUpdatedAt).getTime() !==
        new Date(template.updatedAt).getTime()
    ) {
      throw new ConflictException(
        'Reopen the template to fill in its current variables.',
      );
    }

    const content = substituteTemplateVariables(
      template.content as any,
      dto.variableValues,
    );
    if (!content) {
      return { content, attachments: [], idMap: new Map() };
    }

    // Only the files the content shows, so older diagram revisions stay behind.
    const referenced = new Set<string>(getAttachmentIds(content));
    const attachments = referenced.size
      ? (await this.attachmentRepo.findByTemplateId(template.id)).filter(
          (attachment) => referenced.has(attachment.id),
        )
      : [];
    if (!attachments.length) {
      return { content, attachments, idMap: new Map() };
    }

    const idMap = new Map(attachments.map((a) => [a.id, uuid7()]));
    return {
      content: replaceAttachmentIds(content, idMap),
      attachments,
      idMap,
    };
  }
}
