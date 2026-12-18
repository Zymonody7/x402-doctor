# x402-doctor

**x402 卖方一致性测试套件 + 本地 mock facilitator + 可选 GitHub Action**（面向 Kite 生态，v0.1.0）

> **English summary:** `x402-doctor` is an original, dependency-free TypeScript/Bun toolkit for sellers implementing x402 payments on Kite. It parses x402 v1 (JSON body) and v2 (`PAYMENT-REQUIRED`) challenges, runs 17 stable consistency rules (`X402-001`..`X402-017`) with pass/warn/fail evidence, generates real offline EIP-712 / EIP-3009 test signatures, and ships a localhost mock facilitator + seller fixture for offline end-to-end tests and demos. A composite GitHub Action turns failed rules into a failing CI check. Everything cryptographic (Keccak-256, secp256k1 ECDSA, EIP-712) is implemented locally; automated tests (248 offline tests) and demos never touch external networks or broadcast transactions. v0.1.0 also ships two explicit read-only live commands: `facilitator` (one GET `/supported`, 7 stable checks `FAC-001`..`FAC-007`) verifying that a live facilitator advertises x402 v2 `exact` for both Kite networks, and `chain-check` (read-only JSON-RPC `eth_chainId` + `eth_call`, 7 stable checks `CHAIN-001`..`CHAIN-007`) verifying the live Kite chain ID and the settlement token's `name()`, `version()`, `decimals()`, `symbol()` and `DOMAIN_SEPARATOR()` against the built-in config. Both were run against the real public endpoints on 2026-12-17/2026-12-18: mainnet USDC.e passes all 7 CHAIN checks; testnet pieUSD passes 6 with 1 warning because its `version()` call reverts (`execution reverted`) while its on-chain `DOMAIN_SEPARATOR()` exactly matches the locally computed EIP-712 separator with `version: "1"` (see `docs/VERIFICATION.md`).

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

`x402-doctor` 把这些检查做成一个可重复、可断言的 CLI + CI 工具，并自带本地 mock facilitator 与测试卖方，**不需要真实资金、RPC 或外网**就能端到端验证实现。

> 范围声明：本工具做的是**离线/协议层一致性检查**，不是安全审计，也不是链上结算验证器。`PAYMENT-RESPONSE` 只做结构校验；本地 mock 的结算响应明确标注 `mock: true` / `simulated: true`，**没有广播任何交易**。

---

## 2. 核心特性

- **v1 + v2 Challenge 解析器**：支持 v2 `PAYMENT-REQUIRED` base64 响应头（以及 v2 JSON body）、v1 JSON body；对非 canonical base64、非 UTF-8、畸形 JSON、缺失/不支持版本、空 `accepts`、非对象选项等给出结构化错误码。
- **17 条稳定 ID 的一致性规则**（`X402-001`..`X402-017`）：每条规则输出 `pass` / `warn` / `fail`、中文说明与可机读 `evidence`；未评估的规则单独列出原因。
- **真实离线密码学**：零依赖实现 Keccak-256、secp256k1 ECDSA（RFC 6979 确定性 nonce、low-S、公钥恢复）与 EIP-712 / EIP-3009 `TransferWithAuthorization` 摘要；测试用固定公钥地址的**公开测试私钥**，只用于夹具，绝不用于真实资金。
- **可注入 Signer + 离线支付生成**：`--generate-payment` 为合规 challenge 生成真实可验签的 `PAYMENT-SIGNATURE` 并回放；不广播、不触碰链上状态。
- **本地 mock facilitator + 卖方夹具**：单进程 localhost HTTP 服务，实现 `/supported`、`/verify`、`/settle`（同时挂在 `/v2/*` 下），真实做 EIP-712 验签、时间窗与 nonce 重放检查；内置 clean / leaky / broken 三种卖方演示路径、mock 上游与可断言的请求日志。
- **只读 facilitator 检查（`facilitator` 命令）**：对 facilitator 做一次 `GET /supported`（默认 `https://facilitator.pieverse.io/v2`），执行 7 条稳定检查 `FAC-001`..`FAC-007`：端点可达、响应为 JSON 对象、`kinds[]` 结构合法、Kite 主网 `eip155:2366` 与测试网 `eip155:2368` 是否声明 `x402Version: 2` + 配置支持的 scheme（默认 `exact`）、是否存在版本/scheme 不受支持的 Kite 条款、`signers` 元数据是否覆盖 EVM（仅 warn）。只读，不调用 `/verify` 或 `/settle`、不签名不广播。
- **只读链上核验（`chain-check` 命令）**：对 Kite RPC 发送只读 JSON-RPC（1 次 `eth_chainId` + 5 次 `eth_call`：`name()` / `version()` / `decimals()` / `DOMAIN_SEPARATOR()` / `symbol()`），零依赖实现 ABI 解码（动态 string 与 bytes32 string、bytes32、uint256），并用本地 EIP-712 实现计算期望 `DOMAIN_SEPARATOR` 与链上值逐字节比对；执行 7 条稳定检查 `CHAIN-001`..`CHAIN-007`。默认 testnet，可用 `--network` / `--rpc` 覆盖；不签名、不发交易、不需要私钥或凭证、不证明结算。`facilitator` 与 `chain-check` 是仅有的两个显式联网命令，且均只在显式运行时联网。
- **CLI**：`scan`、`mock`、`check-manifest`、`facilitator`、`chain-check`、`rules`，支持人类可读报告与 `--format json`，退出码区分规则失败与运行失败。
- **Manifest 校验**：`check-manifest` 按官方 `gokite-ai/kite-x402-services` 的 `schema/service.schema.json` 核心约束校验 `service.yaml`（零依赖，使用 Bun 内置 YAML 解析）。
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
- 开发期对官方仓库的核对是只读的（GitHub API / 本地克隆只读查看）；**测试只访问 localhost mock 临时端口或注入的离线 fetch**，不访问任何外部网络；外部访问入口只有两个显式命令：`facilitator`（单次 `GET /supported`）与 `chain-check`（只读 JSON-RPC `eth_chainId` + `eth_call`）。
- 本仓库的 mock facilitator 不连接 `facilitator.pieverse.io`；mock RPC 测试不连接 `rpc.gokite.ai` / `rpc-testnet.gokite.ai`。只有显式运行 `facilitator` 或 `chain-check` 子命令时才会访问对应外部端点，且从不调用 `/verify` `/settle`、从不签名或广播交易。

