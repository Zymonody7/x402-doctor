#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import {
  ConfigError,
  DEFAULT_CONFIG,
  applyConfigOverrides,
  type DoctorConfig,
  type KiteNetwork,
} from './config.ts';
import {
  checkCatalog,
  formatCatalogHumanReport,
  formatCatalogJsonReport,
} from './check-catalog.ts';
import { DoctorOperationalError } from './errors.ts';
import {
  DEFAULT_CHAIN_CHECK_NETWORK,
  DEFAULT_RPC_URLS,
  checkChain,
  formatChainHumanReport,
  formatChainJsonReport,
} from './chain-check.ts';
import {
  DEFAULT_FACILITATOR_URL,
  checkFacilitatorSupported,
  formatFacilitatorHumanReport,
  formatFacilitatorJsonReport,
} from './facilitator-check.ts';
import { checkManifestFile, type ManifestCheckResult } from './manifest.ts';
import { startMockServer } from './mock.ts';
import { formatHumanReport, formatJsonReport } from './report.ts';
import { RULE_DEFINITIONS } from './rules.ts';
import {
  buildCatalogSarif,
  buildChainCheckSarif,
  buildFacilitatorSarif,
  buildManifestScanSarif,
  buildScanSarif,
  buildVerifyManifestSarif,
  formatSarifLog,
} from './sarif.ts';
import {
  DEFAULT_SCAN_MANIFEST_CONCURRENCY,
  DEFAULT_SCAN_MANIFEST_TIMEOUT_MS,
  MAX_SCAN_MANIFEST_CONCURRENCY,
  MIN_SCAN_MANIFEST_CONCURRENCY,
  formatManifestScanHumanReport,
  formatManifestScanJsonReport,
  scanManifest,
} from './scan-manifest.ts';
import { scanUrl } from './scanner.ts';
import {
  DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS,
  formatVerifyManifestHumanReport,
  formatVerifyManifestJsonReport,
  verifyManifest,
} from './verify-manifest.ts';
import { TOOL_NAME, VERSION } from './version.ts';

class CliUsageError extends Error {}

interface ParsedArgs {
  positionals: string[];
  values: Record<string, string>;
  /** All occurrences (in order) of options listed in `repeatableOptions`. */
  multiValues: Record<string, string[]>;
  flags: Set<string>;
}

const HELP_TEXT = `x402-doctor v${VERSION} — x402 卖方一致性检查 / mock facilitator (for Kite)

USAGE
  x402-doctor scan <url> [options]
  x402-doctor mock [options]
  x402-doctor check-manifest <service.yaml> [--format human|json]
  x402-doctor check-catalog <dir> [options]
  x402-doctor scan-manifest <service.yaml> [options]
  x402-doctor verify-manifest <service.yaml> [options]
  x402-doctor facilitator [--url <url>] [options]
  x402-doctor chain-check [--network <net>] [--rpc <url>]... [options]
  x402-doctor rules [--format human|json]
  x402-doctor --help | --version

SCAN OPTIONS
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --timeout <ms>           per-request timeout (default 8000)
  --payment <base64>       replay this PAYMENT-SIGNATURE (or v1 X-Payment) header value
  --generate-payment       build + sign a test-only offline payment for accepts[0], then replay it
                           (real EIP-712 signature; never broadcast; challenge must be compliant)
  --fail-on-warn           exit 1 when warnings exist (default: only failures exit 1)
  --method <GET|POST|PUT|PATCH|DELETE>
                           HTTP method for probe requests (default GET; no request body is sent)
  --config <file>          JSON config overrides (chains, v1Aliases, supportedSchemes)

CHECK-CATALOG OPTIONS (OFFLINE — validates every service.yaml / *.service.yaml under <dir>)
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout
  --baseline <file>        compare against a previous check-catalog JSON report (stable
                           issue keys; adds baseline/comparison to JSON, 基线对比 to
                           human, baselineState to SARIF; read/parse errors exit 2)
  --fail-on-new            with --baseline: exit 1 only for NEW errors (and NEW warnings
                           when --fail-on-warn is also given); unchanged issues and fixed
                           issues do not fail. Without --baseline: usage error (exit 2)
  --fail-on-warn           exit 1 when manifest or catalog warnings exist
  --help                   show check-catalog help

SCAN-MANIFEST OPTIONS (LIVE READ-ONLY UNPAID BATCH — requests every endpoint in the manifest)
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout
  --timeout <ms>           per-endpoint timeout (default ${DEFAULT_SCAN_MANIFEST_TIMEOUT_MS})
  --concurrency <n>        parallel endpoint requests, ${MIN_SCAN_MANIFEST_CONCURRENCY}-${MAX_SCAN_MANIFEST_CONCURRENCY} (default ${DEFAULT_SCAN_MANIFEST_CONCURRENCY})
  --config <file>          JSON config overrides (chains, v1Aliases, supportedSchemes)
  --baseline <file>        compare against a previous scan-manifest --format json report
                           (stable method+path keys, no URL/port/query/order; adds
                           baseline/comparison to JSON, 基线对比 to human, baselineState
                           to SARIF; read/parse errors exit 2)
  --fail-on-new            with --baseline: exit 1 only for NEW fail findings or NEW
                           endpoint errors (and NEW warn findings when --fail-on-warn
                           is also given); unchanged/fixed problems never fail.
                           Without --baseline: usage error (exit 2)
  --fail-on-warn           exit 1 when warnings exist (default: only failures/errors exit 1)
  --include-reports        embed each endpoint's full ScanReport (larger JSON)
  --base-url <url>         override manifest.base_url (http/https, e.g. a local mock seller)

VERIFY-MANIFEST OPTIONS (LIVE READ-ONLY UNPAID — compares manifest with actual 402 challenges)
  --base-url <url>         override manifest.base_url (http/https, e.g. a local mock seller);
                           a differing override is reported as LIVE-005 warn
                           (manifest.base_url itself is then not verified)
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout
  --timeout <ms>           per-endpoint timeout (default ${DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS})
  --config <file>          JSON config overrides (chains: decimals; v1Aliases)
  --fail-on-warn           exit 1 when warnings exist (LIVE-002/004/005 warn)

MOCK OPTIONS (LOCAL MOCK ONLY — no on-chain settlement)
  --port <0-65535>         listen port (default 4020; 0 picks a free port)
  --host <hostname>        listen host (default 127.0.0.1)
  --network <net>          eip155:2368 (default, pieUSD) or eip155:2366 (USDC.e);
                           aliases: testnet, mainnet
  --amount <units>         atomic token amount (default 0.001 token in base units)
  --max-timeout <sec>      maxTimeoutSeconds advertised by the mock seller (default 60)

FACILITATOR OPTIONS (READ-ONLY LIVE CHECK — single GET /supported)
  --url <url>              facilitator base URL (default: ${DEFAULT_FACILITATOR_URL});
                           a URL already ending in /supported is used as-is
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout
  --timeout <ms>           request timeout (default 8000)
  --config <file>          JSON config overrides (chains, supportedSchemes)

CHAIN-CHECK OPTIONS (READ-ONLY LIVE RPC — eth_chainId/eth_call/eth_getCode/eth_getStorageAt only)
  --network <net>          eip155:2368 (default, testnet/pieUSD) or eip155:2366
                           (mainnet/USDC.e); aliases: testnet, mainnet
  --rpc <url>              JSON-RPC endpoint override (defaults: testnet
                           ${DEFAULT_RPC_URLS['eip155:2368']}, mainnet ${DEFAULT_RPC_URLS['eip155:2366']});
                           may be repeated (--rpc <url-a> --rpc <url-b>) to run the
                           full CHAIN-001..009 check on each RPC and cross-check
                           the results with CHAIN-010 (first --rpc is the primary)
  --format human|json|sarif human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout
  --timeout <ms>           per-request timeout (default 8000)
  --config <file>          JSON config overrides (chains: asset, decimals, eip712, symbol)

EXIT CODES
  0  no failed rules (warnings allowed unless --fail-on-warn); with
     check-catalog --baseline --fail-on-new: no NEW errors (and no new warnings
     when --fail-on-warn is also given), even if unchanged issues remain; with
     scan-manifest --baseline --fail-on-new: no NEW fail findings and no NEW
     endpoint errors (and no new warn findings when --fail-on-warn is also
     given), even if unchanged failures/errors remain
  1  at least one failed rule, an invalid manifest (check-manifest), a
     failing catalog (check-catalog: any invalid manifest or duplicate name),
     new errors/warnings under check-catalog --baseline --fail-on-new, a
     scan-manifest endpoint error, new fail findings / endpoint errors under
     scan-manifest --baseline --fail-on-new, or a verify-manifest LIVE-* fail
     (including endpoint errors: network failure/timeout, non-402,
     unparseable challenge)
  2  usage, network, file, directory, invalid manifest (scan-manifest /
     verify-manifest), empty catalog (check-catalog), unreadable/invalid
     baseline report (BASELINE_READ_FAILED / BASELINE_INVALID), output write
     failure (OUTPUT_WRITE_FAILED, including facilitator / chain-check --out)
     or offline payment-generation error

SCOPE
  scan/mock/check-manifest/check-catalog/rules are offline and never broadcast
  a transaction. check-catalog only reads local manifest files and sends no
  network requests.
  scan-manifest performs live read-only UNPAID requests to manifest endpoints
  (never sends payment credentials, calls /verify or /settle, signs or
  broadcasts); it proves nothing about on-chain settlement.
  verify-manifest performs live read-only UNPAID requests to manifest
  endpoints and compares the 402 challenge with manifest pay_to / network /
  price_usd (LIVE-001..LIVE-005, not X402-* protocol rules); it never sends
  payment credentials and proves nothing about on-chain settlement.
  Explicit facilitator (single GET /supported) and chain-check (read-only
  JSON-RPC eth_chainId/eth_call/eth_getCode/eth_getStorageAt) contact external
  hosts; neither signs, broadcasts, nor mutates chain state, and neither
  proves on-chain settlement. chain-check with repeated --rpc compares only
  the values returned by those RPC URLs (CHAIN-010); it is not an independent
  trust check. A failing secondary RPC fails CHAIN-010 (exit 1); a transport
  failure on the primary RPC remains FETCH_FAILED (exit 2).
  PAYMENT-RESPONSE is shape-checked; mock settlement responses carry
  mock:true / simulated:true and prove nothing about on-chain settlement.
`;

