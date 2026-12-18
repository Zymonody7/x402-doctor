import { readFileSync } from 'node:fs';
import { DoctorOperationalError } from './errors.ts';

/**
 * Dependency-free validator for the Kite x402 service manifest
 * (`services/<name>/service.yaml`), matching the core rules of the official
 * schema at gokite-ai/kite-x402-services commit 893a2750:
 *   schema/service.schema.json
 *
 * YAML parsing uses Bun's built-in parser (Bun >= 1.4); no runtime packages.
 */

export interface ManifestIssue {
  code: string;
  path: string;
  message: string;
}

export interface ManifestExampleRequest {
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
}

export interface ManifestEndpoint {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  summary: string;
  price_usd: string;
  example_request?: ManifestExampleRequest;
  pitfalls?: string[];
}

/** Validated manifest fields consumed by `scan-manifest` (only present when `check.ok`). */
export interface ParsedManifest {
  file: string;
  schema: 1;
  name: string;
  display_name: string;
  description: string;
  status: 'draft' | 'testnet' | 'live';
  base_url: string | null;
  network: 'eip155:2366' | 'eip155:2368';
  pay_to: string;
  endpoints: ManifestEndpoint[];
  categories: string[];
  tags?: string[];
  source?: string;
}

export interface ManifestParseOutcome {
  check: ManifestCheckResult;
  manifest: ParsedManifest | null;
}

export interface ManifestCheckResult {
  ok: boolean;
  file: string;
  name: string | null;
  status: string | null;
  network: string | null;
  errors: ManifestIssue[];
  warnings: ManifestIssue[];
  summary: {
    errors: number;
    warnings: number;
  };
}

const TOP_KEYS = [
  'schema',
  'name',
  'display_name',
  'description',
  'maintainer',
  'status',
  'base_url',
  'network',
  'pay_to',
  'upstream',
  'endpoints',
  'categories',
  'tags',
  'source',
] as const;

const REQUIRED_TOP = [
  'schema',
  'name',
  'display_name',
  'description',
  'maintainer',
  'status',
  'network',
  'pay_to',
  'upstream',
  'endpoints',
  'categories',
] as const;

const STATUS_VALUES = ['draft', 'testnet', 'live'] as const;
const NETWORK_VALUES = ['eip155:2366', 'eip155:2368'] as const;
const METHOD_VALUES = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const CATEGORY_VALUES = [
  'ai',
  'data',
  'finance',
  'geo',
  'media',
  'messaging',
  'search',
  'shopping',
  'weather',
  'web',
  'other',
] as const;
const SOURCE_VALUES = ['go-gin', 'typescript-express', 'custom'] as const;

const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const GITHUB_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_NO_PATH_RE = /^https:\/\/[^/\s]+$/;
const HTTPS_URL_RE = /^https:\/\//;
const ENDPOINT_PATH_RE = /^\/v1\/[^\s?#]*$/;
const PRICE_RE = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/;
const TAG_RE = /^[a-z0-9-]{2,30}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function issue(code: string, path: string, message: string): ManifestIssue {
  return { code, path, message };
}

function checkUnknownKeys(
  object: Record<string, unknown>,
  allowed: readonly string[],
  basePath: string,
  errors: ManifestIssue[],
): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      errors.push(issue('MF-UNKNOWN-KEY', `${basePath}.${key}`, `unknown key "${key}"`));
    }
  }
}

function checkStringLength(
  value: unknown,
  path: string,
  min: number,
  max: number,
  errors: ManifestIssue[],
): void {
  if (typeof value !== 'string') {
    errors.push(issue('MF-TYPE', path, 'must be a string'));
    return;
  }
  if (value.length < min || value.length > max) {
    errors.push(issue('MF-VALUE', path, `length must be between ${min} and ${max} characters`));
  }
}

function validateMaintainer(value: unknown, errors: ManifestIssue[]): void {
  if (!isPlainObject(value)) {
    errors.push(issue('MF-TYPE', '$.maintainer', 'must be an object with a github handle'));
    return;
  }
  checkUnknownKeys(value, ['github', 'contact'], '$.maintainer', errors);
  if (value.github === undefined) {
    errors.push(issue('MF-REQUIRED', '$.maintainer.github', 'github handle is required'));
  } else if (typeof value.github !== 'string' || !GITHUB_RE.test(value.github)) {
    errors.push(issue('MF-VALUE', '$.maintainer.github', 'must be a valid GitHub login'));
  }
  if (value.contact !== undefined) {
    if (typeof value.contact !== 'string' || !EMAIL_RE.test(value.contact)) {
      errors.push(issue('MF-VALUE', '$.maintainer.contact', 'must be an email address'));
    }
  }
}