**2026-12-17 真实只读核验（详见 [docs/VERIFICATION.md](docs/VERIFICATION.md) §2.2）：**

- `bun src/cli.ts facilitator` 对 `https://facilitator.pieverse.io/v2/supported` 返回 HTTP 200，`kinds` 共 8 条，其中 `eip155:2366` 与 `eip155:2368` 均为 `{"x402Version": 2, "scheme": "exact"}`，`signers` 含 `eip155:*`；`FAC-001`..`FAC-007` 全部 pass（7 pass / 0 warn / 0 fail）。
- 官方仓库 `gokite-ai/kite-x402-services`（commit `893a2750`）的 `templates/typescript-express` 在本地启动后，`scan` 分别对其 testnet（pieUSD，`eip155:2368`）与 mainnet（USDC.e，`eip155:2366`）的 `/v1/forecast` 402 响应得到 **15 pass / 0 warn / 0 fail**，说明内置 Kite 链/资产/EIP-712 默认值与官方 SDK（`@x402/express` 2.25.0）实际输出的 challenge 一致。
- 边界：以上只涉及未支付响应的只读 GET 和本地模板的 402 输出；**没有**调用 `/verify` 或 `/settle`，**没有**签名/广播交易或资金移动，也不能证明该 facilitator 的结算能力。

**2026-12-18 真实只读链上核验（详见 [docs/VERIFICATION.md](docs/VERIFICATION.md) §2.3）：**

- `bun src/cli.ts chain-check --network testnet` 对 `https://rpc-testnet.gokite.ai` 执行 1 次 `eth_chainId` + 5 次 `eth_call`（全部 HTTP 200）：`eth_chainId = 0x940`（2368），`name() = "pieUSD"`，`decimals() = 18`，`symbol() = "pieUSD"`，链上 `DOMAIN_SEPARATOR = 0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182` 与本地按 `pieUSD` / version `"1"` / chainId 2368 / asset 计算值逐字节一致。`version()` 返回 JSON-RPC error `-32000 execution reverted`（该合约未暴露 `version()` 函数），按设计记为 `CHAIN-004` warn；结果 **6 pass / 1 warn / 0 fail**（退出码 0）。
- `bun src/cli.ts chain-check --network mainnet` 对 `https://rpc.gokite.ai`：`eth_chainId = 0x93e`（2366），`name() = "Bridged USDC (Kite AI)"`，`version() = "2"`，`decimals() = 6`，`symbol() = "USDC.e"`，链上 `DOMAIN_SEPARATOR = 0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d` 与本地计算一致；**7 pass / 0 warn / 0 fail**（退出码 0）。
- 分析：内置 Kite 常量（chainId、asset、name、version、decimals、symbol 与 EIP-712 domain separator）与真实部署一致，无需修改 `src/config.ts`。测试网 `version()` revert 是合约接口差异，不影响 EIP-712 域：链上 `DOMAIN_SEPARATOR()` 明确使用了 version `"1"`。
- 边界：只读 `eth_chainId` 与 `eth_call(..., "latest")`；不签名、不广播交易、不查询余额、不调用 facilitator `/verify` `/settle`，不能证明支付结算或代币转账可执行。

---

## 4. 架构总览

