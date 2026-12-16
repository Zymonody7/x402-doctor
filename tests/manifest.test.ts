import { test, expect, describe } from 'bun:test';
import { checkManifestFile, checkManifestText, type ManifestIssue } from '../src/manifest.ts';
import { MOCK_PAY_TO } from './helpers.ts';

function validManifest(): Record<string, any> {
  return {
    schema: 1,
    name: 'mock-weather',
    display_name: 'Mock Weather Service',
    description: 'A sufficiently long description used for local manifest validation tests.',
    maintainer: { github: 'x402-doctor-example', contact: 'maintainers@example.com' },
    status: 'testnet',
    base_url: 'https://weather.example.com',
    network: 'eip155:2368',
    pay_to: MOCK_PAY_TO,
    upstream: { name: 'mock-weather-api', url: 'https://api.example.com', requires_api_key: false },
    endpoints: [
      {
        method: 'GET',
        path: '/v1/forecast',
        summary: 'Return a synthetic forecast for tests',
        price_usd: '0.001',
        example_request: { query: { city: 'demo' }, headers: { accept: 'application/json' } },
        pitfalls: ['No real upstream is called.'],
      },
    ],
    categories: ['weather', 'data'],
    tags: ['example', 'mock'],
    source: 'custom',
  };
}

function checkWith(mutate: (manifest: Record<string, any>) => void): ReturnType<typeof checkManifestText> {
  const manifest = validManifest();
  mutate(manifest);
  return checkManifestText(JSON.stringify(manifest), 'test.yaml');
}

function paths(issues: ManifestIssue[]): string[] {
  return issues.map((entry) => entry.path);
}

describe('manifest validation - valid inputs', () => {
  test('examples/service.yaml passes', () => {
    const result = checkManifestFile('examples/service.yaml');
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.name).toBe('mock-weather');
    expect(result.status).toBe('testnet');
    expect(result.network).toBe('eip155:2368');
    expect(result.file).toBe('examples/service.yaml');
  });

  test('a baseline valid manifest string passes with zero errors and warnings', () => {
    const result = checkManifestText(JSON.stringify(validManifest()), 'baseline.yaml');
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.summary).toEqual({ errors: 0, warnings: 0 });
  });

  test('a minimal draft manifest without base_url, tags, example_request, source or pitfalls passes', () => {
    const manifest = validManifest();
    manifest.status = 'draft';
    delete manifest.base_url;
    delete manifest.tags;
    delete manifest.source;
    delete manifest.endpoints[0].example_request;
    delete manifest.endpoints[0].pitfalls;
    manifest.categories = ['other'];
    const result = checkManifestText(JSON.stringify(manifest), 'draft.yaml');
    expect(result.ok).toBe(true);
    expect(result.status).toBe('draft');
  });

  test('a live manifest on mainnet passes', () => {
    const result = checkWith((manifest) => {
      manifest.status = 'live';
      manifest.network = 'eip155:2366';
      manifest.base_url = 'https://weather.example.com';
    });
    expect(result.ok).toBe(true);
    expect(result.network).toBe('eip155:2366');
  });
});

describe('manifest validation - parsing and required fields', () => {
  test('reports MF-PARSE for malformed YAML and empty input', () => {
    const malformed = checkManifestText('schema: 1\nname: [unclosed\n');
    expect(malformed.ok).toBe(false);
    expect(malformed.errors[0].code).toBe('MF-PARSE');
    const empty = checkManifestText('   \n');
    expect(empty.ok).toBe(false);
    expect(empty.errors[0].code).toBe('MF-PARSE');
  });

  test('reports MF-TYPE when the root is not a YAML mapping', () => {
    const result = checkManifestText('- just\n- a\n- list\n');
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatchObject({ code: 'MF-TYPE', path: '$' });
  });

  test('reports every missing top-level required field with its path', () => {
    const result = checkWith((manifest) => {
      delete manifest.schema;
      delete manifest.name;
      delete manifest.maintainer;
      delete manifest.endpoints;
      delete manifest.categories;
    });
    expect(result.ok).toBe(false);
    expect(paths(result.errors)).toEqual(
      expect.arrayContaining([
        '$.schema',
        '$.name',
        '$.maintainer',
        '$.endpoints',
        '$.categories',
      ]),
    );
    expect(result.errors.every((entry) => entry.code === 'MF-REQUIRED')).toBe(true);
  });

  test('reports missing maintainer.github and unknown keys at top level and nested objects', () => {
    const result = checkWith((manifest) => {
      manifest.extra_top = true;
      manifest.maintainer = { contact: 'maintainers@example.com', twitter: '@x' };
      manifest.upstream.extra = 1;
      manifest.endpoints[0].secret = true;
      manifest.endpoints[0].example_request.cookies = {};
    });
    expect(result.ok).toBe(false);
    const codesAndPaths = result.errors.map((entry) => `${entry.code}@${entry.path}`);
    expect(codesAndPaths).toContain('MF-REQUIRED@$.maintainer.github');
    expect(codesAndPaths).toContain('MF-UNKNOWN-KEY@$.extra_top');
    expect(codesAndPaths).toContain('MF-UNKNOWN-KEY@$.maintainer.twitter');
    expect(codesAndPaths).toContain('MF-UNKNOWN-KEY@$.upstream.extra');
    expect(codesAndPaths).toContain('MF-UNKNOWN-KEY@$.endpoints[0].secret');
    expect(codesAndPaths).toContain('MF-UNKNOWN-KEY@$.endpoints[0].example_request.cookies');
  });
});

