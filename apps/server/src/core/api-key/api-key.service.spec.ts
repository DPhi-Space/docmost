import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ApiKeyService } from './api-key.service';
import { JwtApiKeyPayload, JwtType } from '../auth/dto/jwt-payload';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';

describe('ApiKeyService.validateApiKey', () => {
  const workspaceId = 'ws-1';
  const userId = 'user-1';
  const apiKeyId = 'key-1';

  const payload: JwtApiKeyPayload = {
    sub: userId,
    workspaceId,
    apiKeyId,
    type: JwtType.API_KEY,
  };

  const user = { id: userId, workspaceId } as any;
  const workspace = { id: workspaceId } as any;

  function buildService(apiKeyRepo: any, userOverride?: any) {
    const userRepo = {
      findById: jest.fn().mockResolvedValue(userOverride ?? user),
    };
    const workspaceRepo = {
      findById: jest.fn().mockResolvedValue(workspace),
    };
    const tokenService = {} as any;
    const service = new ApiKeyService(
      apiKeyRepo,
      userRepo as any,
      workspaceRepo as any,
      tokenService,
    );
    return { service, userRepo, workspaceRepo };
  }

  const validRow = {
    id: apiKeyId,
    workspaceId,
    creatorId: userId,
    deletedAt: null,
    expiresAt: null,
    scopes: ['read', 'write'],
  };

  it('returns { user, workspace, apiKey } for a valid key and bumps last_used_at', async () => {
    const apiKeyRepo = {
      findById: jest.fn().mockResolvedValue({ ...validRow }),
      updateLastUsed: jest.fn().mockResolvedValue(undefined),
    };
    const { service } = buildService(apiKeyRepo);

    const result = await service.validateApiKey(payload);

    expect(result).toEqual({ user, workspace, apiKey: validRow });
    expect(apiKeyRepo.updateLastUsed).toHaveBeenCalledWith(apiKeyId);
  });

  it('rejects a missing key', async () => {
    const apiKeyRepo = {
      findById: jest.fn().mockResolvedValue(undefined),
      updateLastUsed: jest.fn(),
    };
    const { service } = buildService(apiKeyRepo);

    await expect(service.validateApiKey(payload)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(apiKeyRepo.updateLastUsed).not.toHaveBeenCalled();
  });

  it('rejects a revoked (soft-deleted) key', async () => {
    const apiKeyRepo = {
      findById: jest
        .fn()
        .mockResolvedValue({ ...validRow, deletedAt: new Date() }),
      updateLastUsed: jest.fn(),
    };
    const { service } = buildService(apiKeyRepo);

    await expect(service.validateApiKey(payload)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(apiKeyRepo.updateLastUsed).not.toHaveBeenCalled();
  });

  it('rejects an expired key', async () => {
    const apiKeyRepo = {
      findById: jest.fn().mockResolvedValue({
        ...validRow,
        expiresAt: new Date(Date.now() - 60_000),
      }),
      updateLastUsed: jest.fn(),
    };
    const { service } = buildService(apiKeyRepo);

    await expect(service.validateApiKey(payload)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(apiKeyRepo.updateLastUsed).not.toHaveBeenCalled();
  });

  it('rejects a key whose workspace does not match the token', async () => {
    const apiKeyRepo = {
      findById: jest
        .fn()
        .mockResolvedValue({ ...validRow, workspaceId: 'other-ws' }),
      updateLastUsed: jest.fn(),
    };
    const { service } = buildService(apiKeyRepo);

    await expect(service.validateApiKey(payload)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(apiKeyRepo.updateLastUsed).not.toHaveBeenCalled();
  });

  it('rejects a deactivated user', async () => {
    const apiKeyRepo = {
      findById: jest.fn().mockResolvedValue({ ...validRow }),
      updateLastUsed: jest.fn(),
    };
    const { service } = buildService(apiKeyRepo, {
      id: userId,
      workspaceId,
      deactivatedAt: new Date(),
    });

    await expect(service.validateApiKey(payload)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(apiKeyRepo.updateLastUsed).not.toHaveBeenCalled();
  });
});

describe('API key scopes through JwtAuthGuard', () => {
  const workspaceId = 'ws-1';
  const payload: JwtApiKeyPayload = {
    sub: 'user-1',
    workspaceId,
    apiKeyId: 'key-1',
    type: JwtType.API_KEY,
  };

  async function principal(scopes: string[]) {
    const service = new ApiKeyService(
      {
        findById: jest.fn().mockResolvedValue({
          id: 'key-1',
          workspaceId,
          deletedAt: null,
          expiresAt: null,
          scopes,
        }),
        updateLastUsed: jest.fn(),
      } as any,
      { findById: jest.fn().mockResolvedValue({ id: 'user-1' }) } as any,
      { findById: jest.fn().mockResolvedValue({ id: workspaceId }) } as any,
      {} as any,
    );
    return { ...(await service.validateApiKey(payload)), authType: JwtType.API_KEY };
  }

  function guardFor(routeScope?: 'read') {
    const reflector = {
      get: jest.fn(() => routeScope),
      getAllAndOverride: jest.fn(() => undefined),
    } as any;
    const guard = new JwtAuthGuard(reflector, {
      isCloud: () => false,
    } as any);
    const ctx = { getHandler: () => ({}), getClass: () => ({}) } as any;
    return (user: any) => guard.handleRequest(null, user, null, ctx);
  }

  it('lets a read and write key reach a write route', async () => {
    const user = await principal(['read', 'write']);
    expect(guardFor()(user)).toBe(user);
  });

  it('lets a read-only key reach a read route', async () => {
    const user = await principal(['read']);
    expect(guardFor('read')(user)).toBe(user);
  });

  it('refuses a read-only key on a write route', async () => {
    const user = await principal(['read']);
    expect(() => guardFor()(user)).toThrow(ForbiddenException);
  });
});

describe('ApiKeyService.create', () => {
  function build() {
    const apiKeyRepo = {
      insertApiKey: jest.fn().mockResolvedValue({ id: 'key-1' }),
    };
    const tokenService = {
      generateApiToken: jest.fn().mockResolvedValue('token'),
    };
    const service = new ApiKeyService(
      apiKeyRepo as any,
      {} as any,
      {} as any,
      tokenService as any,
    );
    return { service, apiKeyRepo };
  }

  it('stores the requested scopes', async () => {
    const { service, apiKeyRepo } = build();
    await service.create({
      user: { id: 'user-1' } as any,
      workspaceId: 'ws-1',
      dto: { name: 'ro', scopes: ['read'] },
    });
    expect(apiKeyRepo.insertApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: JSON.stringify(['read']) }),
    );
  });

  it('leaves scopes to the column default when none are requested', async () => {
    const { service, apiKeyRepo } = build();
    await service.create({
      user: { id: 'user-1' } as any,
      workspaceId: 'ws-1',
      dto: { name: 'rw' },
    });
    expect(apiKeyRepo.insertApiKey.mock.calls[0][0]).not.toHaveProperty('scopes');
  });
});