```
                           ┌──────────────────────────────┐
  Parser (src/parser.ts)   │  v1 JSON body / v2 base64    │
  ────────────────────────▶│  PAYMENT-REQUIRED header     │──▶ 结构化 ParseIssue
                           └──────────────┬───────────────┘
                                          ▼
  Rules (src/rules.ts)     17 条稳定规则，pass/warn/fail + evidence
                                          │
        ┌─────────────────────────────────┼─────────────────────────────────┐
        ▼                                 ▼                                 ▼
  Scanner (src/scanner.ts)         Payment (src/payment.ts)         Mock (src/mock.ts + facilitator.ts)
  未支付探测 + 可选支付回放         真实 EIP-712 签名 / 可注入 signer   /supported /verify /settle
  echo 指纹检测 / 限时 / 限 body    Keccak + secp256k1 + EIP-712      clean / leaky / broken 卖方 + 上游
        │                                 │                                 │
        ▼                                 └──────────────┬──────────────────┘
  Report (src/report.ts)                                 ▼
  human / JSON + 退出码                    tests/（248 个离线测试）

  显式只读联网命令（不在离线规则链内）:
  FacilitatorCheck (src/facilitator-check.ts) — 单次 GET /supported → FAC-001..FAC-007
  ChainCheck (src/chain-check.ts) — eth_chainId + eth_call → CHAIN-001..CHAIN-007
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
├── src/
│   ├── cli.ts                     # scan / mock / check-manifest / facilitator / chain-check / rules
│   ├── config.ts                  # Kite 网络/资产默认值与 --config 覆盖
│   ├── parser.ts                  # v1/v2 challenge 解析与结构化错误
│   ├── rules.ts                   # 17 条 X402 规则与汇总
│   ├── scanner.ts                 # HTTP 探测、支付回放、回显检测、报告组装
│   ├── payment.ts                 # 离线支付生成、signer 接口、凭证指纹
│   ├── facilitator.ts             # mock facilitator 的纯验证逻辑（EIP-712 验签等）
│   ├── facilitator-check.ts       # 只读 GET /supported（FAC-001..FAC-007）
│   ├── chain-check.ts             # 只读 JSON-RPC 链上核验（CHAIN-001..CHAIN-007）与 ABI 解码
│   ├── mock.ts                    # localhost mock facilitator + 卖方 + 上游
│   ├── manifest.ts                # service.yaml 校验
│   ├── report.ts                  # human / JSON 报告渲染
│   ├── test-keys.ts               # 公开、确定性的 TEST-ONLY 密钥
│   ├── errors.ts / version.ts
│   ├── crypto/{keccak,secp256k1,eip712}.ts
│   └── util/{address,base64,hex,stable-json}.ts
└── tests/                         # 12 个测试文件、248 个测试
```

---

## 5. 安装与运行

要求 **Bun >= 1.4**（使用 `Bun.serve` 与内置 `Bun.YAML`）。**零运行时依赖**，无需 `bun install`，离线可运行。

```bash
cd x402-doctor
bun --version          # 开发验证环境：1.4.5
bun test               # 248 pass / 0 fail (12 files)
bun src/cli.ts --help
```

如果希望直接使用 `x402-doctor` 命令，可在本机执行 `bun link`（不涉及任何远端发布）；本文其余示例均使用 `bun src/cli.ts`。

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
Seller (leaky)  : http://127.0.0.1:4020/v1/leaky  (demo bug: forwards + echoes credentials)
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
结论      : PASS — 15 pass / 0 warn / 0 fail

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
未评估    : X402-016（需要支付回放（--payment 或 --generate-payment））；X402-017（需要支付回放（--payment 或 --generate-payment））
```

退出码 `0`，`notEvaluated` 明确说明 `X402-016/017` 需要支付回放才会评估。

### 6.3 离线生成测试支付并回放

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/weather --generate-payment
...
支付回放  : 已执行（offline-generated-test-payment，PAYMENT-SIGNATURE）→ HTTP 200 · PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）
            凭证回显: 未检测到
结论      : PASS — 17 pass / 0 warn / 0 fail

范围说明  : 仅离线协议/结构检查；不广播交易，也不证明链上结算。
            PAYMENT-RESPONSE 标有 mock/simulated：只表示本地模拟结算，未上链。
...
```

这次回放实际经过了：本地生成 EIP-712 签名 → `mock seller` → mock facilitator `/verify`（真实公钥恢复验签）→ mock 上游 → `/settle` → 200 + `PAYMENT-RESPONSE`。`PAYMENT-RESPONSE` 解码后包含 `success: true`、合成的 `transaction`（64 位 hex）、`network`，以及明确的 `mock: true; simulated: true`。**这不是链上结算。**

### 6.4 检测凭证回显（leaky 卖方）

`/v1/leaky` 是故意写坏的演示端点：它把 `PAYMENT-SIGNATURE` 转发给 mock 上游，上游把收到的头回显在响应 body 里。

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/leaky --generate-payment
...
支付回放  : 已执行（offline-generated-test-payment，PAYMENT-SIGNATURE）→ HTTP 200 · PAYMENT-RESPONSE 有（标有 mock/simulated：仅本地模拟结算，未上链）
            凭证回显: 检测到（body）
结论      : FAIL — 16 pass / 0 warn / 1 fail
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
  "summary": { "pass": 16, "warn": 0, "fail": 1, "total": 17, "verdict": "fail" },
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