const SCAN_HELP = `x402-doctor scan <url> [options]

Fetches the URL once without a credential (expects HTTP 402 + challenge),
runs the stable rule set X402-001..X402-021, and optionally replays a paid
request for X402-016 (no credential echo), X402-017 (HTTP 200 + structurally
valid PAYMENT-RESPONSE) and paid response header hygiene X402-020 / X402-021
(Cache-Control; and Access-Control-Expose-Headers when ACAO is present).
X402-018 / X402-019 are warn-only header hygiene checks evaluated from the
initial 402 response headers (Cache-Control; and Access-Control-Expose-Headers
when ACAO is present); all four hygiene rules X402-018..X402-021 are heuristic
advice and never fail.

  --format human|json|sarif
  --timeout <ms>
  --payment <base64>
  --generate-payment
  --fail-on-warn
  --method <GET|POST|PUT|PATCH|DELETE>
  --config <file>

Examples:
  x402-doctor scan http://127.0.0.1:4020/v1/weather
  x402-doctor scan http://127.0.0.1:4020/v1/weather --generate-payment --format json
  x402-doctor scan http://127.0.0.1:4020/v1/weather-v1 --generate-payment
  x402-doctor scan https://seller.example/v1/data --payment "$PAYMENT_SIGNATURE"
  x402-doctor scan http://127.0.0.1:4020/v1/broken --format sarif
`;

