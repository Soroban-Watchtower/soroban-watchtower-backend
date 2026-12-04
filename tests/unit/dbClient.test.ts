import { describe, it, expect, vi, afterEach } from 'vitest';
import { disconnectPrisma } from '../../src/db/client.js';

describe('Database Client Lifecycle (src/db/client.ts)', () => {
  const originalClient = global.__prismaClient;

  afterEach(() => {
    global.__prismaClient = originalClient;
  });

  it('should disconnect and clear global.__prismaClient on disconnectPrisma()', async () => {
    const mockDisconnect = vi.fn().mockResolvedValue(undefined);
    global.__prismaClient = { $disconnect: mockDisconnect } as any;

    await disconnectPrisma();

    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(global.__prismaClient).toBeUndefined();
  });

  it('should still clear global.__prismaClient even if $disconnect throws', async () => {
    const mockDisconnect = vi.fn().mockRejectedValue(new Error('Disconnect failed'));
    global.__prismaClient = { $disconnect: mockDisconnect } as any;

    await expect(disconnectPrisma()).rejects.toThrow('Disconnect failed');
    expect(global.__prismaClient).toBeUndefined();
  });

  it('should be a safe no-op when global.__prismaClient is already undefined', async () => {
    global.__prismaClient = undefined;
    await expect(disconnectPrisma()).resolves.toBeUndefined();
    expect(global.__prismaClient).toBeUndefined();
  });
});