`X402-016` 的指纹包括原始 header、解码后的签名与 nonce；报告中只记录回显**位置**（如 `body`、`header:x-debug`），不打印任何凭证值。

### 6.5 不合规 challenge 演示

```bash
$ bun src/cli.ts scan http://127.0.0.1:4020/v1/broken --format json
# summary: { "pass": 7, "warn": 1, "fail": 7, "total": 15, "verdict": "fail" }
# 失败: X402-004,005,006,007,008,009,010；警告: X402-011（网络无法解析）；退出码 1
```

### 6.6 回放已有支付凭证

```bash
# 在本例中 PAYMENT_SIGNATURE 是你自己的测试凭证；工具不会把它写入报告，
# 但 shell history / 进程环境仍可能暴露它，切勿使用真实资金凭证做演示。
bun src/cli.ts scan https://seller.example/v1/data --payment "$PAYMENT_SIGNATURE" --format json
```

- 工具根据 challenge 版本选择 header：v2 用 `PAYMENT-SIGNATURE`，v1 用 `X-Payment`。
- 初始未支付请求永远不会携带任何调用方凭证。
- 若回放返回 401/402/500 或缺少有效 `PAYMENT-RESPONSE`，`X402-017` 会失败；重放同一凭证通常会被合规 facilitator 拒绝。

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

### 6.11 `chain-check`（只读链上核验）

```bash
bun src/cli.ts chain-check                              # 默认 testnet（eip155:2368，pieUSD）
bun src/cli.ts chain-check --network mainnet            # 主网（eip155:2366，USDC.e）
bun src/cli.ts chain-check --network testnet --format json
bun src/cli.ts chain-check --network eip155:2368 --rpc http://127.0.0.1:8545 --timeout 5000 --config overrides.json
```

- 默认 RPC：测试网 `https://rpc-testnet.gokite.ai`、主网 `https://rpc.gokite.ai`（来源见 §3）；`--rpc` 可覆盖。
- 该命令只发送 **1 次 `eth_chainId` + 5 次 `eth_call`**（`to` = 配置的 `asset`，block tag `latest`，selectors：`name()` `0x06fdde03`、`version()` `0x54fd4d50`、`decimals()` `0x313ce567`、`DOMAIN_SEPARATOR()` `0x3644e515`、`symbol()` `0x95d89b41`）。所有请求都是 JSON-RPC 2.0 POST，带 `AbortController` 超时（默认 8000 ms）、`redirect: "manual"`、响应体上限 64 KiB；不发送任何凭证，不签名、不广播交易。
- ABI 解码零依赖：支持动态 ABI `string` 与 bytes32 形式字符串、bytes32、uint256；空/畸形数据返回结构化错误（规则 fail 或按可选字段 warn）。
- `DOMAIN_SEPARATOR()` 与本地用 `src/crypto/eip712.ts` 按 `{name: config.eip712.name, version: config.eip712.version, chainId: config.chainId, verifyingContract: config.asset}` 计算的值逐字节比较（大小写不敏感）。
- 传输失败（网络错误、超时）→ `FETCH_FAILED`，退出码 2；RPC 可达但 HTTP 非 200 / 非法 JSON / JSON-RPC error / 截断 → `CHAIN-001` fail（其余规则列入 `notEvaluated`），退出码 1；只有 warn 时退出码 0。
- `version()` 在部分 ERC-20 上不存在：JSON-RPC 错误（如 `execution reverted`）或空 `0x` 记为 `CHAIN-004` **warn**（不阻断），EIP-712 version 的正确性以 `CHAIN-006` 的 `DOMAIN_SEPARATOR` 一致性为准；`symbol()` 仅作提示（warn，从不 fail）。

**2026-12-18 真实只读运行输出（testnet，`bun src/cli.ts chain-check --network testnet`，退出码 0）：**

```text
x402-doctor v0.1.0 — Kite 链上只读核验

网络      : eip155:2368 · testnet · 配置 chainId 2368
RPC       : https://rpc-testnet.gokite.ai
资产合约  : 0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A
RPC 状态  : eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200）
链上读取  : chainId=2368 (0x940) · name="pieUSD" · version=— · decimals=18 · symbol="pieUSD"
            DOMAIN_SEPARATOR=0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182
本地期望  : DOMAIN_SEPARATOR=0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182
结论      : PASS — 6 pass / 1 warn / 0 fail

范围说明  : 只读 JSON-RPC（eth_chainId 与 eth_call）；不签名、不广播交易、不写入链上状态，也不证明结算。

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
```

**真实只读运行（mainnet，`bun src/cli.ts chain-check --network mainnet`，退出码 0）：**

```text
网络      : eip155:2366 · mainnet · 配置 chainId 2366
RPC       : https://rpc.gokite.ai
资产合约  : 0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e
RPC 状态  : eth_chainId HTTP 200 · 5 次 eth_call（HTTP 200）
链上读取  : chainId=2366 (0x93e) · name="Bridged USDC (Kite AI)" · version="2" · decimals=6 · symbol="USDC.e"
            DOMAIN_SEPARATOR=0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d
本地期望  : DOMAIN_SEPARATOR=0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d
结论      : PASS — 7 pass / 0 warn / 0 fail
```

