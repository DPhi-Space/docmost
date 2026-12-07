import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TemplateRepo } from '@docmost/db/repos/template/template.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { Template, User, Workspace } from '@docmost/db/types/entity.types';
import SpaceAbilityFactory from '../../casl/abilities/space-ability.factory';
import WorkspaceAbilityFactory from '../../casl/abilities/workspace-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../../casl/interfaces/space-ability.type';
import {
  WorkspaceCaslAction,
  WorkspaceCaslSubject,
} from '../../casl/interfaces/workspace-ability.type';
import { SpaceRole } from '../../../common/helpers/types/permission';

/**
 * Template authorization:
 *  - read/use: global templates are open to every workspace member; a space
 *    template requires `Read` on its space.
 *  - write (create/update/delete, template file uploads): a global template is
 *    workspace admin only; a space template requires `Edit` on its space and,
 *    for non-admins, the `settings.templates.allowMemberTemplates` setting.
 */
@Injectable()
export class TemplateAccessService {
  constructor(
    private readonly templateRepo: TemplateRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly workspaceAbility: WorkspaceAbilityFactory,
  ) {}

  async authorizeRead(template: Template, user: User): Promise<void> {
    if (!template.spaceId) {
      return;
    }
    await this.authorizeSpace(template.spaceId, user, SpaceCaslAction.Read);
  }

  async authorizeWrite(
    spaceId: string | null,
    user: User,
    workspace: Workspace,
  ): Promise<void> {
    if (!spaceId) {
      if (!this.isWorkspaceAdmin(user, workspace)) {
        throw new ForbiddenException(
          'Only workspace admins can manage global templates',
        );
      }
      return;
    }

    await this.authorizeSpace(spaceId, user, SpaceCaslAction.Edit);

    if (
      !this.isWorkspaceAdmin(user, workspace) &&
      !this.allowsMemberTemplates(workspace)
    ) {
      throw new ForbiddenException(
        'Template management is restricted to admins by your workspace administrator.',
      );
    }
  }

  async findEditableTemplate(
    templateId: string,
    user: User,
    workspace: Workspace,
  ): Promise<Template> {
    const template = await this.templateRepo.findById(templateId, workspace.id);
    if (!template) {
      throw new NotFoundException('Template not found');
    }
    await this.authorizeWrite(template.spaceId, user, workspace);
    return template;
  }

  /**
   * Adds `permissions.canEdit` with the same outcome as `authorizeWrite`, in
   * one membership query for the whole list.
   */
  async withPermissions<T extends Pick<Template, 'spaceId'>>(
    templates: T[],
    user: User,
    workspace: Workspace,
  ): Promise<Array<T & { permissions: { canEdit: boolean } }>> {
    const isAdmin = this.isWorkspaceAdmin(user, workspace);
    const mayManageSpaceTemplates =
      isAdmin || this.allowsMemberTemplates(workspace);

    const spaceIds = mayManageSpaceTemplates
      ? [...new Set(templates.map((t) => t.spaceId).filter(Boolean))]
      : [];
    const roles = await this.spaceMemberRepo.getUserRolesForSpaces(
      user.id,
      spaceIds,
    );
    const editableSpaceIds = new Set(
      roles
        .filter(
          ({ role }) => role === SpaceRole.ADMIN || role === SpaceRole.WRITER,
        )
        .map(({ spaceId }) => spaceId),
    );

    return templates.map((template) => ({
      ...template,
      permissions: {
        canEdit: template.spaceId
          ? editableSpaceIds.has(template.spaceId)
          : isAdmin,
      },
    }));
  }

  private isWorkspaceAdmin(user: User, workspace: Workspace): boolean {
    const ability = this.workspaceAbility.createForUser(user, workspace);
    return ability.can(
      WorkspaceCaslAction.Manage,
      WorkspaceCaslSubject.Settings,
    );
  }

  private allowsMemberTemplates(workspace: Workspace): boolean {
    return (
      (workspace.settings as any)?.templates?.allowMemberTemplates === true
    );
  }

  // The ability factory reports "no role in this space" as NotFound; map it to
  // 403 so template access never leaks a space's existence.
  private async authorizeSpace(
    spaceId: string,
    user: User,
    action: SpaceCaslAction,
  ): Promise<void> {
    let ability;
    try {
      ability = await this.spaceAbility.createForUser(user, spaceId);
    } catch {
      throw new ForbiddenException();
    }
    if (ability.cannot(action, SpaceCaslSubject.Page)) {
      throw new ForbiddenException();
    }
  }
}
