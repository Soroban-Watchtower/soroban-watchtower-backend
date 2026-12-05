import { AsyncLocalStorage } from 'node:async_hooks';
import { rpc } from '@stellar/stellar-sdk';
import { config } from '../config/env.js';

export const DEFAULT_RPC_TIMEOUT_MS = 15000;

const activeRpcSignal = new AsyncLocalStorage<AbortSignal>();
let axiosInterceptorInstalled = false;

/**
 * Installs a single request interceptor on Stellar SDK's shared AxiosClient
 * so every outbound Soroban RPC request carries an AbortSignal timeout guard.
 */
function ensureAxiosTimeoutInterceptor(): void {
  if (axiosInterceptorInstalled || !rpc.AxiosClient?.interceptors?.request) {
    return;
  }

  axiosInterceptorInstalled = true;
  rpc.AxiosClient.interceptors.request.use((reqConfig) => {
    if (!reqConfig.signal) {
      reqConfig.signal = activeRpcSignal.getStore() ?? AbortSignal.timeout(DEFAULT_RPC_TIMEOUT_MS);
    }
    if (!reqConfig.timeout) {
      reqConfig.timeout = DEFAULT_RPC_TIMEOUT_MS;
    }
    return reqConfig;
  });
}

/**
 * Races an async operation against an AbortSignal so hung transports abort cleanly.
 */
async function withAbortTimeout<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('RPC request timed out');
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('RPC request aborted due to timeout')
      );
    };

    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export interface RpcBackoffOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  jitter?: boolean;
}

export interface GetEventsParams {
  filters?: rpc.Api.EventFilter[];
  startLedger?: number;
  cursor?: string;
  limit?: number;
}

export interface SorobanRpcClientOptions {
  rpcUrl?: string;
  backoff?: RpcBackoffOptions;
  serverInstance?: rpc.Server;
  requestTimeoutMs?: number;
}

/**
 * Checks whether an error from the Soroban RPC server or network is retryable.
 * Includes HTTP 429 (Too Many Requests), 5xx server errors, and network transport timeouts.
 */
export function isRetryableRpcError(error: any): boolean {
  if (!error) return false;

  if (
    error.name === 'TimeoutError' ||
    error.name === 'AbortError' ||
    error.name === 'CanceledError' ||
    error.code === 'ERR_CANCELED'
  ) {
    return true;
  }

  const status = error.status || error.statusCode || error.response?.status;
  if (status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }

  const code = error.code || error.response?.data?.error?.code;
  if (code === -32000 || code === -32005 || code === 429) {
    return true;
  }

  const message = String(error.message || '').toLowerCase();
  return (
    message.includes('429') ||
    message.includes('too many requests') ||
    message.includes('rate limit') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('timeout') ||
    message.includes('aborted') ||
    message.includes('socket hang up') ||
    message.includes('fetch failed') ||
    message.includes('bad gateway') ||
    message.includes('service unavailable') ||
    message.includes('gateway timeout') ||
    message.includes('network')
  );
}

/**
 * Calculates exponential backoff delay with jitter.
 * Defaults to: 1s, 2s, 4s, 8s, up to 30s.
 */
export function calculateBackoffDelay(
  attempt: number,
  initialDelayMs: number = 1000,
  maxDelayMs: number = 30000,
  backoffFactor: number = 2,
  jitter: boolean = true
): number {
  const exponentialDelay = initialDelayMs * Math.pow(backoffFactor, attempt);
  const cappedDelay = Math.min(exponentialDelay, maxDelayMs);

  if (!jitter) {
    return cappedDelay;
  }

  // Jitter factor of +/- 20%
  const jitterRange = cappedDelay * 0.2;
  const randomizedOffset = (Math.random() * 2 - 1) * jitterRange;
  return Math.max(0, Math.floor(cappedDelay + randomizedOffset));
}

/**
 * High-resilience wrapper around @stellar/stellar-sdk's rpc.Server.
 * Provides cursor-based event fetching, ledger queries, and exponential backoff on 429 / 5xx errors.
 */
export class SorobanRpcClient {
  public readonly server: rpc.Server;
  public readonly rpcUrl: string;
  public readonly requestTimeoutMs: number;
  private readonly backoffConfig: Required<RpcBackoffOptions>;

  constructor(options: SorobanRpcClientOptions = {}) {
    ensureAxiosTimeoutInterceptor();
    this.rpcUrl = options.rpcUrl || config.SOROBAN_RPC_URL;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.server = options.serverInstance || new rpc.Server(this.rpcUrl, { allowHttp: true });

    this.backoffConfig = {
      maxRetries: options.backoff?.maxRetries ?? 5,
      initialDelayMs: options.backoff?.initialDelayMs ?? 1000,
      maxDelayMs: options.backoff?.maxDelayMs ?? 30000,
      backoffFactor: options.backoff?.backoffFactor ?? 2,
      jitter: options.backoff?.jitter ?? true,
    };
  }

  /**
   * Executes an asynchronous RPC operation with an AbortSignal timeout guard
   * and exponential backoff on retryable errors.
   */
  public async executeWithRetry<T>(
    operationName: string,
    operation: (signal: AbortSignal) => Promise<T>,
    customBackoff?: RpcBackoffOptions
  ): Promise<T> {
    const opts = { ...this.backoffConfig, ...customBackoff };
    let attempt = 0;

    while (true) {
      const signal = AbortSignal.timeout(this.requestTimeoutMs);
      try {
        return await activeRpcSignal.run(signal, () =>
          withAbortTimeout(operation(signal), signal)
        );
      } catch (error: any) {
        attempt++;

        const isRetryable = isRetryableRpcError(error);
        if (!isRetryable || attempt > opts.maxRetries) {
          throw error;
        }

        const delay = calculateBackoffDelay(
          attempt - 1,
          opts.initialDelayMs,
          opts.maxDelayMs,
          opts.backoffFactor,
          opts.jitter
        );

        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Fetches the latest ledger sequence and metadata from the Soroban RPC server.
   */
  public async getLatestLedger(): Promise<rpc.Api.GetLatestLedgerResponse> {
    return this.executeWithRetry('getLatestLedger', () => this.server.getLatestLedger());
  }

  /**
   * Fetches events with pagination and filters.
   * Note: In Soroban RPC, if `cursor` is provided, `startLedger` must NOT be sent.
   */
  public async getEvents(params: GetEventsParams): Promise<rpc.Api.GetEventsResponse> {
    const request: rpc.Server.GetEventsRequest = {
      filters: params.filters || [],
      limit: params.limit,
    };

    if (params.cursor) {
      request.cursor = params.cursor;
    } else if (params.startLedger !== undefined) {
      request.startLedger = params.startLedger;
    }

    return this.executeWithRetry('getEvents', () => this.server.getEvents(request));
  }
}

/**
 * Factory helper to instantiate SorobanRpcClient.
 */
export function createRpcClient(options?: SorobanRpcClientOptions): SorobanRpcClient {
  return new SorobanRpcClient(options);
}
