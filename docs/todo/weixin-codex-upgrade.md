# 微信端 Codex 适配计划

更新于 2026-12-25。[第一阶段 PR #35](https://github.com/Gan-Xing/CodexBridge/pull/35)、[第二阶段 PR #36](https://github.com/Gan-Xing/CodexBridge/pull/36)、[第三阶段 PR #37](https://github.com/Gan-Xing/CodexBridge/pull/37) 和[第四阶段 PR #38](https://github.com/Gan-Xing/CodexBridge/pull/38) 已完成代码与隔离验证。真实微信私聊、云端测试账号和生产模型尚未联调。

**下一步是按阶段做真机验收。** 先在隔离测试账号里核对权限、审批和消息投递，再验收云端和本地新能力。逐项记录 CLI 版本、系统、验证范围和剩余风险，验收后再决定是否部署。

## 1. 兼容性与可信状态

- [x] 在 `thread/start` 和 `turn/start` 使用顶层 `approvalsReviewer`。人工和自动审核分别选 `user` 和 `auto_review`。自定义与完全访问不指定审查人。
- [x] 核对服务器实际采用的审查人。已加载的会话可能忽略恢复请求里的覆盖值。需要切换时先调用 `thread/settings/update`，再用同线程的设置通知或恢复响应核对。未确认就不发送任务正文。重连后重新核对。
- [x] 接住任务刚启动时就到达的审批请求。只补发当前线程、当前回合仍待处理的请求。收到 `serverRequest/resolved` 后按线程和原始请求 ID 清理，避免已处理的请求被再次提示。
- [x] 保留新建、重绑会话的权限选择。审批卡住时引导用户核对任务执行结果，避免误以为完全访问只生效一次。
- [x] `/goal` 识别已启用、暂停、受阻、用量受限、预算受限和完成。未知状态显示待确认。只有当前任务确有待审批请求时才提示查看。目标是否启用与本轮是否正在执行分开显示。
- [x] 设置或恢复目标后回读同一线程的同一目标。早期 CLI 在写入启用状态后可能立即启动回合。第四阶段起保存时直接写入暂停，明确启动后再回读。若已受阻，显示受阻。若回读失败或目标被替换，提示核对，不重复写入。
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

- [x] **3.1 微信截图。** 在 [云端会话](../../src/core/weixin_cloud_sessions.ts) 和 [CLI 调用](../../src/providers/codex/cloud_exec.ts) 接入 [图片参数](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/exec/src/remote.rs#L157-L207)。先支持静态截图，标明目标账号和会话，确认后上传。校验格式、数量和编码后大小。切换目标、取消、失败后清理。分别验证新建和续聊，不得静默丢图只发文字。
- [x] **3.2 模型与推理强度。** 检查当前 CLI 和目标模型的 `--model`、`--effort` 支持情况。明确云端线程会保留设置。验收本地与云端、不同账号及不同项目之间互不覆盖。参数不支持时明确提示。
- [ ] 用真实测试账号完成两条路径的端到端验证。第一阶段只核对了 CLI 能力，图片离线试验止于登录检查。

### 第三阶段回归步骤

1. 按第一阶段步骤执行类型检查、构建和隔离测试。切换 `CODEX_REAL_BIN` 后运行 `npm run codex:check`。检查新建、续聊的 `cloudImages` 和 `cloudResumeImages`，以及 `cloudModel`、`cloudEffort`、`cloudResumeEffort`。这些是 CLI 参数检查，账号权限与远端接收另行核对。
2. 对两个版本分别运行以下测试。第一条覆盖微信路由、目录、权限、图文同发和异常清理，第二条使用真实 CLI、独立临时目录和空登录。使用测试账号时也请保留空登录测试的隔离措施。

```bash
npm test -- test/core/weixin_cloud_sessions.test.ts test/core/weixin_cloud_uploads.test.ts test/core/weixin_cloud_models.test.ts test/providers/codex/cloud_directory.test.ts test/providers/codex/cloud_directory_refresh.test.ts test/providers/codex/cloud_exec.test.ts
CODEXBRIDGE_TEST_CODEX_BIN="$(command -v codex)" npm test -- test/providers/codex/cloud_screenshots.test.ts
```

| CLI | 新建及续聊截图 | 选择模型与推理强度 |
| --- | --- | --- |
| 0.172.0-alpha.2 | 缺少 `--cloud`，阻止上传 | 不启用云端参数，本地能力独立 |
| 0.180.0 | 两条路径带两张测试图片均通过参数与图片解析，止于登录检查 | 新建指定模型及强度、续聊修改强度均到达登录检查。真实 CLI 明确拒绝续聊换模型 |

[上游截图大小限制](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cloud-client/src/turns.rs#L13) 按整个请求计算。桥接端为请求元数据预留 8 KiB，转换前后核对所有图片的 data URL 字节数和 UTF-8 说明。模型可用性来自当前账号的[模型目录](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cloud-client/src/lib.rs#L211-L257)，续聊时按 [UUID 读取会话](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cloud-client/src/lib.rs#L282-L296)。[微信操作说明](../usage/weixin-slash-commands.md#send-screenshots-to-cloud)

### 第三阶段真机验收

- [ ] 在测试私聊里用 `/lg -c -s` 核对身份。准备两个可丢弃的云端项目和一张只含随机测试编号的截图。避免放入凭据、客户数据或真实工作内容。
- [ ] 新建时先发 `/nc -e <环境ID> -i`，再发截图和“只读出图中的测试编号”。确认前核对云端尚未收到图片，检查账号标识、环境和数量。发送 `/cl -ok <本次确认码>`，核对返回编号及云端线程中只有一份任务。
- [ ] 续聊时用 `/o -c <编号>` 选中目标。先发另一张图，再发说明，用 `/st -c` 查看，分别验证取消、改说明、切换项目和过期后旧码无效。重发并确认，核对续聊 UUID 未变。下载不全和超限时不能单发说明。
- [ ] 用 `/ms -c` 选择真实账号可用的模型及强度。用 `/nc -m <模型> -r <强度> <任务>` 新建，再用 `/cl -q -r <另一强度> <任务>` 续聊。对照客户端和 `/m -c` 核对保留值。用第二个账号、另一个项目和本地 `/m` 核对隔离。共享回退账号不读取宿主模型目录。
- [ ] 记录 CLI 版本、系统、日期、是否通过和剩余风险，不记录真实截图、账号标识或登录信息。核对后再决定是否部署。

## 4. 语音、持续任务和用量

- [x] **4.1 语音。** 优先复用微信转写。无转写时检查模型的 `inputModalities`、音频格式和用户意愿。验证 SILK 转码、超长音频、模型拒收和隐私处理。失败时保留文字补充方式。
- [x] **4.2 持续任务。** 在现有 `/goal` 上明确启动、暂停、继续、终止和预算。仅在用户明确启动后持续执行。验证预算耗尽、服务重启和完成通知去重。
- [x] **4.3 用量。** 在 `/usage` 区分账号额度、线程估算和目标预算。仅在上游提供时展示恢复时间。验证多账号隔离、缺失值和服务商不支持的情况。

### 第四阶段回归步骤

先运行 `npm run codex:check -- --local`，核对 `protocol.audioInput`、`protocol.goals`、`protocol.goalBudget` 和 `protocol.threadUsage`。这四项都为可选能力，需要另查实际模型的音频支持、goals 开关与账号的计费权限。

```bash
npm test -- test/platforms/weixin/voice.test.ts test/core/thread_goals.test.ts test/core/weixin_goal_monitor.test.ts test/providers/codex/thread_usage.test.ts test/core/bridge_coordinator.test.ts
CODEXBRIDGE_TEST_CODEX_BIN="$(command -v codex)" npm test -- test/providers/codex/weixin_voice_integration.test.ts test/providers/codex/weixin_goal_integration.test.ts test/providers/codex/weixin_usage_integration.test.ts
```

第二条命令使用真实 CLI 的 stdio 和 WebSocket，测试目录、微信消息与本机模型服务相互隔离。模拟模型声明支持音频，单轮上报 300 token。未登录时账号和费用接口会拒绝查询，线程 token 仍可从实时通知读取。用模拟回执另测精确费用、周窗口、缺失字段和换号。

### 第四阶段真机验收

- [ ] **语音。** 在测试私聊发送一条带转写的随机编号，确认只收到一次文字。无转写时先用 `/n` 创建本地线程，发送不含个人信息的短语音。核对模型和线程，取消一次再重新发送，用 `/vc -ok <本次码>` 确认。验证旧码、换号、重启和不支持音频的模型均不会发送录音。云端只可接收转写。[命令说明](../usage/weixin-slash-commands.md#voice-vc-and-语音)
- [ ] **持续目标。** 在可丢弃的本地目录核对 `/perm` 和 `/experimental list`。先发 `/goal 只列出目录中的测试文件` 确认暂停，核准测试额度后再发 `/goal start -b <总预算>`。检查首轮可能超出预算，验证 `/goal pause`、`/goal budget <总预算>`、`/goal resume` 和 `/goal stop`。重启后只查 `/goal`，核对没有自动继续。确认完成或受限只提醒一次，断线后用 `/delivery` 查回执。[命令说明](../usage/weixin-slash-commands.md#goal)
- [ ] **用量。** 对照宿主账号的官方界面核对 `/us` 的 5 小时或周额度、恢复时间、线程估算和目标预算。用第二个私聊验证 `/st`、`/us` 不显示宿主邮箱和额度。切换账号或线程后重新查询，缺失费用不能显示为零。云端路由下不得误查本机账号。[命令说明](../usage/weixin-slash-commands.md#usage-and-us)
- [ ] **验收记录。** 只记日期、系统、CLI 版本、能力和结论。避免写入真实语音、任务正文、账单、私聊标识和凭据。还未完成的项目保留复选框。

## 记录规则

每项完成后更新本页顶部的下一步和对应复选框，再把日期、提交或 PR、验证结果及剩余风险写到下方。上线和真机验收分开记录。

| 日期 | 进展 | 证据与接续点 |
| --- | --- | --- |
| 2026-12-25 | 第一阶段开发 | 目标状态 `0a698d5`、审批切换 `edad371`、CLI 适配 `f65a22c`。已进行隔离验证，待真机验收。下一项 2.1。 |
| 2026-12-25 | 提前到达的审批 | 可选集成测试 `c16985b`，微信命令路由复验和断线保护 `67ce4a9`。`320e5ae` 修复任务启动期间漏掉的审批提示。两版 CLI 的 40 轮回读及 4 轮拒绝测试通过。 |
| 2026-12-25 | 目标回读与最终回归 | [#35](https://github.com/Gan-Xing/CodexBridge/pull/35) 在两版真实 CLI 的两种连接上分别模拟恢复后立刻受阻，4 次均正确提示。Linux、Node.js 24 构建、两项类型检查及四个子包的边界与类型检查通过。主测试 718 项通过、39 项跳过，子包合计 336 项通过、1 项跳过，零失败。尚未部署。下次从 2.1 开始。 |
| 2026-12-25 | 2.1 本地任务补充 | `a1dec04` 添加 `/补充`、`/steer` 和 `/su`，只发往当前私聊绑定的回合。旧版 WebSocket 偶发 `list_turns is not supported yet`，现改为继续监听同轮通知。修复后两版 CLI 共 28 次隔离补充测试通过，未接生产微信。下一项 2.2。 |
| 2026-12-25 | 2.2 微信答题 | `605f48b` 已提交。两版真实 CLI 分别用 stdio 和 WebSocket 从 `/new`、`/plan on` 进入单题和多题测试，共 8 轮。模拟模型每轮只收到一份完整回答。另测提前到达、待审批、非阻塞、断线、迟到回执及题目投递恢复。未接生产微信。下一项 2.3。 |
| 2026-12-25 | 2.3 按需进度 | `0a3d354` 添加进度视图。`/st` 和 `/st -d` 展示最新步骤、待处理事项、文件数和仍在运行的 MCP 工具进度。两版 CLI 的两种连接均完成文件与计划核对。0.180.0 能读取 MCP 后台任务，0.172.0-alpha.2 已验证缺失时留空。另测限频恢复、并行工具、重复更新及旧提示清理。下一项 3.1。 |
| 2026-12-25 | 第二阶段最终回归 | `69b68f5` 保留绑定期间已结束回合的最终答复，断线时清理遗留审批。Linux、Node.js 24 下构建、两项类型检查及四个子包边界和类型检查通过。主项目 741 项通过、51 项跳过，子包合计 336 项通过、1 项跳过，零失败。另行指定两版 CLI，第一、二阶段的 28 项隔离集成测试全部通过。未部署，仍需真机验收。下一项 3.1。 |
| 2026-12-25 | 跨平台测试清理 | [#36](https://github.com/Gan-Xing/CodexBridge/pull/36) 首轮 Windows CI 的 3 项投递测试在清理目录时遇到 `EPERM`。把关闭 SQLite 和删除目录放入同一个清理钩子，按顺序执行。新增投递日志用例时沿用此方式。 |
| 2026-12-25 | 3.1 云端截图 | `8a657c3` 适配静态 PNG/JPEG。覆盖模拟微信收图、分开发送说明、确认、取消、断线重启、仓库及账号变更、清理和 CLI 参数。0.180.0 的新建与续聊通过图片解析，到空账号登录检查为止。0.172.0-alpha.2 缺少 `--cloud`，验证了拒绝提交。尚未上传到真实 Cloud。下一项 3.2。 |
| 2026-12-25 | 3.2 云端模型与推理强度 | `c5d1041` 按当前账号读取模型目录和指定线程的设置，核对新建模型、已有会话推理强度及修改后的实际值。模拟账号切换和服务端变更，验证重复消息和读取失败不会触发二次提交。两版 CLI 各跑 18 项测试，含前两阶段回归、模拟微信收图、临时文件清理、体积检查和空登录目录的真实 CLI 解析。下一项为真机验收，后续开发从 4.1 开始。 |
| 2026-12-25 | 第三阶段最终回归 | [#37](https://github.com/Gan-Xing/CodexBridge/pull/37) 的 `71d9b46` 绑定共享登录并提前清理临时截图，`f24ca59` 修复首次核对模型时选回本地仍会提交的问题。Linux、Node.js 24 下构建、两项类型检查及四个子包的边界与类型检查通过。主项目 767 项通过、52 项跳过，子包共 336 项通过、1 项跳过，零失败。两版 CLI 各复验 18 项，均通过。尚未部署，保留真机检查清单。下一项开发是 4.1。 |
| 2026-12-25 | 4.1 微信语音 | `d93b100` 优先发送转写文字，无转写时核对私聊、模型和本地线程，明确确认后在内存解码并发送 WAV。两版真实 CLI 的 stdio、WebSocket 均把一条转写和一次确认后的录音交给本机模拟模型。另测投递日志、换号、重启、错误及超长录音。未接真实微信或生产模型。下一项 4.2。 |
| 2026-12-25 | 4.2 持续目标 | `0de4002` 保存为暂停，明确启动才运行，实际回读预算及权限。两版真实 CLI 的 stdio 和 WebSocket 都验证了直接启动、执行中暂停、预算耗尽、服务重启和显式继续。用 SQLite 验证了通知去重、账号隔离、过期回执和中断恢复。示例总预算 50，模拟首轮实际使用 300 token，需告知用户单轮可能超限。未做真实微信回执验收。下一项 4.3。 |
| 2026-12-25 | 4.3 分项用量 | `3f356dd` 区分本地账号额度、同线程 token 与费用估算、原生美元用量和目标预算。两版真实 CLI 在无账号环境中只报告当前线程的 token，重启不沿用旧连接的计数。另测多私聊、切换账号、服务商无接口、金额精度与未知重置时间。下一步按第四阶段清单核对真实用量。 |
| 2026-12-25 | 第四阶段首轮回归 | [#38](https://github.com/Gan-Xing/CodexBridge/pull/38) 的 `0a57f43` 增加可选协议探测、原音发送前检查和服务重启投递测试。Linux、Node.js 24 两项类型检查、构建和命令表校验通过，主测试 792 项通过、62 项跳过，四个子包边界及类型检查通过，子包测试 336 项通过、1 项跳过。两版真实 CLI 各 28 项通过。旧版 WebSocket 多问题回答在并行复测中曾超时，单独连续 10 次和按版本重跑均通过，原因未确定。未部署。 |
| 2026-12-25 | 第四阶段最终回归 | [#38](https://github.com/Gan-Xing/CodexBridge/pull/38) 的 `26da4bc` 修正启动初期误报中断。0.180.0 的 WebSocket 在一次空历史快照中返回 interrupted，随后同一回合正常完成。现在只复查同一回合，不重发消息。明确中断照常生效。两版真实 CLI 共 120 轮核对无漏答和重复请求，另在真实对话流中注入空的中断记录，4 组单题与多题测试通过。修复后两版编译产物联测各 28 项通过，Linux 主测试 794 项通过、62 项跳过，类型检查与构建通过。下一步按阶段真机验收。 |