const SCAN_MANIFEST_HELP = `x402-doctor scan-manifest <service.yaml> [options]

Validates a Kite service.yaml manifest (same rules as check-manifest), builds
one URL per endpoint from base_url + path (+ primitive example_request.query),
and sends ONE unpaid HTTP request per scannable endpoint with the manifest
method. No payment credential is generated or sent; example_request.headers
and example_request.body are not sent. Endpoints whose path still contains an
unresolved placeholder ({name} / :name) are skipped with a structured reason.
Per-endpoint request failures are recorded as endpoint errors and make the
batch verdict FAIL (exit 1) without aborting other endpoints.

  --format human|json|sarif
  --out <file>             write the report to <file> instead of stdout
  --timeout <ms>           per-endpoint timeout (default ${DEFAULT_SCAN_MANIFEST_TIMEOUT_MS})
  --concurrency <n>        parallel endpoint requests, ${MIN_SCAN_MANIFEST_CONCURRENCY}-${MAX_SCAN_MANIFEST_CONCURRENCY} (default ${DEFAULT_SCAN_MANIFEST_CONCURRENCY})
  --config <file>
  --baseline <file>        compare against a previous scan-manifest --format json report.
                           Problems are matched by a stable key: manifest method +
                           manifest path + rule id (+ status fail/warn) for findings, and
                           manifest method + path + error code for endpoint errors; the
                           resolved URL/host/port, query string, endpoint index/order,
                           messages and pass findings do not participate. Multiset counts:
                           new / fixed / unchanged. JSON adds baseline{file,summary} and
                           comparison{new,fixed,unchangedCount,newFails,newWarns,resolvedFails,
                           resolvedWarns,newErrors,resolvedErrors}; human adds a 基线对比
                           section; SARIF adds baselineState ("new"|"unchanged") to each
                           result and records fixed problems under runs[0].properties
                           ["x402Doctor/baseline"].fixed (fixed problems are not results).
  --fail-on-new            requires --baseline. Exit 1 only when comparison.newFails > 0 or
                           comparison.newErrors > 0 (or comparison.newWarns > 0 when
                           --fail-on-warn is also given); unchanged/fixed problems never
                           fail. Without --fail-on-new, exit codes remain the full-report
                           semantics.
  --fail-on-warn
  --include-reports        embed each endpoint's full ScanReport in JSON output
  --base-url <url>         override manifest.base_url (http/https; e.g. local mock)

Exit codes: 0 no failures/errors (warnings allowed unless --fail-on-warn), or
with --baseline --fail-on-new no new blocking problems; 1 rule failure or
endpoint error, or new blocking problems under --baseline --fail-on-new; 2 usage
/ missing file / invalid manifest / invalid baseline (BASELINE_READ_FAILED /
BASELINE_INVALID) / output write error / --fail-on-new without --baseline.
With --format json|sarif, operational errors are printed to stdout as
{ "error": { "code", "message" } }.

Examples:
  x402-doctor scan-manifest examples/service.yaml
  x402-doctor scan-manifest service.yaml --format json --concurrency 2
  x402-doctor scan-manifest service.yaml --format json --out scan-report.json
  x402-doctor scan-manifest service.yaml --baseline scan-baseline.json --fail-on-new
  x402-doctor scan-manifest service.yaml --format sarif --include-reports
  x402-doctor scan-manifest service.yaml --baseline scan-baseline.json --fail-on-new --fail-on-warn --format sarif
`;

const VERIFY_MANIFEST_HELP = `x402-doctor verify-manifest <service.yaml> [options]

Validates a Kite service.yaml manifest (same rules as check-manifest), builds
one URL per endpoint from base_url + path (+ primitive example_request.query),
sends ONE unpaid HTTP request per scannable endpoint with the manifest method,
parses the 402 challenge (v2 PAYMENT-REQUIRED header or v1/v2 JSON body) and
compares it with the manifest. Stable checks (namespace LIVE-*, not X402-*):

  LIVE-001  endpoint answers with HTTP 402 and a parseable x402 challenge.
            Fails (and the endpoint is recorded as an error) on network
            failure/timeout, non-402 status or an unparseable challenge.
  LIVE-002  manifest pay_to equals payTo of every accepts option matching the
            manifest network (case-insensitive, valid address). Warns when no
            accepts option matches the manifest network (cannot confirm).
  LIVE-003  at least one accepts option resolves to the manifest network
            (v2 CAIP-2; v1 short names via config.v1Aliases).
  LIVE-004  for every accepts option matching the manifest network, amount
            (v2 amount / v1 maxAmountRequired) / 10^decimals equals the
            manifest endpoint price_usd exactly as a decimal (trailing zeros
            ignored, no floating point). Warns when no option matches.
  LIVE-005  warn-only hint: --base-url overrides manifest.base_url with a
            different target, so the declared base_url itself was not
            requested or verified. Passes without an override or when the
            override equals manifest.base_url.

No payment credential is generated or sent (no PAYMENT-SIGNATURE / X-Payment);
no payment is generated; example_request.headers and example_request.body are
not sent; redirects are not followed; per-endpoint timeout and a 128 KiB body
cap apply. Endpoints whose path still contains an unresolved placeholder
({name} / :name) are skipped with a structured reason and no request is sent.

  --base-url <url>         override manifest.base_url (http/https, no query/hash;
                           e.g. a local mock seller or staging deployment)
  --format human|json|sarif  human report (default), machine-readable JSON or
                           SARIF 2.1.0 (for CI / GitHub code scanning)
  --out <file>             write the report to <file> instead of stdout (stdout
                           stays empty; works with human, json and sarif)
  --timeout <ms>           per-endpoint timeout (default ${DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS})
  --config <file>          JSON config overrides (chains: decimals; v1Aliases)
  --fail-on-warn           exit 1 when warnings exist (default: only fails exit 1)

SARIF 2.1.0 (--format sarif):
  - driver.rules always lists LIVE-001..LIVE-005 (LIVE_RULE_DEFINITIONS order);
    LIVE-005 is warn-only so its defaultConfiguration.level is "warning"; the
    other four default to "error".
  - results contain only warn/fail LIVE findings (pass findings and skipped
    endpoints produce no result): fail -> level "error", warn -> "warning".
    Endpoint errors (network failure/timeout, non-402, unparseable challenge)
    carry a LIVE-001 fail finding and appear as a LIVE-001 error result.
  - automationDetails.id is "x402-doctor/verify-manifest". Every result points
    at the manifest file (artifactLocation.uri = toSarifUri(manifestFile):
    relative paths normalized/percent-encoded, absolute paths as file:///...;
    region.startLine 1) with endpointMethod/endpointPath/endpointUrl/httpStatus/
    status/reason/evidence in properties and a stable partialFingerprints
    ["x402Doctor/v1"] derived from ruleId + method + manifest path + status +
    evidence reason (not the message or resolved URL).

Exit codes: 0 no LIVE fail (warnings allowed unless --fail-on-warn); 1 any LIVE
finding fail (including endpoint errors: network failure/timeout, non-402,
unparseable challenge); 2 usage / missing file / invalid manifest / no base_url
/ invalid base_url / invalid config / output write error (OUTPUT_WRITE_FAILED).
With --format json|sarif, operational errors are printed to stdout as
{ "error": { "code", "message" } } (usage errors always go to stderr).

Examples:
  x402-doctor verify-manifest service.yaml
  x402-doctor verify-manifest service.yaml --format json --timeout 5000
  x402-doctor verify-manifest service.yaml --base-url http://127.0.0.1:4020
  x402-doctor verify-manifest service.yaml --format sarif --out x402-verify.sarif
  x402-doctor verify-manifest service.yaml --base-url http://127.0.0.1:4020 --fail-on-warn
`;

