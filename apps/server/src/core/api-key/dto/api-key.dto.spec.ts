import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { CreateApiKeyDto } from './api-key.dto';

describe('CreateApiKeyDto', () => {
  // Same options as the global pipe in main.ts.
  const pipe = new ValidationPipe({
    whitelist: true,
    stopAtFirstError: true,
    transform: true,
  });
  const meta: ArgumentMetadata = { type: 'body', metatype: CreateApiKeyDto };
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

  it('keeps the requested scopes', async () => {
    await expect(
      pipe.transform({ name: 'k', expiresAt, scopes: ['read'] }, meta),
    ).resolves.toMatchObject({ scopes: ['read'] });
  });

  it.each([[[]], [['admin']], ['read']])(
    'rejects scopes %j',
    async (scopes) => {
      await expect(
        pipe.transform({ name: 'k', expiresAt, scopes }, meta),
      ).rejects.toThrow();
    },
  );

  it('requires an expiry', async () => {
    await expect(pipe.transform({ name: 'k' }, meta)).rejects.toThrow();
  });
});
