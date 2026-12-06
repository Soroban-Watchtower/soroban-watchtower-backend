import { prisma } from '../db/client.js';
import { createFailedEventManager, FailedEventManager } from './failedEventManager.js';

export const MIN_PRUNE_RETENTION_DAYS = 1;
export const DEFAULT_PRUNE_RETENTION_DAYS = 14;

export interface PruneOptions {
  days?: number;
  argv?: string[];
  failedManager?: FailedEventManager;
}

/**
 * CLI tool to prune old resolved/discarded events from the FailedEvent quarantine table.
 * Usage: npm run prune-failed-events or tsx src/ingest/prune.ts [--days=14]
 */
export async function pruneFailedEvents(
  daysOrOptions?: number | PruneOptions
): Promise<number> {
  const options: PruneOptions =
    typeof daysOrOptions === 'number' ? { days: daysOrOptions } : daysOrOptions ?? {};

  const failedManager = options.failedManager ?? createFailedEventManager();
  const args = options.argv ?? process.argv.slice(2);

  let days =
    typeof options.days === 'number' && !Number.isNaN(options.days)
      ? options.days
      : DEFAULT_PRUNE_RETENTION_DAYS;

  for (const arg of args) {
    if (arg.startsWith('--days=')) {
      const parsed = parseInt(arg.split('=')[1], 10);
      if (!Number.isNaN(parsed)) {
        days = parsed;
      }
    }
  }

  // Enforce safe minimum retention floor so --days=0 or negative inputs never wipe fresh records
  const safeDays = Math.max(MIN_PRUNE_RETENTION_DAYS, Math.floor(days));
  if (safeDays !== days) {
    console.warn(
      `⚠️  [Prune Tool] Requested retention (${days} days) is below minimum; clamping to ${safeDays} day.`
    );
  }

  console.log(
    `🧹 [Prune Tool] Pruning resolved/discarded dead-letter events older than ${safeDays} days...`
  );
  const count = await failedManager.prune(safeDays);
  console.log(`✨ [Prune Tool] Successfully pruned ${count} dead-letter event(s).`);
  return count;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').includes('src/ingest/prune')) {
  pruneFailedEvents()
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Fatal error during pruning:', err);
      await prisma.$disconnect();
      process.exit(1);
    });
}
