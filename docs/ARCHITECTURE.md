# 架构与安全边界

本文说明 `x402-doctor` v0.1.0 的模块划分、数据流、关键不变量以及如何扩展规则。功能与用法见 [README](../README.md)，事实来源见 [VERIFICATION.md](VERIFICATION.md)。

## 1. 设计目标

1. **离线可复现**：零运行时依赖，不引入钱包，不签名/不广播交易；自动化测试只访问 localhost mock 或注入离线 fetch。离线命令 `scan`/`mock`/`check-manifest`/`check-catalog`/`rules` 不访问外部网络；四个显式联网命令 `facilitator`、`chain-check`、`scan-manifest` 与 `verify-manifest` 仅在用户运行时访问外部 HTTP/RPC，且均为只读（`scan-manifest` 与 `verify-manifest` 仅发送未支付请求，`verify-manifest` 另将 402 challenge 与 manifest 声明比对）。
2. **检查结果可机读、可断言**：每条规则有稳定 ID（`X402-001`..`X402-021`）、状态（`pass`/`warn`/`fail`）、消息和 `evidence`；报告包含未评估原因。`X402-018/019` 是 402 响应头部卫生的 warn-only 启发式建议，`X402-020/021` 是付费成功（2xx、无凭证回显）响应头部卫生的 warn-only 启发式建议（均非官方规范）。
3. **协议检查与模拟分离**：对真实 challenge 的解析/规则检查不需要任何密钥；只有显式的支付回放（`--payment` / `--generate-payment`）会生成或发送凭证。
4. **不在夹具里说假话**：本地结算响应始终带 `mock: true` / `simulated: true`，报告固定写出 `onChainSettlementVerified: false`；代码与文档不声称完成了链上结算。
5. **凭证最小暴露**：凭证不出现在报告中；回显检测只记录位置；mock 观测端点不返回原始头值。
6. **可分发且可复现**：同一份零依赖源码既可用 Bun 直接运行，也可由 `scripts/build-binary.sh` 编译为内嵌 Bun 运行时的单文件二进制（`dist/x402-doctor`，不提交到 git），或通过 `Dockerfile` 构建为只含该二进制的 distroless 非 root 镜像；构建产物不改变 CLI 行为，冒烟脚本只访问 `127.0.0.1`。

## 2. 模块职责