function validateUpstream(value: unknown, errors: ManifestIssue[]): void {
  if (!isPlainObject(value)) {
    errors.push(issue('MF-TYPE', '$.upstream', 'must be an object'));
    return;
  }
  checkUnknownKeys(
    value,
    ['name', 'url', 'requires_api_key', 'terms_url'],
    '$.upstream',
    errors,
  );
  for (const required of ['name', 'url']) {
    if (value[required] === undefined) {
      errors.push(issue('MF-REQUIRED', `$.upstream.${required}`, `${required} is required`));
    }
  }
  if (value.name !== undefined && typeof value.name !== 'string') {
    errors.push(issue('MF-TYPE', '$.upstream.name', 'must be a string'));
  }
  if (value.url !== undefined) {
    if (typeof value.url !== 'string' || !HTTPS_URL_RE.test(value.url)) {
      errors.push(issue('MF-VALUE', '$.upstream.url', 'must be an https:// URL'));
    }
  }
  if (value.requires_api_key !== undefined && typeof value.requires_api_key !== 'boolean') {
    errors.push(issue('MF-TYPE', '$.upstream.requires_api_key', 'must be a boolean'));
  }
  if (value.terms_url !== undefined) {
    if (typeof value.terms_url !== 'string' || !HTTPS_URL_RE.test(value.terms_url)) {
      errors.push(issue('MF-VALUE', '$.upstream.terms_url', 'must be an https:// URL'));
    }
  }
}

function validateExampleRequest(value: unknown, path: string, errors: ManifestIssue[]): void {
  if (!isPlainObject(value)) {
    errors.push(issue('MF-TYPE', path, 'must be an object'));
    return;
  }
  checkUnknownKeys(value, ['query', 'headers', 'body'], path, errors);
  if (value.query !== undefined && !isPlainObject(value.query)) {
    errors.push(issue('MF-TYPE', `${path}.query`, 'must be an object'));
  }
  if (value.headers !== undefined && !isPlainObject(value.headers)) {
    errors.push(issue('MF-TYPE', `${path}.headers`, 'must be an object'));
  }
}

function validateEndpoints(value: unknown, errors: ManifestIssue[]): void {
  if (!Array.isArray(value)) {
    errors.push(issue('MF-TYPE', '$.endpoints', 'must be an array'));
    return;
  }
  if (value.length < 1 || value.length > 50) {
    errors.push(issue('MF-VALUE', '$.endpoints', 'must contain between 1 and 50 endpoints'));
  }
  value.forEach((endpoint, index) => {
    const base = `$.endpoints[${index}]`;
    if (!isPlainObject(endpoint)) {
      errors.push(issue('MF-TYPE', base, 'each endpoint must be an object'));
      return;
    }
    checkUnknownKeys(
      endpoint,
      ['method', 'path', 'summary', 'price_usd', 'example_request', 'pitfalls'],
      base,
      errors,
    );
    for (const required of ['method', 'path', 'summary', 'price_usd']) {
      if (endpoint[required] === undefined) {
        errors.push(issue('MF-REQUIRED', `${base}.${required}`, `${required} is required`));
      }
    }
    if (endpoint.method !== undefined) {
      if (typeof endpoint.method !== 'string' || !(METHOD_VALUES as readonly string[]).includes(endpoint.method)) {
        errors.push(
          issue('MF-VALUE', `${base}.method`, `must be one of ${METHOD_VALUES.join(', ')}`),
        );
      }
    }
    if (endpoint.path !== undefined) {
      if (typeof endpoint.path !== 'string' || !ENDPOINT_PATH_RE.test(endpoint.path)) {
        errors.push(issue('MF-VALUE', `${base}.path`, 'must match ^/v1/... without whitespace, ? or #'));
      }
    }
    if (endpoint.summary !== undefined) {
      checkStringLength(endpoint.summary, `${base}.summary`, 10, 200, errors);
    }
    if (endpoint.price_usd !== undefined) {
      if (
        typeof endpoint.price_usd !== 'string' ||
        !PRICE_RE.test(endpoint.price_usd)
      ) {
        errors.push(
          issue(
            'MF-VALUE',
            `${base}.price_usd`,
            'must be a quoted decimal USD string with at most 6 fractional digits',
          ),
        );
      }
    }
    if (endpoint.example_request !== undefined) {
      validateExampleRequest(endpoint.example_request, `${base}.example_request`, errors);
    }
    if (endpoint.pitfalls !== undefined) {
      if (!Array.isArray(endpoint.pitfalls)) {
        errors.push(issue('MF-TYPE', `${base}.pitfalls`, 'must be an array of strings'));
      } else {
        endpoint.pitfalls.forEach((pitfall, pitfallIndex) => {
          if (typeof pitfall !== 'string') {
            errors.push(issue('MF-TYPE', `${base}.pitfalls[${pitfallIndex}]`, 'must be a string'));
          } else if (pitfall.length > 200) {
            errors.push(
              issue('MF-VALUE', `${base}.pitfalls[${pitfallIndex}]`, 'must be at most 200 characters'),
            );
          }
        });
      }
    }
  });
}

