jest.mock('../session/session-activity.service', () => ({
  SessionActivityService: class SessionActivityService {},
}));

import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { ApiKeyScope } from '../../common/decorators/api-key-scope.decorator';
import { JwtType } from '../auth/dto/jwt-payload';
import { ApiKeyService } from './api-key.service';

class Routes {
  @ApiKeyScope('read')
  read() {}

  write() {}
}

// The principal the strategy builds must be the one the guard reads scopes from.
describe('API key scopes from strategy to guard', () => {
  const workspace = { id: 'ws-1' };
  const user = { id: 'user-1', workspaceId: 'ws-1' };

  async function authenticate(scopes: unknown) {
    const apiKeyService = new ApiKeyService(
      {
        findById: jest.fn().mockResolvedValue({
          id: 'key-1',
          workspaceId: 'ws-1',
          deletedAt: null,
          expiresAt: null,
          scopes,
        }),
        updateLastUsed: jest.fn(),
      } as any,
      { findById: jest.fn().mockResolvedValue(user) } as any,
      { findById: jest.fn().mockResolvedValue(workspace) } as any,
      {} as any,
    );
    const strategy = new JwtStrategy(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { getAppSecret: () => 'x'.repeat(64) } as any,
      { get: jest.fn(() => apiKeyService) } as any,
    );
    return strategy.validate({ raw: { workspaceId: 'ws-1' } }, {
      sub: 'user-1',
      workspaceId: 'ws-1',
      apiKeyId: 'key-1',
      type: JwtType.API_KEY,
    } as any);
  }

  function guardRoute(principal: unknown, handler: keyof Routes) {
    const guard = new JwtAuthGuard(new Reflector(), {
      isCloud: () => false,
    } as any);
    const ctx = {
      getHandler: () => Routes.prototype[handler],
      getClass: () => Routes,
    } as unknown as ExecutionContext;
    return () => guard.handleRequest(null, principal, null, ctx);
  }

  it('lets a read and write key reach read and write routes', async () => {
    const principal = await authenticate(['read', 'write']);
    expect(guardRoute(principal, 'read')()).toBe(principal);
    expect(guardRoute(principal, 'write')()).toBe(principal);
  });

  it('lets a read-only key reach read routes only', async () => {
    const principal = await authenticate(['read']);
    expect(guardRoute(principal, 'read')()).toBe(principal);
    expect(guardRoute(principal, 'write')).toThrow(ForbiddenException);
  });
});