const CHECK_CATALOG_HELP = `x402-doctor check-catalog <dir> [options]

Recursively finds service manifests named service.yaml or *.service.yaml under
<dir> (skipping .git and node_modules), validates each with the same rules as
check-manifest, and reports per-file results plus a summary. Purely local and
offline: no network requests are sent.

Catalog-level findings (not X402 protocol rules):
  CATALOG-DUPLICATE-NAME (error)    the same service name is used by more than one manifest
  CATALOG-NAME-PATH-MISMATCH (warn) a valid manifest's parent directory differs from its name
                                    (heuristic; convention is <name>/service.yaml)

  --format human|json|sarif  human report (default), machine-readable JSON or SARIF 2.1.0
  --out <file>               write the report to <file> instead of stdout
  --baseline <file>          compare against a previous check-catalog --format json report.
                             Issues are matched by a stable key (relative path + code +
                             JSONPath for manifest issues; code + name + sorted files for
                             catalog findings; messages/line numbers excluded) using
                             multiset counts. JSON adds baseline{file,summary} and
                             comparison{new,fixed,unchangedCount,newErrors,newWarnings,
                             resolvedErrors,resolvedWarnings}; human adds a 基线对比
                             section; SARIF adds baselineState ("new"|"unchanged") to each
                             result and records fixed items under runs[0].properties
                             ["x402Doctor/baseline"].fixed (fixed items are not results).
  --fail-on-new              requires --baseline. Exit 1 only when comparison.newErrors > 0
                             (or comparison.newWarnings > 0 when --fail-on-warn is also
                             given); unchanged/fixed issues never fail. Without
                             --fail-on-new, exit codes remain the full-report semantics.
  --fail-on-warn             exit 1 when warnings exist (default: only failures exit 1)

Exit codes: 0 all manifests valid and no catalog error (warnings allowed unless
--fail-on-warn), or with --baseline --fail-on-new no new blocking issues; 1 any
invalid manifest or catalog-level error (e.g. duplicate name), or new blocking
issues under --baseline --fail-on-new; 2 usage / missing or unreadable directory
/ no manifests found / output write error / unreadable manifest / unreadable or
invalid baseline (BASELINE_READ_FAILED / BASELINE_INVALID) / --fail-on-new
without --baseline. With --format json|sarif, operational errors are printed to
stdout as { "error": { "code", "message" } }.

Examples:
  x402-doctor check-catalog services/
  x402-doctor check-catalog services/ --format json --out catalog-report.json
  x402-doctor check-catalog services/ --format sarif --out x402-catalog.sarif
  x402-doctor check-catalog services/ --fail-on-warn
  x402-doctor check-catalog services/ --baseline catalog-baseline.json --fail-on-new
  x402-doctor check-catalog services/ --baseline catalog-baseline.json --fail-on-new --fail-on-warn --format sarif
`;

const MOCK_HELP = `x402-doctor mock [options]   (LOCAL MOCK ONLY)

Starts one localhost HTTP server exposing:
  /supported, /verify, /settle      (also /v2/*) mock facilitator
  /v1/weather                       compliant v2 seller + clean upstream forwarding
  /v1/weather-v1                    compliant v1 seller (JSON body challenge, X-Payment, X-PAYMENT-RESPONSE)
  /v1/leaky                         compliant seller that leaks credentials (demo bug)
  /v1/sloppy                        compliant challenge with poor 402/paid-200 header hygiene (warn only)
  /v1/broken                        deliberately non-compliant 402 challenge
  /__mock/upstream                  synthetic upstream (no real weather API)
  /__mock/observations              sanitized request/call observations
  /healthz                          free health endpoint

  --port <0-65535>       default 4020
  --host <hostname>      default 127.0.0.1
  --network <net>        eip155:2368 default, or eip155:2366
  --amount <units>       atomic amount
  --max-timeout <sec>    default 60

No transaction is broadcast. Settlement responses are marked mock/simulated.
`;

const FACILITATOR_HELP = `x402-doctor facilitator [options]

Performs ONE read-only HTTP GET to <facilitator>/supported and checks that the
facilitator advertises x402 v2 exact support for the Kite networks:

  FAC-001  /supported reachable with HTTP 200 JSON
  FAC-002  response body is a JSON object
  FAC-003  kinds[] entries have integer x402Version, non-empty scheme and network
  FAC-004  Kite mainnet eip155:2366 advertised as x402Version 2 + configured scheme
  FAC-005  Kite testnet eip155:2368 advertised as x402Version 2 + configured scheme
  FAC-006  no Kite entry uses an unsupported x402Version or scheme
  FAC-007  signers metadata covers EVM (warn only)

  --url <url>              facilitator base URL (default: ${DEFAULT_FACILITATOR_URL})
  --format human|json|sarif  human report (default), machine-readable JSON or
                           SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout (stdout
                           is empty; write failure OUTPUT_WRITE_FAILED, exit 2)
  --timeout <ms>
  --config <file>

SARIF 2.1.0 (--format sarif):
  - automationDetails.id is "x402-doctor/facilitator". driver.rules always
    lists FAC-001..FAC-007: FAC-007 is warn only (default level "warning"),
    the other six can fail (default level "error").
  - results contains only non-pass findings (fail -> "error", warn ->
    "warning"; pass findings are omitted). message.text carries the Chinese
    title, explanation and an evidence digest. artifactLocation.uri is the
    probed /supported URL (region.startLine: 1). properties carries ruleId,
    title, status, httpStatus, targetUrl and evidence.
  - partialFingerprints["x402Doctor/v1"] hashes ruleId + status only (stable
    across runs; no timestamps or messages).

Exit codes: 0 no failed FAC check (warnings allowed), 1 at least one FAC-*
fail, 2 usage / invalid URL (INVALID_URL) / transport error (FETCH_FAILED) /
config error / output write error (OUTPUT_WRITE_FAILED). With --format
json|sarif, operational errors are printed to stdout as
{"error":{"code","message"}} (exit 2); usage errors go to stderr.

This command never calls /verify or /settle, never signs or broadcasts a
payment, and proves nothing about on-chain settlement.

Examples:
  x402-doctor facilitator
  x402-doctor facilitator --url ${DEFAULT_FACILITATOR_URL} --format json
  x402-doctor facilitator --url http://127.0.0.1:4020
  x402-doctor facilitator --url ${DEFAULT_FACILITATOR_URL} --format sarif --out x402-facilitator.sarif
`;