> 以上为 2026-12-18 一次真实只读观测；`--format json` 输出完整 `target` / `scope` / `rpc` / `onChain` / `findings` / `notEvaluated` / `summary`。测试网 `version()` revert 是实测到的合约接口差异，已如实记录；详见 `docs/VERIFICATION.md` §2.3。

### 6.12 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 没有失败规则（警告默认不导致非零；加 `--fail-on-warn` 后警告也返回 1；`chain-check` 的 warn 不阻断） |
| `1` | 至少一条规则 fail（`scan`、`facilitator` 或 `chain-check`）；或 `check-manifest` 校验失败；或 Action 脚本扫描失败 |
| `2` | 用法/配置/网络/文件/支付生成错误（doctor 未能完成检查；`chain-check` 的 `INVALID_RPC_URL`、`FETCH_FAILED` 也属此类）；`--format json` 时输出 `{ "error": { "code", "message" } }` |

> 对于 `scan`，**只有初始未支付请求失败**（连接失败/超时）会以退出码 2 结束；如果支付回放请求失败，会体现在报告里（`paidProbe.fetchError`，`X402-016/017` fail），退出码为 1。对于 `chain-check`，网络错误/超时以退出码 2 结束；RPC 可达但 HTTP 非 200、非法 JSON 或 JSON-RPC error 属于报告内的 `CHAIN-001` fail（退出码 1）。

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
| `X402-016` | 支付凭证未在响应中回显（需支付回放） | 响应头/body 包含凭证、签名或 nonce；或回放请求失败 | —（未回放不评估） |
| `X402-017` | 支付回放返回 200 且 `PAYMENT-RESPONSE` 结构有效（需支付回放） | 非 200、缺 header、base64/JSON 解码失败、`success/settled` 非 true、transaction/txHash 非 32 字节 hex、network 缺失或不匹配、回放请求失败 | —（未回放不评估） |

**规则引擎细节：**

- `X402-011` 用真实 Keccak 计算 `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)` 的 domain separator，其中 `chainId` 来自解析到的 Kite 网络，`verifyingContract` 明确取 `asset`（代币合约），**绝不取 `payTo`**。证据里同时给出期望/挑战域与 separator。
- `X402-014` 的校验和判断使用 EIP-55（Keccak-256），不是 SHA3-256。
- 每条规则聚合所有 `accepts` 选项：任一 fail → fail；否则任一 warn → warn；否则 pass。`evidence.options[]` 保留逐项明细。
- 无法评估的规则出现在报告的 `notEvaluated[]` 中并带原因；`summary` 只统计实际评估的规则。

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

- `CHAIN-001` fail 时不下发 `eth_call`，`CHAIN-002`..`CHAIN-007` 列入 `notEvaluated[]`；`CHAIN-002` fail（chainId 不匹配）时仍继续评估 token 合约字段，便于定位问题。
- 报告的 `scope` 固定为 `{ "liveReadOnly": true, "mutationsPerformed": false, "onChainSettlementVerified": false, "transactionsBroadcast": false }`；`rpc.chainId` / `rpc.tokenCalls[]` 记录每次请求的 `httpStatus`、`bodyBytesRead`、`bodyTruncated` 与错误。
- 真实 Kite RPC 运行结果：testnet `CHAIN-004` warn（`version()` revert），其余 pass；mainnet 全部 pass（见 §6.11 与 `docs/VERIFICATION.md` §2.3）。

---

## 8. 本地 mock 生态