| 模块 | 职责 |
|---|---|
| `src/parser.ts` | 解码 `PAYMENT-REQUIRED` base64（严格校验 base64/base64url、UTF-8、JSON）或 JSON body；校验 challenge 信封（`x402Version`、`accepts`）；将 `accepts[]` 归一化为 `ChallengeAccept`；产生结构化 `ParseIssue`。 |
| `src/rules.ts` | 21 条规则的评估器、规则元数据与 `summarizeFindings`；输入 `RuleContext`（含 `responseHeaders?: ResponseHeaderHygiene`：仅 `cacheControl` / `accessControlAllowOrigin` / `accessControlExposeHeaders` 三个非敏感头；`paidProbe.responseHeaders` 携带付费响应的同一三个头），共享 `assessCacheControl()`（018/020）与 `accessPaidSuccessHeaders()` 评估门控（020/021），输出有序 `RuleFinding[]`。 |
| `src/config.ts` | `DoctorConfig` 默认值（Kite 网络/资产/EIP-712 域/v1 别名/阈值）与 `applyConfigOverrides` 校验合并。 |
| `src/payment.ts` | `X402Signer` 接口、内置私钥 signer、`generatePayment`（v1/v2）、`decodePaymentPayload`、`extractCredentialFingerprints`。 |
| `src/facilitator.ts` | 无状态的 `verifyExactEvmPayment`（v2）：requirements/payload 校验、EIP-712 验签、时间窗、重放；v1 适配器 `verifyExactEvmPaymentV1`（校验 v1 信封与短网络别名后复用 v2 校验）；`mockTransactionHash`。 |
| `src/mock.ts` | `Bun.serve` 本地服务器：facilitator（`/verify` `/settle` 同时接受 v2 与适配后的 v1 载荷）、clean/leaky/sloppy/broken v2 卖方、**v1 卖方 `/v1/weather-v1`**（402 JSON body challenge、`X-Payment`、`X-PAYMENT-RESPONSE`，上游请求剥离客户端凭证）、mock 上游、观测与重置；持有共享 `MockState`。clean/v1/leaky 的 402 响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *` 与显式 Expose-Headers；付费 200 响应重复同样的合规头（v1 另含 `X-PAYMENT-RESPONSE`）；`/v1/sloppy` 的 402 与付费 200 都故意带 `public, max-age=60` 且缺少 Expose-Headers。 |
| `src/facilitator-check.ts` | 只读 live `/supported` 检查：`resolveSupportedUrl`、纯函数 `evaluateSupportedDocument`（`FAC-001`..`FAC-007`）、`checkFacilitatorSupported`（单次 GET，可注入 fetch）与人类/JSON 报告格式化；SARIF 规则元数据与生成在 `src/sarif.ts`（`FAC_SARIF_RULES` / `buildFacilitatorSarif`）。 |
| `src/chain-check.ts` | 只读链上核验：`resolveChainCheckNetwork` / `resolveRpcUrl`、零依赖 ABI 解码（`decodeAbiString` / `decodeAbiBytes32` / `decodeAbiUint` / `parseHexQuantity`）、`parseCodeResult`（本地 Keccak-256 计算完整字节码 `assetCodeHash`，不把完整字节码写入报告）/ `parseEip1967ImplementationSlot`、EIP-1967 实现槽常量（`EIP1967_IMPLEMENTATION_SLOT` = `keccak256("eip1967.proxy.implementation") - 1`）、统一 JSON-RPC 2.0 调用辅助（仅只读方法 `eth_chainId` / `eth_call` / `eth_getCode` / `eth_getStorageAt`，共享 fetch/超时/body 上限/信封校验）、内部 `runSingleRpcCheck`（`CHAIN-001`..`CHAIN-009`，可注入 fetch）、`checkChain`（单 RPC 或 `rpcUrls` 多 RPC：顺序执行各 RPC、组装 `crossCheck{rpcCount, rpcs[], comparedFields, discrepancies[], verdict}`、纯函数 `evaluateCrossCheck` 与 `CHAIN-010`）与人类/JSON 报告格式化（多 RPC 时 human 输出新增「交叉验证」段）；本地用 `src/crypto/eip712.ts` 计算期望 `DOMAIN_SEPARATOR`。SARIF 规则元数据与生成在 `src/sarif.ts`（`CHAIN_SARIF_RULES` / `buildChainCheckSarif`）。 |
| `src/scanner.ts` | 未支付请求 → 解析 → 可选支付回放（按版本选 `PAYMENT-SIGNATURE`/`X-Payment` 与 `PAYMENT-RESPONSE`/`X-PAYMENT-RESPONSE`；v1 短网络名归一化为 CAIP-2）→ 回显检测 → 分别从 402 与付费响应提取三个非敏感头（`pickResponseHeaders`）→ 规则评估（含 020/021 `notEvaluated` 原因）→ 组装 `ScanReport`；限时、body 上限、`redirect: manual`。 |
| `src/scan-manifest.ts` | manifest 批量扫描：`buildEndpointUrl`（base_url + path + `{name}`/`:name` 占位符替换 + 原始类型 query）、`planEndpointTargets`、`normalizeBaseUrlOverride`（导出供 `verify-manifest` 复用）、`mapWithConcurrency`、`scanManifest`（校验 → 逐端点 `scanUrl` 未支付 → 汇总；端点错误隔离；`--base-url` 覆盖）与 human/JSON 报告格式化；基线对比：`manifestFindingKey`/`manifestEndpointErrorKey` 稳定 key、`collectManifestIssues`（仅 warn/fail findings 与端点 error；pass/skipped 不参与）、`compareManifestIssues` 多重集合分类、`computeManifestComparison`、`manifestIssueBaselineStates`（供 SARIF 使用）、`loadScanManifestBaselineReport`（结构校验 → `BASELINE_READ_FAILED`/`BASELINE_INVALID`）、`failOnNew` 缺少基线 → `BASELINE_REQUIRED`。 |
| `src/verify-manifest.ts` | manifest 声明 vs 实际 402 challenge 核验：`LIVE_RULE_DEFINITIONS` 与 `LiveRuleId` 类型（`LIVE-001`..`LIVE-005`，独立于 `X402-*`）、纯函数 `evaluateLiveChecks`（LIVE-001 可解析 402 challenge；LIVE-002 `pay_to`；LIVE-003 `network`；LIVE-004 `price_usd` 与 `amount / 10^decimals` 精确十进制比较；LIVE-005 `--base-url` 覆盖提示）、`liveRequestErrorFinding`、`toLiveObservation`、`normalizeDecimalString`、`verifyManifest`（复用 `parseManifestFile`、`planEndpointTargets`、`mapWithConcurrency` 与 `scanUrl` 未支付路径，组装 `VerifyManifestReport`：`target`/`scope`/`options`/`endpoints`/`skipped`/`summary`/`notEvaluated`）与 human/JSON 报告格式化；SARIF 规则元数据与生成在 `src/sarif.ts`（`LIVE_SARIF_RULES` 直接派生自 `LIVE_RULE_DEFINITIONS`）。 |
| `src/check-catalog.ts` | 目录级 manifest 批量校验：`isCatalogManifestName`（仅 `service.yaml` / `*.service.yaml`）、递归发现（跳过 `.git`/`node_modules`、按相对路径字典序稳定排序）、逐文件 `parseManifestFile`、目录级 findings（`CATALOG-DUPLICATE-NAME` error；`CATALOG-NAME-PATH-MISMATCH` 启发式 warning）、基线对比（`loadBaselineReport` 校验 JSON 报告 → `BASELINE_READ_FAILED`/`BASELINE_INVALID`；`manifestIssueKey`/`catalogFindingKey` 稳定 key；`collectCatalogIssues`；`compareCatalogIssues` 多重集合分类；`computeCatalogComparison`；`catalogIssueBaselineStates` 供 SARIF 使用）、`checkCatalog` 报告与 human/JSON 格式化；纯本地离线，无网络请求。 |
| `src/sarif.ts` | SARIF 2.1.0 生成：`buildManifestScanSarif` / `buildScanSarif` / `buildCatalogSarif` / `buildVerifyManifestSarif` / `buildFacilitatorSarif` / `buildChainCheckSarif`、规则目录映射（仅实际出现的 `X402-001`..`X402-021` + 合成 `X402-NET` + manifest 校验 `MF-*` 与目录级 `CATALOG-*` 规则元数据；`verify-manifest` 的 `LIVE_SARIF_RULES` 始终列出 `LIVE-001`..`LIVE-005`；`facilitator` 的 `FAC_SARIF_RULES` 始终列出 `FAC-001`..`FAC-007`；`chain-check` 的 `CHAIN_SARIF_RULES` 始终列出 `CHAIN-001`..`CHAIN-010`）、level 映射（fail→error / warn→warning；warn-only 的 `X402-018..021`、`CATALOG-NAME-PATH-MISMATCH`、`LIVE-005`、`FAC-007` 与 `CHAIN-007` 的 `defaultConfiguration.level` 为 warning，其余为 error；`CHAIN-004`/`CHAIN-009` 可 fail 也可 warn，默认 error 而 result 级别随 finding 状态）、URI 规范化（`toSarifUri`）、稳定 `partialFingerprints`（`FAC-*`/`CHAIN-*` 仅哈希 `ruleId + status`）、`message.text` 的证据摘要（最多 220 字符 + `…`，完整 evidence 在 `properties.evidence`）、`scan-manifest --baseline` 与 `check-catalog --baseline` 时的 `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]`（fixed 项不输出为 result；`scan-manifest` 的 run properties 额外含 `newFails`/`newWarns`/`resolvedFails`/`resolvedWarns`/`newErrors`/`resolvedErrors`）；多 RPC 的 `CHAIN-010` result 在 `properties.crossCheck` 携带 `{ rpcCount, comparedFields, discrepancies, verdict }`。 |
| `src/report.ts` | `formatHumanReport` / `formatJsonReport`。 |
| `src/manifest.ts` | `service.yaml` 核心 schema 校验（`checkManifestText/File`）；`parseManifestText/File` 额外返回类型化 `ParsedManifest`（`base_url`、`endpoints[]`、`example_request`）供 `scan-manifest` / `verify-manifest` / `check-catalog` 复用；使用 `Bun.YAML.parse`。 |
| `src/cli.ts` | 参数解析、命令分发（`scan`/`mock`/`check-manifest`/`check-catalog`/`scan-manifest`/`verify-manifest`/`facilitator`/`chain-check`/`rules`）、输出格式（human/JSON/SARIF；`facilitator`/`chain-check` 的 `--format sarif` + `--out` 共用 `writeReportOutput`）、`--out` 文件输出（`scan-manifest`、`check-catalog`、`verify-manifest`、`facilitator` 与 `chain-check`；stdout 为空，写失败 `OUTPUT_WRITE_FAILED` exit 2）、`--baseline`/`--fail-on-new` 退出码语义与 JSON 错误输出。 |
| `src/crypto/keccak.ts` | 原版 Keccak-256（rate 136，padding `0x01..0x80`）。 |
| `src/crypto/secp256k1.ts` | secp256k1 Jacobian 点运算、RFC 6979、low-S、签名解析/恢复。 |
| `src/crypto/eip712.ts` | `EIP712Domain` 与 `TransferWithAuthorization` 编码/摘要。 |
| `src/util/*` | 严格 base64、hex/bytes、EIP-55 地址、稳定 JSON 序列化。 |
| `src/test-keys.ts` | 从公开标签派生 `TEST-ONLY` 密钥与地址（任何拿到源码的人都能算出私钥）。 |
| `scripts/build-binary.sh` | 单文件二进制构建入口（`bun build --compile ./src/cli.ts --outfile dist/x402-doctor`，`set -euo pipefail`）：`--outfile <path>`/位置参数覆盖输出、`--clean` 清空 `dist/`、`--smoke` 构建后运行冒烟；`BUN` 环境变量可覆盖 Bun 可执行文件；在 `mktemp -d` 临时目录中编译并通过 `EXIT` trap 清理 Bun 1.4.5 在 cwd 留下的隐藏 `*.bun-build` 临时文件。**只做构建，不参与 CLI 运行时**。 |
| `scripts/smoke-binary.sh` | 已编译二进制的真实冒烟（`--bin <path>`、`--mode all|quick|e2e`）：`quick` 检查 `--version`/`--help`、`rules --format json` 21 条唯一 `X402-*`、`check-manifest`/`check-catalog examples`、错误退出码 2；`e2e` 启动 `<bin> mock --port 0`、解析 `Base URL`、用 `EXIT` trap 停止并清理，断言 clean 17 pass、`--generate-payment` 21 pass、broken 7 fail（退出码 1）与 human 报告。只访问 `127.0.0.1`，不访问外网。 |
| `Dockerfile` / `.dockerignore` | 两阶段镜像：`oven/bun:1.4.5 AS build` 中 `bun build --compile`（仅 `COPY package.json` 与 `src/`，无依赖安装步骤、无 `tsconfig.json`），`gcr.io/distroless/base-debian12:nonroot` 运行阶段只含 `/usr/local/bin/x402-doctor`（`USER nonroot:nonroot`、`ENTRYPOINT ["x402-doctor"]`、`CMD ["--help"]`）；`.dockerignore` 排除 `.git`/`tests`/`docs`/`dist` 等。 |
| `.github/workflows/x402-doctor.yml` | CI：`tests`（`bun test` + `check-manifest` + `check-catalog examples`）、`binary`（`scripts/build-binary.sh` + 显式二进制命令 + `scripts/smoke-binary.sh` + 上传 `x402-doctor-linux-x64` artifact）、`docker`（`docker build` + 镜像内命令 + 容器间 `mock`/`scan` e2e + `if: always()` 清理）、`scan`（仅 `workflow_dispatch` 且 `inputs.url != ''`，对输入 URL 运行本地 composite Action 并上传 `x402-doctor-report`）、`live-readonly`（仅 `workflow_dispatch` 且 `inputs.live == true`：`scripts/live-readonly.sh` 运行只读 `facilitator` + `chain-check` testnet/mainnet 并以 `if: always()` 上传 `live-readonly-reports` artifact；无 `schedule`，push/PR 不触发）。 |
| `scripts/live-readonly.sh` | 可选、显式运行的联网只读检查入口（本地与 `live-readonly` job 共用，`BUN` 环境变量可覆盖 Bun 可执行文件；不在 `bun test` 中联网执行）：按顺序运行 `facilitator --format json --out <out>/facilitator.json`、`chain-check --network testnet --format json --out <out>/chain-check-testnet.json`、`chain-check --network mainnet --format json --out <out>/chain-check-mainnet.json`（默认 `out` 为 `<repo>/live-reports`，已 gitignore）；三条命令全部尝试，打印每条真实退出码与从 JSON 报告读取的 verdict/计数/findings 摘要；任一失败则 `exit 1`（不用 `|| true` 掩盖）；`--help` 打印用法。 |

## 3. `scanUrl` 数据流

```
scanUrl(options)
  │
  ├─ 校验 URL / options（INVALID_URL / INVALID_OPTIONS）
  ├─ 未支付请求 GET（无任何支付头；redirect: manual；AbortController 超时；body 上限）
  │     └─ 初始失败 → throw DoctorOperationalError(FETCH_FAILED/BODY_READ_FAILED) → CLI exit 2
  ├─ parseHttpChallenge({ header: PAYMENT-REQUIRED, bodyText })
  │     ├─ header 存在：header 权威；若 body 也形似 challenge，同时解析以检查冲突
  │     └─ 无 header：解析 body（v1/v2）
  ├─ 如果 --payment 或 --generate-payment：
  │     ├─ generate：必须有 primary.ok 的 challenge；用 accepts[0] 构建并签名（v2/v1）；失败 → PAYMENT_GENERATION_FAILED (exit 2)
  │     ├─ supplied：使用传入 header 值（空 → INVALID_PAYMENT_HEADER）；按凭证/挑战版本选 X-Payment（v1）或 PAYMENT-SIGNATURE（v2）
  │     ├─ 回放请求（带凭证；redirect: manual；超时/读取失败记录到 paidProbe.fetchError 而不是抛出）
  │     ├─ 计算凭证指纹 → 扫描响应头与 body → echoLocations；按版本读取 PAYMENT-RESPONSE（v2）或 X-PAYMENT-RESPONSE（v1）；v1 短网络名经 v1Aliases 归一化为 CAIP-2 放入 paidNetwork
  │     └─ 从付费响应提取三个非敏感头 → paidProbe.responseHeaders（仅 cache-control / access-control-allow-origin / access-control-expose-headers；不采集 Set-Cookie 等；请求失败时为 null）
  ├─ 从首次响应提取同样三个非敏感头 → responseHeaders（不采集 Set-Cookie 等）
  ├─ evaluateRules({ status, challengeParse, config, paidProbe, responseHeaders })
  ├─ summarizeFindings + notEvaluated（016/017/020/021 需要支付回放；020 另需 2xx + 无回显 + 可读 header；021 另需非空 ACAO；018 非 402/无 header 不评估；019 非 402/无 ACAO 不评估）
  └─ ScanReport（无原始凭证、无原始响应 body、无自由格式的 PAYMENT-RESPONSE 原对象）
```

### 3.1 解析器原则

- 头部解码失败（`BASE64_INVALID`、`UTF8_INVALID`、`JSON_INVALID`）、根不是对象、`x402Version` 缺失/不支持、`accepts` 非数组或为空 → 无完整 `challenge`。
- 个别 `accepts` 项不是对象 → `ACCEPT_NOT_OBJECT`，但仍解析其余对象，`ok=false`，以便规则继续检查有效选项。
- 字段缺失/类型错误不会让 parser 抛异常；这些属于规则层（例如 `amount` 字段类型由 `X402-007` 判定）。
- `x402Version` 仅接受 JSON number `1` 或 `2`；字符串 `"2"` 视为不支持。
- v2 允许 body 也携带 challenge（部分实现会同时返回 header 与 body）；当 header 与 body 都有效但内容不同，`X402-001` 报告 `headerBodyConflict`。
- 非 challenge 形状的 JSON body（如 `{"error":"payment_required"}`）在存在 header 时被忽略；无 header 时按解析错误处理。

### 3.2 规则适用性

- `X402-001`、`X402-002`：始终评估。
- `X402-003`：有主解析结果时评估；只在版本相关错误（缺失/不支持）时失败。解码阶段失败不产生版本失败。
- `X402-004`..`X402-015`：需要 `primary.challenge`（版本有效且至少一个有效 accepts 对象）。
- `X402-016`、`X402-017`：仅在执行了支付回放时评估（`when: 'paid-probe'`）。
- `X402-018`（`group: 'headers'`，仅 warn）：仅当 `ctx.status === 402` 且 `ctx.responseHeaders` 可用时评估；检查 `Cache-Control` 是否含 `no-store` / `no-cache` / `private` 且不含 `public`。缺失、`public`（含与保护性指令冲突）、仅 `max-age`/`s-maxage` 或缺少保护性指令 → warn；从不 fail。
- `X402-019`（`group: 'headers'`，仅 warn）：仅当 `ctx.status === 402`、`ctx.responseHeaders` 可用且 `Access-Control-Allow-Origin` 非空时评估；要求 `Access-Control-Expose-Headers` 显式包含 `PAYMENT-REQUIRED`（大小写不敏感、逗号分隔；裸 `*` 不算通过，记为 warn）。无 ACAO 时评估器返回 `null`，扫描器在 `notEvaluated[]` 中给出原因；从不 fail。
- `X402-020`、`X402-021`（`group: 'headers'`、`when: 'paid-probe'`，仅 warn）：由 `accessPaidSuccessHeaders()` 门控——仅当支付回放已执行、无 `fetchError`、HTTP 状态为 2xx、未检测到凭证回显且 `paidProbe.responseHeaders` 可用时评估；否则评估器返回 `null`，扫描器在 `notEvaluated[]` 写入具体原因（需要支付回放 / 请求失败 / 非 2xx / 凭证回显 / 未能读取响应头）。`X402-020` 复用 `assessCacheControl()`（与 018 相同判定）；`X402-021` 仅在付费响应带非空 ACAO 时评估，要求 `Access-Control-Expose-Headers` 显式包含版本对应头名（v2 `PAYMENT-RESPONSE`；v1 `X-PAYMENT-RESPONSE`，大小写不敏感、逗号分隔；裸 `*` 不算通过），无 ACAO 返回 `null` 并由扫描器写明原因。两条规则从不 fail。
- 直接调用 `evaluateRules` 且未提供 `responseHeaders`（旧调用方/单元测试）时，`X402-018/019` 返回 `null`（不产生 finding）；旧版 `paidProbe` 未带 `responseHeaders` 时 `X402-020/021` 同理不评估，不破坏既有语义。
- 其余规则进入 `notEvaluated[]`，附原因字符串；`summary.total` 只统计实际评估的规则。

### 3.3 聚合与证据

- 逐选项规则先对每个 accept 产出子状态，再按 `fail > warn > pass` 聚合；`evidence.options[]` 保留每项细节。
- 证据只放公开协议信息、解析结果、计算出的摘要/separator、错误码与三个允许的响应头原值（402 响应或付费响应各一组）；不包含任何凭证值或凭证指纹，也不包含 `Set-Cookie` 等其他响应头。

### 3.4 `checkChain` 数据流（只读 JSON-RPC）

```
checkChain(options)                       // options.rpcUrls?: string[]（优先）或 rpcUrl?: string
  ├─ 解析 network（默认 testnet eip155:2368；支持 mainnet/eip155:2366 与别名）
  ├─ 确定 RPC 列表（默认主网 https://rpc.gokite.ai / 测试网 https://rpc-testnet.gokite.ai；
  │    --rpc 可重复给出，rpcUrls 按参数顺序保留；首个为主 RPC）
  ├─ 先校验全部 RPC URL（resolveRpcUrl；任一非法 → INVALID_RPC_URL，退出码 2，不发请求）
  ├─ 本地计算 expectedDomainSeparator（src/crypto/eip712.ts，verifyingContract = config.asset）
  ├─ 对每个 RPC 顺序调用 runSingleRpcCheck({network, chainConfig, rpcUrl, expectedDomainSeparator, ...})
  │   ├─ callRpc()：统一 performRpcCall（JSON-RPC 2.0 POST；AbortController 超时；redirect: manual；body ≤ 64 KiB）
  │   │     ├─ POST eth_chainId
  │   │     │     ├─ 校验 HTTP 200、JSON 对象、jsonrpc="2.0"、id 匹配、无 error、result 为 hex quantity
  │   │     │     ├─ 失败 → CHAIN-001 fail；CHAIN-002..CHAIN-009 列入 notEvaluated，不再发后续请求
  │   │     │     └─ 成功 → CHAIN-001 pass；继续 CHAIN-002（chainId 与配置比对，不匹配也继续读取 token）
  │   │     ├─ POST eth_call({to: asset, data: selector}, "latest") ×5：
  │   │     │     name() / version() / decimals() / DOMAIN_SEPARATOR() / symbol()
  │   │     │     └─ 解码：动态 string、bytes32 string、bytes32、uint256；空/畸形返回结构化错误
  │   │     │  规则：CHAIN-003 name、CHAIN-004 version（revert/空 → warn）、CHAIN-005 decimals、
  │   │     │        CHAIN-006 DOMAIN_SEPARATOR 与本地期望逐字节比较、CHAIN-007 symbol（仅 warn）
  │   │     ├─ POST eth_getCode([asset, "latest"]) → CHAIN-008：
  │   │     │     ├─ 非空 hex → pass（记录 codeBytes + 前 32 字节 codePrefix/截断标记，
  │   │     │     │   并在本地对完整字节码计算 Keccak-256 → onChain.assetCodeHash；完整字节码不入报告）
  │   │     │     └─ 0x / JSON-RPC error / HTTP 非 200 / 畸形 → fail
  │   │     └─ POST eth_getStorageAt([asset, EIP1967_IMPLEMENTATION_SLOT, "latest"]) → CHAIN-009：
  │   │           ├─ RPC/HTTP/JSON 失败 → warn（无法检测代理；proxy 字段为 null）
  │   │           ├─ 非 32 字节 hex / 高 12 字节非零 → fail
  │   │           ├─ 全零 → pass（非 EIP-1967 代理/未设置实现槽；不再发请求）
  │   │           └─ 非零左填充地址 → implementation = 低 20 字节（小写）；
  │   │                 POST eth_getCode([implementation, "latest"])：有代码 → pass；0x/失败/畸形 → fail
  │   └─ 返回单 RPC ChainCheckReport（crossCheck: null；不含 CHAIN-010）
  ├─ 单 RPC（列表长度 1）：notEvaluated += {id:"CHAIN-010", reason:"仅提供一个 RPC，未执行交叉验证"}；返回
  ├─ 主 RPC（第 1 个）：传输/操作错误直接抛出 DoctorOperationalError(FETCH_FAILED) → 退出码 2（不查次级）
  ├─ 次级 RPC（第 2..n 个，顺序执行）：DoctorOperationalError 被捕获，记录 error（不中止）；
  │   每个 RPC 归一为 CrossCheckRpcSummary{rpcUrl, ok, chainId, name, version, decimals, symbol,
  │   domainSeparator, assetHasCode, assetCodeBytes, assetCodeHash, proxy{...}, summary{...}, error?}
  ├─ evaluateCrossCheck(summaries)：仅 chainId !== null 的 RPC 参与字段比较；version 仅在 ≥2 个非 null 时比较；
  │   hex 字段（domainSeparator/assetCodeHash/proxy.implementation）小写比较 → comparedFields / discrepancies / verdict
  └─ 主报告 = 主 RPC 的 findings CHAIN-001..009 + CHAIN-010（pass/fail）+ crossCheck + 重算 summary
        （target / scope / rpc / onChain 均来自主 RPC；crossCheck 仅 ≥2 个 RPC 时为对象）
```

- 传输层失败（fetch 拒绝、超时、读取 body 失败）在主 RPC 上抛 `DoctorOperationalError(FETCH_FAILED)` → CLI 退出码 2；RPC 可达但 HTTP 非 200 / 非法 JSON / JSON-RPC error / 截断 / 规则不一致进入报告，有 fail 时退出码 1；仅 warn 时退出码 0（例如 `CHAIN-004` 的 `version()` revert 或 `CHAIN-009` 的 `eth_getStorageAt` RPC 失败）。
- 多 RPC 时：任一已比较字段不一致 → `CHAIN-010` fail（`discrepancies` 列出字段与 `{rpcUrl, value}`）；任一 RPC（含次级）`ok=false`（传输/操作错误，或自身单 RPC 检查有 fail）→ `CHAIN-010` fail（`failedRpcs` 列出 `{rpcUrl, error}`），即便没有字段差异；两者都无 → pass。`CHAIN-010` 只会 pass/fail。次级 RPC 的失败**不**产生 CLI 级错误（退出码 1 而非 2）；只有主 RPC 传输错误或任一非法 RPC URL 是退出码 2。`crossCheck` 只是对给定 RPC 返回值一致性的比较，不是独立信任源或多提供商核验。
- 只使用只读方法 `eth_chainId`、`eth_call`、`eth_getCode`、`eth_getStorageAt`，从不调用 `eth_sendRawTransaction`、`personal_*`、`eth_sign` 等写/签名方法，不发送任何凭证或 API key 请求头；不查询余额、不读取合约源码，`eth_getCode` 结果只保留字节数与前 32 字节摘要（完整字节码只在本地内存中计算 Keccak-256 哈希，不写入报告）。

### 3.5 `scanManifest` 数据流（manifest 批量未支付扫描 + 可选基线对比）

```
scanManifest({ file, timeoutMs, concurrency, config, fetchImpl, includeReports, baseUrlOverride, baseline?, failOnNew? })
  ├─ validate options（INVALID_OPTIONS）；normalize baseUrlOverride（INVALID_BASE_URL）
  ├─ failOnNew && baseline === undefined → BASELINE_REQUIRED（CLI 已先按用法错误 exit 2）
  ├─ loadScanManifestBaselineReport(baseline)（仅当给出 --baseline；在任何 manifest 校验/网络请求之前）
  │     ├─ 路径为空/文件缺失/不可读（含目录）→ BASELINE_READ_FAILED（exit 2）
  │     ├─ JSON.parse 失败 → BASELINE_INVALID（exit 2）
  │     └─ 结构校验失败（reportVersion !== 1、endpoints 非数组、summary 缺计数字段/verdict、
  │          endpoint 字段/status/findings 非法、status="error" 缺 error.code/message）→ BASELINE_INVALID（exit 2）
  ├─ parseManifestFile(file)
  │     ├─ FILE_READ_FAILED（exit 2）
  │     ├─ MANIFEST_INVALID（schema errors → exit 2，不发任何请求）
  │     └─ manifest（base_url 缺失且无 override → MANIFEST_NO_BASE_URL，exit 2）
  ├─ planEndpointTargets(manifest, baseUrlOverride)
  │     └─ buildEndpointUrl(baseUrl, path, example_request?.query)
  │           ├─ `{name}` 任意位置与 `/:name` 整段占位符 ← query[name] 原始值（string/有限 number/boolean，非空）
  │           ├─ 取用后从 query 移除；剩余原始类型 query 追加为查询参数
  │           ├─ 任一占位符未解析 → skipped + UNRESOLVED_PATH_PLACEHOLDER（不发请求）
  │           └─ new URL() 规范化；非 http/https → INVALID_ENDPOINT_URL
  ├─ mapWithConcurrency(plans, concurrency 1..16)
  │     ├─ scanned: scanUrl({ url, method, timeoutMs, config, fetchImpl })
  │     │     （不带 paymentHeader/generatePayment；不发送 example_request.headers/body）
  │     ├─ error: catch DoctorOperationalError/其他 → status=error + { code, message }
  │     └─ 结果按 manifest 下标预分配，输出顺序稳定
  ├─ 聚合 summary（endpointsTotal/scanned/skipped/error/pass/warn/fail/verdict）
  ├─ 若有基线：
  │     ├─ collectManifestIssues(current) / collectManifestIssues(baseline)
  │     │     ├─ scanned 端点：仅 warn/fail findings（pass 跳过），按报告顺序
  │     │     │     kind = finding-warn | finding-fail；severity = warning | error
  │     │     │     key = finding:<fail|warn>:JSON[大写 method, manifest path, ruleId]
  │     │     ├─ error 端点：kind = endpoint-error；severity = error；ruleId/title = null
  │     │     │     key = endpoint:error:JSON[大写 method, manifest path, errorCode]
  │     │     ├─ skipped 端点不参与
  │     │     └─ URL/host/port/query/message/endpoint index 不进入 key
  │     ├─ compareManifestIssues：按 key 多重集合计数；本次按规范顺序消费基线计数，
  │     │     前 min(本次, 基线) 次 → unchanged；剩余本次 → new；剩余基线（按基线顺序）→ fixed
  │     └─ report.options.failOnNew = failOnNew；report.baseline = { file, summary: {...基线 summary} }；
  │           report.comparison = { new[], fixed[], unchangedCount, newFails, newWarns,
  │                               resolvedFails, resolvedWarns, newErrors, resolvedErrors }
  └─ ManifestScanReport（无时间戳；顶层 notEvaluated 固定 X402-016/017/020/021；每个 scanReport.notEvaluated 可另含 X402-019 或 X402-021，且因未支付扫描总是含 X402-020/021；无基线时不含 baseline/comparison，options 不含 failOnNew）
```

- CLI 退出码：无 `--baseline` 或无 `--fail-on-new`：`summary.fail > 0 || summary.error > 0` → 1；否则 `--fail-on-warn && summary.warn > 0` → 1；否则 0。带 `--baseline --fail-on-new`：`comparison.newFails > 0 || comparison.newErrors > 0` → 1；否则 `--fail-on-warn && comparison.newWarns > 0` → 1；否则 0（旧问题不阻断，报告 `summary.verdict` 不改写）。CLI 级错误（文件/校验/选项/配置/base-url/基线读取或校验/`--out` 写入失败/`--fail-on-new` 无 `--baseline`）→ 2。
- `--include-reports` 才嵌入每个端点的完整 `ScanReport`；默认只嵌 `findings[]` 与 `scanSummary`。
- `--base-url` 是显式覆盖（本地 mock / 预发），报告 `target.base_url_source = "override"`。
- `--out <file>` 把 human/JSON/SARIF 报告写到文件（stdout 为空）；写入失败为 `OUTPUT_WRITE_FAILED`（exit 2，JSON/SARIF 模式结构化错误写到 stdout）。
- 基线对比是本项目设计（非官方规范）：`baseline.file` 原样记录 CLI 参数；比较不含时间戳，重复运行逐字节一致；不校验基线是否来自可信运行或同一服务版本；`BASELINE_*` 错误码不属于 `X402-*`/`X402-NET`，不进入报告规则或 SARIF 规则目录。human 报告在端点结果与 `未评估` 之后追加「基线对比」段（每类明细最多 20 条）；SARIF 的 `baselineState` 与 `comparison.new` 计数顺序一致，fixed 项只进入 `runs[0].properties["x402Doctor/baseline"]`。

### 3.6 `checkCatalog` 数据流（目录级 manifest 校验 + 可选基线对比，纯本地）

```
checkCatalog({ directory, failOnWarn, baseline?, failOnNew? })
  ├─ failOnNew && baseline === undefined → BASELINE_REQUIRED（CLI 已先按用法错误 exit 2）
  ├─ assertCatalogDirectory(directory)
  │     ├─ statSync ENOENT/ENOTDIR → DIRECTORY_NOT_FOUND（exit 2）
  │     ├─ 非目录 → NOT_A_DIRECTORY（exit 2）
  │     └─ 其他访问错误 → DIRECTORY_READ_FAILED（exit 2）
  ├─ loadBaselineReport(baseline)（仅当给出 --baseline）
  │     ├─ 路径为空/文件缺失/不可读（含目录）→ BASELINE_READ_FAILED（exit 2）
  │     ├─ JSON.parse 失败 → BASELINE_INVALID（exit 2）
  │     └─ 结构校验失败（reportVersion !== 1、files/catalogFindings 非数组、summary 缺计数字段
  │          或 verdict、files[]/issues[]/catalogFindings[] 字段类型错误）→ BASELINE_INVALID（exit 2）
  ├─ discoverManifestFiles(directory)
  │     ├─ readdirSync({withFileTypes}) 递归；跳过 .git 与 node_modules；不跟随符号链接目录
  │     ├─ 仅收集文件名 service.yaml 或 *.service.yaml（大小写不敏感）
  │     ├─ 读取失败 → DIRECTORY_READ_FAILED
  │     └─ 相对路径转 forward slash + 按 code unit 字典序排序；0 个 → CATALOG_EMPTY（exit 2）
  ├─ 对每个文件 parseManifestFile(abs)（复用 manifest.ts 的同一套规则，不新增 schema 规则）
  │     ├─ 相对路径、ok、name/status/network、base_url（仅有效 manifest 的 ParsedManifest 提供，否则 null）
  │     └─ errors[] / warnings[] / summary{errors,warnings}；文件不可读 → FILE_READ_FAILED（exit 2）
  ├─ buildCatalogFindings(files)
  │     ├─ CATALOG-DUPLICATE-NAME（severity error）：按 name 分组（含无效 manifest 中可读到的 name），
  │     │    组内文件数 > 1 → 每个重复 name 一条，files 按路径排序；按 name 字典序输出
  │     └─ CATALOG-NAME-PATH-MISMATCH（severity warning，启发式）：仅对 ok 且 name 非空的 manifest，
  │          相对路径有父目录且父目录最后一段 ≠ name → 一条；按文件顺序输出
  ├─ summary：filesTotal/filesPass/filesFail/errors/warnings/catalogFindings/catalogErrors/catalogWarnings
  │     verdict = fail 当且仅当 filesFail > 0 || catalogErrors > 0，否则 pass
  ├─ CatalogReport（无时间戳/随机数；scope = {staticManifestChecksOnly:true, networkRequestsSent:false, onChainSettlementVerified:false}）
  │     options = 无基线 {failOnWarn}；有基线 {failOnWarn, failOnNew}
  └─ 若有基线：
        ├─ collectCatalogIssues(current) / collectCatalogIssues(baseline)
        │     ├─ manifest：kind manifest-error/manifest-warning，key = manifest:<severity>:JSON[file, code, path]
        │     ├─ catalog：kind catalog-error/catalog-warning，files 排序，key = catalog:<severity>:JSON[code, name, files]
        │     └─ 规范顺序：files（相对路径排序）→ 每文件 errors 后 warnings → catalogFindings
        ├─ compareCatalogIssues：按 key 多重集合计数；本次按规范顺序消费基线计数，
        │     前 min(本次, 基线) 次 → unchanged；剩余本次 → new；剩余基线（按基线顺序）→ fixed
        └─ report.baseline = { file, summary: {...基线 summary} }；report.comparison =
              { new[], fixed[], unchangedCount, newErrors, newWarnings, resolvedErrors, resolvedWarnings }
```

- CLI 退出码：无 `--baseline` 或无 `--fail-on-new`：`verdict === 'fail'` → 1；否则 `--fail-on-warn && (summary.warnings + summary.catalogWarnings) > 0` → 1；否则 0。带 `--baseline --fail-on-new`：`comparison.newErrors > 0` → 1；否则 `--fail-on-warn && comparison.newWarnings > 0` → 1；否则 0（旧 issue 不阻断，报告 `summary.verdict` 不改写）。CLI 级错误（用法/`--fail-on-new` 无 `--baseline`/目录/空目录/文件读取/基线读取或校验/`--out` 写入失败）→ 2。
- `--format human|json|sarif`；`--out <file>` 将报告写入文件（stdout 为空），写入失败为 `OUTPUT_WRITE_FAILED`（exit 2，`--format json|sarif` 时结构化错误写到 stdout）。
- 目录级 findings 不是 X402 协议规则，不改变 `X402-001..021` 规则编号与 `rules` 目录；manifest 级错误沿用 `MF-*` 码。
- 基线对比是本项目设计（非官方规范）：key 不含 message/源码行号；`baseline.file` 原样记录 CLI 参数；比较不含时间戳，重复运行逐字节一致；不校验基线是否来自同一目录或可信运行。`BASELINE_*` 错误码不属于 `MF-*`/`CATALOG-*`/`X402-*`，不进入报告/SARIF 规则目录。
- 递归会读取目标目录下的所有子目录（跳过 `.git` 与 `node_modules`）；任一子目录不可读或任一发现的 manifest 不可读都会使整个命令以 exit 2 失败，而不是静默跳过。

### 3.7 `verifyManifest` 数据流（manifest 声明 vs 实际 402 challenge，仅未支付请求）

```
verifyManifest({ file, timeoutMs, config, fetchImpl, baseUrlOverride })
  ├─ validate timeoutMs 1..600000（INVALID_OPTIONS）；normalize baseUrlOverride（INVALID_BASE_URL，复用 scan-manifest.normalizeBaseUrlOverride）
  ├─ parseManifestFile(file)
  │     ├─ FILE_READ_FAILED（exit 2）
  │     ├─ MANIFEST_INVALID（schema errors → exit 2，不发任何请求）
  │     └─ manifest（无 base_url 且无 override → MANIFEST_NO_BASE_URL，exit 2）
  ├─ planEndpointTargets(manifest, overrideBaseUrl)   // 复用 scan-manifest：占位符/query/跳过
  │     └─ 未解析占位符 → skipped（无 findings、无请求、summary.verdict="skipped"）
  ├─ mapWithConcurrency(plans, 4)（结果按 manifest 下标预分配，顺序稳定）
  │     ├─ scanUrl({ url, method, timeoutMs, config, fetchImpl })
  │     │     （不带 paymentHeader/generatePayment；仅 Accept/User-Agent；redirect: manual；128 KiB body 上限；不发送 example_request.headers/body）
  │     │     ├─ throw FETCH_FAILED / BODY_READ_FAILED → status=error、httpStatus=null、
  │     │     │     findings=[LIVE-001 fail(REQUEST_FAILED)]、error={code,message}、error 端点其他检查列入 notEvaluated
  │     │     └─ ScanReport → toLiveObservation()（challengeParseable = decodeErrors 为空 && x402Version 非空 && optionCount > 0；
  │     │           options[] 取 network/payTo/amount；amount 为 v2 amount / v1 maxAmountRequired）
  │     ├─ evaluateLiveChecks(context, observation)（纯函数，返回有序 findings）：
  │     │     ├─ LIVE-001: status!==402 → fail NON_402_STATUS；402 但 !challengeParseable → fail CHALLENGE_UNPARSEABLE；否则 pass
  │     │     │     └─ 非 pass → 只返回 [LIVE-001]；端点 status=error、error.code=NON_402_STATUS|CHALLENGE_UNPARSEABLE
  │     │     ├─ matched = options 中 resolveChain(network, version, config) === manifest.network
  │     │     ├─ LIVE-002: 无 matched → warn NO_NETWORK_MATCH；否则每个 matched 的 payTo 必须为合法地址且 sameAddress(manifest.pay_to)
  │     │     ├─ LIVE-003: matched 非空 → pass；否则 fail NETWORK_MISMATCH（列出原始/解析网络）
  │     │     ├─ LIVE-004: 无 matched → warn NO_NETWORK_MATCH；否则每个 matched 的 amount 必须匹配 ^(0|[1-9][0-9]*)$，
  │     │     │            formatUnits(BigInt(amount), config.chains[manifest.network].decimals) 去尾零后严格等于 price_usd 去尾零
  │     │     └─ LIVE-005: baseUrlSource==='manifest' 或 override 归一化后等于 manifest.base_url → pass；否则 warn
  │     │                  （BASE_URL_OVERRIDDEN / MANIFEST_BASE_URL_MISSING；manifestBaseUrlRequested=false）
  │     └─ endpoint：status = LIVE-001 pass ? "verified" : "error"；challengeVersion = challengeParseable ? x402Version : null；
  │           summary{pass,warn,fail,total,verdict: pass|warn|fail（skipped 为 "skipped"）}
  └─ 聚合：summary{endpointsTotal, verified, skipped, errors, pass, warn, fail, verdict = fail>0||errors>0 ? "fail" : "pass"}；
        skipped[]；notEvaluated[]（error 端点：LIVE-002..005；skipped 端点：LIVE-001..005）；
        target{manifestFile, name, baseUrl(manifest 声明，draft 可为 null), network, payTo, overrideBaseUrl?}；
        scope{liveNetworkRequests:true, unpaidRequestsOnly:true, paymentsSent:false, onChainSettlementVerified:false}；
        options{timeoutMs, concurrency:4}；无时间戳/随机数
```

- CLI 输出：`--format human|json|sarif`（2026-12-27 新增 SARIF 2.1.0 与 `--out <file>`；`--out` 时 stdout 为空，写失败 `OUTPUT_WRITE_FAILED` → exit 2）。退出码：`fail > 0 || errors > 0` → 1；否则 `--fail-on-warn && warn > 0` → 1；否则 0。CLI 级错误（文件/校验/无 base_url/坏 base-url/坏配置/选项/输出写入失败）→ 2；`--format json|sarif` 时运营错误以 `{ "error": { "code", "message" } }` 写到 stdout（用法错误走 stderr），不输出 SARIF 日志。`buildVerifyManifestSarif(report)` 见 §3.8。
- `verifyManifest` 只比对 `pay_to` / `network` / `amount`（v1 `maxAmountRequired`）与 manifest 声明；不运行 21 条 `X402-*` 规则，`LIVE-*` 不进入 `rules` 命令目录与其他命令的 SARIF 规则目录（仅 `verify-manifest --format sarif` 的 `driver.rules` 固定列出 `LIVE-001..LIVE-005`）。`skipped` 端点不贡献 pass/warn/fail，也不单独使 verdict/退出码失败；`notEvaluated` 只是说明，不阻断。
- 无匹配 manifest 网络的 accepts 选项时 `LIVE-002`/`LIVE-004` 记 `warn`（`NO_NETWORK_MATCH`，「无法确认」），真正失败由 `LIVE-003` fail 报告；有多匹配选项时要求**全部**一致才 pass。
- `--base-url` 覆盖到与 `manifest.base_url` 不同的目标时 `LIVE-005` 记 `warn`（`--fail-on-warn` 会因此让退出码为 1），明确表示未校验 manifest 声明的 `base_url` 本身。

### 3.8 SARIF 2.1.0 映射

```
buildManifestScanSarif(report) / buildScanSarif(report) / buildCatalogSarif(report) / buildVerifyManifestSarif(report)
  / buildFacilitatorSarif(report) / buildChainCheckSarif(report)
  ├─ 顶层 {$schema: json.schemastore.org/sarif-2.1.0.json, version: "2.1.0", runs: [run]}
  ├─ driver { name, version, informationUri, rules[] }
  │     └─ 仅包含结果中出现的 X402 规则（按 RULE_DEFINITIONS 顺序）+ 可选合成 X402-NET
  │        + check-catalog 的 MF-*（MANIFEST_SARIF_RULES 顺序）与 CATALOG-*（CATALOG_SARIF_RULES 顺序）
  │        + verify-manifest 始终包含 LIVE_SARIF_RULES（LIVE-001..LIVE-005，按 LIVE_RULE_DEFINITIONS 顺序；
  │          LIVE-005 defaultConfiguration.level = "warning" 且 properties.warnOnly = true，其余 "error"）
  │        + facilitator 始终包含 FAC_SARIF_RULES（FAC-001..FAC-007；FAC-007 defaultConfiguration.level = "warning"
  │          且 properties.warnOnly = true，其余 "error"；properties = { group: "facilitator", when: "get-supported", title }）
  │        + chain-check 始终包含 CHAIN_SARIF_RULES（CHAIN-001..CHAIN-010；仅 CHAIN-007 默认 "warning" 且 warnOnly = true；
  │          CHAIN-004 与 CHAIN-009 既可 fail 也可 warn → 默认 "error"，result 级别按 finding 状态映射；其余 "error"；
  │          properties = { group: "chain", when: "read-only-rpc", title }）
  ├─ results[]
  │     ├─ finding.status === "fail" → level "error"；"warn" → "warning"；pass 不输出
  │     ├─ scan-manifest 位置：artifactLocation.uri = toSarifUri(manifest.file)，startLine 1
  │     ├─ verify-manifest 位置：artifactLocation.uri = toSarifUri(target.manifestFile)，startLine 1；
  │     │     skipped 端点无 finding 因而不产生 result；pass 不输出；端点 error 的 LIVE-001 fail finding 输出为 LIVE-001 error result
  │     ├─ facilitator 位置：artifactLocation.uri = toSarifUri(target.supportedUrl)（探测的 /supported URL），startLine 1；
  │     │     results 只含非 pass finding；properties = { ruleId, title, status, httpStatus, targetUrl, evidence }
  │     ├─ chain-check 位置：artifactLocation.uri = toSarifUri(target.rpcUrl)（主 RPC URL），startLine 1；
  │     │     results 只含非 pass finding（单 RPC 时 CHAIN-010 在 notEvaluated 因而不产生 result；多 RPC 时非 pass 的
  │     │     CHAIN-010 也会输出，properties 另有 crossCheck = { rpcCount, comparedFields, discrepancies, verdict }）；
  │     │     properties = { ruleId, title, status, network, label, chainId, asset, rpcUrl, evidence }
  │     ├─ scan 位置：artifactLocation.uri = target URL
  │     ├─ check-catalog：每条 manifest error/warning 一个 result（startLine 1，uri = 相对 manifest 路径），
  │     │    重复 name 一条 result（指向首个文件，properties.files 列出全部），目录名不一致一条 warning result
  │     ├─ check-catalog --baseline：每条 result 加 baselineState（"new"|"unchanged"，按 collectCatalogIssues
  │     │    规范顺序消费 comparison.new 计数：前 total-new 次 unchanged，其余 new）；fixed 不生成 result
  │     ├─ scan-manifest --baseline：每条 result 加 baselineState（"new"|"unchanged"，按 collectManifestIssues
  │     │    规范顺序消费 comparison.new 计数：前 total-new 次 unchanged，其余 new，含 X402-NET 结果）；fixed 不生成 result
  │     ├─ message.text：中文 title + 说明 + 证据摘要（FAC/CHAIN 为 stableStringify(evidence) 截断到 220 字符 + "…"）
  │     ├─ properties：端点 index/method/path/url、httpStatus、title、status、evidence（verify-manifest 另有 reason、
  │     │    端点 error 时 error{code,message}；catalog 为 file/code/path/name/files；facilitator/chain-check 见上）
  │     └─ partialFingerprints["x402Doctor/v1"] = keccak256(stableStringify(...)).slice(0,34)
  │           verify-manifest 哈希输入 = { ruleId, method, path(manifest 原始 path), status, reason(evidence.reason) }
  │           （不含 message 与解析后 URL，换 --base-url 主机/端口仍稳定）
  │           facilitator/chain-check 哈希输入 = { ruleId, status }（不含时间戳、message、主机/端口）
  ├─ endpoint.status === "error" → X402-NET result（仅 scan-manifest；level error，properties.error）
  ├─ 有结果时 artifacts 列出对应 artifact URI（去重、按出现顺序）；verify-manifest/facilitator/chain-check 全为 pass（或 notEvaluated）时无 artifacts
  ├─ check-catalog --baseline 时 runs[0].properties["x402Doctor/baseline"] = {file, newCount, fixedCount,
  │     unchangedCount, newErrors, newWarnings, resolvedErrors, resolvedWarnings, fixed[]}
  └─ scan-manifest --baseline 时 runs[0].properties["x402Doctor/baseline"] = {file, newCount, fixedCount,
        unchangedCount, newFails, newWarns, resolvedFails, resolvedWarns, newErrors, resolvedErrors, fixed[]}
```

- `X402-NET` 不属于 21 条协议规则（`properties.synthetic: true`），只在 `scan-manifest` 出现端点请求错误时加入 `driver.rules`。`X402-018..021` 的 warn 结果映射为 `level: "warning"`，其 `defaultConfiguration.level` 也为 `"warning"`。
- `facilitator --format sarif` 的 `automationDetails.id` 为 `x402-doctor/facilitator`，使用独立的 `FAC-*` 命名空间（固定 7 条，`FAC-007` 仅 warn → 默认 `warning` + `warnOnly`，其余默认 `error`，`ruleIndex` 0..6）。`chain-check --format sarif` 的 `automationDetails.id` 为 `x402-doctor/chain-check`，使用独立的 `CHAIN-*` 命名空间（固定 10 条，`CHAIN-007` 仅 warn → 默认 `warning` + `warnOnly`；`CHAIN-004`/`CHAIN-009` 可 fail 也可 warn → 默认 `error`，result 级别随 finding 状态；`ruleIndex` 0..9）。两者都只输出非 pass 的 finding，`message.text` 含中文 title、说明与证据摘要，`properties.evidence` 保留完整 evidence；`--out <file>` 与运营错误语义见 `src/cli.ts`（与 `verify-manifest` 一致）。
- `verify-manifest --format sarif` 的 `automationDetails.id` 为 `x402-doctor/verify-manifest`，使用独立的 `LIVE-*` 命名空间：`driver.rules` 始终 5 条（`LIVE_SARIF_RULES` 由 `LIVE_RULE_DEFINITIONS` 生成，`properties = { group: "live", when: "unpaid-probe", title, warnOnly? }`），`ruleIndex` 为 0..4；`results` 只包含非 pass 的 LIVE finding（`fail → error`、`warn → warning`），`message.text = "[METHOD manifestPath] ${finding.title}：${finding.message}"`（中文说明 + 关键证据摘要，不含请求头/凭证）；`properties` 含 `endpointIndex`/`endpointMethod`/`endpointPath`/`endpointUrl`/`httpStatus`/`title`/`status`/`reason`/`evidence`（端点 error 另有 `error`）。`LIVE-005` 仅 warn，因此 `defaultConfiguration.level` 为 `"warning"`。
- `check-catalog` 的 `MF-*` 规则元数据在 `src/sarif.ts` 的 `MANIFEST_SARIF_RULES` 中维护（`MF-PARSE`/`MF-TYPE`/`MF-REQUIRED`/`MF-VALUE`/`MF-CONDITIONAL`/`MF-UNKNOWN-KEY`，默认级别均为 error）；`CATALOG-DUPLICATE-NAME` 默认级别 error，`CATALOG-NAME-PATH-MISMATCH` 默认级别 warning（`properties.heuristic: true`）。manifest 校验结果只带 JSONPath（无源码行号），因此 `region.startLine` 固定为 1，`properties.path` 给出 JSONPath。
- SARIF 2.1.0 没有 `fixed` result 状态：`check-catalog --baseline` 与 `scan-manifest --baseline` 的 fixed 项不输出为 result，只记录在 `runs[0].properties["x402Doctor/baseline"]` 的计数与 `fixed[]` 明细中；`baselineState` 不影响 `partialFingerprints`/`locations`/`artifacts`/`ruleIndex`，`driver.rules` 仅含当前结果中的规则。
- 输出不含 pass；相同报告重复生成结果逐字节一致（fingerprint 稳定；基线模式亦无时间戳）。

## 4. 支付构造与验签

### 4.1 离线测试支付生成

```
accept + version + config + signer + nowSeconds + optional nonce
  ├─ scheme 必须为 "exact"
  ├─ network 必须解析为配置中的 Kite 链
  ├─ asset / payTo 必须为合法 20 字节地址；payTo 非零
  ├─ extra.name / extra.version 非空
  ├─ amount 字段由版本决定（v1 maxAmountRequired / v2 amount），正整数字符串
  ├─ validAfter = "0"；validBefore = now + validFor（默认取 maxTimeoutSeconds）
  ├─ nonce = 显式值 / scanner 随机 32 字节 / 库默认确定性派生
  ├─ domain = { name: extra.name, version: extra.version, chainId, verifyingContract: asset }
  ├─ digest = keccak256(0x1901 || domainSeparator || hashStruct(TransferWithAuthorization))
  ├─ signer.signTypedData(...) → 65 字节签名
  ├─ 自检：parseSignatureHex、recoverAddress(digest) == signer.address
  └─ v2: { x402Version:2, [resource], accepted, payload:{signature,authorization} }
     v1: { x402Version:1, scheme, network, payload:{signature,authorization} }
```

`verifyingContract` 永远是 `asset`（代币合约）。`validAfter = 0` 与确定性 nonce 派生的默认库行为面向夹具；scanner 在 CLI 场景为每次生成覆盖随机 nonce，避免与之前扫描的 nonce 冲突。

### 4.2 Mock Facilitator 验签

`verifyExactEvmPayment` 的检查顺序（遇到第一处失败即返回原因）：

1. `invalid_requirements` / `unsupported_scheme` / `unsupported_network`
2. `invalid_requirements_asset` / `unsupported_asset` / `invalid_requirements_pay_to` / `invalid_requirements_amount` / `invalid_requirements_extra`
3. `invalid_payment_payload` / `unsupported_payment_version` / `missing_accepted` / `accepted_mismatch` / `accepted_extra_mismatch`
4. `invalid_signature_format` / `invalid_authorization` / `invalid_authorization_from` / `invalid_authorization_to` / `authorization_to_mismatch`
5. `invalid_authorization_value` / `authorization_value_mismatch`
6. `invalid_authorization_window` / `authorization_not_yet_valid` / `authorization_expired`
7. `invalid_nonce` / `nonce_already_used`
8. `eip712_encoding_error` / `invalid_signature`

重放键为 `network|from|nonce`（小写）。`/verify` 不写入已用集合；`/settle` 成功后才写入。`verify` 与 `settle` 都重新做完整验签，因此不依赖调用顺序。

**v1 适配器 `verifyExactEvmPaymentV1(paymentPayload, requirements, options)`：**

- `requirements` 必须是 **v2 等价**字段（CAIP-2 `network`、`amount`、`asset`、`payTo`、`extra`）；v1 卖方由 `offeredRequirement()` 映射后传入。
- 输入 `paymentPayload` 形状为 `{ x402Version: 1, scheme, network: <v1 短名>, payload: { signature, authorization } }`；`x402Version !== 1` → `unsupported_payment_version`；非对象 → `invalid_payment_payload`。
- 通过 `config.v1Aliases` 解析短网络名，构造 v2 等价 `accepted`（`scheme`/`network` 取自 v1 信封，`asset`/`amount`/`payTo`/`extra` 取自 `requirements`）后调用 `verifyExactEvmPayment`；因此 scheme 不匹配、未知别名或别名指向另一条链 → `accepted_mismatch`，其余验签/时间窗/重放/`authorization_*` 错误原因与 v2 完全一致。
- 原 `verifyExactEvmPayment` 未修改：仍只接受 `x402Version: 2` 且要求 `accepted` 对象。

## 5. Mock 卖方流程

```
POST/GET /v1/weather, /v1/leaky or /v1/sloppy
  ├─ 无 PAYMENT-SIGNATURE / X-Payment → 402 + PAYMENT-REQUIRED（合规 challenge）
  │     ├─ weather/leaky：Cache-Control: no-store + ACAO: * + Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE
  │     ├─ sloppy：Cache-Control: public, max-age=60 + ACAO: *，故意无 Expose-Headers（X402-018/019 warn）
  │     └─ 付费 200 响应：weather/leaky 重复合规头（X402-020/021 pass；leaky 因回显不评估）；sloppy 故意保持差头（X402-020/021 warn）
  ├─ decodePaymentPayload 失败 → 402 + 新 challenge（error: invalid_payment_payload）
  ├─ accepted 与当前 offered requirement 不一致 → 402 + 新 challenge（payment_requirements_mismatch）
  ├─ POST /v2/verify（同一 localhost 服务）
  │     └─ isValid !== true → 402 + 新 challenge（payment_rejected + reason）
  ├─ 转发 mock 上游 /__mock/upstream
  │     ├─ clean：仅 accept + 服务端注入的 x-mock-upstream-auth；剥离客户端凭证
  │     └─ leaky：故意转发 payment-signature 等头；上游在 debugEcho 回显
  ├─ 上游非 2xx → 502，不调用 /settle
  ├─ POST /v2/settle
  │     └─ 失败 → 502（无 PAYMENT-RESPONSE）
  └─ 200 + 上游 body + PAYMENT-RESPONSE: base64(settle JSON)
        + Cache-Control: no-store + ACAO: * + Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE（sloppy 例外，见上）
```

- 只有上游成功（<400）后才 settle，符合官方仓库 README 的“先确认上游成功，再结算”说明。
- `/v1/broken` 不进入支付流程，始终返回故意不合规的 challenge（带 `Cache-Control: no-store`、无 ACAO，因此 `X402-018` pass、`X402-019` notEvaluated）。
- 观测数据在内存中：`state.upstreamRequests` 保留收到的头（供测试断言），`/__mock/observations` 只返回头名列表与布尔标志，不返回值。

### 5.1 v1 卖方流程

```
/v1/weather-v1
  ├─ 只读取 X-Payment（忽略 PAYMENT-SIGNATURE）
  ├─ 无 X-Payment → 402 + JSON body x402 v1 challenge（x402Version:1、accepts:[{scheme,network:kite-testnet/kite-mainnet,maxAmountRequired,resource,description,mimeType,payTo,maxTimeoutSeconds,asset,extra}]）
  │     └─ 响应头：Cache-Control: no-store、ACAO: *、Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE（X402-018/019 pass）
  ├─ decodePaymentPayload 失败 → 402 v1 challenge body + { error: invalid_payment_payload, reason }
  ├─ x402Version !== 1 → 402 + { error: invalid_payment_payload, reason: UNSUPPORTED_PAYMENT_VERSION }
  ├─ scheme !== exact 或短网络别名解析后不等于本 mock 链 → 402 + { error: payment_requirements_mismatch }（不调用 facilitator）
  ├─ POST /v2/verify { x402Version: 1, paymentPayload, paymentRequirements: v2 等价 offeredRequirement() }
  │     └─ isValid !== true → 402 v1 challenge body + { error: payment_rejected, reason: invalidReason }
  ├─ 转发 mock 上游 /__mock/upstream?via=weather-v1（仅 accept + 服务端注入 x-mock-upstream-auth；不转发 X-Payment 等客户端凭证）
  ├─ 上游非 2xx → 502，不 settle
  ├─ POST /v2/settle { x402Version: 1, paymentPayload, paymentRequirements: v2 等价 offeredRequirement() }
  │     └─ 失败 → 502（无 X-PAYMENT-RESPONSE）
  └─ 200 + 上游 body + X-PAYMENT-RESPONSE: base64(settle JSON，含 mock:true / simulated:true / 未上链说明)
        + Cache-Control: no-store、ACAO: *、Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE（X402-020/021 pass）
```

- `/v1/weather-v1` 与 v2 卖方共用同一 `MockState`：`/__mock/reset` 同时清空 v1 的已用 nonce、合成交易与观测记录。
- v1 被拒重试返回的 402 body 仍是合法 v1 challenge（附带 `error`/`reason`/`mock` 字段），不包含凭证/nonce/签名。

## 6. 安全不变量

1. **初始探测永远不带凭证**：`scanUrl` 的首次请求只含 `Accept` / `User-Agent`。
2. **不跟随重定向**：所有请求 `redirect: "manual"`，避免把付费头转发到其他源。
3. **凭证不进报告**：`ScanReport` 不包含 `paymentHeader`、签名、nonce 或原始 `PAYMENT-RESPONSE`；`paidProbe.paymentResponseSummary` 仅白名单字段。
4. **回显检测只输出位置**：`echoLocations` 形如 `body` / `header:<name>`；不会输出匹配到的值。
5. **超时与大小限制**：每个请求独立 `AbortController` 超时（默认 8000 ms）；body 读取默认上限 128 KiB，超限截断并取消流。
6. **仅 http/https**：其他协议直接拒绝。
7. **默认不联网**：自动化测试全部离线（使用 `127.0.0.1` 临时端口或注入离线 fetch），`scan`/`mock`/`check-manifest`/`check-catalog`/`rules` 不对任何外部域名发请求；`check-catalog` 只读取本地目录与 manifest 文件（不发起任何 HTTP/RPC 请求，报告 `networkRequestsSent: false`）。显式联网只允许四个只读命令：`facilitator` 仅对用户指定（默认 `https://facilitator.pieverse.io/v2`）的 `/supported` 做一次 `GET`，不调用 `/verify` `/settle`；`chain-check` 仅向用户给定的 RPC URL（默认 `https://rpc-testnet.gokite.ai` / `https://rpc.gokite.ai`，或重复 `--rpc` 给出的多个 URL）发送只读 JSON-RPC `eth_chainId`、`eth_call(latest)`、`eth_getCode(latest)` 与 `eth_getStorageAt(latest)`，不签名、不广播交易、不发送凭证、不查询余额（多 RPC 时按参数顺序依次向每个 URL 发送，每 RPC 最多 9 次请求）；`scan-manifest` 仅对 manifest 中的端点（或 `--base-url` 覆盖后的主机）各发一次未支付 HTTP 请求（`method` 来自 manifest，`redirect: "manual"`，不带支付凭证，不发送 `example_request.headers/body`，`example_request.headers` 可能含敏感值故有意忽略）；`verify-manifest` 同样仅对 manifest 中的端点（或 `--base-url` 覆盖后的主机）各发一次未支付 HTTP 请求（复用 `scanUrl` 路径、固定并发 4），不携带凭证、不发送 `example_request.headers/body`、不调用 `/verify` `/settle`、不访问 facilitator/RPC。
8. **测试密钥公开**：`TEST_PAYER_PRIVATE_KEY` 从公开字符串派生并写在源码里；不可用于真实资金。
9. **`--config` 白名单**：拒绝未知键，避免拼写错误静默失效；覆盖值做类型/范围校验。
10. **联网命令只读且可审计**：`facilitator` 与 `chain-check` 的请求都使用 `redirect: "manual"`、独立 `AbortController` 超时与 body 上限；报告固定写出 `liveReadOnly: true`、`mutationsPerformed: false`、`onChainSettlementVerified: false`（`chain-check` 另含 `transactionsBroadcast: false`）。`chain-check` 会把 `--rpc` URL 原样写入 `target.rpcUrl`（多 RPC 时还写入 `crossCheck.rpcs[].rpcUrl`、`discrepancies[].values[].rpcUrl` 与 `CHAIN-010` 证据），使用带密钥的第三方 RPC 时请将报告视为敏感信息；`CHAIN-010` 只比较给定 RPC 返回值是否一致，不验证 RPC 诚实性。`scan-manifest` 报告固定写出 `scope = { liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false, readOnly: true }`；每一跳都复用 `scanUrl` 的独立超时（默认 8000 ms，可配）与 128 KiB body 上限，端点错误结构化记录为 `FETCH_FAILED` 等而不抛出，`--concurrency` 限制在 1–16。
11. **路径占位符不发畸形请求**：含未解析 `{name}` / `:name` 的端点直接 `skipped` 并记录结构化 `skipReason`，不会触发任何网络请求；替换值来自 `example_request.query` 且经 `encodeURIComponent` 编码。
12. **SARIF 只报告非 pass 项**：`--format sarif` 不输出 pass；端点请求错误映射为合成 `X402-NET`（error）；manifest 路径规范化为 SARIF URI（绝对路径 → `file://`）。
13. **响应头最小采集**：`scanUrl` 只从首次未支付响应与付费回放响应分别读取 `cache-control`、`access-control-allow-origin`、`access-control-expose-headers` 三个非敏感头，放入 `RuleContext.responseHeaders`（018/019）与 `PaidProbeObservation.responseHeaders` / 报告 `paidProbe.responseHeaders`（020/021）；不采集 `Set-Cookie`、`Authorization` 等其他响应头。`X402-018..021` 的证据只包含这三个头的原值与判定结果，`tests/header-hygiene.test.ts` 与 `tests/paid-response-hygiene.test.ts` 断言 `Set-Cookie` 与凭证值不会出现在报告中。
14. **v1 卖方不泄漏凭证**：`/v1/weather-v1` 发往 mock 上游的请求只带 `accept` 与服务端注入的 `x-mock-upstream-auth`，不转发 `X-Payment`；`/__mock/observations` 只记录头名与布尔值（`credentialHeaderNames`），不记录凭证值。v1 被拒/重放的 402 body 只含 `error`/`reason` 与公开 challenge 字段。
15. **SARIF 默认级别诚实映射**：仅 warn 的 `X402-018..021` 以及启发式的 `CATALOG-NAME-PATH-MISMATCH` 在 `tool.driver.rules[].defaultConfiguration.level` 中为 `"warning"`；其余可 fail 规则、`X402-NET`、`MF-*` 与 `CATALOG-DUPLICATE-NAME` 为 `"error"`。
16. **目录校验与协议规则隔离**：`check-catalog` 的目录级 findings（`CATALOG-DUPLICATE-NAME`、`CATALOG-NAME-PATH-MISMATCH`）与 manifest 校验码（`MF-*`）不占用 `X402-*` 编号，也不出现在 `rules` 目录；manifest 校验完全复用 `src/manifest.ts`，目录级逻辑只在 `src/check-catalog.ts` 中追加。相对路径统一 forward slash 并稳定排序，报告不含绝对路径（SARIF 的 `artifactLocation.uri` 为目录相对路径）。
17. **基线对比只读且可复现**：`check-catalog --baseline <file>` 与 `scan-manifest --baseline <file>` 都仅读取用户指定的本地 JSON 报告（不联网、不写基线、不修改当前目录/manifest），结构不符/不可读以 `BASELINE_READ_FAILED`/`BASELINE_INVALID` exit 2 拒绝（`scan-manifest` 在任何端点请求之前校验基线）；比较基于稳定 key（不含 message/行号；`scan-manifest` 还不含解析后 URL/host/port/query/端点顺序）与多重集合计数，`baseline.file` 原样记录输入路径，不写时间戳；`--fail-on-new` 只影响退出码，不改写 `summary.verdict` 或报告问题列表；SARIF 的 fixed 项只记录在 `runs[0].properties["x402Doctor/baseline"]`，不伪造 fixed result。`scan-manifest` 的 key 基于 manifest 的 `method` + 原始 `path`，修改 endpoint 方法/路径或规则集会使同一问题表现为 `fixed` + `new`。
18. **`verify-manifest` 的声明核验边界**：`LIVE-001`..`LIVE-005` 是独立于 `X402-*` / `FAC-*` / `CHAIN-*` 的命名空间（不进入 `rules` 目录或 SARIF）；`verify-manifest` 复用 `scan-manifest` 的 URL 规划（未解析占位符直接 `skipped`、不发请求；替换值经 `encodeURIComponent`）与 `scanUrl` 的未支付请求层（只发 `Accept`/`User-Agent`，不带任何支付头、不发送 `example_request.headers/body`、`redirect: "manual"`、独立超时、128 KiB body 上限、固定并发 4）。`LIVE-002`/`LIVE-004` 只比较解析后网络等于 manifest `network` 的 accepts 选项；无匹配项时记 `warn`（无法确认）而非 `fail`，由 `LIVE-003` fail 报告网络不一致。`LIVE-004` 只做 `amount / 10^decimals` 与 `price_usd` 的十进制精确比较（无浮点），不验证 `asset`/`extra`/`scheme` 或 `price_usd` 的业务合理性。`LIVE-005` 只 warn 不 fail：使用与 `manifest.base_url` 不同的 `--base-url` 时报告未校验声明的 `base_url` 本身；`skipped` 端点与 `notEvaluated` 不阻断退出码。报告固定写出 `scope = { liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false }`；`target` 只含 manifest/覆盖信息，不含时间戳或凭证。

`LIVE-001`..`LIVE-005` 在 `src/verify-manifest.ts` 的 `LIVE_RULE_DEFINITIONS` / `evaluateLiveChecks` 中独立维护，不占用 `X402-*` 编号，也不复用 `src/rules.ts` 的 `RuleContext`（仅复用 `RuleFinding` 形状与 `X402-*` 的 `pass/warn/fail + 中文说明 + evidence` 风格）。新增 LIVE 检查时沿用稳定 `LIVE-` ID、在 `verifyManifest` 的 `evaluateLiveChecks` 中只读观测数据（`LiveRequestObservation`），同步更新 `tests/verify-manifest.test.ts`、README §6.14 / §7.3 与 `docs/VERIFICATION.md` §2.12；不要将 manifest 声明核验逻辑塞进 `src/rules.ts` 的 21 条协议规则。修改 `scan-manifest.ts` 的 URL 规划或 `scanUrl` 的请求/解析行为会同时影响 `verify-manifest`，需运行两个测试文件。

## 7. 扩展规则

新增规则时：

1. 在 `src/rules.ts` 的 `RULE_DEFINITIONS` 添加带稳定 ID、分组、`when` 与 summary 的条目。
2. 实现评估器并注册到 `EVALUATORS`；返回 `null` 表示当前上下文不适用。
3. 使用 `makeFinding(id, status, message, evidence)`，证据中不放凭证。
4. 在 `tests/rules.test.ts` 增加 pass/warn/fail 分支测试；402 头部/响应头相关规则可放到 `tests/header-hygiene.test.ts`，付费响应头相关规则可放到 `tests/paid-response-hygiene.test.ts`，并在 `tests/scanner.test.ts` 或 mock 测试中增加端到端测试。
5. 更新 README 规则表与 `rules` 输出测试（ID 数量/顺序断言在 `tests/cli.test.ts`）。

规则 ID 只增不改；更改语义时请新增 ID 或提升主版本。

`CHAIN-001`..`CHAIN-010` 在 `src/chain-check.ts` 中独立维护（不复用 `src/rules.ts` 的 `RuleContext`）；新增链上检查时沿用稳定 `CHAIN-` ID、`pass/warn/fail` + `evidence` 结构与只读 JSON-RPC 白名单（`eth_chainId` / `eth_call` / `eth_getCode` / `eth_getStorageAt`），复用 `callRpc()` 统一辅助，并在 `tests/chain-check.test.ts`（或 `tests/chain-cross-check.test.ts`）与 README §7.1 同步补充。单 RPC 检查放在 `runSingleRpcCheck` 内以保证单 RPC 与多 RPC 交叉验证复用同一逻辑；`CHAIN-010` 只在 `rpcUrls.length >= 2` 时由 `checkChain` 追加，单 RPC 时列入 `notEvaluated`、`crossCheck: null`。

`src/sarif.ts` 的规则元数据直接从 `RULE_DEFINITIONS` 派生（`shortDescription` = `title`，`fullDescription` = `summary`），新增可 fail 的 X402 规则无需修改 SARIF 生成器；若新增“仅 warn”规则，请同步更新 `WARN_ONLY_RULE_IDS` 使其 `defaultConfiguration.level` 为 `"warning"`；只有新增“合成操作规则”（如 `X402-NET`）时才需要显式加入。`src/scan-manifest.ts` 与 `src/check-catalog.ts` 都复用 `parseManifestFile`，修改 manifest schema 校验（`src/manifest.ts`）时请同步确认类型化字段仍与官方 schema 一致，并在 `src/sarif.ts` 的 `MANIFEST_SARIF_RULES` 中为任何新增 `MF-*` 码补充元数据。

`check-catalog` 的目录级检查在 `src/check-catalog.ts` 的 `buildCatalogFindings` 中维护；新增目录级 finding 时请沿用 `CATALOG-*` 码与 `severity: "error"|"warning"` 结构，在 `src/sarif.ts` 的 `CATALOG_SARIF_RULES` 增加对应元数据，并同步更新 `tests/check-catalog.test.ts` 与 README §6.7.1 / §7.2。不要将目录级问题放进 `X402-*` 编号。基线对比的 key/多重集合/基线校验逻辑位于 `src/check-catalog.ts` 的 `manifestIssueKey`/`catalogFindingKey`/`compareCatalogIssues`/`loadBaselineReport`/`catalogIssueBaselineStates`；修改 key 组成或匹配规则会改变已有基线的 `new`/`fixed` 判定，属于兼容性变更，需同步更新 `tests/catalog-baseline.test.ts` 与 README §6.7.1「基线对比」/ `docs/VERIFICATION.md` §2.11。新增 `BASELINE_*` 错误码时只属于 CLI 运维错误，不加入 SARIF/manifest 规则目录。`scan-manifest` 的基线对比逻辑位于 `src/scan-manifest.ts` 的 `manifestFindingKey`/`manifestEndpointErrorKey`/`collectManifestIssues`/`compareManifestIssues`/`computeManifestComparison`/`loadScanManifestBaselineReport`/`manifestIssueBaselineStates`；修改 key 组成（method/path/ruleId/status/errorCode）或 `pass`/`skipped` 是否参与的口径会改变已有基线的 `new`/`fixed` 判定，属于兼容性变更，需同步更新 `tests/scan-manifest-baseline.test.ts`、README §6.12「基线对比」与本文件 §3.5/§3.8。`verify-manifest` 复用 `scan-manifest` 的 URL 规划（`planEndpointTargets`/`buildEndpointUrl`/`normalizeBaseUrlOverride`/`mapWithConcurrency`），修改这些导出函数会同时影响 `scan-manifest` 与 `verify-manifest`。

## 8. 分发：单文件二进制与 Docker 镜像

分发流程复用同一个 CLI 入口 `src/cli.ts` 与零依赖源码树，不引入第二套代码路径：

```
scripts/build-binary.sh [--outfile <path>] [--clean] [--smoke]
  └─ ( cd "$WORK_TMP" && bun build --compile src/cli.ts --outfile dist/x402-doctor )
       ├─ 内嵌 Bun 1.4.5 运行时 + 26 个打包模块（无 node_modules、无 tsconfig.json）
       ├─ 默认产物 dist/x402-doctor（.gitignore 忽略 dist/、*.bun-build）
       └─ 临时工作目录由 EXIT trap 删除（Bun 1.4.5 会在编译 cwd 留下 .<hash>-00000000.bun-build）

scripts/smoke-binary.sh [--bin <path>] [--mode all|quick|e2e]
  ├─ quick: --version / --help / rules --format json（21 条）/ check-manifest / check-catalog / exit 2
  └─ e2e:   <bin> mock --port 0 → 解析 Base URL → <bin> scan（clean 17 pass、--generate-payment 21 pass、broken 7 fail exit 1）
            只访问 127.0.0.1；EXIT/INT/TERM trap 停止 mock 并删除临时目录

Dockerfile（多阶段）
  ├─ FROM oven/bun:1.4.5 AS build   COPY package.json, src/ → bun build --compile → /out/x402-doctor
  └─ FROM gcr.io/distroless/base-debian12:nonroot
       COPY --from=build /out/x402-doctor /usr/local/bin/x402-doctor
       USER nonroot:nonroot / ENTRYPOINT ["x402-doctor"] / CMD ["--help"]
```

- **单一实现**：编译产物与 `bun src/cli.ts` 共用 `main()` 与 `if (import.meta.main)` 入口；`bun build --compile` 下 `import.meta.main` 为真，进程退出码通过 `process.exit(code)` 传递（`scan` 失败退出 1、用法/操作错误退出 2），`Bun.serve`（`mock`）、`Bun.YAML`（`manifest`）与本地密码学在单文件二进制中均可用（由 `scripts/smoke-binary.sh` 实测）。
- **运行时不联网**：二进制与镜像内的 `scan`/`mock`/`check-manifest`/`check-catalog`/`rules` 与直接用 Bun 运行完全相同（离线命令不访问外网；联网命令仍需显式调用并遵循 §6 的不变量）。Docker 运行阶段为 distroless、非 root、无 shell；`docker build` 阶段需要拉取固定标签的 `oven/bun:1.4.5` 与 `gcr.io/distroless/base-debian12:nonroot`。仓库没有 `tsconfig.json`，Dockerfile 不复制它，也不执行依赖安装步骤。
- **测试分层**：`tests/distribution.test.ts` 只做快速的静态检查（脚本可执行/严格模式/参数与 trap、`Dockerfile` 阶段与基础镜像、`.dockerignore`/`.gitignore`、`package.json` scripts 与零依赖、workflow jobs），**不在** `bun test` 内执行 `bun build --compile` 或 `docker build`；真正的编译/构建与冒烟由 CI 的 `binary` / `docker` job 以及本地 `bun run build:binary` / `bun run smoke:binary` / `docker build` 完成（验证记录见 `docs/VERIFICATION.md` §2.14）。
- **边界**：产物为单平台原生二进制（约 85–105 MB，内嵌 Bun 运行时），未签名/未 strip；CI 目前只构建 linux/x64 二进制与 linux/amd64 镜像；镜像未推送到 registry，未做多架构/SBOM/签名。修改 `src/cli.ts` 的入口或退出码逻辑时，需同时确认 `scripts/smoke-binary.sh` 的断言（21 条规则、17/21/7 计数、退出码 0/1/2）仍然成立。

## 9. CI 可选联网只读任务（`live-readonly`，2026-12-30）

`live-readonly` 是 workflow 中唯一会访问外部网络的 job，**仅手动触发、显式同意联网**：

```
workflow_dispatch inputs:
  url    (string,  default '')      → scan job 仅在 inputs.url != '' 时运行
  format (choice,  default human)   → scan job 的报告格式
  live   (boolean, default false)   → live-readonly job 仅在 inputs.live == true 时运行
（无 schedule；push / pull_request 事件下 inputs 为空，scan 与 live-readonly 都不会运行）

workflow_dispatch (live=true, url 为空)
  ├─ tests / binary / docker : 与 push 相同的离线 job
  ├─ scan                    : skipped（inputs.url == ''）
  └─ live-readonly           : if: github.event_name == 'workflow_dispatch' && inputs.live == true
       checkout → oven-sh/setup-bun@v2 (bun-version: 1.4.5)
       → bash scripts/live-readonly.sh live-reports
            ├─ bun src/cli.ts facilitator --format json --out live-reports/facilitator.json
            ├─ bun src/cli.ts chain-check --network testnet --format json --out live-reports/chain-check-testnet.json
            └─ bun src/cli.ts chain-check --network mainnet --format json --out live-reports/chain-check-mainnet.json
       → actions/upload-artifact@v4 (if: always(), name: live-readonly-reports, path: live-reports/)
```

- **触发与隔离**：`live-readonly` 的 `if` 为 `github.event_name == 'workflow_dispatch' && inputs.live == true`；`scan` 的 `if` 为 `github.event_name == 'workflow_dispatch' && inputs.url != ''`。`tests`、`binary`、`docker` 不带事件条件，保持原有行为（不调用 `facilitator` / `chain-check` / `live-readonly.sh`，也不引用外部 URL）。workflow 没有 `schedule` 触发器。
- **只读不变量**：脚本只运行两个已文档化的只读命令，复用 `src/facilitator-check.ts`（单次 `GET /supported`，不跟随重定向、无凭证）与 `src/chain-check.ts`（每个网络最多 9 次只读 JSON-RPC：`eth_chainId`、5 次 `eth_call(latest)`、`eth_getCode(latest)`、`eth_getStorageAt(EIP-1967 槽, latest)`，实现槽非零时至多再 1 次 `eth_getCode(implementation)`）。脚本不包含 `--payment` / `--generate-payment` / `/verify` / `/settle` / 签名或广播命令，也不生成 SARIF（避免额外网络请求；artifact 为三份 JSON 报告）。
- **退出码与失败语义**：`run_check` 用 `if cmd; then code=0; else code=$?; fi` 捕获每条命令的真实退出码，`set -euo pipefail` 不会因单条失败提前中止；三条都执行后，任一非 0（1 = 规则 fail，2 = 运营错误如 `FETCH_FAILED`）使脚本 `exit 1`，job 如实失败；没有 `|| true` 或 `continue-on-error`。`upload-artifact` 步骤带 `if: always()`，因此失败的 run 仍会上传已写出的报告（`if-no-files-found: warn`）。
- **网络前提**：GitHub 托管 runner 必须能出站访问 `facilitator.pieverse.io`、`rpc-testnet.gokite.ai` 与 `rpc.gokite.ai`；任一主机不可达时对应命令以 `FETCH_FAILED`（exit 2）失败，脚本仍继续尝试其余命令并在日志中逐个记录退出码，job 结论为 failure（不掩盖、不重试、不伪造成功）。真实托管结果见 `docs/VERIFICATION.md` §2.16。
- **测试分层**：`tests/live-workflow.test.ts` 只做静态 YAML/脚本文本断言与 fake `bun` 编排测试（离线，验证命令顺序、`--format json --out <out>/<name>.json` 参数、全失败仍尝试三条、任一失败脚本退出 1、`--help`/`bash -n`）；真实网络访问只在手动 `workflow_dispatch` 或本地显式运行 `bash scripts/live-readonly.sh` 时发生，`bun test` 保持离线。`live-readonly` 不证明结算、不验证 RPC 诚实性，也不上传 SARIF 到 code scanning（见 README §11 与 `docs/VERIFICATION.md` §2.16）。
