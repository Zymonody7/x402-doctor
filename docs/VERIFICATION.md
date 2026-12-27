# 事实来源与验证范围

本文件记录 `x402-doctor` v0.1.0 中与 Kite / x402 相关的事实来源，以及哪些结论是**离线验证/模拟**的，哪些**已经被真实只读核验**，哪些**没有被验证**。最后更新：2026-12-27（新增 `scan-manifest` 基线对比 / 回归门禁 `--baseline <file>` / `--fail-on-new` / `--out`：读取上一次 `scan-manifest --format json` 报告，按稳定 key（finding：`fail|warn + 大写 method + manifest 原始 path + ruleId`；端点级错误：`method + path + errorCode`；不含解析后 URL/host/port、query、message、endpoint 顺序；`pass` finding 与 `skipped` 端点不参与）做多重集合分类 `new`/`fixed`/`unchanged`；JSON 追加 `baseline`/`comparison`，human 追加「基线对比」段，SARIF 为每条 result 加 `baselineState: "new"|"unchanged"` 并把 fixed 项记录在 `runs[0].properties["x402Doctor/baseline"]`（不输出 fixed result）；`--fail-on-new` 只在新增 fail finding / 新增端点 error（以及配合 `--fail-on-warn` 时新增 warn finding）时退出 1，旧问题不阻断且不改写 `summary.verdict`；基线缺失/不可读 `BASELINE_READ_FAILED`、非法 JSON/结构不符 `BASELINE_INVALID`（exit 2，在任何端点请求前失败）；`--fail-on-new` 无 `--baseline` 为用法错误 exit 2；**仅本地 mock / `127.0.0.1` fixture 离线验证，未对真实已部署服务运行**（§2.13）；本地离线测试 550 pass / 0 fail（21 files，新增 `tests/scan-manifest-baseline.test.ts` 32 tests）；2026-12-27 push 的 CI run [52033475428](https://github.com/Zymonody7/x402-doctor/actions/runs/52033475428) 通过（550 pass / 0 fail / 21 files / 4423 expect() calls，headSha `8d60b68`，`check-manifest` 与 `check-catalog examples` 均通过；见 §2.13 与 §4.3）；此前的 2026-12-26（新增 `verify-manifest <service.yaml>` manifest 声明 vs 实际 402 challenge 一致性核验 `LIVE-001`..`LIVE-005`：复用 manifest 校验、`scan-manifest` URL 规划与 `scanUrl` 未支付请求/解析，只发未支付请求；`LIVE-002/004` 只比对匹配 manifest 网络的 accepts 选项、无匹配项记 warn「无法确认」并由 `LIVE-003` fail；`LIVE-004` 按 `config.chains[network].decimals` 做精确十进制比较；`LIVE-005` 仅提示 `--base-url` 覆盖；**仅本地 mock 离线验证，未对任何真实已部署服务核验**（§2.12）；本地离线测试 518 pass / 0 fail（20 files，新增 `tests/verify-manifest.test.ts` 42 tests）；2026-12-26 `verify-manifest`（`e46581d`/`23be2e5`/`2ba94ef`）push 的 CI run [51875988907](https://github.com/Zymonody7/x402-doctor/actions/runs/51875988907) 通过（518 pass / 20 files，headSha `2ba94ef`，`check-manifest` 与 `check-catalog examples` 均通过；见 §2.12 与 §4.3）；此前的 2026-12-25 `check-catalog` 基线对比 / 回归检测 `--baseline <file>` / `--fail-on-new`：稳定 key + 多重集合分类 new/fixed/unchanged，JSON `baseline`/`comparison`、human「基线对比」段、SARIF `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]` 记录 fixed；`--fail-on-new` 仅按新增 error（配合 `--fail-on-warn` 时新增 warning）决定退出码，旧 issue 不阻断；基线缺失/非法为 `BASELINE_READ_FAILED`/`BASELINE_INVALID` exit 2；**仅本地临时目录 fixture 离线验证**（§2.11）；本地离线测试 476 pass / 0 fail（19 files，新增 `tests/catalog-baseline.test.ts` 29 tests）；CI 记录见 §2.11 与 §4.3；此前的 2026-12-24 `chain-check` 多 RPC 交叉验证 `CHAIN-010`（§2.10）、2026-12-23 `check-catalog`（§2.9）、`X402-020/021`（§2.8）、`chain-check` 只读 `eth_getCode`/`eth_getStorageAt`（§2.7）、v1 mock/`scan-manifest`/SARIF/402 头部卫生（§2.4/§2.5/§2.6）与 2026-12-17/2026-12-18 真实外部只读核验（§2.2/§2.3）记录保留；2026-12-23 CI run 51240179965（420 pass / 17 files）与 2026-12-24 CI run 51479141276（447 pass / 18 files）均通过；2026-12-25 基线对比（`53a4b22`/`b8f9d5f`/`085b6ad`）push 的 CI run [51705446291](https://github.com/Zymonody7/x402-doctor/actions/runs/51705446291) 通过（476 pass / 19 files，headSha `085b6ad`，`check-manifest` 与 `check-catalog examples` 均通过；见 §2.11 与 §4.3）。

## 1. 开发与核对方式

- 开发于 2026-12-16/17/18/19/20/21/22/23/24/25/26/27 在本地完成；2026-12-18 发布到公开 GitHub 仓库 <https://github.com/Zymonody7/x402-doctor>（保留完整本地提交历史）。开发过程中没有使用真实资金；外部访问仅限 §2.2、§2.3、§2.7 记录的只读 HTTP/RPC 核验，以及 §2.9 为获取官方 manifest 而做的只读 GitHub API 列表/内容读取。2026-12-24 的多 RPC 交叉验证**没有**新增任何真实外部访问，只使用本地 mock；2026-12-26 的 `verify-manifest` 与 2026-12-27 的 `scan-manifest --baseline` 同样**没有**新增任何真实外部访问，只使用本地 mock / `127.0.0.1` fixture / 注入 fetch（`scan-manifest --baseline` 的演示使用本机 `bun src/cli.ts mock` 本地端口）。
- 全部自动化测试不访问外部网络；测试仅启动 `127.0.0.1` 临时端口 mock，或向 `checkChain` / `checkFacilitatorSupported` / `scanManifest` / `verifyManifest` 注入离线 fetch（`scan-manifest` 的 CLI 测试使用本地 `127.0.0.1` fixture + `--base-url`；`scan-manifest --baseline` 的测试同样使用本地 `127.0.0.1` fixture 服务器与 CLI 子进程，并在同一基线场景下用两个不同端口的本地 fixture 验证 key 的 URL/端口无关性；`verify-manifest` 的 CLI 测试使用本地 `bun src/cli.ts`/`startMockServer` 风格的 `127.0.0.1` mock 与 `--base-url`）。`check-catalog` 测试只读取本地临时目录 fixture，不发任何网络请求。
- 对外网络访问只有四个显式运行的命令：`facilitator`（单次只读 `GET <facilitator>/supported`，不调用 `/verify` `/settle`，不携带凭证，不广播交易；2026-12-17 记录于 §2.2）、`chain-check`（向 Kite RPC 只读 POST JSON-RPC `eth_chainId`、`eth_call(..., "latest")`、`eth_getCode(..., "latest")` 与 `eth_getStorageAt(..., EIP-1967 实现槽, "latest")`，不签名、不广播、不携带凭证、不查余额；2026-12-18 记录于 §2.3，2026-12-21 补充记录于 §2.7）、`scan-manifest`（对 manifest 中各可解析端点各发一次未支付 HTTP 请求，不携带任何支付凭证、不发送 `example_request.headers/body`、不调用 `/verify` `/settle`、不签名/广播；2026-12-19 仅做了本地 mock 运行，见 §2.4）与 `verify-manifest`（对 manifest 中各可扫描端点各发一次未支付 HTTP 请求并比对 402 challenge，不携带任何支付凭证、不发送 `example_request.headers/body`、不调用 `/verify` `/settle`、不签名/广播；2026-12-26 仅做了本地 mock 运行，见 §2.12）。离线命令 `scan`/`mock`/`check-manifest`/`check-catalog`/`rules` 不访问外部网络。
- 事实核对来源分三类：
  1. **Kite 官方文档**（本地保存的文档快照，`docs.gokite.ai`）；
  2. **Kite 官方/官方组织仓库** `gokite-ai/kite-x402-services`（通过只读 GitHub API 读取 README 与 `schema/service.schema.json`，核对时 `main` commit `893a27509648b660bbba626b0da59619a94f04ab`）；
  3. **公开社区参考仓库**（用于交叉理解协议约定，**没有复制任何代码**）：
     - `CarryWang/kite-x402-explorer`（commit `7121b6a20eaf21b680290c93d3008915a3d1d084`）
     - `BrKDDD/kite-x402-hono`（commit `0e56ec24ac58aad3256f92fbb45a168f65a1355a`）
     - `tianzeshi-study/kite-x402-axum`（commit `6e8b0039cec2caebcdc64a805db6693778bc44da`）

> 注意：社区参考仓库不是官方规范，只作为字段约定/流程的辅助证据；官方仓库 README 与 schema 是内置 Kite 常量的主要依据。

## 2. 官方来源

| 来源 | URL | 用于核对 |
|---|---|---|
| Kite Docs — Service Provider Guide | <https://docs.gokite.ai/passport/seller.md> | x402 支付流程（402 → agent 签名 → `X-Payment` → 服务方 verify → facilitator settle → 交付）；v1 示例字段（`x402Version: 1`、`maxAmountRequired`、短网络名 `base`、`extra.name/version`、`payTo`、`maxTimeoutSeconds`、`outputSchema`）；v2 使用 CAIP-2（示例 `eip155:8453`）；facilitator `/settle` 调用示例。 |
| Kite Docs — Kite Mainnet Contracts List | <https://docs.gokite.ai/kite-chain/3-developing/smart-contracts-list.md> | 主网代币表：USDC.e `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`，6 位小数，用于 payments / x402 settlement / DeFi（由 Lucid Labs 部署维护）。 |
| Kite Docs — Network Information | <https://docs.gokite.ai/kite-chain/1-getting-started/network-information.md> | Kite 测试网 chain ID 2368、主网 chain ID 2366（页面列出 Chain ID: 2368 / 2366）。 |
| `gokite-ai/kite-x402-services` README | <https://github.com/gokite-ai/kite-x402-services>（commit `893a2750`） | “Kite network reference”表：主网 `eip155:2366`、USDC.e（6 decimals）、EIP-712 `Bridged USDC (Kite AI)` v2；测试网 `eip155:2368`、pieUSD（18 decimals）、EIP-712 `pieUSD` v1；facilitator `https://facilitator.pieverse.io/v2`（且说明 `/v2` 后缀不能丢）；v2 `PAYMENT-REQUIRED` 解码示例含 `amount`、CAIP-2、`payTo`、`maxTimeoutSeconds`、`extra`；流程图中 `402 + PAYMENT-REQUIRED`、`PAYMENT-SIGNATURE`、`200 + PAYMENT-RESPONSE (tx hash)`；先确认上游成功再 settle 的建议。 |
| `gokite-ai/kite-x402-services` schema | <https://github.com/gokite-ai/kite-x402-services/blob/893a27509648b660bbba626b0da59619a94f04ab/schema/service.schema.json> | `service.yaml` 校验规则（`src/manifest.ts`）：必填字段、允许键、`schema: 1`、正则/长度、枚举、条件 `status`/`network`/`base_url`、endpoints、categories、tags、source。 |
| `gokite-ai/kite-x402-services` 模板 `kite.ts` | 本地只读核对 `/tmp/kite_research/repos/kite-x402-services/templates/typescript-express/src/kite.ts`（commit `893a2750`） | `chain-check` 默认 RPC：主网 `https://rpc.gokite.ai`、测试网 `https://rpc-testnet.gokite.ai`；并交叉确认 asset、symbol、decimals、EIP-712 name/version 与该模板常量一致。 |

### 2.1 已核实的 Kite 常量

| 项 | 主网 | 测试网 | 证据等级 |
|---|---|---|---|
| CAIP-2 | `eip155:2366` | `eip155:2368` | 官方文档 + 官方仓库 README |
| chain ID | 2366 | 2368 | 官方文档 Network Information + README |
| 结算资产 | USDC.e `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e` | pieUSD `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A` | 官方文档（主网）+ 官方仓库 README（两者） |
| decimals | 6 | 18 | 官方文档（主网）+ 官方仓库 README（两者） |
| EIP-712 `name` | `Bridged USDC (Kite AI)` | `pieUSD` | 官方仓库 README + 社区参考模板交叉核对 |
| EIP-712 `version` | `2` | `1` | 官方仓库 README + 社区参考模板交叉核对 |
| Facilitator base | `https://facilitator.pieverse.io/v2` | 同左 | 官方仓库 README；2026-12-17 只读 GET `/supported` 成功 |
| 默认 RPC | `https://rpc.gokite.ai` | `https://rpc-testnet.gokite.ai` | 官方仓库模板 `templates/typescript-express/src/kite.ts`（只读核对）；2026-12-18 与 2026-12-21 只读 RPC 实测可达 |
| 主网资产 EIP-55 | `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`（合法校验和） | `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`（合法校验和） | 官方写法与本仓库 Keccak/EIP-55 计算结果一致 |
| 链上 `DOMAIN_SEPARATOR()` | `0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d` | `0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182` | 2026-12-18 只读 `eth_call` 实测，与本地 EIP-712 计算逐字节一致（§2.3） |
| 资产合约代码（`eth_getCode`） | 存在，1798 字节（前缀 `0x60806040526004361061005a5760003560e01c80635c60da1b…`） | 存在，5193 字节（前缀 `0x608060405234801561000f575f80fd5b5060043610610127575f3560e01c8063…`） | 2026-12-21 只读 `eth_getCode` 实测（`latest`，§2.7）；仅代表该时间点字节码长度与 32 字节前缀 |
| EIP-1967 implementation slot | `0x000…000`（零） | `0x000…000`（零） | 2026-12-21 只读 `eth_getStorageAt` 实测（§2.7）；按 `CHAIN-009` 记为非 EIP-1967 代理/未设置实现槽，未进一步探测其他代理标准 |

### 2.2 真实只读核验记录（2026-12-17）

以下两项为 2026-12-17 在本机手动执行的真实结果；它们**不在** `bun test` 中（自动化测试保持完全离线）。两项都只读，没有调用 `/verify` 或 `/settle`，没有提交签名/支付头，没有链上交易或资金移动。

**(a) 真实 facilitator `/supported`（`bun src/cli.ts facilitator`）**

- 请求：`GET https://facilitator.pieverse.io/v2/supported`（默认 URL 即 `DEFAULT_FACILITATOR_URL`；脚本 `scripts/verify-live.sh` 可复跑）。
- 响应：HTTP 200，`content-type: application/json`，body 为 JSON 对象，键为 `kinds`、`extensions`、`signers`。
- `kinds` 共 8 条，其中与 Kite 相关的两条为：
  - `{"x402Version": 2, "scheme": "exact", "network": "eip155:2368"}`
  - `{"x402Version": 2, "scheme": "exact", "network": "eip155:2366"}`
- `signers` 键为 `["eip155:*"]`，值为两个 EVM 签名地址数组。
- 结论：`FAC-001`..`FAC-007` 全部 `pass`（7 pass / 0 warn / 0 fail，退出码 0）。
- 这证实：真实公开 facilitator 同时声明了 Kite 主网与测试网的 x402 v2 `exact` 支持；与 `src/config.ts` 中的两个 CAIP-2 网络 ID 一致。**不证实**其 `/verify` `/settle` 对本项目生成的载荷可用（未调用）。

**(b) 官方 Express 模板本地扫描（`gokite-ai/kite-x402-services`，commit `893a27509648b660bbba626b0da59619a94f04ab`）**

- 在临时目录克隆官方仓库，`templates/typescript-express` 执行 `npm ci`（安装 `@x402/core` / `@x402/evm` / `@x402/express` 2.25.0、`express` 5.2.1），并用 Bun 1.4.5 运行 `src/index.ts`（Node 下因本机 IPv6 连接超时未能初始化 facilitator，改用 `bun src/index.ts` 后正常）。
- 启动环境：`PAY_TO=0xf3717C91c424BbCF7AE96E0A105253E985c616de`（测试地址，无私钥资金），`UPSTREAM_URL=https://api.open-meteo.com`，`PRICE_USD=0.001/0.002`，`PORT=18080/18081`，分别以 `KITE_NETWORK=testnet` 与 `KITE_NETWORK=mainnet` 启动。模板启动日志确认 `network eip155:2368` / `eip155:2366`。
- 未支付 `GET /v1/forecast?...` 真实返回 `HTTP 402 Payment Required`，带官方 SDK 生成的 `PAYMENT-REQUIRED`（base64 JSON）响应头；body 为 `{}`。
- 对该响应执行 `bun src/cli.ts scan <url>`（未携带任何支付凭证）：
  - testnet：`x402Version: 2`，option `{scheme: "exact", network: "eip155:2368", amount: "1000000000000000", asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", payTo: "0xf3717C91c424BbCF7AE96E0A105253E985c616de", maxTimeoutSeconds: 60, extra: {name: "pieUSD", version: "1"}}` → **15 pass / 0 warn / 0 fail**（退出码 0；当时规则集为 15 条未支付规则，现为 21 条，其中 `X402-018..021` 为 warn-only 头部卫生建议（`020/021` 需付费回放），未对官方模板重新运行/回测）。
  - mainnet：`x402Version: 2`，option `{scheme: "exact", network: "eip155:2366", amount: "2000", asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e", payTo: "0xf3717C91c424BbCF7AE96E0A105253E985c616de", maxTimeoutSeconds: 60, extra: {name: "Bridged USDC (Kite AI)", version: "2"}}` → **15 pass / 0 warn / 0 fail**（退出码 0；同上，未回测 `X402-018..021`）。
- 这证实：内置的 Kite 网络 ID、资产地址、EIP-712 `name/version` 与官方模板/SDK 实际输出的 402 challenge 一致；v2 `PAYMENT-REQUIRED` header 解析与规则在真实官方产物上工作正常。
- 未做：未对模板发起携带支付头的请求（`--generate-payment` 等），因此未触发官方模板向真实 facilitator 调用 `/verify` `/settle`，也未向上游转发或产生任何结算。

### 2.3 只读链上核验记录（2026-12-18）

以下为 2026-12-18 在本机手动执行的真实只读 RPC 结果；**不在** `bun test` 中（自动化测试保持完全离线，使用本地 mock JSON-RPC 与注入 fetch）。执行命令：

```bash
bun src/cli.ts chain-check --network testnet
bun src/cli.ts chain-check --network mainnet
```

每个网络只发送 1 次 `eth_chainId` + 5 次 `eth_call`（`to` = config.asset，block tag `latest`；selectors `name()` `0x06fdde03`、`version()` `0x54fd4d50`、`decimals()` `0x313ce567`、`DOMAIN_SEPARATOR()` `0x3644e515`、`symbol()` `0x95d89b41`）。所有 12 次请求均返回 HTTP 200、`content-type: application/json`、body 未截断。未签名、未广播交易、未发送任何凭证。前置可达性检查用 `curl -4` 对两个 RPC 各发过一次 `eth_chainId`，同样返回 200。

**(a) 测试网 `eip155:2368` — `https://rpc-testnet.gokite.ai`，资产 pieUSD `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`**

| 调用 | 观测结果 |
|---|---|
| `eth_chainId` | `0x940` = 2368（与配置一致） |
| `name()` | 动态 ABI string `"pieUSD"`（与配置一致） |
| `version()` | HTTP 200，但 JSON-RPC error `{"code":-32000,"message":"execution reverted"}`（无返回值） |
| `decimals()` | `0x12` = 18（与配置一致） |
| `symbol()` | 动态 ABI string `"pieUSD"`（与配置一致） |
| `DOMAIN_SEPARATOR()` | `0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182` |
| 本地计算期望值 | `0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182`（name=`pieUSD`, version=`"1"`, chainId=2368, verifyingContract=pieUSD 合约）→ 逐字节一致 |

- 检查结果：`CHAIN-001/002/003/005/006/007` pass；`CHAIN-004` warn（`version()` 调用返回 JSON-RPC 错误，合约可能未实现/未暴露 `version()`）→ **6 pass / 1 warn / 0 fail**，退出码 0。
- 差异分析：pieUSD 合约的 `version()` selector 会 revert（实测 JSON-RPC error `-32000`），因此无法直接读取 version 字符串；但链上 `DOMAIN_SEPARATOR()` 与本地按配置 `version: "1"` 计算的值逐字节相同，说明其 EIP-712 域确实使用 `version = "1"`。该差异被 `CHAIN-004` 如实记为 warn，**不修改**内置配置（`src/config.ts` 的 `pieUSD` / version `"1"` 与链上 domain separator 一致）；若未来 `DOMAIN_SEPARATOR()` 不再匹配，`CHAIN-006` 会 fail。

**(b) 主网 `eip155:2366` — `https://rpc.gokite.ai`，资产 USDC.e `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`**

| 调用 | 观测结果 |
|---|---|
| `eth_chainId` | `0x93e` = 2366（与配置一致） |
| `name()` | 动态 ABI string `"Bridged USDC (Kite AI)"`（与配置一致） |
| `version()` | 动态 ABI string `"2"`（与配置一致） |
| `decimals()` | `0x06` = 6（与配置一致） |
| `symbol()` | 动态 ABI string `"USDC.e"`（与配置一致） |
| `DOMAIN_SEPARATOR()` | `0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d` |
| 本地计算期望值 | `0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d`（name=`Bridged USDC (Kite AI)`, version=`"2"`, chainId=2366, verifyingContract=USDC.e 合约）→ 逐字节一致 |

- 检查结果：`CHAIN-001`..`CHAIN-007` 全部 pass → **7 pass / 0 warn / 0 fail**，退出码 0。内置主网常量与真实部署一致，无需修改配置。

**边界与说明：**

- 本次只读核验覆盖：RPC 可达性、`eth_chainId`、token `name()` / `version()`（仅主网可读）/ `decimals()` / `symbol()` / `DOMAIN_SEPARATOR()` 与本地 EIP-712 实现的逐字节一致性。
- 仍未验证：未查询余额/allowance，未验证 EIP-3009 `transferWithAuthorization` 在链上实际可执行（需要签名/交易，本次明确不做），未做真实支付/结算，未使用 `kpass`，未在托管 runner 上运行手动 `scan` workflow（push 触发的 `tests` job 已于 2026-12-18 在 GitHub 托管 runner 成功运行，run 50215111319），密码学实现未做外部审计。
- 结果是 2026-12-18 对公共 RPC 的一次时间点观测（`latest`）；未独立验证 RPC 运营方或节点软件的可信度，也不保证未来状态不变。

### 2.4 本地 mock 验证记录：`scan-manifest` + SARIF 2.1.0（2026-12-19，不联网）

- 启动 `bun src/cli.ts mock --port 4031`（本地 `127.0.0.1` mock 卖方），编写临时虚构 manifest `/tmp/x402-demo-service.yaml`（`status: testnet`、`network: eip155:2368`、`base_url: https://mock.example.com`，端点 `GET /v1/weather`（query `city=demo`）、`GET /v1/broken`、`GET /v1/cities/{city}`），通过 `--base-url http://127.0.0.1:4031` 覆盖目标主机后运行：
  - 人类可读：`2 scanned / 1 skipped / 0 error · 25 pass / 1 warn / 7 fail`，结论 `FAIL`，退出码 `1`（完整输出见 README §6.12）。
  - JSON：`scope = { liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false, readOnly: true }`；`/v1/weather` 17 pass（含 `X402-018/019` pass），`/v1/broken` 8 pass / 1 warn / 7 fail（mock 的故意不合规 challenge；`X402-019` 因无 ACAO 列入该端点 `scanReport.notEvaluated`），`/v1/cities/{city}` 被 `UNRESOLVED_PATH_PLACEHOLDER` 跳过且未发请求（README §6.12 片段）。
  - SARIF：`--format sarif` 产生 8 条 results（7 error + 1 warning），`driver.rules` 为 `X402-004`..`X402-011`，`automationDetails.id = "x402-doctor/scan-manifest"`，`artifactLocation.uri = "file:///tmp/x402-demo-service.yaml"`，`region.startLine = 1`（README §6.13 片段）。
- 约束：以上全部是**本地 mock 数据与本地 HTTP 观测**，不是真实部署服务、真实 facilitator 或链上事实；没有签名、没有支付头、没有 `/verify` `/settle`、没有广播交易。
- 自动化测试（`tests/scan-manifest.test.ts`，46 tests）在 `127.0.0.1` 临时 fixture 服务器或注入 `fetchImpl` 上覆盖相同路径，并在测试中直接断言请求不含 `payment-signature`/`x-payment`/`authorization`/`cookie` 等头、不带 body、`example_request.headers` 未发送。
- **CI 托管 runner 记录（2026-12-19，push 触发的 tests job）**：commit `1363be7` 推送到 `origin main` 后，GitHub Actions run [50337301488](https://github.com/Zymonody7/x402-doctor/actions/runs/50337301488) 的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过（12s）：`bun test` **294 pass / 0 fail**（13 files，4.77s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过；手动 `scan` job 按预期 skipped（未执行 `upload-sarif`，本仓库 workflow 未启用该步骤）。
- **CI 托管 runner 记录（2026-12-19，`X402-018/019` 提交 `702bf24`）**：GitHub Actions run [50502783037](https://github.com/Zymonody7/x402-doctor/actions/runs/50502783037) 的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **316 pass / 0 fail**（14 files，4.79s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过；手动 `scan` job 按预期 skipped。

### 2.5 402 响应头卫生规则 `X402-018/019` 验证记录（2026-12-19，离线/mock）

- **性质与依据等级**：`X402-018`（402 响应 `Cache-Control` 缓存卫生）与 `X402-019`（带 `Access-Control-Allow-Origin` 时 `Access-Control-Expose-Headers` 应显式包含 `PAYMENT-REQUIRED`）是**本地启发式卫生建议**，不是官方 x402 规范条款，也不是 Kite 官方要求；本仓库未找到官方规范对这两个响应头的强制规定，因此两条规则**仅 warn、从不 fail**，并在 README §7 与 `RULE_DEFINITIONS.summary` 中明确标注 `not an x402 spec requirement`。
- **规则语义（本项目设计选择，已文档化）**：`X402-018` 在 `Cache-Control` 含 `no-store`/`no-cache`/`private` 且不含 `public` 时 pass；缺失、含 `public`（含与保护性指令同时出现）、仅 `max-age`/`s-maxage` 或缺少保护性指令时 warn。`X402-019` 仅在存在非空 ACAO 时评估；`Access-Control-Expose-Headers` 显式含 `PAYMENT-REQUIRED`（大小写不敏感、逗号分隔）时 pass；裸 `*` 视为不充分并 warn；缺失/不含时 warn；无 ACAO 时不评估。
- **离线与本地 mock 验证**：`tests/header-hygiene.test.ts`（20 tests）覆盖上述全部判定分支、header 缺失/非 402 不评估、`Set-Cookie` 不进入报告、`scanUrl` 端到端、CLI 退出码（仅 `--fail-on-warn` 时 warn 影响退出码）与 SARIF warning 映射；`tests/mock.test.ts` 与 `tests/cli.test.ts` 验证本地 mock `/v1/sloppy` 卖方得到 `15 pass / 2 warn / 0 fail`（退出码 0）。clean mock 卖方 402 响应带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE`，两条规则均 pass。
- **未验证**：未对真实已部署卖方或官方模板重新运行/回测 `X402-018/019`；未在真实浏览器/跨域环境验证 `Access-Control-Expose-Headers` 的可读性；未验证 CDN/反向代理的实际缓存行为、`Vary` 头或多值响应头合并边界。上述结论仅为离线测试与本地 mock 观测，不应视为对任何真实服务响应头合规性的断言。

- **未做**：未对真实的已部署 HTTPS manifest 服务运行 `scan-manifest`；未在 GitHub 托管 runner 上执行 `upload-sarif`（code scanning 仅提供文档/注释示例）。

### 2.6 本地 mock v1 卖方端到端验证记录（2026-12-20，离线/本地模拟）

- **性质**：本地单进程 `bun src/cli.ts mock`（`127.0.0.1`）新增 v1 卖方端点 `/v1/weather-v1`。全部行为仅在本地 mock 内完成：**不向真实网络发请求、不调用真实 Kite RPC / Pieverse facilitator、不签名广播交易、没有链上结算**。以下为本地真实 HTTP 观测，不是真实 x402 v1 卖方或链上事实。
- **未支付 402**：`GET /v1/weather-v1` 返回 HTTP 402，`content-type: application/json`，无 `PAYMENT-REQUIRED` 头；响应头 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE`；body 为 `{ x402Version: 1, accepts: [{ scheme: "exact", network: "kite-testnet", maxAmountRequired: "1000000000000000", resource: "http://127.0.0.1:<port>/v1/weather-v1", description: "Mock v1 paid weather endpoint (local mock only)", mimeType: "application/json", payTo: "0xf3717C91c424BbCF7AE96E0A105253E985c616de", maxTimeoutSeconds: 60, asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", extra: { name: "pieUSD", version: "1" } }] }`。`--network mainnet` 时短名映射为 `kite-mainnet`、资产 `USDC.e`、金额 `1000`、extra `{ name: "Bridged USDC (Kite AI)", version: "2" }`；短网络名从 `config.v1Aliases` 选择（默认优先 `kite-testnet`/`kite-mainnet`，自定义配置可用其它别名，无可用别名时拒绝启动）。
- **未支付扫描**（真实本地输出，端口 4020）：`bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1` → `Challenge : x402 v1 · 来源 body · 1 个 accepts 选项`，**17 pass / 0 warn / 0 fail**（退出码 0）；`X402-001` 来源 body、`X402-004` 期望 `maxAmountRequired`、`X402-005` 经 v1 别名解析到 `eip155:2368`、`X402-007` 字段 `maxAmountRequired`、`X402-011` EIP-712 域 pass、`X402-018/019` pass（响应头卫生合规）；`X402-016/017/020/021` 列入 `notEvaluated`（后两者需要付费回放）。
- **支付回放**：`bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1 --generate-payment` → `支付回放 : 已执行（offline-generated-test-payment，X-Payment）→ HTTP 200 · X-PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）`，**21 pass / 0 warn / 0 fail**（退出码 0；2026-12-22 加入 `X402-020/021` 后为 21 pass，`X402-021` 按 v1 要求 `X-PAYMENT-RESPONSE`）。实际链路：本地生成 v1 EIP-712 签名 → mock v1 卖方解码 `X-Payment` → mock facilitator `/v2/verify`（`verifyExactEvmPaymentV1` 适配后真实恢复公钥、校验时间窗与 nonce）→ mock 上游（不带 `X-Payment`）→ `/v2/settle`（合成交易）→ 200 + `X-PAYMENT-RESPONSE`（base64 JSON，含 `success: true`、64 位 hex 合成 `transaction`、`network: "eip155:2368"`、`payer`、`mock: true`、`simulated: true`、未上链说明），200 响应同时带 `Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE`（`X402-020/021` pass）。`--payment <base64>` 走同一路径（`supplied-header`）。
- **拒绝路径**（均返回 HTTP 402 + v1 challenge body 与 `error`/`reason`，无 `X-PAYMENT-RESPONSE`，不调用上游与 settle）：篡改签名 → `invalid_signature`；过期授权 → `authorization_expired`；错金额 → `authorization_value_mismatch`；错 payTo → `authorization_to_mismatch`；错资产 EIP-712 域 → `invalid_signature`；错 v1 网络/非 `exact` scheme → `payment_requirements_mismatch`（不调用 facilitator）；v2 载荷误用 `X-Payment` → `invalid_payment_payload` / `UNSUPPORTED_PAYMENT_VERSION`；畸形 base64/JSON/内层 → `BASE64_INVALID`/`JSON_INVALID`/`INVALID_PAYLOAD`；重放 → `payment_rejected` / `nonce_already_used` 且不产生第二次上游调用或结算。只发送 `PAYMENT-SIGNATURE` 时 v1 卖方视为未支付。
- **脱敏与重置**：v1 上游请求 `credentialHeaderNames: []`、observations 原文不含 `X-Payment`/base64/签名/nonce；`POST /__mock/reset` 清空 v1 的观测、已用 nonce 与合成交易后，同一凭证可再次成功（仍为本地模拟）。
- **自动化测试**：`tests/v1-mock-flow.test.ts`（26 tests）覆盖上述全部路径以及 `verifyExactEvmPaymentV1` 纯函数边界、`scanUrl` 对缺少 `X-PAYMENT-RESPONSE` 的 `X402-017` 失败判定、CLI 子进程 `scan`（未支付、`--generate-payment`、`--payment`）；`tests/cli.test.ts` 断言 `mock` 启动输出包含 v1 卖方 URL 且端点返回 `x402Version: 1` body。
- **SARIF 修正**：`X402-018/019`（以及 2026-12-22 新增的 `X402-020/021`）为 warn-only，`src/sarif.ts` 将其 `tool.driver.rules[].defaultConfiguration.level` 设为 `"warning"`（`tests/header-hygiene.test.ts`、`tests/paid-response-hygiene.test.ts` 断言），其余规则与 `X402-NET` 保持 `"error"`（`tests/scan-manifest.test.ts` 既有断言继续通过）。
- **仍未验证**：v1 流程仅与本地 mock 自身互操作；**未**对接任何真实 x402 v1 卖方或真实 facilitator，`X-PAYMENT-RESPONSE` 形状是本项目本地 mock 约定（沿用 v2 mock 的 base64 JSON + `mock/simulated` 标记，加 `X-` 前缀对应 `X-Payment`），不是官方逐字 schema；**未**在真实 Kite 链上完成任何结算或转账。
- **CI 托管 runner 记录（2026-12-20，v1 mock 提交 `0ab68c0`）**：推送到 `origin main` 后，GitHub Actions run [50563334084](https://github.com/Zymonody7/x402-doctor/actions/runs/50563334084) 的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **342 pass / 0 fail**（2121 expect() calls，15 files，4.51s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过；手动 `scan` job 按预期 skipped。该 runner 记录仅证明离线测试与示例 manifest 校验在托管环境通过，不代表任何真实链上结算。

### 2.7 2026-12-21 补充只读链上核验（eth_getCode / eth_getStorageAt）

以下为 2026-12-21（约 10:20 CST / 02:20 UTC）在本机手动执行的真实只读 RPC 结果；**不在** `bun test` 中（自动化测试保持完全离线，使用本地 mock JSON-RPC 与注入 fetch）。执行命令：

```bash
bun src/cli.ts chain-check --network testnet
bun src/cli.ts chain-check --network mainnet
```

每个网络只发送 1 次 `eth_chainId` + 5 次 `eth_call` + 1 次 `eth_getCode(asset, "latest")` + 1 次 `eth_getStorageAt(asset, EIP-1967 实现槽, "latest")`，共 8 次只读 JSON-RPC 请求；全部返回 HTTP 200、`content-type: application/json`、body 未截断。两个资产的实现槽均为零，因此真实 RPC 上**没有**向任何 implementation 地址发送 `eth_getCode`（该路径仅由离线 mock 测试覆盖）。未签名、未广播交易、未发送任何凭证，也未查询余额。

EIP-1967 实现槽：`keccak256("eip1967.proxy.implementation") - 1` = `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`（已用本仓库 `src/crypto/keccak.ts` 计算并写成离线测试断言）。

**(a) 测试网 `eip155:2368` — `https://rpc-testnet.gokite.ai`，资产 pieUSD `0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`**

| 调用 | 观测结果 |
|---|---|
| `eth_chainId` | `0x940` = 2368（与配置一致） |
| `name()` | `"pieUSD"`（与配置一致） |
| `version()` | JSON-RPC error `-32000 execution reverted`（`CHAIN-004` warn，与 2026-12-18 观测一致） |
| `decimals()` | `0x12` = 18（与配置一致） |
| `symbol()` | `"pieUSD"`（与配置一致） |
| `DOMAIN_SEPARATOR()` | `0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182`（与本地计算一致） |
| `eth_getCode(asset)` | 非空，`codeBytes = 5193`；前 32 字节 `0x608060405234801561000f575f80fd5b5060043610610127575f3560e01c8063`（`codePrefixTruncated: true`） |
| `eth_getStorageAt(asset, 0x3608…2bbc)` | `0x0000000000000000000000000000000000000000000000000000000000000000`（全零：不是 EIP-1967 代理或未设置实现槽）；未发 implementation `eth_getCode` |

- 检查结果：`CHAIN-001/002/003/005/006/007/008/009` pass；`CHAIN-004` warn → **8 pass / 1 warn / 0 fail**，退出码 0。
- 报告摘要：`onChain.assetHasCode = true`、`onChain.assetCodeBytes = 5193`、`onChain.proxy = { isEip1967Proxy: false, implementation: null, implementationHasCode: null, implementationCodeBytes: null }`。

**(b) 主网 `eip155:2366` — `https://rpc.gokite.ai`，资产 USDC.e `0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`**

| 调用 | 观测结果 |
|---|---|
| `eth_chainId` | `0x93e` = 2366（与配置一致） |
| `name()` | `"Bridged USDC (Kite AI)"`（与配置一致） |
| `version()` | `"2"`（与配置一致） |
| `decimals()` | `0x06` = 6（与配置一致） |
| `symbol()` | `"USDC.e"`（与配置一致） |
| `DOMAIN_SEPARATOR()` | `0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d`（与本地计算一致） |
| `eth_getCode(asset)` | 非空，`codeBytes = 1798`；前 32 字节 `0x60806040526004361061005a5760003560e01c80635c60da1b11610043578063`（`codePrefixTruncated: true`） |
| `eth_getStorageAt(asset, 0x3608…2bbc)` | `0x0000000000000000000000000000000000000000000000000000000000000000`（全零：不是 EIP-1967 代理或未设置实现槽）；未发 implementation `eth_getCode` |

- 检查结果：`CHAIN-001`..`CHAIN-009` 全部 pass → **9 pass / 0 warn / 0 fail**，退出码 0。
- 报告摘要：`onChain.assetHasCode = true`、`onChain.assetCodeBytes = 1798`、`onChain.proxy = { isEip1967Proxy: false, implementation: null, implementationHasCode: null, implementationCodeBytes: null }`。

**差异与边界说明：**

- 两个内置资产地址在 `latest` 均存在合约代码；两者 EIP-1967 implementation slot 均为零，按 `CHAIN-009` 设计记为 pass（非 EIP-1967 代理/未设置实现槽），报告 `implementation = null`。**没有**发现需要修改内置 config 的差异。
- 观测记录的事实：主网 USDC.e 代码前缀第 32 字节范围内可见 `0x5c60da1b`（常见 `implementation()` selector），但标准 EIP-1967 实现槽为零；`CHAIN-009` 只按 EIP-1967 标准槽判断，未进一步读取其他非标准槽、beacon/admin 槽、合约源码或升级历史，因此**不能**据此断言主网资产“绝对不是任何形式的代理”或“可升级/不可升级”。
- 测试网 pieUSD 的 `version()` revert 与 2026-12-18 观测一致，`CHAIN-004` 仍为 warn；`DOMAIN_SEPARATOR()` 仍与本地 `version = "1"` 计算一致。
- 本次只读核验覆盖：`eth_getCode(asset)` 合约存在性与字节码长度/前缀、`eth_getStorageAt` EIP-1967 实现槽为零的判定。未覆盖/未验证：非零实现槽 → implementation 地址 `eth_getCode` 的真实链上分支（仅离线 mock 测试）、合约源码与代理升级状态、其他代理标准、余额/allowance、EIP-3009 `transferWithAuthorization` 链上可执行性（需要签名/交易，本次明确不做）、真实支付/结算、`kpass`、外部密码学审计。
- 结果是 2026-12-21 对公共 RPC 的一次时间点观测（`latest`）；未独立验证 RPC 运营方或节点软件的可信度，也不保证未来状态不变。
- **CI 托管 runner 记录（2026-12-21，`chain-check` 提交 `192f81b`/`a68151b`/`ff9e5d8`）**：推送到 `origin main` 后，GitHub Actions run [50713278662](https://github.com/Zymonody7/x402-doctor/actions/runs/50713278662) 的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **360 pass / 0 fail**（2343 expect() calls，15 files，5.44s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过；手动 `scan` job 按预期 skipped。该 runner 记录仅证明离线测试与示例 manifest 校验在托管环境通过，不代表任何真实链上结算。

### 2.8 付费成功响应头卫生规则 `X402-020/021` 验证记录（2026-12-22，离线/mock）

- **性质与依据等级**：`X402-020`（付费成功 2xx 响应 `Cache-Control` 缓存卫生）与 `X402-021`（带 ACAO 的付费成功 2xx 响应 `Access-Control-Expose-Headers` 显式暴露支付响应头）是**本地启发式卫生建议**，不是官方 x402 规范条款，也不是 Kite 官方要求；沿用 `X402-018/019` 的思路，两条规则**仅 warn、从不 fail**，并在 `RULE_DEFINITIONS.summary` 中明确标注 `not an x402 spec requirement`。它们只能观察客户端可见的付费响应头，无法验证真实浏览器跨域读取或 CDN/反向代理缓存行为。
- **规则语义（本项目设计选择，已文档化）**：
  - 评估门控（两条规则共用）：仅在支付回放实际执行、无 `fetchError`、HTTP 状态为 2xx、未检测到凭证回显（`X402-016` pass）且读取到付费响应的三个允许头时评估；否则评估器返回 `null`，扫描器在 `notEvaluated[]` 写入原因（需要支付回放 / 支付回放请求失败 / HTTP 非 2xx / 检测到凭证回显 / 未能读取响应头）。无支付回放时 reason 为“需要支付回放（--payment 或 --generate-payment）”（`scan-manifest` 为固定未支付说明）。
  - `X402-020`：与 `X402-018` 复用同一 `assessCacheControl()` 解析/判定：`Cache-Control` 含 `no-store`/`no-cache`/`private` 且不含 `public` → pass（`PROTECTED`）；缺失/空白（`MISSING_CACHE_CONTROL`）、含 `public`（`PUBLIC_CACHEABLE` 或与保护性指令冲突 `PUBLIC_CONFLICT`）、仅 `max-age`/`s-maxage`（`MAX_AGE_WITHOUT_PROTECTION`）或缺少保护性指令（`NO_PROTECTIVE_DIRECTIVE`）→ warn。证据包含原值、`directives`、各指令布尔标记、`reason`、`guidance` 与 `responseStatus`。
  - `X402-021`：仅在付费成功响应带非空 `Access-Control-Allow-Origin` 时评估（无 ACAO → `notEvaluated`，原因说明“付费成功响应未带 Access-Control-Allow-Origin”）。要求 `Access-Control-Expose-Headers` 显式包含版本对应头名：**v2 要求 `PAYMENT-RESPONSE`，v1 要求 `X-PAYMENT-RESPONSE`**（由 `paidProbe.paymentResponseHeaderName` 决定，缺失时按 `headerName === 'X-Payment'` 推断；只在 v1 响应暴露 `PAYMENT-RESPONSE` 不算通过）；大小写不敏感、逗号分隔；与 `X402-019` 一致，**裸 `*` 不视为满足**并 warn（`WILDCARD_ONLY`）；缺失/为空（`MISSING_EXPOSE_HEADERS`）或未包含对应头名（`PAYMENT_RESPONSE_NOT_EXPOSED`）→ warn；显式包含 → pass（`PAYMENT_RESPONSE_EXPOSED`，即使同时含 `*`）。证据包含 `accessControlAllowOrigin`、`accessControlExposeHeaders` 原值、`exposedHeaders`、`requiredExposedHeader`、`paymentResponseExposed`、`wildcardPresent`、`wildcardAccepted: false`、`responseStatus`、`reason` 与 `guidance`。
- **响应头采集边界**：`scanUrl` 分别从首次 402 响应与付费响应只读取 `cache-control`、`access-control-allow-origin`、`access-control-expose-headers` 三个非敏感头；付费响应头放入 `PaidProbeObservation.responseHeaders` 并镜像到 `ScanReport.paidProbe.responseHeaders`（请求失败时为 `null`）。不采集 `Set-Cookie`、`Authorization` 等其他头；测试断言 `Set-Cookie` 与凭证值不出现在报告/SARIF 中。
- **本地 mock 真实运行摘要（2026-12-22，`bun src/cli.ts mock --port 4031` + `bun src/cli.ts scan ... --generate-payment`，仅 `127.0.0.1`、模拟结算）**：
  - clean v2 `/v1/weather`：`summary = { pass: 21, warn: 0, fail: 0, total: 21, verdict: "pass" }`，`notEvaluated = []`；`X402-020` pass（`cacheControl: "no-store"`, `reason: "PROTECTED"`, `responseStatus: 200`）；`X402-021` pass（`requiredExposedHeader: "PAYMENT-RESPONSE"`, `paymentResponseExposed: true`, `reason: "PAYMENT_RESPONSE_EXPOSED"`）；`paidProbe.responseHeaders = { cacheControl: "no-store", accessControlAllowOrigin: "*", accessControlExposeHeaders: "PAYMENT-REQUIRED, PAYMENT-RESPONSE" }`。
  - clean v1 `/v1/weather-v1`：`summary = { pass: 21, warn: 0, fail: 0, total: 21, verdict: "pass" }`，`notEvaluated = []`；`X402-021` 按 v1 要求 `requiredExposedHeader: "X-PAYMENT-RESPONSE"` 并 pass；`paidProbe.responseHeaders.accessControlExposeHeaders = "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE"`。
  - sloppy `/v1/sloppy --generate-payment`：`17 pass / 4 warn / 0 fail`（退出码 0）；`X402-018/019` 与 `X402-020/021` 均 warn（`X402-020` 为 `PUBLIC_CACHEABLE`，`X402-021` 为 `MISSING_EXPOSE_HEADERS`）。
  - leaky `/v1/leaky --generate-payment`：`18 pass / 0 warn / 1 fail`（退出码 1，`X402-016` fail）；`X402-020/021` 因检测到凭证回显（body）列入 `notEvaluated` 并写明原因。
  - 以上全部是**本地 mock** 观测，结算为合成 hash（`mock: true`/`simulated: true`），不代表真实卖方或链上结算。
- **离线测试**：新增 `tests/paid-response-hygiene.test.ts`（26 tests）覆盖 `X402-020/021` 的 pass/warn/notEvaluated 全部分支（无回放、回放失败、非 2xx、回显、无响应头、旧版 observation、无 ACAO、ACAO + expose 缺失/不含/显式/大小写/多值/裸 `*`、v1/v2 头名严格区分、201 同时触发 020/021 pass 与 017 fail、402/付费头分离、`Set-Cookie` 不泄露、mock v2/v1/clean/sloppy/leaky 端到端、direct paid fetch 头断言、SARIF warning 与 `defaultConfiguration.level = "warning"`、21 条目录）；并同步更新既有测试计数与规则目录断言（`rules.test.ts`、`scanner.test.ts`、`mock.test.ts`、`cli.test.ts`、`action.test.ts`、`header-hygiene.test.ts`、`v1-mock-flow.test.ts`、`scan-manifest.test.ts`）。
- **CI 托管 runner 记录（2026-12-22，`X402-020/021` 提交 `2b19f62`/`07f864c`/`a59a166`）**：推送到 `origin main` 后，GitHub Actions run [50999883578](https://github.com/Zymonody7/x402-doctor/actions/runs/50999883578) 的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **386 pass / 0 fail**（2555 expect() calls，16 files，6.02s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过；手动 `scan` job 按预期 skipped。该 runner 记录仅证明离线测试与示例 manifest 校验在托管环境通过，不代表任何真实链上结算。
- **未验证**：未对任何真实已部署卖方、官方模板或真实 facilitator 付费响应运行 `X402-020/021`；未在真实浏览器/跨域环境验证 `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE` 的 CORS 可读性；未验证 CDN/反向代理实际缓存行为、`Vary` 头或多值响应头合并边界；未验证上游/代理对响应头的改写。上述结论仅为离线测试与本地 mock 观测，不应视为对任何真实服务响应头合规性的断言。

### 2.9 目录级 manifest 校验 `check-catalog` 验证记录（2026-12-23，本地离线 + 官方目录只读核验）

- **功能性质**：`check-catalog <dir>` 是**纯本地离线**的目录级 manifest 校验：递归发现 `service.yaml` / `*.service.yaml`（跳过 `.git`/`node_modules`），逐文件复用 `src/manifest.ts` 的 `parseManifestFile`（与 `check-manifest` 相同规则与 `MF-*` 错误码），并追加两类**目录级 finding**（不是 `X402-*` 协议规则）：`CATALOG-DUPLICATE-NAME`（`severity: "error"`，多个 manifest 使用相同 `name`，verdict fail／退出码 1）与 `CATALOG-NAME-PATH-MISMATCH`（`severity: "warning"`，有效 manifest 的父目录最后一段与 `name` 不一致；**本项目启发式约定**，官方约定为 `services/<name>/service.yaml`，不是官方 schema 要求；默认不影响退出码，`--fail-on-warn` 时退出码 1）。`check-catalog` 不发送任何网络请求（报告 `scope.networkRequestsSent: false`），不检查部署/可支付性/链上结算。
- **本地虚构目录演示（`/tmp/x402-catalog-demo`，非真实服务）**：`alpha/service.yaml`（有效，draft）、`nested/alpha/service.yaml`（有效，name 同为 `alpha`）、`gamma/service.yaml`（有效，name 为 `delta`，目录名不一致）、`beta/service.yaml`（`schema: 2` 且缺多个必填字段）。`bun src/cli.ts check-catalog /tmp/x402-catalog-demo` → `filesTotal=4 filesPass=3 filesFail=1 errors=11 warnings=0 catalogFindings=2 catalogErrors=1 catalogWarnings=1 verdict=fail`，退出码 1；catalog findings 为 `CATALOG-DUPLICATE-NAME`（`alpha/service.yaml, nested/alpha/service.yaml`）与 `CATALOG-NAME-PATH-MISMATCH`（`gamma/service.yaml`）；human 输出见 README §6.7.1；`--format sarif` 产生 13 条 results（11 条 `MF-*` error + 1 条 `CATALOG-DUPLICATE-NAME` error + 1 条 `CATALOG-NAME-PATH-MISMATCH` warning），`driver.rules` 为 `MF-REQUIRED`、`MF-VALUE`、`MF-CONDITIONAL`、`CATALOG-DUPLICATE-NAME`、`CATALOG-NAME-PATH-MISMATCH`，`artifactLocation.uri` 为目录相对路径（`beta/service.yaml`、`alpha/service.yaml`、`gamma/service.yaml`），`region.startLine = 1`，`automationDetails.id = "x402-doctor/check-catalog"`。这是全部由本项目构造的虚构 fixture，不代表官方目录或任何真实服务。
- **本地克隆状态（只读，未修改）**：`/tmp/kite_research/repos/kite-x402-services` 在 2026-12-23 已被清理（无 `.git`，`schema/` 为空，`services/` 下仅 `open-meteo-weather/src/` 空目录，没有 `service.yaml`）。对 `/tmp/kite_research/repos/kite-x402-services/services` 运行 `bun src/cli.ts check-catalog ...` 得到 `CATALOG_EMPTY`（`no service.yaml or *.service.yaml manifests found under ...`），退出码 2；未向该外部目录写入任何内容。
- **官方目录只读核验（2026-12-23）**：
  - 只读 GitHub API：`gh api repos/gokite-ai/kite-x402-services/commits/main` 返回 `893a27509648b660bbba626b0da59619a94f04ab`（与 `src/manifest.ts` 所依据的 commit 相同）；递归 tree 中 `services/` 只有 `services/README.md` 与目录/文件 `services/open-meteo-weather/service.yaml`（及该服务的 `.env.example`、`.gitignore`、`README.md`、`package*.json`、`src/index.ts`、`src/kite.ts`、`tsconfig.json`）。
  - 通过 `gh api repos/gokite-ai/kite-x402-services/contents/services/open-meteo-weather/service.yaml` 只读拉取该 `service.yaml`（1181 字节）到临时目录 `/tmp/x402-official-catalog/services/open-meteo-weather/service.yaml`；**未**将外部仓库内容提交到本仓库，也未修改外部克隆。
  - 在本地对临时目录运行 `bun src/cli.ts check-catalog /tmp/x402-official-catalog/services`（纯本地文件读取，无网络请求）：发现 1 个 manifest `open-meteo-weather/service.yaml`，`name=open-meteo-weather`、`status=draft`、`network=eip155:2366`、`base_url=null`（draft 不要求），`0 error / 0 warning`，`catalogFindings=[]`，`summary = { filesTotal: 1, filesPass: 1, filesFail: 0, errors: 0, warnings: 0, catalogFindings: 0, catalogErrors: 0, catalogWarnings: 0, verdict: "pass" }`，退出码 0。`--format json` 输出含 `scope = { staticManifestChecksOnly: true, networkRequestsSent: false, onChainSettlementVerified: false }`；`--format sarif` 输出 `$schema`/`version: "2.1.0"`、`automationDetails.id = "x402-doctor/check-catalog"`、`rules: []`、`results: []`、无 `artifacts`，退出码 0。
  - 同命令对 `examples` 目录运行：1 个 manifest（`service.yaml`，`name=mock-weather`、`status=testnet`、`network=eip155:2368`、`base_url=https://weather.example.com`），1 pass，退出码 0。
  - **边界**：官方目录在此时间点只有 1 个 manifest，因此真实目录运行**未触发**重复 `name`、目录名不一致、无效 YAML/JSON、多文件排序或失败退出码 1 等分支；这些分支仅由本地临时目录 fixture 的离线测试覆盖（`tests/check-catalog.test.ts`，34 tests）。本次核验只证明该公开 commit 的 `open-meteo-weather/service.yaml` 通过内置静态 schema 校验且目录级检查无告警，**不**代表该服务已部署、可支付、已注册或通过链上结算；也不保证官方目录未来不变化。
- **自动化测试**：新增 `tests/check-catalog.test.ts`（34 tests，同批另有 workflow 断言等保持通过），覆盖文件发现/排序/跳过目录、pass/fail/warn 混合、重复 name（含无效 manifest）、名称/目录不一致 warning、`MF-PARSE`（无效 YAML/JSON/空文件）、非映射根/条件规则、`DIRECTORY_NOT_FOUND`/`NOT_A_DIRECTORY`/`CATALOG_EMPTY`、human 输出与截断、JSON 确定性与字段、SARIF 2.1.0 规则/level/相对 URI/`startLine`/fingerprints/`CATALOG-*`、`--out` 与 `OUTPUT_WRITE_FAILED`、`--fail-on-warn`、CLI 退出码 0/1/2 与 help。全部离线。
- **CI 托管 runner 记录（2026-12-23，`check-catalog` 提交 `d60f590`/`1c243ec`/`177b6b9`）**：推送到 `origin main` 后，GitHub Actions run [51240179965](https://github.com/Zymonody7/x402-doctor/actions/runs/51240179965)（headSha `177b6b996093d4f7c2b34817ca2abcf132b7bb60`）的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **420 pass / 0 fail**（2869 expect() calls，17 files，8.14s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过 + 新增的离线 `bun src/cli.ts check-catalog examples` 通过（`filesTotal=1 filesPass=1 filesFail=0 errors=0 warnings=0 catalogFindings=0 verdict=pass`）；手动 `scan` job 按预期 skipped。该 runner 记录仅证明离线测试与示例目录校验在托管环境通过，不代表官方目录或任何真实链上结算。

### 2.10 `chain-check` 多 RPC 交叉验证 `CHAIN-010` 验证记录（2026-12-24，**仅本地离线 mock**）

- **功能性质**：`chain-check --rpc <url-a> --rpc <url-b>`（可重复 `--rpc`，含 `--rpc=<url>` 形式）对每个 RPC URL 按参数顺序依次运行完整的只读 CHAIN-001..009 检查（仍只用 `eth_chainId` / `eth_call` / `eth_getCode` / `eth_getStorageAt`，每个 RPC 最多 9 次请求）；第一个 URL 为主 RPC，驱动 `target` / `rpc` / `onChain` 与 findings CHAIN-001..009。主报告新增 `crossCheck{rpcCount, rpcs[], comparedFields, discrepancies[], verdict}`（仅 ≥2 个 RPC 时为对象；单 RPC 时为 `null` 且 `CHAIN-010` 列入 `notEvaluated`，原因「仅提供一个 RPC，未执行交叉验证」），`onChain` 新增 `assetCodeHash`（对完整 `eth_getCode(asset)` 字节码在本地计算 Keccak-256；报告不含完整字节码）。
- **`CHAIN-010` 语义（本项目设计，不是 x402/Kite 官方规范）**：比较各 RPC 的 `chainId`、`name`、`version`（仅当 ≥2 个 RPC 返回非 null version 时比较；`version()` revert/空返回不参与）、`decimals`、`symbol`、`domainSeparator`（大小写不敏感）、`assetHasCode`、`assetCodeHash`（大小写不敏感）、`proxy.isEip1967Proxy`、`proxy.implementation`（大小写不敏感）。全部一致且所有 RPC `ok=true` → pass；任一字段不一致 → fail（`discrepancies` 列出 `{ field, values: [{ rpcUrl, value }] }`）；任一 RPC（包括次级 RPC）不可达、超时、JSON-RPC error 或自身单 RPC 核验有 fail → `ok=false`、`error` 记录原因，`CHAIN-010` fail（无法确认一致性，`failedRpcs` 证据列出 `{ rpcUrl, error }`）。只有 `chainId !== null` 的 RPC 参与字段比较。
- **退出码语义**：主 RPC 传输/操作错误仍抛 `FETCH_FAILED` → 退出码 2（不继续查询次级 RPC）；次级 RPC 的传输/操作错误被捕获并记录在 `crossCheck.rpcs[].error`，仅使 `CHAIN-010` fail → 退出码 1；任一 `--rpc` URL 非法在任何请求前报 `INVALID_RPC_URL` → 退出码 2；只有 warn → 退出码 0。多 RPC 时 `summary` 计入 CHAIN-010（2 个一致 RPC：`pass 10 / warn 0 / fail 0 / total 10`）。
- **本地离线验证（全部 mock，不是链上事实）**：
  - 新增 `tests/chain-cross-check.test.ts`（27 tests，全部离线）：两个一致 mock RPC → `CHAIN-010` pass、`crossCheck` 含两个 RPC 与 10 个 comparedFields、`onChain.assetCodeHash` 等于本地 Keccak-256；chainId / name / domainSeparator（含仅大小写不同视为一致）/ `assetCodeHash`（不同字节码同一存在性；完整字节码不进入报告）/ `proxy.isEip1967Proxy` / `proxy.implementation` / version / decimals / symbol 分别不一致 → fail + `discrepancies` 列出字段与各 RPC 值；version 全部 revert 时跳过 version 比较且 `CHAIN-010` pass；次级 RPC 网络错误、JSON-RPC error、HTTP 503 → `ok=false`、`error` 记录、`CHAIN-010` fail（不是 CLI 级错误）；主 RPC 网络错误 → 抛 `FETCH_FAILED` 且不查询次级 RPC；三个 RPC 顺序执行与顺序稳定；单 `rpcUrls` 与默认 RPC 不触发交叉验证；非法次级 URL / 空 `rpcUrls`；`evaluateCrossCheck` 纯函数；human「交叉验证」段与 JSON `crossCheck`；CLI 子进程（本地 `127.0.0.1` `Bun.serve` mock，重复 `--rpc`、`--rpc=<url>`、`--format human|json`、退出码 0/1/2、help 文本含 CHAIN-010 / Repeatable / crossCheck / discrepancies）。
  - 同步更新 `tests/chain-check.test.ts` 中单 RPC 的期望：`notEvaluated` 末尾新增 `{ id: "CHAIN-010", reason: "仅提供一个 RPC，未执行交叉验证" }`、`onChain.assetCodeHash` 字段、`crossCheck: null`；原有 CHAIN-001..009 行为、summary 计数（单 RPC 仍 total 9）与退出码不变。
  - README §6.11 的「交叉验证」human 输出片段来自 2026-12-24 在本机对两个本地 mock JSON-RPC 服务器（`127.0.0.1` 临时端口，固定模拟响应）运行 `bun src/cli.ts chain-check --rpc <a> --rpc <b>` 的真实输出（退出码 0）；mock 数据由本地脚本构造，不是真实链上数据。
- **未做真实多提供商核验（如实声明）**：本次**没有**对两个独立公共 Kite RPC endpoint（或不同 RPC 提供商）实际运行交叉验证——内置默认 RPC 每个网络仍只有一个（testnet `https://rpc-testnet.gokite.ai`、mainnet `https://rpc.gokite.ai`），没有引入/声称任何第二个公共端点。真实环境需要用户自行提供同一链的多个 RPC URL（例如 `bun src/cli.ts chain-check --network mainnet --rpc <rpc-1> --rpc <rpc-2>`）。即使真实运行，`CHAIN-010` 也只比较给定 RPC 返回的数值/哈希是否一致，**不代表独立信任源、多提供商真实核验或对 RPC 诚实性的证明**（多个 RPC 可能同源、同时滞后或共同返回错误数据）。
- **CI 托管 runner 记录（2026-12-24，多 RPC 交叉验证提交 `c8790a8`/`69a4ddf`/`8fba9bb`）**：推送到 `origin main` 后，GitHub Actions run [51479141276](https://github.com/Zymonody7/x402-doctor/actions/runs/51479141276)（headSha `8fba9bbb8b9db9fa336bda9f85956d10550e588e`）的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **447 pass / 0 fail**（3119 expect() calls，18 files，6.66s）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过 + `bun src/cli.ts check-catalog examples` 通过（`filesTotal=1 filesPass=1 filesFail=0 errors=0 warnings=0 catalogFindings=0 verdict=pass`）；手动 `scan` job 按预期 skipped。该 runner 记录仅证明离线测试与示例校验在托管环境通过，不涉及任何真实链上数据或真实多 RPC 服务。

### 2.11 `check-catalog` 基线对比 / 回归检测 `--baseline` / `--fail-on-new` 验证记录（2026-12-25，**仅本地离线 fixture**）

- **功能性质**：`check-catalog <dir> --baseline <file>` 读取上一次 `check-catalog --format json`（或 `--out`）生成的本地 JSON 报告，把当前目录校验结果与基线做**结构化、稳定 key、多重集合**对比；`--fail-on-new` 使 CI 只按**新增**问题决定退出码。仍为**纯本地离线**（不发送任何网络请求，不写基线文件、不修改目录内容），只是额外读取用户指定的本地基线文件。
- **设计语义（本项目设计，不是 x402/Kite 官方规范）**：
  - **稳定 key**：manifest 级问题 `manifest:<error|warning>:JSON[相对文件路径, code, JSONPath]`；目录级 finding `catalog:<error|warning>:JSON[code, name, 排序后的 files[]]`。不含 message、源码行号、时间戳；`files[]` 顺序不影响目录 finding 匹配。
  - **多重集合**：按 key 计数；本次按规范顺序（files 相对路径排序 → 每文件 errors 后 warnings → catalogFindings）消费基线计数，前 `min(本次次数, 基线次数)` 次为 `unchanged`，多出的本次项为 `new`，基线剩余项（按基线顺序）为 `fixed`。不按集合去重，因此同一问题重复出现可被计数为增加。
  - **JSON**：带 `--baseline` 时顶层追加 `baseline: { file, summary }`（`file` 为传入路径原文；`summary` 为基线 `summary` 原样拷贝，无时间戳）与 `comparison: { new[], fixed[], unchangedCount, newErrors, newWarnings, resolvedErrors, resolvedWarnings }`；`new[]`/`fixed[]` 项含 `kind`/`severity`/`code`/`file`/`files`/`path`/`name`/`message`/`key`；`options` 追加 `failOnNew`。不带 `--baseline` 时报告结构与既有版本一致（无 `baseline`/`comparison`）。
  - **human**：`汇总` 后、`校验依据` 前追加「基线对比」段：`基线文件`、`基线汇总`、`对比计数`、`新增明细`、`已修复明细`（每类最多 20 条，超出显示 `… 还有 N 条（完整列表见 --format json）`；为空显示 `无`）。
  - **SARIF**：每条 result 加 `baselineState: "new" | "unchanged"`（与 JSON `new[]` 一致的规范顺序/计数）；`fixed` 项不输出为 result（SARIF 2.1.0 无 fixed 状态），而是记录在 `runs[0].properties["x402Doctor/baseline"]`（`file`、`newCount`、`fixedCount`、`unchangedCount`、`newErrors`、`newWarnings`、`resolvedErrors`、`resolvedWarnings`、`fixed[]`）；`partialFingerprints`/`locations`/`artifacts`/`ruleIndex` 不受基线影响。
  - **退出码**：不带 `--baseline` 或带 `--baseline` 但无 `--fail-on-new` → 沿用全量语义（`verdict=fail` → 1；`--fail-on-warn` 且有任一 warning → 1；否则 0）。`--baseline --fail-on-new` → `newErrors > 0` 为 1；否则 `--fail-on-warn && newWarnings > 0` 为 1；否则 0（旧 error/旧 warning 不阻断；`summary.verdict` 不改写）。`--fail-on-new` 无 `--baseline` → 用法错误（stderr，exit 2）。基线路径/结构错误 → `BASELINE_READ_FAILED`（空路径、缺失、不可读/目录）/ `BASELINE_INVALID`（非法 JSON、`reportVersion` 非 1、`files`/`catalogFindings`/`summary` 缺失或字段类型错误；`--format json|sarif` 时 `{ "error": { "code", "message" } }` 写 stdout）exit 2。
  - **信任边界**：不验证基线报告是否来自可信运行、是否来自同一目录或未被手工编辑；key 使用相对路径，因此对另一目录（或重命名/移动 manifest 后）的基线比较会把移动视为 `new` + `fixed`；`--fail-on-new` 只表示相对基线的增量门禁，不保证旧问题已修复；基线 JSON 应像其他 CI 配置一样保护。基线文件中的 `file` 路径会原样进入 JSON `baseline.file` 与 SARIF `runs[0].properties["x402Doctor/baseline"].file`。
- **本地虚构目录演示（`/tmp/x402-catalog-baseline-demo`，全部虚构 fixture，无真实服务）**：
  - 基线快照：`alpha/service.yaml`（有效 valid）、`beta/service.yaml`（缺 `description` + `schema: 2` → `MF-REQUIRED $.description`、`MF-VALUE $.schema` 共 2 error）、`delta/service.yaml`（有效 name=`gamma` → 1 catalog warning `CATALOG-NAME-PATH-MISMATCH`）。`bun src/cli.ts check-catalog /tmp/x402-catalog-baseline-demo/catalog --format json --out /tmp/x402-catalog-baseline-demo/baseline.json` → 基线 `summary = { filesTotal: 3, filesPass: 2, filesFail: 1, errors: 2, warnings: 0, catalogFindings: 1, catalogErrors: 0, catalogWarnings: 1, verdict: "fail" }`，退出码 1。
  - 当前快照：修复 `beta` 为有效 manifest；保留 `delta`；新增 `epsilon/service.yaml`（缺 `description` + `schema: 2` → 2 新 error）与 `fresh/service.yaml`（有效 name=`other` → 1 新 catalog warning）。`bun src/cli.ts check-catalog ... --baseline /tmp/x402-catalog-baseline-demo/baseline.json --fail-on-new` → 当前 `summary = { filesTotal: 5, filesPass: 4, filesFail: 1, errors: 2, warnings: 0, catalogFindings: 2, catalogErrors: 0, catalogWarnings: 2, verdict: "fail" }`；`comparison = { new: 3 项（2 error: epsilon 的 MF-REQUIRED/MF-VALUE + 1 warning: fresh 的 CATALOG-NAME-PATH-MISMATCH）, fixed: 2 项（beta 的 2 个 error）, unchangedCount: 1（delta 的 mismatch warning）, newErrors: 2, newWarnings: 1, resolvedErrors: 2, resolvedWarnings: 0 }`；因存在 new error 退出码 1；human 输出见 README §6.7.1。`--format sarif --baseline ... --fail-on-new --fail-on-warn` → 4 条 results：`MF-REQUIRED`(epsilon, `new`)、`MF-VALUE`(epsilon, `new`)、`CATALOG-NAME-PATH-MISMATCH`(delta, `unchanged`)、`CATALOG-NAME-PATH-MISMATCH`(fresh, `new`)；beta 的 2 条 fixed error 不作为 result，记录在 `runs[0].properties["x402Doctor/baseline"]`（`newCount: 3, fixedCount: 2, unchangedCount: 1, newErrors: 2, newWarnings: 1, resolvedErrors: 2, resolvedWarnings: 0, fixed: [...]`）；退出码 1。这些输出来自本机对上述虚构临时目录的真实执行，不是官方目录或真实服务。
- **自动化测试（全部离线，仅读本地临时目录/fixture JSON）**：新增 `tests/catalog-baseline.test.ts` **29 tests**，覆盖：稳定 key（消息/行号/文件顺序无关）、多重集合计数（重复 key 拆分 new/unchanged/fixed、空基线/空当前）、`collectCatalogIssues` 规范顺序、`loadBaselineReport`/`checkCatalog` 的 `BASELINE_READ_FAILED`/`BASELINE_INVALID`/`BASELINE_REQUIRED`（缺失/空路径/目录/坏 JSON/缺 `reportVersion`/`files`/`catalogFindings`/`summary`/坏 summary/坏文件/坏 issue/坏 finding）、`--out` 生成基线且同目录重跑（无 new/fixed、`unchangedCount=4`、JSON 无 `baseline`/`comparison` 基线形态、JSON 无时间戳可重复）、修改 fixture 后新增 error/新增 catalog warning/修复 error 分类、目录 finding 的 `files` 乱序与 message 改写仍为 unchanged、human「基线对比」段位置/计数/明细/截断（25 new → 20 条 + `… 还有 5 条`）、SARIF `baselineState`（new/unchanged/fixed 不输出）、`runs[0].properties["x402Doctor/baseline"]`、fingerprints/artifacts 不变、多重集合下重复项第二条为 new、`--fail-on-new` 退出码（旧 error+旧 warning 仍 0，含 `--fail-on-warn`；新 warning 无 `--fail-on-warn` 为 0 / 有则为 1；新 error 为 1；新 duplicate name 计入 `newErrors` 为 1；human/json/sarif 三格式）、`--fail-on-new` 无 `--baseline` 用法错误（exit 2，stderr）、`--baseline` 缺值/空值、`--out` 三格式联用与 `OUTPUT_WRITE_FAILED`、help 文本（子命令与顶层）与向后兼容（无基线无 `baseline`/`comparison` 字段）。
- **未验证 / 边界**：未在真实官方目录快照上做基线（官方目录 2026-12-23 只有 1 个 manifest，重复 name/失败分支仅由本地 fixture 覆盖；§2.9）；未在 GitHub 托管 runner 上单独执行 `--baseline` CLI 步骤（workflow 仅运行 `bun test` 与 `check-catalog examples`，但 `bun test` 会运行上述离线测试）；未实现多基线/合并基线、忽略规则列表、基线内容哈希/签名校验、自动获取上次 CI artifact；基线 JSON 的来源可信度与目录一致性由使用者自行保证。
- **CI 托管 runner 记录（2026-12-25，基线对比提交 `53a4b22`/`b8f9d5f`/`085b6ad`）**：推送到 `origin main` 后，GitHub Actions run [51705446291](https://github.com/Zymonody7/x402-doctor/actions/runs/51705446291)（headSha `085b6ad9d9f5de678c57e7db5bd981364f40a476`）的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过：`bun test` **476 pass / 0 fail**（3423 expect() calls，19 files，10.96s，含新增 `tests/catalog-baseline.test.ts` 29 tests）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过 + `bun src/cli.ts check-catalog examples` 通过（`filesTotal=1 filesPass=1 filesFail=0 errors=0 warnings=0 catalogFindings=0 verdict=pass`）；手动 `scan` job 按预期 skipped。该 runner 记录只证明离线测试（含基线对比单元/CLI 测试）与示例校验在托管环境通过；workflow 未在托管 runner 上单独执行 `--baseline` CLI 步骤，也不涉及任何真实目录历史或服务。

### 2.12 `verify-manifest` 声明 vs 实际 402 challenge 核验验证记录（2026-12-26，**仅本地 mock 离线验证**）

- **功能性质**：`verify-manifest <service.yaml>` 读取并校验登记在 Kite 服务目录的 `service.yaml`，对每个可扫描端点发一次**未支付** HTTP 请求，解析实际返回的 402 challenge，并与 manifest 声明的 `pay_to`、`network`、每个 endpoint 的 `price_usd` 比对，定位「地址换了、网络写错、改价没更新 manifest」等声明漂移。**本次仅在本机 `127.0.0.1` 的本地 mock 卖端、`Bun.serve` fixture 与注入 fetch 上验证，没有对任何真实已部署服务、真实 facilitator 或真实链发起请求**；`LIVE-*` 是本项目设计，不是 x402/Kite 官方规范。
- **复用与请求边界**：复用 `parseManifestFile`（缺失/非法 → `FILE_READ_FAILED` / `MANIFEST_INVALID`，exit 2）；URL 规划直接复用 `scan-manifest` 的 `planEndpointTargets` / `buildEndpointUrl` 与归一化 `normalizeBaseUrlOverride`（`{name}`/`:name` 占位符只从 `example_request.query` 原始值替换并百分号编码、取用后不再作为 query；其余原始类型 query 按原顺序转发；未解析占位符 → `status: "skipped"`、`url: null`、`skipReason.code: "UNRESOLVED_PATH_PLACEHOLDER"`，不发请求）；每个可扫描端点调用一次 `scanUrl`（不带 `paymentHeader`/`generatePayment`）：只发 `Accept`/`User-Agent`，**不带任何支付凭证**，不发送 `example_request.headers`/`body`（manifest method 仅设置请求方法，无 body），`redirect: "manual"`，每端点独立超时（`--timeout` 默认 8000 ms），body 上限 128 KiB，内部固定并发 4、输出顺序与 manifest 一致。不调用 `/verify` `/settle`，不访问 facilitator/RPC/上游。
- **`LIVE-001`..`LIVE-005` 语义（本项目设计，独立于 `X402-*`；`rules` 目录仍为 21 条）**：
  - `LIVE-001`（HTTP 402 + 可解析 challenge，pass/fail）：`parseHttpChallenge` 接受 v2 `PAYMENT-REQUIRED` 头或 v1/v2 JSON body（`scanUrl` 的解析结果：`decodeErrors` 为空、版本为 1/2、`optionCount > 0` 视为可解析）。网络错误/超时/读取失败（`REQUEST_FAILED`，`error.code` 为 `FETCH_FAILED`/`BODY_READ_FAILED`）、非 402（`NON_402_STATUS`，即使响应中带有可解析 challenge 也 fail）、HTTP 402 但无法解析（`CHALLENGE_UNPARSEABLE`）→ fail；fail 时端点 `status: "error"`、`error: { code, message }`，`LIVE-002..005` 不评估并列入 `notEvaluated[]`。
  - `LIVE-002`（manifest `pay_to`，pass/warn/fail）：只在解析后网络等于 manifest `network` 的 accepts 选项（匹配选项）中比较；每个匹配选项的 `payTo` 必须是合法 0x 地址且与 manifest `pay_to` 大小写不敏感相等 → pass；任一不相等（`PAY_TO_MISMATCH`）或非法/缺失（`INVALID_PAY_TO`）→ fail；**没有匹配网络选项** → warn（`NO_NETWORK_MATCH`，无法确认；真正的失败由 `LIVE-003` 报告）。
  - `LIVE-003`（manifest `network`，pass/fail）：用 `resolveChain` 解析每个选项的网络（v2 仅接受精确 `eip155:2366`/`eip155:2368`；v1 短名经 `config.v1Aliases`，大小写不敏感）；至少一个匹配 → pass；否则 fail（`NETWORK_MISMATCH`，消息/证据列出 challenge 原始网络与解析结果，未解析到 Kite 网络的短名标注「未解析到 Kite 网络」）。
  - `LIVE-004`（`price_usd`，pass/warn/fail）：对**每个**匹配选项，`amount`（v2 `amount` / v1 `maxAmountRequired`）必须是合法非负整数字符串（`^(0|[1-9][0-9]*)$`；JSON number、小数、前导零、缺失等 → `INVALID_AMOUNT`），用 `config.chains[manifest.network].decimals` 与 `formatUnits` 换算为十进制字符串，与 manifest `price_usd` 各自去掉小数尾零后做精确字符串比较（无浮点）；**全部匹配选项一致才 pass**，任一不一致 → fail（`PRICE_MISMATCH` / `INVALID_AMOUNT`，消息列出 manifest 数值与不一致选项的换算结果）；没有匹配网络选项 → warn（`NO_NETWORK_MATCH`，无法确认）。
  - `LIVE-005`（仅提示，pass/warn）：无 `--base-url` 时 pass（`MANIFEST_BASE_URL_USED`）；`--base-url` 归一化后等于 `manifest.base_url`（忽略末尾 `/` 与大小写）时 pass（`BASE_URL_OVERRIDE_SAME_AS_MANIFEST`）；否则 warn（`BASE_URL_OVERRIDDEN`，draft manifest 无 `base_url` 时为 `MANIFEST_BASE_URL_MISSING`），明确说明**未校验 manifest 声明的 `base_url` 本身是否可达或指向同一服务**。本地 mock 演示均带 `--base-url`，因此每条 verified 端点各带 1 条 `LIVE-005` warn。
- **报告与退出码**：JSON `reportVersion: 1`、`tool`、`target: { manifestFile, name, baseUrl, network, payTo, overrideBaseUrl? }`（`baseUrl` 为 manifest 声明值、draft 可为 `null`；`overrideBaseUrl` 仅给出 `--base-url` 时出现）、`scope: { liveNetworkRequests: true, unpaidRequestsOnly: true, paymentsSent: false, onChainSettlementVerified: false }`、`options: { timeoutMs, concurrency: 4 }`、`endpoints[]`（`index`/`method`/`path`/`url`/`status: verified|skipped|error`/`skipReason`/`httpStatus`/`challengeVersion`/`findings[]`/`summary`/`error`）、`skipped[]`、`summary: { endpointsTotal, verified, skipped, errors, pass, warn, fail, verdict: "pass"|"fail" }`、`notEvaluated[]`（`{ id, endpointIndex, endpoint, reason }`）。`verified` = 收到可解析 402 challenge 并完成比对（比对有 fail 仍为 `verified`）；`error` = 网络失败/超时、非 402 或无法解析（必带 `LIVE-001` fail）；`skipped` = URL 规划阶段跳过（无 findings）。`verdict = "fail"` 当且仅当 `fail > 0 || errors > 0`；warn 不使 verdict 为 fail。退出码：`0` 无 fail（`--fail-on-warn` 且 `warn > 0` 时为 `1`）；`1` 任一 LIVE fail（含端点错误）；`2` 用法/文件/manifest/配置/base-url 错误（`FILE_READ_FAILED`/`MANIFEST_INVALID`/`MANIFEST_NO_BASE_URL`/`INVALID_BASE_URL`/`INVALID_OPTIONS`）。`skipped` 与 `notEvaluated` 非空默认不阻断（与 `scan-manifest` 的 skipped 语义一致；需检查 `summary.skipped === 0`）。无 SARIF 输出。
- **本地 mock 真实运行（2026-12-26，仅 `127.0.0.1`，`bun src/cli.ts mock --port 4032`）**：
  - 虚构 manifest `/tmp/x402-verify-demo/service.yaml`（`status: testnet`、`network: eip155:2368`、`pay_to: 0xf3717C91c424BbCF7AE96E0A105253E985c616de`、`base_url: https://mock.example.com`，端点 `GET /v1/weather`（`query.city=demo`，`price_usd: "0.001"`）与 `GET /v1/weather-v1`（`"0.001"`））配合 `--base-url http://127.0.0.1:4032`：两个端点均 `status: "verified"`、`httpStatus: 402`（`challengeVersion` 分别为 2 与 1），每个端点 `LIVE-001..004` pass、`LIVE-005` warn，`summary = { endpointsTotal: 2, verified: 2, skipped: 0, errors: 0, pass: 8, warn: 2, fail: 0, verdict: "pass" }`，退出码 `0`；`--fail-on-warn` 因 `LIVE-005` warn 退出码为 `1`。v1 端点的 `LIVE-003` 证据显示 `network: "kite-testnet"` → `resolvedNetwork: "eip155:2368"`，`LIVE-004` 使用 `amountField: "maxAmountRequired"`。
  - 虚构 manifest `/tmp/x402-verify-demo/mismatch.yaml`（`pay_to` 改为 `0x1111…1111`、`/v1/weather` `price_usd: "0.002"`、新增 `/v1/missing` 与 `/v1/cities/{city}`）：`summary = { endpointsTotal: 3, verified: 1, skipped: 1, errors: 1, pass: 2, warn: 1, fail: 3, verdict: "fail" }`，退出码 `1`；`/v1/weather` 为 `LIVE-002` fail（`PAY_TO_MISMATCH`）+ `LIVE-004` fail（`PRICE_MISMATCH`，manifest `0.002` vs `0.001`），`/v1/missing` 为 HTTP 404 → `status: "error"` + `error.code: "NON_402_STATUS"` + 仅 `LIVE-001` fail，`/v1/cities/{city}` 为 `skipped`（`UNRESOLVED_PATH_PLACEHOLDER`，未发请求）；`notEvaluated[]` 共 9 条（error 端点 `LIVE-002..005` + skipped 端点 `LIVE-001..005`）。
  - network 不一致（虚构 manifest `status: live` + `network: eip155:2366` 对 testnet mock）：`LIVE-003` fail（`NETWORK_MISMATCH`，challenge 网络 `eip155:2368`）、`LIVE-002`/`LIVE-004` warn（`NO_NETWORK_MATCH`）、`LIVE-005` warn → `summary = { pass: 1, warn: 3, fail: 1, verdict: "fail" }`，退出码 `1`。
  - 以上输出均由本机真实执行产生（详见 README §6.14），但对象是**本地 mock 卖端**，不是任何真实服务或链上事实；未签名、未发送支付头、未调用 `/verify` `/settle`。
- **自动化测试（全部离线，`tests/verify-manifest.test.ts`，42 tests，587 expect() calls）**：纯函数覆盖 `LIVE-001..005` 全部分支（mainnet 6 decimals、尾零等价 `"0.100000" == 0.1`、更高精度不等、非法 `payTo`/`amount`（JSON number、小数、前导零、负数、空串、缺失）、多 accepts 只比较匹配网络项且全部一致才 pass、`LIVE-005` 四种情形）；真实本地 mock（`startMockServer({ port: 0 })`）覆盖 v2 `/v1/weather`、v1 `/v1/weather-v1`、`pay_to` 大小写不敏感与不一致、network 不一致、price 不一致、非默认 amount（0.1 与 `"0.100000"`；`0.001000000000000001` 精度不等）、mainnet mock（6 decimals、amount 1000）、未解析占位符跳过且不发请求、query 转发、多端点混合与顺序、无凭证/无 body、facilitator/上游从未被调用、注入 fetch 的 `LIVE-005`（无覆盖 pass、覆盖相同 pass、draft 无 base_url + 覆盖 warn）与请求形状断言（仅 `Accept`/`User-Agent`、`redirect: "manual"`、无 body）、不可达 mock → `FETCH_FAILED`、每端点超时隔离（`request timed out`）、本地 fixture 的 402 无法解析（JSON error body / 坏 base64 `PAYMENT-REQUIRED` / 空 accepts）、200 + 可解析 challenge 的非 402、POST + `example_request.headers`/凭证不发送、自定义/大写/未知 v1 别名、`config.chains[].decimals` 覆盖、报告确定性与 human/JSON 格式；CLI 子进程覆盖退出码 0/1/2、`--fail-on-warn`、`--format json` 结构、`--base-url` 末尾斜杠归一化、`--config` 与全部结构化 CLI 错误（`MANIFEST_INVALID`/`FILE_READ_FAILED`/`MANIFEST_NO_BASE_URL`/`INVALID_BASE_URL`/`CONFIG_INVALID`/`CONFIG_READ_FAILED`）与用法错误、help 文案。
- **未验证 / 边界**：未对任何真实已部署服务运行 `verify-manifest`（包括官方 `kite-x402-services` 模板服务）；未验证真实服务的 `--base-url` 覆盖或真实 `base_url` 可达性；`LIVE-*` 仅核对 `pay_to`/`network`/`amount` 三个声明，不检查 `asset`、`extra`、`scheme`、`maxTimeoutSeconds`、`resource` 或 endpoint 业务响应（这些属于 `scan`/`scan-manifest` 的 X402 规则范围）；`LIVE-004` 只做数值一致性比较，不评价定价是否合理；`LIVE-002`/`LIVE-004` 的「无法确认」warn 与 `LIVE-005` 覆盖 warn 是本项目设计选择；未在 GitHub 托管 runner 上执行针对真实服务的 `verify-manifest`（workflow 仅在 `bun test` 中运行其离线测试）。
- **CI 托管 runner 记录（2026-12-26，`verify-manifest` 提交 `e46581d`/`23be2e5`/`2ba94ef`）**：推送到 `origin main` 后，GitHub Actions run [51875988907](https://github.com/Zymonody7/x402-doctor/actions/runs/51875988907)（headSha `2ba94eff514c898deaf68c240cb62c38b1c7378b`）的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过（18s）：`bun test` **518 pass / 0 fail**（4010 expect() calls，20 files，11.71s，含新增 `tests/verify-manifest.test.ts` 42 tests）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过（`0 error(s) / 0 warning(s)`）+ `bun src/cli.ts check-catalog examples` 通过（`filesTotal=1 filesPass=1 filesFail=0 errors=0 warnings=0 catalogFindings=0 verdict=pass`）；手动 `scan` job 按预期 skipped。该 runner 记录只证明离线测试（含 `verify-manifest` 的本地 mock/fixture/注入 fetch 测试）与示例校验在托管环境通过；workflow 未在托管 runner 上对任何真实服务执行 `verify-manifest` 或 `--base-url` 步骤。

### 2.13 `scan-manifest` 基线对比 / 回归门禁 `--baseline` / `--fail-on-new` 验证记录（2026-12-27，**仅本地 mock / fixture 离线验证**）

- **功能性质**：`scan-manifest <service.yaml> --baseline <file>` 读取上一次 `scan-manifest --format json`（或 `--out`）生成的本地 JSON 报告，把本次未支付端点扫描结果与基线做**结构化、稳定 key、多重集合**对比；`--fail-on-new` 使 CI 只按**新增**问题决定退出码。`--baseline` 只额外读取用户指定的本地 JSON 文件（不增加网络请求、不写基线、不修改 manifest）；端点扫描本身仍与既有 `scan-manifest` 完全相同（每个可解析端点一次未支付 HTTP 请求、无任何支付凭证、不发送 `example_request.headers/body`、不调用 `/verify` `/settle`），仍是显式运行才联网的命令。新增 `--out <file>`（human/JSON/SARIF，失败 `OUTPUT_WRITE_FAILED` exit 2）。
- **设计语义（本项目设计，不是 x402/Kite 官方规范）**：
  - **参与对比的问题**：仅 `scanned` 端点上的 `warn`/`fail` finding 与 `status: "error"` 的端点级运行时错误；`pass` finding 不参与（旧 fail 修成 pass 即 `fixed`）；`skipped` 端点不参与（未解析占位符是 manifest 的确定性状态、从不阻断，不属于运行时回归）。
  - **稳定 key**：finding `finding:<fail|warn>:JSON[大写 method, manifest 原始 path, ruleId]`（如 `finding:fail:["GET","/v1/broken","X402-004"]`）；端点错误 `endpoint:error:JSON[大写 method, manifest 原始 path, errorCode]`（如 `endpoint:error:["GET","/v1/slow","FETCH_FAILED"]`）。**不包含**解析后的 URL、`base_url`、`--base-url` 覆盖的 host/port、query 字符串、endpoint `index`/顺序、`message`、`title`、`evidence`。
  - **多重集合**：按 key 计数；按规范顺序（manifest 端点顺序 → 每个 scanned 端点的非 pass findings 按报告顺序 → error 端点）消费基线计数，前 `min(本次次数, 基线次数)` 次为 `unchanged`，多出的本次项为 `new`，基线剩余项（按基线顺序）为 `fixed`。
  - **JSON**：带 `--baseline` 时顶层追加 `baseline: { file, summary }`（`file` 为传入路径原文；`summary` 为基线 `summary` 原样拷贝；无时间戳）与 `comparison: { new[], fixed[], unchangedCount, newFails, newWarns, resolvedFails, resolvedWarns, newErrors, resolvedErrors }`；`options` 追加 `failOnNew`；`new[]`/`fixed[]` 项含 `kind`（`finding-fail`/`finding-warn`/`endpoint-error`）、`severity`、`method`、`path`、`ruleId`（端点错误为 `null`）、`status`、`title`（端点错误为 `null`）、`message`、`key`。`newFails`/`newWarns`/`resolvedFails`/`resolvedWarns` 统计 finding；`newErrors`/`resolvedErrors` 统计**端点级 error**（不是 fail finding）。不带 `--baseline` 时报告结构完全不变（无 `baseline`/`comparison`，`options` 无 `failOnNew`）。
  - **human**：在端点结果与 `未评估` 行后追加「基线对比」段：`基线文件`、`基线汇总`、`对比计数`（`new=N（fail a / warn b / error c）· fixed=N（fail …）· unchanged=N`）、`新增明细`、`已修复明细`（每类最多 20 条，超出显示 `… 还有 N 条（完整列表见 --format json）`；为空显示 `无`）；finding 行形如 `[FAIL] GET /v1/new-endpoint X402-001 <标题>：<message>`，端点错误行形如 `[ERROR] GET /v1/slow endpoint-error: 端点请求失败（FETCH_FAILED）：…`。
  - **SARIF**：带 `--baseline` 时每条 result（非 pass finding 与 `X402-NET` 端点错误）添加 `baselineState: "new" | "unchanged"`（与 `comparison.new` 计数一致的规范顺序）；`fixed` 项不输出为 result（SARIF 2.1.0 无 fixed 状态），记录在 `runs[0].properties["x402Doctor/baseline"]`：`{ file, newCount, fixedCount, unchangedCount, newFails, newWarns, resolvedFails, resolvedWarns, newErrors, resolvedErrors, fixed[] }`；`partialFingerprints`/`locations`/`artifacts`/`ruleIndex`/`driver.rules` 不受基线影响（全部 fixed 时 `results`/`rules` 为空且无 `artifacts`，run properties 仍含 fixed 明细）。
  - **退出码**：不带 `--baseline` 或带 `--baseline` 但无 `--fail-on-new` → 沿用全量语义（`summary.fail > 0 || summary.error > 0` → 1；否则 `--fail-on-warn && summary.warn > 0` → 1；否则 0）。`--baseline --fail-on-new` → `comparison.newFails > 0 || comparison.newErrors > 0` 为 1；否则 `--fail-on-warn && comparison.newWarns > 0` 为 1；否则 0（旧 fail/warn/端点 error 不阻断；`summary.verdict` 不改写）。`--fail-on-new` 无 `--baseline` → 用法错误（stderr，exit 2）。基线缺失/不可读（含空路径、目录）→ `BASELINE_READ_FAILED`；非法 JSON 或结构不符（`reportVersion` 非 1、`endpoints` 非数组、`summary` 缺计数字段/坏 verdict、endpoint 字段/status/findings 非法、`status: "error"` 缺 `error.code/message`）→ `BASELINE_INVALID`（`--format json|sarif` 时 `{ "error": { "code", "message" } }` 写 stdout，human 写 stderr）；两者均在 manifest 校验与任何端点请求之前失败。
  - **信任边界**：不验证基线报告是否来自可信运行、是否对应同一 manifest/同一服务版本或未被手工编辑；key 基于 manifest `method` + 原始 `path`，因此改 endpoint 方法/路径（或规则集变化）会使同一问题表现为 `fixed` + `new`；换 `--base-url`/端口/query 不会改变 key；`--fail-on-new` 只表示相对基线的增量门禁，不保证旧问题已修复；基线 JSON 应像其他 CI 配置一样保护。
- **本地 mock 演示（2026-12-27，本机 `bun src/cli.ts mock --port 4037` + 虚构 manifest `/tmp/x402-scan-baseline-demo-20261227/`，仅 `127.0.0.1`）**：
  - 基线 `service.yaml`：`GET /v1/weather`（query `city=demo`，clean 17 pass）、`GET /v1/sloppy`（2 warn `X402-018/019`）、`GET /v1/broken`（7 fail `X402-004..010` + 1 warn `X402-011`）、`GET /v1/cities/{city}`（skipped）。`--format json --out baseline.json` → `summary = { endpointsTotal: 4, scanned: 3, skipped: 1, error: 0, pass: 40, warn: 3, fail: 7, verdict: "fail" }`，退出码 1；10 条可比对问题（7 fail + 3 warn）。同场景 `--baseline baseline.json --fail-on-new --format json` → `comparison = { new: [], fixed: [], unchangedCount: 10, newFails: 0, newWarns: 0, resolvedFails: 0, resolvedWarns: 0, newErrors: 0, resolvedErrors: 0 }`，退出码 **0**（旧 fail/warn 不阻断；`summary.verdict` 仍 `fail`）。
  - 修改后的 `service-changed.yaml`：移除 `GET /v1/broken`（7 fail + 1 warn → fixed），新增 `GET /v1/new-endpoint`（mock 404 → 3 条新 fail `X402-001/002/003`），新增 `POST /v1/sloppy`（方法不同 → 2 条新 warn `X402-018/019`），其余 3 个端点不变（`GET /v1/sloppy` 的 2 条 warn unchanged）。`--baseline baseline.json --fail-on-new` → `comparison = { new: 5 项（fail 3: GET /v1/new-endpoint X402-001/002/003 + warn 2: POST /v1/sloppy X402-018/019）, fixed: 8 项（fail 7: GET /v1/broken X402-004..010 + warn 1: GET /v1/broken X402-011）, unchangedCount: 2, newFails: 3, newWarns: 2, resolvedFails: 7, resolvedWarns: 1, newErrors: 0, resolvedErrors: 0 }`，当前 `summary = { endpointsTotal: 5, scanned: 4, skipped: 1, error: 0, pass: 47, warn: 4, fail: 3, verdict: "fail" }`，退出码 `1`（新增 fail）；human 输出见 README §6.12（含「基线对比」段）。`--format sarif --baseline baseline.json --fail-on-new` → 7 条 results（`X402-018`/`X402-019` GET `/v1/sloppy` `unchanged`；`X402-001/002/003` GET `/v1/new-endpoint` `new`；`X402-018/019` POST `/v1/sloppy` `new`），`runs[0].properties["x402Doctor/baseline"]` 记录 `newCount: 5, fixedCount: 8, unchangedCount: 2, newFails: 3, newWarns: 2, resolvedFails: 7, resolvedWarns: 1, newErrors: 0, resolvedErrors: 0` 与 8 条 `fixed[]`；退出码 1。以上均为本机真实执行输出，但对象是**本地 mock 卖端**与虚构 manifest，不是任何真实服务或真实历史基线；未签名、未发送支付头、未调用 `/verify` `/settle`。
- **自动化测试（全部离线，`tests/scan-manifest-baseline.test.ts`，32 tests，413 expect() calls）**：纯函数覆盖 key 只依赖 `status+method+path+ruleId` / `method+path+errorCode`（不含 host/port/URL/query/message）、多重集合重复 key 拆分与 kind 计数（newFails/newWarns/newErrors/resolved*）、空侧、`collectManifestIssues` 规范顺序与 pass/skipped 排除、`manifestIssueBaselineStates`（无 comparison 返回 null、重复项第二条为 new）；`loadScanManifestBaselineReport` 的 `BASELINE_READ_FAILED`（缺失/空路径/目录）与 `BASELINE_INVALID`（坏 JSON/非对象、缺/错 `reportVersion`、`endpoints`、`summary` 字段/verdict、endpoint/finding/error 字段共 24 种结构错误）、`scanManifest` 的 `BASELINE_REQUIRED` 与坏基线在任何请求前失败（注入 fetch 调用次数 0）、无基线报告结构不变/有基线追加 `baseline`/`comparison`/`options.failOnNew`；CLI 子进程（本地 `127.0.0.1` fixture 服务器 + 临时 manifest，全部 offline）：`--out` 生成基线后同场景重跑（无 new/fixed、`unchangedCount: 5`、旧 fail 下默认退出 1 / `--fail-on-new` 退出 0、JSON 无时间戳逐字节可重复）、修改 fixture（新增 fail/warn、修复旧 fail 与端点 error）的分类/计数/item 字段、不同 `--base-url` 端口（两个 fixture 服务器）与 query 下全部 unchanged、端点重排仍 unchanged、旧 warn/旧 fail/旧端点 error 在新门禁下不阻断、新 warn 仅在 `--fail-on-warn` 时阻断（0/1）、新端点 error 阻断（1）、`--fail-on-new` 无 `--baseline` 用法错误（exit 2，零请求）、`--config` 引入的新 fail 阻断且 `--concurrency`/`--include-reports` 联用、基线缺失/坏 JSON/结构不符/空值/缺值的 CLI 错误码与退出码 2（json/sarif stdout、human stderr，零请求）、链式基线可再次作为基线、SARIF `baselineState`/`runs[0].properties["x402Doctor/baseline"]`/fixed 不进 results/全 fixed 空 results/与无基线 SARIF 的 fingerprints/locations/artifacts 一致、human「基线对比」段与 20 条明细截断、`--out` 三格式与 `OUTPUT_WRITE_FAILED`、help 文本。
- **未验证 / 边界**：未对任何真实已部署服务的两次扫描做基线对比，也未使用真实 CI 历史报告作为基线；演示与测试中的基线/端点响应均由本地 mock / `127.0.0.1` fixture 构造；未在 GitHub 托管 runner 上单独执行 `scan-manifest --baseline` CLI 步骤（workflow 仅运行 `bun test` 与离线 `check-manifest`/`check-catalog examples`，上述 CLI 测试在 `bun test` 中运行）；未实现多基线/合并基线、忽略规则/路径列表、基线内容哈希或签名校验、自动下载上次 CI artifact；基线 JSON 的来源可信度与对应关系由使用者自行保证。
- **CI 托管 runner 记录（2026-12-27，`scan-manifest` 基线对比提交 `827db2a`/`2785768`/`8d60b68`）**：推送到 `origin main` 后，GitHub Actions run [52033475428](https://github.com/Zymonody7/x402-doctor/actions/runs/52033475428)（headSha `8d60b682ff81ff0237e2320b93d5b58ec9831b82`）的 `Tests and manifest self-check` job 在 `ubuntu-latest` 通过（job 24s）：`bun test` **550 pass / 0 fail**（4423 expect() calls，21 files，18.01s，含新增 `tests/scan-manifest-baseline.test.ts` 32 tests）+ `bun src/cli.ts check-manifest examples/service.yaml` 通过（`0 error(s) / 0 warning(s)`）+ `bun src/cli.ts check-catalog examples` 通过（`filesTotal=1 filesPass=1 filesFail=0 errors=0 warnings=0 catalogFindings=0 catalogErrors=0 catalogWarnings=0 verdict=pass`）；手动 `scan` job 按预期 skipped。该 runner 记录只证明离线测试（含 `scan-manifest --baseline` 的本地 `127.0.0.1` fixture 与 CLI 子进程测试）与示例校验在托管环境通过；workflow 未在托管 runner 上对任何真实服务执行 `scan-manifest --baseline` 或 `--out` 步骤，也不涉及任何真实历史基线。

## 3. 协议约定与依据等级

| 约定 | 本仓库做法 | 依据等级 |
|---|---|---|
| v2 `PAYMENT-REQUIRED` 响应头是 base64 编码 JSON | 严格 base64/base64url 解码；checksum canonical 校验 | 官方仓库 README + 社区参考实现 |
| v2 `amount` vs v1 `maxAmountRequired` | 按 `x402Version` 强制 | 官方仓库 README（v2）+ Kite Docs（v1） |
| v2 network 必须 CAIP-2；v1 用短名 | 规则 `X402-004` / `X402-005` | Kite Docs 明确 v1 短名与 v2 CAIP-2；官方仓库 README 的 Kite v2 示例 |
| `PAYMENT-SIGNATURE`（v2）/ `X-Payment`（v1 遗留） | scanner/卖方按版本选择 | 官方仓库 README + Kite Docs（X-Payment）；社区参考实现 |
| `PAYMENT-RESPONSE` 是 base64 JSON，含结算信息 | 结构校验 `success/settled`、`transaction/txHash`、`network` | 官方仓库 README 提及 header 与 tx hash；字段命名参考 x402 v2 / 社区模板（**不是**官方逐字 schema） |
| v1 支付响应头 `X-PAYMENT-RESPONSE`（base64 JSON，同 v2 mock 字段 + `mock/simulated`） | mock v1 卖方成功回放时返回；scanner 对 v1 支付回放读取该头（v2 仍读 `PAYMENT-RESPONSE`）；v1 402 响应 `Access-Control-Expose-Headers` 显式列出 `X-PAYMENT-RESPONSE`（同时列 `PAYMENT-REQUIRED` 以兼容现有 `X402-019` 规则） | Kite Docs 的 v1 流程使用 `X-Payment` 请求头；`X-PAYMENT-RESPONSE` 与 v1 CORS 头列表是**本项目本地 mock 约定/启发式选择**，未在真实 v1 卖方或 facilitator 上验证 |
| v1 支付载荷适配 `verifyExactEvmPaymentV1` | 校验 `x402Version: 1`、scheme/短网络别名（经 `v1Aliases`）后映射为 v2 等价 `accepted` 并复用 `verifyExactEvmPayment` | 本地设计；与 v2 mock 载荷约定一致的离线夹具，未在真实 facilitator 上验证 |
| v2 `PAYMENT-SIGNATURE` 载荷形状 `{ x402Version: 2, accepted, payload: { signature, authorization } }` | 生成与 mock 校验使用 | x402 v2 约定 + `kite-x402-axum` / `kite-x402-hono` 类型与测试交叉核对；v0.1.0 未对真实 facilitator 回放验证 |
| facilitator `/verify`、`/settle` 请求体 `{ x402Version, paymentPayload, paymentRequirements }` | mock 实现采用此形状 | 社区参考实现（Axum/Hono）+ x402 v2 约定；**mock 专属简化**，未声称与 `facilitator.pieverse.io/v2` 完全一致 |
| `PAYMENT-SIGNATURE` 可被 mock 真实验签 | 因 mock 使用同一本地载荷约定 | 本地测试；**未在真实 Kite facilitator 上验证** |
| `verifyingContract = asset` 而非 `payTo` | EIP-712 域与 domain separator 均使用 `asset` | EIP-712 / EIP-3009 语义；官方 README 的 EIP-712 提示与社区参考 |
| Kite 主网/测试网 EIP-712 域的具体值 | 内置默认：主网 name `Bridged USDC (Kite AI)` / version `2`，测试网 name `pieUSD` / version `1` | 官方仓库 README；2026-12-18 `chain-check` 在真实 RPC 上只读核实 `name()`、`decimals()`、`symbol()` 与链上 `DOMAIN_SEPARATOR()` 均与本地计算一致；主网 `version()` 返回 `"2"`，测试网 `version()` revert 但 domain separator 与 version `"1"` 的本地计算完全一致（§2.3） |
| v1 Kite 短名 | `kite` / `kite-mainnet` → 2366，`kite-testnet` → 2368（可配置） | **本地假设**；官方资料未给出 Kite 的 v1 短名，请按实际客户端覆盖 `v1Aliases` |
| `warnAboveWholeTokens = 10,000` | 仅 warn | 本地启发式，不是官方限额 |
| timeout 1–300 秒、scheme 默认 `exact` | 默认配置，可覆盖 | 本地策略；Kite Passport 使用 `exact` 有官方文档依据（“Passport pays with the x402 exact scheme”） |
| mock 响应附加 `mock: true` / `simulated: true` / `note` | 本地 mock 专属，用于诚实标注 | 本地设计；生产 facilitator 不应带这些字段，规则也不要求它们 |
| 402 响应 `Cache-Control` 应含 `no-store`（或 `no-cache`/`private`）且不含 `public` | `X402-018`（仅 warn） | **本地启发式建议，不是官方 x402 规范**；未对真实卖方/浏览器/CDN 验证（§2.5） |
| 带 `Access-Control-Allow-Origin` 的 402 响应应在 `Access-Control-Expose-Headers` 显式列出 `PAYMENT-REQUIRED`（裸 `*` 不视为通过） | `X402-019`（仅 warn） | **本地启发式建议，不是官方 x402 规范**；依据一般 CORS 语义（凭证模式请求下 `*` 不作通配）与浏览器端 payer 需求推断，未做真实浏览器验证（§2.5） |
| 付费成功（2xx、无凭证回显）响应 `Cache-Control` 应含 `no-store`/`no-cache`/`private` 且不含 `public` | `X402-020`（仅 warn） | **本地启发式建议，不是官方 x402 规范**；与 `X402-018` 同一判定，未对真实卖方/浏览器/CDN 验证（§2.8） |
| 带 `Access-Control-Allow-Origin` 的付费成功响应应在 `Access-Control-Expose-Headers` 显式列出 `PAYMENT-RESPONSE`（v2）/ `X-PAYMENT-RESPONSE`（v1）（裸 `*` 不视为通过） | `X402-021`（仅 warn） | **本地启发式建议，不是官方 x402 规范**；v1 头名沿用本项目 `X-PAYMENT-RESPONSE` 约定，未在真实浏览器或真实 v1 卖方验证（§2.8） |
| 多个同链 RPC 返回的只读链上结果应一致 | `CHAIN-010`（仅当提供 ≥2 个 RPC 时评估；只 pass/fail） | **本项目设计，不是 x402/Kite 官方规范**；比较字段/可选 version/hex 大小写/次级 RPC 失败即 fail 均为本项目选择；仅本地 mock 离线验证，**未**对两个独立公共 Kite RPC 实际交叉核验，也不构成独立信任证明（§2.10） |
| manifest 声明的 `pay_to` / `network` / endpoint `price_usd` 应与实际部署 402 challenge 一致 | `verify-manifest` 的 `LIVE-001`..`LIVE-005`（`LIVE-001` 可解析 HTTP 402；`LIVE-002` `pay_to`；`LIVE-003` `network`；`LIVE-004` `price_usd`；`LIVE-005` 覆盖提示） | **本项目设计，不是 x402/Kite 官方规范**；只发未支付请求、只比较这三个声明，仅本地 mock/注入 fetch 验证，**未**对任何真实已部署服务核验（§2.12） |
| 多 accepts 时只比较解析后网络等于 manifest `network` 的选项；全部匹配项一致才 pass；无匹配项时 `LIVE-002/004` warn「无法确认」 | `LIVE-002` / `LIVE-003` / `LIVE-004` | **本项目设计**；网络不一致由 `LIVE-003` fail，避免对未参与比对的选项下结论（§2.12） |
| `price_usd` 与 challenge `amount` 按 `10^decimals` 精确十进制比较（去尾零、无浮点） | `LIVE-004`（decimals 来自 `config.chains[network].decimals`） | **本项目设计**；`amount` 只接受非负整数字符串（JSON number/小数/前导零/缺失 → `INVALID_AMOUNT`）（§2.12） |
| `--base-url` 覆盖到与 `manifest.base_url` 不同的目标时应提示未校验声明的 `base_url` | `LIVE-005`（仅 warn，从不 fail） | **本项目设计**；本地 mock 演示与 `--fail-on-warn` 因此带 warn；无覆盖或覆盖值相同则 pass（§2.12） |
| 两次 `scan-manifest` 运行之间的问题对比应按端点稳定身份而非 URL/顺序/message 匹配 | `--baseline <file>` / `--fail-on-new`（key：`finding:<fail\|warn>:JSON[method, path, ruleId]` 与 `endpoint:error:JSON[method, path, errorCode]`；只对比 warn/fail findings 与端点 error；多重集合 new/fixed/unchanged） | **本项目设计，不是 x402/Kite 官方规范**；`pass`/`skipped` 不参与、`--fail-on-new` 只看新增 fail/端点 error（及配合 `--fail-on-warn` 的新增 warn）均为本项目选择；仅本地 mock / `127.0.0.1` fixture 离线验证，**未**对真实已部署服务运行（§2.13） |

## 4. 已验证 / 离线模拟 / 未验证

### 4.1 本地测试已验证（`bun test`，550 pass / 0 fail，21 个测试文件）

- Keccak-256 对空串、`"abc"`、quick brown fox、300 字节多 block 的公开/独立向量。
- 私钥 1 → `0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf`；EIP-55 校验和；EIP-712 Ether Mail domain separator；EIP-3009 typehash。
- ECDSA 确定性、low-S、恢复地址、篡改失败、错误域恢复失败。
- v1/v2 challenge 解析与畸形输入（base64、UTF-8、JSON、版本、accepts、未知字段等）。
- 21 条规则每个 pass/warn/fail 分支；header/body 冲突；mock 端到端。
- 402 响应头卫生 `X402-018/019`：缺失/空白/`public, max-age=60`/`no-store`/`private, max-age=0`/`no-cache`/大小写与多指令/引号值/冲突指令/无保护性指令；无 ACAO 不评估；ACAO 存在时 expose 缺失、不含、显式包含（大小写/逗号）、裸 `*`；`Set-Cookie` 不进入报告；`scanUrl` 端到端、本地 mock clean/sloppy、SARIF warning 映射与 21 条目录（`tests/header-hygiene.test.ts`，20 tests）。
- 付费成功响应头卫生 `X402-020/021`：无回放/回放失败/非 2xx/凭证回显/无响应头/旧版 observation 不评估；`Cache-Control` 缺失/空白/`no-store`/`private, max-age=0`/`no-cache`/`public, max-age=60`/仅 `max-age`/冲突/无保护性指令/大小写引号；ACAO 缺失不评估；ACAO 存在时 expose 缺失/为空/不含/显式包含（大小写/逗号）/裸 `*`/`*, PAYMENT-RESPONSE`；v1 要求 `X-PAYMENT-RESPONSE`、v2 要求 `PAYMENT-RESPONSE` 且互不替代；201 时 020/021 仍评估而 017 fail；402 与付费 200 响应头分离；`Set-Cookie` 与凭证不进入报告/SARIF；本地 mock clean/v1/sloppy/leaky 端到端与 direct paid fetch 头断言；SARIF warning 映射与 `defaultConfiguration.level = "warning"`（`tests/paid-response-hygiene.test.ts`，26 tests）。
- mock facilitator：真实 EIP-712 验签、`accepted` 不一致、金额/收款人不一致、过期/未生效、重放拒绝。
- mock 卖方：clean 上游不见凭证且 402/付费 200 头部卫生（`X402-018..021`）pass；leaky 上游收到并回显凭证 → `X402-016` fail，且 `X402-020/021` 因回显不评估（付费 findings 共 19 条：18 pass / 1 fail）；sloppy 未支付 `15 pass / 2 warn / 0 fail`（`X402-018/019` warn），付费回放 `17 pass / 4 warn / 0 fail`（`X402-020/021` 也 warn、无 fail）；broken 8 pass / 1 warn / 7 fail（`X402-019` 不评估）；reset。
- mock 卖方 v1 `/v1/weather-v1`（`tests/v1-mock-flow.test.ts`，26 tests）：v1 JSON body challenge 字段/别名/自定义 `v1Aliases`；`verifyExactEvmPaymentV1` 适配（有效、版本/形状/网络/scheme 错误，v2 校验器不受影响）；`--generate-payment` / `--payment` 端到端 21 pass 与 `X-PAYMENT-RESPONSE`（mock/simulated；`X402-020/021` pass）；篡改签名、过期、错金额、错 payTo、错资产域、错网络/scheme、v2 载荷、畸形头、重放均 402 且不返回 200；v1 上游请求与 observations 不含 `X-Payment`/凭证；`/__mock/reset` 对 v1 生效；CLI 子进程未支付/生成支付/已有支付回放。
- SARIF：`X402-018/019/020/021` 的 `defaultConfiguration.level` 为 `"warning"`（`tests/header-hygiene.test.ts` 与 `tests/paid-response-hygiene.test.ts`），其余规则与 `X402-NET` 保持 `"error"`（`tests/scan-manifest.test.ts` 既有断言）；`tests/scan-manifest.test.ts` 对顶层未评估 `X402-016/017/020/021` 有断言。
- CLI 子进程真实执行：退出码 0/1/2、JSON 错误、human 输出、`--generate-payment`、`--payment`、`--fail-on-warn`、`check-manifest`、`mock` 启停。
- `scripts/action-scan.sh` 本地执行（clean exit 0；leaky + generate-payment exit 1；GITHUB_OUTPUT 与报告文件）。
- `action.yml` / `.github/workflows/x402-doctor.yml` 经 `Bun.YAML.parse` 解析并检查关键结构。
- `facilitator` 只读检查：`FAC-001`..`FAC-007` 的 pass/warn/fail 全部分支、URL 归一化、超时、body 截断、非 200、非 JSON、网络错误（`FETCH_FAILED`）、本地 HTTP 服务器上的 CLI 退出码 0/1/2 与 help 文本（`tests/facilitator-check.test.ts`，22 tests）。
- `chain-check` 只读链上核验：零依赖 ABI 解码（动态 string、bytes32 string、bytes32、uint256、空/畸形/越界数据）、`CHAIN-001`..`CHAIN-007` 全部 pass/warn/fail 分支（chainId 不匹配、name/version/decimals/domain separator 不匹配、version revert/空返回仅 warn、symbol 仅 warn）、`CHAIN-008`（`eth_getCode` 非空 pass 并报告 `codeBytes`、前 32 字节摘要与 `assetCodeHash`，大字节码不进入报告全文、`0x` fail、JSON-RPC/HTTP error fail、畸形结果 fail）、`CHAIN-009`（EIP-1967 槽常量与本地 Keccak-256 计算一致、零槽 pass 非代理且不发 implementation 调用、非零槽且实现有代码 pass 并报告小写 `implementation`、实现 `0x` fail、实现 `eth_getCode` RPC 错误/畸形 fail、槽读取 JSON-RPC/HTTP error warn、槽值非 32 字节/非 hex/高 12 字节非零/非字符串 fail、大写 hex 归一化）、JSON-RPC 2.0 信封错误、HTTP 非 200、非法 JSON、截断、超时与网络错误（`FETCH_FAILED`）、请求形状断言（POST JSON-RPC、仅 `eth_chainId`+`eth_call`+`eth_getCode`+`eth_getStorageAt`、无凭证头、`redirect: "manual"`）、报告格式化（`onChain.assetHasCode`/`assetCodeBytes`/`assetCodeHash`/`proxy` 与 `rpc.contractCalls`）、单 RPC 时 `crossCheck: null` 且 `CHAIN-010` 列入 `notEvaluated` 与本地 mock JSON-RPC 服务器上的 CLI 退出码 0/1/2 与 help 文本（`tests/chain-check.test.ts`，64 tests）。
- `chain-check` 多 RPC 交叉验证（`tests/chain-cross-check.test.ts`，27 tests，全部离线，2026-12-24 新增）：见 §2.10——两个一致 RPC → `CHAIN-010` pass 与 `crossCheck` 摘要；chainId / name / domainSeparator（大小写不敏感）/ `assetCodeHash` / `proxy.isEip1967Proxy` / `proxy.implementation` / version / decimals / symbol 不一致 → fail + `discrepancies`；version revert 跳过比较；次级 RPC 网络错误/JSON-RPC error/HTTP 失败 → `failedRpcs` + `CHAIN-010` fail；主 RPC 传输错误 → `FETCH_FAILED` 且不查次级；三个 RPC 顺序执行；单 `rpcUrls`/默认 RPC 不触发交叉验证；非法次级 URL/空 `rpcUrls`；`evaluateCrossCheck` 纯函数；human「交叉验证」段与 JSON `crossCheck`；本地 mock 服务器上的重复 `--rpc`、`--rpc=<url>`、退出码 0/1/2 与 help。
- `scan-manifest` 与 SARIF 2.1.0：URL 拼接/规范化、原始类型 query 编码、`{name}` / `:name` 占位符替换与消费、未解析/畸形/非原始值占位符跳过、`manifest.ts` 类型化解析（`check-manifest` 行为不变）、混合场景汇总与稳定顺序、并发上限（1 与 2）与 `mapWithConcurrency`、单端点超时隔离、请求方法/query/无支付头/无 body/`example_request.headers` 不发送、`--include-reports`、注入 fetch、`--base-url`、`--config` 透传、`--fail-on-warn`，以及非法 manifest/缺文件/draft 无 base_url/坏参数/坏 base-url 的退出码 2 和 JSON 错误；SARIF 断言覆盖 `$schema`、`version`、driver 元数据、rules 与 `RULE_DEFINITIONS` 一致、`fail→error`/`warn→warning`/不输出 pass、`artifactLocation.uri` 规范化（相对路径/`file://`/URL）、`ruleIndex`、`properties`、`partialFingerprints` 稳定性、`X402-NET` 合成规则、空结果与 `scan --format sarif`（`tests/scan-manifest.test.ts`，46 tests）。
- `scan-manifest` 基线对比 / 回归门禁（`--baseline` / `--fail-on-new` / `--out`，`tests/scan-manifest-baseline.test.ts`，32 tests，全部离线，2026-12-27 新增）：稳定 key（finding `status+method+path+ruleId`；端点错误 `method+path+errorCode`；无 URL/端口/query/message/顺序；pass 与 skipped 不参与）、多重集合分类与计数拆分（重复 key、空侧、newFails/newWarns/newErrors/resolved*）、`collectManifestIssues` 规范顺序、`manifestIssueBaselineStates`、`loadScanManifestBaselineReport` 的 `BASELINE_READ_FAILED`/`BASELINE_INVALID` 全部结构错误、`BASELINE_REQUIRED` 与坏基线在请求前失败、无基线结构兼容、`--out` 生成基线与同场景重跑（无 new/fixed、JSON 无时间戳可重复、链式基线）、修改 fixture 的新增 fail/warn/端点 error 与修复旧 fail/端点 error、两个不同端口 `--base-url` fixture 与 query 下 key 的 URL/端口无关性、端点重排、`--fail-on-new` 退出码（旧问题 0（含 `--fail-on-warn`）、新 warn 0/1、新 fail 1、新端点 error 1、无 `--baseline` 用法错误 2、无 `--fail-on-new` 全量语义）、`--config`/`--concurrency`/`--include-reports` 联用、SARIF `baselineState` 与 `runs[0].properties["x402Doctor/baseline"]`（fixed 不进 results、全 fixed 空 results/rules/无 artifacts、fingerprints/locations/artifacts/ruleIndex 不变、`X402-NET`）、human「基线对比」段与 20 条明细截断、`--out` 三格式与 `OUTPUT_WRITE_FAILED`、help 文本。
- `check-catalog` 目录级 manifest 校验（`tests/check-catalog.test.ts`，34 tests，全部离线、仅读本地临时目录）：`service.yaml`/`*.service.yaml` 识别与无关 YAML 忽略、`.git`/`node_modules` 跳过、相对路径字典序稳定排序与重复调用逐字节一致、pass/fail/warn 混合汇总、重复 `name`（含无效 manifest 中可读出的 name、多重复 name 排序、单条 catalog finding 列出全部文件）、有效 manifest 父目录名与 `name` 不一致的启发式 warning（根目录 `service.yaml` 不误报）、无效 YAML/JSON/空文件 `MF-PARSE`、非映射根 `MF-TYPE` 与 `MF-CONDITIONAL`、缺失目录/非目录/空目录/无 manifest 的 `DIRECTORY_NOT_FOUND`/`NOT_A_DIRECTORY`/`CATALOG_EMPTY`、human 输出（标题/目录/逐文件行/错误明细/每文件 20 条截断/目录级问题/汇总/范围说明）与 JSON 确定性及字段、SARIF 2.1.0（`MF-*` 与 `CATALOG-*` 规则元数据、默认级别、manifest error/warning 与目录 finding 的 `level` 映射、相对 `artifactLocation.uri`、`region.startLine: 1`、`ruleIndex`、`properties`、稳定 `partialFingerprints`、`artifacts`、全 pass 空结果、无绝对路径泄漏）、`--out` 写 json/human/sarif 且 stdout 为空、`OUTPUT_WRITE_FAILED`、`--fail-on-warn`（默认 0 / 严格 1）、CLI 子进程退出码 0/1/2、JSON/SARIF 结构化错误与 help。
- `check-catalog` 基线对比 / 回归检测（`tests/catalog-baseline.test.ts`，29 tests，全部离线、仅读本地临时目录与 fixture JSON，2026-12-25 新增）：稳定 key（manifest `severity+file+code+path`；catalog `severity+code+name+排序 files`；消息/行号/文件顺序无关）、多重集合对比（重复 key 拆分、空侧、计数拆分）、规范顺序 `collectCatalogIssues`、`BASELINE_READ_FAILED`/`BASELINE_INVALID`/`BASELINE_REQUIRED` 全部错误分支（缺失/空路径/目录、坏 JSON、缺 `reportVersion`/`files`/`catalogFindings`/`summary`、坏 summary/文件/issue/finding）、`--out` 生成基线后同目录重跑（无 new/fixed、`unchangedCount`、JSON 无时间戳可重复、基线报告不含新字段）、修复/新增错误与 warning 的 JSON `comparison` 分类与 human 明细、目录 finding `files` 乱序/message 改写仍匹配、human 明细 20 条截断、SARIF `baselineState`/fixed 不进 results/`runs[0].properties["x402Doctor/baseline"]`/fingerprints 与 artifacts 不变/重复项顺序、`--fail-on-new` 退出码（旧 issue 仍 0（含 `--fail-on-warn`）；新 warning 0/1；新 error 1；新 duplicate name 1；三格式；无 `--fail-on-new` 全量语义）、`--fail-on-new` 无 `--baseline` 用法错误、`--baseline` 缺值/空值、`--out` 三格式联用与 `OUTPUT_WRITE_FAILED`、help 与向后兼容。
- `verify-manifest` 声明 vs 实际 402 challenge 核验（`tests/verify-manifest.test.ts`，42 tests，全部离线，2026-12-26 新增）：`LIVE-001`..`LIVE-005` 纯函数全部分支；本地 mock v2 `/v1/weather` 与 v1 `/v1/weather-v1` 匹配（4 pass + `LIVE-005` override warn、verdict pass）；`pay_to` 大小写不敏感与不一致；network 不一致（`LIVE-003` fail、`LIVE-002/004` warn）；`price_usd` 不一致；非默认 amount（0.1 与 `"0.100000"`）与更高精度不等；mainnet mock（6 decimals、amount 1000）；404 → 端点 error + `LIVE-001` fail（`NON_402_STATUS`）；不可达 mock → `FETCH_FAILED`；超时隔离（`request timed out`）；402 无法解析（JSON error body、坏 base64 `PAYMENT-REQUIRED`、空 accepts）；200 + 可解析 challenge 的非 402；多 accepts 只比较匹配网络项且全部一致才 pass；非法 payTo/amount；未知/自定义/大写 v1 别名；`config.chains[].decimals` 覆盖；`LIVE-005`（无覆盖 pass、覆盖相同 pass、不同覆盖 warn、draft 无 base_url + 覆盖 warn）；多端点混合、顺序与 `notEvaluated`；占位符 skipped 不发请求与 query 转发；POST/无凭证/无 body/忽略 `example_request.headers`；真实 mock 上 facilitator/上游未被调用；报告确定性与 human/JSON 格式；CLI 子进程退出码 0/1/2、`--fail-on-warn`、结构化 JSON 错误、`--base-url`/`--config` 与 help。

### 4.2 离线模拟（明确不是链上事实）

- mock `/settle` 返回的 `transaction` 是 `keccak256` 合成 hash，不是链上交易；没有签名广播。
- mock 交易所有 `mock: true`、`simulated: true`；报告 `scope.onChainSettlementVerified = false`，`mockSettlementObserved` 仅在响应带 mock/simulated 标记时为 true。`chain-check` 报告固定 `scope = { liveReadOnly: true, mutationsPerformed: false, onChainSettlementVerified: false, transactionsBroadcast: false }`。
- `tests/chain-check.test.ts` 与 `tests/chain-cross-check.test.ts` 中的 RPC 响应（含 `eth_getCode` 的模拟字节码与 `eth_getStorageAt` 的零槽/模拟实现地址槽值，以及多 RPC 交叉验证中的“一致/不一致/不可达”RPC）由测试用本地 ABI 编码器、`domainSeparatorHex` 与固定测试夹具构造的 mock JSON-RPC 服务器/注入 fetch 提供，明确是模拟数据，不是链上事实；模拟 implementation 地址与字节码均非真实合约；多 RPC 测试中的第二个 RPC 也是本地 mock，**不是**真实公共 Kite RPC。
- `tests/scan-manifest.test.ts` 中的卖方响应由测试内的本地 `127.0.0.1` `Bun.serve` fixture 或注入 fetch 构造；`tests/scan-manifest-baseline.test.ts` 的基线 JSON 由本地 `127.0.0.1` fixture 服务器的扫描输出生成（或为结构校验人工构造的最小基线对象），并用两个本地 fixture 端口验证 key 与 host/port 无关；README §6.12/§6.13 的演示输出来自本地 `bun src/cli.ts mock`（2026-12-27 的基线对比演示使用本地 `--port 4037` mock 与虚构 manifest），明确是本地 mock，不是真实服务或真实历史基线。SARIF 中的 `X402-NET` 是端点操作错误的合成规则，不是协议规则。
- v1 mock 卖方 `/v1/weather-v1` 的 challenge、`X-Payment` 验签、settle 结果与 `X-PAYMENT-RESPONSE` 全部来自本地 mock 内存状态；`transaction` 是 `keccak256` 合成 hash，响应带 `mock: true`/`simulated: true`，不是链上交易。README §6.3.1 与本文件 §2.6 的记录来自本地 `bun src/cli.ts mock`，不是真实 v1 服务或 facilitator。
- 付费成功响应头卫生 `X402-020/021` 的观测全部来自本地 mock（clean/v1/sloppy/leaky）与注入 `fetchImpl`；付费响应的 `Cache-Control`/ACAO/Expose-Headers 由 mock 构造，不代表真实卖方/CDN/浏览器行为（§2.8）。
- `check-catalog` 的混合 pass/fail/warn、重复 name、目录名不一致、SARIF 结果等测试/README 演示均来自本仓库构造的本地临时目录 fixture（如 `/tmp/x402-catalog-demo` 与 `/tmp/x402-catalog-baseline-demo`），是虚构 manifest，不是官方目录或真实服务；`CATALOG-DUPLICATE-NAME` 与 `CATALOG-NAME-PATH-MISMATCH` 是本项目目录约定/启发式，不是 Kite 官方 schema 要求（§2.9）。基线对比的测试基线 JSON 由同一 fixture 生成或按结构人工构造（用于顺序/重复/畸形场景），对比结果只说明本项目实现的稳定 key/多重集合语义，不是对任何真实目录历史变化的观测（§2.11）。
- `verify-manifest` 的测试响应来自本地 `startMockServer({ port: 0 })`、测试内 `Bun.serve` fixture（`127.0.0.1` 临时端口）或注入 `fetchImpl`；README §6.14 与 §2.12 的演示输出来自本地 `bun src/cli.ts mock`，明确是本地 mock，不是真实已部署服务；`LIVE-001`..`LIVE-005` 是本项目设计。
- mock payee 地址与 payer 地址都由公开测试字符串派生，任何人可推导私钥；**从未也不应接收真实资金**。
- 没有使用 `kpass`、Kite Passport session、真实 pieUSD faucet 或任何真实支付凭证。

### 4.3 未验证 / 需要真实环境确认

- 2026-12-18 已通过 `chain-check` 对 `https://rpc-testnet.gokite.ai` 与 `https://rpc.gokite.ai` 做只读 RPC 核验（`eth_chainId`、`name()`、`version()`、`decimals()`、`symbol()`、`DOMAIN_SEPARATOR()`，见 §2.3）；2026-12-21 补充只读 `eth_getCode(asset)` 与 `eth_getStorageAt(asset, EIP-1967 实现槽)`（见 §2.7）：两个资产地址均存在合约代码（testnet 5193 字节、mainnet 1798 字节），EIP-1967 实现槽均为零（按规则记为非 EIP-1967 代理/未设置实现槽，`implementation = null`）。**未**做任何写操作；测试网 `version()` 实测返回 `-32000 execution reverted`，仅 `DOMAIN_SEPARATOR()` 一致性间接确认其 EIP-712 `version = "1"`；**未**验证非零实现槽在真实链上的 implementation `eth_getCode` 分支（仅离线 mock 测试）、token 合约源码、其他代理标准（beacon/admin 槽或自定义代理）或升级历史，未查询余额/allowance，未验证 EIP-3009 `transferWithAuthorization` 在链上可执行。
- 只对 `https://facilitator.pieverse.io/v2/supported` 做过只读 GET（§2.2(a)）；**未**调用 `/verify` 或 `/settle`。mock facilitator 的 `/verify` `/settle` 请求/响应形状与错误码仍是本地约定，不保证与真实 Pieverse facilitator 完全一致。
- 未在真实 Kite mainnet/testnet 上完成一次 x402 支付，未使用 `kpass`，未验证 USDC.e / pieUSD 的实际扣款与到账。
- 未对接任何真实 x402 v1 卖方或真实 facilitator 验证 `/v1/weather-v1` 的互操作性；`X-PAYMENT-RESPONSE` 字段形状与 v1 CORS Expose-Headers 选择是本地 mock 约定；v1 结算同样是本地合成 hash，未上链。
- 未在 GitHub 托管 runner 上运行 `check-catalog` 对官方 `kite-x402-services` 目录的校验（只在 2026-12-23 本地只读拉取单个 `open-meteo-weather/service.yaml` 到临时目录运行；官方目录内容未提交到本仓库）；官方目录当时仅 1 个 manifest，重复 name、目录名不一致、多文件排序与失败退出码 1 等分支只由本地 fixture 测试覆盖。托管 runner 仅运行 `check-catalog examples`（见 §2.9 与 §4.3 的 CI 记录）。
- **`verify-manifest` 未对真实已部署服务运行**：2026-12-26 仅在本机 `127.0.0.1` mock 卖端、fixture 与注入 fetch 上离线验证（§2.12）；使用 `--base-url` 时只校验覆盖地址，`LIVE-005` 明确提示未校验 `manifest.base_url` 本身；`LIVE-*` 只核对 `pay_to`/`network`/`amount` 三个声明（不检查 `asset`/`extra`/`scheme`/`maxTimeoutSeconds`），且是本项目设计而非 x402/Kite 官方规范；`skipped` 端点与 `notEvaluated` 默认不阻断退出码（`--fail-on-warn` 会把 `LIVE-005` 覆盖提示也算作阻断）。未在托管 runner 上执行针对真实服务的 `verify-manifest` CLI 步骤（其离线测试在 `bun test` 中运行）。
- 未对真实已部署的 HTTPS 服务运行 `scan-manifest`（仅本地 mock/fixture；2026-12-27 的基线对比同样只使用本地 mock 与 `127.0.0.1` fixture，未对真实服务做两次扫描对比，也未使用真实 CI 历史报告作为基线；§2.13）；未在 GitHub 托管 runner 上执行 `upload-sarif` 或验证 GitHub code scanning 展示告警（README §6.13 与 workflow 注释为示例），也未在托管 runner 上单独执行 `scan-manifest --baseline` CLI 步骤（其离线测试在 `bun test` 中运行；`--fail-on-new` 只看新增问题、不保证旧问题已修复，基线 JSON 来源可信度与对应关系由使用者保证）。
- 未在 GitHub 托管 runner 上执行 `action.yml` 或手动 `workflow_dispatch` 的 `scan` job（本地脚本逻辑已测）。push 触发的 `tests` job 已十一次在托管 runner 上成功运行：2026-12-18 run 50215111319（248 pass + `check-manifest`）、2026-12-19 run 50337301488（294 pass + `check-manifest`）、2026-12-19 run 50502783037（316 pass + `check-manifest`）、2026-12-20 run 50563334084（342 pass + `check-manifest`）、2026-12-21 run 50713278662（360 pass + `check-manifest`）、2026-12-22 run 50999883578（386 pass + `check-manifest`）、2026-12-23 run 51240179965（420 pass + `check-manifest` + `check-catalog examples`）、2026-12-24 run 51479141276（447 pass + `check-manifest` + `check-catalog examples`）、2026-12-25 run 51705446291（476 pass + `check-manifest` + `check-catalog examples`）、2026-12-26 run 51875988907（518 pass + `check-manifest` + `check-catalog examples`）与 2026-12-27 run 52033475428（550 pass + `check-manifest` + `check-catalog examples`），证实了 `oven-sh/setup-bun@v2`、`actions/checkout@v4` 与测试命令在托管环境可用；`action.yml` 的 `scan` job 涉及的 `upload-artifact@v4` 以及 `scan-manifest` 的 `upload-sarif` 示例仍未在托管 runner 上验证。托管 runner 未单独运行 `check-catalog --baseline`、`scan-manifest --baseline` 或 `verify-manifest` CLI 步骤（`tests/catalog-baseline.test.ts`、`tests/scan-manifest-baseline.test.ts` 与 `tests/verify-manifest.test.ts` 在 `bun test` 中运行，§2.11、§2.12、§2.13）。
- 远端卖方是否把凭证写入自己的日志/上游无法由黑盒扫描确认；只检查客户端可见响应与 challenge 字段名。
- `X402-018..021` 的判定是本地启发式建议，不是官方 x402 规范；未在真实浏览器、真实跨域 payer 或 CDN/反向代理环境中验证，也未对真实已部署卖方、官方模板或真实 facilitator 回测这些规则（§2.5、§2.8）。`X402-020/021` 只能观察客户端可见的付费响应头，受 2xx + 无凭证回显门控，不验证缓存命中、`Vary` 或多值头合并边界，v1 只认 `X-PAYMENT-RESPONSE` 也属于本项目设计选择。
- **多 RPC 交叉验证（`CHAIN-010`）未对真实多端点运行**：2026-12-24 只在本机 mock RPC（`127.0.0.1`）上离线验证；**未**对两个独立公共 Kite RPC endpoint 或不同 RPC 提供商实际执行交叉核验，也未验证真实环境下的 RPC 延迟差异/区块高度差异（`latest` 竞态）对比较结果的影响。`CHAIN-010` 只比较给定 RPC 返回值的一致性，不能证明任一 RPC 诚实或数据正确（§2.10）。
- 默认公共 RPC 结果只代表 2026-12-18 与 2026-12-21 某个时间点 `latest` 的观测；未独立验证 RPC 运营方/节点软件的可信度。多 RPC 交叉验证同样不验证 RPC 可信度，且真实多提供商交叉核验尚未执行（§2.10）。
- 自定义密码学实现未做外部审计。

## 5. 复核命令

```bash
# 全部离线测试（只使用 localhost 临时端口与离线注入 fetch）
bun test

# 真实 facilitator 只读检查（需要网络；单次 GET /supported）
bun src/cli.ts facilitator
# 或：bash scripts/verify-live.sh

# 真实 Kite RPC 只读链上核验（需要网络；每个网络 1 次 eth_chainId + 5 次 eth_call + eth_getCode + eth_getStorageAt；不签名/不广播）
bun src/cli.ts chain-check --network testnet
bun src/cli.ts chain-check --network mainnet --format json
# 多 RPC 交叉验证（需要用户自行提供同一 Kite 网络的 ≥2 个 RPC URL；每个 RPC 最多 9 次只读请求；CHAIN-010）
# 说明：仓库内置每个网络只有 1 个默认 RPC；2026-12-24 未对两个独立公共 Kite RPC 实际运行此命令（§2.10）
bun src/cli.ts chain-check --network mainnet --rpc https://rpc-a.example --rpc https://rpc-b.example --format json

# 本地 mock 演示
bun src/cli.ts mock --port 4020
# 另一个终端：
bun src/cli.ts scan http://127.0.0.1:4020/v1/weather
bun src/cli.ts scan http://127.0.0.1:4020/v1/weather --generate-payment --format json
bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1
bun src/cli.ts scan http://127.0.0.1:4020/v1/weather-v1 --generate-payment
bun src/cli.ts scan http://127.0.0.1:4020/v1/leaky --generate-payment
bun src/cli.ts scan http://127.0.0.1:4020/v1/sloppy
bun src/cli.ts scan http://127.0.0.1:4020/v1/broken --format sarif
bun src/cli.ts check-manifest examples/service.yaml
# 目录级 manifest 批量校验（纯本地离线，无网络请求）
bun src/cli.ts check-catalog examples
bun src/cli.ts check-catalog services/ --format json --out catalog-report.json
bun src/cli.ts check-catalog services/ --format sarif --out x402-catalog.sarif
bun src/cli.ts check-catalog services/ --fail-on-warn
# 基线对比 / 回归检测（读取上一次的 JSON 报告；纯本地离线；--fail-on-new 仅新增问题阻断）
bun src/cli.ts check-catalog services/ --baseline catalog-baseline.json --fail-on-new
bun src/cli.ts check-catalog services/ --baseline catalog-baseline.json --fail-on-new --fail-on-warn --format sarif
# manifest 批量扫描（示例 manifest 的路径为 /v1/forecast；用 --base-url 指向本地 fixture 或 mock）
bun src/cli.ts scan-manifest service.yaml --format json --concurrency 2
bun src/cli.ts scan-manifest service.yaml --format sarif
bun src/cli.ts scan-manifest service.yaml --base-url http://127.0.0.1:4020
# 基线对比 / 回归门禁（读取上一次 scan-manifest --format json 报告；--fail-on-new 仅新增 fail/端点 error 阻断）
bun src/cli.ts scan-manifest service.yaml --base-url http://127.0.0.1:4020 --format json --out scan-baseline.json
bun src/cli.ts scan-manifest service.yaml --base-url http://127.0.0.1:4020 --baseline scan-baseline.json --fail-on-new
bun src/cli.ts scan-manifest service.yaml --base-url http://127.0.0.1:4020 --baseline scan-baseline.json --fail-on-new --fail-on-warn --format sarif --out x402.sarif
# manifest 声明 vs 实际 402 challenge 核验（仅发未支付请求；--base-url 指向本地 mock；LIVE-001..LIVE-005）
bun src/cli.ts verify-manifest service.yaml --base-url http://127.0.0.1:4020
bun src/cli.ts verify-manifest service.yaml --base-url http://127.0.0.1:4020 --format json
bun src/cli.ts verify-manifest service.yaml --base-url http://127.0.0.1:4020 --fail-on-warn
```

若未来更新了 Kite 网络/资产/EIP-712 值，请先更新本文件与 `docs` 中的依据，再修改 `src/config.ts` 默认值与相关测试；不要把未核实的常量写成“官方确认”。