`bun src/cli.ts mock` 启动**单个 localhost HTTP 服务**（默认 `127.0.0.1:4020`），也导出 `startMockServer()` 供测试以端口 `0` 启动：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/supported`, `/v2/supported` | GET | 返回 x402 v2 风格 `kinds`（`exact` × `eip155:2366/2368`）、`extensions`、`signers`，附 `mock: true` |
| `/verify`, `/v2/verify` | POST | 接收 `{ x402Version: 2, paymentPayload, paymentRequirements }`；真实恢复 EIP-712 签名并校验时间窗和重放；返回 `{ isValid, invalidReason?, payer?, network?, mock: true }` |
| `/settle`, `/v2/settle` | POST | 同样校验；成功后记录 nonce 已使用，返回 `{ success: true, transaction, network, payer, mock: true, simulated: true, note }`；重放返回 `{ success: false, errorReason: "nonce_already_used" }` |
| `/v1/weather` | 任意 | 合规卖方：无凭证返回 402 + `PAYMENT-REQUIRED`；有凭证时 verify → 上游 → 仅当上游成功才 settle → 200 + `PAYMENT-RESPONSE`；转发上游前剥离所有客户端凭证头 |
| `/v1/leaky` | 任意 | 合规 challenge，但故意把凭证头转发给上游；上游把收到的头回显在 `debugEcho` 中，用于演示 `X402-016` |
| `/v1/broken` | 任意 | 故意不合规 challenge：v2 版本却使用 `maxAmountRequired` / 短网络名 `base` / 零地址 asset / 非法 payTo / 900 秒 / 空 extra |
| `/__mock/upstream` | 任意 | 合成上游，不调用真实天气 API；记录收到的头；如果收到了支付凭证，在 body 中回显（仅 leaky 路径会触发） |
| `/__mock/observations` | GET | 脱敏后的请求/调用日志：上游是否看到凭证头、facilitator 调用、交易 hash；**不包含凭证值** |
| `/__mock/reset` | POST | 清空观测、nonce、合成交易 |
| `/healthz` | GET | 免费健康检查 |

**验证逻辑（`src/facilitator.ts`）是真实的密码学校验，不是只查字段：**

1. `paymentRequirements`：`scheme: exact`、Kite 网络、内置资产、非零 `payTo`、正 `amount`、合法 `extra`。
2. `paymentPayload.x402Version === 2`，`accepted` 与 `paymentRequirements` 一致。
3. `payload.signature` 为 65 字节签名；`authorization` 的 `to == payTo`、`value == amount`、`validAfter <= now < validBefore`、`nonce` 为 bytes32。
4. 用 `domain = { name: extra.name, version: extra.version, chainId, verifyingContract: asset }` 计算 EIP-712 摘要，恢复公钥并比较 `from`。
5. 检查 nonce 是否已结算；只有 `/settle` 成功后才写入已用 nonce 集合并生成合成交易 hash（`keccak256("x402-doctor-mock-settlement|...")`，不是链上交易）。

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

  v1 生成形状为 `{ x402Version: 1, scheme, network, payload: { signature, authorization } }`，使用 `X-Payment` header；CLI 的 `scan` 对 v1 challenge 也使用 `X-Payment`。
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
- 仓库内示例 workflow：`.github/workflows/x402-doctor.yml`。它在 push / PR 时运行 `bun test` 与示例 manifest 校验；在 `workflow_dispatch` 时对输入的 URL 运行本 Action 并上传报告。
- **说明**：仓库于 2026-12-18 发布到公开 GitHub 仓库 `Zymonody7/x402-doctor`；push 触发的 `tests` job 见 Actions 记录。手动 `workflow_dispatch` 的 `scan` job（使用 `./` 本地 Action 扫描真实 URL）尚未在托管 runner 上实际运行过；本地已用 `bash scripts/action-scan.sh` 对 mock 端点真实执行并断言退出码/报告（见 `tests/action.test.ts`）。
- 安全提示：`generate-payment: true` 会向目标端点发送真实 HTTP 付费请求（携带测试签名的授权）；不要对真实生产卖方随意启用，除非你确认测试行为可接受。`payment` 输入应来自 secrets，不要硬编码。

---

## 11. 安全模型、限制与“已验证 vs 离线模拟”

### 已验证 / 已实现且本地测试覆盖

- Keccak-256、secp256k1、EIP-712/EIP-3009 摘要与签名恢复：有公开向量 + 往返测试。
- x402 v1/v2 challenge 解析及结构化错误、17 条规则的全部 pass/warn/fail 分支。
- 本地 mock facilitator 的真实验签、过期/未生效/错域/错金额/错收款人/重放拒绝。
- mock 卖方 clean/leaky/broken 流程；clean 路径确认上游看不到凭证；leaky 路径确认凭证被转发并回显，`X402-016` 捕获；observations 不泄露凭证值。
- CLI 子进程真实扫描本地 mock、`--generate-payment`、`--payment`、`--fail-on-warn`、退出码与 JSON 错误；Action 脚本本地执行。
- `check-manifest` 与官方 schema 核心规则一致（基于 commit `893a2750` 的只读核对）。
- `facilitator` 命令：7 条 FAC 规则的全部 pass/warn/fail 分支、URL 归一化、超时、截断、非 200、非 JSON、网络错误与 CLI 退出码，使用本地 `127.0.0.1` 服务器与注入 fetch 覆盖。
- `chain-check` 命令：零依赖 ABI 解码（动态 string、bytes32 string、bytes32、uint256 及畸形数据）、`CHAIN-001`..`CHAIN-007` 全部 pass/warn/fail 分支、JSON-RPC 2.0 信封校验、HTTP 非 200 / JSON-RPC error / 非法 JSON / 截断 / 超时 / 网络错误、请求形状断言（仅 `eth_chainId` + `eth_call`，无凭证头，`redirect: "manual"`）、报告格式化，以及本地 `127.0.0.1` mock JSON-RPC 服务器上的 CLI 退出码 0/1/2 与 help（`tests/chain-check.test.ts`，46 tests）。mock 数据明确由测试构造，不是链上事实。

### 真实外部只读核验（2026-12-17 / 2026-12-18，非链上结算）

- **真实 facilitator `/supported`**：`bun src/cli.ts facilitator` 对 `https://facilitator.pieverse.io/v2/supported` 的只读 GET 得到 HTTP 200 JSON，8 个 kinds 中同时包含 `eip155:2366` 与 `eip155:2368`（均 `x402Version: 2, scheme: "exact"`），`signers` 含 `eip155:*`；7 条 FAC 检查全 pass。
- **官方模板端到端扫描**：将官方 `gokite-ai/kite-x402-services`（commit `893a2750`）的 `templates/typescript-express` 本地运行（Bun 1.4.5 执行 `src/index.ts`），其 `/v1/forecast` 真实返回 HTTP 402 + `PAYMENT-REQUIRED`（由官方 `@x402/express` 2.25.0 生成）。`x402-doctor scan` 对 testnet（pieUSD, `eip155:2368`, 60s timeout）与 mainnet（USDC.e, `eip155:2366`）两个实例均给出 **15 pass / 0 warn / 0 fail**。
- **真实 Kite RPC 只读链上核验（2026-12-18）**：`bun src/cli.ts chain-check` 对 `https://rpc-testnet.gokite.ai`（testnet）与 `https://rpc.gokite.ai`（mainnet）各执行 1 次 `eth_chainId` + 5 次 `eth_call`（全部 HTTP 200）。testnet：chainId `0x940`(2368)、name `"pieUSD"`、decimals 18、symbol `"pieUSD"`、`DOMAIN_SEPARATOR 0x0523…b182` 与本地计算一致，`version()` 返回 `-32000 execution reverted` → `CHAIN-004` warn → **6 pass / 1 warn / 0 fail**（退出码 0）。mainnet：chainId `0x93e`(2366)、name `"Bridged USDC (Kite AI)"`、version `"2"`、decimals 6、symbol `"USDC.e"`、`DOMAIN_SEPARATOR 0x5d95…a6d` 与本地计算一致 → **7 pass / 0 warn / 0 fail**（退出码 0）。
- 以上各项均为只读：没有调用 `/verify` 或 `/settle`，没有提交任何签名或支付头，没有签名/广播交易、没有资金移动；`chain-check` 仅调用 `eth_chainId` 与 `eth_call(..., "latest")`。

