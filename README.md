# x402-doctor

**x402 卖方一致性测试套件 + 本地 mock facilitator（v1/v2 卖方端到端）+ manifest 批量扫描与基线回归门禁（`scan-manifest --baseline` / `--fail-on-new`）/ manifest 声明 vs 实际 402 challenge 核验（`verify-manifest`，含 SARIF 2.1.0 与 `--out`）/ 目录级 manifest 校验与基线回归检测（`check-catalog --baseline` / `--fail-on-new`）/ 只读 `facilitator` 与 `chain-check`（含 SARIF 2.1.0 与 `--out`）/ SARIF 2.1.0 + 可选 GitHub Action**（面向 Kite 生态，v0.1.0）

> **English summary:** `x402-doctor` is an original, dependency-free TypeScript/Bun toolkit for sellers implementing x402 payments on Kite. It parses x402 v1 (JSON body) and v2 (`PAYMENT-REQUIRED`) challenges, runs 21 stable consistency rules (`X402-001`..`X402-021`) with pass/warn/fail evidence (including four warn-only header hygiene heuristics: 402 `Cache-Control: no-store` and CORS `Access-Control-Expose-Headers: PAYMENT-REQUIRED` (`X402-018/019`), plus paid-success-200 `Cache-Control` and CORS `Access-Control-Expose-Headers` exposing `PAYMENT-RESPONSE` / v1 `X-PAYMENT-RESPONSE` (`X402-020/021`) after a paid replay), generates real offline EIP-712 / EIP-3009 test signatures, and ships a localhost mock facilitator + seller fixtures for offline end-to-end tests and demos — including a full x402 v1 seller path (`/v1/weather-v1`: v1 JSON body challenge → `X-Payment` → real EIP-712 verification → `X-PAYMENT-RESPONSE`). A composite GitHub Action turns failed rules into a failing CI check, and a single-file binary build (`scripts/build-binary.sh`, `bun build --compile`) plus a multi-stage distroless Docker image (`Dockerfile`) are built and smoke-tested locally and in hosted CI (`binary` and `docker` jobs). Everything cryptographic (Keccak-256, secp256k1 ECDSA, EIP-712) is implemented locally; automated tests (602 offline tests across 24 files) and demos never touch external networks or broadcast transactions. v0.1.0 also ships five explicit read-only live/catalog commands: `check-catalog` (offline directory-level validation of every `service.yaml` / `*.service.yaml` under a directory, reusing the `check-manifest` rules and adding catalog-level findings `CATALOG-DUPLICATE-NAME` and heuristic `CATALOG-NAME-PATH-MISMATCH`, with human/JSON/SARIF 2.1.0 output, `--out`/`--fail-on-warn`, and optional baseline regression comparison via `--baseline <file>` / `--fail-on-new` using stable line-number-independent issue keys and multiset counting, adding JSON `baseline`/`comparison` fields, a human 基线对比 section and SARIF `baselineState`), `facilitator` (one GET `/supported`, 7 stable checks `FAC-001`..`FAC-007`) verifying that a live facilitator advertises x402 v2 `exact` for both Kite networks, with human/JSON/SARIF 2.1.0 output and `--out`, `chain-check` (read-only JSON-RPC `eth_chainId`, `eth_call`, `eth_getCode` and `eth_getStorageAt`, 10 stable checks `CHAIN-001`..`CHAIN-010`) verifying the live Kite chain ID, the settlement token's `name()`, `version()`, `decimals()`, `symbol()` and `DOMAIN_SEPARATOR()` against the built-in config, the asset's contract bytecode presence, the EIP-1967 implementation slot, and — when `--rpc` is repeated for two or more RPC URLs — cross-checking the returned values across RPCs (`CHAIN-010`, with a `crossCheck` report section), with human/JSON/SARIF 2.1.0 output and `--out`, `scan-manifest` (batch unpaid scanning of every endpoint in a validated `service.yaml`, with human/JSON/SARIF 2.1.0 output, bounded concurrency, structured skips for unresolved path placeholders, `--out`, and optional baseline regression comparison via `--baseline <file>` / `--fail-on-new` using stable manifest method+path keys and multiset counting — adding JSON `baseline`/`comparison` fields, a human 基线对比 section and SARIF `baselineState` plus `runs[0].properties["x402Doctor/baseline"]`), and `verify-manifest` (unpaid live consistency checks `LIVE-001`..`LIVE-005` comparing a validated `service.yaml` against the actual 402 challenges: HTTP 402 + parseable challenge, `pay_to`, `network` and `price_usd` against the accepts options matching the manifest network, with human/JSON/SARIF 2.1.0 output (`verify-manifest --format sarif`, `--out`, `LIVE-001`..`LIVE-005` in `driver.rules`), structured skips/endpoint errors and a warn-only `--base-url` override hint). Both `facilitator` and `chain-check` were run against the real public endpoints on 2026-12-17/2026-12-18, and `chain-check` again on 2026-12-21 with the bytecode/proxy checks: mainnet USDC.e passes all 9 CHAIN checks (1798 bytes of contract code, EIP-1967 implementation slot zero so not detected as a proxy); testnet pieUSD passes 8 with 1 warning because its `version()` call reverts (`execution reverted`) while its on-chain `DOMAIN_SEPARATOR()` exactly matches the locally computed EIP-712 separator with `version: "1"` (5193 bytes of code, EIP-1967 slot zero; see `docs/VERIFICATION.md`). The multi-RPC cross-check (`CHAIN-010`) is verified offline with local mock RPC servers only; it has **not** been run against two independent public Kite RPC providers (see `docs/VERIFICATION.md` §2.10). `scan-manifest` is documented with real local-mock runs only (including its 2026-12-27 baseline comparison demo); it sends one unpaid HTTP request per manifest endpoint and never sends payment credentials. `scan-manifest --baseline` only reads the user-supplied local JSON report (no extra network requests) and was verified offline with local `127.0.0.1` fixture servers (`tests/scan-manifest-baseline.test.ts`). `verify-manifest` is likewise documented with real local-mock runs only; it sends one unpaid HTTP request per manifest endpoint, never sends payment credentials, and has **not** been run against any real deployed service (see `docs/VERIFICATION.md` §2.12). `check-catalog` is purely local (no network requests); a read-only run against the official `gokite-ai/kite-x402-services` `services/` tree at commit `893a2750` (one manifest, `open-meteo-weather`) passed with 0 errors / 0 warnings / 0 catalog findings (`docs/VERIFICATION.md` §2.9). The v1 mock seller and its paid flow are local offline simulation only: nothing is broadcast and on-chain settlement remains unverified.

---

## 1. 它解决什么问题

在 Kite 上接受 x402 支付时，一个卖方端点最常出错的地方不是业务逻辑，而是**支付挑战本身不一致**：

- x402 v1 与 v2 字段混用：v2 写了 `maxAmountRequired` 或短网络名，v1 写了 `amount` 或 CAIP-2 网络名。
- `network` 写成了 Base 等非 Kite 链；`asset` 填错代币或填成零地址。
- EIP-712 的 `extra.name` / `extra.version` 与代币合约不匹配，或者误把 `verifyingContract` 当成 `payTo`，导致 payer 签出的授权全部被验签拒绝。
- `payTo` 是零地址、格式错误，甚至等于 `asset` 合约地址。
- `amount` 用 JSON number、带小数、为 0，或数值大得离谱；`maxTimeoutSeconds` 不在合理范围。
- 多个 `accepts` 选项互相冲突或完全重复；`scheme` 不是 Kite Passport 使用的 `exact`。
- 混合大小写地址不符合 EIP-55；402 challenge 中混入了不该出现的凭证字段。
- 付费请求响应回显了 `PAYMENT-SIGNATURE` / 签名 / nonce，或把凭证错误地转发给上游。
- 登记在 Kite 服务目录的 `service.yaml` 与线上实际部署不一致：`pay_to` 换了地址、`network` 写错链、`price_usd` 改价后没更新 manifest → `verify-manifest` 用未支付请求核对 manifest 声明 vs 实际 402 challenge。

`x402-doctor` 把这些检查做成一个可重复、可断言的 CLI + CI 工具，并自带本地 mock facilitator 与测试卖方，**不需要真实资金、RPC 或外网**就能端到端验证实现。

> 范围声明：本工具做的是**离线/协议层一致性检查**，不是安全审计，也不是链上结算验证器。`PAYMENT-RESPONSE` 只做结构校验；本地 mock 的结算响应明确标注 `mock: true` / `simulated: true`，**没有广播任何交易**。

---

## 2. 核心特性

- **v1 + v2 Challenge 解析器**：支持 v2 `PAYMENT-REQUIRED` base64 响应头（以及 v2 JSON body）、v1 JSON body；对非 canonical base64、非 UTF-8、畸形 JSON、缺失/不支持版本、空 `accepts`、非对象选项等给出结构化错误码。
- **21 条稳定 ID 的一致性规则**（`X402-001`..`X402-021`）：每条规则输出 `pass` / `warn` / `fail`、中文说明与可机读 `evidence`；未评估的规则单独列出原因。其中 `X402-018`（402 响应 `Cache-Control` 缓存卫生）、`X402-019`（带 `Access-Control-Allow-Origin` 时 402 响应 `Access-Control-Expose-Headers` 应显式暴露 `PAYMENT-REQUIRED`）、`X402-020`（付费成功 2xx 响应的 `Cache-Control` 缓存卫生）与 `X402-021`（带 ACAO 的付费成功响应应显式暴露 `PAYMENT-RESPONSE`，v1 为 `X-PAYMENT-RESPONSE`）是**仅 warn、从不 fail 的启发式头部卫生建议**，不是官方 x402 规范要求。`X402-020/021` 仅在支付回放拿到 2xx 响应且未检测到凭证回显时评估（否则列入 `notEvaluated` 并给出原因）。扫描器只从首次 402 响应与付费响应各提取这三个非敏感响应头（`cache-control`、`access-control-allow-origin`、`access-control-expose-headers`）传入规则引擎，不采集 `Set-Cookie` 等其他响应头。
- **真实离线密码学**：零依赖实现 Keccak-256、secp256k1 ECDSA（RFC 6979 确定性 nonce、low-S、公钥恢复）与 EIP-712 / EIP-3009 `TransferWithAuthorization` 摘要；测试用固定公钥地址的**公开测试私钥**，只用于夹具，绝不用于真实资金。
- **可注入 Signer + 离线支付生成**：`--generate-payment` 为合规 challenge 生成真实可验签的 `PAYMENT-SIGNATURE` 并回放；不广播、不触碰链上状态。
- **本地 mock facilitator + 卖方夹具**：单进程 localhost HTTP 服务，实现 `/supported`、`/verify`、`/settle`（同时挂在 `/v2/*` 下），真实做 EIP-712 验签、时间窗与 nonce 重放检查；内置 clean / leaky / sloppy / broken 四种 v2 卖方演示路径、**x402 v1 卖方 `/v1/weather-v1`**（未支付返回 v1 JSON body challenge；带 `X-Payment` 时经 `verifyExactEvmPaymentV1` 适配后做真实 EIP-712 验签/时间窗/重放检查，成功返回 200 + `X-PAYMENT-RESPONSE`）、mock 上游与可断言的请求日志。clean、v1 与 leaky 的 402 响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *` 与显式 `Access-Control-Expose-Headers`（`X402-018/019` pass）；它们在付费成功 200 响应上重复同样的合规缓存/CORS 头（v2 `PAYMENT-RESPONSE`、v1 `X-PAYMENT-RESPONSE`），使 `X402-020/021` pass（leaky 因凭证回显使 `X402-020/021` 不评估）；`/v1/sloppy` 的 402 与付费 200 响应都故意返回 `public, max-age=60` 且缺少 `Expose-Headers`（四条头部卫生规则 warn、不 fail）。
- **只读 facilitator 检查（`facilitator` 命令）**：对 facilitator 做一次 `GET /supported`（默认 `https://facilitator.pieverse.io/v2`），执行 7 条稳定检查 `FAC-001`..`FAC-007`：端点可达、响应为 JSON 对象、`kinds[]` 结构合法、Kite 主网 `eip155:2366` 与测试网 `eip155:2368` 是否声明 `x402Version: 2` + 配置支持的 scheme（默认 `exact`）、是否存在版本/scheme 不受支持的 Kite 条款、`signers` 元数据是否覆盖 EVM（仅 warn）。只读，不调用 `/verify` 或 `/settle`、不签名不广播。支持 `--format human|json|sarif` 与 `--out <file>`（写失败 `OUTPUT_WRITE_FAILED` 退出码 2）；SARIF 始终列出 `FAC-001`..`FAC-007`（`FAC-007` 仅 warn → 默认 `warning`，其余可 fail → `error`），`results` 只含非 pass finding，`artifactLocation.uri` 指向探测的 `/supported` URL。
- **只读链上核验（`chain-check` 命令）**：对 Kite RPC 发送只读 JSON-RPC（1 次 `eth_chainId` + 5 次 `eth_call`：`name()` / `version()` / `decimals()` / `DOMAIN_SEPARATOR()` / `symbol()` + 1 次 `eth_getCode(asset)` + 1 次 `eth_getStorageAt(asset, EIP-1967 实现槽)`；若实现槽非零再对 implementation 地址做 1 次 `eth_getCode`），零依赖实现 ABI 解码（动态 string 与 bytes32 string、bytes32、uint256）、代码/槽值解析，并用本地 EIP-712 实现计算期望 `DOMAIN_SEPARATOR` 与链上值逐字节比对；执行 9 条单 RPC 稳定检查 `CHAIN-001`..`CHAIN-009`（含资产合约存在代码、EIP-1967 代理实现槽与实现地址代码检查，并在本地对完整资产字节码计算 Keccak-256 得到 `onChain.assetCodeHash`）。`--rpc` 可重复给出（`--rpc <url-a> --rpc <url-b> ...`）：对每个 RPC 依次运行完整的 CHAIN-001..009 检查，第一个 RPC 为主 RPC，其余 RPC 的结果摘要写入 `crossCheck`，并由 `CHAIN-010` 比较各 RPC 返回的 chainId / name / version（可用时）/ decimals / symbol / DOMAIN_SEPARATOR / 资产代码存在性与代码哈希 / EIP-1967 代理标志与实现地址是否一致；单个或默认 RPC 不触发交叉验证（`CHAIN-010` 列入 `notEvaluated`，`crossCheck: null`）。默认 testnet，可用 `--network` / `--rpc` 覆盖；不签名、不发交易、不需要私钥或凭证、不查余额、不证明结算。支持 `--format human|json|sarif` 与 `--out <file>`（写失败 `OUTPUT_WRITE_FAILED` 退出码 2）；SARIF 始终列出 `CHAIN-001`..`CHAIN-010`（仅 `CHAIN-007` 为 warn-only → 默认 `warning`；`CHAIN-004`/`CHAIN-009` 既可 fail 也可 warn → 默认 `error`，实际 result level 按 finding 状态映射；其余可 fail → `error`），`results` 只含非 pass finding，多 RPC 时非 pass 的 `CHAIN-010` 也输出并携带 `crossCheck` 细节，`artifactLocation.uri` 指向主 RPC URL。`facilitator`、`chain-check`、`scan-manifest` 与 `verify-manifest` 是仅有的四个显式联网命令，均只在显式运行时联网。
- **manifest 批量端点扫描（`scan-manifest` 命令）**：先按官方 schema 校验 `service.yaml`（失败退出码 2），从 `base_url` + 每个 `endpoint.path` 构造 URL，对每个可扫描端点用其 `method` 发起**一次未支付 HTTP 请求**并复用 `scanUrl` 的 21 条规则（未支付路径实际评估 17 条；`X402-016/017/020/021` 因未执行支付回放列入 `notEvaluated`）。支持 `{name}` / `:name` 路径占位符（只从 `example_request.query` 的原始值替换，无法解析则结构化跳过、不发请求）、原始类型 query 参数、`--concurrency 1..16`（默认 4，结果顺序稳定）、`--timeout`、`--config`、`--fail-on-warn`、`--include-reports`、`--out <file>`、`--format human|json|sarif` 以及用于本地 mock/预发的 `--base-url` 覆盖。单个端点网络失败/超时记录为该端点的结构化 `error`（计入 verdict fail、退出码 1），不中断整批；不发送任何支付凭证、不发送 `example_request.headers/body`、不调用 `/verify` `/settle`。
- **端点扫描基线对比 / 回归门禁（`scan-manifest --baseline <file>` / `--fail-on-new`，2026-12-27 新增）**：读取上一次 `scan-manifest --format json`（或 `--out`）生成的报告，把每个端点上的 `warn`/`fail` finding 与端点级 `error` 归一化为稳定 key（finding：`status + manifest method + manifest path + ruleId`；端点错误：`method + path + errorCode`；**不含**解析后的 URL/host/port、query、endpoint index/顺序或 message；`pass` finding 与 `skipped` 端点不参与对比），按**多重集合**计数分类为 `new` / `fixed` / `unchanged`。CI 可加 `--fail-on-new` 只让**新增 fail finding 或新增端点 error**（以及配合 `--fail-on-warn` 时的**新增 warn finding**）阻断，旧问题即使仍未修复也不阻断（退出码 0；报告 `summary.verdict` 仍如实反映当前状态）。JSON 追加 `baseline{file,summary}` 与 `comparison{new,fixed,unchangedCount,newFails,newWarns,resolvedFails,resolvedWarns,newErrors,resolvedErrors}`；human 追加「基线对比」段；SARIF 为每条 result 添加 `baselineState: "new"|"unchanged"`，fixed 项不输出为 result 而记录在 `runs[0].properties["x402Doctor/baseline"]`。基线文件缺失/不可读 → `BASELINE_READ_FAILED`，非法 JSON/结构不符 → `BASELINE_INVALID`（均 exit 2，且在任何端点请求之前失败）；`--fail-on-new` 不带 `--baseline` 为用法错误 exit 2。`--baseline` 只读取本地 JSON，不增加任何网络请求。
- **manifest 声明 vs 实际 402 challenge 核验（`verify-manifest <service.yaml>` 命令，2026-12-26 新增）**：先按官方 schema 校验 manifest（缺失/非法/无 `base_url` 等退出码 2），复用 `scan-manifest` 的 URL 规划（`base_url` + `path`、`{name}`/`:name` 占位符只从 `example_request.query` 的原始值替换、未解析则结构化跳过且不发请求、原始类型 query、`--base-url` 覆盖）与 `scanUrl` 的未支付请求/解析路径（按 endpoint `method`、每端点只发一次未支付请求、不带任何支付凭证、不发送 `example_request.headers/body`、`redirect: "manual"`、超时 `--timeout` 默认 8000ms、body 上限 128 KiB；内部并发 4、结果顺序与 manifest 一致）。对每个端点产出独立命名空间 `LIVE-001`..`LIVE-005`（不占用 `X402-*` 编号，`rules` 目录仍为 21 条）：`LIVE-001` HTTP 402 且 challenge 可解析（网络错误/超时、非 402、无法解析均 fail 并记为端点 `error`）；`LIVE-002` manifest `pay_to` 与匹配 manifest 网络的 accepts 选项 `payTo` 大小写不敏感一致且为合法地址（无匹配网络选项时记为 warn「无法确认」，由 `LIVE-003` 报 fail）；`LIVE-003` 至少一个 accepts 选项的 `network` 解析到 manifest 网络（v1 短名经 `config.v1Aliases`）；`LIVE-004` 对每个匹配网络的 accepts 选项，用 `config.chains[network].decimals` 把 `amount`（v2 `amount` / v1 `maxAmountRequired`）换算为十进制并与 manifest `price_usd` 精确比较（去尾零、无浮点；全部匹配选项一致才 pass，任一不一致或金额非法则 fail）；`LIVE-005`（仅 warn）当 `--base-url` 覆盖到与 `manifest.base_url` 不同的目标时提示未校验真实 `base_url` 本身（无覆盖或覆盖值相同则 pass）。支持 `--format human|json`、`--timeout`、`--config`、`--fail-on-warn`；端点错误不中断其他端点，整批 verdict 为 fail、退出码 1；不调用 `/verify` `/settle`、不签名、不广播、不代表链上结算。
- **目录级 manifest 批量校验（`check-catalog <dir>` 命令）**：递归发现 `<dir>` 下所有 `service.yaml` 与 `*.service.yaml`（跳过 `.git`/`node_modules`，按相对路径字典序稳定排序），逐文件复用 `check-manifest` 的同一套 `src/manifest.ts` 校验规则，并追加不占用 `X402-*` 编号的目录级 findings：`CATALOG-DUPLICATE-NAME`（多个 manifest 使用相同服务名，error/fail）与 `CATALOG-NAME-PATH-MISMATCH`（有效 manifest 的父目录名与 `name` 不一致，启发式 warning）。支持 `--format human|json|sarif`、`--out <file>`、`--fail-on-warn`；目录不存在/非目录/不可读/未发现 manifest 为 exit 2 结构化错误；任一 manifest 失败或目录级 error 为 exit 1。**纯本地离线，不发任何网络请求**。
- **目录校验基线对比 / 回归检测（`check-catalog --baseline <file>` / `--fail-on-new`，2026-12-25 新增）**：读取上一次 `check-catalog --format json`（或 `--out`）生成的报告，把 manifest 级问题与目录级 findings 归一化为稳定 key（相对路径 + code + JSONPath；目录 finding 用 code + name + 排序后的 files；不依赖行号或 message），按**多重集合**计数分类为 `new` / `fixed` / `unchanged`。CI 可加 `--fail-on-new` 只让**新增 error**（以及配合 `--fail-on-warn` 时的**新增 warning**）阻断，旧问题即使仍未修复也不阻断（退出码 0；报告 `summary.verdict` 仍如实反映当前目录失败）。JSON 追加 `baseline{file,summary}` 与 `comparison{new,fixed,unchangedCount,newErrors,newWarnings,resolvedErrors,resolvedWarnings}`；human 追加「基线对比」段；SARIF 为每条 result 添加 `baselineState: "new"|"unchanged"`，fixed 项不作为 result 输出而记录在 `runs[0].properties["x402Doctor/baseline"].fixed`。基线文件缺失/不可读 → `BASELINE_READ_FAILED`，非法 JSON/结构不符 → `BASELINE_INVALID`（均 exit 2）；`--fail-on-new` 不带 `--baseline` 为用法错误 exit 2。纯本地读取，无网络请求、无时间戳。
- **SARIF 2.1.0 输出（`--format sarif`）**：`scan-manifest`、`check-catalog`、`verify-manifest`、`facilitator`、`chain-check` 与单个 `scan` 均可输出合规 SARIF 2.1.0（`$schema`、`version`、`runs[].tool.driver.rules`——`scan`/`scan-manifest` 仅含实际出现的 `X402-*`/`X402-NET` 规则，`check-catalog` 仅含实际出现的 `MF-*`/`CATALOG-*` 规则，`verify-manifest` 始终 5 条 `LIVE-*`，`facilitator` 始终 7 条 `FAC-*`，`chain-check` 始终 10 条 `CHAIN-*`；`results` 将 fail → `error` / warn → `warning`、pass 不输出、`artifactLocation.uri` 规范化为 manifest 路径/URL/`/supported` URL/主 RPC URL、`region.startLine: 1`、稳定 `partialFingerprints`、`properties` 携带端点/规则与 evidence）；`scan-manifest --baseline` 与 `check-catalog --baseline` 为每条 result 添加 `baselineState: "new"|"unchanged"` 并把 fixed 项记录在 `runs[0].properties["x402Doctor/baseline"]`；`check-catalog` 使用 `MF-*` manifest 校验规则（`MF-PARSE`/`MF-TYPE`/`MF-REQUIRED`/`MF-VALUE`/`MF-CONDITIONAL`/`MF-UNKNOWN-KEY`）与 `CATALOG-DUPLICATE-NAME`/`CATALOG-NAME-PATH-MISMATCH`，`artifactLocation.uri` 为相对目录路径。端点请求错误使用合成规则 ID `X402-NET`（不属于 21 条协议规则）。`facilitator`、`chain-check` 与 `verify-manifest` 同时支持 `--out <file>`（三格式通用，写文件时 stdout 为空，写失败 `OUTPUT_WRITE_FAILED` 退出码 2）。可用于 GitHub code scanning（见 §6.13 示例与未验证声明）。
- **CLI**：`scan`、`mock`、`check-manifest`、`check-catalog`、`scan-manifest`、`verify-manifest`、`facilitator`、`chain-check`、`rules`，支持人类可读报告与 `--format json`（`scan` / `scan-manifest` / `check-catalog` / `verify-manifest` / `facilitator` / `chain-check` 还支持 `sarif`），`check-catalog` / `scan-manifest` / `verify-manifest` / `facilitator` / `chain-check` 支持 `--out <file>`，退出码区分规则失败与运行失败。
- **Manifest 校验**：`check-manifest` 按官方 `gokite-ai/kite-x402-services` 的 `schema/service.schema.json` 核心约束校验 `service.yaml`（零依赖，使用 Bun 内置 YAML 解析）；`parseManifestText/File` 同时导出校验后的类型化 manifest 供 `scan-manifest` / `verify-manifest` 复用；`check-catalog` 复用同一校验函数批量校验目录。
- **GitHub Action / CI**：提供复合 Action（`action.yml` + `scripts/action-scan.sh`）与示例 workflow；规则失败时阻断 CI，并保存报告工件。
- **完全离线可复现**：零运行时/开发依赖；`bun test` 无需 `bun install` 即可运行。

---

## 3. 与 Kite 生态的真实技术关联及核实依据

所有内置网络/资产/EIP-712 默认值都来自公开官方资料，并在开发期做了只读核对（2026-12-16 初核；链上 EIP-712 域于 2026-12-18 通过 `chain-check` 只读核验；详见 [docs/VERIFICATION.md](docs/VERIFICATION.md)）：

| 事实 | 采用值 | 依据 |
|---|---|---|
| Kite 主网 / 测试网 | `eip155:2366` / `eip155:2368`（EIP-155 chain ID 2366 / 2368） | Kite Docs *Network Information*；`gokite-ai/kite-x402-services` README |
| 主网结算资产 | USDC.e `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`，6 位小数 | Kite Docs *Kite Mainnet Contracts List*（Tokens on Kite Mainnet）；官方仓库 README |
| 测试网结算资产 | pieUSD `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`，18 位小数 | `gokite-ai/kite-x402-services` README（commit `893a2750`） |
| 主网 EIP-712 域 | `name: "Bridged USDC (Kite AI)"`, `version: "2"` | 官方仓库 README 网络参考表（社区参考模板交叉一致） |
| 测试网 EIP-712 域 | `name: "pieUSD"`, `version: "1"` | 官方仓库 README 网络参考表（社区参考模板交叉一致） |
| Facilitator 路径 | `https://facilitator.pieverse.io/v2`，其下 `/supported`、`/verify`、`/settle` | 官方仓库 README（特别说明 `/v2` 后缀不能丢）；Kite Docs *Service Provider Guide* 的 `/settle` 示例 |
| x402 v1 字段 | JSON body，`x402Version: 1`，`maxAmountRequired`，短网络名（如 `base`） | Kite Docs *Service Provider Guide*（`https://docs.gokite.ai/passport/seller.md`） |
| x402 v2 字段 | `PAYMENT-REQUIRED` header（base64 JSON），`x402Version: 2`，`amount`，CAIP-2 网络 `eip155:2366` / `eip155:2368`，`PAYMENT-SIGNATURE`，`PAYMENT-RESPONSE` | 官方仓库 README 的 v2 示例；Kite Docs 的 v1/v2 差异说明；公开参考模板交叉核对 |
| `verifyingContract` | 必须是 token 合约 `asset`，不是 `payTo` | EIP-712/EIP-3009 语义；参考实现 `eip3009.ts` / `kite-x402-axum` 类型与测试 |
| 默认 RPC 端点 | 主网 `https://rpc.gokite.ai`；测试网 `https://rpc-testnet.gokite.ai` | `gokite-ai/kite-x402-services` 模板 `templates/typescript-express/src/kite.ts`（只读核对） |

**官方来源 URL：**

- Kite Docs *Service Provider Guide*: <https://docs.gokite.ai/passport/seller.md>
- Kite Docs *Kite Mainnet Contracts List*: <https://docs.gokite.ai/kite-chain/3-developing/smart-contracts-list.md>
- Kite Docs *Network Information*: <https://docs.gokite.ai/kite-chain/1-getting-started/network-information.md>
- 官方仓库 `gokite-ai/kite-x402-services`（schema 与网络参考表；核对时 `main` commit `893a27509648b660bbba626b0da59619a94f04ab`）：<https://github.com/gokite-ai/kite-x402-services>

**需要明确的边界与假设：**

- **v1 的 Kite 短网络别名不是官方确认事实。** 内置的 `kite` / `kite-mainnet` → `eip155:2366`、`kite-testnet` → `eip155:2368` 是本项目为 v1 兼容提供的**可配置默认值**；如果 Kite Passport 或你的客户端使用别的短名，请通过 `--config` 覆盖 `v1Aliases`。v2 网络只接受精确的 `eip155:2366` / `eip155:2368`。
- `warnAboveWholeTokens = 10,000`、超时 1–300 秒、`exact` scheme、EIP-55 警告等是**本地一致性/卫生启发式**，不是 Kite 官方限额。
- 官方服务仓库中的 x402 流程通过 Pieverse facilitator 在 Kite 链结算；本仓库的 mock facilitator 只**模拟**这一角色，不连接 `facilitator.pieverse.io`，也不发送 RPC 请求。
- 开发期对官方仓库的核对是只读的（GitHub API / 本地克隆只读查看）；**测试只访问 localhost mock 临时端口或注入的离线 fetch**，不访问任何外部网络；外部访问入口只有四个显式命令：`facilitator`（单次 `GET /supported`）、`chain-check`（只读 JSON-RPC `eth_chainId` / `eth_call` / `eth_getCode` / `eth_getStorageAt`）、`scan-manifest`（对 manifest 中各端点各发一次未支付 HTTP 请求，除非使用注入 fetch）与 `verify-manifest`（对 manifest 中各可扫描端点各发一次未支付 HTTP 请求并比对 402 challenge，除非使用注入 fetch）。
- 本仓库的 mock facilitator 不连接 `facilitator.pieverse.io`；mock RPC 测试不连接 `rpc.gokite.ai` / `rpc-testnet.gokite.ai`。只有显式运行 `facilitator`、`chain-check`、`scan-manifest` 或 `verify-manifest` 子命令时才会访问对应外部端点；`facilitator`/`chain-check` 从不调用 `/verify` `/settle`、从不签名或广播交易；`scan-manifest` 与 `verify-manifest` 从不发送支付凭证，只做未支付 GET/POST 等探测。

**2026-12-17 真实只读核验（详见 [docs/VERIFICATION.md](docs/VERIFICATION.md) §2.2）：**

- `bun src/cli.ts facilitator` 对 `https://facilitator.pieverse.io/v2/supported` 返回 HTTP 200，`kinds` 共 8 条，其中 `eip155:2366` 与 `eip155:2368` 均为 `{"x402Version": 2, "scheme": "exact"}`，`signers` 含 `eip155:*`；`FAC-001`..`FAC-007` 全部 pass（7 pass / 0 warn / 0 fail）。
- 官方仓库 `gokite-ai/kite-x402-services`（commit `893a2750`）的 `templates/typescript-express` 在本地启动后，`scan` 分别对其 testnet（pieUSD，`eip155:2368`）与 mainnet（USDC.e，`eip155:2366`）的 `/v1/forecast` 402 响应得到 **15 pass / 0 warn / 0 fail**（按当时的 15 条未支付规则；现规则集为 21 条，其中 `X402-018..021` 为 warn-only 头部卫生建议（`018/019` 针对 402 响应，`020/021` 需支付回放），未对官方模板重新运行/回测），说明内置 Kite 链/资产/EIP-712 默认值与官方 SDK（`@x402/express` 2.25.0）实际输出的 challenge 一致。
- 边界：以上只涉及未支付响应的只读 GET 和本地模板的 402 输出；**没有**调用 `/verify` 或 `/settle`，**没有**签名/广播交易或资金移动，也不能证明该 facilitator 的结算能力。

**2026-12-18 真实只读链上核验（详见 [docs/VERIFICATION.md](docs/VERIFICATION.md) §2.3）：**

- `bun src/cli.ts chain-check --network testnet` 对 `https://rpc-testnet.gokite.ai` 执行 1 次 `eth_chainId` + 5 次 `eth_call`（全部 HTTP 200）：`eth_chainId = 0x940`（2368），`name() = "pieUSD"`，`decimals() = 18`，`symbol() = "pieUSD"`，链上 `DOMAIN_SEPARATOR = 0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182` 与本地按 `pieUSD` / version `"1"` / chainId 2368 / asset 计算值逐字节一致。`version()` 返回 JSON-RPC error `-32000 execution reverted`（该合约未暴露 `version()` 函数），按设计记为 `CHAIN-004` warn；结果 **6 pass / 1 warn / 0 fail**（退出码 0）。
- `bun src/cli.ts chain-check --network mainnet` 对 `https://rpc.gokite.ai`：`eth_chainId = 0x93e`（2366），`name() = "Bridged USDC (Kite AI)"`，`version() = "2"`，`decimals() = 6`，`symbol() = "USDC.e"`，链上 `DOMAIN_SEPARATOR = 0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d` 与本地计算一致；**7 pass / 0 warn / 0 fail**（退出码 0）。
- 分析：内置 Kite 常量（chainId、asset、name、version、decimals、symbol 与 EIP-712 domain separator）与真实部署一致，无需修改 `src/config.ts`。测试网 `version()` revert 是合约接口差异，不影响 EIP-712 域：链上 `DOMAIN_SEPARATOR()` 明确使用了 version `"1"`。
- 边界：只读 `eth_chainId` 与 `eth_call(..., "latest")`；不签名、不广播交易、不查询余额、不调用 facilitator `/verify` `/settle`，不能证明支付结算或代币转账可执行。

**2026-12-21 补充只读链上核验（`eth_getCode` / `eth_getStorageAt`，详见 [docs/VERIFICATION.md](docs/VERIFICATION.md) §2.7）：**

- `bun src/cli.ts chain-check --network testnet` 对 `https://rpc-testnet.gokite.ai` 执行 1 次 `eth_chainId` + 5 次 `eth_call` + 1 次 `eth_getCode` + 1 次 `eth_getStorageAt`（全部 HTTP 200）：资产合约 `0x3812…621A` **存在合约代码（5193 字节）**，EIP-1967 实现槽为零（`0x000…000`）→ **非 EIP-1967 代理 / 未设置实现槽**；`CHAIN-001/002/003/005/006/007/008/009` pass，`CHAIN-004` warn（`version()` revert）→ **8 pass / 1 warn / 0 fail**（退出码 0）。
- `bun src/cli.ts chain-check --network mainnet` 对 `https://rpc.gokite.ai`：资产合约 `0x7aB6…149e` **存在合约代码（1798 字节）**，EIP-1967 实现槽为零 → **非 EIP-1967 代理 / 未设置实现槽**；**9 pass / 0 warn / 0 fail**（退出码 0）。
- 边界：仅新增只读 `eth_getCode`（asset）与 `eth_getStorageAt`（EIP-1967 implementation slot）；两个真实资产实现槽均为零，因此真实 RPC 上**未**触发“非零槽 → 对 implementation 调用 `eth_getCode`”分支（该分支仅由离线 mock 测试覆盖）。不签名、不广播交易、不查询余额、不读取合约源码或升级历史，不能证明支付结算或代币转账可执行。

---

## 4. 架构总览

```
                           ┌──────────────────────────────┐
  Parser (src/parser.ts)   │  v1 JSON body / v2 base64    │
  ────────────────────────▶│  PAYMENT-REQUIRED header     │──▶ 结构化 ParseIssue
                           └──────────────┬───────────────┘
                                          ▼
  Rules (src/rules.ts)     21 条稳定规则，pass/warn/fail + evidence
                                          │
        ┌─────────────────────────────────┼─────────────────────────────────┐
        ▼                                 ▼                                 ▼
  Scanner (src/scanner.ts)         Payment (src/payment.ts)         Mock (src/mock.ts + facilitator.ts)
  未支付探测 + 可选支付回放         真实 EIP-712 签名 / 可注入 signer   /supported /verify /settle
  echo 指纹检测 / 限时 / 限 body    Keccak + secp256k1 + EIP-712      clean / leaky / sloppy / broken / v1 卖方 + 上游
        │                                 │                                 │
        ▼                                 └──────────────┬──────────────────┘
  Report (src/report.ts)                                 ▼
  human / JSON / SARIF 2.1.0 + 退出码       tests/（602 个离线测试）

  Manifest 批量扫描（显式只读未支付 live 请求）:
  ScanManifest (src/scan-manifest.ts) — validate service.yaml → build URLs → scanUrl ×N (bounded concurrency)
                                           → human/JSON/SARIF；可选 --baseline 对比（稳定 method+path key、多重集合 new/fixed/unchanged）
  VerifyManifest (src/verify-manifest.ts) — validate service.yaml → build URLs（复用 scan-manifest）→ scanUrl ×N 未支付
                                           → 解析 402 challenge → 比对 manifest 声明 vs 实际（LIVE-001..LIVE-005）→ human/JSON/SARIF
  Sarif (src/sarif.ts) — SARIF 2.1.0（scan-manifest 与 scan 共用规则映射 / X402-NET；verify-manifest 的 LIVE-001..LIVE-005 规则；facilitator 的 FAC-001..FAC-007 规则；chain-check 的 CHAIN-001..CHAIN-010 规则；scan-manifest --baseline 的 baselineState）

  其他显式只读联网命令（不在离线规则链内，均支持 human/JSON/SARIF 2.1.0 与 --out <file>）:
  FacilitatorCheck (src/facilitator-check.ts) — 单次 GET /supported → FAC-001..FAC-007
  ChainCheck (src/chain-check.ts) — 每个 RPC: eth_chainId/eth_call/eth_getCode/eth_getStorageAt → CHAIN-001..CHAIN-009
                                    + 多 RPC（≥2 个 --rpc）交叉比对 → crossCheck + CHAIN-010
```

更详细的数据结构与信任边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

```
x402-doctor/
├── action.yml                     # 复合 GitHub Action
├── .github/workflows/x402-doctor.yml
├── docs/
│   ├── ARCHITECTURE.md
│   └── VERIFICATION.md            # 事实来源、已验证 / 模拟 / 未验证清单
├── examples/service.yaml          # 可校验的虚构测试网 manifest 示例
├── scripts/action-scan.sh
├── scripts/build-binary.sh       # 单文件二进制构建（bun build --compile；--outfile / --clean / --smoke）
├── scripts/smoke-binary.sh       # 已编译二进制冒烟（quick + 本地 mock/scan e2e，仅 127.0.0.1）
├── Dockerfile                    # 多阶段：oven/bun:1.4.5 编译 → gcr.io/distroless/base-debian12:nonroot 运行
├── .dockerignore
├── src/
│   ├── cli.ts                     # scan / mock / check-manifest / check-catalog / scan-manifest / verify-manifest / facilitator / chain-check / rules
│   ├── config.ts                  # Kite 网络/资产默认值与 --config 覆盖
│   ├── parser.ts                  # v1/v2 challenge 解析与结构化错误
│   ├── rules.ts                   # 21 条 X402 规则与汇总（含 402/付费 200 头部卫生 X402-018..021）
│   ├── scanner.ts                 # HTTP 探测、支付回放、回显检测、报告组装
│   ├── payment.ts                 # 离线支付生成、signer 接口、凭证指纹
│   ├── facilitator.ts             # mock facilitator 的纯验证逻辑（v2 EIP-712 验签 + v1 适配器）
│   ├── facilitator-check.ts       # 只读 GET /supported（FAC-001..FAC-007）
│   ├── chain-check.ts             # 只读 JSON-RPC 链上核验（CHAIN-001..CHAIN-010）、多 RPC 交叉验证、ABI/代码/存储槽解析与 EIP-1967
│   ├── mock.ts                    # localhost mock facilitator + clean/leaky/sloppy/broken/v1 卖方 + 上游
│   ├── manifest.ts                # service.yaml 校验 + 类型化解析（scan-manifest / verify-manifest 复用）
│   ├── check-catalog.ts           # 目录级 manifest 校验、稳定 issue key、基线对比（--baseline / --fail-on-new）
│   ├── scan-manifest.ts           # manifest 批量未支付扫描、URL 构建、并发池、报告格式化、基线对比（--baseline / --fail-on-new）
│   ├── verify-manifest.ts         # manifest 声明 vs 实际 402 challenge 核验（LIVE-001..LIVE-005）、human/JSON 报告格式化
│   ├── sarif.ts                   # SARIF 2.1.0 生成（X402-001..021 + 合成 X402-NET + MF-*/CATALOG-* + LIVE-001..005 + FAC-001..007 + CHAIN-001..010 + baselineState）
│   ├── report.ts                  # human / JSON 报告渲染
│   ├── test-keys.ts               # 公开、确定性的 TEST-ONLY 密钥
│   ├── errors.ts / version.ts
│   ├── crypto/{keccak,secp256k1,eip712}.ts
│   └── util/{address,base64,hex,stable-json}.ts
└── tests/                         # 24 个测试文件、602 个测试
```

---

## 5. 安装与运行

要求 **Bun >= 1.4**（使用 `Bun.serve` 与内置 `Bun.YAML`）。**零运行时依赖**，无需 `bun install`，离线可运行。

```bash
cd x402-doctor
bun --version          # 开发验证环境：1.4.5
bun test               # 602 pass / 0 fail (24 files)
bun src/cli.ts --help
```

如果希望直接使用 `x402-doctor` 命令，可在本机执行 `bun link`（不涉及任何远端发布）；本文其余示例均使用 `bun src/cli.ts`。

### 5.1 单文件二进制（`bun build --compile`）

需要分发或目标机器没有 Bun 时，可编译为**单文件可执行程序**（内嵌 Bun 运行时与全部零依赖源码，运行时不需要 Bun、`node_modules` 或外网）：

```bash
bash scripts/build-binary.sh                 # 等价于 bun run build:binary；默认输出 dist/x402-doctor（git 忽略）
bash scripts/build-binary.sh --outfile /tmp/x402-doctor --clean   # 自定义输出路径 / 先清空 dist/
bash scripts/smoke-binary.sh                 # 等价于 bun run smoke:binary；对 dist/x402-doctor 做真实冒烟
bash scripts/build-binary.sh --smoke         # 构建后自动运行冒烟
```

- 构建脚本 `scripts/build-binary.sh`（`set -euo pipefail`）调用 `bun build --compile ./src/cli.ts --outfile <outfile>`；默认输出 `dist/x402-doctor`（`dist/` 在 `.gitignore` 中，**不会**被提交）。`--outfile <path>` 或位置参数可覆盖输出路径；`--clean` 先删除整个 `dist/`；`--smoke` 构建后自动运行冒烟脚本。Bun 1.4.5 在 macOS 上编译后会在编译进程当前目录留下隐藏的 `.<hash>-00000000.bun-build` 临时文件，因此脚本在 `mktemp -d` 临时目录中执行编译并用 `EXIT` trap 清理，`.gitignore` 也忽略 `*.bun-build`。
- `scripts/smoke-binary.sh` 只访问 `127.0.0.1`（`--mode all|quick|e2e`，默认 `all`；以 `mock --port 0` 启动本地 mock、从日志解析实际端口，并用 `EXIT` trap 结束进程和删除临时目录）。真实断言：`--version` / `--help`；`rules --format json` 恰有 21 条唯一 `X402-001..X402-021`；`check-manifest examples/service.yaml` PASS；`check-catalog examples` `filesTotal=1 / verdict=pass`；无参数/未知命令/坏 `--format`/缺失 manifest 退出码均为 2；e2e 断言 clean 未支付扫描 `17 pass / 0 fail`（退出码 0）、`--generate-payment` 离线 EIP-712 付费回放 `21 pass / 0 fail`（退出码 0）、broken 卖方 `7 fail`（退出码 1，非零退出码正确传递）、human 报告 `PASS — 17 pass / 0 warn / 0 fail`、mock 进程被清理。
- **本地真实构建与冒烟（2026-12-28，macOS Darwin 27.3.0 arm64，Bun 1.4.5）**：`bash scripts/build-binary.sh --clean` 输出 `Built .../dist/x402-doctor (85M, 89523330 bytes)`，`file` 为 `Mach-O 64-bit executable arm64`；`bash scripts/smoke-binary.sh` 全部通过：

```text
== binary: /Users/a0000/projects/competition/web3/x402-doctor/dist/x402-doctor
== quick checks (offline)
ok   --version: x402-doctor 0.1.0
ok   --help: USAGE + subcommands
ok   rules --format json: 21 rules (X402-001..X402-021)
ok   check-manifest examples/service.yaml: PASS
ok   check-catalog examples: 1 pass / verdict pass
ok   non-zero exit codes: usage/unknown/bad-format/missing-file all exit 2
== e2e checks (local mock on 127.0.0.1)
ok   mock started: http://127.0.0.1:55124 (pid ...)
ok   scan clean seller (unpaid): 17 pass / 0 fail, exit 0
ok   scan clean seller (--generate-payment, offline EIP-712): 21 pass / 0 fail, exit 0
ok   scan broken seller: 7 fail, exit 1 (non-zero exit propagated)
ok   scan clean seller (human report): PASS — 17 pass / 0 warn / 0 fail
ok   mock stopped and cleaned up
Binary smoke test passed (all): .../dist/x402-doctor
```

- **GitHub 托管 runner（linux/x64）**：`binary` job 构建出 `dist/x402-doctor` **105M（109582512 bytes）**，`file` 为 `ELF 64-bit LSB executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2, for GNU/Linux 3.2.0 ... not stripped`；quick + e2e 冒烟全部通过，并上传 artifact `x402-doctor-linux-x64`（zip 52082669 bytes，保留 7 天）。见 §10。
- 说明：产物是**单平台、未签名、未 strip** 的编译二进制（约 85–105 MB，因内嵌 Bun 运行时）；跨平台分发需在对应平台分别编译（CI 目前只构建 linux/x64）。

### 5.2 Docker 镜像（多阶段、运行时无外网依赖）

`Dockerfile` 为两阶段构建：在 `oven/bun:1.4.5` 中 `bun build --compile`，运行阶段只把单个二进制复制到 `gcr.io/distroless/base-debian12:nonroot`（无 shell/包管理器、`USER nonroot:nonroot`、`ENTRYPOINT ["x402-doctor"]`、默认 `CMD ["--help"]`）。仓库没有 `tsconfig.json`，也无需 `bun install`（零运行时依赖）；`.dockerignore` 排除 `.git`/`tests`/`docs`/`dist` 等，构建上下文只发送 `package.json` 与 `src/`。

```bash
docker build -t x402-doctor:local .
docker run --rm x402-doctor:local --version
docker run --rm x402-doctor:local rules --format json
docker run --rm -v "$PWD/examples:/examples:ro" x402-doctor:local check-manifest /examples/service.yaml
docker run --rm -v "$PWD/examples:/examples:ro" x402-doctor:local check-catalog /examples
# 本地 mock + scan（容器内 mock 监听 0.0.0.0:14020，另一个容器用 --network host 扫描）
docker run -d --name x402-mock -p 127.0.0.1:14020:14020 x402-doctor:local mock --port 14020 --host 0.0.0.0
docker run --rm --network host x402-doctor:local scan http://127.0.0.1:14020/v1/weather --format json
docker rm -f x402-mock
```

- **本地 Docker 真实构建（2026-12-28，Docker 28.4.0 / colima，linux/arm64）**：`docker build -t x402-doctor:local .` 成功；`docker image ls` 显示 `207MB`（二进制层 110MB），`docker image inspect` 为 `arch=arm64 os=linux user=nonroot:nonroot entrypoint=["x402-doctor"] cmd=["--help"]`。真实运行：`--version` → `x402-doctor 0.1.0`；`rules --format json` → 21 条规则；挂载 `examples/` 后 `check-manifest /examples/service.yaml` → `PASS — 0 error(s) / 0 warning(s)`；`check-catalog /examples` → `filesTotal=1 filesPass=1 ... verdict=pass`；容器内 mock（`/healthz` → `{"status":"ok","mock":true}`）配合 `--network host` 容器 `scan /v1/weather` → `17 pass / 0 warn / 0 fail`（退出码 0）、`scan /v1/broken` → `8 pass / 1 warn / 7 fail`（退出码 1）。
- **GitHub 托管 runner（linux/amd64，ubuntu-26.04）**：`docker` job 真实构建并冒烟通过——镜像 `x402-doctor:ci` **195MB**，`arch=amd64 os=linux user=nonroot:nonroot entrypoint=["x402-doctor"] cmd=["--help"]`；镜像内 `--version`、`rules --format json`（21 条）、`check-manifest`/`check-catalog`（只读挂载 `examples/`）以及容器间 mock + scan（clean 通过、broken 退出码 1）全部通过。见 §10。镜像**未**推送到任何 registry；本地未测试 linux/amd64 构建（由 CI 验证）。

---

## 6. CLI 用法与真实输出

### 6.1 启动本地 mock 生态

终端 A：

```bash
$ bun src/cli.ts mock
x402-doctor v0.1.0 — LOCAL MOCK ONLY (no on-chain settlement)
Base URL        : http://127.0.0.1:4020
Facilitator     : http://127.0.0.1:4020/v2  (/supported, /verify, /settle; also at root)
Seller (clean)  : http://127.0.0.1:4020/v1/weather
Seller (v1)     : http://127.0.0.1:4020/v1/weather-v1  (x402 v1 JSON body challenge + X-Payment / X-PAYMENT-RESPONSE)
Seller (leaky)  : http://127.0.0.1:4020/v1/leaky  (demo bug: forwards + echoes credentials)
Seller (sloppy) : http://127.0.0.1:4020/v1/sloppy  (poor 402/paid-200 header hygiene: warn only)
Seller (broken) : http://127.0.0.1:4020/v1/broken  (deliberately non-compliant 402 challenge)
Mock upstream   : http://127.0.0.1:4020/__mock/upstream
Observations    : http://127.0.0.1:4020/__mock/observations  (POST /__mock/reset clears state)
Health          : http://127.0.0.1:4020/healthz
Network         : eip155:2368 (pieUSD, 18 decimals), amount=1000000000000000, payTo=0xf3717C91c424BbCF7AE96E0A105253E985c616de
Settlement      : simulated only; transactions are synthetic and never broadcast.
Press Ctrl+C to stop.
```

可用选项：`--port`（默认 4020，`0` 让系统分配空闲端口）、`--host`（默认 `127.0.0.1`）、`--network`（`eip155:2368`/`testnet` 或 `eip155:2366`/`mainnet`）、`--amount`（原子单位整数）、`--max-timeout`（默认 60）。

### 6.2 未支付扫描（clean 卖方）

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/weather
x402-doctor v0.1.0 — x402 Kite 卖方一致性报告

目标      : GET http://127.0.0.1:4020/v1/weather
首次响应  : HTTP 402 · PAYMENT-REQUIRED 存在
Challenge : x402 v2 · 来源 header · 1 个 accepts 选项
支付回放  : 未执行（仅未支付静态检查）
结论      : PASS — 17 pass / 0 warn / 0 fail

范围说明  : 仅离线协议/结构检查；不广播交易，也不证明链上结算。

规则结果
--------
[PASS] X402-001  402 响应包含可解析的 x402 challenge
       已解析 x402 v2 challenge（来源 header，1 个 accepts 选项）
       证据: {"source":"header","headerPresent":true,"bodyPresent":true,"version":2,"optionCount":1,"decodeErrors":[],"headerBodyConflict":false}
[PASS] X402-002  未支付请求返回 HTTP 402
       未支付请求返回 HTTP 402
       证据: {"status":402,"expected":402}
...
[PASS] X402-011  EIP-712 域匹配 Kite 资产
       EIP-712 域 name/version 与 Kite 资产匹配，domain separator 使用 verifyingContract = asset 计算
       证据: {"note":"verifyingContract is the token contract (asset), not payTo.","options":[...]}
...
[PASS] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge
       402 响应 Cache-Control 含 no-store，不允许共享缓存 challenge
       证据: {"cacheControl":"no-store","directives":["no-store"],"hasNoStore":true,...,"reason":"PROTECTED"}
[PASS] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED
       402 响应通过 Access-Control-Expose-Headers 显式暴露了 PAYMENT-REQUIRED
       证据: {"accessControlAllowOrigin":"*","accessControlExposeHeaders":"PAYMENT-REQUIRED, PAYMENT-RESPONSE","exposedHeaders":["payment-required","payment-response"],"paymentRequiredExposed":true,...,"reason":"PAYMENT_REQUIRED_EXPOSED"}
未评估    : X402-016（需要支付回放（--payment 或 --generate-payment））；X402-017（需要支付回放（--payment 或 --generate-payment））；X402-020（需要支付回放（--payment 或 --generate-payment））；X402-021（需要支付回放（--payment 或 --generate-payment））
```

退出码 `0`，`notEvaluated` 明确说明 `X402-016/017/020/021` 需要支付回放才会评估。clean mock 卖方的 402 响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *` 与 `Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE`，因此 17 条未支付规则全部 pass。

### 6.3 离线生成测试支付并回放

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/weather --generate-payment
...
支付回放  : 已执行（offline-generated-test-payment，PAYMENT-SIGNATURE）→ HTTP 200 · PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）
            凭证回显: 未检测到
结论      : PASS — 21 pass / 0 warn / 0 fail

范围说明  : 仅离线协议/结构检查；不广播交易，也不证明链上结算。
            PAYMENT-RESPONSE 标有 mock/simulated：只表示本地模拟结算，未上链。
...
[PASS] X402-020  付费成功响应 Cache-Control 禁止共享缓存付费内容
       付费成功响应 Cache-Control 含 no-store，不允许共享缓存付费内容
[PASS] X402-021  带 ACAO 的付费成功响应通过 Expose-Headers 暴露支付响应头
       付费成功响应通过 Access-Control-Expose-Headers 显式暴露了 PAYMENT-RESPONSE
```

这次回放实际经过了：本地生成 EIP-712 签名 → `mock seller` → mock facilitator `/verify`（真实公钥恢复验签）→ mock 上游 → `/settle` → 200 + `PAYMENT-RESPONSE`。付费 200 响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *` 与 `Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE`，因此 `X402-020/021`（以及未支付的 `X402-018/019`）全部 pass，`notEvaluated` 为空。`PAYMENT-RESPONSE` 解码后包含 `success: true`、合成的 `transaction`（64 位 hex）、`network`，以及明确的 `mock: true; simulated: true`。**这不是链上结算。**

> 2026-12-22 本地 mock 实测摘要（`bun src/cli.ts mock --port 4031` + `scan --generate-payment --format json`，仅本地 `127.0.0.1`、模拟结算）：`/v1/weather` 与 `/v1/weather-v1` 均为 `summary = { pass: 21, warn: 0, fail: 0, total: 21, verdict: "pass" }`、`notEvaluated = []`；`X402-020` evidence 为 `cacheControl: "no-store", reason: "PROTECTED", responseStatus: 200`；`X402-021` 在 v2 为 `requiredExposedHeader: "PAYMENT-RESPONSE", paymentResponseExposed: true, reason: "PAYMENT_RESPONSE_EXPOSED"`，在 v1 为 `requiredExposedHeader: "X-PAYMENT-RESPONSE", paymentResponseExposed: true`；`paidProbe.responseHeaders` 仅含三个非敏感头。`/v1/sloppy --generate-payment` 为 `17 pass / 4 warn / 0 fail`（退出码 0），`/v1/leaky --generate-payment` 为 `18 pass / 0 warn / 1 fail`（`X402-016` fail，`X402-020/021` 因回显列入 `notEvaluated`）。以上均为**本地 mock**结果，不代表真实卖方或链上结算。

### 6.3.1 v1 mock 卖方端到端（`/v1/weather-v1`）

`/v1/weather-v1` 是同一本地 mock 服务中的 **x402 v1** 卖方路径：未支付时返回 **HTTP 402 + JSON body challenge**（无 `PAYMENT-REQUIRED` 头；`x402Version: 1`、`maxAmountRequired`、短网络名 `kite-testnet`/`kite-mainnet`（由 `config.v1Aliases` 决定）以及 `resource`/`description`/`mimeType`）；带 `X-Payment` 时 base64 解码 v1 载荷 `{ x402Version: 1, scheme, network, payload: { signature, authorization } }`，经 `verifyExactEvmPaymentV1` 适配为 v2 等价校验后真实做 EIP-712 验签、时间窗与 nonce 重放检查，再转发 clean mock 上游（剥离 `X-Payment` 等客户端凭证，注入自己的 `x-mock-upstream-auth`）、调用 `/v2/settle`（以 v2 等价 requirements 传入），成功返回 HTTP 200 + `X-PAYMENT-RESPONSE`（base64 JSON，含 `success: true`、合成 `transaction`、`network`、`payer`、`mock: true`、`simulated: true` 与未上链说明）。校验失败/重放返回 HTTP 402 + v1 challenge body，并附带 `error`/`reason`（如 `payment_rejected` + `nonce_already_used`、`authorization_expired`、`authorization_value_mismatch`、`invalid_signature`），不调用上游与 settle。

未支付扫描（真实本地 mock 输出，端口 4020）得到 `17 pass / 0 warn / 0 fail`（`X402-001` 来源 body；`X402-004` 期望 `maxAmountRequired`；`X402-005` 经 v1 别名解析到 `eip155:2368`；`X402-018/019` 因 402 响应带 `Cache-Control: no-store`、ACAO 与显式 `Expose-Headers` 而 pass；`X402-016/017/020/021` 列入 notEvaluated）：

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1
x402-doctor v0.1.0 — x402 Kite 卖方一致性报告

目标      : GET http://127.0.0.1:4020/v1/weather-v1
首次响应  : HTTP 402 · PAYMENT-REQUIRED 不存在
Challenge : x402 v1 · 来源 body · 1 个 accepts 选项
支付回放  : 未执行（仅未支付静态检查）
结论      : PASS — 17 pass / 0 warn / 0 fail
...
[PASS] X402-004  版本与字段名、网络格式一致
       x402 v1 的全部选项均使用 maxAmountRequired 与 short network name (lowercase)
...
[PASS] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge
[PASS] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED
未评估    : X402-016（需要支付回放（--payment 或 --generate-payment））；X402-017（需要支付回放（--payment 或 --generate-payment））；X402-020（需要支付回放（--payment 或 --generate-payment））；X402-021（需要支付回放（--payment 或 --generate-payment））
```

`--generate-payment` 会为 v1 challenge 生成 v1 载荷并通过 **`X-Payment`** 头回放，经过 `mock seller → /verify → mock 上游 → /settle → 200 + X-PAYMENT-RESPONSE`，规则 `X402-016/017/020/021` 均评估并通过（`X402-017` 按 v1 读取 `X-PAYMENT-RESPONSE` 并核对 `network: eip155:2368`；`X402-021` 按 v1 要求 `Access-Control-Expose-Headers` 显式包含 `X-PAYMENT-RESPONSE`），得到 `21 pass / 0 warn / 0 fail`：

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1 --generate-payment
...
支付回放  : 已执行（offline-generated-test-payment，X-Payment）→ HTTP 200 · X-PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）
            凭证回显: 未检测到
结论      : PASS — 21 pass / 0 warn / 0 fail

范围说明  : 仅离线协议/结构检查；不广播交易，也不证明链上结算。
            X-PAYMENT-RESPONSE 标有 mock/simulated：只表示本地模拟结算，未上链。
...
[PASS] X402-016  支付凭证未在响应中回显
       支付回放响应头与 body 均未回显凭证、签名或 nonce
       证据: {"mode":"offline-generated-test-payment","headerName":"X-Payment","status":200,"echoDetected":false,"echoLocations":[],"credentialFingerprintsLogged":false}
[PASS] X402-017  支付回放返回 200 且 PAYMENT-RESPONSE 结构有效
       X-PAYMENT-RESPONSE 结构有效（标有 mock/simulated：仅本地模拟结算，未上链）
       证据: {"mode":"offline-generated-test-payment","headerName":"X-Payment","status":200,"fetchError":null,"paymentResponseHeaderPresent":true,"paymentResponseHeaderName":"X-PAYMENT-RESPONSE",...,"settlementVerifiedOnChain":false,"success":true,...}
[PASS] X402-020  付费成功响应 Cache-Control 禁止共享缓存付费内容
       付费成功响应 Cache-Control 含 no-store，不允许共享缓存付费内容
[PASS] X402-021  带 ACAO 的付费成功响应通过 Expose-Headers 暴露支付响应头
       付费成功响应通过 Access-Control-Expose-Headers 显式暴露了 X-PAYMENT-RESPONSE
```

该流程同样适用于 `--payment <v1 base64>`；v1 回放请求使用 `X-Payment` 而不是 `PAYMENT-SIGNATURE`，成功响应读取 `X-PAYMENT-RESPONSE` 而不是 `PAYMENT-RESPONSE`（v2 行为保持不变）。上游请求与 `/__mock/observations` 均不包含 `X-Payment` 或任何凭证值。

### 6.4 检测凭证回显（leaky 卖方）

`/v1/leaky` 是故意写坏的演示端点：它把 `PAYMENT-SIGNATURE` 转发给 mock 上游，上游把收到的头回显在响应 body 里。

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/leaky --generate-payment
...
支付回放  : 已执行（offline-generated-test-payment，PAYMENT-SIGNATURE）→ HTTP 200 · PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）
            凭证回显: 检测到（body）
结论      : FAIL — 18 pass / 0 warn / 1 fail
...
[FAIL] X402-016  支付凭证未在响应中回显
       支付凭证或签名被回显到响应：body
       证据: {"mode":"offline-generated-test-payment","headerName":"PAYMENT-SIGNATURE","status":200,"echoDetected":true,"echoLocations":["body"],"credentialFingerprintsLogged":false}
[PASS] X402-017  支付回放返回 200 且 PAYMENT-RESPONSE 结构有效
       PAYMENT-RESPONSE 结构有效（标有 mock/simulated：仅本地模拟结算，未上链）
...
```

退出码 `1`。`--format json` 的输出片段（真实运行结果）：

```json
{
  "summary": { "pass": 18, "warn": 0, "fail": 1, "total": 19, "verdict": "fail" },
  "scope": { "offlineChecksOnly": true, "onChainSettlementVerified": false, "mockSettlementObserved": true },
  "paidProbe": {
    "attempted": true,
    "mode": "offline-generated-test-payment",
    "headerName": "PAYMENT-SIGNATURE",
    "status": 200,
    "paymentResponseHeaderPresent": true,
    "paymentResponseSummary": {
      "success": true,
      "transaction": "0x461795c59a571d4c2da9438acf7663d28a4c200f041de15c626af77da330c5ca",
      "network": "eip155:2368",
      "mock": true,
      "simulated": true
    },
    "echoDetected": true,
    "echoLocations": ["body"],
    "simulatedSettlement": true,
    "onChainSettlementVerified": false
  }
}
```

`X402-016` 的指纹包括原始 header、解码后的签名与 nonce；报告中只记录回显**位置**（如 `body`、`header:x-debug`），不打印任何凭证值。由于检测到凭证回显，付费成功响应头卫生规则 `X402-020/021` 不在该路径上评估，而是以“支付回放检测到凭证回显（body）…”的原因列入 `notEvaluated`；因此 leaky 付费扫描的 findings 总数为 19（18 pass / 1 fail），`notEvaluated` 为 `X402-020`、`X402-021`。

### 6.5 不合规 challenge 演示

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/broken --format json
# summary: { "pass": 8, "warn": 1, "fail": 7, "total": 16, "verdict": "fail" }
# 失败: X402-004,005,006,007,008,009,010；警告: X402-011（网络无法解析）；退出码 1
# notEvaluated 还列出 X402-019（该响应未带 Access-Control-Allow-Origin）、X402-020、X402-021（未执行支付回放）
```

`/v1/sloppy` 演示**仅头部卫生 warn、不 fail** 的合规卖方：challenge 本身完全合规，但 402 响应带 `Cache-Control: public, max-age=60`，`Access-Control-Allow-Origin: *` 却缺少 `Access-Control-Expose-Headers`；其付费成功 200 响应故意保留同样差的缓存/CORS 头，因此 `--generate-payment` 时会额外触发 `X402-020/021` warn。未支付扫描真实本地 mock 运行结果：

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/sloppy
...
结论      : WARN — 15 pass / 2 warn / 0 fail
...
[WARN] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge
       402 响应 Cache-Control 含 public，challenge 可能被共享缓存
       证据: {"cacheControl":"public, max-age=60","directives":["public","max-age"],"hasPublic":true,"hasMaxAge":true,"protectiveDirectivePresent":false,...,"reason":"PUBLIC_CACHEABLE"}
[WARN] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED
       402 响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-REQUIRED
       证据: {"accessControlAllowOrigin":"*","accessControlExposeHeaders":null,"exposedHeaders":[],"paymentRequiredExposed":false,...,"reason":"MISSING_EXPOSE_HEADERS"}

未评估    : X402-016（需要支付回放（--payment 或 --generate-payment））；X402-017（需要支付回放（--payment 或 --generate-payment））；X402-020（需要支付回放（--payment 或 --generate-payment））；X402-021（需要支付回放（--payment 或 --generate-payment））
```

退出码仍为 `0`（这些头部卫生规则从不 fail）；只有加 `--fail-on-warn` 时退出码才变为 `1`。

付费回放同一 sloppy 卖方（`--generate-payment`，真实本地 mock 运行）：

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/sloppy --generate-payment
...
结论      : WARN — 17 pass / 4 warn / 0 fail
...
[WARN] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge
[WARN] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED
[WARN] X402-020  付费成功响应 Cache-Control 禁止共享缓存付费内容
       付费成功响应 Cache-Control 含 public，付费内容可能被共享缓存
       证据: {"cacheControl":"public, max-age=60","directives":["public","max-age"],...,"reason":"PUBLIC_CACHEABLE","responseStatus":200}
[WARN] X402-021  带 ACAO 的付费成功响应通过 Expose-Headers 暴露支付响应头
       付费成功响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-RESPONSE
       证据: {"accessControlAllowOrigin":"*","accessControlExposeHeaders":null,...,"requiredExposedHeader":"PAYMENT-RESPONSE","paymentResponseExposed":false,...,"reason":"MISSING_EXPOSE_HEADERS"}
```

退出码仍为 `0`（4 条 warn / 0 fail），加 `--fail-on-warn` 时为 `1`。

### 6.6 回放已有支付凭证

```bash
# 在本例中 PAYMENT_SIGNATURE 是你自己的测试凭证；工具不会把它写入报告，
# 但 shell history / 进程环境仍可能暴露它，切勿使用真实资金凭证做演示。
bun src/cli.ts scan https://seller.example/v1/data --payment "$PAYMENT_SIGNATURE" --format json
```

- 工具根据 challenge 版本选择 header：v2 用 `PAYMENT-SIGNATURE`，v1 用 `X-Payment`；对应地读取 v2 `PAYMENT-RESPONSE` / v1 `X-PAYMENT-RESPONSE`。
- 初始未支付请求永远不会携带任何调用方凭证。
- 若回放返回 401/402/500 或缺少有效 `PAYMENT-RESPONSE`（v1：`X-PAYMENT-RESPONSE`），`X402-017` 会失败；重放同一凭证通常会被合规 facilitator 拒绝。

### 6.7 `check-manifest`

```bash
$ bun src/cli.ts check-manifest examples/service.yaml
x402-doctor v0.1.0 — service.yaml manifest 校验

文件      : examples/service.yaml
结论      : PASS — 0 error(s) / 0 warning(s)
name      : mock-weather
status    : testnet
network   : eip155:2368

校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).
这是静态 manifest 校验；不会检查服务是否真实部署或可支付。
```

校验的约束对应官方 schema 的核心部分：顶层/嵌套未知键、必填字段、`schema: 1`、`name` 正则、描述长度、`maintainer.github`、`status`/`network` 枚举、`pay_to` 地址、`base_url`（无路径的 https origin）、`upstream`、`endpoints`（1–50 个、method/path/summary/price_usd/example_request/pitfalls）、`categories`（1–3 个）、`tags`（≤10 个）、`source`，以及 `status` 与 `network` / `base_url` 的条件约束。JSON 输出：`--format json`。

### 6.7.1 `check-catalog <dir>`（目录级 manifest 批量校验）

```bash
bun src/cli.ts check-catalog services/
bun src/cli.ts check-catalog services/ --format json --out catalog-report.json
bun src/cli.ts check-catalog services/ --format sarif --out x402-catalog.sarif
bun src/cli.ts check-catalog services/ --fail-on-warn
bun src/cli.ts check-catalog services/ --baseline catalog-baseline.json --fail-on-new
bun src/cli.ts check-catalog services/ --baseline catalog-baseline.json --fail-on-new --fail-on-warn --format sarif --out x402-catalog.sarif
```

**发现与校验规则（已由 `tests/check-catalog.test.ts` 固定；基线对比由 `tests/catalog-baseline.test.ts` 固定）：**

- **文件发现**：递归遍历 `<dir>`，只收集文件名为 `service.yaml` 或 `*.service.yaml` 的文件（大小写不敏感；`other.yaml`、`service.yml`、`SERVICE.yaml.bak` 等一律忽略；不跟随符号链接目录）；跳过 `.git` 与 `node_modules` 目录。相对路径统一为 `/` 分隔，并按 code unit 字典序稳定排序（报告与 SARIF 均使用该相对路径，不含绝对路径或时间戳）。
- **逐文件校验**：直接调用 `parseManifestFile`（与 `check-manifest` 完全相同的 `src/manifest.ts` 规则与错误码 `MF-PARSE`/`MF-TYPE`/`MF-REQUIRED`/`MF-VALUE`/`MF-CONDITIONAL`/`MF-UNKNOWN-KEY`），不重复实现规则。每文件输出 `file`（相对路径）、`ok`、`name`/`status`/`network`、`base_url`（仅有效 manifest 提供，否则 `null`）、`errors[]`、`warnings[]`、`summary: { errors, warnings }`。
- **目录级 findings（不是 `X402-*` 协议规则，不影响 21 条规则目录）**：
  - `CATALOG-DUPLICATE-NAME`（`severity: "error"`）：多个 manifest 声明了相同的 `name`（含其他字段无效但可读出 `name` 的 manifest）→ 每个重复 name 一条，`files[]` 按路径排序列出所有涉及文件；计入 `catalogErrors`，使 verdict 为 `fail`、退出码 1。
  - `CATALOG-NAME-PATH-MISMATCH`（`severity: "warning"`，**本项目启发式约定**不是官方 schema 要求）：有效 manifest 的相对路径存在父目录，且父目录最后一段与 `name` 不一致（官方约定是 `services/<name>/service.yaml`；根目录直接的 `service.yaml` 不检查）→ 每条一个文件；计入 `catalogWarnings`，默认不使 verdict 失败，`--fail-on-warn` 时退出码 1。
  - 其余 schema 字段（`status`/`network`/`base_url` 等）完全由 manifest 校验覆盖，不重复检查；不提供 `--require-live` 等网络/部署检查。
- **JSON 报告**：`reportVersion: 1`、`tool`、`target: { directory }`（命令行传入的目录字符串）、`scope: { staticManifestChecksOnly: true, networkRequestsSent: false, onChainSettlementVerified: false }`、`options: { failOnWarn }`、`files[]`、`catalogFindings[]`（`code`/`severity`/`message`/`name`/`files`）、`summary: { filesTotal, filesPass, filesFail, errors, warnings, catalogFindings, catalogErrors, catalogWarnings, verdict: "pass"|"fail" }`。`errors`/`warnings` 是 manifest 级问题总数；`catalogFindings` 是目录级 finding 总数（其中 `catalogErrors`/`catalogWarnings` 分开计数）；`verdict = "fail"` 当且仅当 `filesFail > 0 || catalogErrors > 0`。不带 `--baseline` 时结构不变（不含 `baseline`/`comparison`，`options` 仅 `{ failOnWarn }`）；带 `--baseline` 时在末尾追加 `baseline` 与 `comparison`（见下文「基线对比」），`options` 追加 `failOnNew`。
- **`--format sarif`**：复用 `src/sarif.ts` 生成 SARIF 2.1.0，只输出问题（pass 的 manifest 不产生 result）：manifest `errors[]` → `level: "error"`、`warnings[]` → `level: "warning"`，`ruleId` 为 `MF-*` 错误码（`driver.rules` 提供 `MANIFEST_SARIF_RULES` 元数据，默认级别 error）；`locations[0].physicalLocation.artifactLocation.uri` 为该 manifest 相对目录路径（无绝对路径/百分号编码后的相对 URI），`region.startLine` 固定为 `1`（manifest 校验结果只有 JSONPath，没有源码行号；JSONPath 放在 `properties.path`）。`CATALOG-DUPLICATE-NAME` 映射为一条 `error` result（位置指向首个涉及文件，`properties.files` 列出全部）；`CATALOG-NAME-PATH-MISMATCH` 映射为 `warning` result（`defaultConfiguration.level: "warning"`，`properties.heuristic: true`）。`runs[0].automationDetails.id = "x402-doctor/check-catalog"`，`partialFingerprints["x402Doctor/v1"]` 稳定；`artifacts` 列出去重后的涉及文件 URI。带 `--baseline` 时每条 result 追加 `baselineState: "new" | "unchanged"`，`runs[0].properties["x402Doctor/baseline"]` 记录基线文件、计数与 fixed 项明细（fixed 不作为 result 输出）。
- **`--out <file>`**：把报告（human/JSON/SARIF 均可）写入文件，stdout 为空；父目录不存在或写入失败 → `OUTPUT_WRITE_FAILED`，退出码 2（JSON/SARIF 模式下错误 JSON 写到 stdout）。
- **退出码**：`0` = 所有 manifest 通过且无目录级 error（warning 允许，除非 `--fail-on-warn` 且存在 manifest warning 或 catalog warning）；`1` = 任一 manifest 校验失败或存在目录级 error（如重复 `name`）；`2` = CLI 用法错误、目录不存在（`DIRECTORY_NOT_FOUND`）、不是目录（`NOT_A_DIRECTORY`）、目录不可读（`DIRECTORY_READ_FAILED`）、未发现任何 manifest（`CATALOG_EMPTY`）、manifest 读取失败（`FILE_READ_FAILED`）、`OUTPUT_WRITE_FAILED`、基线文件不可读（`BASELINE_READ_FAILED`）、基线 JSON 非法或结构不符（`BASELINE_INVALID`）或 `--fail-on-new` 未同时给出 `--baseline`（用法错误）。`--format json|sarif` 时这些运维错误以 `{ "error": { "code", "message" } }` 写到 stdout（用法错误仍写 stderr）。
- **范围**：只读本地文件做静态 manifest 校验（含 `--baseline` 指定的本地 JSON 报告），**不发任何网络请求**、不检查服务是否已部署或可支付、不验证链上结算。

**基线对比 / 回归检测（`--baseline <file>`、`--fail-on-new`，2026-12-25 新增；`tests/catalog-baseline.test.ts` 29 tests）：**

- **读取与校验**：`--baseline <file>` 读取上一次 `check-catalog --format json`（或 `--out`）生成的 JSON 报告；文件不存在/不可读 → `BASELINE_READ_FAILED`（exit 2）；非法 JSON 或结构不符（要求 `reportVersion: 1`、`files[]` 每项含 `file`/`errors[]`/`warnings[]` 且问题含 string `code`/`path`/`message`、`catalogFindings[]` 含合法 `code`/`severity`/`files`/`name`/`message`、`summary` 含全部计数字段与 `verdict`）→ `BASELINE_INVALID`（exit 2）。`--fail-on-new` 未同时给 `--baseline` → 用法错误（exit 2，stderr）。
- **稳定 key（不依赖行号与 message）**：
  - manifest 级问题：`manifest:<error|warning>:JSON[相对文件路径, code, JSONPath]`（如 `manifest:error:["epsilon/service.yaml","MF-REQUIRED","$.description"]`）。
  - 目录级 finding：`catalog:<error|warning>:JSON[code, name, 排序后的 files[]]`（`files` 顺序与 `message` 文本不影响匹配）。
- **多重集合对比**：按 key 计数，不是简单集合。对每个 key，本次出现的**前 `min(本次次数, 基线次数)` 次**（按报告规范顺序）计为 `unchanged`，多出的按本次顺序计为 `new`；基线中未被匹配的剩余次数（按基线顺序）计为 `fixed`。`new` 项保留本次问题字段（`kind`/`severity`/`code`/`file`/`files`/`path`/`name`/`message`/`key`），`fixed` 项保留基线问题字段。
- **JSON 扩展**：带 `--baseline` 时顶层追加 `baseline: { file, summary }`（`file` 为传入路径原文，`summary` 为基线报告的 `summary` 原样拷贝；**不含时间戳**，相同输入重复运行输出逐字节一致）与 `comparison: { new[], fixed[], unchangedCount, newErrors, newWarnings, resolvedErrors, resolvedWarnings }`；`options` 变为 `{ failOnWarn, failOnNew }`。`newErrors`/`newWarnings` 统计 `new[]` 中 error/warning 数（含 manifest 与 catalog 问题）；`resolvedErrors`/`resolvedWarnings` 统计 `fixed[]` 中 error/warning 数。
- **human 报告**：在 `汇总` 之后、`校验依据` 之前追加「基线对比」段：`基线文件`、`基线汇总`（基线报告的汇总结论）、`对比计数`（new/fixed/unchanged 及 error/warning 拆分）、`新增明细` 与 `已修复明细`（每类最多列 20 条，超出显示 `… 还有 N 条（完整列表见 --format json）`；为空显示 `无`）。
- **SARIF 扩展**：带 `--baseline` 时每条 result 添加 `baselineState: "new" | "unchanged"`（同一 key 前 `min(本次,基线)` 次为 `unchanged`，多出的为 `new`；顺序与 JSON `new[]` 一致，`partialFingerprints`/`locations`/`artifacts` 不变）。SARIF 2.1.0 没有 `fixed` result 状态，因此 `fixed` 项**不输出为 result**，而是记录在 `runs[0].properties["x402Doctor/baseline"]`（`file`、`newCount`、`fixedCount`、`unchangedCount`、`newErrors`、`newWarnings`、`resolvedErrors`、`resolvedWarnings` 与 `fixed[]` 明细）。
- **退出码语义**：不带 `--baseline` 或带 `--baseline` 但不带 `--fail-on-new` 时沿用全量语义（`verdict === "fail"` → 1；`--fail-on-warn` 且存在任一 warning → 1；否则 0）。带 `--baseline --fail-on-new` 时只看**新增**：`comparison.newErrors > 0` → 1；否则 `--fail-on-warn` 且 `comparison.newWarnings > 0` → 1；否则 0——**旧 error / 旧 warning 即使仍未修复也不阻断**，且报告里的 `summary.verdict` 仍如实反映当前目录状态（不做修改）。新增 warning 在未给 `--fail-on-warn` 时退出码 0。

**本地虚构目录基线对比演示（2026-12-25；`/tmp/x402-catalog-baseline-demo`，全部虚构）：** 基线快照 `alpha/service.yaml`（有效）、`beta/service.yaml`（缺 `description` + `schema: 2` → 2 error）、`delta/service.yaml`（name 为 `gamma` → 1 catalog warning），运行 `bun src/cli.ts check-catalog /tmp/x402-catalog-baseline-demo/catalog --format json --out /tmp/x402-catalog-baseline-demo/baseline.json`（退出码 1）。随后修复 `beta`、修正（保持）`delta`、新增 `epsilon/service.yaml`（同类 2 error）与 `fresh/service.yaml`（name 为 `other` → 新 catalog warning），再运行：

```text
$ bun src/cli.ts check-catalog /tmp/x402-catalog-baseline-demo/catalog --baseline /tmp/x402-catalog-baseline-demo/baseline.json --fail-on-new
x402-doctor v0.1.0 — service.yaml 目录批量校验

目录      : /tmp/x402-catalog-baseline-demo/catalog
结论      : FAIL — 5 个 manifest（4 pass / 1 fail）· 2 error(s) / 0 warning(s) · 2 catalog finding(s)（0 error / 2 warning）
校验范围  : 仅静态 manifest 校验（存在 warning；--fail-on-warn 时可阻断）

范围说明  : 仅读取本地 service.yaml / *.service.yaml 并复用 check-manifest 规则；不发任何网络请求、不检查服务是否部署或可支付、不验证链上结算。

文件结果
--------
[PASS] alpha/service.yaml  name=alpha · status=testnet · network=eip155:2368 · base_url=https://seller.example.com · 0 error(s) / 0 warning(s)
[PASS] beta/service.yaml  name=beta · status=testnet · network=eip155:2368 · base_url=https://seller.example.com · 0 error(s) / 0 warning(s)
[PASS] delta/service.yaml  name=gamma · status=testnet · network=eip155:2368 · base_url=https://seller.example.com · 0 error(s) / 0 warning(s)
[FAIL] epsilon/service.yaml  name=epsilon · status=testnet · network=eip155:2368 · base_url=— · 2 error(s) / 0 warning(s)
      [ERROR] MF-REQUIRED $.description: description is required
      [ERROR] MF-VALUE $.schema: must be the integer 1
[PASS] fresh/service.yaml  name=other · status=testnet · network=eip155:2368 · base_url=https://seller.example.com · 0 error(s) / 0 warning(s)

目录级问题
----------
[WARN] CATALOG-NAME-PATH-MISMATCH manifest 所在目录 "delta" 与服务名 "gamma" 不一致（约定为 <name>/service.yaml；启发式警告）
[WARN] CATALOG-NAME-PATH-MISMATCH manifest 所在目录 "fresh" 与服务名 "other" 不一致（约定为 <name>/service.yaml；启发式警告）

汇总      : filesTotal=5 filesPass=4 filesFail=1 errors=2 warnings=0 catalogFindings=2 catalogErrors=0 catalogWarnings=2 verdict=fail

基线对比
--------
基线文件  : /tmp/x402-catalog-baseline-demo/baseline.json
基线汇总  : filesTotal=3 filesPass=2 filesFail=1 errors=2 warnings=0 catalogFindings=1 catalogErrors=0 catalogWarnings=1 verdict=fail
对比计数  : new=3（error 2 / warning 1）· fixed=2（error 2 / warning 0）· unchanged=1
新增明细:
      [ERROR] manifest epsilon/service.yaml MF-REQUIRED $.description: description is required
      [ERROR] manifest epsilon/service.yaml MF-VALUE $.schema: must be the integer 1
      [WARN] catalog CATALOG-NAME-PATH-MISMATCH (fresh/service.yaml): manifest 所在目录 "fresh" 与服务名 "other" 不一致（约定为 <name>/service.yaml；启发式警告）
已修复明细:
      [ERROR] manifest beta/service.yaml MF-REQUIRED $.description: description is required
      [ERROR] manifest beta/service.yaml MF-VALUE $.schema: must be the integer 1
校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).
```

退出码 `1`（存在新增 error）。同一目录若没有新增 error/warning，`--fail-on-new` 退出码为 `0`（即使仍有未修复的旧 issue）；新增 warning 只有同时给 `--fail-on-warn` 时才退出 `1`。`--format json` 追加片段（节选）：

```json
{
  "options": { "failOnWarn": false, "failOnNew": true },
  "baseline": {
    "file": "/tmp/x402-catalog-baseline-demo/baseline.json",
    "summary": {
      "filesTotal": 3,
      "filesPass": 2,
      "filesFail": 1,
      "errors": 2,
      "warnings": 0,
      "catalogFindings": 1,
      "catalogErrors": 0,
      "catalogWarnings": 1,
      "verdict": "fail"
    }
  },
  "comparison": {
    "new": [
      {
        "kind": "manifest-error",
        "severity": "error",
        "code": "MF-REQUIRED",
        "file": "epsilon/service.yaml",
        "files": ["epsilon/service.yaml"],
        "path": "$.description",
        "name": "epsilon",
        "message": "description is required",
        "key": "manifest:error:[\"epsilon/service.yaml\",\"MF-REQUIRED\",\"$.description\"]"
      },
      {
        "kind": "catalog-warning",
        "severity": "warning",
        "code": "CATALOG-NAME-PATH-MISMATCH",
        "file": "fresh/service.yaml",
        "files": ["fresh/service.yaml"],
        "path": null,
        "name": "other",
        "message": "manifest 所在目录 \"fresh\" 与服务名 \"other\" 不一致（约定为 <name>/service.yaml；启发式警告）",
        "key": "catalog:warning:[\"CATALOG-NAME-PATH-MISMATCH\",\"other\",[\"fresh/service.yaml\"]]"
      }
    ],
    "fixed": [
      {
        "kind": "manifest-error",
        "severity": "error",
        "code": "MF-REQUIRED",
        "file": "beta/service.yaml",
        "files": ["beta/service.yaml"],
        "path": "$.description",
        "name": "beta",
        "message": "description is required",
        "key": "manifest:error:[\"beta/service.yaml\",\"MF-REQUIRED\",\"$.description\"]"
      }
    ],
    "unchangedCount": 1,
    "newErrors": 2,
    "newWarnings": 1,
    "resolvedErrors": 2,
    "resolvedWarnings": 0
  }
}
```

（上例节选省略 `new[]` 的第 2 条 `MF-VALUE` 与 `fixed[]` 的第 2 条；完整输出由上述本地命令真实产生。）`--format sarif` 同一 demo（`--baseline ... --fail-on-new --fail-on-warn`，退出码 1）的 result 摘要：`MF-REQUIRED`(epsilon, `new`)、`MF-VALUE`(epsilon, `new`)、`CATALOG-NAME-PATH-MISMATCH`(delta, `unchanged`)、`CATALOG-NAME-PATH-MISMATCH`(fresh, `new`)；`beta` 的 2 条已修复 error 不输出为 result，而是出现在 `runs[0].properties["x402Doctor/baseline"]`：`{"file":"/tmp/x402-catalog-baseline-demo/baseline.json","newCount":3,"fixedCount":2,"unchangedCount":1,"newErrors":2,"newWarnings":1,"resolvedErrors":2,"resolvedWarnings":0,"fixed":[...]}`。完整 SARIF result 示例（同一 demo 的 `epsilon/service.yaml` `MF-VALUE`，`baselineState: "new"`；`partialFingerprints` 摘要以 `0x...` 省略）：

```json
{
  "ruleId": "MF-VALUE",
  "level": "error",
  "baselineState": "new",
  "message": { "text": "[epsilon/service.yaml] $.schema: must be the integer 1" },
  "locations": [{ "physicalLocation": { "artifactLocation": { "uri": "epsilon/service.yaml" }, "region": { "startLine": 1 } } }],
  "properties": { "manifestFile": "epsilon/service.yaml", "name": "epsilon", "code": "MF-VALUE", "path": "$.schema", "status": "error" },
  "partialFingerprints": { "x402Doctor/v1": "0x..." }
}
```

**本地虚构目录演示（2026-12-23；`/tmp/x402-catalog-demo`，含 `alpha/service.yaml`、`nested/alpha/service.yaml`（重复 name）、`gamma/service.yaml`（name 为 `delta`，目录名不一致）、`beta/service.yaml`（缺字段 + `schema: 2`）；不涉及真实服务）：**

```text
$ bun src/cli.ts check-catalog /tmp/x402-catalog-demo
x402-doctor v0.1.0 — service.yaml 目录批量校验

目录      : /tmp/x402-catalog-demo
结论      : FAIL — 4 个 manifest（3 pass / 1 fail）· 11 error(s) / 0 warning(s) · 2 catalog finding(s)（1 error / 1 warning）
校验范围  : 仅静态 manifest 校验（存在 warning；--fail-on-warn 时可阻断）

范围说明  : 仅读取本地 service.yaml / *.service.yaml 并复用 check-manifest 规则；不发任何网络请求、不检查服务是否部署或可支付、不验证链上结算。

文件结果
--------
[PASS] alpha/service.yaml  name=alpha · status=draft · network=eip155:2368 · base_url=— · 0 error(s) / 0 warning(s)
[FAIL] beta/service.yaml  name=beta · status=testnet · network=— · base_url=— · 11 error(s) / 0 warning(s)
      [ERROR] MF-REQUIRED $.display_name: display_name is required
      [ERROR] MF-REQUIRED $.description: description is required
      …（共 11 条 MF-* error，此处截断示意）
[PASS] gamma/service.yaml  name=delta · status=draft · network=eip155:2368 · base_url=— · 0 error(s) / 0 warning(s)
[PASS] nested/alpha/service.yaml  name=alpha · status=draft · network=eip155:2368 · base_url=— · 0 error(s) / 0 warning(s)

目录级问题
----------
[ERROR] CATALOG-DUPLICATE-NAME 服务名 "alpha" 在 2 个 manifest 中重复：alpha/service.yaml, nested/alpha/service.yaml
[WARN] CATALOG-NAME-PATH-MISMATCH manifest 所在目录 "gamma" 与服务名 "delta" 不一致（约定为 <name>/service.yaml；启发式警告）

汇总      : filesTotal=4 filesPass=3 filesFail=1 errors=11 warnings=0 catalogFindings=2 catalogErrors=1 catalogWarnings=1 verdict=fail
校验依据: gokite-ai/kite-x402-services schema/service.schema.json (slice at commit 893a2750).
```

退出码 `1`。`--format json` 片段（完整 `files[].errors[]` 在 demo 中共 11 条）：

```json
{
  "reportVersion": 1,
  "tool": { "name": "x402-doctor", "version": "0.1.0" },
  "target": { "directory": "/tmp/x402-catalog-demo" },
  "scope": { "staticManifestChecksOnly": true, "networkRequestsSent": false, "onChainSettlementVerified": false },
  "options": { "failOnWarn": false },
  "files": [
    {
      "file": "alpha/service.yaml",
      "ok": true,
      "name": "alpha",
      "status": "draft",
      "network": "eip155:2368",
      "base_url": null,
      "errors": [],
      "warnings": [],
      "summary": { "errors": 0, "warnings": 0 }
    }
  ],
  "catalogFindings": [
    {
      "code": "CATALOG-DUPLICATE-NAME",
      "severity": "error",
      "message": "服务名 \"alpha\" 在 2 个 manifest 中重复：alpha/service.yaml, nested/alpha/service.yaml",
      "name": "alpha",
      "files": ["alpha/service.yaml", "nested/alpha/service.yaml"]
    },
    {
      "code": "CATALOG-NAME-PATH-MISMATCH",
      "severity": "warning",
      "message": "manifest 所在目录 \"gamma\" 与服务名 \"delta\" 不一致（约定为 <name>/service.yaml；启发式警告）",
      "name": "delta",
      "files": ["gamma/service.yaml"]
    }
  ],
  "summary": {
    "filesTotal": 4,
    "filesPass": 3,
    "filesFail": 1,
    "errors": 11,
    "warnings": 0,
    "catalogFindings": 2,
    "catalogErrors": 1,
    "catalogWarnings": 1,
    "verdict": "fail"
  }
}
```

`--format sarif` 片段（同一 demo，共 13 条 results：`beta/service.yaml` 的 11 条 manifest error（9 × `MF-REQUIRED`、1 × `MF-VALUE`、1 × `MF-CONDITIONAL`）+ 1 条 `CATALOG-DUPLICATE-NAME` error + 1 条 `CATALOG-NAME-PATH-MISMATCH` warning；`driver.rules` 按出现顺序为 `MF-REQUIRED`、`MF-VALUE`、`MF-CONDITIONAL`、`CATALOG-DUPLICATE-NAME`、`CATALOG-NAME-PATH-MISMATCH`）：

```json
{
  "ruleId": "MF-VALUE",
  "level": "error",
  "message": { "text": "[beta/service.yaml] $.schema: must be the integer 1" },
  "locations": [
    {
      "physicalLocation": {
        "artifactLocation": { "uri": "beta/service.yaml" },
        "region": { "startLine": 1 }
      }
    }
  ],
  "properties": { "manifestFile": "beta/service.yaml", "name": "beta", "code": "MF-VALUE", "path": "$.schema", "status": "error" },
  "partialFingerprints": { "x402Doctor/v1": "0xcbae7086167d26bf69b4b2720d2f8cd9" },
  "ruleIndex": 1
}
```

**官方目录真实只读核验（2026-12-23）**：通过 `gh api` 只读拉取 `gokite-ai/kite-x402-services`（`main` 仍为 commit `893a2750`）的 `services/` 目录到临时目录（不提交外部仓库内容），在本地执行 `bun src/cli.ts check-catalog <临时目录>/services`（纯本地文件读取，无网络请求）：仅 1 个 manifest `open-meteo-weather/service.yaml`，**1 pass / 0 fail，0 error / 0 warning，0 catalog finding，verdict `pass`，退出码 0**；`name=open-meteo-weather`、`status=draft`、`network=eip155:2366`、`base_url=null`。详情见 `docs/VERIFICATION.md` §2.9。

### 6.8 `rules`

```bash
bun src/cli.ts rules              # 人读目录
bun src/cli.ts rules --format json
```

### 6.9 配置覆盖

`--config <file>` 接受 JSON，只允许已知键（防止拼写错误静默关闭检查）：

```json
{
  "chains": {
    "eip155:2368": {
      "asset": "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
      "decimals": 18,
      "eip712": { "name": "pieUSD", "version": "1" },
      "warnAboveWholeTokens": 500
    }
  },
  "v1Aliases": { "kite-custom": "eip155:2368" },
  "supportedSchemes": ["exact"],
  "timeoutSeconds": { "min": 1, "max": 300 }
}
```

### 6.10 `facilitator`（只读 live 检查）

```bash
bun src/cli.ts facilitator
bun src/cli.ts facilitator --url https://facilitator.pieverse.io/v2 --format json
bun src/cli.ts facilitator --url http://127.0.0.1:4020        # 也可指向本地 mock（/supported 挂载于根路径与 /v2/*）
```

该命令只做**一次** `GET <url>/supported`（若 `--url` 已以 `/supported` 结尾则原样使用），不跟随重定向、不发送任何凭证、不调用 `/verify` 或 `/settle`。2026-12-17 对真实 facilitator 的实际输出：

```text
x402-doctor v0.1.0 — Kite facilitator /supported 只读检查

请求 URL  : https://facilitator.pieverse.io/v2
探测端点  : GET https://facilitator.pieverse.io/v2/supported
HTTP      : 200 · application/json
支持条款  : 8 kinds · Kite: eip155:2368(v2/exact), eip155:2366(v2/exact)
结论      : PASS — 7 pass / 0 warn / 0 fail

范围说明  : 只读 GET /supported；不调用 /verify 或 /settle，不签名/广播交易，也不证明链上结算。

检查结果
--------
[PASS] FAC-001  /supported 端点可访问
[PASS] FAC-002  /supported 响应是 JSON 对象
[PASS] FAC-003  kinds 数组结构合法
[PASS] FAC-004  Kite 主网 eip155:2366 已声明为 x402 v2 exact
[PASS] FAC-005  Kite 测试网 eip155:2368 已声明为 x402 v2 exact
[PASS] FAC-006  不存在版本或 scheme 不受支持的 Kite 条款
[PASS] FAC-007  signers 元数据覆盖 EVM 链
```

规则（稳定 ID）：

| ID | 检查 | Fail 条件 | Warn 条件 |
|---|---|---|---|
| `FAC-001` | `/supported` 可访问 | HTTP 非 200，或 200 但响应体不是 JSON 对象 | — |
| `FAC-002` | 响应是 JSON 对象 | 空 body、非法 JSON、非对象（数组/字符串等） | — |
| `FAC-003` | `kinds[]` 结构合法 | 缺失/空数组/条目缺整数 `x402Version`、非空 `scheme`、非空 `network` | — |
| `FAC-004` | Kite 主网 `eip155:2366` 可用 | 未声明该网络，或没有 `x402Version: 2` + 配置 scheme 的条款 | — |
| `FAC-005` | Kite 测试网 `eip155:2368` 可用 | 同上 | — |
| `FAC-006` | 无不受支持的 Kite 条款 | 存在 Kite 条款使用非 2 版本或不在 `supportedSchemes` 的 scheme | — |
| `FAC-007` | `signers` 元数据覆盖 EVM | — | `signers` 缺失/为空/未覆盖 `eip155` |

`--config` 的 `supportedSchemes` 同样作用于 `FAC-004/005/006`。`kinds` 结构非法时 `FAC-004..006` 列入 `notEvaluated` 并说明原因。

**`--format sarif` 与 `--out <file>`（2026-12-29 新增，SARIF 2.1.0）：**

```bash
bun src/cli.ts facilitator --url https://facilitator.pieverse.io/v2 --format sarif
bun src/cli.ts facilitator --url https://facilitator.pieverse.io/v2 --format sarif --out x402-facilitator.sarif
```

- `runs[0].automationDetails.id = "x402-doctor/facilitator"`；`tool.driver` 的 `name`/`version`/`informationUri` 与其他命令一致。
- `driver.rules` **始终**列出 `FAC-001`..`FAC-007`：`FAC-007`（signers 元数据）仅 warn、从不 fail，因此 `defaultConfiguration.level = "warning"` 且 `properties.warnOnly: true`；`FAC-001`..`FAC-006` 可 fail，默认 `"error"`。每条规则的 `properties` 为 `{ group: "facilitator", when: "get-supported", title, warnOnly? }`。
- `results[]` 只输出 `warn`/`fail` 的 finding（`pass` 不输出；`fail → "error"`、`warn → "warning"`），`ruleIndex` 指向 `driver.rules` 中固定位置（`FAC-001`..`FAC-007` 为 0..6）。
- `message.text = "<中文 title>：<中文说明>（证据：<稳定 JSON 证据摘要，最多 220 字符后加 …>）"`，不含请求头、凭证或响应体；完整 evidence 在 `properties.evidence`。
- `locations[0].physicalLocation.artifactLocation.uri = toSarifUri(report.target.supportedUrl)`（即实际探测的 `http(s)://…/supported` URL，保持原样；`toSarifUri` 对 http/https 原样返回），`region.startLine: 1`。
- `properties` 含 `ruleId`、`title`、`status`、`httpStatus`（`report.http.status`）、`targetUrl`（`report.target.supportedUrl`）与 `evidence`。
- `partialFingerprints["x402Doctor/v1"] = keccak256(stableStringify({ ruleId, status })).slice(0, 34)`：只依赖规则与状态，不含时间戳、message 或主机/端口，重复运行与不同 facilitator host 之间都稳定。
- 有 result 时 `artifacts = [{ location: { uri } }]`；`results` 为空（7 条全 pass）时 `results: []` 且无 `artifacts`，但 `driver.rules` 仍为 7 条。输出无时间戳，同一报告重复生成逐字节一致。
- 退出码与 human/JSON 一致：`summary.fail > 0 → 1`，否则 `0`（`FAC-007` 的 warn 不阻断；facilitator 没有 `--fail-on-warn`）。`--out <file>` 适用于 `human|json|sarif`：写文件时 stdout 为空、文件内容与直接输出到 stdout 时逐字节相同；写失败 → `OUTPUT_WRITE_FAILED`（退出码 2；json/sarif 时结构化错误写 stdout，human 写 stderr）。运营错误（`INVALID_URL`/`FETCH_FAILED`/`CONFIG_*`）在 `--format sarif` 下同样以 stdout `{ "error": { "code", "message" } }` 输出、退出码 2（不产生 SARIF 日志）；用法错误写 stderr、退出码 2。

本地 mock 真实运行（2026-12-29，`bun src/cli.ts mock --port 4039`，`--format sarif`，仅 `127.0.0.1`；mock `/supported` 的 `signers` 为空对象）：

- 合规 mock：退出码 `0`；`driver.rules` 7 条默认级别为 `error,error,error,error,error,error,warning`；`results` 仅 1 条 `FAC-007:warning`（`ruleIndex: 6`，`artifactLocation.uri = http://127.0.0.1:4039/v2/supported`，`partialFingerprints["x402Doctor/v1"] = 0xf5b53056d8718e0fd40d226bc513164d`），`message.text` 为「signers 元数据覆盖 EVM 链：signers 字段缺失、为空或未覆盖 eip155 链（仅提示，不阻断）（证据：{"signerKeys":[]}）」。
- 用 `--config` 把 `supportedSchemes` 改为 `["upto"]` 的失败演示：退出码 `1`；`results` 依次为 `FAC-004:error`（ruleIndex 3）、`FAC-005:error`（4）、`FAC-006:error`（5）与 `FAC-007:warning`（6）。
- 以上为本地 mock 真实执行输出，不是对真实 facilitator 的观测；`upload-sarif` 未在托管 runner 上实际执行（见 §6.13）。

### 6.11 `chain-check`（只读链上核验）

```bash
bun src/cli.ts chain-check                              # 默认 testnet（eip155:2368，pieUSD）
bun src/cli.ts chain-check --network mainnet            # 主网（eip155:2366，USDC.e）
bun src/cli.ts chain-check --network testnet --format json
bun src/cli.ts chain-check --network eip155:2368 --rpc http://127.0.0.1:8545 --timeout 5000 --config overrides.json
bun src/cli.ts chain-check --rpc https://rpc-a.example --rpc https://rpc-b.example   # 多 RPC 交叉验证（CHAIN-010）
```

- 默认 RPC：测试网 `https://rpc-testnet.gokite.ai`、主网 `https://rpc.gokite.ai`（来源见 §3）；`--rpc` 可覆盖，且**可重复出现**（`--rpc <url>` 或 `--rpc=<url>`；按给出顺序保留）。不给 `--rpc` 时仍用 `--network` 对应的单个默认 RPC，不触发交叉验证。
- 该命令只发送**只读 JSON-RPC**：**1 次 `eth_chainId` + 5 次 `eth_call` + 1 次 `eth_getCode(asset)` + 1 次 `eth_getStorageAt(asset, EIP-1967 实现槽)`**，若实现槽非零再对 implementation 地址发送 1 次 `eth_getCode`（最多 9 次请求）。所有 `eth_call` 的 `to` = 配置的 `asset`，block tag `latest`，selectors：`name()` `0x06fdde03`、`version()` `0x54fd4d50`、`decimals()` `0x313ce567`、`DOMAIN_SEPARATOR()` `0x3644e515`、`symbol()` `0x95d89b41`。所有请求都是 JSON-RPC 2.0 POST，复用同一套 fetch/超时/body 上限/JSON-RPC 信封处理（`AbortController` 超时默认 8000 ms、`redirect: "manual"`、响应体上限 64 KiB）；不发送任何凭证，不签名、不广播交易。
- EIP-1967 实现槽常量：`keccak256("eip1967.proxy.implementation") - 1` = `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`（`EIP1967_IMPLEMENTATION_SLOT`，测试中用本地 Keccak-256 断言该常量一致）。
- ABI 解码零依赖：支持动态 ABI `string` 与 bytes32 形式字符串、bytes32、uint256；空/畸形数据返回结构化错误（规则 fail 或按可选字段 warn）。`eth_getCode` 结果只报告字节数与前 32 字节（`codePrefix` + `codePrefixTruncated`），不会把大段字节码放入报告。
- `DOMAIN_SEPARATOR()` 与本地用 `src/crypto/eip712.ts` 按 `{name: config.eip712.name, version: config.eip712.version, chainId: config.chainId, verifyingContract: config.asset}` 计算的值逐字节比较（大小写不敏感）。
- 传输失败（网络错误、超时）→ `FETCH_FAILED`，退出码 2；RPC 可达但 HTTP 非 200 / 非法 JSON / JSON-RPC error / 截断 → `CHAIN-001` fail（`CHAIN-002`..`CHAIN-009` 列入 `notEvaluated`），退出码 1；只有 warn 时退出码 0。
- `version()` 在部分 ERC-20 上不存在：JSON-RPC 错误（如 `execution reverted`）或空 `0x` 记为 `CHAIN-004` **warn**（不阻断），EIP-712 version 的正确性以 `CHAIN-006` 的 `DOMAIN_SEPARATOR` 一致性为准；`symbol()` 仅作提示（warn，从不 fail）。
- `CHAIN-008`（`eth_getCode(asset)`）：返回非空 hex → pass 并记录 `codeBytes` 与前 32 字节摘要；返回 `0x` → fail（地址无合约代码）；JSON-RPC/HTTP/截断/畸形结果 → fail。
- `CHAIN-009`（`eth_getStorageAt(asset, slot)`）：槽值为全零 32 字节 → pass（不是 EIP-1967 代理或未设置实现槽，`proxy.isEip1967Proxy=false`）；非零且为合法左填充地址（高 12 字节为零）→ 取低 20 字节为小写 `implementation`，再调用 `eth_getCode(implementation)`：有代码 → pass，`0x` 或读取失败/畸形 → fail；槽值畸形（非 32 字节 / 非 hex / 高 12 字节非零）→ fail；`eth_getStorageAt` 本身 JSON-RPC/HTTP/截断错误 → **warn**（节点可能不支持该调用，无法检测代理，记入证据并列入 `onChain.proxy` 为 `null` 字段）。
- 报告新增摘要：`onChain.assetHasCode` / `onChain.assetCodeBytes` / `onChain.assetCodeHash`（对完整 `eth_getCode(asset)` 字节码在本地计算 Keccak-256，报告只含哈希与字节数，不嵌入完整字节码）与 `onChain.proxy = { isEip1967Proxy, implementation, implementationHasCode, implementationCodeBytes }`；`rpc.contractCalls[]` 记录 `eth_getCode` / `eth_getStorageAt` 请求状态（同 `rpc.tokenCalls[]` 结构）。
- **`--format sarif` 与 `--out <file>`（2026-12-29 新增，SARIF 2.1.0）**：
  ```bash
  bun src/cli.ts chain-check --network testnet --rpc http://127.0.0.1:8545 --format sarif
  bun src/cli.ts chain-check --network testnet --format sarif --out x402-chain.sarif
  ```
  - `runs[0].automationDetails.id = "x402-doctor/chain-check"`；`tool.driver` 的 `name`/`version`/`informationUri` 与其他命令一致。`driver.rules` **始终**列出 `CHAIN-001`..`CHAIN-010`（`ruleIndex` 0..9）。
  - 规则默认级别按各规则实际 fail/warn 能力设定：`CHAIN-007`（symbol）**仅 warn、从不 fail** → `defaultConfiguration.level = "warning"` 且 `properties.warnOnly: true`；`CHAIN-004`（version）与 `CHAIN-009`（EIP-1967 槽）**既可 fail 也可 warn**（如 `version()` revert/空数据为 warn；调用失败/解码失败/值不一致为 fail；槽读取 RPC 错误为 warn；槽值畸形或实现无代码为 fail）→ 默认级别设为 `"error"`，实际 result 的 `level` 按 finding 状态映射（`fail → "error"`、`warn → "warning"`）；`CHAIN-001`/`002`/`003`/`005`/`006`/`008`/`010` 只 pass/fail → 默认 `"error"`。每条规则 `properties` 为 `{ group: "chain", when: "read-only-rpc", title, warnOnly? }`。
  - `results[]` 只输出非 pass finding（`pass` 不输出；`fail → "error"`、`warn → "warning"`）。单 RPC 时 `CHAIN-010` 列入 `notEvaluated`，因此不产生 result；提供 ≥2 个 `--rpc` 时，若 `CHAIN-010` 为 fail 则作为第 10 条规则（`ruleIndex: 9`）的 error result 输出，并在 `properties.crossCheck` 给出 `{ rpcCount, comparedFields, discrepancies, verdict }`（`discrepancies` 列出差异字段与每个 RPC 的值，与 JSON 报告一致，含 RPC URL——若 RPC URL 带密钥请勿公开 SARIF）。
  - `message.text = "<中文 title>：<中文说明>（证据：<稳定 JSON 证据摘要，最多 220 字符后加 …>）"`，不含请求头、凭证、完整字节码或原始响应体；完整 evidence 在 `properties.evidence`。
  - `locations[0].physicalLocation.artifactLocation.uri = toSarifUri(report.target.rpcUrl)`，即**主 RPC URL**（第一个 `--rpc`，http/https 原样保留；单 RPC 时为该 RPC URL），`region.startLine: 1`。
  - `properties` 含 `ruleId`、`title`、`status`、`network`、`label`、`chainId`（配置 network 的 chainId）、`asset`、`rpcUrl`（主 RPC）、`evidence`，非 pass 的 `CHAIN-010` 另有 `crossCheck`。
  - `partialFingerprints["x402Doctor/v1"] = keccak256(stableStringify({ ruleId, status })).slice(0, 34)`：只依赖规则与状态，不含时间戳、message 或 RPC host/port，重复运行稳定。
  - 有 result 时 `artifacts = [{ location: { uri } }]`；`results` 为空时 `results: []` 且无 `artifacts`，`driver.rules` 仍为 10 条。输出无时间戳，同一报告重复生成逐字节一致。
  - 退出码与 human/JSON 一致：`summary.fail > 0 → 1`，否则 `0`（warn 不阻断；chain-check 没有 `--fail-on-warn`；多 RPC 不一致的 `CHAIN-010` fail → 1；主 RPC 传输错误 `FETCH_FAILED` → 2）。`--out <file>` 适用于 `human|json|sarif`：写文件时 stdout 为空、文件内容与 stdout 输出逐字节相同；写失败 → `OUTPUT_WRITE_FAILED`（退出码 2；json/sarif 结构化错误写 stdout，human 写 stderr）。运营错误（`INVALID_RPC_URL`/`FETCH_FAILED`/`CONFIG_*`）在 `--format sarif` 下以 stdout `{ "error": { "code", "message" } }` 输出、退出码 2（不产生 SARIF 日志）；用法错误写 stderr、退出码 2。
  - 本地 mock 真实运行（2026-12-29，独立 `/tmp` 临时 Bun mock JSON-RPC 服务器，仅 `127.0.0.1`；**构造的离线夹具，不是链上事实**，未提交到仓库）：
    - 单 RPC mock（testnet 配置，`version()` 返回 `-32000 execution reverted`，其余值一致）：退出码 `0`；`driver.rules` 默认级别为 9 条 `error` + 1 条 `warning`（`CHAIN-007`）；`results` 仅 1 条 `CHAIN-004:warning`（`ruleIndex: 3`，`artifactLocation.uri` 为该 mock RPC URL，`partialFingerprints["x402Doctor/v1"] = 0x5fb5887d9a4de1902a105cabf72195fd`）。
    - 多 RPC（第二个 RPC 的 `name()` 返回 `"FakeUSD"`）：退出码 `1`；`results` 为 `CHAIN-004:warning` + `CHAIN-010:error`（`ruleIndex: 9`；`properties.crossCheck = { rpcCount: 2, comparedFields: [...9 个字段，version 因 revert 不参与...], discrepancies: [{ field: "name", values: [{rpcUrl: 主, value: "pieUSD"}, {rpcUrl: 次, value: "FakeUSD"}] }], verdict: "fail" }`）。
    - 单 RPC mock（`eth_chainId` 返回 `0x1`）：退出码 `1`；`results` 为 `CHAIN-002:error`（`partialFingerprints["x402Doctor/v1"] = 0x505005ce7a5b2e8fb6a55e815c1dd01b`）与 `CHAIN-004:warning`。
    - 以上均为本地 mock 真实执行输出，不是对真实 Kite RPC 的观测；未在真实链或托管 runner 上执行 `chain-check --format sarif` 或 `upload-sarif`。
- **多 RPC 交叉验证（`CHAIN-010`，2026-12-24 新增）**：仅当提供 ≥2 个 RPC URL 时评估；只给一个 `--rpc` 或不给 `--rpc` 时 `crossCheck: null`，`CHAIN-010` 列入 `notEvaluated`（原因「仅提供一个 RPC，未执行交叉验证」），其余报告结构与退出码保持单 RPC 语义。
  - 执行方式：对每个 RPC **按参数顺序依次**运行完整的 CHAIN-001..CHAIN-009（每个 RPC 各自独立超时/错误处理，最多 9 次只读 JSON-RPC 请求）；第一个 RPC（`--rpc` 第一次出现）是**主 RPC**，`target.rpcUrl`、`rpc`、`onChain` 与主报告中的 `findings` CHAIN-001..009 都来自主 RPC。
  - 主报告新增 `crossCheck`（仅 ≥2 个 RPC 时为对象，单 RPC 为 `null`）：
    ```json
    {
      "rpcCount": 2,
      "rpcs": [{
        "rpcUrl": "https://rpc-a.example", "ok": true,
        "chainId": 2368, "name": "pieUSD", "version": "1", "decimals": 18, "symbol": "pieUSD",
        "domainSeparator": "0x0523…b182", "assetHasCode": true, "assetCodeBytes": 5193, "assetCodeHash": "0x…",
        "proxy": { "isEip1967Proxy": false, "implementation": null, "implementationHasCode": null, "implementationCodeBytes": null },
        "summary": { "pass": 9, "warn": 0, "fail": 0, "total": 9, "verdict": "pass" },
        "error": "单 RPC 核验未通过：CHAIN-002（1 fail）"
      }],
      "comparedFields": ["chainId", "name", "version", "decimals", "symbol", "domainSeparator", "assetHasCode", "assetCodeHash", "proxy.isEip1967Proxy", "proxy.implementation"],
      "discrepancies": [{ "field": "chainId", "values": [{ "rpcUrl": "https://rpc-a.example", "value": 2368 }, { "rpcUrl": "https://rpc-b.example", "value": 1 }] }],
      "verdict": "fail"
    }
    ```
    `rpcs[]` 中 `ok = true` 表示该 RPC 的单 RPC 检查未发生操作错误且 0 个 fail（warn 允许）；`ok = false` 时带 `error`（传输/操作错误如 `FETCH_FAILED: …`，或形如「单 RPC 核验未通过：CHAIN-002（1 fail）」的失败项摘要）；未能完成单 RPC 核验的 RPC 其 `summary` 计数为 0、`verdict: "fail"`。`error` 字段在 `ok = true` 时省略。
  - **比较字段**：`chainId`、`name`、`version`（可选：仅当至少两个 RPC 返回非 null version 时才列入 `comparedFields` 并比较；`version()` revert/空返回的 null 不参与比较）、`decimals`、`symbol`、`domainSeparator`（大小写不敏感）、`assetHasCode`、`assetCodeHash`（本地 Keccak-256，大小写不敏感；无代码时为 `null`）、`proxy.isEip1967Proxy`、`proxy.implementation`（大小写不敏感）。只有成功返回合法 `eth_chainId`（`chainId !== null`）的 RPC 参与字段比较；若不足 2 个 RPC 可用则 `comparedFields: []`。
  - **`CHAIN-010` 判定**：全部参与 RPC 的已比较字段一致，且所有 RPC 的 `ok` 均为 true → **pass**；任一字段取值不同（`discrepancies` 列出字段与每个 RPC 的值）→ **fail**；任一 RPC（包括**次级 RPC**）`ok = false` → **fail**（表示无法确认一致性；`CHAIN-010` 证据的 `failedRpcs[]` 列出 `{ rpcUrl, error }`）。`CHAIN-010` 只会 pass/fail，不会 warn。
  - **退出码**：主 RPC 传输/操作错误（网络失败、超时、读取 body 失败）仍抛 `FETCH_FAILED` → 退出码 **2**，不继续查询次级 RPC；次级 RPC 的传输/操作错误**不会**抛成 CLI 级错误，而是记录在 `crossCheck.rpcs[].error` 中并使 `CHAIN-010` fail → 退出码 **1**；任一 RPC URL 非法（包括第二个及后续 `--rpc`）在任何网络请求前报 `INVALID_RPC_URL` → 退出码 2；其余规则（主 RPC CHAIN-001..009 或 CHAIN-010）有 fail → 退出码 1；只有 warn → 退出码 0。多 RPC 时 `summary` 计入 CHAIN-010（例如 2 个一致 RPC：`pass 10 / warn 0 / fail 0 / total 10`）。
  - human 输出在「结论」后新增「交叉验证」段（每个 RPC 一行：URL、chainId、domain separator 前缀、代码字节数、代理实现、pass/fail 与计数；另列 discrepancies）。以下为 2026-12-24 在本机用**两个本地 mock RPC**（`127.0.0.1` 临时端口，非真实链）运行 `bun src/cli.ts chain-check --rpc <a> --rpc <b>` 的真实输出片段（退出码 0）：

```text
结论      : PASS — 10 pass / 0 warn / 0 fail
交叉验证  : PASS — 2 个 RPC · 比对 10 个字段（chainId、name、version、decimals、symbol、domainSeparator、assetHasCode、assetCodeHash、proxy.isEip1967Proxy、proxy.implementation）
  RPC #1  : http://127.0.0.1:49654 · chainId=2368 · domain=0x05232467… · code=40B · proxy=非 EIP-1967 代理 · pass（pass 9 / warn 0 / fail 0）
  RPC #2  : http://127.0.0.1:49655 · chainId=2368 · domain=0x05232467… · code=40B · proxy=非 EIP-1967 代理 · pass（pass 9 / warn 0 / fail 0）
  不一致  : 无
...
[PASS] CHAIN-010  多 RPC 交叉验证：各 RPC 返回的只读链上结果一致
       跨 2 个 RPC 交叉验证通过：10 个字段（chainId、name、version、decimals、symbol、domainSeparator、assetHasCode、assetCodeHash、proxy.isEip1967Proxy、proxy.implementation）在所有 RPC 间一致
       证据: {"rpcCount":2,"comparedFields":["chainId","name","version","decimals","symbol","domainSeparator","assetHasCode","assetCodeHash","proxy.isEip1967Proxy","proxy.implementation"],"discrepancies":[],"failedRpcs":[]}
```

> 多 RPC 交叉验证**仅比对给定 RPC URL 返回值的一致性**：它不能证明任一 RPC 诚实、不是独立信任源，也不是多提供商真实核验；真实环境需要用户自行提供同一 Kite 网络的多个 RPC URL。本次（2026-12-24）仅在本地 mock RPC 上离线验证，**没有**对两个独立公共 Kite RPC 实际运行交叉核验（见 `docs/VERIFICATION.md` §2.10）。

**2026-12-21 真实只读运行输出（testnet，`bun src/cli.ts chain-check --network testnet`，退出码 0）：**

```text
x402-doctor v0.1.0 — Kite 链上只读核验

网络      : eip155:2368 · testnet · 配置 chainId 2368
RPC       : https://rpc-testnet.gokite.ai
资产合约  : 0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A
RPC 状态  : eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200） · eth_getCode ×1 + eth_getStorageAt ×1（HTTP 200）
链上读取  : chainId=2368 (0x940) · name="pieUSD" · version=— · decimals=18 · symbol="pieUSD"
            DOMAIN_SEPARATOR=0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182
资产代码  : 有合约代码（5193 字节，eth_getCode）
EIP-1967  : 非 EIP-1967 代理（实现槽为零）
本地期望  : DOMAIN_SEPARATOR=0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182
结论      : PASS — 8 pass / 1 warn / 0 fail

范围说明  : 只读 JSON-RPC（eth_chainId、eth_call、eth_getCode 与 eth_getStorageAt）；不签名、不广播交易、不写入链上状态，也不证明结算。

检查结果
--------
[PASS] CHAIN-001  RPC 可达且 eth_chainId 返回合法 JSON-RPC 结果
       JSON-RPC eth_chainId 返回合法结果（chainId 2368，0x940）
       证据: {"method":"eth_chainId","httpStatus":200,"contentType":"application/json","bodyBytesRead":42,"bodyTruncated":false,"errorKind":"ok","result":"0x940","chainId":2368}
[PASS] CHAIN-002  eth_chainId 与配置的 Kite 网络一致
       eth_chainId = 2368，与配置的 2368（eip155:2368）一致
       证据: {"expectedChainId":2368,"expectedHex":"0x940","actualChainId":2368,"actualHex":"0x940"}
[PASS] CHAIN-003  token name() 与配置的 EIP-712 name 一致
       链上 name() = "pieUSD"，与配置一致
       证据: {"selector":"0x06fdde03","expectedName":"pieUSD","actualName":"pieUSD","encoding":"dynamic-string"}
[WARN] CHAIN-004  token version() 与配置的 EIP-712 version 一致
       version() 调用返回 JSON-RPC 错误（JSON-RPC error -32000：execution reverted）；该函数并非所有 ERC-20 都实现，EIP-712 version 以 CHAIN-006 的 DOMAIN_SEPARATOR 一致性为准
       证据: {"selector":"0x54fd4d50","expectedVersion":"1","callStatus":"json-rpc-error","rpcError":{"code":-32000,"message":"execution reverted"}}
[PASS] CHAIN-005  token decimals() 与配置一致
       链上 decimals() = 18，与配置一致
       证据: {"selector":"0x313ce567","expectedDecimals":18,"actualDecimals":18}
[PASS] CHAIN-006  链上 DOMAIN_SEPARATOR() 与本地 EIP-712 计算一致
       链上 DOMAIN_SEPARATOR() 与本地按 name/version/chainId/verifyingContract=asset 计算的值逐字节一致
       证据: {"selector":"0x3644e515","expectedDomainSeparator":"0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182","actualDomainSeparator":"0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182","matched":true,"domain":{"name":"pieUSD","version":"1","chainId":2368,"verifyingContract":"0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A"}}
[PASS] CHAIN-007  token symbol() 与配置一致（仅提示）
       链上 symbol() = "pieUSD"，与配置一致
       证据: {"selector":"0x95d89b41","expectedSymbol":"pieUSD","actualSymbol":"pieUSD","encoding":"dynamic-string"}
[PASS] CHAIN-008  资产地址存在合约代码（eth_getCode）
       资产地址存在合约代码（5193 字节）
       证据: {"method":"eth_getCode","address":"0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A","blockTag":"latest","httpStatus":200,"bodyTruncated":false,"errorKind":"ok","codeBytes":5193,"codePrefix":"0x608060405234801561000f575f80fd5b5060043610610127575f3560e01c8063","codePrefixTruncated":true}
[PASS] CHAIN-009  EIP-1967 代理实现槽检查（eth_getStorageAt）
       EIP-1967 实现槽为零：资产合约不是 EIP-1967 代理或未设置实现槽
       证据: {"method":"eth_getStorageAt","address":"0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A","slot":"0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc","slotLabel":"eip1967.proxy.implementation","blockTag":"latest","httpStatus":200,"bodyTruncated":false,"errorKind":"ok","isEip1967Proxy":false,"implementation":null,"slotValue":"0x0000000000000000000000000000000000000000000000000000000000000000"}
```

**真实只读运行（mainnet，`bun src/cli.ts chain-check --network mainnet`，退出码 0）：**

```text
网络      : eip155:2366 · mainnet · 配置 chainId 2366
RPC       : https://rpc.gokite.ai
资产合约  : 0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e
RPC 状态  : eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200） · eth_getCode ×1 + eth_getStorageAt ×1（HTTP 200）
链上读取  : chainId=2366 (0x93e) · name="Bridged USDC (Kite AI)" · version="2" · decimals=6 · symbol="USDC.e"
            DOMAIN_SEPARATOR=0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d
资产代码  : 有合约代码（1798 字节，eth_getCode）
EIP-1967  : 非 EIP-1967 代理（实现槽为零）
本地期望  : DOMAIN_SEPARATOR=0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d
结论      : PASS — 9 pass / 0 warn / 0 fail
```

> 以上为 2026-12-21 一次真实只读观测（`--format json` 输出完整 `target` / `scope` / `rpc` / `onChain` / `findings` / `notEvaluated` / `summary`）；2026-12-18 的首次只读观测（仅 `eth_chainId` + `eth_call`，当时为 7 条规则）见 `docs/VERIFICATION.md` §2.3。测试网 `version()` revert 是实测到的合约接口差异，已如实记录；两个真实资产的 EIP-1967 实现槽均为零，按规则记为非 EIP-1967 代理/未设置实现槽，未进一步探测其他代理标准；详见 `docs/VERIFICATION.md` §2.3 与 §2.7。该 2026-12-21 输出是当时（9 条规则）的记录；2026-12-24 起单 RPC 运行还会在报告末尾多一行 `未评估    : CHAIN-010（仅提供一个 RPC，未执行交叉验证）`，并在 `onChain` 中新增 `assetCodeHash`（其余字段与结论不变）。

### 6.12 `scan-manifest <service.yaml>`（manifest 批量未支付扫描）

```bash
bun src/cli.ts scan-manifest examples/service.yaml
bun src/cli.ts scan-manifest service.yaml --format json --concurrency 2 --timeout 5000
bun src/cli.ts scan-manifest service.yaml --format json --out scan-report.json
bun src/cli.ts scan-manifest service.yaml --format sarif --include-reports
bun src/cli.ts scan-manifest service.yaml --base-url http://127.0.0.1:4020   # 本地 mock / 预发覆盖
bun src/cli.ts scan-manifest service.yaml --baseline scan-baseline.json --fail-on-new
bun src/cli.ts scan-manifest service.yaml --baseline scan-baseline.json --fail-on-new --fail-on-warn --format sarif --out x402.sarif
```

**行为与设计（已由 `tests/scan-manifest.test.ts` 46 tests 与 `tests/scan-manifest-baseline.test.ts` 32 tests 固定）：**

- **先校验 manifest**：复用 `check-manifest` 的同一套 `src/manifest.ts` 校验。缺失/不可读文件 → `FILE_READ_FAILED`；schema 校验失败 → `MANIFEST_INVALID`；`draft` 且无 `base_url` → `MANIFEST_NO_BASE_URL`；`--base-url` 非 http/https 或带 query/hash → `INVALID_BASE_URL`。以上均为 CLI 级错误，退出码 **2**，`--format json|sarif` 时输出 `{ "error": { "code", "message" } }`。`check-manifest` 原有行为与退出码（非法 manifest → 1）不变。
- **URL 构造**：`base_url`（去除末尾 `/`）+ `endpoint.path`。`{name}`（路径任意位置）与 `:name`（整段路径）占位符只从 `example_request.query[name]` 的字符串/有限数字/布尔值（空串视为缺失）取值并百分号编码，取用后该 key 不再作为 query 参数；其余原始类型 query 按原顺序作为 URL 查询参数（对象/数组/null 忽略）。若任一占位符无法解析（含 `{123}`、未闭合 `{`），端点标记 `status: "skipped"`、`url: null`、`skipReason: { code: "UNRESOLVED_PATH_PLACEHOLDER", message, placeholders }`，**不发出任何请求**。
- **请求**：对每个可扫描端点调用现有 `scanUrl({ url, method: endpoint.method, timeoutMs, config })`——只发一次未支付 HTTP 请求；不带 `PAYMENT-SIGNATURE` / `X-Payment` / 任何支付凭证，不自动生成支付，不发送 `example_request.headers` 或 `example_request.body`（`scanUrl` 只发 `Accept`/`User-Agent`，也不发请求体），`redirect: "manual"`，body 上限 128 KiB。`example_request.headers` 中可能含敏感头，因此被有意忽略。
- **并发与顺序**：`--concurrency <n>` 范围 1–16，默认 4；内部 worker 池按下标预分配结果，最终 `endpoints[]` 顺序始终与 manifest 一致。`--timeout <ms>` 默认 8000（每个端点独立超时）。
- **端点错误**：单个端点 fetch 失败/超时/读取 body 失败被捕获为该端点 `status: "error"` + `error: { code, message }`（如 `FETCH_FAILED`），不中断其他端点；`summary.error > 0` 使 verdict 为 `fail`、退出码 1。
- **报告体积**：JSON 默认在每个 scanned 端点内嵌 `findings[]`（规则结果）与 `scanSummary`，不含完整 `ScanReport`（`scanReport: null`）；`--include-reports` 才会内嵌完整 `scanReport`（含 challenge 摘要等），体积更大。
- **`--base-url <url>`**：可选覆盖 `manifest.base_url`（允许 http/https，仅用于把同一 manifest 指向本地 mock / 预发环境）；报告 `target.base_url_source` 标记为 `"override"`，否则为 `"manifest"`。
- **JSON 报告结构**：`reportVersion: 1`、`tool`、`target`（`file`/`name`/`display_name`/`status`/`network`/`base_url`/`base_url_source`）、`scope`（固定 `{ liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false, readOnly: true }`）、`options`（`concurrency`/`timeoutMs`/`includeReports`）、`endpoints[]`（`index`/`method`/`path`/`url`/`status: scanned|skipped|error`/`skipReason`/`httpStatus`/`scanSummary`/`findings`/`error`/`scanReport`）、`summary`（`endpointsTotal`/`scanned`/`skipped`/`error`/`pass`/`warn`/`fail`/`verdict`）与 `notEvaluated`（固定列出顶层 `X402-016`/`X402-017`/`X402-020`/`X402-021` 未回放原因；`--include-reports` 时每个 `scanReport.notEvaluated` 还会包含 `X402-019` 或 `X402-021`，表示该端点 402 响应未带 `Access-Control-Allow-Origin`，且因未支付扫描 `X402-020/021` 始终未评估）。`pass`/`warn`/`fail` 是全部 scanned 端点的规则结果计数；`verdict` 为 `fail` 当且仅当 `fail > 0 || error > 0`，否则 `warn > 0` 时 `warn`，否则 `pass`。
- **结果不含时间戳/随机数**，相同响应下报告稳定可断言、SARIF 指纹稳定。

**本地 mock 真实运行输出（2026-12-19；`bun src/cli.ts mock --port 4031` + 下述虚构 manifest + `--base-url http://127.0.0.1:4031`，不涉及外网或真实结算）：**

演示 manifest（`/tmp/x402-demo-service.yaml`，校验通过：`base_url: https://mock.example.com`，`status: testnet`，`network: eip155:2368`）包含 3 个端点：`GET /v1/weather`（`example_request.query.city: demo`）、`GET /v1/broken`、`GET /v1/cities/{city}`（无 query 替换值）。

```text
$ bun src/cli.ts scan-manifest /tmp/x402-demo-service.yaml --base-url http://127.0.0.1:4031 --concurrency 2
x402-doctor v0.1.0 — service.yaml 批量端点扫描

Manifest  : /tmp/x402-demo-service.yaml · local-mock-demo · testnet · eip155:2368
Base URL  : http://127.0.0.1:4031
            （由 --base-url 覆盖 manifest.base_url）
请求范围  : 未支付 HTTP 请求（不带支付凭证）· concurrency=2 · timeout=8000ms
结论      : FAIL — 2 scanned / 1 skipped / 0 error · 25 pass / 1 warn / 7 fail

范围说明  : 对 manifest 中的端点发送显式 live 只读未支付请求；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不证明链上结算。

端点结果
--------
[1] GET http://127.0.0.1:4031/v1/weather?city=demo → HTTP 402 · PASS (17 pass / 0 warn / 0 fail)
[2] GET http://127.0.0.1:4031/v1/broken → HTTP 402 · FAIL (8 pass / 1 warn / 7 fail)
      [FAIL] X402-004  版本与字段名、网络格式一致：x402 v2 字段名或网络格式不一致（选项 0）
      [FAIL] X402-005  network 解析到 Kite 链：选项 0 的 network 未解析到 Kite 链（eip155:2366 / eip155:2368）
      [FAIL] X402-006  asset 合法且匹配 Kite 资产表：asset 校验失败：[0] ZERO_ADDRESS
      [FAIL] X402-007  amount 为正整数且在合理范围：amount 无效：[0] MISSING
      [FAIL] X402-008  payTo 合法非零且不是 asset 合约：payTo 校验失败：[0] INVALID_ADDRESS
      [FAIL] X402-009  maxTimeoutSeconds 为 1–300 的整数：maxTimeoutSeconds 无效：[0] TOO_LARGE
      [FAIL] X402-010  extra.name/version 存在且非空：extra.name/version 缺失或为空：选项 0
      [WARN] X402-011  EIP-712 域匹配 Kite 资产：部分选项网络无法解析，无法核对 EIP-712 域
[3] GET /v1/cities/{city} → SKIPPED (UNRESOLVED_PATH_PLACEHOLDER: path 含未解析的占位符：{city}（example_request.query 未提供可替换的字符串/数字/布尔值）)

未评估    : X402-016（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-017（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-020（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-021（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））
```

退出码 `1`。同一运行的 `--format json` 结构片段（`findings` 仅保留非 pass 项示意）：

```json
{
  "reportVersion": 1,
  "tool": { "name": "x402-doctor", "version": "0.1.0" },
  "target": {
    "file": "/tmp/x402-demo-service.yaml",
    "name": "local-mock-demo",
    "display_name": "Local Mock Demo Service",
    "status": "testnet",
    "network": "eip155:2368",
    "base_url": "http://127.0.0.1:4031",
    "base_url_source": "override"
  },
  "scope": {
    "liveNetworkRequests": true,
    "unpaidRequestsOnly": true,
    "paymentsSent": false,
    "onChainSettlementVerified": false,
    "readOnly": true
  },
  "options": { "concurrency": 2, "timeoutMs": 8000, "includeReports": false },
  "endpoints": [
    {
      "index": 0,
      "method": "GET",
      "path": "/v1/weather",
      "url": "http://127.0.0.1:4031/v1/weather?city=demo",
      "status": "scanned",
      "skipReason": null,
      "httpStatus": 402,
      "scanSummary": { "pass": 17, "warn": 0, "fail": 0, "total": 17, "verdict": "pass" },
      "findings": [],
      "error": null,
      "scanReport": null
    },
    {
      "index": 1,
      "method": "GET",
      "path": "/v1/broken",
      "url": "http://127.0.0.1:4031/v1/broken",
      "status": "scanned",
      "skipReason": null,
      "httpStatus": 402,
      "scanSummary": { "pass": 8, "warn": 1, "fail": 7, "total": 16, "verdict": "fail" },
      "findings": [ { "id": "X402-004", "status": "fail", "title": "版本与字段名、网络格式一致", "message": "x402 v2 字段名或网络格式不一致（选项 0）", "evidence": { "version": 2, "options": [ { "index": 0, "ok": false, "network": "base", "networkFormatOk": false } ] } } ],
      "error": null,
      "scanReport": null
    },
    {
      "index": 2,
      "method": "GET",
      "path": "/v1/cities/{city}",
      "url": null,
      "status": "skipped",
      "skipReason": { "code": "UNRESOLVED_PATH_PLACEHOLDER", "message": "path 含未解析的占位符：{city}（example_request.query 未提供可替换的字符串/数字/布尔值）", "placeholders": ["{city}"] },
      "httpStatus": null,
      "scanSummary": null,
      "findings": [],
      "error": null,
      "scanReport": null
    }
  ],
  "summary": { "endpointsTotal": 3, "scanned": 2, "skipped": 1, "error": 0, "pass": 25, "warn": 1, "fail": 7, "verdict": "fail" },
  "notEvaluated": [
    { "id": "X402-016", "reason": "需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）" },
    { "id": "X402-017", "reason": "需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）" },
    { "id": "X402-020", "reason": "需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）" },
    { "id": "X402-021", "reason": "需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证）" }
  ]
}
```

**基线对比 / 回归门禁（`scan-manifest --baseline <file>`、`--fail-on-new`，`--out <file>`，2026-12-27 新增；`tests/scan-manifest-baseline.test.ts` 32 tests）：**

- **读取与校验**：`--baseline <file>` 读取上一次 `scan-manifest --format json`（或 `--out`）生成的 JSON 报告；文件不存在/不可读/空路径 → `BASELINE_READ_FAILED`（exit 2）；非法 JSON 或结构不符（要求 `reportVersion: 1`、`endpoints[]` 每项含非空 `method`/`path`、`status: "scanned"|"skipped"|"error"`、`findings[]`（每条含非空 `id`、`status: "pass"|"warn"|"fail"`、string `message`，`title` 若存在须为 string），`status: "error"` 的端点须含 `error: { code: 非空 string, message: string }`，`summary` 含 `endpointsTotal`/`scanned`/`skipped`/`error`/`pass`/`warn`/`fail` 非负整数与 `verdict: "pass"|"warn"|"fail"`）→ `BASELINE_INVALID`（exit 2）。基线在 manifest 校验与任何端点请求**之前**读取校验，坏基线不会发出任何 HTTP 请求。已带 `baseline`/`comparison` 字段的报告（链式基线）仍可作为下一次基线。`--fail-on-new` 未同时给 `--baseline` → 用法错误（exit 2，stderr）。
- **参与对比的问题（稳定 key，不依赖 URL / query / 顺序 / message）**：
  - **finding（仅 `warn` 与 `fail`）**：key = `finding:<fail|warn>:JSON[大写 method, manifest 原始 path, ruleId]`（如 `finding:fail:["GET","/v1/broken","X402-004"]`、`finding:warn:["POST","/v1/sloppy","X402-018"]`）。`pass` finding 不参与对比——旧 fail 修复后变为 pass 时自然体现为 `fixed`。
  - **端点级运行时错误（`status: "error"`）**：key = `endpoint:error:JSON[大写 method, manifest 原始 path, errorCode]`（如 `endpoint:error:["GET","/v1/slow","FETCH_FAILED"]`）；`error.message`（超时详情等）不参与匹配。
  - **`skipped` 端点不参与对比**：跳过由 manifest 中未解析占位符确定性地产生、从不阻断退出码，不属于运行时回归；若端点从 skipped 变为可扫描（或反之），其 finding 自然作为 new/fixed 出现。
  - **URL 无关性**：key 只使用 manifest 的 `method` 与 `path`（占位符原样），不使用解析后的 URL、`base_url`、`--base-url` 覆盖的 host/port、query 参数或 endpoint `index`/顺序。因此换端口/换 `--base-url`/重排端点/改写 message 不会产生 new/fixed。
- **多重集合对比**：按 key 计数。按规范顺序（manifest 端点顺序：每个端点的非 pass finding 依报告顺序，随后是端点 error）遍历本次问题，对每个 key 前 `min(本次次数, 基线次数)` 次计为 `unchanged`，多出的按本次顺序计为 `new`；基线中未被匹配的剩余次数（按基线顺序）计为 `fixed`。
- **JSON 扩展（仅在提供 `--baseline` 时追加；无基线时结构完全不变）**：顶层追加 `baseline: { file, summary }`（`file` 为传入路径原文；`summary` 为基线报告的 `summary` 原样拷贝；不含时间戳，相同输入重复运行输出逐字节一致）与 `comparison: { new[], fixed[], unchangedCount, newFails, newWarns, resolvedFails, resolvedWarns, newErrors, resolvedErrors }`；`options` 追加 `failOnNew`。`new[]`/`fixed[]` 元素字段：`kind`（`finding-fail` | `finding-warn` | `endpoint-error`）、`severity`（`error` | `warning`）、`method`、`path`、`ruleId`（finding 为 `X402-*`，端点错误为 `null`）、`status`（`fail` | `warn` | `error`）、`title`（finding 的规则标题，端点错误为 `null`）、`message`、`key`。计数：`newFails`/`resolvedFails` 为 fail finding 数，`newWarns`/`resolvedWarns` 为 warn finding 数，`newErrors`/`resolvedErrors` 为**端点级 error** 数；`unchangedCount` 为匹配上的问题总数（findings + 端点 errors）。
- **human 报告**：在端点结果与 `未评估` 行之后追加「基线对比」段：`基线文件`、`基线汇总`（基线报告的 summary 键值）、`对比计数`（new/fixed/unchanged 及 fail/warn/error 拆分）、`新增明细` 与 `已修复明细`（每类最多列 20 条，超出显示 `… 还有 N 条（完整列表见 --format json）`；为空显示 `无`）；finding 明细形如 `[FAIL] GET /v1/new-endpoint X402-001 <标题>：<message>` / `[WARN] POST /v1/sloppy X402-018 …`，端点错误明细形如 `[ERROR] GET /v1/slow endpoint-error: 端点请求失败（FETCH_FAILED）：…`。
- **SARIF 扩展**：带 `--baseline` 时每条 result 添加 `baselineState: "new" | "unchanged"`（同一 key 前 `min(本次,基线)` 次为 `unchanged`，多出的为 `new`；顺序与 `comparison.new[]` 一致，`partialFingerprints`/`locations`/`artifacts`/`ruleIndex` 与不带基线时相同）。SARIF 2.1.0 没有 `fixed` 状态，因此 `fixed` 问题**不输出为 result**，而是记录在 `runs[0].properties["x402Doctor/baseline"]`：`{ file, newCount, fixedCount, unchangedCount, newFails, newWarns, resolvedFails, resolvedWarns, newErrors, resolvedErrors, fixed[] }`。若所有问题都已修复，`results`/`rules` 为空且无 `artifacts`，但 `run.properties["x402Doctor/baseline"]` 仍记录 fixed 明细。
- **`--out <file>`**：把报告（human/JSON/SARIF 均可）写入文件，stdout 为空；写入失败 → `OUTPUT_WRITE_FAILED`，退出码 2（JSON/SARIF 模式下错误 JSON 写到 stdout，human 写 stderr）。可用于生成下一次基线：`scan-manifest service.yaml --format json --out baseline.json`。
- **退出码语义**：不带 `--baseline` 或带 `--baseline` 但不带 `--fail-on-new` 时沿用现有全量语义（`summary.fail > 0 || summary.error > 0` → 1；否则 `--fail-on-warn` 且 `summary.warn > 0` → 1；否则 0）。带 `--baseline --fail-on-new` 时只看**新增**：`comparison.newFails > 0 || comparison.newErrors > 0` → 1；否则 `--fail-on-warn` 且 `comparison.newWarns > 0` → 1；否则 0——**旧 fail、旧 warn、旧端点 error 即使仍未修复也不阻断**（报告中的 `summary.verdict`/`summary.fail`/`summary.error` 仍如实反映当前状态，不改写）。新增 warn 在没有 `--fail-on-warn` 时退出码 0；新增端点 error 与新增 fail 一样在 `--fail-on-new` 下直接阻断（无需 `--fail-on-warn`）。CLI 级错误（用法、`--fail-on-new` 无 `--baseline`、manifest/文件/base-url/config、基线读取/校验、`--out` 写入失败）→ 2。

**本地 mock 基线对比演示（2026-12-27；`bun src/cli.ts mock --port 4037` + 虚构 manifest `/tmp/x402-scan-baseline-demo-20261227/`，仅 `127.0.0.1`，不涉及外网或真实服务）：**

基线 manifest `service.yaml` 含 4 个端点：`GET /v1/weather`（query `city=demo`，clean → 17 pass）、`GET /v1/sloppy`（2 warn：`X402-018/019`）、`GET /v1/broken`（7 fail：`X402-004`..`X402-010` + 1 warn：`X402-011`）、`GET /v1/cities/{city}`（skipped）。先运行 `bun src/cli.ts scan-manifest /tmp/x402-scan-baseline-demo-20261227/service.yaml --base-url http://127.0.0.1:4037 --format json --out /tmp/x402-scan-baseline-demo-20261227/baseline.json`（退出码 1）：`summary = { endpointsTotal: 4, scanned: 3, skipped: 1, error: 0, pass: 40, warn: 3, fail: 7, verdict: "fail" }`；可比对问题共 10 条（7 fail + 3 warn；skipped 不参与）。对同一 manifest 再运行 `--baseline baseline.json --fail-on-new --format json` → `comparison = { new: [], fixed: [], unchangedCount: 10, newFails: 0, newWarns: 0, resolvedFails: 0, resolvedWarns: 0, newErrors: 0, resolvedErrors: 0 }`，退出码 **0**（旧 fail/warn 不阻断；`summary.verdict` 仍为 `fail`）。

随后 `service-changed.yaml` 做三处改动：移除 `GET /v1/broken`（旧 7 fail + 1 warn 修复）、新增 `GET /v1/new-endpoint`（mock 返回 404 → 3 条新 fail：`X402-001/002/003`）、新增 `POST /v1/sloppy`（同路径但方法不同 → 2 条新 warn：`X402-018/019`）；`GET /v1/weather`、`GET /v1/sloppy`、`GET /v1/cities/{city}` 保持不变。运行 `bun src/cli.ts scan-manifest /tmp/x402-scan-baseline-demo-20261227/service-changed.yaml --base-url http://127.0.0.1:4037 --baseline /tmp/x402-scan-baseline-demo-20261227/baseline.json --fail-on-new`（退出码 `1`，存在新增 fail）：

```text
x402-doctor v0.1.0 — service.yaml 批量端点扫描

Manifest  : /tmp/x402-scan-baseline-demo-20261227/service-changed.yaml · local-mock-baseline-demo-changed · testnet · eip155:2368
Base URL  : http://127.0.0.1:4037
            （由 --base-url 覆盖 manifest.base_url）
请求范围  : 未支付 HTTP 请求（不带支付凭证）· concurrency=4 · timeout=8000ms
结论      : FAIL — 4 scanned / 1 skipped / 0 error · 47 pass / 4 warn / 3 fail

范围说明  : 对 manifest 中的端点发送显式 live 只读未支付请求；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不证明链上结算。

端点结果
--------
[1] GET http://127.0.0.1:4037/v1/weather?city=demo → HTTP 402 · PASS (17 pass / 0 warn / 0 fail)
[2] GET http://127.0.0.1:4037/v1/sloppy → HTTP 402 · WARN (15 pass / 2 warn / 0 fail)
      [WARN] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge：402 响应 Cache-Control 含 public，challenge 可能被共享缓存
      [WARN] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED：402 响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-REQUIRED
[3] GET http://127.0.0.1:4037/v1/new-endpoint → HTTP 404 · FAIL (0 pass / 0 warn / 3 fail)
      [FAIL] X402-001  402 响应包含可解析的 x402 challenge：challenge 解析失败：MISSING_X402_VERSION@$.x402Version, ACCEPTS_NOT_ARRAY@$.accepts
      [FAIL] X402-002  未支付请求返回 HTTP 402：未支付请求返回 HTTP 404，期望 402
      [FAIL] X402-003  x402Version 为受支持的 1 或 2：x402Version is required and must be 1 or 2
[4] POST http://127.0.0.1:4037/v1/sloppy → HTTP 402 · WARN (15 pass / 2 warn / 0 fail)
      [WARN] X402-018  402 响应 Cache-Control 禁止共享缓存 challenge：402 响应 Cache-Control 含 public，challenge 可能被共享缓存
      [WARN] X402-019  带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED：402 响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-REQUIRED
[5] GET /v1/cities/{city} → SKIPPED (UNRESOLVED_PATH_PLACEHOLDER: path 含未解析的占位符：{city}（example_request.query 未提供可替换的字符串/数字/布尔值）)

未评估    : X402-016（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-017（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-020（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））；X402-021（需要支付回放（scan-manifest 仅发送未支付请求，不携带支付凭证））

基线对比
--------
基线文件  : /tmp/x402-scan-baseline-demo-20261227/baseline.json
基线汇总  : endpointsTotal=4 scanned=3 skipped=1 error=0 pass=40 warn=3 fail=7 verdict=fail
对比计数  : new=5（fail 3 / warn 2 / error 0）· fixed=8（fail 7 / warn 1 / error 0）· unchanged=2
新增明细:
      [FAIL] GET /v1/new-endpoint X402-001 402 响应包含可解析的 x402 challenge：challenge 解析失败：MISSING_X402_VERSION@$.x402Version, ACCEPTS_NOT_ARRAY@$.accepts
      [FAIL] GET /v1/new-endpoint X402-002 未支付请求返回 HTTP 402：未支付请求返回 HTTP 404，期望 402
      [FAIL] GET /v1/new-endpoint X402-003 x402Version 为受支持的 1 或 2：x402Version is required and must be 1 or 2
      [WARN] POST /v1/sloppy X402-018 402 响应 Cache-Control 禁止共享缓存 challenge：402 响应 Cache-Control 含 public，challenge 可能被共享缓存
      [WARN] POST /v1/sloppy X402-019 带 ACAO 的 402 响应通过 Expose-Headers 暴露 PAYMENT-REQUIRED：402 响应设置了 Access-Control-Allow-Origin 但缺少 Access-Control-Expose-Headers: PAYMENT-REQUIRED
已修复明细:
      [FAIL] GET /v1/broken X402-004 版本与字段名、网络格式一致：x402 v2 字段名或网络格式不一致（选项 0）
      [FAIL] GET /v1/broken X402-005 network 解析到 Kite 链：选项 0 的 network 未解析到 Kite 链（eip155:2366 / eip155:2368）
      [FAIL] GET /v1/broken X402-006 asset 合法且匹配 Kite 资产表：asset 校验失败：[0] ZERO_ADDRESS
      [FAIL] GET /v1/broken X402-007 amount 为正整数且在合理范围：amount 无效：[0] MISSING
      [FAIL] GET /v1/broken X402-008 payTo 合法非零且不是 asset 合约：payTo 校验失败：[0] INVALID_ADDRESS
      [FAIL] GET /v1/broken X402-009 maxTimeoutSeconds 为 1–300 的整数：maxTimeoutSeconds 无效：[0] TOO_LARGE
      [FAIL] GET /v1/broken X402-010 extra.name/version 存在且非空：extra.name/version 缺失或为空：选项 0
      [WARN] GET /v1/broken X402-011 EIP-712 域匹配 Kite 资产：部分选项网络无法解析，无法核对 EIP-712 域
```

同一运行的 `--format json` 片段（节选 `options`/`baseline`/`comparison`；`new[]` 只展示第 1、4 条，`fixed[]` 只展示第 1、8 条，完整输出由上述命令真实产生）：

```json
{
  "options": { "concurrency": 4, "timeoutMs": 8000, "includeReports": false, "failOnNew": true },
  "baseline": {
    "file": "/tmp/x402-scan-baseline-demo-20261227/baseline.json",
    "summary": {
      "endpointsTotal": 4,
      "scanned": 3,
      "skipped": 1,
      "error": 0,
      "pass": 40,
      "warn": 3,
      "fail": 7,
      "verdict": "fail"
    }
  },
  "comparison": {
    "new": [
      {
        "kind": "finding-fail",
        "severity": "error",
        "method": "GET",
        "path": "/v1/new-endpoint",
        "ruleId": "X402-001",
        "status": "fail",
        "title": "402 响应包含可解析的 x402 challenge",
        "message": "challenge 解析失败：MISSING_X402_VERSION@$.x402Version, ACCEPTS_NOT_ARRAY@$.accepts",
        "key": "finding:fail:[\"GET\",\"/v1/new-endpoint\",\"X402-001\"]"
      },
      {
        "kind": "finding-warn",
        "severity": "warning",
        "method": "POST",
        "path": "/v1/sloppy",
        "ruleId": "X402-018",
        "status": "warn",
        "title": "402 响应 Cache-Control 禁止共享缓存 challenge",
        "message": "402 响应 Cache-Control 含 public，challenge 可能被共享缓存",
        "key": "finding:warn:[\"POST\",\"/v1/sloppy\",\"X402-018\"]"
      }
    ],
    "fixed": [
      {
        "kind": "finding-fail",
        "severity": "error",
        "method": "GET",
        "path": "/v1/broken",
        "ruleId": "X402-004",
        "status": "fail",
        "title": "版本与字段名、网络格式一致",
        "message": "x402 v2 字段名或网络格式不一致（选项 0）",
        "key": "finding:fail:[\"GET\",\"/v1/broken\",\"X402-004\"]"
      },
      {
        "kind": "finding-warn",
        "severity": "warning",
        "method": "GET",
        "path": "/v1/broken",
        "ruleId": "X402-011",
        "status": "warn",
        "title": "EIP-712 域匹配 Kite 资产",
        "message": "部分选项网络无法解析，无法核对 EIP-712 域",
        "key": "finding:warn:[\"GET\",\"/v1/broken\",\"X402-011\"]"
      }
    ],
    "unchangedCount": 2,
    "newFails": 3,
    "newWarns": 2,
    "resolvedFails": 7,
    "resolvedWarns": 1,
    "newErrors": 0,
    "resolvedErrors": 0
  }
}
```

同一命令 `--format sarif --baseline ... --fail-on-new`（退出码 `1`）：`runs[0].results` 共 7 条，依次为 `X402-018`(GET `/v1/sloppy`, `unchanged`, warning)、`X402-019`(GET `/v1/sloppy`, `unchanged`, warning)、`X402-001`/`X402-002`/`X402-003`(GET `/v1/new-endpoint`, `new`, error)、`X402-018`/`X402-019`(POST `/v1/sloppy`, `new`, warning)；`driver.rules` 为 `X402-001`、`X402-002`、`X402-003`、`X402-018`、`X402-019`；`/v1/broken` 的 8 条 fixed 问题不输出为 result，而是记录在 `runs[0].properties["x402Doctor/baseline"]`：`{"file":"/tmp/x402-scan-baseline-demo-20261227/baseline.json","newCount":5,"fixedCount":8,"unchangedCount":2,"newFails":3,"newWarns":2,"resolvedFails":7,"resolvedWarns":1,"newErrors":0,"resolvedErrors":0,"fixed":[...]}`。其他 `--fail-on-new` 组合（均已由离线 CLI 测试固定）：仅旧问题未变化 → 0；仅新增 warn 且不带 `--fail-on-warn` → 0、带 `--fail-on-warn` → 1；新增端点 error（如新增一个超时端点 `GET /v1/slow`，key `endpoint:error:["GET","/v1/slow","FETCH_FAILED"]`）→ 1；旧端点 error 未变化 → 0；`--fail-on-new` 未给 `--baseline` → 2；基线缺失/坏 JSON/结构不符 → 2（`BASELINE_READ_FAILED` / `BASELINE_INVALID`）。

### 6.13 SARIF 2.1.0 输出与 GitHub code scanning 集成

`scan-manifest --format sarif`、`check-catalog --format sarif`、`verify-manifest --format sarif`、`facilitator --format sarif`、`chain-check --format sarif` 与单个 `scan --format sarif` 共用 `src/sarif.ts` 的生成逻辑：

- 顶层：`"$schema": "https://json.schemastore.org/sarif-2.1.0.json"`、`"version": "2.1.0"`、`runs[0]`。
- `runs[0].tool.driver`：`name: "x402-doctor"`、`version: "0.1.0"`、`informationUri: "https://github.com/Zymonody7/x402-doctor"`、`rules[]` 只包含本次结果中**实际出现**的规则（按 `X402-001`..`X402-021` 顺序；若存在端点请求错误则追加合成的 `X402-NET`），每项含 `id`、`name`、`shortDescription.text`（规则中文 title）、`fullDescription.text`（`RULE_DEFINITIONS.summary`）、`helpUri`、`defaultConfiguration.level`（仅 warn 的 `X402-018..021` 为 `"warning"`，其余目录规则与合成 `X402-NET` 为 `"error"`）与 `properties`（`group`/`when`）。`verify-manifest --format sarif` 例外：`driver.rules` **始终**列出全部 5 条 `LIVE-001`..`LIVE-005`（固定目录，元数据来自 `LIVE_RULE_DEFINITIONS`；`LIVE-005` 仅 warn → `defaultConfiguration.level = "warning"` 且 `properties.warnOnly: true`，其余 4 条为 `"error"`；`properties` 为 `{ group: "live", when: "unpaid-probe", title }`），即使 `results` 为空。
- `runs[0].automationDetails.id`：`x402-doctor/scan-manifest`、`x402-doctor/scan`、`x402-doctor/check-catalog`、`x402-doctor/verify-manifest`、`x402-doctor/facilitator` 或 `x402-doctor/chain-check`。
- `runs[0].results[]`：仅输出 `fail` → `level: "error"`、`warn` → `level: "warning"`（pass 不输出）；含 `ruleId`、`ruleIndex`、`message.text`（含 `[METHOD path]`、中文 title、说明与证据摘要）、`locations[0].physicalLocation.artifactLocation.uri`（`scan-manifest` 使用 manifest 路径：相对路径规范化/百分号编码，绝对路径转为 `file:///...`；`scan` 使用目标 URL）、`region.startLine: 1`、`properties`（`endpointIndex`/`endpointMethod`/`endpointPath`/`endpointUrl`/`httpStatus`/`title`/`status`/`evidence`）与稳定 `partialFingerprints["x402Doctor/v1"]`（Keccak-256 截断，基于规则 + 端点 + 状态 + 消息，跨运行稳定）。有结果时 `artifacts` 列出对应 artifact URI。
- `X402-NET` 是**合成操作规则**（`properties.synthetic: true`），专门表示 `scan-manifest` 中某个端点的未支付请求失败（网络错误/超时等），不计入 21 条稳定协议规则，也不出现在 `rules` 目录中。
- `X402-018`..`X402-021` 的 warn 结果在 SARIF 中映射为 `level: "warning"`（不是 `error`），且 `defaultConfiguration.level` 也为 `"warning"`，与它们“仅 warn、从不 fail”的实际严重度一致；其余目录规则与 `X402-NET` 的 `defaultConfiguration.level` 保持 `"error"`（实际 result 级别仍按 finding 状态映射）；当它们 pass 时不产生 result。`X402-020/021` 的 SARIF rule `properties` 为 `{ group: "headers", when: "paid-probe" }`。
- `check-catalog --format sarif` 的 `automationDetails.id` 为 `x402-doctor/check-catalog`；manifest 错误/警告使用 `MF-PARSE`、`MF-TYPE`、`MF-REQUIRED`、`MF-VALUE`、`MF-CONDITIONAL`、`MF-UNKNOWN-KEY`（默认级别 `error`），目录级使用 `CATALOG-DUPLICATE-NAME`（`error`）与 `CATALOG-NAME-PATH-MISMATCH`（`warning`，`properties.heuristic: true`）；`artifactLocation.uri` 为相对目录路径，`region.startLine` 为 `1`，JSONPath 在 `properties.path`；详见 §6.7.1。
- `check-catalog --format sarif --baseline <file>` 时每条 result 增加 SARIF 标准字段 `baselineState: "new" | "unchanged"`（`fixed` 项不输出为 result，因为 SARIF 2.1.0 没有 fixed 状态；改记在 `runs[0].properties["x402Doctor/baseline"]` 的计数与 `fixed[]` 明细中）；`driver.rules`/`ruleIndex`/`partialFingerprints`/`locations`/`artifacts` 与不带 `--baseline` 时一致；详见 §6.7.1「基线对比」。
- `scan-manifest --format sarif --baseline <file>` 采用同一模式：每条 result（非 pass finding 与 `X402-NET` 端点错误，按端点规范顺序）增加 `baselineState: "new" | "unchanged"`；`fixed` 问题不输出为 result，记录在 `runs[0].properties["x402Doctor/baseline"]`（`file`、`newCount`、`fixedCount`、`unchangedCount`、`newFails`、`newWarns`、`resolvedFails`、`resolvedWarns`、`newErrors`、`resolvedErrors`、`fixed[]`）；`driver.rules`/`ruleIndex`/`partialFingerprints`/`locations`/`artifacts` 与不带 `--baseline` 时一致；详见 §6.12「基线对比」。
- `verify-manifest --format sarif` 的 `automationDetails.id` 为 `x402-doctor/verify-manifest`（详见 §6.14）。`results[]` 只输出 `warn`/`fail` 的 `LIVE-*` finding（`pass` 不输出；`skipped` 端点无 finding 因而不产生 result）：`fail → level: "error"`、`warn → level: "warning"`；`ruleId` 为 `LIVE-001`..`LIVE-005`，`ruleIndex` 指向 `driver.rules` 中对应条目（固定 0..4）；端点级错误（网络失败/超时 `REQUEST_FAILED`、非 402 `NON_402_STATUS`、402 但无法解析 `CHALLENGE_UNPARSEABLE`）本来就带有 `LIVE-001` fail finding，因此必然输出为 `LIVE-001` error result，并在 `properties.error` 附带 `{ code, message }`。`message.text` 形如 `[METHOD manifestPath] 中文 title：中文说明 + 关键证据摘要`（如 HTTP 状态、manifest/challenge 的 `payTo`、`price_usd` 与实际换算金额、网络、base URL 覆盖说明；不包含请求头或支付凭证）。`locations[0].physicalLocation.artifactLocation.uri` 指向 manifest（与 `scan-manifest`/`check-catalog` 相同的 `toSarifUri` 约定：仓库相对路径规范化并百分号编码、去掉前导 `./`，如 `service.yaml` 或 `services/my%20svc/service.yaml`；绝对路径转为 `file:///...`），`region.startLine: 1`；`properties` 含 `endpointIndex`/`endpointMethod`/`endpointPath`/`endpointUrl`/`httpStatus`/`title`/`status`/`reason`/`evidence`（端点 error 另有 `error`）；`partialFingerprints["x402Doctor/v1"]` 为 Keccak-256 截断，基于 `ruleId + method + manifest path + status + evidence.reason`（不含 `message` 与解析后 URL），因此换 `--base-url` 主机/端口后仍稳定；有结果时 `artifacts` 列出 manifest URI。`results` 为空时仍输出 5 条 `driver.rules`，且无 `artifacts`。`verify-manifest` 不使用 `X402-*`、`X402-NET`、`MF-*` 或 `CATALOG-*` 规则。

本地 mock 真实运行（与 §6.12 同一命令，`--format sarif`）输出片段：

```json
{
  "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "x402-doctor",
          "version": "0.1.0",
          "informationUri": "https://github.com/Zymonody7/x402-doctor",
          "rules": [
            {
              "id": "X402-004",
              "name": "X402-004",
              "shortDescription": { "text": "版本与字段名、网络格式一致" },
              "fullDescription": { "text": "v2 uses amount + CAIP-2 network and must not include maxAmountRequired; v1 uses maxAmountRequired + a short network name and must not include amount." },
              "helpUri": "https://github.com/Zymonody7/x402-doctor/blob/main/README.md",
              "defaultConfiguration": { "level": "error" },
              "properties": { "group": "consistency", "when": "challenge", "title": "版本与字段名、网络格式一致" }
            }
          ]
        }
      },
      "automationDetails": { "id": "x402-doctor/scan-manifest" },
      "results": [
        {
          "ruleId": "X402-004",
          "ruleIndex": 0,
          "level": "error",
          "message": { "text": "[GET /v1/broken] 版本与字段名、网络格式一致：x402 v2 字段名或网络格式不一致（选项 0）" },
          "locations": [
            {
              "physicalLocation": {
                "artifactLocation": { "uri": "file:///tmp/x402-demo-service.yaml" },
                "region": { "startLine": 1 }
              }
            }
          ],
          "properties": {
            "endpointIndex": 1,
            "endpointMethod": "GET",
            "endpointPath": "/v1/broken",
            "endpointUrl": "http://127.0.0.1:4031/v1/broken",
            "httpStatus": 402,
            "title": "版本与字段名、网络格式一致",
            "status": "fail",
            "evidence": { "version": 2, "options": [ "…" ] }
          },
          "partialFingerprints": { "x402Doctor/v1": "0x…" }
        }
      ],
      "artifacts": [{ "location": { "uri": "file:///tmp/x402-demo-service.yaml" } }]
    }
  ]
}
```

（以上为片段示意，`evidence` 与指纹已截断；该运行共 8 条 results：7 条 `error` + 1 条 `warning`，`driver.rules` 含 `X402-004`..`X402-011`。）

**GitHub code scanning 集成示例（未在本仓库托管 runner 上实际执行上传）：**

```yaml
permissions:
  contents: read
  security-events: write        # 上传 SARIF 到 code scanning 需要该权限

steps:
  - uses: actions/checkout@v4
  - uses: oven-sh/setup-bun@v2
    with:
      bun-version: '1.4.5'
  - name: Scan manifest (SARIF)
    run: |
      set +e
      bun src/cli.ts scan-manifest services/my-service/service.yaml --format sarif > x402-doctor.sarif
      code=$?
      set -e
      # 0 = clean/warn, 1 = rule failures or endpoint errors (SARIF still valid), 2 = usage/manifest error
      test "$code" -eq 0 -o "$code" -eq 1
  - uses: github/codeql-action/upload-sarif@v3
    if: always()
    with:
      sarif_file: x402-doctor.sarif
      category: x402-doctor
```

- 在 CI 中请传入**仓库相对路径**的 manifest，这样 `artifactLocation.uri` 为仓库相对路径，GitHub code scanning 才能在对应文件上展示告警（当前实现统一指向 manifest 的 `region.startLine: 1`，并通过 `properties.endpointPath` 标识具体端点；`verify-manifest --format sarif` 相同）。绝对路径会输出为 `file:///...`。
- `verify-manifest` 需要目标服务可达，适合在部署后或预发环境运行：`bun src/cli.ts verify-manifest services/my-service/service.yaml --format sarif --out x402-verify.sarif`（退出码 1 表示存在 `LIVE-*` fail，SARIF 仍已写出；退出码 2 无 SARIF）。同样可直接交给 `upload-sarif`（`category: x402-verify`），本仓库未在托管 runner 上实际执行上传。
- 退出码 `2`（用法/manifest 无效）不会产生 SARIF，需在调用 `upload-sarif` 前自行判断。
- `facilitator --format sarif` 的 `automationDetails.id` 为 `x402-doctor/facilitator`（详见 §6.10）：`driver.rules` 始终 7 条 `FAC-001`..`FAC-007`（`FAC-007` 仅 warn → `defaultConfiguration.level = "warning"` 且 `properties.warnOnly: true`，其余 `error`；`properties = { group: "facilitator", when: "get-supported", title }`）；`results[]` 只输出 `warn`/`fail`（`fail → error`、`warn → warning`），`message.text` 为中文标题 + 说明 + 证据摘要，`artifactLocation.uri = toSarifUri(report.target.supportedUrl)`（探测的 `/supported` URL）且 `region.startLine: 1`，`properties` 含 `ruleId`/`title`/`status`/`httpStatus`/`targetUrl`/`evidence`，`partialFingerprints["x402Doctor/v1"]` 只哈希 `{ ruleId, status }`；有结果时 `artifacts` 列出该 URI。`--out <file>` 三格式通用。
- `chain-check --format sarif` 的 `automationDetails.id` 为 `x402-doctor/chain-check`（详见 §6.11）：`driver.rules` 始终 10 条 `CHAIN-001`..`CHAIN-010`（仅 `CHAIN-007` 为 warn-only → 默认 `warning`；`CHAIN-004`/`CHAIN-009` 可 fail 也可 warn → 默认 `error`，result 级别按 finding 状态映射；其余默认 `error`；`properties = { group: "chain", when: "read-only-rpc", title }`）；`results[]` 只输出非 pass finding，多 RPC 时非 pass 的 `CHAIN-010` 也作为 result 输出并在 `properties.crossCheck` 携带 `{ rpcCount, comparedFields, discrepancies, verdict }`；`artifactLocation.uri = toSarifUri(report.target.rpcUrl)`（主 RPC URL）且 `region.startLine: 1`，`properties` 含 `ruleId`/`title`/`status`/`network`/`label`/`chainId`/`asset`/`rpcUrl`/`evidence`，`partialFingerprints["x402Doctor/v1"]` 只哈希 `{ ruleId, status }`；有结果时 `artifacts` 列出主 RPC URI。`--out <file>` 三格式通用。`facilitator`/`chain-check` 的 `--format sarif` 运营错误同样是 stdout `{ "error": { "code", "message" } }`（exit 2，无 SARIF 日志），用法错误走 stderr（exit 2）。
- 退出码 `2`（用法/manifest 无效/运营错误）不会产生 SARIF，需在调用 `upload-sarif` 前自行判断。`facilitator`/`chain-check` 是联网只读命令，在 CI 中使用时请自行决定是否放到部署后/预发 workflow。
- **诚实声明**：本仓库 `.github/workflows/x402-doctor.yml` 目前只运行 `bun test` 与 `check-manifest`/`check-catalog examples`（以及手动触发的单端点 `scan`，另有 `binary`/`docker` job）；上面的 `upload-sarif` 步骤是文档示例，**尚未在本仓库的 GitHub 托管 runner 上实际运行验证**。SARIF 的本地结构/字段已由 `tests/scan-manifest.test.ts`、`tests/check-catalog.test.ts`、`tests/verify-manifest-sarif.test.ts` 与 `tests/facilitator-chain-sarif.test.ts` 离线断言。

### 6.14 `verify-manifest <service.yaml>`（manifest 声明 vs 实际 402 challenge 核验，2026-12-26 新增；2026-12-27 增加 `--format sarif` / `--out`）

```bash
bun src/cli.ts verify-manifest service.yaml
bun src/cli.ts verify-manifest service.yaml --format json --timeout 5000
bun src/cli.ts verify-manifest service.yaml --base-url http://127.0.0.1:4020   # 本地 mock / 预发覆盖
bun src/cli.ts verify-manifest service.yaml --base-url http://127.0.0.1:4020 --fail-on-warn
bun src/cli.ts verify-manifest service.yaml --format sarif --out x402-verify.sarif  # CI / GitHub code scanning
```

**行为与设计（已由 `tests/verify-manifest.test.ts` 42 tests 与 `tests/verify-manifest-sarif.test.ts` 18 tests 固定）：**

- **先校验 manifest**：复用 `parseManifestFile` 与 `check-manifest` 的同一套 schema 校验。缺失/不可读 → `FILE_READ_FAILED`；schema 不通过 → `MANIFEST_INVALID`；`draft` 且无 `base_url` 且未给 `--base-url` → `MANIFEST_NO_BASE_URL`；`--base-url` 非 http/https 或带 query/hash → `INVALID_BASE_URL`；`--timeout` 不是 1–600000 的整数 → 用法错误；`--out <file>` 写入失败 → `OUTPUT_WRITE_FAILED`。以上均为 CLI 级错误，退出码 **2**；`--format json|sarif` 时结构化错误 `{ "error": { "code", "message" } }` 写到 stdout（用法错误仍写 stderr）。
- **URL 规划（复用 `scan-manifest`）**：直接调用 `src/scan-manifest.ts` 的 `planEndpointTargets` / `buildEndpointUrl`（`--base-url` 用其导出的 `normalizeBaseUrlOverride` 校验归一化）：`base_url`（或覆盖地址，去除末尾 `/`）+ `endpoint.path`；`{name}` / `:name` 只从 `example_request.query` 的字符串/有限数字/布尔值（空串视为缺失）取值并百分号编码，取用后不再作为 query；其余原始类型 query 按原顺序作为 URL 查询参数；任一占位符无法解析时端点标记 `status: "skipped"`、`url: null`、`skipReason: { code: "UNRESOLVED_PATH_PLACEHOLDER", message, placeholders }`，**不发出任何请求**。`endpoint.method` 来自 manifest（GET/POST/PUT/PATCH/DELETE），不发送请求 body。
- **请求（复用 `scanUrl` 的未支付路径）**：对每个可扫描端点调用一次 `scanUrl({ url, method, timeoutMs, config, fetchImpl })`：只发送 `Accept` / `User-Agent`；**不带任何支付凭证**（无 `PAYMENT-SIGNATURE` / `X-Payment` / `Authorization` / `Cookie`），不生成支付，不发送 `example_request.headers` 与 `example_request.body`（可能含敏感值，故有意忽略）；`redirect: "manual"`；每端点独立 `AbortController` 超时（`--timeout`，默认 8000 ms）；body 读取上限 128 KiB（截断时 `bodyTruncated: true`）；challenge 解析复用 `parseHttpChallenge`（v2 `PAYMENT-REQUIRED` 头权威，或 v1/v2 JSON body）。不调用 `/verify` `/settle`、不访问 facilitator 或 RPC。内部固定并发 4（`mapWithConcurrency`），`endpoints[]` 顺序始终与 manifest 一致。
- **检查（稳定 ID `LIVE-001`..`LIVE-005`，独立于 `X402-*` 协议规则，`rules` 目录仍为 21 条；完整表格见 §7.3）**：
  - `LIVE-001` — HTTP 402 且 challenge 可解析 → pass；网络错误/超时（`FETCH_FAILED` / `BODY_READ_FAILED`）、非 402（`NON_402_STATUS`）、402 但无法解析（`CHALLENGE_UNPARSEABLE`）→ fail，且端点 `status: "error"`、`error: { code, message }`，`LIVE-002..005` 不再评估（列入 `notEvaluated`）。端点错误不中断其他端点；非 402 但响应中带有可解析 challenge 时同样 fail（证据标出 `challengeParseable: true`）。
  - `LIVE-002` — 取解析后网络等于 manifest `network` 的 accepts 选项（`matchedOptions`）：manifest `pay_to` 必须为合法地址且与每个匹配选项的 `payTo` 大小写不敏感相等 → pass；任一不相等/非法 → fail（`PAY_TO_MISMATCH` / `INVALID_PAY_TO`）；**没有匹配网络选项**时 → warn（`NO_NETWORK_MATCH`，无法确认；真正的失败由 `LIVE-003` 报告）。
  - `LIVE-003` — 至少一个 accepts 选项的 `network` 经 `resolveChain` 解析（v2 仅接受精确 `eip155:2366` / `eip155:2368`；v1 短名经 `config.v1Aliases`，大小写不敏感）后等于 manifest `network` → pass；否则 fail（`NETWORK_MISMATCH`，消息与证据列出 challenge 实际网络及解析结果，未解析到 Kite 网络的短名标注「未解析到 Kite 网络」）。
  - `LIVE-004` — 对**每个**匹配网络的 accepts 选项：`amount`（v2 `amount` / v1 `maxAmountRequired`）必须是合法非负整数字符串（`^(0|[1-9][0-9]*)$`；JSON number、小数、前导零、缺失等视为非法 → `INVALID_AMOUNT`），用 `config.chains[manifest.network].decimals` 与 `formatUnits` 换算为十进制字符串（如 `1000000000000000` / 18 decimals → `"0.001"`），与 manifest `price_usd` 各自去掉小数尾零后**精确字符串比较**（无浮点误差；`"0.100000"` 与 `"0.1"` 相等；更高精度如 `"0.001000000000000001"` 不等于 `"0.001"`）。全部匹配选项一致 → pass；任一不一致 → fail（`PRICE_MISMATCH` / `INVALID_AMOUNT`，消息列出 manifest 数值与每个不一致选项的换算结果）；没有匹配网络选项 → warn（`NO_NETWORK_MATCH`，无法确认）。
  - `LIVE-005`（仅提示，warn-only）— 未使用 `--base-url` 时 pass（`MANIFEST_BASE_URL_USED`，按 `manifest.base_url` 请求）；`--base-url` 与 `manifest.base_url` 归一化后相同（忽略末尾 `/` 与大小写）时 pass（`BASE_URL_OVERRIDE_SAME_AS_MANIFEST`）；否则 warn（`BASE_URL_OVERRIDDEN`，或 manifest 为 draft 无 `base_url` 时 `MANIFEST_BASE_URL_MISSING`），说明本次请求被覆盖到覆盖地址、**未校验 manifest 声明的 `base_url` 本身是否可达或指向同一服务**。本地 mock 演示都使用 `--base-url`，因此这类运行会带 1 条 `LIVE-005` warn，`--fail-on-warn` 时退出码为 1（默认仍为 0）。
  - `LIVE-002..005` 仅在 `LIVE-001` pass 时评估；`LIVE-001` 失败或端点 `skipped` 时相应未评估项写入顶层 `notEvaluated[]`（`{ id, endpointIndex, endpoint, reason }`）。
- **端点状态**：`verified` = 收到 HTTP 402 且 challenge 可解析、已执行 `LIVE-002..005` 比对（即使比对有 fail）；`error` = 网络/超时/读取失败、非 402 或 challenge 无法解析（必有 `LIVE-001` fail 与 `error`）；`skipped` = URL 规划阶段跳过（无 findings、不计入 pass/warn/fail）。`endpoint.summary = { pass, warn, fail, total, verdict: "pass"|"warn"|"fail"|"skipped" }`。
- **汇总与退出码**：`summary = { endpointsTotal, verified, skipped, errors, pass, warn, fail, verdict: "pass"|"fail" }`；`pass`/`warn`/`fail` 是全部端点 findings 计数（skipped 端点不贡献）；`verdict = "fail"` 当且仅当 `fail > 0 || errors > 0`（warn 不使 verdict 为 fail）。退出码：`0` 无 fail（warn 允许；`--fail-on-warn` 且 `summary.warn > 0` 时为 `1`）；`1` 任一 LIVE fail（含端点错误）；`2` 用法/文件/manifest/配置/base-url 错误。`skipped` 端点与 `scan-manifest` 一致不单独使退出码非零（如需强制全部端点可验证，请检查 `summary.skipped === 0`）；`notEvaluated` 非空本身也不阻断。
- **JSON 报告结构**：`reportVersion: 1`、`tool`、`target: { manifestFile, name, baseUrl, network, payTo, overrideBaseUrl? }`（`baseUrl` 为 manifest 声明的 `base_url`，draft 无则为 `null`；`overrideBaseUrl` 仅在给出 `--base-url` 时出现，为归一化后的覆盖地址；实际请求 base = `overrideBaseUrl ?? baseUrl`）、`scope: { liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false }`、`options: { timeoutMs, concurrency: 4 }`、`endpoints[]`（`index`/`method`/`path`/`url`/`status`/`skipReason`/`httpStatus`/`challengeVersion`/`findings[]`/`summary`/`error`）、`skipped[]`（`index`/`method`/`path`/`skipReason`）、`summary`、`notEvaluated[]`。报告不含时间戳或随机数，相同响应下重复运行逐字节一致。`challengeVersion` 为解析到的 challenge 版本（1 或 2；无可解析 challenge 时为 `null`）。
- **`--out <file>`**：`--format human|json|sarif` 三种格式均支持；指定后报告写入 `<file>`、**stdout 为空**（写入内容与不带 `--out` 时的 stdout 逐字节相同，末尾含换行；SARIF 为格式化 JSON）；写失败（目录不存在、无权限等）→ `OUTPUT_WRITE_FAILED`，退出码 `2`（`--format json|sarif` 时错误写到 stdout，human 写 stderr）；退出码语义不因 `--out` 改变（例如不一致 manifest + `--format sarif --out` 仍写文件并退出 `1`）。
- **`--format sarif`（SARIF 2.1.0，2026-12-27 新增）**：由 `src/sarif.ts` 的 `buildVerifyManifestSarif` 生成，与 `scan-manifest`/`check-catalog` 共用顶层结构、driver 元数据、`toSarifUri` 与指纹实现；完整映射规则见 §6.13 最后一条 bullet 与 §7.3。要点：`automationDetails.id = "x402-doctor/verify-manifest"`；`driver.rules` **始终**为 `LIVE-001`..`LIVE-005` 5 条（`LIVE-005` 默认 `warning` 且 `properties.warnOnly: true`，其余默认 `error`）；`results` 只包含非 `pass` 的 LIVE finding（`skipped` 端点不产生 result），`fail → "error"`、`warn → "warning"`，端点级错误以 `LIVE-001` error result 输出（`properties.error`）；`artifactLocation.uri` 指向 manifest（相对路径规范化/百分号编码，绝对路径为 `file:///...`，`region.startLine: 1`）；`partialFingerprints["x402Doctor/v1"]` 基于 `ruleId + method + manifest path + status + evidence.reason`。退出码与 human/JSON 完全一致：无 fail → `0`（`--fail-on-warn` 且存在 warn → `1`）；任一 LIVE fail（含端点错误）→ `1`；CLI/文件/manifest/配置/覆盖地址/输出写入错误 → `2`（此时 stdout 为 `{ "error": { "code", "message" } }`，不是 SARIF 日志）。`verify-manifest` 不运行 21 条 `X402-*` 协议规则，SARIF 中也不会出现 `X402-*`、`X402-NET`、`MF-*` 或 `CATALOG-*` 规则；`LIVE-*` 仍不出现在 `rules` 命令目录中。

**本地 mock 真实运行输出（2026-12-26；`bun src/cli.ts mock --port 4032` + 下述虚构 manifest + `--base-url http://127.0.0.1:4032`，仅 `127.0.0.1`，不涉及外网或真实服务）：**

演示 manifest（`/tmp/x402-verify-demo/service.yaml`，虚构、未注册未部署）：`status: testnet`、`base_url: https://mock.example.com`、`network: eip155:2368`、`pay_to: "0xf3717C91c424BbCF7AE96E0A105253E985c616de"`，端点 `GET /v1/weather`（`example_request.query.city: demo`，`price_usd: "0.001"`）与 `GET /v1/weather-v1`（`price_usd: "0.001"`）。

```text
$ bun src/cli.ts verify-manifest /tmp/x402-verify-demo/service.yaml --base-url http://127.0.0.1:4032
x402-doctor v0.1.0 — service.yaml 声明 vs 实际 402 challenge 核验

Manifest  : /tmp/x402-verify-demo/service.yaml · local-mock-verify-demo · eip155:2368
pay_to    : 0xf3717C91c424BbCF7AE96E0A105253E985c616de
Base URL  : https://mock.example.com
覆盖地址  : http://127.0.0.1:4032（--base-url 覆盖，用于本次请求）
            （未校验 manifest 声明的 base_url 是否可达或指向同一服务；见 LIVE-005）
请求范围  : 未支付 HTTP 请求（不带支付凭证）· timeout=8000ms · concurrency=4
结论      : PASS — 2 verified / 0 skipped / 0 error · 8 pass / 2 warn / 0 fail

范围说明  : 仅对 manifest 端点发送显式 live 只读未支付请求并比对 402 challenge；不发送支付凭证、不调用 /verify /settle、不签名、不广播交易，也不代表链上结算。

端点结果
--------
[1] GET http://127.0.0.1:4032/v1/weather?city=demo → HTTP 402 · x402 v2 · WARN (4 pass / 1 warn / 0 fail)
      [PASS] LIVE-001  端点返回可解析的 402 challenge
             未支付请求返回 HTTP 402，challenge 解析成功（x402 v2 · 来源 header · 1 个 accepts 选项）
             证据: {"reason":"OK","expectedStatus":402,"httpStatus":402,"challengeParseable":true,"headerPresent":true,"challengeSource":"header","x402Version":2,"optionCount":1,"decodeErrors":[],"bodyBytesRead":40,"bodyTruncated":false,"request":{"method":"GET","url":"http://127.0.0.1:4032/v1/weather?city=demo"}}
      [PASS] LIVE-002  manifest pay_to 与 challenge payTo 一致
             manifest pay_to 0xf3717C91c424BbCF7AE96E0A105253E985c616de 与 challenge 匹配网络选项（0）的 payTo 一致（大小写不敏感）
             证据: {"reason":"PAY_TO_MATCH","manifestPayTo":"0xf3717C91c424BbCF7AE96E0A105253E985c616de","manifestNetwork":"eip155:2368","matchedOptionIndexes":[0],"matchedCount":1,"mismatchedCount":0,"options":[{"index":0,"payTo":"0xf3717C91c424BbCF7AE96E0A105253E985c616de","validAddress":true,"matches":true}]}
      [PASS] LIVE-003  manifest network 与 challenge network 一致
             challenge 中 1 个 accepts 选项的网络解析为 eip155:2368，与 manifest network 一致（选项：0）
             证据: {"reason":"NETWORK_MATCH","manifestNetwork":"eip155:2368","x402Version":2,"optionCount":1,"matchedOptionIndexes":[0],"matchedCount":1,"options":[{"index":0,"network":"eip155:2368","resolvedNetwork":"eip155:2368"}]}
      [PASS] LIVE-004  endpoint price_usd 与 challenge amount 一致
             manifest price_usd 0.001 与 challenge 匹配网络选项的金额一致（1000000000000000 / 10^18 = 0.001）
             证据: {"reason":"PRICE_MATCH","manifestPriceUsd":"0.001","normalizedManifestPriceUsd":"0.001","manifestNetwork":"eip155:2368","decimals":18,"amountField":"amount","matchedOptionIndexes":[0],"matchedCount":1,"mismatchedCount":0,"options":[{"index":0,"amountField":"amount","amount":"1000000000000000","validAmount":true,"chainAmount":"0.001","normalizedChainAmount":…
      [WARN] LIVE-005  请求目标与 manifest base_url 一致（仅提示）
             本次请求被 --base-url 覆盖到 http://127.0.0.1:4032（manifest.base_url 为 https://mock.example.com）；未校验 manifest.base_url 本身是否可达或指向同一服务
             证据: {"reason":"BASE_URL_OVERRIDDEN","baseUrlSource":"override","manifestBaseUrl":"https://mock.example.com","effectiveBaseUrl":"http://127.0.0.1:4032","overrideApplied":true,"manifestBaseUrlRequested":false}
[2] GET http://127.0.0.1:4032/v1/weather-v1 → HTTP 402 · x402 v1 · WARN (4 pass / 1 warn / 0 fail)
      ...（LIVE-001 source=body、headerPresent=false；LIVE-003 网络 kite-testnet→eip155:2368）
      [PASS] LIVE-004  endpoint price_usd 与 challenge amount 一致
             manifest price_usd 0.001 与 challenge 匹配网络选项的金额一致（1000000000000000 / 10^18 = 0.001）
             证据: {"reason":"PRICE_MATCH","manifestPriceUsd":"0.001","normalizedManifestPriceUsd":"0.001","manifestNetwork":"eip155:2368","decimals":18,"amountField":"maxAmountRequired","matchedOptionIndexes":[0],"matchedCount":1,"mismatchedCount":0,"options":[{"index":0,"amountField":"maxAmountRequired","amount":"1000000000000000","validAmount":true,"chainAmount":"0.001","normalizedChainAmount":…
      [WARN] LIVE-005  请求目标与 manifest base_url 一致（仅提示）
             ...

汇总      : endpointsTotal=2 verified=2 skipped=0 errors=0 pass=8 warn=2 fail=0 verdict=pass
```

退出码 `0`（无 fail；两条 `LIVE-005` warn 来自 `--base-url` 覆盖；加 `--fail-on-warn` 时退出码为 `1`）。同一 manifest 未加 `--base-url`（直接请求 `manifest.base_url`）时 `LIVE-005` 为 pass，warn 为 0。`--format json` 对同一运行的片段（第 2 个端点与各 `evidence` 已省略；完整输出由上述本地命令真实产生）：

```json
{
  "reportVersion": 1,
  "tool": { "name": "x402-doctor", "version": "0.1.0" },
  "target": {
    "manifestFile": "/tmp/x402-verify-demo/service.yaml",
    "name": "local-mock-verify-demo",
    "baseUrl": "https://mock.example.com",
    "network": "eip155:2368",
    "payTo": "0xf3717C91c424BbCF7AE96E0A105253E985c616de",
    "overrideBaseUrl": "http://127.0.0.1:4032"
  },
  "scope": { "liveNetworkRequests": true, "unpaidRequestsOnly": true, "paymentsSent": false, "onChainSettlementVerified": false },
  "options": { "timeoutMs": 8000, "concurrency": 4 },
  "endpoints": [
    {
      "index": 0, "method": "GET", "path": "/v1/weather", "url": "http://127.0.0.1:4032/v1/weather?city=demo",
      "status": "verified", "skipReason": null, "httpStatus": 402, "challengeVersion": 2,
      "findings": [
        { "id": "LIVE-001", "title": "端点返回可解析的 402 challenge", "status": "pass", "message": "…", "evidence": {} },
        { "id": "LIVE-002", "title": "manifest pay_to 与 challenge payTo 一致", "status": "pass", "message": "…", "evidence": {} },
        { "id": "LIVE-003", "title": "manifest network 与 challenge network 一致", "status": "pass", "message": "…", "evidence": {} },
        { "id": "LIVE-004", "title": "endpoint price_usd 与 challenge amount 一致", "status": "pass", "message": "…", "evidence": {} },
        { "id": "LIVE-005", "title": "请求目标与 manifest base_url 一致（仅提示）", "status": "warn", "message": "本次请求被 --base-url 覆盖到 …", "evidence": {} }
      ],
      "summary": { "pass": 4, "warn": 1, "fail": 0, "total": 5, "verdict": "warn" },
      "error": null
    }
  ],
  "skipped": [],
  "summary": { "endpointsTotal": 2, "verified": 2, "skipped": 0, "errors": 0, "pass": 8, "warn": 2, "fail": 0, "verdict": "pass" },
  "notEvaluated": []
}
```

**不一致演示（同一本地 mock、`/tmp/x402-verify-demo/mismatch.yaml`，虚构）：** manifest `pay_to` 改为 `0x1111…1111`、`/v1/weather` 的 `price_usd` 改为 `"0.002"`，并加入 `/v1/missing`（mock 返回 404）与 `/v1/cities/{city}`（无 query 替换值）。运行 `bun src/cli.ts verify-manifest /tmp/x402-verify-demo/mismatch.yaml --base-url http://127.0.0.1:4032 --format json` → 退出码 `1`；`summary = { endpointsTotal: 3, verified: 1, skipped: 1, errors: 1, pass: 2, warn: 1, fail: 3, verdict: "fail" }`：

- 端点 0（`/v1/weather`）：`status: "verified"`、`httpStatus: 402`、`challengeVersion: 2`、`summary = { pass: 2, warn: 1, fail: 2, total: 5, verdict: "fail" }`；`LIVE-002` fail（`PAY_TO_MISMATCH`，消息列出 manifest 的 `0x1111…1111` 与 challenge 的 `0xf371…16de`）、`LIVE-003` pass、`LIVE-004` fail（`PRICE_MISMATCH`，manifest `0.002` vs 实际 `0.001`，`options[0].chainAmount = "0.001"`）、`LIVE-005` warn。
- 端点 1（`/v1/missing`）：`status: "error"`、`httpStatus: 404`、`challengeVersion: null`、`error = { code: "NON_402_STATUS", message: "unpaid request returned HTTP 404 (expected 402)" }`、findings 仅 `[LIVE-001 fail]`、`summary = { pass: 0, warn: 0, fail: 1, total: 1, verdict: "fail" }`。
- 端点 2（`/v1/cities/{city}`）：`status: "skipped"`、`url: null`、`skipReason.code = "UNRESOLVED_PATH_PLACEHOLDER"`、`placeholders: ["{city}"]`、无 findings、未发请求。
- `skipped[]` 含端点 2；`notEvaluated[]` 含端点 1 的 `LIVE-002..005`（原因「LIVE-001 未通过（NON_402_STATUS），未比对 challenge 字段」）与端点 2 的 `LIVE-001..005`（原因「端点已跳过（UNRESOLVED_PATH_PLACEHOLDER），未发出请求」），共 9 条。

network 不一致（manifest 改为 `status: live` + `network: eip155:2366`，对 testnet mock 运行）→ `LIVE-003` fail（`NETWORK_MISMATCH`，消息 `challenge 中没有与 manifest network eip155:2366 匹配的 accepts 选项（challenge 网络：eip155:2368）`），`LIVE-002` / `LIVE-004` 均为 warn（`NO_NETWORK_MATCH`，「无法确认」），summary `{ pass: 1, warn: 3, fail: 1, verdict: "fail" }`，退出码 `1`。

**SARIF / `--out` 本地 mock 真实运行（2026-12-27；`bun src/cli.ts mock --port 4038` + 下述两个虚构 manifest + `--base-url http://127.0.0.1:4038`，仅 `127.0.0.1`）：**

- `service.yaml`（2 个匹配端点 `GET /v1/weather`（`query.city=demo`）与 `GET /v1/weather-v1`，`price_usd: "0.001"`，其余同前）：`verify-manifest service.yaml --base-url http://127.0.0.1:4038 --format sarif` → 退出码 `0`；`runs[0].automationDetails.id = "x402-doctor/verify-manifest"`，`driver.rules` 为 `LIVE-001:error`、`LIVE-002:error`、`LIVE-003:error`、`LIVE-004:error`、`LIVE-005:warning`；`results` 仅 2 条 `LIVE-005` warning（`ruleIndex: 4`，每条对应一个端点，`[GET /v1/weather]` / `[GET /v1/weather-v1]`），8 条 pass finding 不输出；加 `--fail-on-warn` 退出码 `1`（仍输出完整 SARIF）。
- `mismatch.yaml`（`pay_to` 改为 `0x1111…1111`、`/v1/weather` `price_usd: "0.002"`，新增 `/v1/missing`（mock 404）与 `/v1/cities/{city}`（无替换值））：`--format sarif` → 退出码 `1`；`results` 为 4 条（按端点/finding 顺序）：

  | ruleId | level | ruleIndex | endpointPath | httpStatus | properties.reason | 说明（message.text 摘要） |
  |---|---|---|---|---|---|---|
  | `LIVE-002` | `error` | 1 | `/v1/weather` | 402 | `PAY_TO_MISMATCH` | manifest `pay_to 0x1111…` 与 challenge 选项 0 的 `0xf371…16de` 不一致 |
  | `LIVE-004` | `error` | 3 | `/v1/weather` | 402 | `PRICE_MISMATCH` | manifest `price_usd 0.002` vs 实际 `0.001`（`amount 1000000000000000 / 10^18`） |
  | `LIVE-005` | `warning` | 4 | `/v1/weather` | 402 | `BASE_URL_OVERRIDDEN` | `--base-url` 覆盖到 `http://127.0.0.1:4038` |
  | `LIVE-001` | `error` | 0 | `/v1/missing` | 404 | `NON_402_STATUS` | 未支付请求返回 HTTP 404（期望 402），`properties.error = { code: "NON_402_STATUS", message: "unpaid request returned HTTP 404 (expected 402)" }` |

  `/v1/cities/{city}`（`skipped`）不产生 result；`LIVE-001`/`LIVE-003` 的 pass 不输出。`mismatch.yaml --format sarif --out mismatch-out.sarif`：退出码 `1`、stdout 为空（0 字节），写出的文件与不带 `--out` 的 stdout 逐字节相同（`cmp` 一致）。在临时目录内以相对路径 `mismatch.yaml` 运行时，`artifactLocation.uri` 为 `"mismatch.yaml"`（绝对路径运行时为 `file:///…/mismatch.yaml`）。
- 坏 manifest（`schema: 2` 单行文件）：`--format sarif` → 退出码 `2`，stdout 为 `{ "error": { "code": "MANIFEST_INVALID", "message": "manifest … is invalid: 11 error(s) (MF-REQUIRED@$.name, …)" } }`（不是 SARIF 日志），stderr 为空。
- `matching.sarif` 片段（由上述真实输出整理；`uri` 以相对路径 `service.yaml` 表示，`rules` 仅展示最后两条且 `fullDescription` 省略为 `…`，`evidence` 完整）：

```json
{
  "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
  "version": "2.1.0",
  "runs": [
    {
      "tool": { "driver": { "name": "x402-doctor", "version": "0.1.0", "informationUri": "https://github.com/Zymonody7/x402-doctor",
        "rules": [
          { "id": "LIVE-004", "name": "LIVE-004", "shortDescription": { "text": "endpoint price_usd 与 challenge amount 一致" }, "fullDescription": { "text": "…" }, "helpUri": "https://github.com/Zymonody7/x402-doctor/blob/main/README.md", "defaultConfiguration": { "level": "error" }, "properties": { "group": "live", "when": "unpaid-probe", "title": "endpoint price_usd 与 challenge amount 一致" } },
          { "id": "LIVE-005", "name": "LIVE-005", "shortDescription": { "text": "请求目标与 manifest base_url 一致（仅提示）" }, "fullDescription": { "text": "…" }, "helpUri": "https://github.com/Zymonody7/x402-doctor/blob/main/README.md", "defaultConfiguration": { "level": "warning" }, "properties": { "group": "live", "when": "unpaid-probe", "title": "请求目标与 manifest base_url 一致（仅提示）", "warnOnly": true } }
        ] } },
      "automationDetails": { "id": "x402-doctor/verify-manifest" },
      "results": [
        {
          "ruleId": "LIVE-005",
          "ruleIndex": 4,
          "level": "warning",
          "message": { "text": "[GET /v1/weather] 请求目标与 manifest base_url 一致（仅提示）：本次请求被 --base-url 覆盖到 http://127.0.0.1:4038（manifest.base_url 为 https://mock.example.com）；未校验 manifest.base_url 本身是否可达或指向同一服务" },
          "locations": [ { "physicalLocation": { "artifactLocation": { "uri": "service.yaml" }, "region": { "startLine": 1 } } } ],
          "properties": {
            "endpointIndex": 0, "endpointMethod": "GET", "endpointPath": "/v1/weather", "endpointUrl": "http://127.0.0.1:4038/v1/weather?city=demo",
            "httpStatus": 402, "title": "请求目标与 manifest base_url 一致（仅提示）", "status": "warn", "reason": "BASE_URL_OVERRIDDEN",
            "evidence": { "reason": "BASE_URL_OVERRIDDEN", "baseUrlSource": "override", "manifestBaseUrl": "https://mock.example.com", "effectiveBaseUrl": "http://127.0.0.1:4038", "overrideApplied": true, "manifestBaseUrlRequested": false }
          },
          "partialFingerprints": { "x402Doctor/v1": "0xfdf31b4567d45ed8c2e2c285b6e076f9" }
        }
      ],
      "artifacts": [ { "location": { "uri": "service.yaml" } } ]
    }
  ]
}
```

（上例 `uri` 按相对路径 `service.yaml` 展示；`mismatch.sarif` 的 `LIVE-004` result 指纹为 `0x59beab873411fc005c6775ce0343255a`，只由 `ruleId + method + manifest path + status + evidence.reason` 决定，与 `--base-url` 端口/消息无关；其余 3 条见上表与 `tests/verify-manifest-sarif.test.ts`。）

### 6.15 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 没有失败规则（警告默认不导致非零；加 `--fail-on-warn` 后警告也返回 1；`chain-check` 的 warn、`scan-manifest` 的 skipped 与 `verify-manifest` 的 skipped / warn-only `no-fail` 不阻断；`check-catalog` 的 warning 默认不阻断）；或 `check-catalog --baseline <file> --fail-on-new` 时没有新增阻断项（无 new error；若同时 `--fail-on-warn` 也无 new warning）；或 `scan-manifest --baseline <file> --fail-on-new` 时没有新增阻断项（`newFails === 0 && newErrors === 0`；若同时 `--fail-on-warn` 也要求 `newWarns === 0`）——即使仍有未修复的旧问题 |
| `1` | 至少一条规则 fail（`scan`、`scan-manifest`、`facilitator`、`chain-check` 或 `verify-manifest` 的任一 `LIVE-*` fail）；或 `scan-manifest` 存在端点级 `error`（如 `FETCH_FAILED`/超时）；或 `scan-manifest --baseline --fail-on-new` 存在新增 fail finding / 新增端点 error（或配合 `--fail-on-warn` 的新增 warn finding）；或 `verify-manifest` 存在端点级 `error`（网络失败/超时、非 402、challenge 无法解析，均同时带 `LIVE-001` fail）；或 `check-manifest` 校验失败；或 `check-catalog` 任一 manifest 失败 / 目录级 error（如重复 `name`） / `--fail-on-warn` 且存在 warning / `--baseline --fail-on-new` 且存在 new error（或配合 `--fail-on-warn` 的 new warning）；或 Action 脚本扫描失败 |
| `2` | 用法/配置/网络/文件/目录/支付生成错误（doctor 未能完成检查；`chain-check` 的 `INVALID_RPC_URL`、`FETCH_FAILED` 也属此类；`scan-manifest` 与 `verify-manifest` 的 `FILE_READ_FAILED`、`MANIFEST_INVALID`、`MANIFEST_NO_BASE_URL`、`INVALID_BASE_URL`、`INVALID_OPTIONS`、`OUTPUT_WRITE_FAILED` 亦同；`scan-manifest` 与 `check-catalog` 的基线读取/校验错误 `BASELINE_READ_FAILED`、`BASELINE_INVALID` 亦同；`check-catalog` 的 `DIRECTORY_NOT_FOUND`、`NOT_A_DIRECTORY`、`DIRECTORY_READ_FAILED`、`CATALOG_EMPTY`、`FILE_READ_FAILED`、`OUTPUT_WRITE_FAILED` 亦同；`--fail-on-new` 不带 `--baseline` 为用法错误退出码 2）；`--format json|sarif` 时输出 `{ "error": { "code", "message" } }` |

> 对于 `scan`，**只有初始未支付请求失败**（连接失败/超时）会以退出码 2 结束；如果支付回放请求失败，会体现在报告里（`paidProbe.fetchError`，`X402-016/017` fail），退出码为 1。对于 `chain-check`，网络错误/超时以退出码 2 结束；RPC 可达但 HTTP 非 200、非法 JSON 或 JSON-RPC error 属于报告内的 `CHAIN-001` fail（退出码 1）。多 RPC（重复 `--rpc`）时，**主 RPC**（第一个 `--rpc`）的传输/操作错误仍为退出码 2；**次级 RPC** 的网络错误/超时/JSON-RPC error 只记录在 `crossCheck.rpcs[].error` 并使 `CHAIN-010` fail → 退出码 1，不会中止检查；任一 `--rpc` URL 非法则退出码 2（`INVALID_RPC_URL`）。`CHAIN-009` 读取 EIP-1967 实现槽遇到 RPC/HTTP 错误为 warn（不阻断，退出码 0），而槽值畸形或实现地址无代码为 fail（退出码 1）；`CHAIN-008` 的 RPC 错误/畸形结果/空 `0x` 均为 fail（退出码 1）。对于 `scan-manifest`，CLI/文件/manifest/参数错误退出码 2；单个端点的网络失败/超时只使该端点成为 `error`，其余端点继续扫描，整批 verdict 为 `fail`、退出码 1。对于 `verify-manifest`，CLI/文件/manifest/配置/base-url 参数错误退出码 2；网络失败/超时、非 402、challenge 无法解析记为该端点 `status: "error"` + `LIVE-001` fail，其余端点继续，整批 verdict `fail`、退出码 1；`LIVE-002/004` 的 warn（无法确认）或 `LIVE-005` 的覆盖提示不阻断，除非 `--fail-on-warn`；`skipped` 端点不阻断。对于 `check-catalog`：不带 `--baseline` 或带 `--baseline` 但**不带** `--fail-on-new` 时使用全量语义（`verdict=fail` 或 `--fail-on-warn` 且存在任一 warning → 1）；带 `--baseline --fail-on-new` 时只看 `comparison.newErrors`（以及 `--fail-on-warn` 时的 `comparison.newWarnings`），旧 issue 不阻断，且报告中的 `summary.verdict` 不改写。

---

## 7. 规则清单（稳定 ID）

| ID | 检查 | Fail | Warn |
|---|---|---|---|
| `X402-001` | 402 响应包含可解析的 x402 challenge | base64/UTF-8/JSON/根对象/accepts 结构错误；header 与 body 同时存在有效 challenge 但不一致 | — |
| `X402-002` | 未支付请求返回 HTTP 402 | 状态码不是 402 | — |
| `X402-003` | `x402Version` 受支持 | 缺失、非数字或不是 1/2（解码失败时不评估） | — |
| `X402-004` | 版本与字段名、网络格式一致 | v2 缺 `amount` / 含 `maxAmountRequired` / network 非 `eip155:<id>`；v1 缺 `maxAmountRequired` / 含 `amount` / network 非小写短名 | — |
| `X402-005` | `network` 解析到 Kite 链 | 不能解析到 `eip155:2366` / `eip155:2368` 或已配置的 v1 别名 | — |
| `X402-006` | `asset` 合法且匹配 Kite 资产表 | 非地址 / 零地址 / 与解析到的 Kite 链资产不匹配 | 网络未知但地址格式合法（无法核对资产表） |
| `X402-007` | `amount` 为正整数且在合理范围 | 非正整数字符串（0、负数、小数、前导零、JSON number、缺失）或 ≥ 2²⁵⁶ | 超过配置阈值（默认 10,000 整代币） |
| `X402-008` | `payTo` 合法非零且不是 `asset` 合约 | 非法地址 / 零地址 / `payTo == asset` | — |
| `X402-009` | `maxTimeoutSeconds` 为 1–300 的整数 | 缺失、非整数、字符串、越界 | — |
| `X402-010` | `extra.name` / `extra.version` 存在且非空 | `extra` 非对象或任一字段非非空字符串 | — |
| `X402-011` | EIP-712 域匹配 Kite 资产 | 可解析网络时 name/version 不匹配、asset 不匹配、或 domain separator 不一致 | 网络未知（无法推断域） |
| `X402-012` | 多个 `accepts` 选项不冲突 | 相同 `(scheme, resolved network, asset)` 的选项在 amount/payTo/maxTimeout/extra 上不同 | 完全重复的选项 |
| `X402-013` | `scheme` 兼容 Kite Passport（`exact`） | 不在 `supportedSchemes`（默认 `["exact"]`） | — |
| `X402-014` | 地址使用合法 EIP-55 校验和格式 | —（从不 fail） | 混合大小写地址不符合 EIP-55；全小写/全大写视为未校验但可接受 |
| `X402-015` | Challenge 不含凭证或秘密材料 | 递归发现 `authorization`、`signature`、`privateKey`、`secret`、`apiKey`、`password`、`x-payment` 等敏感键名 | — |
| `X402-016` | 支付凭证未在响应中回显（需支付回放；v2 `PAYMENT-SIGNATURE` / v1 `X-Payment`） | 响应头/body 包含凭证、签名或 nonce；或回放请求失败 | —（未回放不评估） |
| `X402-017` | 支付回放返回 200 且 `PAYMENT-RESPONSE` / v1 `X-PAYMENT-RESPONSE` 结构有效（需支付回放） | 非 200、缺对应 header（v2 用 `PAYMENT-RESPONSE`，v1 用 `X-PAYMENT-RESPONSE`）、base64/JSON 解码失败、`success/settled` 非 true、transaction/txHash 非 32 字节 hex、network 缺失或不匹配（v1 短网络名先经 `v1Aliases` 归一化为 CAIP-2）、回放请求失败 | —（未回放不评估） |
| `X402-018` | 402 响应 `Cache-Control` 禁止共享缓存 challenge（启发式卫生建议，非官方规范） | —（从不 fail） | 缺失/空白；含 `public`（包括与 `no-store/no-cache/private` 冲突）；仅 `max-age`/`s-maxage` 且无保护性指令；无 `no-store`/`no-cache`/`private` 任何一项 |
| `X402-019` | 带 ACAO 的 402 响应通过 `Expose-Headers` 暴露 `PAYMENT-REQUIRED`（启发式卫生建议，非官方规范） | —（从不 fail） | 存在 `Access-Control-Allow-Origin` 时：`Access-Control-Expose-Headers` 缺失/为空、未包含 `PAYMENT-REQUIRED`（大小写不敏感、逗号分隔），或仅含 `*` 通配 |
| `X402-020` | 付费成功 2xx 响应的 `Cache-Control` 禁止共享缓存付费内容（需支付回放；启发式卫生建议，非官方规范） | —（从不 fail） | 付费回放拿到 2xx 且未检测到凭证回显时：`Cache-Control` 缺失/空白；含 `public`（包括与 `no-store/no-cache/private` 冲突）；仅 `max-age`/`s-maxage` 且无保护性指令；无 `no-store`/`no-cache`/`private` 任何一项。未支付回放、回放失败/非 2xx、回显、header 不可用时列入 `notEvaluated` |
| `X402-021` | 带 ACAO 的付费成功 2xx 响应通过 `Expose-Headers` 暴露支付响应头（v2 `PAYMENT-RESPONSE`，v1 `X-PAYMENT-RESPONSE`；需支付回放；启发式卫生建议，非官方规范） | —（从不 fail） | 付费回放拿到 2xx、未回显且存在 `Access-Control-Allow-Origin` 时：`Access-Control-Expose-Headers` 缺失/为空、未显式包含对应版本头（大小写不敏感、逗号分隔），或仅含 `*` 通配。无 ACAO 列入 `notEvaluated` |

**规则引擎细节：**

- `X402-011` 用真实 Keccak 计算 `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)` 的 domain separator，其中 `chainId` 来自解析到的 Kite 网络，`verifyingContract` 明确取 `asset`（代币合约），**绝不取 `payTo`**。证据里同时给出期望/挑战域与 separator。
- `X402-014` 的校验和判断使用 EIP-55（Keccak-256），不是 SHA3-256。
- 每条规则聚合所有 `accepts` 选项：任一 fail → fail；否则任一 warn → warn；否则 pass。`evidence.options[]` 保留逐项明细。
- 无法评估的规则出现在报告的 `notEvaluated[]` 中并带原因；`summary` 只统计实际评估的规则。
- **`X402-016/017` 的 v1 适配**：扫描器按 challenge/凭证版本选择回放头（v2 `PAYMENT-SIGNATURE`，v1 `X-Payment`）与结算响应头（v2 `PAYMENT-RESPONSE`，v1 `X-PAYMENT-RESPONSE`）；v1 凭证里的短网络名在 `expectedNetwork` 证据中经 `v1Aliases` 归一化为 CAIP-2（如 `kite-testnet` → `eip155:2368`），用于与结算响应里的 `network` 比对。v1 回放若只返回 v2 `PAYMENT-RESPONSE` 而缺少 `X-PAYMENT-RESPONSE`，`X402-017` 记为 fail。`X402-021` 沿用同一版本约定：v2 响应要求 `Access-Control-Expose-Headers` 显式包含 `PAYMENT-RESPONSE`，v1 响应要求显式包含 `X-PAYMENT-RESPONSE`（只在 v1 响应暴露 `PAYMENT-RESPONSE` 不算通过，因为浏览器需要读取的是实际返回的 `X-PAYMENT-RESPONSE`）。
- **`X402-018`（402 缓存卫生，仅 warn）**：输入是首次未支付响应的 `cache-control` 原始值（`RuleContext.responseHeaders.cacheControl`）。指令按逗号分隔、大小写不敏感解析，支持 `name=value` 与带引号的值（如 `no-cache="Set-Cookie"`）。判定：含 `no-store`、`no-cache` 或 `private` 且**不含** `public` → `pass`（`no-store` 最佳；保护性指令优先于同时出现的 `max-age`，例如 `private, max-age=0` pass）；缺失/空白 → warn（`MISSING_CACHE_CONTROL`）；同时含 `public` 与保护性指令 → warn（`PUBLIC_CONFLICT`，缓存语义矛盾）；仅 `public` → warn（`PUBLIC_CACHEABLE`）；仅 `max-age`/`s-maxage` 且无保护性指令 → warn（`MAX_AGE_WITHOUT_PROTECTION`）；其他无保护性指令 → warn（`NO_PROTECTIVE_DIRECTIVE`）。证据包含 `cacheControl` 原值、解析后的 `directives`、各指令布尔标记、`reason` 与 `guidance`。非 402 响应或 header 不可用时该规则不评估。**这是启发式建议，不是 x402 官方规范要求，也从不 fail。**
- **`X402-019`（CORS 暴露头卫生，仅 warn）**：仅当 402 响应带非空 `Access-Control-Allow-Origin` 时评估（`RuleContext.responseHeaders.accessControlAllowOrigin`）；没有 ACAO（或状态不是 402 / header 不可用）时评估器返回 `null`，由扫描器列入 `notEvaluated` 并写原因（mock 的 broken 卖方与未设 ACAO 的服务即如此）。`Access-Control-Expose-Headers` 按逗号分隔、大小写不敏感解析：显式包含 `payment-required` → `pass`（`PAYMENT_REQUIRED_EXPOSED`，即使同时含 `*`）；只含 `*` → warn（`WILDCARD_ONLY`）——**设计上不接受裸 `*` 通配**，因为带凭证的跨域请求中 `*` 不作为通配符生效，无法保证 `PAYMENT-REQUIRED` 可读，建议显式列出；缺失/为空 → warn（`MISSING_EXPOSE_HEADERS`）；有其他 token 但无 `PAYMENT-REQUIRED` → warn（`PAYMENT_REQUIRED_NOT_EXPOSED`）。证据包含 `accessControlAllowOrigin`、`accessControlExposeHeaders` 原值、`exposedHeaders`、`paymentRequiredExposed`、`wildcardPresent`、`wildcardAccepted: false`、`reason` 与 `guidance`。**这是面向浏览器端 payer/调试工具的启发式建议，不是 x402 官方规范要求，也从不 fail。**
- **`X402-020`（付费成功响应缓存卫生，仅 warn）**：输入是付费回放响应的 `cache-control` 原始值（`RuleContext.paidProbe.responseHeaders.cacheControl`）。仅当支付回放实际执行、无 `fetchError`、HTTP 状态为 2xx、未检测到凭证回显（`X402-016` 未 fail）且已读取非敏感响应头时评估；否则评估器返回 `null`，扫描器在 `notEvaluated` 中写明具体原因（需要支付回放 / 支付回放请求失败 / HTTP 非 2xx / 检测到凭证回显 / 未能读取响应头）。判定逻辑与 `X402-018` 复用同一 `assessCacheControl()`：含 `no-store`/`no-cache`/`private` 且不含 `public` → pass（`PROTECTED`）；其余情况（`MISSING_CACHE_CONTROL`、`PUBLIC_CONFLICT`、`PUBLIC_CACHEABLE`、`MAX_AGE_WITHOUT_PROTECTION`、`NO_PROTECTIVE_DIRECTIVE`）→ warn。证据包含 `cacheControl` 原值、`directives`、各指令布尔标记、`reason`、`guidance` 与 `responseStatus`。**启发式建议，不是 x402 官方规范，也从不 fail。**
- **`X402-021`（付费成功响应 CORS 暴露头卫生，仅 warn）**：在与 `X402-020` 相同的成功付费回放条件下评估，且仅当付费 2xx 响应带非空 `Access-Control-Allow-Origin` 时适用（无 ACAO 时评估器返回 `null`，扫描器列为 `notEvaluated` 并说明未带 ACAO）。要求的头名由版本决定：v2 为 `PAYMENT-RESPONSE`，v1 为 `X-PAYMENT-RESPONSE`（取自 `paidProbe.paymentResponseHeaderName`，缺失时按 `headerName === 'X-Payment'` 推断）。`Access-Control-Expose-Headers` 按逗号分隔、大小写不敏感解析：显式包含对应头名 → pass（`PAYMENT_RESPONSE_EXPOSED`，即使同时含 `*`）；只含 `*` → warn（`WILDCARD_ONLY`，与 `X402-019` 策略一致，裸 `*` 不视为满足）；缺失/为空 → warn（`MISSING_EXPOSE_HEADERS`）；有其他 token 但未包含对应头名 → warn（`PAYMENT_RESPONSE_NOT_EXPOSED`）。证据包含 `accessControlAllowOrigin`、`accessControlExposeHeaders` 原值、`exposedHeaders`、`requiredExposedHeader`、`paymentResponseExposed`、`wildcardPresent`、`wildcardAccepted: false`、`responseStatus`、`reason` 与 `guidance`。**启发式建议，不是 x402 官方规范，也从不 fail。**
- 扫描器分别从首次未支付响应与付费回放响应提取 `cache-control`、`access-control-allow-origin`、`access-control-expose-headers` 三个非敏感头：前者进入 `RuleContext.responseHeaders`（供 `X402-018/019`），后者进入 `PaidProbeObservation.responseHeaders`（供 `X402-020/021`）并镜像到报告 `paidProbe.responseHeaders`（请求失败时为 `null`）。`Set-Cookie`、`Authorization` 等其他响应头不进入规则上下文、证据或报告；报告 JSON 中不会出现凭证值或 `Set-Cookie`。直接调用 `evaluateRules` 且未提供 `responseHeaders`（或旧版 `paidProbe` 未带 `responseHeaders`）时，对应规则不被评估（不产生 finding）。

### 7.1 CHAIN 规则（`chain-check` 只读链上核验）

| ID | 检查 | Fail 条件 | Warn 条件 |
|---|---|---|---|
| `CHAIN-001` | RPC 可达且 `eth_chainId` 返回合法 JSON-RPC 2.0 结果 | HTTP 非 200、非法 JSON、非对象、`jsonrpc !== "2.0"`、`id` 不匹配、缺 `result`、JSON-RPC error 对象、body 被截断、`result` 非合法十六进制 quantity | — |
| `CHAIN-002` | `eth_chainId` 与配置的 Kite chainId 一致 | 返回 chainId 与配置（2368 / 2366）不同 | — |
| `CHAIN-003` | token `name()` 与配置的 EIP-712 `name` 一致 | 调用失败（HTTP/JSON-RPC/截断/非法 JSON）、ABI 解码失败、字符串不匹配 | — |
| `CHAIN-004` | token `version()` 与配置的 EIP-712 `version` 一致 | 调用失败（HTTP/非法 JSON/截断/非法 JSON-RPC）、ABI 解码失败、字符串不匹配 | JSON-RPC 错误（如 `execution reverted`）或返回空 `0x`（合约未暴露 `version()`） |
| `CHAIN-005` | token `decimals()` 与配置 `decimals` 一致 | 调用失败、ABI 解码失败、返回值 > 255（超出 uint8）、数值不匹配 | — |
| `CHAIN-006` | 链上 `DOMAIN_SEPARATOR()` 与本地 EIP-712 计算一致 | 调用失败、返回值不是 32 字节、与本地期望值（name/version/chainId/verifyingContract=asset）不一致 | — |
| `CHAIN-007` | token `symbol()` 与配置 `symbol` 一致（仅提示） | —（从不 fail） | 调用失败、空 `0x`、ABI 解码失败、字符串不匹配 |
| `CHAIN-008` | 资产地址存在合约代码（`eth_getCode`） | 返回 `0x`/空；JSON-RPC error、HTTP 非 200、非法 JSON、截断或畸形 hex 结果 | — |
| `CHAIN-009` | EIP-1967 代理实现槽与实现代码（`eth_getStorageAt` + 条件 `eth_getCode(implementation)`） | 槽值畸形（非 32 字节 hex / 高 12 字节非零）；槽非零但实现地址 `eth_getCode` 返回 `0x`、调用失败或畸形 | 零槽 → pass（非代理/未设置）；`eth_getStorageAt` JSON-RPC error / HTTP 非 200 / 非法 JSON / 截断（无法检测代理；节点可能不支持） |
| `CHAIN-010` | 多 RPC 交叉验证（仅当提供 ≥2 个 RPC 时评估）：各 RPC 返回的 `chainId` / `name` / `version`（可用时）/ `decimals` / `symbol` / `domainSeparator` / `assetHasCode` / `assetCodeHash` / `proxy.isEip1967Proxy` / `proxy.implementation` 一致 | 任一已比较字段取值不一致（`discrepancies` 列出字段与各 RPC 的值）；或任一 RPC（含次级 RPC）单 RPC 核验 `ok=false`（传输/操作错误或自身有 fail，`failedRpcs` 记录原因） | —（仅 pass/fail）；仅给 0 或 1 个 RPC 时不评估，列入 `notEvaluated`（「仅提供一个 RPC，未执行交叉验证」），`crossCheck: null` |

- `CHAIN-001` fail 时不下发任何后续 RPC，`CHAIN-002`..`CHAIN-009` 列入 `notEvaluated[]`；`CHAIN-002` fail（chainId 不匹配）时仍继续评估 token 合约字段与代码/代理检查，便于定位问题。单 RPC 时 `CHAIN-010` 追加在 `notEvaluated[]` 末尾；多 RPC 时 `CHAIN-010` 作为最后一条 finding 追加，主 RPC 的 `CHAIN-001` fail 不会阻止次级 RPC 继续检查与交叉验证（此时主 RPC `ok=false`，`CHAIN-010` fail）。
- `CHAIN-010` 的 `version` 是可选比较项：只有 ≥2 个 RPC 返回非 null version 时才出现在 `comparedFields` 中；`version()` revert/空返回（warn）不产生 discrepancy。`domainSeparator`、`assetCodeHash`、`proxy.implementation` 按小写比较；只有 `chainId !== null` 的 RPC 参与字段比较。次级 RPC 不可达/超时/JSON-RPC error 记为 `CHAIN-010` fail（无法确认一致性），但**不会**使 CLI 以退出码 2 结束；只有主 RPC 的传输/操作错误才是 `FETCH_FAILED`/退出码 2。
- `CHAIN-009` 零槽（全零 32 字节）→ pass，`onChain.proxy.isEip1967Proxy=false`、`implementation=null`，不再发 `eth_getCode(implementation)`；非零左填充地址（取低 20 字节，输出小写 `0x` + 40 hex）→ 记录 `onChain.proxy.implementation` 并对实现地址发 1 次 `eth_getCode`：非空 → pass，`0x`/失败/畸形 → fail。`eth_getStorageAt` 自身 RPC 失败记为 warn，`onChain.proxy` 字段保持 `null`。
- `CHAIN-008`/`CHAIN-009` 的代码证据只包含 `codeBytes`、前 32 字节 `codePrefix` 与 `codePrefixTruncated` 标记，不嵌入完整字节码。
- 报告的 `scope` 固定为 `{ "liveReadOnly": true, "mutationsPerformed": false, "onChainSettlementVerified": false, "transactionsBroadcast": false }`；`rpc.chainId` / `rpc.tokenCalls[]` / `rpc.contractCalls[]` 记录每次请求的 `httpStatus`、`bodyBytesRead`、`bodyTruncated` 与错误；`onChain.assetHasCode` / `onChain.assetCodeBytes` / `onChain.assetCodeHash` 与 `onChain.proxy = { isEip1967Proxy, implementation, implementationHasCode, implementationCodeBytes }` 汇总代码与代理信息。多 RPC 时的 `crossCheck` 只含各 RPC 的摘要值、字段名、不一致项与 verdict，不嵌入任何完整字节码。
- 真实 Kite RPC 运行结果（2026-12-21）：testnet `CHAIN-004` warn（`version()` revert），其余 pass（`CHAIN-008` 5193 字节、`CHAIN-009` 零槽非代理）→ 8 pass / 1 warn / 0 fail；mainnet 全部 pass（`CHAIN-008` 1798 字节、`CHAIN-009` 零槽非代理）→ 9 pass / 0 warn / 0 fail（见 §6.11 与 `docs/VERIFICATION.md` §2.7）。

### 7.2 SARIF 合成规则与目录校验规则

- `--format sarif` 为 `scan-manifest` 额外定义一个不在 21 条协议规则内的合成规则 `X402-NET`（`properties.synthetic: true`），用于端点级请求失败（网络错误/超时/读取失败）。它在 SARIF 中映射为 `level: "error"`，不计入 `X402-001`..`X402-021` 的编号或 `rules` 目录；JSON 报告中对应端点的 `status: "error"` 与 `error: { code, message }`。带 `--baseline` 时 `X402-NET` result 同样获得 `baselineState: "new" | "unchanged"`，fixed 的端点错误记录在 `runs[0].properties["x402Doctor/baseline"].fixed[]`（不输出为 result）。
- `check-catalog` 的 manifest 校验错误使用 `src/manifest.ts` 既有码 `MF-PARSE`、`MF-TYPE`、`MF-REQUIRED`、`MF-VALUE`、`MF-CONDITIONAL`、`MF-UNKNOWN-KEY`（均为 `group: "manifest"`、默认级别 `error`）；目录级使用 `CATALOG-DUPLICATE-NAME`（`severity: "error"`，默认级别 `error`）与 `CATALOG-NAME-PATH-MISMATCH`（`severity: "warning"`，默认级别 `warning`，`properties.heuristic: true`；本项目启发式约定，不是官方 schema 要求）。这些码同样**不是** X402 协议规则，不出现在 `rules` 目录与 `X402-001`..`X402-021` 编号中。

### 7.3 LIVE 规则（`verify-manifest` 声明 vs 实际 402 challenge）

| ID | 检查 | Pass | Warn | Fail |
|---|---|---|---|---|
| `LIVE-001` | 端点返回可解析的 402 challenge | HTTP 402 且 challenge 解析成功（v2 `PAYMENT-REQUIRED` 头或 v1/v2 JSON body） | — | 网络错误/超时/读取失败（`REQUEST_FAILED`）；非 402（`NON_402_STATUS`，即使响应含可解析 challenge）；HTTP 402 但无法解析（`CHALLENGE_UNPARSEABLE`）。fail 时端点 `status: "error"`，`LIVE-002..005` 不评估 |
| `LIVE-002` | manifest `pay_to` 与 challenge `payTo` 一致 | 每个匹配 manifest 网络的 accepts 选项 `payTo` 为合法地址且大小写不敏感等于 manifest `pay_to` | 没有匹配 manifest 网络的 accepts 选项（`NO_NETWORK_MATCH`，无法确认；由 `LIVE-003` fail） | 任一匹配选项 `payTo` 不相等（`PAY_TO_MISMATCH`）或不是合法 0x 地址（`INVALID_PAY_TO`） |
| `LIVE-003` | manifest `network` 与 challenge `network` 一致 | 至少一个 accepts 选项的 `network` 解析到 manifest `network`（v2 精确 CAIP-2；v1 短名经 `config.v1Aliases`，大小写不敏感） | — | 没有选项解析到 manifest `network`（`NETWORK_MISMATCH`） |
| `LIVE-004` | endpoint `price_usd` 与 challenge `amount` 一致 | 每个匹配网络选项的 `amount` / `10^decimals`（`config.chains[manifest.network].decimals`）与 `price_usd` 十进制精确相等（去尾零） | 没有匹配 manifest 网络的 accepts 选项（`NO_NETWORK_MATCH`，无法确认） | 任一匹配选项金额不相等（`PRICE_MISMATCH`）或 `amount` 不是合法非负整数字符串（`INVALID_AMOUNT`，含 JSON number、小数、前导零、缺失） |
| `LIVE-005` | 请求目标与 manifest `base_url` 一致（仅提示，warn-only） | 未使用 `--base-url`（按 `manifest.base_url` 请求），或覆盖值与 `manifest.base_url` 归一化后相同 | `--base-url` 覆盖到不同目标（`BASE_URL_OVERRIDDEN`），或 draft manifest 无 `base_url` 仅用覆盖地址（`MANIFEST_BASE_URL_MISSING`）；未校验 manifest 声明的 `base_url` 本身 | —（从不 fail） |

- `LIVE-*` 是 `src/verify-manifest.ts`（`LIVE_RULE_DEFINITIONS` / `evaluateLiveChecks`）中独立维护的检查，**不是** x402/Kite 官方规范，也不占用 `X402-001`..`X402-021` 编号；`rules` 命令目录不包含它们，其他命令的 SARIF 规则目录也不包含它们。唯一的例外是 `verify-manifest --format sarif`：`src/sarif.ts` 的 `LIVE_SARIF_RULES` 从 `LIVE_RULE_DEFINITIONS` 1:1 派生 `driver.rules`（始终 5 条；`LIVE-005` 为 `warning` 且 `warnOnly: true`，其余为 `error`；`properties.group = "live"`、`when = "unpaid-probe"`），result 只输出非 pass finding（`fail → error`、`warn → warning`；端点错误为 `LIVE-001` error）。它们是本项目对「manifest 声明 vs 实际部署 402 challenge 一致性」的设计语义，依据等级与限制见 `docs/VERIFICATION.md` §2.12。
- 多 accepts 语义：只比较**解析后网络等于 manifest `network`** 的选项；其他网络的选项即使 `payTo`/价格不同也不影响结果。`LIVE-002` 与 `LIVE-004` 要求**所有**匹配选项都一致才 pass，任一不一致即 fail 并在消息/证据逐项列出。
- 金额比较不做浮点运算：`amount` 必须匹配 `^(0|[1-9][0-9]*)$`（非负整数字符串），用仓库的 `formatUnits` 转十进制后与 `price_usd` 各自去掉小数尾零再比较（`"0.100000" == "0.1"`；`"0.001000000000000001" != "0.001"`）。
- `LIVE-001` 未通过的端点只有这一条 finding；未执行的检查列入顶层 `notEvaluated[]`（端点 `error`：`LIVE-002..005`；端点 `skipped`：`LIVE-001..005`）。
- 端点状态：`verified`（已取得可解析 402 challenge 并完成比对，即使比对有 fail）/ `error`（请求失败、非 402、无法解析）/ `skipped`（未解析占位符，未发请求）。`skipped` 端点不贡献 pass/warn/fail，也不单独使 verdict/退出码失败。

---

## 8. 本地 mock 生态

`bun src/cli.ts mock` 启动**单个 localhost HTTP 服务**（默认 `127.0.0.1:4020`），也导出 `startMockServer()` 供测试以端口 `0` 启动：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/supported`, `/v2/supported` | GET | 返回 x402 v2 风格 `kinds`（`exact` × `eip155:2366/2368`）、`extensions`、`signers`，附 `mock: true` |
| `/verify`, `/v2/verify` | POST | 接收 `{ x402Version, paymentPayload, paymentRequirements }`；v2 走 `verifyExactEvmPayment`，v1 载荷（`x402Version: 1`、短网络名）走 `verifyExactEvmPaymentV1` 适配（`paymentRequirements` 须为 v2 等价字段：CAIP-2 `network` + `amount`）；真实恢复 EIP-712 签名并校验时间窗和重放；返回 `{ isValid, invalidReason?, payer?, network?, mock: true }` |
| `/settle`, `/v2/settle` | POST | 同样校验（v2 与 v1 适配）；成功后记录 nonce 已使用，返回 `{ success: true, transaction, network, payer, mock: true, simulated: true, note }`；重放返回 `{ success: false, errorReason: "nonce_already_used" }` |
| `/v1/weather` | 任意 | 合规 v2 卖方：无凭证返回 402 + `PAYMENT-REQUIRED` + `Cache-Control: no-store` + `Access-Control-Allow-Origin: *` + `Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE`（`X402-018/019` pass）；有凭证时 verify → 上游 → 仅当上游成功才 settle → 200 + `PAYMENT-RESPONSE`，且 200 响应同样带 `Cache-Control: no-store`、ACAO `*`、`Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE`（`X402-020/021` pass）；转发上游前剥离所有客户端凭证头 |
| `/v1/weather-v1` | 任意 | 合规 **v1** 卖方：无 `X-Payment` 返回 402，body 为 x402 v1 JSON challenge（`x402Version: 1`、`maxAmountRequired`、短网络名由 `v1Aliases` 决定、`resource`/`description`/`mimeType`；无 `PAYMENT-REQUIRED` 头），响应头带 `Cache-Control: no-store`、ACAO `*` 与 `Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE`（`X402-018/019` pass）；带 `X-Payment`（base64 v1 载荷）时 verify（真实 EIP-712 验签/时间窗/重放）→ 上游（剥离 `X-Payment`）→ settle → 200 + `X-PAYMENT-RESPONSE`（base64 JSON，`mock: true`/`simulated: true`），200 响应同样带 `Cache-Control: no-store`、ACAO `*` 与 `Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE`（`X402-020/021` pass）；失败/重放返回 402 + v1 challenge body 与 `error`/`reason` |
| `/v1/leaky` | 任意 | 合规 challenge（带同样的缓存/CORS 卫生头，付费 200 响应也带合规头），但故意把凭证头转发给上游；上游把收到的头回显在 `debugEcho` 中，用于演示 `X402-016`；因回显，`X402-020/021` 列入 `notEvaluated` |
| `/v1/sloppy` | 任意 | 合规 challenge，但 402 与付费成功 200 响应都故意带 `Cache-Control: public, max-age=60`、`Access-Control-Allow-Origin: *` 且缺少 `Access-Control-Expose-Headers`；用于演示 `X402-018..021` warn（不 fail，`--fail-on-warn` 时才影响退出码） |
| `/v1/broken` | 任意 | 故意不合规 challenge：v2 版本却使用 `maxAmountRequired` / 短网络名 `base` / 零地址 asset / 非法 payTo / 900 秒 / 空 extra；响应带 `Cache-Control: no-store` 但无 ACAO（`X402-018` pass、`X402-019` notEvaluated；未执行支付回放时 `X402-020/021` 也不评估） |
| `/__mock/upstream` | 任意 | 合成上游，不调用真实天气 API；记录收到的头；如果收到了支付凭证，在 body 中回显（仅 leaky 路径会触发） |
| `/__mock/observations` | GET | 脱敏后的请求/调用日志：上游是否看到凭证头、facilitator 调用、交易 hash；**不包含凭证值** |
| `/__mock/reset` | POST | 清空观测、nonce、合成交易（对 v2 与 v1 状态同样生效；两者共用 `MockState`） |
| `/healthz` | GET | 免费健康检查 |

**验证逻辑（`src/facilitator.ts`）是真实的密码学校验，不是只查字段：**

1. `paymentRequirements`：`scheme: exact`、Kite 网络、内置资产、非零 `payTo`、正 `amount`、合法 `extra`。
2. v2：`paymentPayload.x402Version === 2`，`accepted` 与 `paymentRequirements` 一致。v1：`verifyExactEvmPaymentV1` 要求 `paymentPayload.x402Version === 1`，校验 `scheme` 为 `exact` 且短网络名经 `config.v1Aliases` 解析后等于 `paymentRequirements.network`（CAIP-2），然后把 v1 载荷适配为 v2 等价形状（`accepted` 取自 `paymentRequirements` 的 `asset`/`amount`/`payTo`/`extra`）并复用同一套后续校验；v2 载荷仍只走原 `verifyExactEvmPayment`。
3. `payload.signature` 为 65 字节签名；`authorization` 的 `to == payTo`、`value == amount`、`validAfter <= now < validBefore`、`nonce` 为 bytes32。
4. 用 `domain = { name: extra.name, version: extra.version, chainId, verifyingContract: asset }` 计算 EIP-712 摘要，恢复公钥并比较 `from`。
5. 检查 nonce 是否已结算；只有 `/settle` 成功后才写入已用 nonce 集合并生成合成交易 hash（`keccak256("x402-doctor-mock-settlement|...")`，不是链上交易）。

> v1 卖方 `/v1/weather-v1` 的 402 与付费 200 响应头显式列出 `PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE`：`PAYMENT-REQUIRED` 让 warn-only `X402-019`（只认 `PAYMENT-REQUIRED`）在 v1 路径上通过；付费 200 响应里 `X-PAYMENT-RESPONSE` 满足 `X402-021` 的 v1 要求（v1 实际使用 `X-PAYMENT-RESPONSE`，`X402-021` 在 v1 上只认它）。这是本地 mock 夹具设计，不代表官方 v1 CORS 规范。

---

## 9. 离线签名与支付夹具

- `src/test-keys.ts` 从公开字符串派生两个固定测试私钥；`TEST_PAYER_PRIVATE_KEY` 是公开可见的测试材料，对应地址 `0x4673c9bdC5EB6cA03EAf545d6791A90d1F02BCAd`；mock payee 地址为 `0xf3717C91c424BbCF7AE96E0A105253E985c616de`。**这些地址绝不能接收真实资金。**
- `src/crypto/secp256k1.ts`：纯 BigInt 实现 secp256k1 点运算、RFC 6979 确定性 ECDSA、low-S 规范化与公钥恢复；`src/crypto/keccak.ts` 为原版 Keccak-256（padding `0x01..0x80`）；`src/crypto/eip712.ts` 实现 domain separator 与 `TransferWithAuthorization` hashStruct。
- 已知向量测试：空串/`"abc"`/多 block Keccak、private key 1 的公开地址、EIP-712 Ether Mail domain separator、EIP-3009 typehash、签名恢复。
- `src/payment.ts` 暴露 `X402Signer` 接口（`address` + `signTypedData`），内置 `createTestSigner()` / `createPrivateKeySigner()`。生成时会校验恢复出的地址等于 `signer.address`，所以坏的注入 signer 会立即报错。
- 生成 v2 载荷形状：

  ```json
  {
    "x402Version": 2,
    "accepted": { "scheme": "exact", "network": "eip155:2368", "asset": "0x3812...", "amount": "1000000000000000", "payTo": "0xf371...", "maxTimeoutSeconds": 60, "extra": { "name": "pieUSD", "version": "1" } },
    "payload": {
      "signature": "0x...",
      "authorization": { "from": "0x4673...", "to": "0xf371...", "value": "1000000000000000", "validAfter": "0", "validBefore": "1700000060", "nonce": "0x..." }
    }
  }
  ```

  v1 生成形状为 `{ x402Version: 1, scheme, network, payload: { signature, authorization } }`，使用 `X-Payment` header；CLI 的 `scan` 对 v1 challenge 也使用 `X-Payment`，成功回放读取 `X-PAYMENT-RESPONSE`。本地 mock 的 `/v1/weather-v1` 已能完整消费该 v1 载荷并走通 `verify → 上游 → settle → 200 + X-PAYMENT-RESPONSE`（仍为本地模拟，未上链）。
- 生成的 JSON 经标准 base64 编码放入 header。`--generate-payment` 为每次扫描生成随机 nonce，避免与之前扫描发生重放冲突；库函数在固定输入（含可选 `nonce`）下是确定性的，便于测试。
- **没有 RPC、没有 wallet、没有广播、没有链上结算。** 签名与授权是本地测试夹具；请在真实部署前使用官方 SDK/Passport 流程做真实测试。

---

## 10. GitHub Action 与 CI

仓库根目录的 `action.yml` 是一个 composite Action，依赖 Bun 1.4.5（由 `oven-sh/setup-bun@v2` 安装）：

```yaml
- uses: actions/checkout@v4     # 只有使用 ./ 本地 action 时需要
- uses: Zymonody7/x402-doctor@v0.1.0  # 公开仓库：https://github.com/Zymonody7/x402-doctor
  id: doctor
  with:
    url: ${{ vars.X402_SELLER_URL }}
    format: json
    timeout: '8000'
    # payment: ${{ secrets.X402_TEST_PAYMENT }}     # 可选：回放已有测试凭证；按 secret 处理
    # generate-payment: 'true'                     # 可选：离线签名测试支付并回放（仅限同意接收测试请求的端点）
    # fail-on-warn: 'false'
    # config: .github/x402-doctor.json
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: x402-doctor-report
    path: ${{ runner.temp }}/x402-doctor-report.*
```

- Action 在规则失败时以退出码 `1` 失败（阻断 CI），运行错误退出码 `2`；`outputs.exit-code` 与 `outputs.report` 可用于后续步骤。
- `scripts/action-scan.sh` 可在本地直接运行（测试覆盖）：`ACTION_PATH=$PWD INPUT_URL=... INPUT_FORMAT=json GITHUB_OUTPUT=/tmp/out RUNNER_TEMP=/tmp bash scripts/action-scan.sh`。
- 仓库内示例 workflow：`.github/workflows/x402-doctor.yml`。它在 push / PR 时运行 `bun test`、`check-manifest examples/service.yaml` 与离线的 `check-catalog examples`（以及 `binary` / `docker` 分发 job）；`workflow_dispatch` 提供三个输入：`url`（可选，默认空）、`format`（`human` / `json`，默认 `human`）与 `live`（boolean，默认 `false`）。只有 `url` 非空时 `scan` job 才运行（`if: github.event_name == 'workflow_dispatch' && inputs.url != ''`），因此只填 `live=true` 时会跳过 `scan` 而不会失败；`live-readonly` job 仅在 `live=true` 时运行（见下一条）。（workflow 文件中另有注释形式的 `scan-manifest --format sarif` + `upload-sarif` 示例，未启用、未在托管 runner 上验证。）`verify-manifest` 需要目标服务可达，未加入 workflow；它由 `tests/verify-manifest.test.ts` 与 `tests/verify-manifest-sarif.test.ts` 在本地 mock 上离线覆盖（含 `--format sarif` / `--out`）。
- **说明**：仓库于 2026-12-18 发布到公开 GitHub 仓库 `Zymonody7/x402-doctor`；push 触发的 `tests` job 见 Actions 记录。2026-12-19 推送 `scan-manifest` / SARIF 改动后，`tests` job（run [50337301488](https://github.com/Zymonody7/x402-doctor/actions/runs/50337301488)）在 `ubuntu-latest` 通过：`bun test` 294 pass / 0 fail（13 files）+ `check-manifest examples/service.yaml` 通过；同日稍后推送 `X402-018/019` 头部卫生规则后，`tests` job（run [50502783037](https://github.com/Zymonody7/x402-doctor/actions/runs/50502783037)）再次通过：`bun test` 316 pass / 0 fail（14 files）+ `check-manifest examples/service.yaml` 通过；2026-12-20 推送 v1 mock 卖方流程后，`tests` job（run [50563334084](https://github.com/Zymonody7/x402-doctor/actions/runs/50563334084)）通过：`bun test` 342 pass / 0 fail（15 files，2121 expect() calls）+ `check-manifest examples/service.yaml` 通过；2026-12-21 推送 `chain-check` 合约代码/EIP-1967 代理检查（`192f81b`/`a68151b`/`ff9e5d8`）后，`tests` job（run [50713278662](https://github.com/Zymonody7/x402-doctor/actions/runs/50713278662)，headSha `ff9e5d8`）通过：`bun test` 360 pass / 0 fail（15 files，2343 expect() calls，5.44s）+ `check-manifest examples/service.yaml` 通过；2026-12-22 推送付费成功响应头卫生规则 `X402-020/021`（`2b19f62`/`07f864c`/`a59a166`）后，`tests` job（run [50999883578](https://github.com/Zymonody7/x402-doctor/actions/runs/50999883578)，headSha `a59a166`）通过：`bun test` 386 pass / 0 fail（16 files，2555 expect() calls，6.02s）+ `check-manifest examples/service.yaml` 通过；2026-12-23 推送 `check-catalog`（`d60f590`/`1c243ec`/`177b6b9`）后，`tests` job（run [51240179965](https://github.com/Zymonody7/x402-doctor/actions/runs/51240179965)，headSha `177b6b9`）通过：`bun test` 420 pass / 0 fail（17 files，2869 expect() calls，8.14s）+ `check-manifest examples/service.yaml` + 离线 `check-catalog examples`（1 pass / verdict pass）均通过；2026-12-24 推送 `chain-check` 多 RPC 交叉验证 `CHAIN-010`（`c8790a8`/`69a4ddf`/`8fba9bb`）后，`tests` job（run [51479141276](https://github.com/Zymonody7/x402-doctor/actions/runs/51479141276)，headSha `8fba9bb`）通过：`bun test` 447 pass / 0 fail（18 files，3119 expect() calls，6.66s）+ `check-manifest examples/service.yaml` + 离线 `check-catalog examples`（1 pass / verdict pass）均通过；2026-12-25 推送 `check-catalog` 基线对比 / 回归检测（`53a4b22`/`b8f9d5f`/`085b6ad`）后，`tests` job（run [51705446291](https://github.com/Zymonody7/x402-doctor/actions/runs/51705446291)，headSha `085b6ad`）通过：`bun test` 476 pass / 0 fail（19 files，3423 expect() calls，10.96s）+ `check-manifest examples/service.yaml` + 离线 `check-catalog examples`（1 pass / verdict pass）均通过；手动 `scan` job 按设计 skipped。2026-12-26 推送 `verify-manifest`（`e46581d`/`23be2e5`/`2ba94ef`）后，`tests` job（run [51875988907](https://github.com/Zymonody7/x402-doctor/actions/runs/51875988907)，headSha `2ba94ef`）通过：`bun test` 518 pass / 0 fail（20 files，4010 expect() calls，11.71s）+ `check-manifest examples/service.yaml` + 离线 `check-catalog examples`（1 pass / verdict pass）均通过；手动 `scan` job 按设计 skipped。2026-12-27 推送 `scan-manifest` 基线对比 / 回归门禁（`827db2a`/`2785768`/`8d60b68`）后，`tests` job（run [52033475428](https://github.com/Zymonody7/x402-doctor/actions/runs/52033475428)，headSha `8d60b68`）通过（job 24s）：`bun test` 550 pass / 0 fail（21 files，4423 expect() calls，18.01s，含新增 `tests/scan-manifest-baseline.test.ts` 32 tests）+ `check-manifest examples/service.yaml`（0 error / 0 warning）+ 离线 `check-catalog examples`（1 pass / verdict pass）均通过；手动 `scan` job 按设计 skipped（workflow 未在托管 runner 上单独执行 `scan-manifest --baseline` CLI 步骤，其离线测试在 `bun test` 中运行）。2026-12-27 推送 `verify-manifest --format sarif` / `--out`（`03427da`/`638f314`/`eb2f27f`）后，`tests` job（run [52087413822](https://github.com/Zymonody7/x402-doctor/actions/runs/52087413822)，headSha `eb2f27f`）通过（job 29s）：`bun test` 568 pass / 0 fail（22 files，4666 expect() calls，19.87s，含新增 `tests/verify-manifest-sarif.test.ts` 18 tests）+ `check-manifest examples/service.yaml`（0 error / 0 warning）+ 离线 `check-catalog examples`（1 pass / verdict pass）均通过；手动 `scan` job 按设计 skipped（workflow 未在托管 runner 上对真实服务执行 `verify-manifest --format sarif` / `--out`，也未执行 `upload-sarif`，其离线测试在 `bun test` 中运行）。手动 `workflow_dispatch` 的 `scan` job（使用 `./` 本地 Action 扫描真实 URL）尚未在托管 runner 上实际运行过；本地已用 `bash scripts/action-scan.sh` 对 mock 端点真实执行并断言退出码/报告（见 `tests/action.test.ts`）。
- **分发 job（2026-12-28 新增）**：workflow 在 `tests` 之外新增两个独立 job（均在 `ubuntu-latest` 运行）：
  - `binary`（Single-file binary build and smoke）：`bash scripts/build-binary.sh` → `dist/x402-doctor --version`、`rules --format json`（断言 21 条唯一规则）、`check-manifest examples/service.yaml`、`check-catalog examples`、`bash scripts/smoke-binary.sh`（quick + 本地 mock/scan e2e，仅 `127.0.0.1`），并上传 artifact `x402-doctor-linux-x64`（保留 7 天）。
  - `docker`（Docker image build and smoke）：`docker build -t x402-doctor:ci .`；`docker run --rm` 验证 `--version` / `rules --format json`（21 条）/ `check-manifest` / `check-catalog`（只读挂载 `examples/`）；在容器内启动 `mock`，再用 `--network host` 的另一个容器执行 `scan /v1/weather`（pass）与 `scan /v1/broken`（退出码 1）；最后 `if: always()` 清理 mock 容器。
  - **真实托管结果（run [52202166825](https://github.com/Zymonody7/x402-doctor/actions/runs/52202166825)，2026-12-28 01:25:56–01:26:25 UTC，headSha `ad02123b4a8ffa4892d1ff81b5f27a432736faad`，conclusion `success`）**：`Tests and manifest self-check` 成功（28s；`bun test` 576 pass / 0 fail / 4766 expect() calls / 23 files / 18.73s；`check-manifest examples/service.yaml` 与 `check-catalog examples` 通过）；`Single-file binary build and smoke` 成功（15s；linux/x64 二进制 105M / 109582512 bytes，`ELF 64-bit LSB executable, x86-64 ... dynamically linked ... not stripped`，`rules=21`，quick + e2e 冒烟全部通过，artifact zip 52082669 bytes）；`Docker image build and smoke` 成功（19s；ubuntu-26.04，`x402-doctor:ci` 195MB，`arch=amd64 os=linux user=nonroot:nonroot`，镜像内版本/规则/清单/目录校验与容器间 mock+scan 全部通过，`broken-exit=1`）；手动 `scan` job 按设计 skipped。
- **联网只读 job（`live-readonly`，2026-12-30 新增，仅手动触发、显式同意联网）**：
  - **触发方式**：只响应 `workflow_dispatch` 且 `inputs.live == true`（`if: github.event_name == 'workflow_dispatch' && inputs.live == true`）；push / PR 不运行，workflow 也没有 `schedule` 定时器。CLI 触发：`gh workflow run x402-doctor.yml -R Zymonody7/x402-doctor -f live=true`（只填 `live=true` 时 `url` 为空，`scan` job 按设计 skipped；如同时提供 `-f url=<seller>` 则 `scan` job 也一并运行）。
  - **内容**：checkout → `oven-sh/setup-bun@v2`（Bun `1.4.5`）→ `bash scripts/live-readonly.sh live-reports`，按顺序运行三条只读命令并把 JSON 报告写入 `live-reports/`：
    - `bun src/cli.ts facilitator --format json --out live-reports/facilitator.json`（默认 Pieverse facilitator `https://facilitator.pieverse.io/v2`，单次只读 `GET /supported`）
    - `bun src/cli.ts chain-check --network testnet --format json --out live-reports/chain-check-testnet.json`（只读 JSON-RPC，默认 `https://rpc-testnet.gokite.ai`）
    - `bun src/cli.ts chain-check --network mainnet --format json --out live-reports/chain-check-mainnet.json`（只读 JSON-RPC，默认 `https://rpc.gokite.ai`）
    - 随后 `actions/upload-artifact@v4`（`if: always()`）上传 artifact `live-readonly-reports`（路径 `live-reports/`，保留 7 天，`if-no-files-found: warn`）；`scripts/live-readonly.sh` 在日志中打印每条命令的真实退出码与从已写出的 JSON 报告读出的 verdict/计数/findings 摘要（不额外发网络请求，也不生成 SARIF）。
  - **退出码与失败语义**：脚本对三条命令都尝试执行（前一条失败不会跳过其余两条），不用 `|| true` 掩盖失败；任一命令退出非 0（1 = 规则 fail，2 = 运营错误如网络不可达/超时）时脚本以退出码 `1` 结束、`live-readonly` job 如实失败，但 `if: always()` 的 artifact 上传仍会上传已写出的报告。所有请求均为只读（1 次 `GET /supported`；每个网络最多 9 次只读 JSON-RPC：`eth_chainId`、5 次 `eth_call`、`eth_getCode`、`eth_getStorageAt`，实现槽非零时至多再 1 次 `eth_getCode`），不发送支付头/凭证，不调用 `/verify` 或 `/settle`，不签名、不广播交易。
  - **运行环境要求**：需要 GitHub 托管 runner 能出站访问 `facilitator.pieverse.io`、`rpc-testnet.gokite.ai` 与 `rpc.gokite.ai`；若 runner 无法访问某一主机，对应命令以 `FETCH_FAILED`（退出码 2）失败、job 结论为 failure，脚本仍会尝试其余命令并在日志中逐个记录退出码（真实托管结果见 `docs/VERIFICATION.md` §2.16）。
  - **本地复用**：`bash scripts/live-readonly.sh [out-dir]`（或 `bun run live:readonly`）默认写入 `<repo>/live-reports/`（已加入 `.gitignore`），`--help` 打印用法；`tests/live-workflow.test.ts` 用 fake `bun` 离线覆盖脚本编排与退出码（不发网络请求）。
  - **真实结果（2026-12-30）**：本地三条命令均 exit 0（facilitator 7 pass / 0 warn / 0 fail；testnet 8 pass / 1 warn / 0 fail，`CHAIN-004` 为 `version()` revert；mainnet 9 pass / 0 warn / 0 fail）。推送后的 push CI run [52651217932](https://github.com/Zymonody7/x402-doctor/actions/runs/52651217932)（headSha `adb2ea90bc771a18c61b09af50e662d7ec0283b5`，2026-12-30 01:03:42–01:04:29 UTC，`success`）中 `tests`（613 pass / 0 fail，25 files，5289 expect() calls，16.27s）、`binary`（105M，13s）、`docker` 均成功，`live-readonly` 与 `scan` 按设计 skipped。随后 `gh workflow run x402-doctor.yml -R Zymonody7/x402-doctor -f live=true` 触发的 run [52651398414](https://github.com/Zymonody7/x402-doctor/actions/runs/52651398414)（headSha 同上，01:04:55–01:05:46 UTC，`success`）中 `Live read-only checks (manual dispatch, opt-in)` **成功（9s）**：`facilitator` exit 0（`verdict=pass pass=7 warn=0 fail=0 total=7`，HTTP 200，8 kinds）、`chain-check-testnet` exit 0（`pass=8 warn=1 fail=0 total=9`，`CHAIN-004:warn`）、`chain-check-mainnet` exit 0（`pass=9 warn=0 fail=0 total=9`），脚本输出 `live read-only checks passed: 3/3 commands exited 0`；artifact `live-readonly-reports` 上传 3 个文件（zip 5469 bytes，Artifact ID `18199498065`），下载后三份 JSON 与本机 2026-12-30 本地运行逐字节一致（SHA-256：facilitator `443ca102…81527`、testnet `d7af4d35…c59f7`、mainnet `a75571eb…710b`）；同 run 的 `tests`（613 pass，16.19s）、`binary`、`docker` 也成功，`scan` 因 `url` 为空按设计 skipped。详见 `docs/VERIFICATION.md` §2.16。
- **scan-manifest / verify-manifest + SARIF**：`scan-manifest` 与 `verify-manifest` 均已支持 `--format sarif`（见 §6.13、§6.14），可作为独立 CI 步骤或 composite Action 之后的步骤输出 SARIF 文件（`verify-manifest` 还可 `--out` 直接写文件）。当前 `action.yml` 只封装单 URL 的 `scan`（`url` 输入必填，`format` 文档为 human/json）；本项目**没有**在托管 runner 上实际上传过 SARIF 到 GitHub code scanning。
- 安全提示：`generate-payment: true` 会向目标端点发送真实 HTTP 付费请求（携带测试签名的授权）；不要对真实生产卖方随意启用，除非你确认测试行为可接受。`payment` 输入应来自 secrets，不要硬编码。`scan-manifest` 默认对 manifest 中的所有端点发送未支付 HTTP 请求——在 CI 中运行前请确认目标主机同意被探测，`--base-url` 可指向本地 mock 或预发环境。`verify-manifest` 同样会对 manifest 中每个可扫描端点发送一次未支付 HTTP 请求，运行前请确认目标主机同意被探测；本地 mock / 预发环境请使用 `--base-url`（此时 `LIVE-005` 会提示未校验 manifest 声明的 `base_url` 本身，配合 `--fail-on-warn` 时退出码为 1）。

---

## 11. 安全模型、限制与“已验证 vs 离线模拟”

### 已验证 / 已实现且本地测试覆盖

- Keccak-256、secp256k1、EIP-712/EIP-3009 摘要与签名恢复：有公开向量 + 往返测试。
- x402 v1/v2 challenge 解析及结构化错误、21 条规则的全部 pass/warn/fail 分支；其中 `X402-018/019` 的 402 头部卫生判定（缺失、`public, max-age`、`no-store`、`private, max-age=0`、大小写/多指令/引号值、冲突指令、ACAO 缺失不评估、缺失/不含/显式/裸 `*` Expose-Headers）在 `tests/header-hygiene.test.ts` 中离线覆盖；`X402-020/021` 的付费 200 头部卫生判定（无回放/失败/非 2xx/回显/无响应头不评估、`Cache-Control` 各分支、ACAO 缺失、expose 缺失/不含/显式/大小写/多值/裸 `*`、v1 `X-PAYMENT-RESPONSE` 与 v2 `PAYMENT-RESPONSE` 严格区分、201 仍评估而 `X402-017` fail、`Set-Cookie` 不泄露、paid response headers 与 402 headers 分离）在 `tests/paid-response-hygiene.test.ts`（26 tests）中离线覆盖，并在 `scanUrl` 与本地 mock v2/v1/clean/sloppy/leaky 上端到端验证。
- 本地 mock facilitator 的真实验签、过期/未生效/错域/错金额/错收款人/重放拒绝（v2 直接校验；v1 经 `verifyExactEvmPaymentV1` 适配后复用同一套校验）。
- mock 卖方 clean/leaky/sloppy/broken 流程；clean 路径确认上游看不到凭证且 402 与付费 200 头部卫生规则（`X402-018..021`）pass；leaky 路径确认凭证被转发并回显，`X402-016` 捕获，付费头部卫生因回显列入 `notEvaluated`；sloppy 路径确认未支付 `X402-018/019` warn、付费回放 `X402-020/021` 也 warn，但无 fail；observations 不泄露凭证值。
- **mock 卖方 v1 流程 `/v1/weather-v1`**：未支付 402 JSON body challenge（结构/字段、`kite-testnet`/`kite-mainnet` 别名映射、自定义 `v1Aliases`、`resource`/`description`/`mimeType`）；`--generate-payment` 与 `--payment` 走通 `X-Payment → verify → 上游 → settle → 200 + X-PAYMENT-RESPONSE`（21 pass，含 `X402-020/021` pass）；错签、过期、错金额、错 payTo、错资产域、错网络/scheme、v2 载荷误用 `X-Payment`、畸形头、重放均返回 402 且不返回 200；v1 上游请求与 observations 不含 `X-Payment`/凭证值；`/__mock/reset` 清空 v1 已用 nonce/交易/观测（`tests/v1-mock-flow.test.ts`，26 tests）。
- SARIF `defaultConfiguration.level`：仅 warn 的 `X402-018..021` 为 `"warning"`（`X402-020/021` 的 rule `properties.when` 为 `paid-probe`），其余规则与 `X402-NET` 为 `"error"`；warn 结果映射为 `level: "warning"`，clean paid scan 不产生任何 SARIF result。
- CLI 子进程真实扫描本地 mock、`--generate-payment`、`--payment`、`--fail-on-warn`、退出码与 JSON 错误；Action 脚本本地执行。
- `check-manifest` 与官方 schema 核心规则一致（基于 commit `893a2750` 的只读核对）；`check-catalog` 复用同一校验并新增目录级检查（`tests/check-catalog.test.ts`，34 tests）：临时目录 fixture 覆盖通过/失败/警告混合、`service.yaml` 与 `*.service.yaml` 发现与无关 YAML 忽略、`.git`/`node_modules` 跳过、相对路径排序与重复运行稳定性、重复 `name`（含无效 manifest 中可读出的 name、多个重复名排序）、目录名与 `name` 不一致的启发式 warning、根目录 `service.yaml` 不误报、无效 YAML/JSON/空文件（`MF-PARSE`）、非映射根与条件规则、缺失目录/非目录/空目录/无 manifest 的 `DIRECTORY_NOT_FOUND`/`NOT_A_DIRECTORY`/`CATALOG_EMPTY`、human 截断与范围说明、JSON 结构与确定性、SARIF 2.1.0（`$schema`/`version`/规则元数据/`level` 映射/相对 `artifactLocation.uri`/`startLine: 1`/`ruleIndex`/`partialFingerprints`/`CATALOG-DUPLICATE-NAME` 与 `CATALOG-NAME-PATH-MISMATCH`/manifest warning 映射/空结果）、`--out`（json/human/sarif 与 `OUTPUT_WRITE_FAILED`）、`--fail-on-warn`、CLI 退出码 0/1/2 与 help。
- `check-catalog` 基线对比 / 回归检测（`--baseline` / `--fail-on-new`，`tests/catalog-baseline.test.ts`，29 tests，全部离线）：固定 key（相对路径 + code + JSONPath；目录 finding 用 code + name + 排序后 files；忽略 message 与行号）、多重集合分类（重复 key 计数、新增/修复/未变化拆分）、基线生成（`--format json --out`）与同目录重跑无 new/fixed、修改 fixture 产生新增 error / 新增 catalog warning / 修复 error 的 JSON `comparison` 与 human「基线对比」明细、JSON 无时间戳可重复、`--fail-on-new` 退出码（旧 error+旧 warning 仍 0，含 `--fail-on-warn`；新 warning 无 `--fail-on-warn` 为 0、配合 `--fail-on-warn` 为 1；新 error 为 1；新 duplicate name 计入 newErrors 为 1）、`BASELINE_READ_FAILED`（缺失/目录/空路径）与 `BASELINE_INVALID`（非法 JSON、缺失/错误 `reportVersion`/`files`/`catalogFindings`/`summary`、坏字段）exit 2 结构化错误、`--fail-on-new` 无 `--baseline` 用法错误、SARIF `baselineState`（new/unchanged/fixed 不输出、`runs[0].properties["x402Doctor/baseline"]`、fingerprint 不变、多重集合顺序）、human 明细 20 条截断、`--out` 三格式、help 文本与向后兼容（无基线时无 `baseline`/`comparison` 字段）。
- `facilitator` 命令：7 条 FAC 规则的全部 pass/warn/fail 分支、URL 归一化、超时、截断、非 200、非 JSON、网络错误与 CLI 退出码，使用本地 `127.0.0.1` 服务器与注入 fetch 覆盖。
- `chain-check` 命令：零依赖 ABI 解码（动态 string、bytes32 string、bytes32、uint256 及畸形数据）、`CHAIN-001`..`CHAIN-007` 全部 pass/warn/fail 分支、`CHAIN-008`（有代码 pass / `0x` fail / RPC error / HTTP error / 畸形结果 fail / 大字节码仅摘要）与 `CHAIN-009`（零槽 pass 非代理 / 非零槽实现有代码 pass 并报告 implementation / 实现无代码 fail / 实现 `eth_getCode` 失败 fail / 槽读取 RPC 失败 warn / 畸形槽值 fail / 大写 hex 归一化）、EIP-1967 槽常量与本地 Keccak-256 一致性、JSON-RPC 2.0 信封校验、HTTP 非 200 / JSON-RPC error / 非法 JSON / 截断 / 超时 / 网络错误、请求形状断言（仅 `eth_chainId` + `eth_call` + `eth_getCode` + `eth_getStorageAt`，无凭证头，`redirect: "manual"`）、报告格式化（含 `onChain.proxy`、`assetHasCode`、`assetCodeHash` 与 `rpc.contractCalls`），以及本地 `127.0.0.1` mock JSON-RPC 服务器上的 CLI 退出码 0/1/2 与 help（`tests/chain-check.test.ts`，64 tests）。mock 数据明确由测试构造，不是链上事实。
- 多 RPC 交叉验证（`tests/chain-cross-check.test.ts`，27 tests，全部离线）：重复 `--rpc` 解析（含 `--rpc=<url>`）、一致 RPC → `CHAIN-010` pass 与 `crossCheck`（`rpcCount`、`rpcs[]`、`comparedFields`、`discrepancies`、`verdict`）、chainId / name / domainSeparator / assetCodeHash / 代理标志与实现地址 / version / decimals / symbol 不一致 → fail + `discrepancies`、version revert 跳过 version 比较、次级 RPC 网络错误/JSON-RPC error → `failedRpcs` + CHAIN-010 fail（退出码 1）、主 RPC 传输错误 → `FETCH_FAILED`（退出码 2，不查次级 RPC）、三个 RPC 顺序执行、单 `--rpc` 与默认 RPC 不触发交叉验证（`CHAIN-010` notEvaluated、`crossCheck: null`）、非法次级 URL → `INVALID_RPC_URL`（退出码 2）、human 交叉验证段与 JSON `crossCheck`、Keccak 代码哈希不泄露完整字节码、`evaluateCrossCheck` 纯函数与本地 mock JSON-RPC 服务器上的 CLI 子进程测试。
- `scan-manifest` 命令（全部离线，`tests/scan-manifest.test.ts`，46 tests；未支付路径不评估 `X402-016/017/020/021`）：URL 拼接/规范化、原始类型 query 参数、`{city}` / `:id` 占位符替换与消费、未解析占位符/畸形占位符/非原始值的结构化跳过、`manifest.ts` 类型化解析（不改变 `check-manifest` 行为）、混合场景（pass/warn/fail/skipped/error）汇总与退出码、并发上限（1/2）与顺序稳定性、每端点超时隔离、`example_request.headers/body` 不发送、无任何支付头（本地 `127.0.0.1` 服务器实测）、`--include-reports`、`--base-url`、`--config` 透传、`--fail-on-warn`、非法 manifest/缺文件/draft 无 base_url/坏参数/坏 base-url/坏 config 的退出码 2、human/JSON 输出、SARIF 2.1.0 结构与字段断言（`$schema`/`version`/driver rules/results 级别映射/`artifactLocation.uri`/`ruleIndex`/`partialFingerprints`/`X402-NET`），以及 `scan --format sarif`。
- `scan-manifest` 基线对比 / 回归检测（`--baseline` / `--fail-on-new` / `--out`，`tests/scan-manifest-baseline.test.ts`，32 tests，全部离线）：稳定 key（finding：`status+method+path+ruleId`；端点错误：`method+path+errorCode`；无 URL/端口/query/message/顺序；`pass` 与 `skipped` 不参与）、多重集合分类（重复 key、空侧、kind 计数拆分）、URL/端口无关性与端点重排、无基线时报告结构不变、基线校验（`BASELINE_READ_FAILED`/`BASELINE_INVALID` 各类结构错误、`BASELINE_REQUIRED`、坏基线在任何请求前失败）、`--out` 生成基线与同场景重跑（无 new/fixed、`unchangedCount`、JSON 无时间戳可重复、链式基线）、修改 fixture 产生新增 fail/warn/端点 error 与修复旧 fail/端点 error 的 `new`/`fixed`/`unchanged` 集合与计数、`--fail-on-new` 退出码（旧 fail/warn/error 仍 0（含 `--fail-on-warn`）；新 warn 无/有 `--fail-on-warn` 为 0/1；新 fail 1；新端点 error 1；无 `--fail-on-new` 沿用全量语义；无 `--baseline` 用法错误 exit 2）、`--config`/`--concurrency`/`--include-reports` 联用、SARIF `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]`（fixed 不进 results、全 fixed 时 results/rules 为空且无 artifacts、fingerprints/locations/artifacts/ruleIndex 不变、`X402-NET` 的 new/unchanged）、human「基线对比」段与 20 条明细截断、`--out` 三格式与 `OUTPUT_WRITE_FAILED`、help 文本。
- `verify-manifest` 命令（全部离线，`tests/verify-manifest.test.ts`，42 tests）：真实本地 mock 卖端（`/v1/weather` v2、`/v1/weather-v1` v1、404 路径）与注入 fetch / 本地 `127.0.0.1` fixture 覆盖 `LIVE-001`..`LIVE-005` 全部分支——匹配 manifest（testnet 18 decimals、mainnet 6 decimals、非默认 amount、尾零等价 `"0.100000" == 0.1`、更高精度不等）、`pay_to` 大小写不敏感与不一致、`network` 不一致（`LIVE-002/004` warn「无法确认」）、`price_usd` 不一致、非 402（含带可解析 challenge 的 200）、402 无法解析（JSON error body / 非 canonical base64 header / 空 accepts）、404 与非 402 端点 error、mock 停止/不可达 `FETCH_FAILED`、每端点超时隔离、`notEvaluated`、多 accepts（只比较匹配网络项；全部匹配项一致才 pass）、非法 `payTo` / 非整数字符串 `amount`、v1 `config.v1Aliases`（自定义别名/大写/未知别名）、`config.chains[network].decimals` 覆盖、`LIVE-005`（无覆盖 pass、覆盖相同 pass、不同覆盖 warn、draft 无 base_url + 覆盖 warn）、未解析占位符 skipped 不发请求、占位符/原始类型 query 转发、manifest method（POST）与 `example_request.headers`/`request body`/凭证不发送、真实 mock 上 facilitator/上游从未被调用、报告确定性与 human/JSON 格式、全部 CLI 退出码 0/1/2 与 help。

### 真实外部只读核验（2026-12-17 / 2026-12-18，非链上结算）

- **真实 facilitator `/supported`**：`bun src/cli.ts facilitator` 对 `https://facilitator.pieverse.io/v2/supported` 的只读 GET 得到 HTTP 200 JSON，8 个 kinds 中同时包含 `eip155:2366` 与 `eip155:2368`（均 `x402Version: 2, scheme: "exact"`），`signers` 含 `eip155:*`；7 条 FAC 检查全 pass。
- **官方模板端到端扫描**：将官方 `gokite-ai/kite-x402-services`（commit `893a2750`）的 `templates/typescript-express` 本地运行（Bun 1.4.5 执行 `src/index.ts`），其 `/v1/forecast` 真实返回 HTTP 402 + `PAYMENT-REQUIRED`（由官方 `@x402/express` 2.25.0 生成）。`x402-doctor scan` 对 testnet（pieUSD, `eip155:2368`, 60s timeout）与 mainnet（USDC.e, `eip155:2366`）两个实例均给出 **15 pass / 0 warn / 0 fail**（按当时的 15 条未支付规则；现规则集 21 条中 `X402-018..021` 为 warn-only 头部卫生启发式建议（`020/021` 需付费回放），未对官方模板重新运行/回测，也没有据此声称官方模板的响应头一定合规或不合规）。
- **真实 Kite RPC 只读链上核验（2026-12-21 补充 `eth_getCode` / `eth_getStorageAt`）**：`bun src/cli.ts chain-check` 对 testnet 与 mainnet 各执行 1 次 `eth_chainId` + 5 次 `eth_call` + 1 次 `eth_getCode(asset)` + 1 次 `eth_getStorageAt(asset, EIP-1967 槽)`（全部 HTTP 200）。testnet：资产存在合约代码 **5193 字节**，EIP-1967 实现槽为零 → 非 EIP-1967 代理/未设置实现槽，`CHAIN-004` warn（`version()` revert），其余 pass → **8 pass / 1 warn / 0 fail**（退出码 0）。mainnet：资产存在合约代码 **1798 字节**，EIP-1967 实现槽为零 → 非 EIP-1967 代理/未设置实现槽，全部 pass → **9 pass / 0 warn / 0 fail**（退出码 0）。
- **真实 Kite RPC 只读链上核验（2026-12-18）**：`bun src/cli.ts chain-check` 对 `https://rpc-testnet.gokite.ai`（testnet）与 `https://rpc.gokite.ai`（mainnet）各执行 1 次 `eth_chainId` + 5 次 `eth_call`（全部 HTTP 200）。testnet：chainId `0x940`(2368)、name `"pieUSD"`、decimals 18、symbol `"pieUSD"`、`DOMAIN_SEPARATOR 0x0523…b182` 与本地计算一致，`version()` 返回 `-32000 execution reverted` → `CHAIN-004` warn → **6 pass / 1 warn / 0 fail**（退出码 0）。mainnet：chainId `0x93e`(2366)、name `"Bridged USDC (Kite AI)"`、version `"2"`、decimals 6、symbol `"USDC.e"`、`DOMAIN_SEPARATOR 0x5d95…a6d` 与本地计算一致 → **7 pass / 0 warn / 0 fail**（退出码 0）。
- 以上各项均为只读：没有调用 `/verify` 或 `/settle`，没有提交任何签名或支付头，没有签名/广播交易、没有资金移动；`chain-check` 仅调用 `eth_chainId`、`eth_call(..., "latest")`、`eth_getCode(..., "latest")` 与 `eth_getStorageAt(..., ..., "latest")`。
- **2026-12-19 `scan-manifest` 本地 mock 运行**：对本地 `bun src/cli.ts mock --port 4031` 使用虚构 manifest 运行 `scan-manifest --base-url http://127.0.0.1:4031 --concurrency 2`（见 §6.12），得到 2 scanned / 1 skipped / 0 error（17 pass 的合规端点 + 8 pass/1 warn/7 fail 的 broken 端点 + 未解析占位符跳过；合计 25 pass / 1 warn / 7 fail），`--format sarif` 输出 8 条 results。仅为本地 mock 演示；**未**对真实的已部署 HTTPS 服务运行 `scan-manifest`，也**未**在 GitHub 托管 runner 上执行 `upload-sarif`。
- **2026-12-23 `check-catalog` 官方目录只读核验（纯本地文件读取）**：`gh api` 只读列出 `gokite-ai/kite-x402-services`（`main` commit `893a2750`）的 `services/` 目录并只拉取 `services/open-meteo-weather/service.yaml` 到临时目录（不提交外部仓库内容），对临时目录 `<tmp>/services` 运行 `bun src/cli.ts check-catalog`：发现 1 个 manifest（`open-meteo-weather/service.yaml`，`name=open-meteo-weather`、`status=draft`、`network=eip155:2366`、`base_url=null`），**1 pass / 0 fail、0 error / 0 warning、0 catalog finding、verdict `pass`、退出码 0**，`--format sarif` 输出 `results: []`。同日本地克隆 `/tmp/kite_research/repos/kite-x402-services/services` 已被清理（仅剩空目录，无 `service.yaml`），对其运行得到 `CATALOG_EMPTY`（退出码 2），未修改该外部目录。这只是对当时官方目录的静态 schema 校验，不代表服务已部署或可支付（详见 `docs/VERIFICATION.md` §2.9）。

### 离线模拟 / 未验证（不要当作事实）

- **没有任何链上交易被签名广播或结算。** mock `/settle` 生成的 transaction 是 `keccak256` 合成 hash；响应始终带 `mock: true` / `simulated: true`，仅用于结构测试。自动化测试使用本地 mock JSON-RPC 与注入 fetch，不访问真实 Kite RPC。
- **v1 mock 流程（`/v1/weather-v1`、`X-Payment`、`X-PAYMENT-RESPONSE`、`verifyExactEvmPaymentV1`）仅为本地离线模拟**：未与真实 x402 v1 facilitator/卖方互操作，未验证真实 v1 结算；`X-PAYMENT-RESPONSE` 的字段形状沿用本项目 v2 mock 的 base64 JSON 风格（含 `mock: true`/`simulated: true`）并加 `X-` 前缀以对应 v1 `X-Payment`，属于本地约定而非官方逐字 schema。
- 2026-12-18 只读 `eth_chainId` / `eth_call` 已核实链上 token 的 `name()` / `version()`（仅主网）/ `decimals()` / `symbol()` / `DOMAIN_SEPARATOR()`；2026-12-21 补充只读 `eth_getCode` / `eth_getStorageAt` 已核实两个资产地址都有合约代码且 EIP-1967 实现槽为零（不是/未设置为 EIP-1967 代理），但**未**验证合约源码、其他代理标准（beacon/admin 槽、非 EIP-1967 自定义代理）或升级状态，真实 RPC 上未触发“非零实现槽 → 实现地址 `eth_getCode`”分支（仅离线 mock 测试覆盖），**未**查询余额/allowance、未验证 EIP-3009 `transferWithAuthorization` 在链上实际可执行。
- **多 RPC 交叉验证（`CHAIN-010`）仅做离线 mock 验证，且只比对 RPC 返回值**：2026-12-24 新增的 `--rpc` 重复参数与 `CHAIN-010` 只在本地 `127.0.0.1` mock JSON-RPC 服务器与注入 fetch 上测试，**没有**对两个独立公共 Kite RPC 端点（或不同提供商）实际交叉核验；内置默认 RPC 仍只有每个网络一个。即使真实运行，它也只比较给定 RPC URL 返回的数值/哈希是否一致，不能证明任一 RPC 诚实、不能防止多个 RPC 共同作恶/同源故障、不是独立信任源或多提供商真实核验。
- 未调用真实 facilitator 的 `/verify` 或 `/settle`，未在真实 Kite 链上完成支付/结算；未使用 `kpass`；未验证真实资金扣减/到账。`facilitator` 命令只核对 `/supported` 的声明，不代表真实结算可用。
- 远端卖方的 `PAYMENT-RESPONSE` 只校验结构，无法证明其来自真实 facilitator 或已上链；生产环境应自行向 facilitator/链上核验交易。
- 远端卖方的上游日志是否泄漏凭证无法由黑盒 `scan` 观察；`X402-016` 覆盖客户端可见回显，`X402-015` 覆盖 challenge 中的敏感字段名，上游转发问题由本地 mock 上游和代码审查覆盖。
- `X402-018`..`X402-021` 是**本地启发式头部卫生建议**，不是 x402 官方规范条款，也未经真实浏览器/跨域环境验证；`X402-018/019` 仅基于首次 402 响应的三个响应头，`X402-020/021` 仅基于付费回放响应（2xx 且未检测到凭证回显）的三个响应头，只 warn 不 fail。它们不覆盖 CDN/反向代理实际缓存行为、`Vary` 头、多值响应头合并的所有边界，也不验证浏览器实际能否读取 `PAYMENT-REQUIRED` / `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`；只能观察客户端可见的响应头，无法判断真实缓存命中或上游/代理改写。`X402-020/021` 的语义（与 `X402-018/019` 相同的 `Cache-Control` 判定、`*` 不视为满足、v1 只认 `X-PAYMENT-RESPONSE`、检测到凭证回显时不评估）是本项目的设计选择，已文档化并由离线/mock 测试固定；2xx 非 200 时 `X402-020/021` 仍会评估而 `X402-017` fail。
- `scan-manifest` 默认会对 manifest 中所有可解析端点发出**真实未支付 HTTP 请求**（显式运行才联网）：不携带任何支付凭证，不调用 facilitator `/verify` `/settle`，不签名/广播交易，不证明结算；`example_request.headers` 与 `example_request.body` 被有意忽略（避免发送可能含敏感值的头/体），`redirect: "manual"` 且 body 读取上限 128 KiB。端点级错误只影响该端点结果与整批 verdict，不会中止其他端点。`--format sarif` 的 `X402-NET` 是操作错误映射，不是协议规则。`--base-url` 仅用于覆盖目标主机（本地 mock/预发）。`--baseline` 仅额外读取用户指定的本地 JSON 报告（不增加网络请求、不写基线文件）；`--out` 写报告文件失败为 `OUTPUT_WRITE_FAILED`（exit 2）。
- `scan-manifest --baseline` 的对比是**本项目设计**（稳定 key + 多重集合计数），不是 x402/Kite 官方规范：只读取本地基线 JSON，不验证基线报告是否来自可信运行、是否对应同一 manifest/同一服务版本或未被手工编辑；key 使用 manifest 的 `method` + 原始 `path`（占位符原样）而非解析后的 URL，因此换 `--base-url`/端口/query 不影响匹配，但**若修改 endpoint 的 `method`、`path` 或 rule id 规则集**，同一问题会表现为旧 key `fixed` + 新 key `new`；`pass` finding 与 `skipped` 端点不参与对比；`--fail-on-new` 只看本次相对基线的 `newFails`/`newErrors`（及 `--fail-on-warn` 时的 `newWarns`），不阻止旧问题继续存在（CI 增量门禁的设计选择，不是安全修复证明）；基线文件被手工编辑/伪造可绕过门禁，应像其他 CI 配置一样保护；基线路径按命令行原文写入 JSON `baseline.file` 与 SARIF `runs[0].properties["x402Doctor/baseline"].file`，不写时间戳；SARIF 不为 fixed 项生成 result（记录在 run properties 中）；演示输出与 §6.12 的测试来自本地 mock 与 `127.0.0.1` fixture，不涉及真实服务或历史基线。
- **`verify-manifest` 仅对本地 mock / 注入 fetch 验证，未对任何真实已部署服务运行**：`LIVE-001..005` 是**本项目设计**的 manifest 声明一致性检查（不是 x402/Kite 官方规范），只比较未支付 402 challenge 的 `pay_to` / `network` / `amount` 与 manifest 声明；不验证 `asset`、`extra`、`scheme`、`maxTimeoutSeconds`、`resource` 等其它字段（这些由 `scan` 的 X402 规则或 `scan-manifest` 覆盖），不证明服务可支付或已结算。使用 `--base-url` 时只校验覆盖地址，`LIVE-005` 明确提示未校验 `manifest.base_url` 本身；`skipped` 端点与 `notEvaluated` 不阻断退出码（默认可能为 0，需检查 `summary.skipped`）；`--fail-on-warn` 会把 `LIVE-005` 的覆盖提示也算作阻断。多 accepts 只比较匹配 manifest 网络的选项；无匹配网络选项时 `LIVE-002/004` 记 warn「无法确认」而不是 fail（由 `LIVE-003` fail）。`verify-manifest` 的 `LIVE-*` 不在 `rules` 目录或 Action 中（其 SARIF 输出为 `LIVE-*` 规则，见 §6.13/§6.14，仍不占用 `X402-*` 编号）；§6.14 的输出与不一致演示均来自本机 `bun src/cli.ts mock` 的真实本地运行（`127.0.0.1`），不是真实服务观测。
- **`facilitator --format sarif` / `chain-check --format sarif`（2026-12-29 新增）只在本地 mock、注入 fetch 与 CLI 子进程上离线验证**：`FAC_SARIF_RULES`（7 条）与 `CHAIN_SARIF_RULES`（10 条）的元数据、默认级别（`FAC-007`/`CHAIN-007` 为 `warning`；`CHAIN-004`/`CHAIN-009` 可 fail 也可 warn，默认 `error` 且 result 级别随 finding 状态）、非 pass 过滤、`artifactLocation.uri`（探测的 `/supported` URL / 主 RPC URL，`region.startLine: 1`，不映射到源码行）、`properties`/`evidence`/`crossCheck`、`partialFingerprints`（只含 `ruleId + status`，同一规则/状态在不同主机/端口间相同）由 `tests/facilitator-chain-sarif.test.ts`（26 tests）断言。SARIF 的 `message.text` 含中文标题、说明与最多 220 字符的证据摘要，`properties`/`crossCheck` 含完整 evidence 与 RPC URL（与 JSON 报告相同，若 RPC URL 带 API key 请勿公开报告或 SARIF）；`facilitator`/`chain-check` SARIF 仍只是只读检查结果的结构化输出，不证明 facilitator 诚实或链上结算；`facilitator` 的 `FAC-007` 与 `chain-check` 的 `CHAIN-007`/`CHAIN-004`/`CHAIN-009` warn 不阻断退出码。未在 GitHub 托管 runner 上对真实 facilitator/RPC 运行 `--format sarif`，也未执行 `upload-sarif`；`--out` 写失败为 `OUTPUT_WRITE_FAILED`（exit 2），`--format sarif` 运营错误为 stdout 结构化 JSON（exit 2）而非 SARIF 日志。
- **CI 联网只读 job（`live-readonly`，2026-12-30 新增）是显式手动、只读、非阻断开发环节的可选任务**：只在 `workflow_dispatch` 且 `live=true` 时运行，push / PR 与 `bun test` 永不触发外网请求；它调用与本地相同的只读命令（1 次 `GET /supported` + Kite testnet/mainnet 只读 JSON-RPC，各最多 9 次），不发送支付头/凭证、不调用 `/verify` `/settle`、不签名/不广播交易；报告为 JSON 并以 `live-readonly-reports` artifact 归档。该 job 依赖 GitHub 托管 runner 的出站网络可达 `facilitator.pieverse.io`、`rpc-testnet.gokite.ai`、`rpc.gokite.ai`，**不保证成功**：任一命令非 0（规则 fail 或 `FETCH_FAILED` 网络错误）都会让脚本退出 1 并使 job 如实失败（不使用 `|| true` 掩盖），`if: always()` 仍上传已生成的报告；`facilitator` 只证明 `/supported` 的声明、`chain-check` 只证明某一时刻 `latest` 的只读 RPC 返回值，不证明结算或 RPC 诚实。真实托管结果（2026-12-30）见 `docs/VERIFICATION.md` §2.16；`live-readonly` 不生成 SARIF、也不执行 `upload-sarif`。
- `check-catalog` 的目录级 `CATALOG-DUPLICATE-NAME`（error）与 `CATALOG-NAME-PATH-MISMATCH`（warning）是**本项目目录约定/启发式**，不是 Kite 官方 schema 或 x402 规范要求；官方 schema 未声明 name 唯一性或目录命名（`services/<name>/service.yaml` 是官方仓库目录约定）。`check-catalog` 仅做静态 manifest 校验，不验证服务是否真实部署、可支付或已注册，也不发起任何网络请求；它只识别 `service.yaml` / `*.service.yaml`，其它 YAML 文件会被忽略；会递归读取目标目录的所有子目录（只跳过 `.git` 与 `node_modules`），任一子目录或发现的 manifest 不可读都会以退出码 2 失败。SARIF 的 `region.startLine` 固定为 1（校验结果只有 JSONPath，无源码行号）。
- `check-catalog` 没有在 GitHub 托管 runner 上运行过官方目录（官方目录 manifest 未提交到本仓库）；README §6.7.1 的 demo 输出来自本地虚构 `/tmp/x402-catalog-demo` 与 `/tmp/x402-catalog-baseline-demo`，官方目录结果来自 2026-12-23 的一次只读本地执行（`docs/VERIFICATION.md` §2.9）。
- `check-catalog --baseline` 的对比是**本项目设计**（稳定 key + 多重集合计数），不是 x402/Kite 官方规范：只读取本地基线 JSON 文件，不验证基线报告是否来自可信运行、也不验证基线目录是否与当前目录相同（key 使用相对路径；对另一目录或重命名/移动文件后的报告比较会把移动视为 new + fixed）；同一个 key 的多次出现只按次数匹配，不比较 message/行号/修复时间；`--fail-on-new` 只看本次相对基线的 `newErrors`（及 `--fail-on-warn` 时的 `newWarnings`），不阻止旧问题继续存在（这是 CI 增量门禁的设计选择，不是安全修复证明）；基线文件为项目生成的 JSON，若手工编辑/伪造基线可绕过门禁，应像其他 CI 配置一样保护；基线路径按命令行原文写入 JSON `baseline.file` 与 SARIF `runs[0].properties["x402Doctor/baseline"].file`，不写时间戳；SARIF 不为 fixed 项生成 result（记录在 run properties 中）。
- 自动化测试中 `scan-manifest`（含 `--baseline` 对比）通过本地 `127.0.0.1` fixture 服务器（配 `--base-url` / `baseUrlOverride`）或注入 `fetchImpl` 运行，不访问外部网络；文档中 §6.12/§6.13 的演示输出来自本地 mock 真实运行（2026-12-27 的基线对比演示使用本地 `bun src/cli.ts mock --port 4037` 与虚构 manifest `/tmp/x402-scan-baseline-demo-20261227/`，不是真实服务或真实历史基线）。
- v1 mock 卖方演示与测试同样只访问本地 `127.0.0.1` mock；§6.3.1 的输出来自本地 `bun src/cli.ts mock` 的真实运行，但结算仍是本地模拟。
- v1 短网络别名是本地可配置假设，不是官方确认；详见第 3 节与 `docs/VERIFICATION.md`。
- 自定义实现的密码学代码没有经过第三方审计；仅用于测试/检查夹具，不应作为生产钱包/托管组件。
- 默认公共 RPC 返回值的可信度未被独立验证（只依赖其 `eth_chainId`、合约返回值、代码与存储槽返回值）；`eth_call` / `eth_getCode` / `eth_getStorageAt(..., "latest")` 是某一时间点的状态，真实观测覆盖 2026-12-18 与 2026-12-21 两次。多 RPC 交叉验证（`CHAIN-010`）同样只比较这些返回值在不同 RPC 间是否一致，不验证 RPC 本身的可信度，且真实多提供商交叉核验尚未执行（`docs/VERIFICATION.md` §2.10）。GitHub 托管 runner 上已运行 push 触发的 `tests` job（`bun test` + `check-manifest` + 2026-12-23 起 `check-catalog examples`，2026-12-18 run 50215111319 与 2026-12-19 run 50337301488、run 50502783037、2026-12-20 run 50563334084、2026-12-21 run 50713278662、2026-12-22 run 50999883578、2026-12-23 run 51240179965 与 2026-12-24 run 51479141276、2026-12-25 run 51705446291、2026-12-26 run 51875988907、2026-12-27 run 52033475428、2026-12-27 run 52087413822、2026-12-28 run 52202166825 与 2026-12-29 run 52417265415 均成功，最近一次 602 pass / 0 fail（24 files）且 `binary`/`docker` job 也通过；历史 run 记录见 `docs/VERIFICATION.md` §2.13/§2.14/§2.15 与 §4.3）；手动 `workflow_dispatch` 的 `scan` job 与 `upload-sarif` 示例尚未在托管 runner 上执行。

- **单文件二进制 / Docker 镜像的验证边界**：`binary` 与 `docker` 只在 GitHub 托管 `ubuntu-latest`（linux/x64、amd64）与本地 macOS arm64 / colima linux/arm64 上真实构建并冒烟；未在 Windows、macOS x64 或 linux arm64 CI 上编译或测试。二进制未做代码签名/公证、未 strip、无校验和/发布流水线，因内嵌 Bun 运行时约 85–105 MB。Docker 镜像未推送到任何 registry，未做多架构 manifest（buildx）、SBOM、漏洞扫描或镜像签名；运行阶段为 distroless `nonroot` 且不含 shell（无法在容器内 `docker exec` 排障，`--out` 写文件需挂载可写目录）；构建阶段需要拉取 `oven/bun:1.4.5` 与 `gcr.io/distroless/base-debian12:nonroot`（运行时不需要外网）。自动化测试 `tests/distribution.test.ts` 只做脚本/Dockerfile/YAML 静态检查，真正编译只在 CI 的 `binary`/`docker` job 与手动 `bun run build:binary` 中执行。

### 其他限制

- 初始请求与回放请求都使用 `redirect: "manual"`，不跟随重定向（避免把凭证带到其他源）；3xx 会按失败报告。
- 响应 body 默认最多读取 128 KiB（`maxBodyBytes` 可配置），超出会截断并标记 `bodyTruncated`；header 中完整 challenge 仍可解析。
- `--format json` 的报告中不包含原始响应 body、完整 header 或凭证值；`evidence` 只包含规则需要的字段与摘要位置。`chain-check` 的 `rpc` 只记录请求状态与截断信息，`--rpc` URL 会原样写入报告的 `target.rpcUrl`（多 RPC 时每个 URL 原样写入 `crossCheck.rpcs[].rpcUrl`、`discrepancies[].values[].rpcUrl` 与 `CHAIN-010` 失败证据；若使用带 API key 的第三方 RPC，请勿公开报告）。
- `chain-check` 的 RPC 请求为 JSON-RPC POST，带 `AbortController` 超时（默认 8000 ms）、`redirect: "manual"`、响应体上限 64 KiB；只调用只读方法 `eth_chainId`、`eth_call`、`eth_getCode` 与 `eth_getStorageAt`，不发送任何凭证/API key 头；`eth_getCode` 证据只保留字节数与前 32 字节摘要，不保存完整字节码（完整字节码仅在本地内存中用于计算 Keccak-256 `assetCodeHash`，不写入报告）。多 RPC 时按参数顺序依次向每个 RPC 发送最多 9 次同样的只读请求，不增加任何写操作或额外 RPC 方法。
- CLI `scan` 目前不发送请求 body（`--method POST` 仅改变方法）；需要 body 的付费端点请用官方 SDK 或扩展 `scanUrl`。
- `check-manifest` 是官方 schema 核心约束的手写校验切片，不是完整 JSON Schema 引擎；未包含 schema 的 `$id`、`$schema` 元数据校验等。`check-catalog` 的 manifest 级错误与 `check-manifest` 完全一致，另加目录级 `CATALOG-*` 检查。

---

## 12. 测试

```bash
bun test
```

开发验证环境（Bun 1.4.5，macOS）实际输出：

```text
bun test v1.4.5 (a7733435c)

 613 pass
 0 fail
 5289 expect() calls
Ran 613 tests across 25 files. [30.34s]
```

（2026-12-30 新增 `tests/live-workflow.test.ts` 11 tests（104 expect() calls，全部离线、不联网）：workflow YAML 解析与 jobs（`tests`/`binary`/`docker`/`scan`/`live-readonly`）、无 `schedule` 触发器、`workflow_dispatch` 输入（`live` boolean 默认 `false`、`url` 可选默认空、`format` 为 human/json choice）、`live-readonly` 条件 `github.event_name == 'workflow_dispatch' && inputs.live == true`、`scan` 条件同时要求 `inputs.url != ''`、push/PR job 不引用联网命令、`live-readonly` 步骤（checkout、Bun 1.4.5、`bash scripts/live-readonly.sh live-reports`、`upload-artifact@v4` 的 `if: always()` 与 `live-reports/`）、job 内无 `|| true`/`continue-on-error`/支付参数；`scripts/live-readonly.sh` 可执行、`set -euo pipefail`、三条命令与 `--format json --out` 参数、非注释行无写/支付/结算命令、`bash -n` 与 `--help`，以及用 fake `bun` 离线验证命令顺序与 `--out` 路径、全部三条都会尝试执行、任一失败时脚本退出 1；`tests/action.test.ts` 与 `tests/distribution.test.ts` 的 jobs 断言同步更新（`tests/action.test.ts` 另断言 `scan` 的 `inputs.url != ''` 条件），现有 613 pass / 0 fail / 5289 expect() calls / 25 files；此前基线为 602 pass / 24 files。2026-12-29 新增 `tests/facilitator-chain-sarif.test.ts` 26 tests（418 expect() calls，全部离线）：`FAC_SARIF_RULES` 7 条 / `CHAIN_SARIF_RULES` 10 条规则元数据与默认级别、`buildFacilitatorSarif` / `buildChainCheckSarif` 的非 pass 过滤、error/warning 映射、`artifactLocation.uri`（`/supported` URL / 主 RPC URL）、`properties`/`evidence`/`crossCheck`、`partialFingerprints`（`ruleId + status`）、确定性；CLI 子进程覆盖 `facilitator`/`chain-check` 的 `--format sarif`、`--out` 三格式与 `OUTPUT_WRITE_FAILED`、运营/用法错误与 help，使用本地 `127.0.0.1` mock HTTP/JSON-RPC 服务器与注入 fetch），现有 602 pass / 24 files；此前基线为 576 pass / 23 files。2026-12-28 新增 `tests/distribution.test.ts` 8 tests（100 expect() calls，全部为快速静态检查、不在 `bun test` 内编译二进制或构建 Docker）：`scripts/build-binary.sh` / `scripts/smoke-binary.sh` 可执行与 `set -euo pipefail`、`bun build --compile` 与 `--outfile`/`--clean`/mktemp 清理、smoke 仅 `127.0.0.1` 与 trap 清理、`bash -n` 与坏参数/缺二进制退出码 2、`package.json` `build:binary`/`smoke:binary` 与零依赖、`.gitignore` 的 `dist/` 与 `*.bun-build`、`.dockerignore`、`Dockerfile` 两阶段/固定基础镜像/无 install/非 root、workflow `tests`/`binary`/`docker`/`scan` job 与关键步骤；`tests/action.test.ts` 的 workflow jobs 断言同步更新；2026-12-27 新增 `tests/verify-manifest-sarif.test.ts` 18 tests（`verify-manifest --format sarif` / `--out`），当时 568 pass / 22 files；2026-12-27 新增 `tests/scan-manifest-baseline.test.ts` 32 tests；2026-12-26 新增 `tests/verify-manifest.test.ts` 42 tests；2026-12-25 新增 `tests/catalog-baseline.test.ts` 29 tests；2026-12-24 新增 `tests/chain-cross-check.test.ts` 27 tests。）

测试文件与覆盖面：

| 文件 | 关注点 |
|---|---|
| `tests/crypto.test.ts` | Keccak 向量、EIP-55、secp256k1 签名/恢复、确定性、EIP-712 域与 typehash |
| `tests/parser.test.ts` | v1/v2、header/body、base64url、畸形 base64/UTF-8/JSON、版本、accepts 结构 |
| `tests/rules.test.ts` | 21 条规则逐条 pass/warn/fail、边界、多选项冲突、EIP-712 域（含带干净响应头的未支付 17 条 / 含支付回放 21 条全 pass 基线） |
| `tests/header-hygiene.test.ts` | `X402-018` Cache-Control 与 `X402-019` CORS Expose-Headers 全部判定分支、headers 缺失/非 402 不评估、Set-Cookie 不泄露、scanUrl 端到端、mock clean/sloppy、SARIF warning 映射与 `defaultConfiguration` warning 级别、21 条目录（20 tests） |
| `tests/paid-response-hygiene.test.ts` | `X402-020/021` 付费成功响应头部卫生全部判定分支：pass/warn/notEvaluated（无回放、回放失败、非 2xx、回显、无 ACAO、无响应头、旧版 observation）、201 评估、v1/v2 头名严格区分、`Set-Cookie` 不泄露与 402/付费头分离、mock v2/v1/clean/sloppy/leaky 端到端、CLI/SARIF warning 与 `defaultConfiguration` warning 级别、21 条目录（26 tests） |
| `tests/payment.test.ts` | 离线支付 v1/v2 生成、真实验签、注入 signer、错误路径、凭证指纹 |
| `tests/facilitator.test.ts` | 纯验证函数：签名篡改、错域、过期、重放、requirements/accepted 不一致 |
| `tests/mock.test.ts` | `/supported`、`/verify`、`/settle`、clean/leaky/sloppy/broken v2 卖方、重放、reset、脱敏 |
| `tests/v1-mock-flow.test.ts` | v1 mock 卖方 `/v1/weather-v1`：body challenge 结构与别名、自定义 `v1Aliases`、`verifyExactEvmPaymentV1` 适配、`--generate-payment`/`--payment` 端到端 21 pass、`X-PAYMENT-RESPONSE` 标记、错签/过期/错金额/错 payTo/错域/错网络/v2 载荷/畸形头/重放拒绝、observations 脱敏、reset、CLI 子进程（26 tests） |
| `tests/scanner.test.ts` | 报告结构、未支付/已支付流程、回显、超时、截断、重定向、凭证不进入报告 |
| `tests/manifest.test.ts` | 示例 manifest、缺失字段、未知键、条件规则、endpoint/category/tag 约束 |
| `tests/cli.test.ts` | 子进程退出码、human/JSON、错误 JSON、`--fail-on-warn`、`mock` 启动/停止（含 v1 卖方端点输出） |
| `tests/action.test.ts` | `action.yml` / workflow YAML（含 `scan` 的 `inputs.url != ''` 条件与 `live-readonly` job 列表）、Action 脚本本地真实执行 |
| `tests/live-workflow.test.ts` | 可选联网只读 CI 任务静态检查（2026-12-30 新增，11 tests，全部离线、不发网络请求）：workflow 解析与 jobs、无 `schedule` 触发器、`workflow_dispatch` 输入（`live` boolean 默认 `false`、`url` 可选空默认、`format` choice）、`live-readonly` 仅 `workflow_dispatch && inputs.live == true`、`scan` 要求 `inputs.url != ''`、push/PR job 不引用联网命令、checkout/Bun 1.4.5/`scripts/live-readonly.sh live-reports`/`upload-artifact@v4`（`if: always()`、`live-readonly-reports`、`live-reports/`）、job 内无 `|| true`/`continue-on-error`/支付参数；`scripts/live-readonly.sh` 可执行/`set -euo pipefail`/三条只读命令与 `--format json --out`/非注释行无写或支付命令/`bash -n`/`--help`；fake `bun` 离线验证命令顺序与 `--out` 路径、任一失败仍尝试全部三条且脚本退出 1；`package.json` `live:readonly` 与 `.gitignore` `live-reports/` |
| `tests/distribution.test.ts` | 单文件二进制 / Docker 分发静态检查（2026-12-28 新增，8 tests，不在 `bun test` 内编译）：`scripts/build-binary.sh` / `scripts/smoke-binary.sh` 可执行、`set -euo pipefail`、`bun build --compile` + `--outfile`/`--clean`/`mktemp` 清理、smoke 仅 `127.0.0.1` + `trap` 清理、`bash -n` 与错误参数/缺二进制退出码 2、`package.json` `build:binary`/`smoke:binary` 与零依赖、`.gitignore`（`dist/`、`*.bun-build`）、`.dockerignore`、`Dockerfile` 两阶段（`oven/bun:1.4.5` → `gcr.io/distroless/base-debian12:nonroot`，无 install、非 root）、workflow `tests`/`binary`/`docker`/`scan` job 及关键步骤 |
| `tests/facilitator-check.test.ts` | URL 归一化、FAC-001..007 纯函数分支、注入 fetch、超时/截断/网络错误、本地 HTTP 服务器的 CLI 退出码与 help |
| `tests/chain-check.test.ts` | ABI 解码（string/bytes32/uint/畸形）、EIP-1967 槽常量与 Keccak 一致性、`parseCodeResult` / `parseEip1967ImplementationSlot`、CHAIN-001..009 全部分支（含 CHAIN-008 有代码/`0x`/RPC 错误/畸形/大字节码摘要与 `assetCodeHash`，CHAIN-009 零槽/代理实现有代码/实现无代码/实现读取失败/槽读取 RPC 错误 warn/畸形槽值）、JSON-RPC/HTTP/超时/截断/网络错误、请求形状（含 `eth_getCode`/`eth_getStorageAt`）、报告格式化、单 RPC 时 CHAIN-010 列入 `notEvaluated` 且 `crossCheck: null`、本地 mock JSON-RPC 服务器的 CLI 退出码与 help（64 tests） |
| `tests/chain-cross-check.test.ts` | 多 RPC 交叉验证 `CHAIN-010`：两个一致 RPC pass 与 `crossCheck` 结构/`rpcs[]` 摘要；chainId / name / domainSeparator（含大小写不敏感）/ assetCodeHash（完整字节码不进入报告）/ proxy.isEip1967Proxy / proxy.implementation / version / decimals / symbol 各类不一致的 `discrepancies`；version revert 跳过比较；次级 RPC 传输错误（不入 CLI 级错误）、JSON-RPC error、HTTP 失败 → `failedRpcs` + CHAIN-010 fail；主 RPC 传输错误仍抛 `FETCH_FAILED` 且不查询次级；三个 RPC 顺序执行；单 `rpcUrls` 与默认 RPC 不触发交叉验证；非法次级 URL / 空 `rpcUrls`；`evaluateCrossCheck` 纯函数；human/JSON 输出；本地 `127.0.0.1` mock JSON-RPC 服务器上的重复 `--rpc`、`--rpc=<url>`、退出码 0/1/2 与 help（27 tests） |
| `tests/scan-manifest.test.ts` | URL 构建/占位符跳过、类型化 manifest 解析、并发与顺序、混合汇总/退出码、超时隔离、无支付头、`--base-url`/`--config`/`--include-reports`/`--fail-on-warn`、human/JSON/SARIF 2.1.0 结构与 `scan --format sarif`（46 tests） |
| `tests/scan-manifest-baseline.test.ts` | `scan-manifest` 基线对比 / 回归门禁：稳定 key（finding `status+method+path+ruleId`、端点错误 `method+path+errorCode`；URL/端口/query/message/顺序无关；pass/skipped 不参与）、多重集合 new/fixed/unchanged 与计数拆分、空侧/重复 key、基线校验（`BASELINE_READ_FAILED`/`BASELINE_INVALID` 全部结构错误、`BASELINE_REQUIRED`、坏基线在请求前失败）、无基线结构兼容、`--out` 生成基线与同场景重跑（0 new/fixed、JSON 确定可重复、链式基线）、修改 fixture 的新增 fail/warn/端点 error 与修复旧 fail/端点 error、端点重排与不同 `--base-url` 端口、`--fail-on-new` 退出码（旧问题 0、新 warn 0/1、新 fail 1、新端点 error 1、无基线用法错误 2）、`--config`/`--concurrency`/`--include-reports` 联用、SARIF `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]`（fixed 不进 results、全 fixed 空 results、fingerprints/locations/artifacts 不变、`X402-NET`）、human「基线对比」段与 20 条截断、`--out` 三格式与 `OUTPUT_WRITE_FAILED`、help（32 tests） |
| `tests/verify-manifest.test.ts` | `verify-manifest`：`LIVE-001`..`LIVE-005` 纯函数全部分支（含 6 decimals、尾零/高精度、非法 payTo/amount、多 accepts）、真实本地 mock 卖端 v2 `/v1/weather` 与 v1 `/v1/weather-v1` 匹配、`pay_to` 大小写不敏感/不一致、`network` 不一致、`price_usd` 不一致、非默认 amount 与 mainnet 6 decimals、404/非 402/无法解析（JSON error body、坏 base64、空 accepts）/超时/不可达 `FETCH_FAILED`、多端点混合与顺序、`notEvaluated`、未解析占位符 skipped 不发请求、占位符/query 转发、POST/无凭证/无 body/忽略 `example_request.headers`、`--base-url` 与 `LIVE-005`、draft 无 base_url、`config.v1Aliases`/`decimals` 覆盖、human/JSON 报告确定性与全部 CLI 退出码 0/1/2 与 help（42 tests） |
| `tests/facilitator-chain-sarif.test.ts` | `facilitator` / `chain-check` 的 `--format sarif` 与 `--out`（2026-12-29 新增，26 tests，全部离线）：`FAC_SARIF_RULES`（7 条、`FAC-007` 默认 `warning` + `warnOnly`、其余 `error`）与 `CHAIN_SARIF_RULES`（10 条、仅 `CHAIN-007` 默认 `warning`、`CHAIN-004`/`CHAIN-009` 可 warn 仍默认 `error`）；`buildFacilitatorSarif`（合规零结果、缺 Kite 网络 `FAC-004/005:error`、缺 signers `FAC-007:warning`、HTTP 500 非 JSON `FAC-001/002/003:error`、指纹只依赖 `ruleId+status` 跨主机稳定、URI 指向 `/supported`、`properties`/evidence 摘要/确定性）；`buildChainCheckSarif`（version revert 仅 `CHAIN-004:warning`、chainId/domain separator 不一致 `CHAIN-002/006:error`、`CHAIN-008` 无代码与 `CHAIN-009` 畸形槽 error、`CHAIN-009` 槽读取 RPC 错误 warning 而默认级别仍 error、多 RPC 不一致 `CHAIN-010:error` + `properties.crossCheck`、单 RPC 不出 `CHAIN-010`、指纹跨 RPC host 稳定、URI 指向主 RPC）；CLI：两命令 help 与顶层 help、合规/失败/多 RPC 的 SARIF 输出与退出码 0/1/2、`--out` 三格式（stdout 为空、文件与 stdout 逐字节一致、失败仍写文件、内联 `--out=`/`--format=`）、`OUTPUT_WRITE_FAILED`（json/sarif stdout、human stderr）、`--format sarif` 运营错误结构化 JSON、用法错误 stderr + exit 2 |
| `tests/verify-manifest-sarif.test.ts` | `verify-manifest --format sarif` / `--out`（2026-12-27 新增，18 tests，全部离线）：`LIVE_SARIF_RULES` 从 `LIVE_RULE_DEFINITIONS` 派生（5 条规则、`LIVE-005` 默认 `warning` + `warnOnly`、其余 `error`）；匹配 mock（仅 `LIVE-005` warning，pass 不输出）、注入 fetch 全 pass（空 results 仍含 5 条 rules、无 artifacts）、skipped-only（空 results）、pay_to/price/404/network 不一致（`error`/`warning` 映射、`ruleId`/`ruleIndex`/中文 message/`artifactLocation.uri`/`startLine: 1`/`properties`/`evidence`/`error`/`partialFingerprints`）、不可达与 `REQUEST_FAILED` → `LIVE-001` error、两个不同端口 mock 的指纹稳定、`toSarifUri` 相对路径/绝对路径 URI；CLI：help 与顶层 help、mock 匹配（含 `--fail-on-warn` 0/1）、相对路径 manifest → `uri: "service.yaml"`、多处不一致 + 404 + skipped + 不可达、`--out` 三格式（stdout 为空、SARIF 文件与 stdout 逐字节一致、失败时仍写文件并退出 1）、`OUTPUT_WRITE_FAILED`（json/sarif stdout、human stderr）、`--format sarif` 运营错误结构化 JSON 与退出码 2、用法错误退出码 2 与 stderr |
| `tests/check-catalog.test.ts` | 目录发现（`service.yaml`/`*.service.yaml`、跳过 `.git`/`node_modules`）、稳定排序、通过/失败/警告混合、重复 `name`、`name` 与目录名不一致启发式 warning、畸形 YAML/JSON/空文件、缺失/非目录/空目录错误、human/JSON 报告、`--out`、`--fail-on-warn`、SARIF 2.1.0（`MF-*` 与 `CATALOG-*` 规则、level 映射、相对 URI、fingerprints）、CLI 退出码 0/1/2 与 help（34 tests） |
| `tests/catalog-baseline.test.ts` | `check-catalog` 基线对比 / 回归检测：稳定 key（消息/行号/文件顺序无关）、多重集合计数（重复 key 拆分 new/unchanged/fixed）、空基线、基线校验（`BASELINE_READ_FAILED`/`BASELINE_INVALID` 各类结构错误）、`BASELINE_REQUIRED`、`--out` 生成基线后同目录重跑（无 new/fixed、JSON 确定性无时间戳）、修改 fixture 的新增 error/新 warning/已修复 error 分类、catalog duplicate/mismatch 归一化、human「基线对比」段与 20 条明细截断、SARIF `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]`（fixed 不输出为 result、fingerprints 不变、多重集合顺序）、`--fail-on-new` 退出码语义（旧 error+旧 warning 仍 0；新 warning 无/有 `--fail-on-warn` 为 0/1；新 error 为 1；新 catalog duplicate 计入 newErrors；无 `--fail-on-new` 沿用全量语义）、`--fail-on-new` 无 `--baseline` 用法错误、`--baseline` 缺值/空值、`--out` 联用、help 与向后兼容（29 tests） |

托管 CI run [52202166825](https://github.com/Zymonody7/x402-doctor/actions/runs/52202166825)（2026-12-28）得到 576 pass / 0 fail（23 files，4766 expect() calls，18.73s），同 run 的 `binary`（linux/x64 单文件二进制构建 + 冒烟）与 `docker`（ubuntu-26.04 上构建镜像 + 容器冒烟）job 也全部通过；上一轮 run [52087413822](https://github.com/Zymonody7/x402-doctor/actions/runs/52087413822)（2026-12-27）为 568 pass / 0 fail（22 files，4666 expect() calls，19.87s）。2026-12-29 的本次变更（`facilitator`/`chain-check --format sarif` + `--out`，26 个新测试）在本地为 602 pass / 0 fail（24 files，5184 expect() calls），托管 CI run [52417265415](https://github.com/Zymonody7/x402-doctor/actions/runs/52417265415)（headSha `0b918f299fbdb5418af2912d79167b5744afc509`，2026-12-29 00:29:35–00:30:10 UTC，`success`）得到 602 pass / 0 fail（24 files，5184 expect() calls，21.59s），同 run 的 `binary`（linux/x64 105M / 109594800 bytes 构建 + 冒烟）与 `docker`（amd64 195MB 构建 + 容器冒烟）job 也全部通过；详见 `docs/VERIFICATION.md` §2.15。2026-12-30 的本轮变更（可选联网只读 CI 任务 `live-readonly` + `scripts/live-readonly.sh` + 11 个静态/脚本测试）在本地为 613 pass / 0 fail / 5289 expect() calls / 25 files（30.34s）；托管 push CI run [52651217932](https://github.com/Zymonody7/x402-doctor/actions/runs/52651217932)（headSha `adb2ea90bc771a18c61b09af50e662d7ec0283b5`，`success`）为 613 pass / 0 fail / 5289 expect() calls / 25 files（16.27s），同 run 的 `binary`（105M）与 `docker` 成功、`live-readonly` 与 `scan` skipped；手动 `workflow_dispatch`（`live=true`）run [52651398414](https://github.com/Zymonody7/x402-doctor/actions/runs/52651398414)（`success`）的 `live-readonly` job 成功（9s，三条只读命令均 exit 0，artifact `live-readonly-reports` 3 个文件 / zip 5469 bytes），详见 `docs/VERIFICATION.md` §2.16。测试全部只访问 `127.0.0.1` 的临时端口或使用注入的离线 fetch；不依赖外网、真实资金或任何凭证。真实 facilitator、官方模板与真实 Kite RPC 的只读核验是手动执行的可选步骤（见 §6.10、§6.11 与 `docs/VERIFICATION.md`），`scan-manifest`、`verify-manifest`、`facilitator` 与 `chain-check` 的测试只连接本地 mock/fixture 或注入 fetch；均不在 `bun test` 中访问外网（`tests/live-workflow.test.ts` 只用 fake `bun` 与静态检查，也不联网；只有显式手动触发的 `workflow_dispatch` `live-readonly` job 与本地 `bash scripts/live-readonly.sh` 才访问真实 facilitator / Kite RPC）。

---

## 13. Roadmap

- **~~manifest 批量端点扫描 + SARIF 2.1.0 输出~~（2026-12-19 完成）**：`scan-manifest` 复用 manifest 校验与 `scanUrl`，支持并发上限、占位符跳过、端点级错误隔离、human/JSON/SARIF 2.1.0 输出与 `--base-url` 本地覆盖；`scan` 也支持 `--format sarif`。离线测试 46 个（`tests/scan-manifest.test.ts`）；GitHub code scanning 的 `upload-sarif` 仅提供文档示例，未在托管 runner 实测。后续可扩展：SARIF 精确行号（映射到 manifest 对应 endpoint 行）、Action 对 manifest 的原生输入。（`--format sarif` 用于 `facilitator`/`chain-check` 已于 2026-12-29 完成。）
- **~~v0.2 只读链上核验（默认关闭）~~（已在 v0.1.0 增量中完成）**：`chain-check` 已实现可选 RPC `eth_chainId` / `eth_call` 核对 token `name()` / `version()` / `decimals()` / `symbol()` / `DOMAIN_SEPARATOR`，仅在显式运行时联网，保持离线测试默认路径；2026-12-18 已对真实 testnet/mainnet RPC 只读运行（testnet `CHAIN-004` warn：`version()` revert；mainnet 全部 pass）。后续可扩展：余额/allowance 只读检查、EIP-1967 beacon/admin 槽与其他代理标准、多个实现槽（多 RPC 交叉验证已于 2026-12-24 由 `CHAIN-010` 完成）。
- **~~`chain-check` 合约代码与 EIP-1967 代理实现读取（只读 RPC）~~（2026-12-21 完成）**：新增 `CHAIN-008`（`eth_getCode(asset)` 合约存在性，摘要字节数 + 前 32 字节）与 `CHAIN-009`（`eth_getStorageAt(asset, EIP-1967 implementation slot)`，零槽 pass、非零槽读取 implementation 并检查 `eth_getCode(implementation)`，槽读取 RPC 错误记 warn）；报告新增 `onChain.assetHasCode` / `assetCodeBytes` / `proxy{isEip1967Proxy, implementation, implementationHasCode, implementationCodeBytes}` 与 `rpc.contractCalls[]`；离线测试 64 个（`tests/chain-check.test.ts`，新增 18 个）；2026-12-21 对真实 testnet/mainnet 只读运行：两个资产均有合约代码且 EIP-1967 槽为零（非代理/未设置），testnet 8 pass / 1 warn / 0 fail、mainnet 9 pass / 0 warn / 0 fail（见 `docs/VERIFICATION.md` §2.7）。仍未验证合约源码、其他代理标准或升级历史。
- **~~`chain-check` 多 RPC 交叉验证（`CHAIN-010`）~~（2026-12-24 完成）**：`--rpc` 可重复（按参数顺序依次对每个 RPC 运行 CHAIN-001..009；第一个为主 RPC），报告新增 `crossCheck{rpcCount, rpcs[], comparedFields, discrepancies[], verdict}` 与 `onChain.assetCodeHash`（本地 Keccak-256，摘要不嵌入完整字节码）；`CHAIN-010` 比较 chainId / name / version（可用时）/ decimals / symbol / DOMAIN_SEPARATOR / assetHasCode / assetCodeHash / EIP-1967 代理标志与实现地址，任一不一致或任一次级 RPC 失败 → fail；主 RPC 传输错误仍退出码 2，次级 RPC 失败仅在报告内体现为 CHAIN-010 fail（退出码 1）；单 RPC 不触发交叉验证（`crossCheck: null`、`CHAIN-010` 列入 `notEvaluated`）；human 输出新增「交叉验证」段。离线新增 27 个测试（`tests/chain-cross-check.test.ts`），全部基于本地 mock RPC/注入 fetch；**未**对两个独立公共 Kite RPC 服务实际交叉核验（`docs/VERIFICATION.md` §2.10）。后续可扩展：并发查询多个 RPC、可配置比较字段/容差、更多链上只读字段（如余额/allowance）交叉比对。
- **真实 Kite testnet 手动验收脚本**：用 `kpass sandbox` + pieUSD 做可选付费冒烟测试（不纳入离线 `bun test`），产出带链上交易证据的报告。
- **~~更多头部卫生规则~~（2026-12-19 完成）**：已新增 warn-only 的 `X402-018`（402 `Cache-Control` 缓存卫生）与 `X402-019`（带 ACAO 时 `Access-Control-Expose-Headers: PAYMENT-REQUIRED`），仅使用首次响应的三个非敏感头，离线/mock 测试覆盖（`tests/header-hygiene.test.ts`，20 tests）。后续可扩展：`Vary`/`Pragma` 检查、`X-Payment-Required` 兼容头、对 facilitator `/verify` 的显式兼容探测。
- **~~付费成功响应（200）头部卫生规则~~（2026-12-22 完成）**：新增 warn-only 的 `X402-020`（付费成功 2xx 响应 `Cache-Control`，复用 `X402-018` 的 `assessCacheControl()`）与 `X402-021`（带 ACAO 时 `Access-Control-Expose-Headers` 显式暴露 v2 `PAYMENT-RESPONSE` / v1 `X-PAYMENT-RESPONSE`，裸 `*` 不视为满足）；仅在支付回放 2xx 且未检测到凭证回显时评估，否则列入 `notEvaluated` 并附原因；`PaidProbeObservation`/报告 `paidProbe.responseHeaders` 仅携带三个非敏感头；mock clean/leaky/v1 付费 200 补合规头，sloppy 付费 200 保持差头以演示 warn；离线新增 26 个测试（`tests/paid-response-hygiene.test.ts`），规则总数 21。后续可扩展：`Vary`/`Pragma`、`private`/`no-cache` 更细粒度、真实浏览器跨域读取验证。
- **~~更完整的 v1 mock 流程~~（2026-12-20 完成）**：本地 mock 新增 v1 卖方 `/v1/weather-v1`（402 JSON body challenge + `X-Payment` + `X-PAYMENT-RESPONSE`），`verifyExactEvmPaymentV1` 复用现有验签/时间窗/重放校验；`scan` 支持 v1 支付回放（读取 `X-PAYMENT-RESPONSE`，短网络名归一化为 CAIP-2）；离线测试 26 个（`tests/v1-mock-flow.test.ts`）。仍未与真实 v1 facilitator/卖方互操作，也未做链上结算。后续可扩展：可配置卖方 profile（可注入错误/延迟/自定义上游）、v1 sloppy/leaky 演示变体。
- **~~目录级 manifest 批量校验 `check-catalog`~~（2026-12-23 完成）**：递归发现 `service.yaml` / `*.service.yaml`、逐文件复用 `check-manifest` 规则、目录级 `CATALOG-DUPLICATE-NAME`（error）与 `CATALOG-NAME-PATH-MISMATCH`（启发式 warning）、human/JSON/SARIF 2.1.0 输出、`--out` 与 `--fail-on-warn`；CI 增加 `check-catalog examples` 步骤；离线测试 34 个（`tests/check-catalog.test.ts`）；2026-12-23 对官方 `kite-x402-services` 目录只读核验 1 pass / 0 error / 0 warning（`docs/VERIFICATION.md` §2.9）。后续可扩展：可选检查（如 endpoint 重复/定价合理性）、GitHub code scanning 上传示例、SARIF 行号映射到 YAML 键位置。
- **~~`check-catalog` 基线对比 / 回归检测（`--baseline <file>` / `--fail-on-new`）~~（2026-12-25 完成）**：读取上一次 `check-catalog --format json` 报告并按稳定 key（相对路径 + code + JSONPath；目录 finding 用 code + name + 排序 files；不含行号/message）做多重集合对比，输出 `new`/`fixed`/`unchanged`；JSON 追加 `baseline{file,summary}` 与 `comparison{new,fixed,unchangedCount,newErrors,newWarnings,resolvedErrors,resolvedWarnings}`，human 追加「基线对比」段，SARIF 为每条 result 加 `baselineState: "new"|"unchanged"` 并把 fixed 项记录在 `runs[0].properties["x402Doctor/baseline"]`（不输出 fixed result）；`--fail-on-new` 只让新增 error（以及配合 `--fail-on-warn` 的新增 warning）阻断，旧问题不阻断；基线缺失/非法 JSON/结构不符为 `BASELINE_READ_FAILED`/`BASELINE_INVALID`（exit 2），`--fail-on-new` 无 `--baseline` 为用法错误（exit 2）；离线新增 29 个测试（`tests/catalog-baseline.test.ts`），全部基于本地临时目录 fixture（`docs/VERIFICATION.md` §2.11）。后续可扩展：多基线/合并基线、按规则/路径忽略列表、基线内容哈希校验、CI artifact 缓存基线与 PR 注释、SARIF 精确行号。
- **~~`verify-manifest <service.yaml>` 声明 vs 实际 402 challenge 一致性核验~~（2026-12-26 完成）**：复用 `parseManifestFile`、`scan-manifest` 的 URL 规划（占位符/query/`--base-url`）与 `scanUrl` 的未支付请求/解析路径，对每个可扫描端点发一次未支付请求并比对 manifest 声明与实际 402 challenge：`LIVE-001` 可解析 402 challenge（网络错误/超时、非 402、无法解析 → fail + 端点 error）、`LIVE-002` `pay_to`、`LIVE-003` `network`（v1 短名经 `v1Aliases`）、`LIVE-004` `price_usd` 与 `amount / 10^decimals` 的精确十进制比较（全部匹配网络选项一致才 pass；无匹配项时 `LIVE-002/004` 记 warn「无法确认」）、`LIVE-005`（warn-only）`--base-url` 覆盖提示；`LIVE-*` 为独立命名空间，不影响 21 条 `X402-*` 规则与 `rules` 目录；报告含 `target`/`scope`/`options`/`endpoints`/`skipped`/`summary`/`notEvaluated` 与 human/JSON 输出，退出码 0/1/2，`--fail-on-warn` 对 warn 生效；离线新增 42 个测试（`tests/verify-manifest.test.ts`，全部基于本地 mock / `127.0.0.1` fixture / 注入 fetch），**未**对任何真实已部署服务核验（`docs/VERIFICATION.md` §2.12）。后续可扩展：比对 `asset`/`extra`/`scheme`/`maxTimeoutSeconds`（或直接复用 `scanUrl` 的 21 条规则并只把不一致项映射到 manifest）、SARIF 输出、批量目录核验（多个 manifest）、`--concurrency` 选项、真实服务手动验收脚本。
- **~~`scan-manifest` 基线对比 / 回归门禁（`--baseline <file>` / `--fail-on-new`）~~（2026-12-27 完成）**：读取上一次 `scan-manifest --format json`（或 `--out`）报告，按稳定 key（finding：`fail|warn + 大写 method + manifest 原始 path + ruleId`；端点级错误：`method + path + errorCode`；不含解析后 URL/host/port、query、message、endpoint index/顺序；`pass` finding 与 `skipped` 端点不参与）做多重集合对比，分类为 `new`/`fixed`/`unchanged`（最多 20 条明细在 human 输出）。JSON 仅在带 `--baseline` 时追加 `baseline{file,summary}` 与 `comparison{new,fixed,unchangedCount,newFails,newWarns,resolvedFails,resolvedWarns,newErrors,resolvedErrors}`（`options.failOnNew`）；human 追加「基线对比」段；SARIF 为每条 result 加 `baselineState: "new"|"unchanged"` 并把 fixed 问题记录在 `runs[0].properties["x402Doctor/baseline"]`（不输出 fixed result）；新增 `--out <file>`（`OUTPUT_WRITE_FAILED`）。`--fail-on-new` 只在新增 fail finding / 新增端点 error（以及配合 `--fail-on-warn` 时新增 warn finding）时退出 1，旧问题不阻断且不改写 `summary.verdict`；`--fail-on-new` 无 `--baseline` 为用法错误 exit 2；基线缺失/不可读 `BASELINE_READ_FAILED`、非法 JSON/结构不符 `BASELINE_INVALID`（exit 2，在任何端点请求前失败）；不带 `--baseline` 时报告结构与退出码完全兼容。离线新增 32 个测试（`tests/scan-manifest-baseline.test.ts`，本地 `127.0.0.1` fixture 服务器 + CLI 子进程，全部离线）；演示见 §6.12（本地 mock，`bun src/cli.ts mock --port 4037`）。未在真实已部署服务/真实历史基线/托管 runner 上单独执行 `--baseline` 步骤（`bun test` 覆盖离线测试）。后续可扩展：多基线/合并基线、按规则或路径忽略列表、基线内容哈希/签名校验、CI artifact 自动缓存基线与 PR 注释、在 GitHub Action 中原生封装 `scan-manifest --baseline`。
- **~~`verify-manifest --format sarif`（SARIF 2.1.0）与 `--out <file>`~~（2026-12-27 完成）**：`verify-manifest` 新增 `--format sarif`（与 human/JSON 退出码语义一致）与 `--out <file>`（三格式通用，stdout 为空；写失败 `OUTPUT_WRITE_FAILED` 退出码 2）。`src/sarif.ts` 新增 `LIVE_SARIF_RULES`（从 `LIVE_RULE_DEFINITIONS` 1:1 派生，始终 5 条规则：`LIVE-005` 默认 `warning` 且 `warnOnly: true`，其余 `error`）与 `buildVerifyManifestSarif`：`automationDetails.id = "x402-doctor/verify-manifest"`；`results` 只含非 pass finding（`fail → error`、`warn → warning`；端点错误即 `LIVE-001` fail finding，`properties.error`；`skipped` 端点无 result）；`message.text = "[METHOD path] 中文 title：说明 + 证据摘要"`；`artifactLocation.uri = toSarifUri(manifestFile)`（相对路径规范化/百分号编码，绝对路径 `file:///...`，`startLine: 1`）；`properties` 含 `endpointIndex/Method/Path/Url/httpStatus/title/status/reason/evidence`；`partialFingerprints["x402Doctor/v1"]` 基于 `ruleId + method + manifest path + status + reason`（与 `--base-url` 端口/消息无关）；`artifacts` 仅在有结果时列出 manifest URI。`--format sarif` 的 CLI 级错误仍为 stdout `{ "error": { "code", "message" } }`（退出码 2，用法错误走 stderr）。离线新增 18 个测试（`tests/verify-manifest-sarif.test.ts`，本地 mock + `127.0.0.1` 关闭端口 + 注入 fetch + CLI 子进程），演示见 §6.14（本地 mock，`bun src/cli.ts mock --port 4038`）；未在 GitHub 托管 runner 上对真实服务运行 `verify-manifest --format sarif` 或实际执行 `upload-sarif`（`tests/verify-manifest.test.ts` 的 2 处旧断言已同步更新，仍为 42 tests）。后续可扩展：`--baseline` / `--fail-on-new` 回归门禁、SARIF 行号映射到 manifest 对应 endpoint 键、批量目录核验、真实服务手动验收脚本。
- **~~性能与分发：单文件二进制 + Docker 镜像~~（2026-12-28 完成）**：新增 `scripts/build-binary.sh`（`bun build --compile ./src/cli.ts --outfile dist/x402-doctor`，支持 `--outfile`/位置参数覆盖、`--clean`、`--smoke`，在 `mktemp -d` 工作目录中编译并清理 Bun 1.4.5 留下的 `*.bun-build` 临时文件）与 `scripts/smoke-binary.sh`（quick + 本地 mock/scan 端到端，仅 `127.0.0.1`，`EXIT` trap 清理）；`package.json` 新增 `build:binary` / `smoke:binary`；`Dockerfile` 多阶段（`oven/bun:1.4.5` 编译 → `gcr.io/distroless/base-debian12:nonroot` 仅含二进制的运行镜像，`USER nonroot:nonroot`，`CMD ["--help"]`）+ `.dockerignore`；CI 新增 `binary` 与 `docker` 两个 job（artifact `x402-doctor-linux-x64` 保留 7 天）。真实结果：本地 macOS arm64 二进制 85M / 89523330 bytes，完整冒烟通过；本地 colima linux/arm64 镜像 207MB，镜像内命令与容器间 mock+scan 均通过；托管 CI run [52202166825](https://github.com/Zymonody7/x402-doctor/actions/runs/52202166825) 中 `binary`（linux/x64 105M / 109582512 bytes，artifact zip 52082669 bytes）与 `docker`（ubuntu-26.04，amd64 镜像 195MB，容器间 mock+scan 通过）均成功。离线新增 8 个静态检查测试（`tests/distribution.test.ts`，不在 `bun test` 内编译/构建）。未验证边界：未推送镜像到任何 registry、未做多架构/SBOM/镜像签名、未测试 Windows 与 macOS x64 构建、二进制未 strip/未签名（`docs/VERIFICATION.md` §2.14）。
- **~~`facilitator --format sarif` 与 `chain-check --format sarif`（SARIF 2.1.0）+ `--out <file>`~~（2026-12-29 完成）**：两个只读联网命令新增 `--format sarif` 与三格式通用 `--out <file>`（stdout 为空；写失败 `OUTPUT_WRITE_FAILED` 退出码 2；运营错误在 json/sarif 下为 stdout 结构化 JSON，用法错误 stderr；退出码与 human/JSON 一致）。`src/sarif.ts` 新增 `FAC_SARIF_RULES`（7 条，始终列出；仅 `FAC-007` 为 warn-only → 默认 `warning` + `warnOnly`，其余 `error`）与 `CHAIN_SARIF_RULES`（10 条，始终列出；仅 `CHAIN-007` 为 warn-only → 默认 `warning` + `warnOnly`；`CHAIN-004`/`CHAIN-009` 既可 fail 也可 warn，默认 `error` 且 result 级别按 finding 状态映射；其余 `error`）、`buildFacilitatorSarif`（`automationDetails.id = "x402-doctor/facilitator"`，`artifactLocation.uri = toSarifUri(report.target.supportedUrl)`，`region.startLine: 1`，`properties` 含 `ruleId`/`title`/`status`/`httpStatus`/`targetUrl`/`evidence`，`partialFingerprints["x402Doctor/v1"]` 只哈希 `{ ruleId, status }`）与 `buildChainCheckSarif`（`automationDetails.id = "x402-doctor/chain-check"`，`artifactLocation.uri = toSarifUri(report.target.rpcUrl)` 即主 RPC，`properties` 含 `ruleId`/`title`/`status`/`network`/`label`/`chainId`/`asset`/`rpcUrl`/`evidence`，多 RPC 时非 pass 的 `CHAIN-010` 也输出并在 `properties.crossCheck` 给出 `{ rpcCount, comparedFields, discrepancies, verdict }`；指纹只哈希 `{ ruleId, status }`）。`results` 只输出非 pass（`fail → error`、`warn → warning`），`message.text` 为中文标题 + 说明 + 最多 220 字符的稳定证据摘要；有结果时 `artifacts` 列出对应 URI。离线新增 26 个测试（`tests/facilitator-chain-sarif.test.ts`，本地 mock HTTP/JSON-RPC、注入 fetch 与 CLI 子进程，全部离线；总测试数 602 pass / 24 files）。演示见 §6.10、§6.11 与 `docs/VERIFICATION.md` §2.15（本地 mock 真实运行，非真实 facilitator/RPC 观测）；未在 GitHub 托管 runner 上执行针对真实目标的 `--format sarif` 或 `upload-sarif`。后续可扩展：`--baseline`/`--fail-on-new`、SARIF 行号映射到 manifest/RPC 配置来源、多 RPC 每个 RPC 的独立 result（当前仅主 RPC 的 finding + CHAIN-010 汇总）。
- **密码学模块外部审计**（或可选切换到官方/审计库的 signer 适配器）。
- **~~CI 联网可选任务~~（2026-12-30 完成）**：workflow 新增 `workflow_dispatch` 输入 `live`（boolean，默认 `false`）与 `live-readonly` job（`if: github.event_name == 'workflow_dispatch' && inputs.live == true`），**只在手动显式触发且 `live=true` 时联网**（未采用 `schedule` 定时器，push / PR 永不触发）；`url` 输入改为可选（默认 `''`），`scan` job 仅在 `inputs.url != ''` 时运行，因此 `gh workflow run x402-doctor.yml -R Zymonody7/x402-doctor -f live=true` 只跑只读检查。job 通过 `scripts/live-readonly.sh live-reports` 依次运行 `facilitator --format json --out live-reports/facilitator.json`、`chain-check --network testnet --format json --out live-reports/chain-check-testnet.json`、`chain-check --network mainnet --format json --out live-reports/chain-check-mainnet.json`（仅只读 `GET /supported` 与只读 JSON-RPC，不发送支付头/凭证，不调用 `/verify` `/settle`，不签名/不广播），并用 `actions/upload-artifact@v4`（`if: always()`）上传 artifact `live-readonly-reports`；脚本不使用 `|| true` 掩盖失败，任一命令非 0 时脚本退出 1 并让 job 如实失败，但已写出的报告仍上传。本地复用脚本 `bash scripts/live-readonly.sh [out-dir]`（默认 `<repo>/live-reports/`，已 gitignore；`bun run live:readonly`）。离线新增 11 个静态/脚本测试（`tests/live-workflow.test.ts`，用 fake `bun` 验证编排与退出码，`bun test` 保持离线）。真实结果：本地 2026-12-30 三条命令均 exit 0（facilitator 7 pass / 0 warn / 0 fail；testnet 8 pass / 1 warn / 0 fail，`CHAIN-004` warn 为 `version()` revert；mainnet 9 pass / 0 warn / 0 fail）；托管 runner 结果：push CI run [52651217932](https://github.com/Zymonody7/x402-doctor/actions/runs/52651217932) 通过（613 pass / 0 fail / 25 files，`binary`/`docker` 成功，`live-readonly`/`scan` skipped）；手动 `workflow_dispatch`（`live=true`）run [52651398414](https://github.com/Zymonody7/x402-doctor/actions/runs/52651398414) 的 `live-readonly` job 成功（9s）：三条只读命令在 GitHub 托管 runner 上均 exit 0（facilitator `pass=7 warn=0 fail=0`；testnet `pass=8 warn=1 fail=0`，`CHAIN-004:warn`；mainnet `pass=9 warn=0 fail=0`），artifact `live-readonly-reports` 上传 3 个 JSON 文件（zip 5469 bytes，与本机结果逐字节一致），`scan` 因 `url` 为空 skipped；详见 `docs/VERIFICATION.md` §2.16。

---

## 14. 贡献与许可

- 本项目为原创实现；协议细节参考了公开资料（见 [docs/VERIFICATION.md](docs/VERIFICATION.md)），未复制参考仓库代码。
- 提交前请运行 `bun test`，并为新规则补充 pass/warn/fail 测试与 README 规则表。
- License: [MIT](LICENSE)。