describe('manifest validation - field values', () => {
  test('checks schema, name, display_name and description constraints', () => {
    const cases: Array<[(m: Record<string, any>) => void, string]> = [
      [(m) => (m.schema = 2), '$.schema'],
      [(m) => (m.schema = '1'), '$.schema'],
      [(m) => (m.name = 'Bad_Name'), '$.name'],
      [(m) => (m.name = 'a'), '$.name'],
      [(m) => (m.display_name = 'x'), '$.display_name'],
      [(m) => (m.description = 'too short'), '$.description'],
      [(m) => (m.maintainer.github = '-bad'), '$.maintainer.github'],
      [(m) => (m.maintainer.contact = 'not-an-email'), '$.maintainer.contact'],
    ];
    for (const [mutate, path] of cases) {
      const result = checkWith(mutate);
      expect(result.ok).toBe(false);
      expect(paths(result.errors)).toContain(path);
    }
  });

  test('checks status/network enums and pay_to address shape', () => {
    const result = checkWith((manifest) => {
      manifest.status = 'production';
      manifest.network = 'eip155:1';
      manifest.pay_to = 123;
    });
    expect(result.ok).toBe(false);
    expect(paths(result.errors)).toEqual(
      expect.arrayContaining(['$.status', '$.network', '$.pay_to']),
    );
    const badAddress = checkWith((m) => (m.pay_to = '0x1234'));
    expect(badAddress.ok).toBe(false);
    expect(paths(badAddress.errors)).toContain('$.pay_to');
  });

  test('enforces base_url as an https origin without path or trailing slash', () => {
    for (const badUrl of [
      'http://weather.example.com',
      'https://weather.example.com/',
      'https://weather.example.com/v1',
      'https://weather.example.com/api?x=1'.replace('?x=1', '/'),
    ]) {
      const result = checkWith((manifest) => (manifest.base_url = badUrl));
      expect(result.ok).toBe(false);
      expect(paths(result.errors)).toContain('$.base_url');
    }
  });

  test('enforces status/network/base_url conditional rules', () => {
    const testnetOnMainnet = checkWith((manifest) => {
      manifest.status = 'testnet';
      manifest.network = 'eip155:2366';
    });
    expect(testnetOnMainnet.ok).toBe(false);
    expect(testnetOnMainnet.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MF-CONDITIONAL', path: '$.network' }),
      ]),
    );

    const liveOnTestnet = checkWith((manifest) => {
      manifest.status = 'live';
      manifest.network = 'eip155:2368';
    });
    expect(liveOnTestnet.ok).toBe(false);
    expect(liveOnTestnet.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MF-CONDITIONAL', path: '$.network' }),
      ]),
    );

    const missingBaseUrl = checkWith((manifest) => {
      delete manifest.base_url;
    });
    expect(missingBaseUrl.ok).toBe(false);
    expect(paths(missingBaseUrl.errors)).toContain('$.base_url');
    expect(
      missingBaseUrl.errors.some((entry) => entry.path === '$.base_url' && entry.code === 'MF-REQUIRED'),
    ).toBe(true);
  });

  test('validates upstream fields and https URLs', () => {
    const result = checkWith((manifest) => {
      manifest.upstream = { name: 42, url: 'http://api.example.com', requires_api_key: 'yes', terms_url: 'ftp://x' };
    });
    expect(result.ok).toBe(false);
    const pathsFound = paths(result.errors);
    expect(pathsFound).toEqual(
      expect.arrayContaining([
        '$.upstream.name',
        '$.upstream.url',
        '$.upstream.requires_api_key',
        '$.upstream.terms_url',
      ]),
    );
    const missing = checkWith((m) => {
      m.upstream = {};
    });
    expect(paths(missing.errors)).toEqual(expect.arrayContaining(['$.upstream.name', '$.upstream.url']));
  });
});