function validateEnumArray(
  value: unknown,
  path: string,
  allowed: readonly string[],
  minItems: number,
  maxItems: number,
  errors: ManifestIssue[],
  itemPattern?: RegExp,
): void {
  if (!Array.isArray(value)) {
    errors.push(issue('MF-TYPE', path, 'must be an array'));
    return;
  }
  if (value.length < minItems || value.length > maxItems) {
    errors.push(
      issue('MF-VALUE', path, `must contain between ${minItems} and ${maxItems} items`),
    );
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string') {
      errors.push(issue('MF-TYPE', `${path}[${index}]`, 'must be a string'));
      return;
    }
    if (!allowed.includes(item)) {
      errors.push(issue('MF-VALUE', `${path}[${index}]`, `must be one of ${allowed.join(', ')}`));
      return;
    }
    if (itemPattern && !itemPattern.test(item)) {
      errors.push(issue('MF-VALUE', `${path}[${index}]`, `must match ${itemPattern}`));
    }
  });
}

function validateTags(value: unknown, errors: ManifestIssue[]): void {
  if (!Array.isArray(value)) {
    errors.push(issue('MF-TYPE', '$.tags', 'must be an array'));
    return;
  }
  if (value.length > 10) {
    errors.push(issue('MF-VALUE', '$.tags', 'must contain at most 10 tags'));
  }
  value.forEach((tag, index) => {
    if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
      errors.push(
        issue('MF-VALUE', `$.tags[${index}]`, 'must match ^[a-z0-9-]{2,30}$'),
      );
    }
  });
}

