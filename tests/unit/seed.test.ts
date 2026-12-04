import { describe, it, expect, vi } from 'vitest';
import { seedDatabase, DEFAULT_SEED_CONTRACT_ID, STARTER_RULES } from '../../prisma/seed.js';

describe('Database Seed Script (prisma/seed.ts)', () => {
  it('should idempotently upsert default Testnet USDC contract and starter detection rules', async () => {
    const mockPrisma = {
      contract: {
        upsert: vi.fn().mockImplementation(async ({ create }) => ({ ...create })),
      },
      rule: {
        upsert: vi.fn().mockImplementation(async ({ create }) => ({ ...create })),
      },
    } as any;

    const result = await seedDatabase(mockPrisma);

    expect(mockPrisma.contract.upsert).toHaveBeenCalledTimes(1);
    expect(mockPrisma.contract.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: DEFAULT_SEED_CONTRACT_ID },
        create: expect.objectContaining({
          id: DEFAULT_SEED_CONTRACT_ID,
          network: 'TESTNET',
          active: true,
        }),
      })
    );

    expect(mockPrisma.rule.upsert).toHaveBeenCalledTimes(STARTER_RULES.length);
    expect(result.contract.id).toBe(DEFAULT_SEED_CONTRACT_ID);
    expect(result.rules).toHaveLength(4);
    expect(result.rules.map((r: any) => r.detectorType)).toEqual([
      'LARGE_VALUE_TRANSFER',
      'RAPID_DRAIN',
      'EMERGENCY_PAUSE',
      'FAILED_TX_BURST',
    ]);
  });
});