describe('manifest validation - endpoints, categories, tags and source', () => {
  test('validates endpoint array length, required fields, method, path, summary and price', () => {
    const empty = checkWith((manifest) => (manifest.endpoints = []));
    expect(empty.ok).toBe(false);
    expect(paths(empty.errors)).toContain('$.endpoints');
    const tooMany = checkWith((manifest) => {
      manifest.endpoints = Array.from({ length: 51 }, () => ({ ...validManifest().endpoints[0] }));
    });
    expect(tooMany.ok).toBe(false);

    const mutations: Array<[(endpoint: Record<string, any>) => void, string]> = [
      [(e) => (e.method = 'TRACE'), 'method'],
      [(e) => (e.path = '/api/weather'), 'path'],
      [(e) => (e.path = '/v1/weather?city=x'), 'path'],
      [(e) => (e.summary = 'short'), 'summary'],
      [(e) => (e.price_usd = '0.0000001'), 'price_usd'],
      [(e) => (e.price_usd = 0.001), 'price_usd'],
      [(e) => (e.price_usd = '-1'), 'price_usd'],
      [(e) => delete e.method, 'method'],
      [(e) => delete e.price_usd, 'price_usd'],
    ];
    for (const [mutate, field] of mutations) {
      const result = checkWith((manifest) => mutate(manifest.endpoints[0]));
      expect(result.ok).toBe(false);
      expect(paths(result.errors)).toContain(`$.endpoints[0].${field}`);
    }
  });

  test('accepts free price 0 and up to six decimal digits, rejects invalid example_request and pitfalls', () => {
    const free = checkWith((m) => {
      m.endpoints[0].price_usd = '0';
      m.endpoints[0].example_request = { body: { any: true } };
      m.endpoints[0].pitfalls = ['ok'];
    });
    expect(free.ok).toBe(true);

    const bad = checkWith((m) => {
      m.endpoints[0].example_request = { query: 'not-object', headers: [] };
      m.endpoints[0].pitfalls = [123, 'x'.repeat(201)];
    });
    expect(bad.ok).toBe(false);
    expect(paths(bad.errors)).toEqual(
      expect.arrayContaining([
        '$.endpoints[0].example_request.query',
        '$.endpoints[0].example_request.headers',
        '$.endpoints[0].pitfalls[0]',
        '$.endpoints[0].pitfalls[1]',
      ]),
    );
  });

  test('validates categories count/enum and tags count/pattern', () => {
    const cases: Array<[(m: Record<string, any>) => void, string]> = [
      [(m) => (m.categories = []), '$.categories'],
      [(m) => (m.categories = ['ai', 'data', 'web', 'other']), '$.categories'],
      [(m) => (m.categories = ['weather', 'not-a-category']), '$.categories[1]'],
      [(m) => (m.tags = Array.from({ length: 11 }, (_, i) => `tag-${i}`)), '$.tags'],
      [(m) => (m.tags = ['UPPER']), '$.tags[0]'],
      [(m) => (m.tags = ['x']), '$.tags[0]'],
      [(m) => (m.tags = 'not-array'), '$.tags'],
    ];
    for (const [mutate, path] of cases) {
      const result = checkWith(mutate);
      expect(result.ok).toBe(false);
      expect(paths(result.errors)).toContain(path);
    }
  });

  test('validates source enum', () => {
    expect(checkWith((m) => (m.source = 'custom')).ok).toBe(true);
    const invalid = checkWith((m) => (m.source = 'rust-axum'));
    expect(invalid.ok).toBe(false);
    expect(paths(invalid.errors)).toContain('$.source');
  });

  test('parses real YAML block syntax from examples/service.yaml shape', () => {
    const text = `schema: 1
name: yaml-example
display_name: YAML Example Service
description: "A real YAML block mapping with a quoted description and nested objects."
maintainer:
  github: x402-doctor-example
status: draft
network: eip155:2368
pay_to: "${MOCK_PAY_TO}"
upstream:
  name: example-upstream
  url: https://api.example.com
endpoints:
  - method: GET
    path: /v1/example
    summary: Return an example response
    price_usd: "0.001"
categories:
  - data
tags:
  - example
`;
    const result = checkManifestText(text, 'inline.yaml');
    expect(result.ok).toBe(true);
    expect(result.name).toBe('yaml-example');
    expect(result.status).toBe('draft');
  });
});