export function checkManifestText(text: string, file = '<text>'): ManifestCheckResult {
  const errors: ManifestIssue[] = [];
  const warnings: ManifestIssue[] = [];
  let raw: unknown;

  if (typeof text !== 'string' || text.trim() === '') {
    errors.push(issue('MF-PARSE', '$', 'manifest is empty'));
    return finish(file, null, null, null, errors, warnings);
  }

  try {
    raw = Bun.YAML.parse(text);
  } catch (error) {
    errors.push(
      issue(
        'MF-PARSE',
        '$',
        `YAML parse failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return finish(file, null, null, null, errors, warnings);
  }

  if (!isPlainObject(raw)) {
    errors.push(issue('MF-TYPE', '$', 'manifest must be a YAML mapping/object'));
    return finish(file, null, null, null, errors, warnings);
  }

  const name = typeof raw.name === 'string' ? raw.name : null;
  const status = typeof raw.status === 'string' ? raw.status : null;
  const network = typeof raw.network === 'string' ? raw.network : null;

  checkUnknownKeys(raw, TOP_KEYS, '$', errors);
  for (const required of REQUIRED_TOP) {
    if (raw[required] === undefined) {
      errors.push(issue('MF-REQUIRED', `$.${required}`, `${required} is required`));
    }
  }

  if (raw.schema !== undefined && raw.schema !== 1) {
    errors.push(issue('MF-VALUE', '$.schema', 'must be the integer 1'));
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) {
      errors.push(
        issue('MF-VALUE', '$.name', 'must match ^[a-z0-9][a-z0-9-]{1,63}$'),
      );
    }
  }
  if (raw.display_name !== undefined) {
    checkStringLength(raw.display_name, '$.display_name', 2, 80, errors);
  }
  if (raw.description !== undefined) {
    checkStringLength(raw.description, '$.description', 20, 500, errors);
  }
  if (raw.maintainer !== undefined) validateMaintainer(raw.maintainer, errors);

  if (raw.status !== undefined) {
    if (typeof raw.status !== 'string' || !(STATUS_VALUES as readonly string[]).includes(raw.status)) {
      errors.push(issue('MF-VALUE', '$.status', `must be one of ${STATUS_VALUES.join(', ')}`));
    }
  }
  if (raw.network !== undefined) {
    if (typeof raw.network !== 'string' || !(NETWORK_VALUES as readonly string[]).includes(raw.network)) {
      errors.push(issue('MF-VALUE', '$.network', `must be one of ${NETWORK_VALUES.join(', ')}`));
    }
  }
  if (raw.pay_to !== undefined) {
    if (typeof raw.pay_to !== 'string' || !ADDRESS_RE.test(raw.pay_to)) {
      errors.push(
        issue(
          'MF-VALUE',
          '$.pay_to',
          'must be a quoted 0x-prefixed 40-hex-character address string',
        ),
      );
    }
  }
  if (raw.base_url !== undefined) {
    if (typeof raw.base_url !== 'string' || !URL_NO_PATH_RE.test(raw.base_url)) {
      errors.push(
        issue('MF-VALUE', '$.base_url', 'must be an https:// origin with no path, query or trailing slash'),
      );
    }
  }
  if (raw.upstream !== undefined) validateUpstream(raw.upstream, errors);
  if (raw.endpoints !== undefined) validateEndpoints(raw.endpoints, errors);
  if (raw.categories !== undefined) {
    validateEnumArray(raw.categories, '$.categories', CATEGORY_VALUES, 1, 3, errors);
  }
  if (raw.tags !== undefined) validateTags(raw.tags, errors);
  if (raw.source !== undefined) {
    if (typeof raw.source !== 'string' || !(SOURCE_VALUES as readonly string[]).includes(raw.source)) {
      errors.push(issue('MF-VALUE', '$.source', `must be one of ${SOURCE_VALUES.join(', ')}`));
    }
  }

  // Conditional rules from the official schema's allOf clauses.
  if (raw.status === 'live' || raw.status === 'testnet') {
    if (raw.base_url === undefined) {
      errors.push(
        issue('MF-REQUIRED', '$.base_url', `base_url is required when status is ${raw.status}`),
      );
    }
    if (raw.status === 'live' && raw.network !== 'eip155:2366') {
      errors.push(issue('MF-CONDITIONAL', '$.network', 'status live requires network eip155:2366'));
    }
    if (raw.status === 'testnet' && raw.network !== 'eip155:2368') {
      errors.push(
        issue('MF-CONDITIONAL', '$.network', 'status testnet requires network eip155:2368'),
      );
    }
  }

  return finish(file, name, status, network, errors, warnings);
}

function finish(
  file: string,
  name: string | null,
  status: string | null,
  network: string | null,
  errors: ManifestIssue[],
  warnings: ManifestIssue[],
): ManifestCheckResult {
  return {
    ok: errors.length === 0,
    file,
    name,
    status,
    network,
    errors,
    warnings,
    summary: { errors: errors.length, warnings: warnings.length },
  };
}

export function checkManifestFile(file: string): ManifestCheckResult {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new DoctorOperationalError(
      'FILE_READ_FAILED',
      `could not read manifest ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return checkManifestText(text, file);
}

function buildParsedManifest(raw: Record<string, unknown>, file: string): ParsedManifest {
  const rawEndpoints = raw.endpoints as Array<Record<string, unknown>>;
  const endpoints: ManifestEndpoint[] = rawEndpoints.map((endpoint) => {
    const example = endpoint.example_request as Record<string, unknown> | undefined;
    const exampleRequest: ManifestExampleRequest | undefined =
      example === undefined
        ? undefined
        : {
            ...(example.query !== undefined ? { query: example.query as Record<string, unknown> } : {}),
            ...(example.headers !== undefined
              ? { headers: example.headers as Record<string, unknown> }
              : {}),
            ...(example.body !== undefined ? { body: example.body } : {}),
          };
    return {
      method: endpoint.method as ManifestEndpoint['method'],
      path: endpoint.path as string,
      summary: endpoint.summary as string,
      price_usd: endpoint.price_usd as string,
      ...(exampleRequest !== undefined ? { example_request: exampleRequest } : {}),
      ...(endpoint.pitfalls !== undefined ? { pitfalls: endpoint.pitfalls as string[] } : {}),
    };
  });

  return {
    file,
    schema: 1,
    name: raw.name as string,
    display_name: raw.display_name as string,
    description: raw.description as string,
    status: raw.status as ParsedManifest['status'],
    base_url: typeof raw.base_url === 'string' ? raw.base_url : null,
    network: raw.network as ParsedManifest['network'],
    pay_to: raw.pay_to as string,
    endpoints,
    categories: raw.categories as string[],
    ...(raw.tags !== undefined ? { tags: raw.tags as string[] } : {}),
    ...(raw.source !== undefined ? { source: raw.source as string } : {}),
  };
}

/**
 * Validate a manifest and, when it is valid, return the typed fields needed by
 * `scan-manifest`. An invalid manifest yields `manifest: null` and the same
 * `check` result as `checkManifestText` (no throw).
 */
export function parseManifestText(text: string, file = '<text>'): ManifestParseOutcome {
  const check = checkManifestText(text, file);
  if (!check.ok) return { check, manifest: null };
  const raw = Bun.YAML.parse(text) as Record<string, unknown>;
  return { check, manifest: buildParsedManifest(raw, file) };
}

export function parseManifestFile(file: string): ManifestParseOutcome {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new DoctorOperationalError(
      'FILE_READ_FAILED',
      `could not read manifest ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseManifestText(text, file);
}
