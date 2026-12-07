import {
  DetectorPlugin,
  DetectorContext,
  DetectionResult,
  Severity,
} from '../types/index.js';
import { parseSacEvent, DEFAULT_SAC_SYMBOL } from '../decoder/eventDecoder.js';
import { logger } from '../observability/logger.js';

export const DEFAULT_LARGE_TRANSFER_THRESHOLD = 10_000_000_000n; // 1,000 tokens at 7 decimals

/**
 * Safely resolves the threshold parameter to a non-negative BigInt,
 * logging a warning and falling back to DEFAULT_LARGE_TRANSFER_THRESHOLD if missing or invalid.
 */
function resolveTransferThreshold(
  ruleParameters: Record<string, any> | undefined,
  contractId: string
): bigint {
  const rawThreshold = ruleParameters?.threshold;

  if (rawThreshold === undefined || rawThreshold === null) {
    logger.warn(
      { contractId, defaultThreshold: DEFAULT_LARGE_TRANSFER_THRESHOLD.toString() },
      '[LargeTransferDetector] Missing threshold parameter; using default threshold'
    );
    return DEFAULT_LARGE_TRANSFER_THRESHOLD;
  }

  let parsed: bigint | null = null;
  try {
    if (typeof rawThreshold === 'bigint') {
      parsed = rawThreshold;
    } else if (typeof rawThreshold === 'number') {
      if (Number.isFinite(rawThreshold) && Number.isInteger(rawThreshold)) {
        parsed = BigInt(rawThreshold);
      }
    } else if (typeof rawThreshold === 'string') {
      const trimmed = rawThreshold.trim();
      if (trimmed.length > 0) {
        parsed = BigInt(trimmed);
      }
    }
  } catch {
    parsed = null;
  }

  if (parsed === null || parsed < 0n) {
    logger.warn(
      {
        contractId,
        rawThreshold: String(rawThreshold),
        defaultThreshold: DEFAULT_LARGE_TRANSFER_THRESHOLD.toString(),
      },
      '[LargeTransferDetector] Invalid threshold parameter; using default threshold'
    );
    return DEFAULT_LARGE_TRANSFER_THRESHOLD;
  }

  return parsed;
}

/**
 * LargeTransferDetector (Stateless Rule)
 *
 * Inspects contract events (both standard SEP-41 SAC and custom token events)
 * to detect transfer amounts that exceed a configured threshold.
 */
export class LargeTransferDetector implements DetectorPlugin {
  readonly id = 'LARGE_TRANSFER';
  readonly name = 'Large Transfer Detector';
  readonly description = 'Stateless detector that triggers alerts when transfer amounts exceed a configured threshold';
  readonly type = 'STATELESS' as const;

  /**
   * Evaluates a decoded event against rule threshold parameters.
   */
  async evaluate(context: DetectorContext): Promise<DetectionResult | null> {
    const { event, ruleParameters } = context;

    const threshold = resolveTransferThreshold(ruleParameters, event.contractId);

    // 1. Try parsing as standard SAC (Stellar Asset Contract / SEP-41) event
    const sacEvent = parseSacEvent(event);
    let amount: bigint | null = null;
    let from: string | undefined;
    let to: string | undefined;

    if (sacEvent && sacEvent.action === 'transfer' && sacEvent.amount !== undefined) {
      amount = sacEvent.amount;
      from = sacEvent.from;
      to = sacEvent.to;
    } else {
      // 2. Fallback: inspect generic contract events with topic 'transfer'
      const isTransferTopic = event.topics.some((topic) => {
        const topicStr = String(topic).toLowerCase();
        return topicStr === 'transfer';
      });

      if (!isTransferTopic) {
        return null;
      }

      // Extract addresses from topics if available: ['transfer', from, to]
      if (event.topics.length >= 2 && event.topics[1]) {
        from = String(event.topics[1]);
      }
      if (event.topics.length >= 3 && event.topics[2]) {
        to = String(event.topics[2]);
      }

      // Extract amount from event.data or topics
      if (typeof event.data === 'bigint') {
        amount = event.data;
      } else if (typeof event.data === 'number' || typeof event.data === 'string') {
        try {
          amount = BigInt(event.data);
        } catch {
          amount = null;
        }
      } else if (event.data && typeof event.data === 'object') {
        const candidate = event.data.amount ?? event.data.value;
        if (candidate !== undefined) {
          try {
            amount = typeof candidate === 'bigint' ? candidate : BigInt(candidate);
          } catch {
            amount = null;
          }
        }
      }
    }

    // If no valid non-negative amount was found, do not trigger
    if (amount === null || amount < 0n) {
      return null;
    }

    // Trigger alert if amount strictly exceeds configured threshold
    if (amount > threshold) {
      const severity: Severity = (ruleParameters?.severity as Severity) || 'HIGH';
      const formattedAmount = amount.toString();
      const formattedThreshold = threshold.toString();

      return {
        triggered: true,
        severity,
        title: 'Large Transfer Detected',
        message: `Transfer of ${formattedAmount} exceeded configured threshold of ${formattedThreshold} on contract ${event.contractId}`,
        metadata: {
          contractId: event.contractId,
          symbol: sacEvent?.symbol || DEFAULT_SAC_SYMBOL,
          amount: formattedAmount,
          threshold: formattedThreshold,
          from: from ?? 'unknown',
          to: to ?? 'unknown',
          txHash: event.txHash,
          ledger: event.ledger.toString(),
          timestamp: event.ledgerClosedAt.toISOString(),
        },
      };
    }

    return null;
  }
}
