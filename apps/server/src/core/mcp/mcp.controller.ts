import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { ApiKeyScope } from '../../common/decorators/api-key-scope.decorator';
import { JwtType } from '../auth/dto/jwt-payload';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { McpService } from './mcp.service';

/**
 * Streamable-HTTP MCP endpoint, mounted at top-level `/mcp` (excluded from the
 * `/api` global prefix in main.ts). Authentication reuses the workspace API-key
 * JWT via JwtAuthGuard, so an MCP client authenticates with
 * `Authorization: Bearer <api-key>` exactly like the REST API.
 *
 * The transport is stateless (`sessionIdGenerator: undefined`): a fresh MCP
 * server + transport is built per request so the per-request principal stays
 * isolated. We hijack the Fastify reply and hand the raw Node req/res to the SDK
 * transport, and bypass the global response transform interceptor.
 */
@Controller('mcp')
@UseGuards(JwtAuthGuard)
export class McpController {
  constructor(private readonly mcpService: McpService) {}

  @ApiKeyScope('read')
  @Post()
  @SkipTransform()
  async handlePost(
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.handle(req, res, user, workspace);
  }

  @ApiKeyScope('read')
  @Get()
  @SkipTransform()
  async handleGet(
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.handle(req, res, user, workspace);
  }

  @ApiKeyScope('read')
  @Delete()
  @SkipTransform()
  async handleDelete(
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.handle(req, res, user, workspace);
  }

  private async handle(
    req: FastifyRequest,
    res: FastifyReply,
    user: User,
    workspace: Workspace,
  ) {
    // Per-request gate on the workspace toggle the settings UI writes. Thrown
    // before hijack() so Nest's exception filter still renders the 403.
    if (!(workspace.settings as any)?.ai?.mcp) {
      throw new ForbiddenException('MCP is not enabled for this workspace');
    }

    // The handlers are marked read so read-only keys get in; McpService keeps
    // the write tools away from any key without the write scope.
    const principal = (req as any).user;
    const apiKeyScopes: string[] | undefined =
      principal?.authType === JwtType.API_KEY
        ? (principal.apiKey?.scopes ?? [])
        : undefined;

    const server = this.mcpService.buildServer({
      user,
      workspace,
      apiKeyScopes,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);

    // Take over the raw reply so neither Fastify nor Nest also sends a response.
    res.hijack();
    await transport.handleRequest(req.raw, res.raw, req.body);
  }
}
