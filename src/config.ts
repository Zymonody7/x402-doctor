/**
 * Kite network / asset reference and user-overridable doctor configuration.
 *
 * Provenance for the defaults (checked 2026-12-16):
 *   - gokite-ai/kite-x402-services README, commit 893a27509648b660bbba626b0da59619a94f04ab
 *     "Kite network reference" table:
 *       mainnet eip155:2366, USDC.e (6 decimals), EIP-712 "Bridged USDC (Kite AI)" v2
 *       testnet eip155:2368, pieUSD (18 decimals), EIP-712 "pieUSD" v1
 *   - Kite docs seller guide describes v1 fields and the v2 CAIP-2 form.
 *
 * The v1 short-name aliases below are LOCAL DEFAULTS, not a claim that Kite
 * Passport emits those names. Override them through `--config` if needed.
 */

export const KITE_NETWORKS = ['eip155:2366', 'eip155:2368'] as const;
export type KiteNetwork = (typeof KITE_NETWORKS)[number];

export interface KiteChainConfig {
  network: KiteNetwork;
  chainId: number;
  label: 'mainnet' | 'testnet';
  asset: string;
  symbol: string;
  decimals: number;
  eip712: {
    name: string;
    version: string;
  };
  /** Amounts strictly above this whole-token value produce a warning. */
  warnAboveWholeTokens: number;
}

export interface DoctorConfig {
  chains: Record<KiteNetwork, KiteChainConfig>;
  /** v1 short network name (lowercase) -> CAIP-2 network. */
  v1Aliases: Record<string, KiteNetwork>;
  supportedSchemes: string[];
  timeoutSeconds: {
    min: number;
    max: number;
  };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_CONFIG: DoctorConfig = {
  chains: {
    'eip155:2366': {
      network: 'eip155:2366',
      chainId: 2366,
      label: 'mainnet',
      asset: '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e',
      symbol: 'USDC.e',
      decimals: 6,
      eip712: {
        name: 'Bridged USDC (Kite AI)',
        version: '2',
      },
      warnAboveWholeTokens: 10_000,
    },
    'eip155:2368': {
      network: 'eip155:2368',
      chainId: 2368,
      label: 'testnet',
      asset: '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A',
      symbol: 'pieUSD',
      decimals: 18,
      eip712: {
        name: 'pieUSD',
        version: '1',
      },
      warnAboveWholeTokens: 10_000,
    },
  },
  v1Aliases: {
    kite: 'eip155:2366',
    'kite-mainnet': 'eip155:2366',
    'kite-testnet': 'eip155:2368',
  },
  supportedSchemes: ['exact'],
  timeoutSeconds: {
    min: 1,
    max: 300,
  },
};

export function isKiteNetwork(value: unknown): value is KiteNetwork {
  return value === 'eip155:2366' || value === 'eip155:2368';
}

/**
 * Resolve a challenge's `network` to a configured Kite chain.
 * v2 networks are looked up as exact CAIP-2 identifiers. v1 networks are short
 * names resolved through the configurable alias map.
 */
export function resolveChain(
  network: string,
  version: 1 | 2,
  config: DoctorConfig = DEFAULT_CONFIG,
): KiteChainConfig | undefined {
  if (version === 2) {
    return isKiteNetwork(network) ? config.chains[network] : undefined;
  }
  const mapped = config.v1Aliases[network.toLowerCase()];
  return mapped ? config.chains[mapped] : undefined;
}

export function formatUnits(value: bigint, decimals: number): string {
  if (decimals === 0) return value.toString();
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const digits = absolute.toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  context: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ConfigError(`${context}: unknown key "${key}"`);
    }
  }
}