const CHAIN_CHECK_HELP = `x402-doctor chain-check [options]

Performs READ-ONLY JSON-RPC calls (eth_chainId, eth_call, eth_getCode and
eth_getStorageAt) against a Kite RPC endpoint and checks the configured
settlement token contract:

  CHAIN-001  RPC reachable; eth_chainId returns a valid JSON-RPC 2.0 result
  CHAIN-002  eth_chainId matches the configured chain ID (2368 / 2366)
  CHAIN-003  token name() matches the configured EIP-712 domain name
  CHAIN-004  token version() matches the configured EIP-712 version
             (missing/reverting version() is a warning, not a failure)
  CHAIN-005  token decimals() matches the configured decimals
  CHAIN-006  on-chain DOMAIN_SEPARATOR() equals the locally computed EIP-712
             domain separator for name/version/chainId/verifyingContract=asset
  CHAIN-007  token symbol() matches the configured symbol (warning only)
  CHAIN-008  asset address has contract bytecode (eth_getCode; empty 0x fails)
  CHAIN-009  EIP-1967 implementation slot (eth_getStorageAt): zero slot = not a
             proxy (pass); non-zero slot = implementation address, whose
             eth_getCode must be non-empty (else fail); JSON-RPC/RPC failure
             reading the slot is a warning (proxy detection unavailable)
  CHAIN-010  multi-RPC cross-check (only when --rpc is given 2+ times): compares
             chainId, name, version (when available), decimals, symbol,
             DOMAIN_SEPARATOR (case-insensitive), asset code presence + Keccak-256
             code hash, and EIP-1967 proxy flag/implementation. All equal = pass;
             any differing field, or any RPC that fails its own check (including
             an unreachable secondary RPC), = fail. With 0 or 1 --rpc it is listed
             in notEvaluated and crossCheck is null.

  --network <net>          testnet/eip155:2368 (default, pieUSD) or
                           mainnet/eip155:2366 (USDC.e)
  --rpc <url>              JSON-RPC endpoint override (defaults:
                           ${DEFAULT_RPC_URLS['eip155:2368']} for testnet,
                           ${DEFAULT_RPC_URLS['eip155:2366']} for mainnet).
                           Repeatable: --rpc <url-a> --rpc <url-b>. Each URL runs
                           the full read-only CHAIN-001..009 check sequentially in
                           argument order; the FIRST URL is the primary RPC for
                           target/rpc/onChain/findings CHAIN-001..009, and the
                           report adds crossCheck{rpcCount, rpcs[], comparedFields,
                           discrepancies[], verdict} plus CHAIN-010. A transport
                           error on the primary RPC still exits 2 (FETCH_FAILED);
                           a failing secondary RPC is recorded in its rpcs[] entry
                           (error) and fails CHAIN-010 (exit 1) without aborting.
  --format human|json|sarif  human report (default), machine-readable JSON or
                           SARIF 2.1.0
  --out <file>             write the report to <file> instead of stdout (stdout
                           is empty; write failure OUTPUT_WRITE_FAILED, exit 2)
  --timeout <ms>           per-request timeout (default 8000)
  --config <file>          JSON config overrides (chains, ...)

SARIF 2.1.0 (--format sarif):
  - automationDetails.id is "x402-doctor/chain-check". driver.rules always
    lists CHAIN-001..CHAIN-010. CHAIN-007 (symbol) is warn only -> default
    level "warning". CHAIN-004 (version) and CHAIN-009 (EIP-1967 slot) can
    both warn and fail, so their default level is "error" and each result's
    level follows the finding (fail -> "error", warn -> "warning"); all other
    rules default to "error".
  - results contains only non-pass findings (pass findings are omitted).
    artifactLocation.uri is the primary RPC URL (report.target.rpcUrl,
    region.startLine: 1). In a multi-RPC run a non-pass CHAIN-010 finding is
    emitted as a result too, with crossCheck { rpcCount, comparedFields,
    discrepancies, verdict } in properties. message.text carries the Chinese
    title, explanation and an evidence digest; properties carries ruleId,
    title, status, network, label, chainId, asset, rpcUrl and evidence.
  - partialFingerprints["x402Doctor/v1"] hashes ruleId + status only (stable
    across runs; no timestamps, messages or RPC hosts).

Exit codes: 0 no failed CHAIN check (warnings allowed), 1 at least one
CHAIN-* fail (including a CHAIN-010 cross-check failure), 2 usage / invalid
RPC URL (INVALID_RPC_URL) / config error / primary RPC transport failure
(FETCH_FAILED) / output write error (OUTPUT_WRITE_FAILED). With --format
json|sarif, operational errors are printed to stdout as
{"error":{"code","message"}} (exit 2); usage errors go to stderr.

This command only sends eth_chainId, eth_call (latest), eth_getCode and
eth_getStorageAt (latest) toward the token contract / its EIP-1967
implementation slot. It never signs, never sends credentials, never broadcasts
transactions, and proves nothing about payment settlement. Multi-RPC
cross-checking only compares the values returned by the given RPC URLs; it is
not an independent trust or multi-provider audit.

Examples:
  x402-doctor chain-check
  x402-doctor chain-check --network mainnet --format json
  x402-doctor chain-check --network testnet --rpc http://127.0.0.1:8545
  x402-doctor chain-check --rpc https://rpc-a.example --rpc https://rpc-b.example
  x402-doctor chain-check --network testnet --format sarif --out x402-chain.sarif
`;

function parseArgs(
  args: string[],
  valueOptions: readonly string[],
  booleanOptions: readonly string[],
  repeatableOptions: readonly string[] = [],
): ParsedArgs {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const multiValues: Record<string, string[]> = {};
  const flags = new Set<string>();
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new CliUsageError(`unknown short option "${arg}"`);
    }
    const equalsIndex = arg.indexOf('=');
    const name = equalsIndex === -1 ? arg.slice(2) : arg.slice(2, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : arg.slice(equalsIndex + 1);

    if (booleanOptions.includes(name)) {
      if (inlineValue !== undefined) {
        throw new CliUsageError(`option --${name} does not take a value`);
      }
      flags.add(name);
      continue;
    }
    if (valueOptions.includes(name)) {
      let value: string;
      if (inlineValue !== undefined) {
        value = inlineValue;
      } else {
        const next = args[i + 1];
        if (next === undefined) {
          throw new CliUsageError(`option --${name} requires a value`);
        }
        value = next;
        i += 1;
      }
      values[name] = value;
      if (repeatableOptions.includes(name)) {
        (multiValues[name] ??= []).push(value);
      }
      continue;
    }
    throw new CliUsageError(`unknown option "--${name}"`);
  }

  return { positionals, values, multiValues, flags };
}

