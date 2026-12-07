import {
  AlertPayload,
  DeliveryResult,
  NotifierPlugin,
  Severity,
} from '../types/index.js';
import { validateSsrf, SsrfValidationOptions } from './ssrfValidator.js';

export interface SlackNotifierOptions {
  timeoutMs?: number;
  ssrfOptions?: SsrfValidationOptions;
  fetchFn?: typeof fetch;
}

const SEVERITY_EMOJIS: Record<Severity, string> = {
  CRITICAL: '🚨',
  HIGH: '⚠️',
  MEDIUM: '⚡',
  LOW: 'ℹ️',
};

export interface SlackExplorerLinks {
  txUrl?: string;
  contractUrl?: string;
}

/**
 * Builds direct StellarExpert explorer URLs for a transaction and contract
 * from an AlertPayload (defaults to Stellar testnet unless mainnet/public is detected).
 */
export function buildSlackExplorerLinks(payload: AlertPayload): SlackExplorerLinks {
  const networkMatch = payload.explorerUrl?.match(
    /https?:\/\/stellar\.expert\/explorer\/(public|testnet)\//i
  );
  const networkFromMeta =
    String(payload.metadata?.network ?? '').toUpperCase() === 'MAINNET'
      ? 'public'
      : undefined;
  const network = networkMatch?.[1]?.toLowerCase() ?? networkFromMeta ?? 'testnet';
  const baseUrl = `https://stellar.expert/explorer/${network}`;

  const rawTxHash =
    (typeof payload.metadata?.txHash === 'string' && payload.metadata.txHash.trim()) ||
    (typeof payload.metadata?.sampleTxHash === 'string' &&
      payload.metadata.sampleTxHash.trim()) ||
    payload.explorerUrl?.match(/\/tx\/([a-fA-F0-9]+)/i)?.[1] ||
    '';

  const txUrl = rawTxHash ? `${baseUrl}/tx/${rawTxHash}` : undefined;
  const contractUrl = payload.contractId
    ? `${baseUrl}/contract/${payload.contractId}`
    : undefined;

  return { txUrl, contractUrl };
}

/**
 * Builds a Slack Block Kit payload from an AlertPayload.
 */
export function buildSlackBlockKitPayload(payload: AlertPayload) {
  const emoji = SEVERITY_EMOJIS[payload.severity] || '🛡️';
  const timestampStr = payload.timestamp instanceof Date
    ? payload.timestamp.toUTCString()
    : new Date(payload.timestamp).toUTCString();
  const { txUrl, contractUrl } = buildSlackExplorerLinks(payload);

  const contractDisplay = contractUrl
    ? `<${contractUrl}|\`${payload.contractId}\`>`
    : `\`${payload.contractId}\``;

  const blocks: any[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `${emoji} [${payload.severity}] ${payload.title}`,
        emoji: true,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Message:*\n${payload.message}`,
      },
    },
    {
      type: 'section',
      fields: [
        {
          type: 'mrkdwn',
          text: `*Contract:*\n${contractDisplay}`,
        },
        {
          type: 'mrkdwn',
          text: `*Rule ID:*\n\`${payload.ruleId}\``,
        },
        {
          type: 'mrkdwn',
          text: `*Severity:*\n*${payload.severity}*`,
        },
        {
          type: 'mrkdwn',
          text: `*Timestamp:*\n${timestampStr}`,
        },
      ],
    },
  ];

  // Direct clickable Slack mrkdwn Explorer links for one-click mobile incident triage
  const explorerMrkdwnLinks: string[] = [];
  if (txUrl) {
    explorerMrkdwnLinks.push(`<${txUrl}|View Transaction>`);
  }
  if (contractUrl) {
    explorerMrkdwnLinks.push(`<${contractUrl}|View Contract>`);
  }
  if (explorerMrkdwnLinks.length > 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Stellar Explorer:* ${explorerMrkdwnLinks.join('  •  ')}`,
      },
    });
  }

  // Explorer Action Buttons
  const actionElements: any[] = [];
  const primaryUrl = payload.explorerUrl || txUrl || contractUrl;
  if (primaryUrl) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: 'View on Stellar Expert',
        emoji: true,
      },
      url: primaryUrl,
      style: payload.severity === 'CRITICAL' ? 'danger' : 'primary',
    });
  }
  if (txUrl && txUrl !== primaryUrl) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: 'View Transaction',
        emoji: true,
      },
      url: txUrl,
    });
  }
  if (contractUrl && contractUrl !== primaryUrl && contractUrl !== txUrl) {
    actionElements.push({
      type: 'button',
      text: {
        type: 'plain_text',
        text: 'View Contract',
        emoji: true,
      },
      url: contractUrl,
    });
  }
  if (actionElements.length > 0) {
    blocks.push({
      type: 'actions',
      elements: actionElements,
    });
  }

  // Footer Context
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: '🛡️ *Soroban Watchdog* Enterprise Anomaly Surveillance',
      },
    ],
  });

  return {
    text: `[${payload.severity}] ${payload.title} - ${payload.contractId}`,
    blocks,
  };
}

/**
 * SlackNotifier
 *
 * Dispatches enterprise security alerts to Slack incoming webhooks using formatted Block Kit.
 * Hardened with SSRF validation, configurable timeouts, and error handling.
 */
export class SlackNotifier implements NotifierPlugin {
  readonly type = 'SLACK' as const;
  private readonly timeoutMs: number;
  private readonly ssrfOptions?: SsrfValidationOptions;
  private readonly fetch: typeof fetch;

  constructor(options: SlackNotifierOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.ssrfOptions = options.ssrfOptions;
    this.fetch = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async send(
    payload: AlertPayload,
    destination: string,
    _secret?: string
  ): Promise<DeliveryResult> {
    if (!destination || !destination.trim()) {
      return {
        success: false,
        error: 'Slack webhook URL destination cannot be empty',
        sentAt: new Date(),
      };
    }

    // SSRF Validation
    const ssrfResult = await validateSsrf(destination, this.ssrfOptions);
    if (!ssrfResult.isValid) {
      return {
        success: false,
        error: `SSRF validation failed: ${ssrfResult.error}`,
        sentAt: new Date(),
      };
    }

    const slackPayload = buildSlackBlockKitPayload(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetch(destination, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Soroban-Watchdog/0.1.0',
        },
        body: JSON.stringify(slackPayload),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (response.ok) {
        return {
          success: true,
          statusCode: response.status,
          sentAt: new Date(),
        };
      }

      const responseBody = await response.text();
      return {
        success: false,
        statusCode: response.status,
        error: `Slack webhook responded with status ${response.status}: ${responseBody}`,
        sentAt: new Date(),
      };
    } catch (dispatchError: any) {
      clearTimeout(timer);
      const isTimeout = dispatchError.name === 'AbortError';
      const errorMessage = isTimeout
        ? `Slack delivery timed out after ${this.timeoutMs}ms`
        : dispatchError.message ?? 'Unknown Slack dispatch error';

      return {
        success: false,
        error: errorMessage,
        sentAt: new Date(),
      };
    }
  }
}