### 离线模拟 / 未验证（不要当作事实）

- **没有任何链上交易被签名广播或结算。** mock `/settle` 生成的 transaction 是 `keccak256` 合成 hash；响应始终带 `mock: true` / `simulated: true`，仅用于结构测试。自动化测试使用本地 mock JSON-RPC 与注入 fetch，不访问真实 Kite RPC。
- 2026-12-18 只读 `eth_chainId` / `eth_call` 已核实链上 token 的 `name()` / `version()`（仅主网）/ `decimals()` / `symbol()` / `DOMAIN_SEPARATOR()`；但**未**查询余额/allowance、未验证 EIP-3009 `transferWithAuthorization` 在链上实际可执行。
- 未调用真实 facilitator 的 `/verify` 或 `/settle`，未在真实 Kite 链上完成支付/结算；未使用 `kpass`；未验证真实资金扣减/到账。`facilitator` 命令只核对 `/supported` 的声明，不代表真实结算可用。
- 远端卖方的 `PAYMENT-RESPONSE` 只校验结构，无法证明其来自真实 facilitator 或已上链；生产环境应自行向 facilitator/链上核验交易。
- 远端卖方的上游日志是否泄漏凭证无法由黑盒 `scan` 观察；`X402-016` 覆盖客户端可见回显，`X402-015` 覆盖 challenge 中的敏感字段名，上游转发问题由本地 mock 上游和代码审查覆盖。
- v1 短网络别名是本地可配置假设，不是官方确认；详见第 3 节与 `docs/VERIFICATION.md`。
- 自定义实现的密码学代码没有经过第三方审计；仅用于测试/检查夹具，不应作为生产钱包/托管组件。
- 默认公共 RPC 返回值的可信度未被独立验证（只依赖其 `eth_chainId` 与合约返回值）；`eth_call(..., "latest")` 是某一时间点的状态，真实观测仅覆盖 2026-12-18 一次。GitHub 托管 runner 上已运行 push 触发的 `tests` job（`bun test` + `check-manifest`，2026-12-18 run 50215111319 成功）；手动 `workflow_dispatch` 的 `scan` job 尚未在托管 runner 上执行。

### 其他限制

- 初始请求与回放请求都使用 `redirect: "manual"`，不跟随重定向（避免把凭证带到其他源）；3xx 会按失败报告。
- 响应 body 默认最多读取 128 KiB（`maxBodyBytes` 可配置），超出会截断并标记 `bodyTruncated`；header 中完整 challenge 仍可解析。
- `--format json` 的报告中不包含原始响应 body、完整 header 或凭证值；`evidence` 只包含规则需要的字段与摘要位置。`chain-check` 的 `rpc` 只记录请求状态与截断信息，`--rpc` URL 会原样写入报告的 `target.rpcUrl`（若使用带 API key 的第三方 RPC，请勿公开报告）。
- `chain-check` 的 RPC 请求为 JSON-RPC POST，带 `AbortController` 超时（默认 8000 ms）、`redirect: "manual"`、响应体上限 64 KiB；只调用 `eth_chainId` 与 `eth_call`，不发送任何凭证/API key 头。
- CLI `scan` 目前不发送请求 body（`--method POST` 仅改变方法）；需要 body 的付费端点请用官方 SDK 或扩展 `scanUrl`。
- `check-manifest` 是官方 schema 核心约束的手写校验切片，不是完整 JSON Schema 引擎；未包含 schema 的 `$id`、`$schema` 元数据校验等。

