import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { findHighestUserSpaceRole } from '@docmost/db/repos/space/utils';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import WorkspaceAbilityFactory from '../casl/abilities/workspace-ability.factory';
import {
  WorkspaceCaslAction,
  WorkspaceCaslSubject,
} from '../casl/interfaces/workspace-ability.type';

/**
 * Admin-only view of which spaces a member or group can reach. It lists every
 * such space, personal spaces included, even ones the admin is not a member of
 * and cannot open; upstream's repo queries and client make the same choice.
 */
@Injectable()
export class AccessOverviewService {
  constructor(
    private readonly userRepo: UserRepo,
    private readonly groupRepo: GroupRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
    private readonly workspaceAbility: WorkspaceAbilityFactory,
  ) {}

  async getUserSummary(actor: User, workspace: Workspace, userId: string) {
    await this.findUser(actor, workspace, userId);
    const [spaceCount, groupCount] = await Promise.all([
      this.spaceMemberRepo.countUserSpaces(userId, workspace.id),
      this.groupRepo.countUserGroups(userId, workspace.id),
    ]);
    return { spaceCount: Number(spaceCount), groupCount: Number(groupCount) };
  }

  async getUserSpaces(
    actor: User,
    workspace: Workspace,
    userId: string,
    pagination: PaginationOptions,
  ) {
    await this.findUser(actor, workspace, userId);
    const result = await this.spaceMemberRepo.getUserSpaceAccessPaginated(
      userId,
      workspace.id,
      pagination,
    );
    return {
      items: result.items.map(({ roles, ...space }) => ({
        ...space,
        role: findHighestUserSpaceRole(roles.map((role) => ({ userId, role }))),
      })),
      meta: result.meta,
    };
  }

  async getUserGroups(
    actor: User,
    workspace: Workspace,
    userId: string,
    pagination: PaginationOptions,
  ) {
    await this.findUser(actor, workspace, userId);
    const result = await this.groupRepo.getUserGroupsPaginated(
      userId,
      workspace.id,
      pagination,
    );
    return {
      items: result.items.map((group) => ({
        ...group,
        memberCount: Number(group.memberCount),
        spaceCount: Number(group.spaceCount),
      })),
      meta: result.meta,
    };
  }

  async getGroupSummary(actor: User, workspace: Workspace, groupId: string) {
    const group = (await this.findGroup(actor, workspace, groupId)) as {
      memberCount?: number | string;
    };
    const spaceCount = await this.spaceMemberRepo.countGroupSpaces(
      groupId,
      workspace.id,
    );
    return {
      spaceCount: Number(spaceCount),
      memberCount: Number(group.memberCount ?? 0),
    };
  }

  async getGroupSpaces(
    actor: User,
    workspace: Workspace,
    groupId: string,
    pagination: PaginationOptions,
  ) {
    await this.findGroup(actor, workspace, groupId);
    return this.spaceMemberRepo.getGroupSpacesPaginated(
      groupId,
      workspace.id,
      pagination,
    );
  }

  private async findUser(actor: User, workspace: Workspace, userId: string) {
    this.authorize(actor, workspace, WorkspaceCaslSubject.Member);
    const user = await this.userRepo.findById(userId, workspace.id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  private async findGroup(actor: User, workspace: Workspace, groupId: string) {
    this.authorize(actor, workspace, WorkspaceCaslSubject.Group);
    const group = await this.groupRepo.findById(groupId, workspace.id, {
      includeMemberCount: true,
      adminView: true,
    });
    if (!group) {
      throw new NotFoundException('Group not found');
    }
    return group;
  }

  private authorize(
    actor: User,
    workspace: Workspace,
    subject: WorkspaceCaslSubject.Member | WorkspaceCaslSubject.Group,
  ) {
    const ability = this.workspaceAbility.createForUser(actor, workspace);
    if (ability.cannot(WorkspaceCaslAction.Manage, subject)) {
      throw new ForbiddenException();
    }
  }
}
