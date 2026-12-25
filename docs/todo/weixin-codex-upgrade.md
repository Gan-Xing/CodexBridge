# 微信端 Codex 适配计划

更新于 2026-12-25。[第一阶段 PR #35](https://github.com/Gan-Xing/CodexBridge/pull/35) 与第二阶段已完成代码及隔离验证。真实微信私聊和生产账号尚未联调。第三、第四阶段为计划。

**下一步是 3.1。** 先写云端截图新建和续聊的失败用例，再接入选择目标、确认上传和取消清理。每完成一项，在本文件勾选并记录验证范围、提交或 PR、未验证项和下一步。

## 1. 兼容性与可信状态

- [x] 在 `thread/start` 和 `turn/start` 使用顶层 `approvalsReviewer`。人工和自动审核分别选 `user` 和 `auto_review`。自定义与完全访问不指定审查人。
- [x] 核对服务器实际采用的审查人。已加载的会话可能忽略恢复请求里的覆盖值。需要切换时先调用 `thread/settings/update`，再用同线程的设置通知或恢复响应核对。未确认就不发送任务正文。重连后重新核对。
- [x] 接住任务刚启动时就到达的审批请求。只补发当前线程、当前回合仍待处理的请求。收到 `serverRequest/resolved` 后按线程和原始请求 ID 清理，避免已处理的请求被再次提示。
- [x] 保留新建、重绑会话的权限选择。审批卡住时引导用户核对任务执行结果，避免误以为完全访问只生效一次。
- [x] `/goal` 识别已启用、暂停、受阻、用量受限、预算受限和完成。未知状态显示待确认。只有当前任务确有待审批请求时才提示查看。目标是否启用与本轮是否正在执行分开显示。
- [x] 设置或恢复目标后回读同一线程的同一目标。Codex 可能在写入后立即启动回合，桥接端尝试中断时状态就可能变化。若已受阻，显示受阻。若回读失败或目标被替换，提示核对，不重复写入。
- [x] `codex:check` 区分本地能力与云端参数。服务空闲时检查候选 CLI 的审批接口、版本和模型列表，验证失败时保留原进程。

### 回归步骤

1. 使用 Node.js 24 或仓库支持的更新版本。首次安装运行 `npm ci`。执行 `npm run typecheck`、`npm run typecheck:js`、`npm run build` 和 `npm test`。
2. 在服务使用的环境中执行 `npm run codex:check -- --local`。需要云端时再执行 `npm run codex:check`。检查会导出临时接口定义并清理，不能代替账号登录或仓库授权检查。
3. 更新 CLI 时运行下列可选集成测试。指定实际可执行文件的绝对路径。测试从模拟私聊进入微信命令路由，经过 `/new`、`/perm` 和提供方，再回读真实 app-server。测试隔离用户目录，使用本机模拟模型响应，普通测试默认跳过这项。

```bash
CODEXBRIDGE_TEST_CODEX_BIN="$(command -v codex)" npm test -- test/providers/codex/approval_reviewer_integration.test.ts
```

| 已测 CLI | 本地审批与目标接口 | 云端 CLI 参数 | 审批人回读 |
| --- | --- | --- | --- |
| 0.172.0-alpha.2 | 通过 | 缺少 `--cloud`、`--env` | stdio 与 WebSocket 均通过 |
| 0.180.0 | 通过 | 通过 | stdio 与 WebSocket 均通过 |

每种连接分别从人工和自动模式开始，依次验证首次发消息前切换、已有会话切换、反向切换、保持设置及断开后恢复。每轮检查实际审查人、审批策略和沙箱。两版合计 40 轮。另有回归测试覆盖核对期间断线、会话关闭、归档和审查人数据缺失。

每种组合再跑一轮拒绝审批测试，共 4 轮。测试只在临时配置里启用 `request_permissions_tool`。从自动切回人工，让本机模拟模型请求临时空目录的写权限，刻意让请求先于微信回合绑定完成。另一私聊发送 `/deny` 时请求仍在，原私聊发送后请求清空，Codex 返回的文件与网络权限均为空。没有执行命令或授予额外权限。

### 上线前的真机核对

- [ ] 使用测试私聊和可丢弃的项目。先确认 `/st` 指向本地，记录原权限设置。用 `/new`、`/perm auto-review` 和 `/perm default-permissions` 做双向切换，每次发一条无副作用的任务，再用 `/reconnect` 验证恢复。结束时还原原设置。
- [ ] 在人工模式下检查一条预期会请求审批的无害操作，确认只有相应私聊可见。选择 `/deny`，核对没有执行，且只收到一份结果。不要使用完全访问排障。
- [ ] 用 `/goal` 查看测试线程，核对 `/st` 的当前任务与目标状态。只在可丢弃的测试项目中设置和恢复无副作用的目标。旧版 CLI 可能在中断前就开始执行。结束后清除测试目标，不要为了触发受限状态刻意耗尽额度。
- [ ] 发布前确认服务的 `CODEX_REAL_BIN`、操作系统及账号权限。若升级失败，保留可用 CLI，切回上一个已验证路径，等待任务空闲后重启并复查。保留原会话和投递日志。

[权限约定](./codex-permissions-4mode-alignment-spec.md) · [微信命令说明](../usage/weixin-slash-commands.md) · [官方 0.180.0 说明](https://github.com/openai/codex/releases/tag/rust-v0.180.0)

## 2. 微信内接续本地任务

### 2.1 中途补充要求

- [x] 从 [微信消息调度](../../src/runtime/weixin_bridge_runtime.ts) 的 `scheduleInboundEvent` 入手。先写测试，再在忙碌拒收之前识别明确的“补充”意图。普通消息保持原行为。区分“补充这轮”和“下一轮再做”。
- [x] 经过 [会话协调器](../../src/core/bridge_coordinator.ts) 和 [活动任务记录](../../src/core/active_turn_registry.ts) 取得当前私聊的提供方、会话及回合。通过提供方接口接入 [turn/steer](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/json/v2/TurnSteerParams.json)，传入 `threadId`、`expectedTurnId` 和文本。
- [x] 验收同轮只送一次，错回合、刚结束、已停止、重连中以及切换会话时不误投。消息回执不确定时不自动重复提交。说明补充无法撤销已执行操作。云端不走本地接口。

### 2.2 在微信回答 Codex 的问题

- [x] 在 [app-server 客户端](../../src/providers/codex/app_client.ts) 接入 [item/tool/requestUserInput](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/schema/json/ToolRequestUserInputParams.json)。区分阻塞与非阻塞问题，保留原始 RPC 请求 ID 和问题 ID。
- [x] 从本地 `/plan` 开始，支持编号选项和自由文本。只有同一机器人、私聊、线程和回合里存在唯一有效问题时才接受单独的数字。敏感内容留在受信任客户端处理，答题不得变成 `/allow`。
- [x] 验收重复消息、多问题、跨账号、过期、停止和断线，收到 `serverRequest/resolved` 或任务结束后清理。云端需要交互时提供客户端处理提示。

### 2.3 按需查看长任务进度

- [x] 扩展现有 `/st`，合并 `turn/plan/updated`、`turn/diff/updated` 与 [MCP 进度事件](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md#L317-L324)。展示当前步骤、阻塞原因、改动文件数，缺失数据留空。
- [x] 复用现有投递日志和最终回复。只在需要决定、失败或完成时主动通知。验收中止清理、重复回执、微信限频及恢复。防止再次出现 [#20](https://github.com/Gan-Xing/CodexBridge/issues/20) 的重复回复。

### 第二阶段回归步骤

1. 执行第一阶段的类型检查、构建和测试。集中回归可执行 `npm test -- test/runtime/weixin_turn_control.test.ts test/platforms/weixin/delivery_journal.test.ts`。检查陌生账号和群聊拒绝、重复事件、断线、停止、审批与追问并存、限频恢复和单次最终投递。
2. 切换待测二进制路径，运行下方命令。每个版本分别通过 stdio 和 WebSocket 跑中途补充、单题、多题、计划、MCP 和文件改动。使用临时工作目录、本机模拟模型及 MCP 服务，微信和生产账号均未接入。文件测试只在临时项目新增两个示例文件。

```bash
CODEXBRIDGE_TEST_CODEX_BIN="$(command -v codex)" npm test -- test/providers/codex/weixin_turn_integration.test.ts
```

| CLI | 中途补充与问答 | 步骤及文件计数 | MCP 后台任务 |
| --- | --- | --- | --- |
| 0.172.0-alpha.2 | 两种连接均通过 | 两种连接均通过 | 此版本对测试任务返回 `Unexpected response type`，已验证不显示虚构进度 |
| 0.180.0 | 两种连接均通过 | 两种连接均通过 | 两种连接都能读取进度并在完成后清理 |

`/plan on` 切换协作模式。普通模式里的计划步骤来自 `update_plan`，已测 CLI 默认关闭该工具。测试只在临时配置里启用 `tools.update_plan.enabled` 和 MCP 任务实验协议。生产配置保持原样。见[命令说明](../usage/weixin-slash-commands.md#status-where-and-st)。

### 第二阶段上线前的真机核对

- [ ] 测试私聊先用 `/st` 确认本地会话。运行可丢弃项目的检查，中途发送 `/补充 只做检查`，核对同一回合收到一次补充。已执行操作无法撤销。
- [ ] 用 `/plan on` 发起需要选择的规划任务，分别验证 `/回答`、单题数字、多题带题号和文字答案。切换云端后核对回答未转发，使用 `/o -l` 返回本地。禁止用真实凭据测试。
- [ ] 对照 Codex 客户端查看 `/st` 和 `/st -d`，检查步骤、文件数、工具更新和审批。用 `/stop` 中止后确认旧问题与进度消失，重复回执不会产生第二份结果。遇到送达不确定时先核对 `/delivery`。结束后恢复原配置。

## 3. 扩展云端任务

- [ ] **3.1 微信截图。** 在 [云端会话](../../src/core/weixin_cloud_sessions.ts) 和 [CLI 调用](../../src/providers/codex/cloud_exec.ts) 接入 [图片参数](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/remote.rs#L157-L207)。先支持静态截图，标明目标账号和会话，确认后上传。校验格式、数量和编码后大小。切换目标、取消、失败后清理。分别验证新建和续聊，不得静默丢图只发文字。
- [ ] **3.2 模型与推理强度。** 检查当前 CLI 和目标模型的 `--model`、`--effort` 支持情况。明确云端线程会保留设置。验收本地与云端、不同账号及不同项目之间互不覆盖。参数不支持时明确提示。
- [ ] 用真实测试账号完成两条路径的端到端验证。第一阶段只核对了 CLI 能力，图片离线试验止于登录检查。

## 4. 语音、持续任务和用量

- [ ] **4.1 语音。** 优先复用微信转写。无转写时检查模型的 `inputModalities`、音频格式和用户意愿。验证 SILK 转码、超长音频、模型拒收和隐私处理。失败时保留文字补充方式。
- [ ] **4.2 持续任务。** 在现有 `/goal` 上明确启动、暂停、继续、终止和预算。仅在用户明确启动后持续执行。验证预算耗尽、服务重启和完成通知去重。
- [ ] **4.3 用量。** 在 `/usage` 区分账号额度、线程估算和目标预算。仅在上游提供时展示恢复时间。验证多账号隔离、缺失值和服务商不支持的情况。

## 记录规则

每项完成后更新本页顶部的下一步和对应复选框，再把日期、提交或 PR、验证结果及剩余风险写到下方。上线和真机验收分开记录。

| 日期 | 进展 | 证据与接续点 |
| --- | --- | --- |
| 2026-12-25 | 第一阶段开发 | 目标状态 `0a698d5`、审批切换 `edad371`、CLI 适配 `f65a22c`。已进行隔离验证，待真机验收。下一项 2.1。 |
| 2026-12-25 | 提前到达的审批 | 可选集成测试 `c16985b`，微信命令路由复验和断线保护 `67ce4a9`。`320e5ae` 修复任务启动期间漏掉的审批提示。两版 CLI 的 40 轮回读及 4 轮拒绝测试通过。 |
| 2026-12-25 | 目标回读与最终回归 | [#35](https://github.com/Gan-Xing/CodexBridge/pull/35) 在两版真实 CLI 的两种连接上分别模拟恢复后立刻受阻，4 次均正确提示。Linux、Node.js 24 构建、两项类型检查及四个子包的边界与类型检查通过。主测试 718 项通过、39 项跳过，子包合计 336 项通过、1 项跳过，零失败。尚未部署。下次从 2.1 开始。 |
| 2026-12-25 | 2.1 本地任务补充 | `a1dec04` 添加 `/补充`、`/steer` 和 `/su`，只发往当前私聊绑定的回合。旧版 WebSocket 偶发 `list_turns is not supported yet`，现改为继续监听同轮通知。修复后两版 CLI 共 28 次隔离补充测试通过，未接生产微信。下一项 2.2。 |
| 2026-12-25 | 2.2 微信答题 | `605f48b` 已提交。两版真实 CLI 分别用 stdio 和 WebSocket 从 `/new`、`/plan on` 进入单题和多题测试，共 8 轮。模拟模型每轮只收到一份完整回答。另测提前到达、待审批、非阻塞、断线、迟到回执及题目投递恢复。未接生产微信。下一项 2.3。 |
| 2026-12-25 | 2.3 按需进度 | `/st` 和 `/st -d` 展示最新步骤、待处理事项、文件数和仍在运行的 MCP 工具进度。两版 CLI 的两种连接均完成文件与计划核对。0.180.0 能读取 MCP 后台任务，0.172.0-alpha.2 已验证缺失时留空。另测限频恢复、并行工具、重复更新及旧提示清理。下一项 3.1。 |