---

## 12. 测试

```bash
bun test
```

开发验证环境（Bun 1.4.5，macOS）实际输出：

```text
bun test v1.4.5 (a7733435c)

 248 pass
 0 fail
 1403 expect() calls
Ran 248 tests across 12 files. [2.42s]
```

测试文件与覆盖面：

| 文件 | 关注点 |
|---|---|
| `tests/crypto.test.ts` | Keccak 向量、EIP-55、secp256k1 签名/恢复、确定性、EIP-712 域与 typehash |
| `tests/parser.test.ts` | v1/v2、header/body、base64url、畸形 base64/UTF-8/JSON、版本、accepts 结构 |
| `tests/rules.test.ts` | 17 条规则逐条 pass/warn/fail、边界、多选项冲突、EIP-712 域 |
| `tests/payment.test.ts` | 离线支付 v1/v2 生成、真实验签、注入 signer、错误路径、凭证指纹 |
| `tests/facilitator.test.ts` | 纯验证函数：签名篡改、错域、过期、重放、requirements/accepted 不一致 |
| `tests/mock.test.ts` | `/supported`、`/verify`、`/settle`、clean/leaky/broken 卖方、重放、reset、脱敏 |
| `tests/scanner.test.ts` | 报告结构、未支付/已支付流程、回显、超时、截断、重定向、凭证不进入报告 |
| `tests/manifest.test.ts` | 示例 manifest、缺失字段、未知键、条件规则、endpoint/category/tag 约束 |
| `tests/cli.test.ts` | 子进程退出码、human/JSON、错误 JSON、`--fail-on-warn`、`mock` 启动/停止 |
| `tests/action.test.ts` | `action.yml` / workflow YAML、Action 脚本本地真实执行 |
| `tests/facilitator-check.test.ts` | URL 归一化、FAC-001..007 纯函数分支、注入 fetch、超时/截断/网络错误、本地 HTTP 服务器的 CLI 退出码与 help |
| `tests/chain-check.test.ts` | ABI 解码（string/bytes32/uint/畸形）、CHAIN-001..007 全部分支、JSON-RPC/HTTP/超时/截断/网络错误、请求形状、报告格式化、本地 mock JSON-RPC 服务器的 CLI 退出码与 help（46 tests） |

测试全部只访问 `127.0.0.1` 的临时端口或使用注入的离线 fetch；不依赖外网、真实资金或任何凭证。真实 facilitator、官方模板与真实 Kite RPC 的只读核验是手动执行的可选步骤（见 §6.10、§6.11 与 `docs/VERIFICATION.md`），不在 `bun test` 中。

---

## 13. Roadmap

- **~~v0.2 只读链上核验（默认关闭）~~（已在 v0.1.0 增量中完成）**：`chain-check` 已实现可选 RPC `eth_chainId` / `eth_call` 核对 token `name()` / `version()` / `decimals()` / `symbol()` / `DOMAIN_SEPARATOR`，仅在显式运行时联网，保持离线测试默认路径；2026-12-18 已对真实 testnet/mainnet RPC 只读运行（testnet `CHAIN-004` warn：`version()` revert；mainnet 全部 pass）。后续可扩展：多 RPC 交叉比对、`eth_getCode` 合约存在性、EIP-1967 代理实现地址读取、余额/allowance 只读检查。
- **真实 Kite testnet 手动验收脚本**：用 `kpass sandbox` + pieUSD 做可选付费冒烟测试（不纳入离线 `bun test`），产出带链上交易证据的报告。
- **SARIF 输出**与 GitHub code scanning 集成；`--format sarif`。
- **更多规则**：付费后响应缓存/CORS 暴露头检查、`X-Payment-Required` 兼容头、多个 endpoint 的 manifest 批量扫描、对 facilitator `/verify` 的显式兼容探测。
- **更完整的 v1 mock 流程**（v1 body + `X-Payment` 端到端）与可配置卖方 profile。
- **性能与分发**：可选的 `bun build --compile` 单文件二进制发布流程；Docker 镜像（无外网依赖）。
- **密码学模块外部审计**（或可选切换到官方/审计库的 signer 适配器）。
- **CI 联网可选任务**：在明确同意联网的 workflow 中定时运行 `facilitator` / `chain-check` 只读检查并归档报告（当前 `bun test` 保持离线）。

---

## 14. 贡献与许可

- 本项目为原创实现；协议细节参考了公开资料（见 [docs/VERIFICATION.md](docs/VERIFICATION.md)），未复制参考仓库代码。
- 提交前请运行 `bun test`，并为新规则补充 pass/warn/fail 测试与 README 规则表。
- License: [MIT](LICENSE)。
