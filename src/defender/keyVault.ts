import { Keypair } from '@stellar/stellar-sdk';
import { config } from '../config/env.js';
import { logger } from '../observability/logger.js';
import { decrypt } from '../db/encryption.js';

export interface KeyVaultOptions {
  secretKey?: string;
  encryptedSecretKey?: string;
}

/**
 * Masks a secret key for safe logging, preserving only the first 4 and last 4 characters
 * (e.g. `SABC***...***WXYZ`) so private keys can never leak into terminal or observability logs.
 */
export function maskSecretKey(secretKey?: string | null): string {
  const trimmed = secretKey?.trim();
  if (!trimmed || trimmed.length <= 8) {
    return '***';
  }
  return `${trimmed.slice(0, 4)}***...***${trimmed.slice(-4)}`;
}

/**
 * DefenderKeyVault
 * Manages the dedicated Guardian / Defender signing keypair responsible for
 * executing on-chain emergency circuit-breakers and pause invocations.
 */
export class DefenderKeyVault {
  private keypair: Keypair | null = null;
  private readonly configured: boolean = false;
  private readonly maskedSecret: string = '***';

  constructor(options: KeyVaultOptions = {}) {
    const rawSecret =
      options.secretKey ??
      (options.encryptedSecretKey
        ? this.decryptSecret(options.encryptedSecretKey)
        : config.DEFENDER_SECRET_KEY);

    if (rawSecret && rawSecret.trim()) {
      const trimmed = rawSecret.trim();
      const masked = maskSecretKey(trimmed);
      try {
        if (!trimmed.startsWith('S') || trimmed.length !== 56) {
          throw new Error('Invalid Stellar secret key format. Must be 56 characters starting with S.');
        }
        this.keypair = Keypair.fromSecret(trimmed);
        this.configured = true;
        this.maskedSecret = masked;
        logger.info(
          { publicKey: this.keypair.publicKey(), maskedSecretKey: masked },
          '[KeyVault] Defender Keypair successfully initialized'
        );
        logger.debug(
          { publicKey: this.keypair.publicKey(), maskedSecretKey: masked, configured: true },
          '[KeyVault] Defender key configuration loaded'
        );
      } catch (err: any) {
        logger.error(
          { err, maskedSecretKey: masked },
          `[KeyVault] Failed to parse defender secret key: ${err.message}`
        );
        this.keypair = Keypair.random();
        this.configured = false;
      }
    } else {
      // In test/local environments where no DEFENDER_SECRET_KEY is specified, generate a random ephemeral keypair
      this.keypair = Keypair.random();
      this.configured = false;
      logger.info(
        { publicKey: this.keypair.publicKey() },
        '[KeyVault] No DEFENDER_SECRET_KEY configured; running in simulation/ephemeral mode'
      );
      logger.debug(
        { publicKey: this.keypair.publicKey(), maskedSecretKey: '***', configured: false },
        '[KeyVault] Defender key configuration loaded in ephemeral mode'
      );
    }
  }

  private decryptSecret(encryptedSecret: string): string | undefined {
    try {
      return decrypt(encryptedSecret);
    } catch (err: any) {
      logger.error({ err }, '[KeyVault] Failed to decrypt encrypted defender secret key');
      return undefined;
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  getPublicKey(): string {
    return this.keypair!.publicKey();
  }

  getKeypair(): Keypair {
    return this.keypair!;
  }

  getMaskedSecretKey(): string {
    return this.maskedSecret;
  }
}

// Singleton instance
let defaultVault: DefenderKeyVault | null = null;

export function getDefenderKeyVault(options?: KeyVaultOptions): DefenderKeyVault {
  if (!defaultVault || options) {
    defaultVault = new DefenderKeyVault(options);
  }
  return defaultVault;
}