function parseFormat(value: string | undefined): 'human' | 'json' {
  if (value === undefined) return 'human';
  if (value === 'human' || value === 'json') return value;
  throw new CliUsageError('--format must be "human" or "json"');
}

function parseFormatWithSarif(value: string | undefined): 'human' | 'json' | 'sarif' {
  if (value === undefined) return 'human';
  if (value === 'human' || value === 'json' || value === 'sarif') return value;
  throw new CliUsageError('--format must be "human", "json" or "sarif"');
}

function parseIntOption(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new CliUsageError(`--${name} must be an integer from ${min} to ${max}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(`--${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function parseNetworkOption(value: string | undefined): KiteNetwork | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'testnet' || normalized === '2368' || normalized === 'eip155:2368') {
    return 'eip155:2368';
  }
  if (normalized === 'mainnet' || normalized === '2366' || normalized === 'eip155:2366') {
    return 'eip155:2366';
  }
  throw new CliUsageError('--network must be eip155:2368/testnet or eip155:2366/mainnet');
}

function parseMethodOption(value: string | undefined): string {
  if (value === undefined) return 'GET';
  const method = value.trim().toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw new CliUsageError('--method must be one of GET, POST, PUT, PATCH, DELETE');
  }
  return method;
}

function loadConfigFile(file: string): DoctorConfig {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    throw new DoctorOperationalError(
      'CONFIG_READ_FAILED',
      `could not read config ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DoctorOperationalError(
      'CONFIG_INVALID',
      `config ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return applyConfigOverrides(DEFAULT_CONFIG, parsed);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new DoctorOperationalError('CONFIG_INVALID', error.message);
    }
    throw error;
  }
}

function emitOperationalError(error: DoctorOperationalError, format: 'human' | 'json' | 'sarif'): number {
  if (format === 'json' || format === 'sarif') {
    process.stdout.write(`${JSON.stringify({ error: { code: error.code, message: error.message } }, null, 2)}\n`);
  } else {
    process.stderr.write(`error [${error.code}]: ${error.message}\n`);
  }
  return 2;
}

