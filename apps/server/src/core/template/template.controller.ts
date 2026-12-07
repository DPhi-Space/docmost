import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ApiKeyScope } from '../../common/decorators/api-key-scope.decorator';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { Template, User, Workspace } from '@docmost/db/types/entity.types';
import { TemplateRepo } from '@docmost/db/repos/template/template.repo';
import { TemplateService } from './services/template.service';
import { TemplateAccessService } from './services/template-access.service';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageAccessService } from '../page/page-access/page-access.service';
import SpaceAbilityFactory from '../casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../casl/interfaces/space-ability.type';
import {
  ApplyTemplateDto,
  CreateTemplateDto,
  ListTemplatesDto,
  TemplateIdDto,
  UpdateTemplateDto,
  UseTemplateDto,
} from './dto/template.dto';

@UseGuards(JwtAuthGuard)
@Controller('templates')
export class TemplateController {
  constructor(
    private readonly templateService: TemplateService,
    private readonly templateRepo: TemplateRepo,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly templateAccess: TemplateAccessService,
    private readonly pageRepo: PageRepo,
    private readonly pageAccessService: PageAccessService,
  ) {}

  @ApiKeyScope('read')
  @HttpCode(HttpStatus.OK)
  @Post('/')
  async list(
    @Body() dto: ListTemplatesDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const result = await this.templateService.list(user.id, workspace.id, dto);
    return {
      ...result,
      items: await this.templateAccess.withPermissions(
        result.items,
        user,
        workspace,
      ),
    };
  }

  @ApiKeyScope('read')
  @HttpCode(HttpStatus.OK)
  @Post('info')
  async info(
    @Body() dto: TemplateIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const template = await this.getTemplateOrThrow(dto.templateId, workspace.id, {
      includeContent: true,
    });
    await this.templateAccess.authorizeRead(template, user);
    return this.withPermissions(template, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('create')
  async create(
    @Body() dto: CreateTemplateDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    await this.templateAccess.authorizeWrite(dto.spaceId ?? null, user, workspace);
    const template = await this.templateService.create(
      user.id,
      workspace.id,
      dto,
    );
    return this.withPermissions(template, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('update')
  async update(
    @Body() dto: UpdateTemplateDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const template = await this.getTemplateOrThrow(dto.templateId, workspace.id);

    // Must be allowed to write the template in its current scope.
    await this.templateAccess.authorizeWrite(template.spaceId, user, workspace);

    // Re-scoping (e.g. space -> global) also requires write on the target scope.
    if (dto.spaceId !== undefined) {
      const targetSpaceId = dto.spaceId ?? null;
      if (targetSpaceId !== template.spaceId) {
        await this.templateAccess.authorizeWrite(targetSpaceId, user, workspace);
      }
    }

    const updated = await this.templateService.update(
      user.id,
      workspace.id,
      dto,
    );
    return this.withPermissions(updated, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('delete')
  async delete(
    @Body() dto: TemplateIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const template = await this.getTemplateOrThrow(dto.templateId, workspace.id);
    await this.templateAccess.authorizeWrite(template.spaceId, user, workspace);
    await this.templateService.delete(workspace.id, dto.templateId);
  }

  @HttpCode(HttpStatus.OK)
  @Post('use')
  async use(
    @Body() dto: UseTemplateDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const template = await this.getTemplateOrThrow(dto.templateId, workspace.id, {
      includeContent: true,
    });

    await this.templateAccess.authorizeRead(template, user);
    await this.authorizeCreatePage(dto, user);

    return this.templateService.use(user.id, workspace.id, template, dto);
  }

  @HttpCode(HttpStatus.OK)
  @Post('apply')
  async apply(
    @Body() dto: ApplyTemplateDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const template = await this.getTemplateOrThrow(dto.templateId, workspace.id, {
      includeContent: true,
    });
    await this.templateAccess.authorizeRead(template, user);

    const page = await this.pageRepo.findById(dto.pageId);
    if (!page || page.workspaceId !== workspace.id || page.deletedAt) {
      throw new NotFoundException('Page not found');
    }
    // Includes page-level restrictions and the page lock.
    await this.pageAccessService.validateCanEdit(page, user);

    return this.templateService.apply(user.id, template, page, dto);
  }

  private async withPermissions(
    template: Template,
    user: User,
    workspace: Workspace,
  ) {
    const [withPermissions] = await this.templateAccess.withPermissions(
      [template],
      user,
      workspace,
    );
    return withPermissions;
  }

  private async getTemplateOrThrow(
    templateId: string,
    workspaceId: string,
    opts?: { includeContent?: boolean },
  ): Promise<Template> {
    const template = await this.templateRepo.findById(
      templateId,
      workspaceId,
      opts,
    );
    if (!template) {
      throw new NotFoundException('Template not found');
    }
    return template;
  }

  // Same gate as pages/create: edit on the parent page, else space-level Create.
  private async authorizeCreatePage(
    dto: UseTemplateDto,
    user: User,
  ): Promise<void> {
    if (dto.parentPageId) {
      const parentPage = await this.pageRepo.findById(dto.parentPageId);
      if (
        !parentPage ||
        parentPage.deletedAt ||
        parentPage.spaceId !== dto.spaceId
      ) {
        throw new NotFoundException('Parent page not found');
      }
      await this.pageAccessService.validateCanEdit(parentPage, user);
      return;
    }

    let ability;
    try {
      ability = await this.spaceAbility.createForUser(user, dto.spaceId);
    } catch {
      throw new ForbiddenException();
    }
    if (ability.cannot(SpaceCaslAction.Create, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }
  }
}
