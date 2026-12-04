import { PrismaClient } from '@prisma/client';

export const DEFAULT_SEED_CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

export interface SeedRuleConfig {
  id: string;
  name: string;
  detectorType: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  parameters: Record<string, any>;
}

export const STARTER_RULES: SeedRuleConfig[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Large USDC Transfer Alert',
    detectorType: 'LARGE_VALUE_TRANSFER',
    severity: 'HIGH',
    parameters: { threshold: '10000000000' }, // 1,000 USDC (7 decimals)
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Rapid Outflow / Liquidity Drain',
    detectorType: 'RAPID_DRAIN',
    severity: 'CRITICAL',
    parameters: { windowSeconds: 300, threshold: '50000000000' }, // 5,000 USDC in 5 minutes
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Emergency Pause / Circuit Breaker Triggered',
    detectorType: 'EMERGENCY_PAUSE',
    severity: 'CRITICAL',
    parameters: { pauseTopics: ['pause', 'emergency_stop', 'freeze'] },
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    name: 'Exploit Probe Failed Tx Burst',
    detectorType: 'FAILED_TX_BURST',
    severity: 'HIGH',
    parameters: { windowSeconds: 60, burstThreshold: 5 },
  },
];

/**
 * Seeds the database idempotently with the default Stellar Testnet USDC contract
 * and starter detection rules for local development and evaluation.
 */
export async function seedDatabase(prismaClient: PrismaClient) {
  const contract = await prismaClient.contract.upsert({
    where: { id: DEFAULT_SEED_CONTRACT_ID },
    update: {
      name: 'Stellar Testnet USDC (SAC)',
      network: 'TESTNET',
      active: true,
    },
    create: {
      id: DEFAULT_SEED_CONTRACT_ID,
      name: 'Stellar Testnet USDC (SAC)',
      network: 'TESTNET',
      active: true,
    },
  });

  const seededRules = [];
  for (const rule of STARTER_RULES) {
    const upserted = await prismaClient.rule.upsert({
      where: { id: rule.id },
      update: {
        contractId: contract.id,
        name: rule.name,
        detectorType: rule.detectorType,
        severity: rule.severity,
        parameters: rule.parameters,
        enabled: true,
      },
      create: {
        id: rule.id,
        contractId: contract.id,
        name: rule.name,
        detectorType: rule.detectorType,
        severity: rule.severity,
        parameters: rule.parameters,
        enabled: true,
      },
    });
    seededRules.push(upserted);
  }

  return { contract, rules: seededRules };
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    console.log('🌱 [Seed] Seeding default Soroban Watchtower database fixtures...');
    const { contract, rules } = await seedDatabase(prisma);
    console.log(
      `✅ [Seed] Upserted contract "${contract.name}" (${contract.id}) with ${rules.length} starter rules.`
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').includes('prisma/seed')) {
  main().catch((err) => {
    console.error('❌ [Seed] Failed to seed database:', err);
    process.exit(1);
  });
}