async function runScan(args: string[]): Promise<number> {
  const parsed = parseArgs(
    args,
    ['format', 'timeout', 'payment', 'config', 'method'],
    ['generate-payment', 'fail-on-warn', 'help'],
  );
  if (parsed.flags.has('help')) {
    process.stdout.write(SCAN_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('scan requires exactly one <url>');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const timeoutMs = parseIntOption(parsed.values.timeout, 'timeout', 8000, 1, 600_000);
  const method = parseMethodOption(parsed.values.method);

  try {
    const config = parsed.values.config ? loadConfigFile(parsed.values.config) : DEFAULT_CONFIG;
    const report = await scanUrl({
      url: parsed.positionals[0],
      timeoutMs,
      method,
      paymentHeader: parsed.values.payment,
      generatePayment: parsed.flags.has('generate-payment'),
      config,
    });
    if (format === 'sarif') {
      process.stdout.write(`${formatSarifLog(buildScanSarif(report))}\n`);
    } else if (format === 'json') {
      process.stdout.write(`${formatJsonReport(report)}\n`);
    } else {
      process.stdout.write(formatHumanReport(report));
    }
    if (report.summary.fail > 0) return 1;
    if (parsed.flags.has('fail-on-warn') && report.summary.warn > 0) return 1;
    return 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

async function runScanManifest(args: string[]): Promise<number> {
  const parsed = parseArgs(
    args,
    ['format', 'timeout', 'concurrency', 'config', 'base-url', 'baseline', 'out'],
    ['fail-on-warn', 'include-reports', 'fail-on-new', 'help'],
  );
  if (parsed.flags.has('help')) {
    process.stdout.write(SCAN_MANIFEST_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('scan-manifest requires exactly one <service.yaml> path');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const timeoutMs = parseIntOption(
    parsed.values.timeout,
    'timeout',
    DEFAULT_SCAN_MANIFEST_TIMEOUT_MS,
    1,
    600_000,
  );
  const concurrency = parseIntOption(
    parsed.values.concurrency,
    'concurrency',
    DEFAULT_SCAN_MANIFEST_CONCURRENCY,
    MIN_SCAN_MANIFEST_CONCURRENCY,
    MAX_SCAN_MANIFEST_CONCURRENCY,
  );
  const failOnWarn = parsed.flags.has('fail-on-warn');
  const failOnNew = parsed.flags.has('fail-on-new');
  const baseline = parsed.values.baseline;
  if (failOnNew && baseline === undefined) {
    throw new CliUsageError('--fail-on-new requires --baseline <file>');
  }
  try {
    const config = parsed.values.config ? loadConfigFile(parsed.values.config) : DEFAULT_CONFIG;
    const report = await scanManifest({
      file: parsed.positionals[0],
      timeoutMs,
      concurrency,
      config,
      includeReports: parsed.flags.has('include-reports'),
      baseUrlOverride: parsed.values['base-url'],
      baseline,
      failOnNew,
    });
    let output: string;
    if (format === 'sarif') {
      output = `${formatSarifLog(buildManifestScanSarif(report))}\n`;
    } else if (format === 'json') {
      output = `${formatManifestScanJsonReport(report)}\n`;
    } else {
      output = formatManifestScanHumanReport(report);
    }
    if (parsed.values.out !== undefined) {
      try {
        writeFileSync(parsed.values.out, output, 'utf8');
      } catch (error) {
        throw new DoctorOperationalError(
          'OUTPUT_WRITE_FAILED',
          `could not write report to ${parsed.values.out}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    } else {
      process.stdout.write(output);
    }
    if (baseline !== undefined && failOnNew) {
      const comparison = report.comparison;
      if (comparison === undefined) return 1; // defensive: baseline always yields comparison
      if (comparison.newFails > 0 || comparison.newErrors > 0) return 1;
      if (failOnWarn && comparison.newWarns > 0) return 1;
      return 0;
    }
    if (report.summary.fail > 0 || report.summary.error > 0) return 1;
    if (failOnWarn && report.summary.warn > 0) return 1;
    return 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

async function runVerifyManifest(args: string[]): Promise<number> {
  const parsed = parseArgs(
    args,
    ['format', 'timeout', 'config', 'base-url', 'out'],
    ['fail-on-warn', 'help'],
  );
  if (parsed.flags.has('help')) {
    process.stdout.write(VERIFY_MANIFEST_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('verify-manifest requires exactly one <service.yaml> path');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const timeoutMs = parseIntOption(
    parsed.values.timeout,
    'timeout',
    DEFAULT_VERIFY_MANIFEST_TIMEOUT_MS,
    1,
    600_000,
  );
  try {
    const config = parsed.values.config ? loadConfigFile(parsed.values.config) : DEFAULT_CONFIG;
    const report = await verifyManifest({
      file: parsed.positionals[0],
      timeoutMs,
      config,
      baseUrlOverride: parsed.values['base-url'],
    });
    let output: string;
    if (format === 'sarif') {
      output = `${formatSarifLog(buildVerifyManifestSarif(report))}\n`;
    } else if (format === 'json') {
      output = `${formatVerifyManifestJsonReport(report)}\n`;
    } else {
      output = formatVerifyManifestHumanReport(report);
    }
    if (parsed.values.out !== undefined) {
      try {
        writeFileSync(parsed.values.out, output, 'utf8');
      } catch (error) {
        throw new DoctorOperationalError(
          'OUTPUT_WRITE_FAILED',
          `could not write report to ${parsed.values.out}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    } else {
      process.stdout.write(output);
    }
    if (report.summary.fail > 0 || report.summary.errors > 0) return 1;
    if (parsed.flags.has('fail-on-warn') && report.summary.warn > 0) return 1;
    return 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

function formatManifestHuman(result: ManifestCheckResult): string {
  const lines: string[] = [];
  lines.push(`${TOOL_NAME} v${VERSION} — service.yaml manifest 校验`);
  lines.push('');
  lines.push(`文件      : ${result.file}`);
  lines.push(
    `结论      : ${result.ok ? 'PASS' : 'FAIL'} — ${result.summary.errors} error(s) / ${result.summary.warnings} warning(s)`,
  );
  lines.push(`name      : ${result.name ?? '—'}`);
  lines.push(`status    : ${result.status ?? '—'}`);
  lines.push(`network   : ${result.network ?? '—'}`);
  if (result.errors.length > 0) {
    lines.push('');
    lines.push('错误');
    lines.push('----');
    for (const entry of result.errors) {
      lines.push(`[${entry.code}] ${entry.path}: ${entry.message}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('警告');
    lines.push('----');
    for (const entry of result.warnings) {
      lines.push(`[${entry.code}] ${entry.path}: ${entry.message}`);
    }
  }
  lines.push('');
  lines.push('校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).');
  lines.push('这是静态 manifest 校验；不会检查服务是否真实部署或可支付。');
  return `${lines.join('\n')}\n`;
}

function runCheckCatalog(args: string[]): number {
  const parsed = parseArgs(args, ['format', 'out', 'baseline'], ['fail-on-warn', 'fail-on-new', 'help']);
  if (parsed.flags.has('help')) {
    process.stdout.write(CHECK_CATALOG_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('check-catalog requires exactly one <dir> path');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const failOnWarn = parsed.flags.has('fail-on-warn');
  const failOnNew = parsed.flags.has('fail-on-new');
  const baseline = parsed.values.baseline;
  if (failOnNew && baseline === undefined) {
    throw new CliUsageError('--fail-on-new requires --baseline <file>');
  }
  try {
    const report = checkCatalog({
      directory: parsed.positionals[0],
      failOnWarn,
      baseline,
      failOnNew,
    });
    let output: string;
    if (format === 'sarif') {
      output = `${formatSarifLog(buildCatalogSarif(report))}\n`;
    } else if (format === 'json') {
      output = `${formatCatalogJsonReport(report)}\n`;
    } else {
      output = formatCatalogHumanReport(report);
    }
    if (parsed.values.out !== undefined) {
      try {
        writeFileSync(parsed.values.out, output, 'utf8');
      } catch (error) {
        throw new DoctorOperationalError(
          'OUTPUT_WRITE_FAILED',
          `could not write report to ${parsed.values.out}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    } else {
      process.stdout.write(output);
    }
    if (baseline !== undefined && failOnNew) {
      const comparison = report.comparison;
      if (comparison === undefined) return 1; // defensive: baseline always yields comparison
      if (comparison.newErrors > 0) return 1;
      if (failOnWarn && comparison.newWarnings > 0) return 1;
      return 0;
    }
    if (report.summary.verdict === 'fail') return 1;
    const totalWarnings = report.summary.warnings + report.summary.catalogWarnings;
    if (failOnWarn && totalWarnings > 0) return 1;
    return 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

function runCheckManifest(args: string[]): number {
  const parsed = parseArgs(args, ['format'], ['help']);
  if (parsed.flags.has('help')) {
    process.stdout.write('x402-doctor check-manifest <service.yaml> [--format human|json]\n');
    return 0;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliUsageError('check-manifest requires exactly one <service.yaml> path');
  }
  const format = parseFormat(parsed.values.format);
  try {
    const result = checkManifestFile(parsed.positionals[0]);
    if (format === 'json') {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(formatManifestHuman(result));
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

function writeReportOutput(output: string, outPath: string | undefined): void {
  if (outPath !== undefined) {
    try {
      writeFileSync(outPath, output, 'utf8');
    } catch (error) {
      throw new DoctorOperationalError(
        'OUTPUT_WRITE_FAILED',
        `could not write report to ${outPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    process.stdout.write(output);
  }
}

async function runFacilitator(args: string[]): Promise<number> {
  const parsed = parseArgs(args, ['format', 'timeout', 'url', 'config', 'out'], ['help']);
  if (parsed.flags.has('help')) {
    process.stdout.write(FACILITATOR_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new CliUsageError('facilitator takes no positional arguments');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const timeoutMs = parseIntOption(parsed.values.timeout, 'timeout', 8000, 1, 600_000);
  try {
    const config = parsed.values.config ? loadConfigFile(parsed.values.config) : DEFAULT_CONFIG;
    const report = await checkFacilitatorSupported({
      url: parsed.values.url ?? DEFAULT_FACILITATOR_URL,
      timeoutMs,
      config,
    });
    let output: string;
    if (format === 'sarif') {
      output = `${formatSarifLog(buildFacilitatorSarif(report))}\n`;
    } else if (format === 'json') {
      output = `${formatFacilitatorJsonReport(report)}\n`;
    } else {
      output = formatFacilitatorHumanReport(report);
    }
    writeReportOutput(output, parsed.values.out);
    return report.summary.fail > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

async function runChainCheck(args: string[]): Promise<number> {
  const parsed = parseArgs(
    args,
    ['format', 'timeout', 'network', 'rpc', 'config', 'out'],
    ['help'],
    ['rpc'],
  );
  if (parsed.flags.has('help')) {
    process.stdout.write(CHAIN_CHECK_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new CliUsageError('chain-check takes no positional arguments');
  }
  const format = parseFormatWithSarif(parsed.values.format);
  const timeoutMs = parseIntOption(parsed.values.timeout, 'timeout', 8000, 1, 600_000);
  const network = parseNetworkOption(parsed.values.network) ?? DEFAULT_CHAIN_CHECK_NETWORK;
  try {
    const config = parsed.values.config ? loadConfigFile(parsed.values.config) : DEFAULT_CONFIG;
    // Repeated --rpc values are preserved in order; the first one is the primary RPC.
    const rpcUrls = parsed.multiValues.rpc;
    const report = await checkChain({
      network,
      rpcUrls,
      timeoutMs,
      config,
    });
    let output: string;
    if (format === 'sarif') {
      output = `${formatSarifLog(buildChainCheckSarif(report))}\n`;
    } else if (format === 'json') {
      output = `${formatChainJsonReport(report)}\n`;
    } else {
      output = formatChainHumanReport(report);
    }
    writeReportOutput(output, parsed.values.out);
    return report.summary.fail > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof DoctorOperationalError) return emitOperationalError(error, format);
    throw error;
  }
}

function runRules(args: string[]): number {
  const parsed = parseArgs(args, ['format'], ['help']);
  if (parsed.flags.has('help')) {
    process.stdout.write('x402-doctor rules [--format human|json]\n');
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new CliUsageError('rules takes no positional arguments');
  }
  const format = parseFormat(parsed.values.format);
  if (format === 'json') {
    process.stdout.write(
      `${JSON.stringify({ tool: { name: TOOL_NAME, version: VERSION }, rules: RULE_DEFINITIONS }, null, 2)}\n`,
    );
    return 0;
  }
  const lines: string[] = [`${TOOL_NAME} v${VERSION} — stable rule catalog (${RULE_DEFINITIONS.length} rules)`, ''];
  for (const rule of RULE_DEFINITIONS) {
    lines.push(`${rule.id}  [${rule.group} · ${rule.when}]  ${rule.title}`);
    lines.push(`          ${rule.summary}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function runMock(args: string[]): Promise<number> {
  const parsed = parseArgs(
    args,
    ['port', 'host', 'network', 'amount', 'max-timeout'],
    ['help'],
  );
  if (parsed.flags.has('help')) {
    process.stdout.write(MOCK_HELP);
    return 0;
  }
  if (parsed.positionals.length !== 0) {
    throw new CliUsageError('mock takes no positional arguments');
  }
  const port = parseIntOption(parsed.values.port, 'port', 4020, 0, 65_535);
  const hostname = parsed.values.host ?? '127.0.0.1';
  const network = parseNetworkOption(parsed.values.network);
  const maxTimeoutSeconds = parseIntOption(parsed.values['max-timeout'], 'max-timeout', 60, 1, 300);

  let mock: ReturnType<typeof startMockServer>;
  try {
    mock = startMockServer({
      port,
      hostname,
      network,
      amount: parsed.values.amount,
      maxTimeoutSeconds,
    });
  } catch (error) {
    process.stderr.write(
      `error [MOCK_START_FAILED]: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }

  const chain = DEFAULT_CONFIG.chains[mock.network];
  const lines = [
    `${TOOL_NAME} v${VERSION} — LOCAL MOCK ONLY (no on-chain settlement)`,
    `Base URL        : ${mock.baseUrl}`,
    `Facilitator     : ${mock.facilitatorUrl}  (/supported, /verify, /settle; also at root)`,
    `Seller (clean)  : ${mock.sellerUrl}`,
    `Seller (v1)     : ${mock.v1SellerUrl}  (x402 v1 JSON body challenge + X-Payment / X-PAYMENT-RESPONSE)`,
    `Seller (leaky)  : ${mock.leakyUrl}  (demo bug: forwards + echoes credentials)`,
    `Seller (sloppy) : ${mock.sloppyUrl}  (poor 402/paid-200 header hygiene: warn only)`,
    `Seller (broken) : ${mock.brokenUrl}  (deliberately non-compliant 402 challenge)`,
    `Mock upstream   : ${mock.upstreamUrl}`,
    `Observations    : ${mock.observationsUrl}  (POST /__mock/reset clears state)`,
    `Health          : ${mock.baseUrl}/healthz`,
    `Network         : ${mock.network} (${chain.symbol}, ${chain.decimals} decimals), amount=${mock.amount}, payTo=${mock.payTo}`,
    'Settlement      : simulated only; transactions are synthetic and never broadcast.',
    'Press Ctrl+C to stop.',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      try {
        mock.stop();
      } finally {
        resolve();
      }
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    process.stderr.write(`${HELP_TEXT}\n`);
    return 2;
  }
  const command = argv[0];
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${TOOL_NAME} ${VERSION}\n`);
    return 0;
  }

  try {
    switch (command) {
      case 'scan':
        return await runScan(argv.slice(1));
      case 'mock':
        return await runMock(argv.slice(1));
      case 'check-manifest':
        return runCheckManifest(argv.slice(1));
      case 'check-catalog':
        return runCheckCatalog(argv.slice(1));
      case 'scan-manifest':
        return await runScanManifest(argv.slice(1));
      case 'verify-manifest':
        return await runVerifyManifest(argv.slice(1));
      case 'facilitator':
        return await runFacilitator(argv.slice(1));
      case 'chain-check':
        return await runChainCheck(argv.slice(1));
      case 'rules':
        return runRules(argv.slice(1));
      default:
        throw new CliUsageError(`unknown command "${command}"`);
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      process.stderr.write(`error: ${error.message}\n\nRun "${TOOL_NAME} --help" for usage.\n`);
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error) => {
      process.stderr.write(`fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exit(2);
    });
}
