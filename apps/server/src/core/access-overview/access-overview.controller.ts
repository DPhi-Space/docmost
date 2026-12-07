import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserIdDto } from '../user/dto/user-id.dto';
import { GroupIdDto } from '../group/dto/group-id.dto';
import { AccessOverviewService } from './access-overview.service';

@UseGuards(JwtAuthGuard)
@Controller()
export class AccessOverviewController {
  constructor(private readonly accessOverviewService: AccessOverviewService) {}

  @HttpCode(HttpStatus.OK)
  @Post('users/access/summary')
  getUserSummary(
    @Body() dto: UserIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.accessOverviewService.getUserSummary(
      user,
      workspace,
      dto.userId,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('users/access/spaces')
  getUserSpaces(
    @Body() dto: UserIdDto,
    @Body() pagination: PaginationOptions,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.accessOverviewService.getUserSpaces(
      user,
      workspace,
      dto.userId,
      pagination,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('users/access/groups')
  getUserGroups(
    @Body() dto: UserIdDto,
    @Body() pagination: PaginationOptions,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.accessOverviewService.getUserGroups(
      user,
      workspace,
      dto.userId,
      pagination,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('groups/access/summary')
  getGroupSummary(
    @Body() dto: GroupIdDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.accessOverviewService.getGroupSummary(
      user,
      workspace,
      dto.groupId,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('groups/access/spaces')
  getGroupSpaces(
    @Body() dto: GroupIdDto,
    @Body() pagination: PaginationOptions,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.accessOverviewService.getGroupSpaces(
      user,
      workspace,
      dto.groupId,
      pagination,
    );
  }
}