function parseChainPatch(
  network: KiteNetwork,
  patch: unknown,
  base: KiteChainConfig,
): KiteChainConfig {
  if (!isPlainObject(patch)) {
    throw new ConfigError(`config.chains["${network}"] must be an object`);
  }
  assertKnownKeys(
    patch,
    ['asset', 'symbol', 'decimals', 'eip712', 'warnAboveWholeTokens'],
    `config.chains["${network}"]`,
  );

  const next: KiteChainConfig = {
    ...base,
    eip712: { ...base.eip712 },
  };

  if ('asset' in patch) {
    if (typeof patch.asset !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(patch.asset)) {
      throw new ConfigError(`config.chains["${network}"].asset must be a 20-byte 0x address`);
    }
    next.asset = patch.asset;
  }
  if ('symbol' in patch) {
    if (typeof patch.symbol !== 'string' || patch.symbol.trim() === '') {
      throw new ConfigError(`config.chains["${network}"].symbol must be a non-empty string`);
    }
    next.symbol = patch.symbol;
  }
  if ('decimals' in patch) {
    if (
      typeof patch.decimals !== 'number' ||
      !Number.isInteger(patch.decimals) ||
      patch.decimals < 0 ||
      patch.decimals > 77
    ) {
      throw new ConfigError(`config.chains["${network}"].decimals must be an integer from 0 to 77`);
    }
    next.decimals = patch.decimals;
  }
  if ('warnAboveWholeTokens' in patch) {
    if (
      typeof patch.warnAboveWholeTokens !== 'number' ||
      !Number.isInteger(patch.warnAboveWholeTokens) ||
      patch.warnAboveWholeTokens <= 0
    ) {
      throw new ConfigError(
        `config.chains["${network}"].warnAboveWholeTokens must be a positive integer`,
      );
    }
    next.warnAboveWholeTokens = patch.warnAboveWholeTokens;
  }
  if ('eip712' in patch) {
    if (!isPlainObject(patch.eip712)) {
      throw new ConfigError(`config.chains["${network}"].eip712 must be an object`);
    }
    assertKnownKeys(patch.eip712, ['name', 'version'], `config.chains["${network}"].eip712`);
    for (const field of ['name', 'version'] as const) {
      if (field in patch.eip712) {
        const raw = patch.eip712[field];
        if (typeof raw !== 'string' || raw.trim() === '') {
          throw new ConfigError(
            `config.chains["${network}"].eip712.${field} must be a non-empty string`,
          );
        }
        next.eip712[field] = raw;
      }
    }
  }
  return next;
}

/**
 * Merge a JSON object loaded from `--config` into a config. Only known keys
 * are accepted so typos do not silently disable a check.
 */
export function applyConfigOverrides(
  base: DoctorConfig,
  overrides: unknown,
): DoctorConfig {
  if (!isPlainObject(overrides)) {
    throw new ConfigError('config must be a JSON object');
  }
  assertKnownKeys(overrides, ['chains', 'v1Aliases', 'supportedSchemes', 'timeoutSeconds'], 'config');

  const next: DoctorConfig = {
    chains: {
      'eip155:2366': { ...base.chains['eip155:2366'], eip712: { ...base.chains['eip155:2366'].eip712 } },
      'eip155:2368': { ...base.chains['eip155:2368'], eip712: { ...base.chains['eip155:2368'].eip712 } },
    },
    v1Aliases: { ...base.v1Aliases },
    supportedSchemes: [...base.supportedSchemes],
    timeoutSeconds: { ...base.timeoutSeconds },
  };

  if ('chains' in overrides) {
    if (!isPlainObject(overrides.chains)) {
      throw new ConfigError('config.chains must be an object');
    }
    for (const [network, patch] of Object.entries(overrides.chains)) {
      if (!isKiteNetwork(network)) {
        throw new ConfigError(
          `config.chains["${network}"] is not a supported Kite network (expected eip155:2366 or eip155:2368)`,
        );
      }
      next.chains[network] = parseChainPatch(network, patch, base.chains[network]);
    }
  }

  if ('v1Aliases' in overrides) {
    if (!isPlainObject(overrides.v1Aliases)) {
      throw new ConfigError('config.v1Aliases must be an object');
    }
    for (const [alias, target] of Object.entries(overrides.v1Aliases)) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(alias)) {
        throw new ConfigError(`config.v1Aliases key "${alias}" must be a lowercase short name`);
      }
      if (!isKiteNetwork(target)) {
        throw new ConfigError(`config.v1Aliases["${alias}"] must target eip155:2366 or eip155:2368`);
      }
      next.v1Aliases[alias] = target;
    }
  }

  if ('supportedSchemes' in overrides) {
    if (
      !Array.isArray(overrides.supportedSchemes) ||
      overrides.supportedSchemes.length === 0 ||
      overrides.supportedSchemes.some((scheme) => typeof scheme !== 'string' || scheme.trim() === '')
    ) {
      throw new ConfigError('config.supportedSchemes must be a non-empty array of strings');
    }
    next.supportedSchemes = [...(overrides.supportedSchemes as string[])];
  }

  if ('timeoutSeconds' in overrides) {
    if (!isPlainObject(overrides.timeoutSeconds)) {
      throw new ConfigError('config.timeoutSeconds must be an object');
    }
    assertKnownKeys(overrides.timeoutSeconds, ['min', 'max'], 'config.timeoutSeconds');
    const { min, max } = overrides.timeoutSeconds;
    if (min !== undefined) {
      if (typeof min !== 'number' || !Number.isInteger(min) || min < 1) {
        throw new ConfigError('config.timeoutSeconds.min must be a positive integer');
      }
      next.timeoutSeconds.min = min;
    }
    if (max !== undefined) {
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
        throw new ConfigError('config.timeoutSeconds.max must be a positive integer');
      }
      next.timeoutSeconds.max = max;
    }
    if (next.timeoutSeconds.min > next.timeoutSeconds.max) {
      throw new ConfigError('config.timeoutSeconds.min must not exceed config.timeoutSeconds.max');
    }
  }

  return next;
}
