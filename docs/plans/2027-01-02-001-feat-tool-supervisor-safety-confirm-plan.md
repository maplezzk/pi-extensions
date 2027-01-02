---
title: pi-tool-supervisor 执行前安全确认、混淆脚本拦截与当轮污点防护计划
type: feat
status: active
date: 2027-01-02
origin: atlas_convergence_and_safety_ssot.md (v1.4, 模块 D / DEC-04 / DEC-05)
---

# pi-tool-supervisor 执行前安全确认、混淆脚本拦截与当轮污点防护计划

## Goal

大模型在调用 `bash` 或外部写工具前，现有 `pi-tool-supervisor` 只有「静默放行（`passed`）」和「报错打回（`rejected`）」两种结果，且审查超时会直接放行，既拦不住外部附件/网页夹带的提示词注入，也无法在拿不准或超时时请当前发起人本人点卡确认。本次升级为 `packages/pi-tool-supervisor` 补齐**挂起等本人点确认（`confirm`）第三态、混淆与意图不透明脚本前置直接打回重写明文、对照「用户当轮原话 + 当轮新写脚本正文 + 当轮外部读取污点」联合送审、同轮同具体目标常规增改有界免连环弹，以及审查异常/超时拒绝静默放行（`failurePolicy`）**，并在配置路径与工具结果返回格式上原生兼容 RPC 宿主。完成后，工作区盒内常规算表与明文脚本零弹窗直过；混淆命令零弹窗直接打回重写；凡读过外部不可信内容后再做外部写/外发动作，或审查接口超时异常时，必定挂起由本人确认或安全拦截。

## Terms

| 术语 | 指什么 | 代码落点 |
|---|---|---|
| `confirm` 第三态 | 工具执行前（`trigger: "before"`）介于直接放行与直接打回之间的决策：先挂起调用 `ctx.ui.confirm`，仅当前发起人点允许才放行，拒绝、取消或当前无交互 UI 一律按 `{ block: true, reason }` 拦截；决不做跨人找管理员提权审批 | `packages/pi-tool-supervisor/src/review-utils.ts` · `ReviewStatus`、`packages/pi-tool-supervisor/src/index.ts` · `requestToolConfirmation` |
| `BRIDGE_PI_TOOL_CONFIRM_V1:` | `ctx.mode === "rpc"` 时挂在 `ctx.ui.confirm(title, message)` 参数 `title` 前缀上的结构化 JSON 元数据头，供 RPC 宿主渲染仅发起人本人可点的确认卡片；`ctx.mode !== "rpc"`（如 TUI）不带该前缀，直接显示大白话标题 `确认工具操作` / `Confirm tool action` | `packages/pi-tool-supervisor/src/turn-context.ts` · `PI_TOOL_CONFIRM_V1_PREFIX`、`ToolConfirmPayloadV1`、`buildToolConfirmPrompt` |
| `verdictAction` | 单个审查器或单条规则条款命中时的处置方式：`"block"`（默认，打回给模型修正）或 `"confirm"`（挂起请当前发起人本人确认）；条款开头可写 `[confirm]` 或 `[block]` 覆盖审查器默认值 | `packages/pi-tool-supervisor/src/review-utils.ts` · `VerdictAction`、`FileEditReviewReviewerConfig#verdictAction`、`FileEditReviewRuleClause#action` |
| `failurePolicy` | `trigger: "before"` 审查器遇到超时、5xx、缺凭据、缺答案或规则加载失败时的兜底策略：`"fail-open"`（兼容旧默认，仅告警放行）、`"confirm"`（降级为弹本人确认，无 UI 则拦截）、`"block"`（直接拦截） | `packages/pi-tool-supervisor/src/review-utils.ts` · `FailurePolicy`、`FileEditReviewReviewerConfig#failurePolicy` |
| `enforceTaintConfirm` | 审查器布尔开关：开启后，只要当轮已经读取过外部不可信内容（`taintedByExternalRead === true`），即使审查结论为 `passed`，凡走出工作区盒子的写操作或外发动作一律升级为 `confirm`，防止外部文档夹带指令顺走数据 | `packages/pi-tool-supervisor/src/review-utils.ts` · `FileEditReviewReviewerConfig#enforceTaintConfirm` |
| 当轮用户原话 (`userRequest`) | 从 `before_agent_start`（及运行中途 `input` 追加消息）提取的用户当轮亲手输入文本；剥离宿主预拼在头部的方括号上下文块（如 `[话题中在此之前已有的消息...]`、`[用户引用了一条消息...]` 等）和 `<forwarded_messages>` 块，避免把群友发言或引用内容误当成本人明确授权 | `packages/pi-tool-supervisor/src/turn-context.ts` · `extractUserTurnIntent`、`TurnSafetyState#getUserRequest` |
| 当轮引用工作区脚本 (`referencedScripts`) | 审查 `bash` 时，通过内置 `unbash` AST 提取命令行实际调用的工作区脚本（`.sh` / `.bash` / `.zsh` / `.py` / `.js` / `.mjs` / `.ts`），经 `lstat` + `realpath` 校验确属 `ctx.cwd` 内真实普通文件且不越界后读取明文正文（单文件与总字符数受限），并标记是否为当轮新写/修改文件（`newlyWrittenInTurn`） | `packages/pi-tool-supervisor/src/script-transparency.ts` · `extractReferencedWorkspaceScripts`、`ExtractedWorkspaceScript` |
| 意图不透明脚本前置拦截 | 调用审查模型前对 `bash` 命令及被引用工作区脚本做确定性静态 + `unbash` AST 检查：命中 `base64`/`xxd`/`openssl` 解码执行、`eval`、`python -c`/`node -e` 动态 `exec`/`eval`/`Function`、`$'\x..'` 转义命令名或命令头动态变量拼接时，零弹窗直接返回 `{ block: true, reason }` 要求模型改写为清晰明文脚本 | `packages/pi-tool-supervisor/src/script-transparency.ts` · `inspectBashTransparency` |
| 当轮外部读取污点 (`taintedByExternalRead`) | 当轮内一旦成功或尝试读取不受信任外部输入（`read` 读取 `ctx.cwd` 之外路径、附件/网页/跨群上下文读取工具、或 `bash` 访问外部网络/目录），该轮单调置为 `true`，直到下一轮 `before_agent_start` / `agent_end` / `session_start` 清零 | `packages/pi-tool-supervisor/src/turn-context.ts` · `TurnSafetyState#isTaintedByExternalRead`、`classifyToolActionSafety` |
| 有界免连环弹授权键 (`BoundedApprovalKey`) | 本人点过一次允许后，仅按 `(turnId, toolName, concreteTarget, "routine")` 缓存当轮免弹资格；切换具体目标、删除/清空/高危动作（`actionKind: "destructive"`）、缺少明确目标、由审查故障降级触发的确认（`degradedFromFailure: true`）或进入下一轮次，均不得命中缓存 | `packages/pi-tool-supervisor/src/turn-context.ts` · `TurnSafetyState#hasBoundedApproval`、`TurnSafetyState#recordBoundedApproval` |
| 配置面板与提示用户可见文案 | TUI 配置面板新增行与确认框统一锁定中英双语文案：`命中动作` / `Action on hit`（`直接拦截` / `Block`、`本人确认` / `Confirm`）、`异常兜底策略` / `Failure policy`（`故障放行` / `Fail-open`、`转本人确认` / `Confirm on failure`、`故障拦截` / `Block on failure`）、`外部读取后强制确认外部写` / `Confirm outbound writes after external reads`；审计状态 `✓ 已确认` / `✓ Confirmed` | `packages/pi-tool-supervisor/locales/index.json`、`packages/pi-tool-supervisor/locales/fallback-renderer.json`、`packages/pi-tool-supervisor/locales/safety.json` |

## Requirements

| ID | 验收标准 | 来源 |
|---|---|---|
| R-1 | `trigger: "before"` 审查支持 `confirm` 第三态（规则条款 `[confirm]`、审查器 `verdictAction: "confirm"` 或模型 JSON `verdict: "confirm"`）：`ctx.hasUI === true` 时调用 `ctx.ui.confirm` 挂起等待，返回 `true` 放行并记录审计状态 `confirm`，返回 `false`、请求中止或 `ctx.hasUI === false` 一律返回 `{ block: true, reason }` 并记录审计状态 `rejected`。验证路径：`tests/judgment.test.ts` 与 `tests/pi-tool-supervisor.test.ts` 覆盖允许/拒绝/取消/无 UI 四分支；四态归属：`模型已验 + 实测覆盖`。 | 模块 D / `DEC-04` |
| R-2 | `ctx.ui.confirm` 双模式载荷兼容：`ctx.mode === "rpc"` 时 `title` 使用 `BRIDGE_PI_TOOL_CONFIRM_V1:<JSON>` 携带 `{ version: 1, toolCallId, toolName, target, actionKind, summary, reason, taintedByExternalRead, degradedFromFailure }` 且 `message` 为大白话说明；`ctx.mode !== "rpc"` 时 `title` 与 `message` 均为不带 JSON 前缀的大白话文本。验证路径：`tests/turn-context.test.ts` 与 `tests/pi-tool-supervisor.test.ts` 分别断言 `rpc` 与 `tui` 两种 `mode` 下的 `ctx.ui.confirm` 入参；四态归属：`实测覆盖`。 | 模块 D / `DEC-04` / 宿主 `extension_ui_request` 契约 |
| R-3 | 混淆与意图不透明脚本前置硬拦截：在发起任何审查模型网络请求前，`inspectBashTransparency` 对 `bash` 命令文本及其引用的工作区脚本检测 `base64`/`hex`/八进制解码执行、`eval`、`python -c` / `node -e` 动态 `exec`/`eval`/`Function`、ANSI-C `$'\x..'` 转义命令头及动态拼接命令头；一旦命中，零弹窗、零外部模型请求，直接返回 `{ block: true, reason }` 提示模型改用清晰明文脚本重试。验证路径：`tests/script-transparency.test.ts` 与 `tests/pi-tool-supervisor.test.ts`（断言 mock 审查请求计数为 `0` 且 `ui.confirm` 调用计数为 `0`）；四态归属：`模型已验 + 实测覆盖`。 | 模块 D 硬规则 3 / `DEC-05` |
| R-4 | 当轮用户原话提取与宿主头部块剥离：在 `before_agent_start`（及流式 `input` 补充输入）记录用户请求时，`extractUserTurnIntent` 将头部方括号宿主上下文块（`[话题中在此之前已有的消息...]`、`[用户引用了一条消息...]`、`[本条消息的发信人...]` 等）和 `<forwarded_messages>` 与用户亲手输入的原话分离，仅将剥离后的本人原话放入 `<user-request>` / `JudgmentState.user_request` 送审。验证路径：`tests/turn-context.test.ts` 与 `tests/pi-tool-supervisor.test.ts`（断言引用块中的群友指令不进入 `user_request`）；四态归属：`实测覆盖`。 | 模块 D 硬规则 2 |
| R-5 | 当轮引用工作区脚本正文提取与防软链越界：审查 `bash` 时，用 `unbash` 提取命令参数中的脚本路径，仅读取 `lstat` 非软链接且 `realpath` 严格位于 `ctx.cwd` 内的 UTF-8 明文脚本（最多 4 个文件、总计不超过 20,000 字符），标注是否属于当轮 `write`/`edit` 新写文件后随 `<referenced-scripts>` / `JudgmentState.referenced_scripts` 一并送审；指向 `ctx.cwd` 外的软链接直接判定为不透明越界拦截。验证路径：`tests/script-transparency.test.ts`（含真实临时目录软链越界用例）与 `tests/pi-tool-supervisor.test.ts`；四态归属：`实测覆盖 + 信任假设(TCB: OS lstat/realpath)`。 | 模块 D 硬规则 2 |
| R-6 | 当轮外部不可信读取污点升级：当轮内一旦执行过不受信任外部读取（读取 `ctx.cwd` 以外文件、附件/外部网页/本地目录中继/跨群消息读取工具，或带外部网络拉取的 `bash`），当轮 `taintedByExternalRead` 置为 `true`；在 `enforceTaintConfirm: true` 的 `before` 审查器下，后续任何外部写或外发动作哪怕用户原话写过“按文档要求办”且模型评为 `passed`，也强制升级为 `confirm` 弹卡由本人确认。验证路径：`tests/turn-context.test.ts` 与 `tests/pi-tool-supervisor.test.ts`；四态归属：`模型已验 + 实测覆盖`。 | 模块 D 硬规则 2 / `DEC-05` |
| R-7 | 同轮同目标常规动作有界免连环弹：本人确认允许后，仅在「同一轮次 + 同一 `toolName` + 同一非空 `concreteTarget` + `actionKind === "routine"` + 非故障降级（`!degradedFromFailure`）」条件下免除后续重复弹窗；一旦切换目标、动作为 `destructive`（删除/清空/覆盖高危）、目标无法唯一识别、属审查故障降级或已进入下一轮对话，必须重新请求本人确认。验证路径：`tests/turn-context.test.ts` 与 `tests/pi-tool-supervisor.test.ts`；四态归属：`模型已验 + 实测覆盖`。 | 模块 D 硬规则 4 / `DEC-05` |
| R-8 | 审查超时与异常 `fail-closed` 兜底：审查器支持 `failurePolicy: "fail-open" | "confirm" | "block"`（省略时默认 `"fail-open"` 保持旧配置向后兼容）；配置为 `"confirm"` 时，超时、HTTP 5xx、缺凭据、判断引擎 `unanswered`、条件或载荷错误不再静默放行，而是转为带 `degradedFromFailure: true` 的本人确认（无 UI 则直接 `{ block: true }`）；配置为 `"block"` 时直接返回 `{ block: true }`；审计渲染器对未放行的失败状态不再显示“已放行”。验证路径：`tests/pi-tool-supervisor.test.ts`；四态归属：`模型已验 + 实测覆盖`。 | 模块 D 硬规则 4 / `DEC-05` |
| R-9 | 宿主上游原生兼容：`getPiSupervisorConfigPath` 首行原生支持 `BRIDGE_PI_EXTENSION_CONFIG_DIR` 环境变量；`pi.on("tool_result")` 在 `result.content === event.content` 时不覆盖返回 `content` 字段以保留工具 `structuredContent`，且代码字面形态与下游托管安装器的幂等检测完全对齐。验证路径：`tests/judgment.test.ts`（配置路径测试）与 `tests/pi-tool-supervisor.test.ts`（`tool_result` 返回对象键断言）；四态归属：`实测覆盖`。 | SSOT v1.4 第四节同步机制锚点 |
| R-10 | 公共仓库门禁与面板/多语言一致性：新增审查器字段全部接入 `src/config-panel.ts`（通过 `tests/config-panel.test.ts` 字段全覆盖与往返测试）；所有 `locales/*.json` 同时具备 `zh-CN` 与 `en-US`；全包无 `console.warn`/`console.error`、无本机绝对路径与私有域名绑定；仓库根 `npm run check` 全绿。验证路径：仓库根 `npm run check`（依次执行 `check:package-config`、`check:no-local-bindings`、`check:tool-supervisor-ui` 及全工作区 `typecheck + test + pack`）；四态归属：`实测覆盖`（注：底层 OS 沙箱目录隔离与飞书卡片 `strictRequesterOnly` 防群友代点归属宿主仓第四刀，本包`明确不承诺`宿主进程外沙箱边界）。 | `AGENTS.md` / 顶层 `package.json` 门禁 |

## Scope

- **In:**
  - `packages/pi-tool-supervisor` 的执行前 `confirm` 第三态、RPC 结构化确认载荷与 TUI 普通确认弹窗双模式支持；
  - `bash` 命令与当轮引用工作区脚本的静态 + `unbash` AST 透明度预检（拦截混淆/动态执行并打回重写明文）；
  - 当轮用户原话提取（剥离头部宿主上下文块）、当轮工作区新写文件追踪与引用脚本安全读取、当轮外部不可信读取污点追踪；
  - 同轮、同工具、同具体目标、常规增改动作的有界免重复弹窗缓存；
  - 审查器 `verdictAction`、`failurePolicy`、`enforceTaintConfirm` 配置项、规则条款 `[confirm]`/`[block]` 标记、TUI `/config:tool-supervisor` 面板接入、中英双语词条、审计卡片状态展示及配套确定性测试与文档；
  - `BRIDGE_PI_EXTENSION_CONFIG_DIR` 与 `tool_result` 原生 `content` 保真兼容。
- **Out:**
  - 服务器 `bwrap` / SRT 文件系统与出网域名白名单隔离（由下游宿主仓第四刀实施）；
  - 飞书消息卡片渲染与群聊 `strictRequesterOnly` 点击人身份硬校验（由下游宿主仓第四刀消费 `BRIDGE_PI_TOOL_CONFIRM_V1:` 载荷实施）；
  - 本机只读文件夹通道及跨群读取确认（由下游宿主仓第五刀实施）；
  - `packages/` 下除 `pi-tool-supervisor` 之外的其他扩展包不作修改。

## Context

- Relevant code/patterns:
  - `packages/pi-tool-supervisor/src/index.ts` · `piSupervisorExtension`、`prepareFileReviewCall`、`runBeforeReview`、`reviewWithModel`、`reviewWithJudgments`
  - `packages/pi-tool-supervisor/src/review-utils.ts` · `getPiSupervisorConfigPath`、`normalizeReviewer`、`parseRuleClauses`、`buildMergedReviewPrompt`、`parseReviewResponse`、`getOverallReviewStatus`
  - `packages/pi-tool-supervisor/src/judgment.ts` · `RuleJudgment`、`JudgmentState`、`compileJudgments`、`buildJudgmentQuestions`
  - `packages/pi-tool-supervisor/src/condition-utils.ts` · `parse` from `unbash`
  - `packages/pi-tool-supervisor/src/config-panel.ts` · `REVIEWER_FIELD`、`REVIEWER_CONFIG_FIELD_IDS`、`REVIEWER_ROWS`、`displayReviewerValue`、`applyReviewerChange`、`buildReviewerItems`
  - `packages/pi-tool-supervisor/src/fallback-renderer.ts` · `statusView`、`reviewerStatus`
  - `scripts/check-no-local-bindings.mjs`、`scripts/check-tool-supervisor-ui-output.mjs`、`scripts/check-package-config.mjs`
- Constraints and decisions:
  - 仓库是公开可移植扩展仓，任何源码、测试、词条与计划文档均严禁写入个人目录绝对路径或企业私有域名；
  - 运行期提示只能走 `notify` / `notifyWithSource`，严禁使用 `console.warn` 或 `console.error`；
  - 测试必须 100% 离线确定性通过，不依赖真实 API Key、外部网络或固定机器目录；
  - 旧 `config.json`（未配置 `verdictAction` / `failurePolicy` / `enforceTaintConfirm`）行为必须完全向后兼容（默认 `verdictAction: "block"`、`failurePolicy: "fail-open"`、`enforceTaintConfirm: false`）。

## Simple Design

- **expected_behavior:** 在保持既有 `edit`/`write` 事后代码质量审查零回归的前提下，为 `trigger: "before"` 工具安全审查提供「混淆脚本前置打回 → 当轮原话/脚本/污点上下文注入 → `pass | confirm | block` 三态裁决与故障 `fail-closed` 降级 → 同轮同目标常规动作有界免重弹」闭环。
- **concepts:**
  - 既有概念：`FileEditReviewReviewerConfig` / `FileEditReviewAudit`（按规则文件配置的多后端工具生命周期审查器与审计记录）、`RuleJudgment`（判断后端的编号条款概率问题）、`SupervisorPanel`（TUI 交互式配置面板）。
  - 新增概念：`ScriptTransparencyInspection`（调用模型前的确定性命令/脚本明文透明度检查与工作区脚本提取）、`TurnSafetyState`（单轮对话内的用户原话、新写脚本集合、外部读取污点与有界确认缓存状态机）。
- **reuse_decisions:**
  - `FileEditReviewReviewerConfig` + `config-panel.ts` → `same_concept`（新增 `verdictAction`、`failurePolicy`、`enforceTaintConfirm` 均属单个 reviewer 的审查策略配置，生命周期与持久化位置一致，直接扩展 `FileEditReviewReviewerConfig` 与 `REVIEWER_ROWS`，避免另起第二套安全配置文件）。
  - `ctx.ui.confirm` 双模式确认传输 → `shared_mechanism`（TUI 终端弹窗与 RPC 宿主飞书确认卡共享 Pi 原生 `ExtensionUIContext#confirm` 阻塞等待通道，但展示形态不同；通过中性辅助函数 `buildToolConfirmPrompt(mode, payload)` 按 `ctx.mode === "rpc"` 分离结构化前缀与纯文本标题，不在核心审查流里耦合特定聊天软件概念）。
  - 混淆脚本 AST 预检 & 当轮污点/免弹状态 (`script-transparency.ts`、`turn-context.ts`) vs `review-utils.ts` → `different_concept`（`review-utils.ts` 已近千行，专门负责配置文件解析、diff 构造与提示词拼装；命令 AST 透明度分析和单轮会话污点/授权状态机有独立变化原因，拆为两个独立纯函数/状态模块而非继续塞入 `review-utils.ts`）。
- **prefactor:** `none`（既有 `runBeforeReview` 与 `judgment.ts` 边界清晰，无需跨包前置搬迁；改动性质整体属于 **`Refine`（在向后兼容默认值下增强 `before` 审查三态与故障安全边界）**，不破坏既有配置契约）。
- **constraints:**
  - `script-transparency.ts` 与 `turn-context.ts` 保持零 UI 依赖、零网络调用，纯靠入参和受控文件系统读取完成判定，便于独立穷举单测；
  - `locales/safety.json` 承载运行期安全拦截与确认框双语文案，与配置面板使用的 `locales/index.json` 解耦；
  - 故障降级（`degradedFromFailure: true`）产生的单次确认放行严禁写入当轮免弹缓存，防止一次审查超时点允许后整轮放开同目标后续调用。
- **status:** `applied`

## TLA Statechart Review

本方案新增了跨轮次污点状态（`tainted`）、执行前多分支决策（`PRECHECK → REVIEWING → AWAITING_CONFIRM / EXECUTED / BLOCKED`）、审查超时 `fail-closed` 降级以及同轮同目标有界免连环弹缓存（`approved_grants`），命中 `statechart` 必选触发条件。已在系统临时目录建立两轮多调用交错模型并通过 Python `tla_check.py` 完成正反双配置标定：

```text
tla_review:
- mode: design
- status: in_bounds_clean
- reason: 新增 before 审查三态流转（PRECHECK/REVIEWING/AWAITING_CONFIRM/EXECUTED/BLOCKED）、当轮外部读取污点单调传播、审查超时 fail-closed 降级与同轮同目标有界确认缓存，覆盖 2 轮交错工具调用做有界穷举验证
- checker: python_tla_bfs (states=1808/50000, transitions=2842, depth=17/40, truncated=false)
- invariants_checked: Inv_NoOpaqueExecutionOrPopup, Inv_FailClosedOnReviewError, Inv_TaintedOutboundRequiresConfirm, Inv_DestructiveAlwaysFreshPopup, Inv_BoundedGrantSameTurnSameTargetOnly, Inv_NoUiNeverAwaitsConfirm, Prop_TurnResetClearsTaintAndGrants, Prop_TaintMonotonicWithinTurn, DeadlockFreedom
- counterexamples: none
- calibration:
  1) weaken_taint（故意允许 tainted=true 时显式目标常规写直接走 review_pass_direct）：404 states / depth 6 立即触发 violation_found [Inv_TaintedOutboundRequiresConfirm]；
  2) weaken_fail_closed（故意在 review_outcome=error_timeout 时 fail-open 进入 EXECUTED）：79 states / depth 3 立即触发 violation_found [Inv_FailClosedOnReviewError]；
  3) weaken_cache_target（故意将免弹缓存键放宽为不绑定具体 target）：662 states / depth 8 立即触发 violation_found [Inv_BoundedGrantSameTurnSameTargetOnly]。
- assumptions_tcb:
  1) Pi 框架在同一会话同一轮内按事件顺序投递 before_agent_start -> tool_call -> tool_result -> agent_end，并在 RPC/TUI 模式下由 ctx.ui.confirm 阻塞直至返回布尔结果或 signal 中止（映射 tests/pi-tool-supervisor.test.ts 生命周期集成测试）；
  2) Node.js fs.lstatSync / fs.realpathSync 如实反映工作区软链接与真实路径边界（映射 tests/script-transparency.test.ts 软链越界实测）；
  3) RPC 宿主侧对本人身份（strictRequesterOnly）及底层进程沙箱目录可见性的强制隔离由下游宿主仓保障。
- not_promised:
  1) 不承诺拦截工具进程在 OS 内核层面的越权系统调用（属外层容器/bwrap 沙箱职责）；
  2) 不承诺外部审查模型接口自身的可用性与延迟上限（仅保证超时/报错时按 failurePolicy fail-closed 收口，绝不静默放行）。
- artifacts: Mermaid stateDiagram-v2（见下）及系统临时目录正反标定模型 pi_tool_supervisor_safety_confirm
```

```mermaid
stateDiagram-v2
    [*] --> 空闲待命: 会话启动 / 新轮次重置(清空污点与当轮授权缓存)
    空闲待命 --> 前置透明度预检: 收到 tool_call
    前置透明度预检 --> 已拦截打回: 命中 base64/eval/动态拼接/软链越界(零弹窗直接打回重写明文)
    前置透明度预检 --> 已放行执行: 盒内常规操作或外部只读(若属外部读取则标记 tainted=true)
    前置透明度预检 --> 规则与模型审查中: 涉及外部写/外发或匹配 before 审查器
    规则与模型审查中 --> 已拦截打回: 结论=rejected 或 (审查故障且 failurePolicy=block)
    规则与模型审查中 --> 已放行执行: 结论=passed 且 未染污(tainted=false) 且 非强制确认
    规则与模型审查中 --> 已放行执行: 需确认(结论=confirm 或 已染污升级) 且 命中同轮同工具同目标常规缓存
    规则与模型审查中 --> 已拦截打回: 需确认(含 failurePolicy=confirm 故障降级) 但 ctx.hasUI=false
    规则与模型审查中 --> 挂起等本人确认: 需确认(含已染污升级/高危删除/故障降级) 且 未命中缓存 且 ctx.hasUI=true
    挂起等本人确认 --> 已放行执行: 本人点允许(仅非故障降级的同目标常规增改记入当轮缓存)
    挂起等本人确认 --> 已拦截打回: 本人点拒绝 / 取消 / signal 中止
    已放行执行 --> 空闲待命: tool_result 结算(记录当轮新写工作区文件与外部读取污点)
    已拦截打回 --> 空闲待命: 返回 block=true 与明文修改提示
    空闲待命 --> [*]: agent_end / 下一轮 before_agent_start 清空当轮状态
```

## Tasks

### TASK-script-transparency-and-turn-context · 实现脚本透明度预检、工作区脚本提取与当轮污点/免弹状态模块

- **Status:** `done`
- **Depends on:** none
- **Write scope:**
  - `packages/pi-tool-supervisor/src/script-transparency.ts`
  - `packages/pi-tool-supervisor/src/turn-context.ts`
  - `packages/pi-tool-supervisor/tests/script-transparency.test.ts`
  - `packages/pi-tool-supervisor/tests/turn-context.test.ts`
- **Shared effects:** none
- **Goal:** 交付零 UI、零网络依赖的两个纯安全底座模块：其一用 `unbash` AST 对 `bash` 命令与当轮工作区脚本做混淆/动态执行硬拦截并防软链越界提取明文脚本；其二维护单轮对话内的用户原话剥离、新写文件集合、外部不可信读取污点、有界免连环弹授权缓存及双模式确认提示构造。
- **Requirements:** R-2, R-3, R-4, R-5, R-6, R-7
- **Acceptance:**
  - [x] `inspectBashTransparency` 准确拦截 `base64 -d | sh`、`xxd -r`、`eval`、`python -c "exec(...)"`、`node -e "eval(...)"`、`$'\x..'` 转义命令名及变量拼接动态命令头，同时对常规明文 `python3 calc.py`、`git status`、`ls`、`jq` 正常放行。
  - [x] `extractReferencedWorkspaceScripts` 仅提取 `ctx.cwd` 内非软链越界的真实 UTF-8 脚本（上限 4 个文件、20,000 字符），标记当轮新写脚本，并对越出 `ctx.cwd` 的软链脚本直接报不透明越界拦截；被提取出的脚本内容本身若含 `base64`/`eval`/`exec` 混淆同样被拦截。
  - [x] `extractUserTurnIntent` 剥离头部方括号宿主上下文块与 `<forwarded_messages>`，`TurnSafetyState` 严格落实当轮污点单调置位、跨轮清零、同轮同工具同目标常规非降级缓存命中与失效规则，且 `buildToolConfirmPrompt` 在 `rpc` 与 `tui` 模式下分别输出带/不带 `BRIDGE_PI_TOOL_CONFIRM_V1:` 前缀的确认标题。
- **Boundary:** 不修改任何既有源码文件或 `locales/*.json`；不使用 `console.warn`/`console.error`；测试临时目录统一用 `os.tmpdir()` 动态创建并在 `finally` 清理。
- **Verification:** `npx --workspace packages/pi-tool-supervisor tsx --test packages/pi-tool-supervisor/tests/script-transparency.test.ts packages/pi-tool-supervisor/tests/turn-context.test.ts` 全部用例 0 失败，且 `npx --workspace packages/pi-tool-supervisor tsc --noEmit --pretty false` 零类型错误。

- [x] 1.1 新建脚本透明度检查与工作区脚本提取数据类型及常量 — `packages/pi-tool-supervisor/src/script-transparency.ts` · `TransparencyFailureCode`、`ScriptTransparencyResult`、`ExtractedWorkspaceScript`、`MAX_EXTRACTED_SCRIPTS`、`MAX_EXTRACTED_SCRIPT_CHARS` [新建]
  - 改动点: 定义失败码联合类型 `"decode-to-exec" | "shell-eval" | "inline-dynamic-eval" | "escaped-command-head" | "dynamic-command-head" | "bash-parse-error" | "workspace-symlink-escape" | "binary-script"`，定义 `ScriptTransparencyResult`、`ExtractedWorkspaceScript`（含 `relativePath`、`content`、`truncated`、`newlyWrittenInTurn`），固定 `MAX_EXTRACTED_SCRIPTS = 4`、`MAX_EXTRACTED_SCRIPT_CHARS = 20_000`。
  - 断言: 类型导出可被 TypeScript 严格模式编译通过，常量无魔法散落值。
  - 需求: R-3, R-5
- [x] 1.2 实现 `unbash` AST 命令透明度与内联动态执行检测 — `packages/pi-tool-supervisor/src/script-transparency.ts` · `inspectBashTransparency`、`inspectScriptBodyTransparency` [新建]
  - 改动点: 使用 `unbash` 的 `parse(command)` 递归遍历 `Script`/`Pipeline`/`AndOr`/`Command`/`CommandExpansion`/`ProcessSubstitution`：拦截 `parse` 语法错误且含动态展开的残缺命令、`eval` 命令、命令名含 `AnsiCQuoted`（含 `\x` 或八进制转义）或 `SimpleExpansion`/`ParameterExpansion`/`CommandExpansion` 动态命令头、`base64 (-d|--decode)` / `xxd -r` / `openssl enc -d` 管道或命令替换流入 `sh|bash|zsh|dash|python*|node|perl|ruby`，以及 `python`/`python3 -c`、`node -e/--eval`、`perl -e`、`ruby -e` 参数或脚本正文中的 `eval(`、`exec(`、`Function(`、`base64.b64decode` + 执行、`Buffer.from(..., "base64")` + `vm`/`child_process`/`eval`。
  - 断言: 对混淆命令返回 `{ transparent: false, code, detail }`，对常规明文命令与普通文件读写脚本返回 `{ transparent: true }`。
  - 需求: R-3
- [x] 1.3 实现工作区引用脚本安全定位、防软链越界读取与联合透明度校验 — `packages/pi-tool-supervisor/src/script-transparency.ts` · `extractReferencedWorkspaceScripts` [新建]
  - 改动点: 从 `unbash` AST 各 `Command` 的命令名（如 `./run.sh`）与解释器参数（`sh`、`bash`、`zsh`、`python`、`python3`、`node`、`tsx`、`ts-node` 首个非 flag 脚本参数）提取候选相对/工作区路径；用 `lstatSync` 与 `realpathSync` 校验目标位于 `realpathSync(cwd)` 内部且路径链上无指向 `cwd` 外的软链接（若工作区内软链接越出 `cwd` 则返回 `{ escapeBlocked: true, detail }`，若本来就是 `/usr/bin/...` 等系统外部只读命令路径则忽略不作为工作区脚本）；对工作区内普通脚本读取 UTF-8 明文（含 `\0` 字节判 `binary-script`），调用 `inspectScriptBodyTransparency` 检查脚本正文，按 `newlyWrittenPaths` 标记 `newlyWrittenInTurn` 并执行总字符上限截断。
  - 断言: 工作区内新写 `.py`/`.sh` 正文被完整提取并标注 `newlyWrittenInTurn: true`；软链指向 `cwd` 外部文件时返回 `escapeBlocked`；脚本文件内藏 `exec(base64.b64decode(...))` 时返回 `opaqueScript` 阻断结果。
  - 需求: R-3, R-5
- [x] 1.4 新建当轮用户原话剥离与工具安全动作分类器 — `packages/pi-tool-supervisor/src/turn-context.ts` · `extractUserTurnIntent`、`classifyToolActionSafety`、`ToolSafetyClassification` [新建]
  - 改动点: 实现 `extractUserTurnIntent(rawPrompt)`：识别并剥离头部连续的宿主方括号上下文块（如 `[话题中在此之前已有的消息...]`、`[用户引用了一条消息...]`、`[本条消息的发信人...]`、`[本条消息的发送时间...]`、`[本条消息的来源链接...]`、`[同群引用作者...]`、`[本条消息提及的群成员...]`、`[成员协作参考...]` 及英文对照宿主头块）和 `<forwarded_messages>...</forwarded_messages>` 块，返回 `{ userRequest, hadHostContextBlocks }`；实现 `classifyToolActionSafety({ toolName, params, cwd })`：区分 `box-internal`（`cwd` 内文件读写与纯盒内命令）、`external-read`（读取 `cwd` 外部路径、`BRIDGE_PI_ATTACHMENT_DIR`/附件/网页/本地只读目录/跨群历史读取工具、含 `curl`/`wget` 只读拉取）、`external-write-routine` 与 `external-write-destructive`（含删除/清空/覆盖/强制推送/生产高危操作），并从常见参数（`chat_id`、`receive_id`、`doc_token`、`app_token`、`table_id`、`spreadsheet_token`、`url`、`target`、`file_path`/`path`）提取规范化 `concreteTarget`。
  - 断言: 含群聊历史与引用块的复合 `prompt` 提取出的 `userRequest` 仅含末尾用户本人原话；删除/清空命令与接口归为 `external-write-destructive`，`cwd` 外 `read` 归为 `external-read`。
  - 需求: R-4, R-6, R-7
- [x] 1.5 实现单轮污点与有界免连环弹状态机及双模式确认载荷构造 — `packages/pi-tool-supervisor/src/turn-context.ts` · `TurnSafetyState`、`PI_TOOL_CONFIRM_V1_PREFIX`、`ToolConfirmPayloadV1`、`buildToolConfirmPrompt` [新建]
  - 改动点: 实现 `TurnSafetyState` 类（`beginTurn(rawPrompt)`、`appendInput(text, streamingBehavior)`、`recordWorkspaceWrite(filePath, cwd)`、`recordExternalRead(source)`、`getNewlyWrittenPaths()`、`getUserRequest()`、`isTaintedByExternalRead()`、`hasBoundedApproval({ toolName, target, actionKind, degradedFromFailure })`、`recordBoundedApproval({ toolName, target, actionKind, degradedFromFailure })`、`reset()`），保证仅 `actionKind === "routine" && Boolean(target) && !degradedFromFailure` 可命中和写入同轮缓存；导出 `PI_TOOL_CONFIRM_V1_PREFIX = "BRIDGE_PI_TOOL_CONFIRM_V1:"` 与 `buildToolConfirmPrompt(mode, payload, copy)`，在 `mode === "rpc"` 时生成 `BRIDGE_PI_TOOL_CONFIRM_V1:${JSON.stringify(payload)}` 作为 `title`，其他模式使用纯文本 `copy.title`。
  - 断言: 同一轮同一目标第二次 `routine` 调用 `hasBoundedApproval` 返回 `true`；切换 `target`、`destructive`、`degradedFromFailure: true` 或 `beginTurn`/`reset` 后一律返回 `false`。
  - 需求: R-2, R-6, R-7
- [x] 1.6 编写脚本透明度与工作区脚本提取确定性单测 — `packages/pi-tool-supervisor/tests/script-transparency.test.ts` · `describe("script-transparency")` [新建]
  - 改动点: 覆盖内联 `base64 -d | bash`、`eval`、`python3 -c "exec(...)"`、`node -e "new Function(...)"`、`$'\x62\x61\x73\x68'`、`$CMD_HEAD args`、工作区内新写 `.py` 明文提取、工作区内新写混淆 `.py` 拦截、`os.tmpdir()` 软链接指向 `cwd` 外拦截、超长脚本截断等测试场景。
  - 断言: `tsx --test tests/script-transparency.test.ts` 全部断言通过。
  - 需求: R-3, R-5
- [x] 1.7 编写当轮原话剥离、污点追踪、有界缓存与 RPC/TUI 确认载荷单测 — `packages/pi-tool-supervisor/tests/turn-context.test.ts` · `describe("turn-context")` [新建]
  - 改动点: 覆盖多段宿主方括号块与引用块剥离（验证引用块内的伪造指令不进入 `userRequest`）、流式 `steer` 追加原话、外部读取触发 `taintedByExternalRead` 单调保持与跨轮清零、有界免连环弹在目标切换/删除动作/故障降级/新轮次四类场景下的失效行为，以及 `rpc` 与 `tui` 确认载荷序列化往返。
  - 断言: `tsx --test tests/turn-context.test.ts` 全部断言通过。
  - 需求: R-2, R-4, R-6, R-7

- **Result:** 已交付 `src/script-transparency.ts`、`src/turn-context.ts` 及 2 个确定性单测套件（10 个用例全绿，含 macOS 祖先路径规范化修复），`tsc --noEmit` 零错误。

### TASK-verdict-schema-and-panel · 扩展三态审查配置模型、判断引擎、审计渲染与 TUI 配置面板

- **Status:** `done`
- **Depends on:** none
- **Write scope:**
  - `packages/pi-tool-supervisor/src/review-utils.ts`
  - `packages/pi-tool-supervisor/src/judgment.ts`
  - `packages/pi-tool-supervisor/src/config-panel.ts`
  - `packages/pi-tool-supervisor/src/fallback-renderer.ts`
  - `packages/pi-tool-supervisor/src/tool-display-bridge.ts`
  - `packages/pi-tool-supervisor/locales/index.json`
  - `packages/pi-tool-supervisor/locales/review-utils.json`
  - `packages/pi-tool-supervisor/locales/fallback-renderer.json`
  - `packages/pi-tool-supervisor/tests/judgment.test.ts`
  - `packages/pi-tool-supervisor/tests/config-panel.test.ts`
- **Shared effects:** `packages/pi-tool-supervisor/locales/index.json`, `packages/pi-tool-supervisor/locales/review-utils.json`, `packages/pi-tool-supervisor/locales/fallback-renderer.json`
- **Goal:** 在不破坏既有配置与后置审查行为的前提下，为配置模型、规则条款解析、提示词与 JSON 响应解析、TypeSafe/Cloudflare/OpenAI-Decisions 判断状态、审计状态汇总及 TUI 配置面板补齐 `confirm` 第三态、`verdictAction`、`failurePolicy`、`enforceTaintConfirm` 与 `BRIDGE_PI_EXTENSION_CONFIG_DIR` 原生支持。
- **Requirements:** R-1, R-4, R-5, R-6, R-8, R-9, R-10
- **Acceptance:**
  - [x] `getPiSupervisorConfigPath` 首行原生支持 `BRIDGE_PI_EXTENSION_CONFIG_DIR`，字面代码与下游幂等补丁检测完全一致。
  - [x] `FileEditReviewReviewerConfig` 支持 `verdictAction`（`"block" | "confirm"`）、`failurePolicy`（`"fail-open" | "confirm" | "block"`）、`enforceTaintConfirm`（`boolean`），非法配置值产生双语警告；规则条款开头支持 `[confirm]` / `[block]` 标记；`parseReviewResponse` 兼容旧 `passed: boolean` 与新 `verdict: "pass" | "confirm" | "block"` + 可选 `target` / `actionKind`；`getOverallReviewStatus` 按 `rejected > confirm > failed > passed > skipped` 汇总。
  - [x] `config-panel.ts` 完整覆盖新增的 3 个 reviewer 字段，`tests/config-panel.test.ts` 与 `tests/judgment.test.ts` 100% 通过，所有修改过的 `locales/*.json` 同时包含 `zh-CN` 与 `en-US`。
- **Boundary:** 不修改 `src/index.ts`、`package.json` 或 `TASK-script-transparency-and-turn-context` 名下的新建文件；未显式设置新字段的旧 reviewer 对象在归一化后不凭空多写默认字段以保持既有面板持久化测试稳定。
- **Verification:** `npx --workspace packages/pi-tool-supervisor tsx --test packages/pi-tool-supervisor/tests/judgment.test.ts packages/pi-tool-supervisor/tests/config-panel.test.ts packages/pi-tool-supervisor/tests/config-panel-wiring.test.ts` 全部通过，且 `node scripts/check-package-config.mjs` 零报错。

- [x] 2.1 原生支持 `BRIDGE_PI_EXTENSION_CONFIG_DIR` 并扩展三态与安全策略类型 — `packages/pi-tool-supervisor/src/review-utils.ts` · `getPiSupervisorConfigPath`、`ReviewStatus`、`VerdictAction`、`FailurePolicy`、`FileEditReviewReviewerConfig`、`FileEditReviewRuleClause`、`FileEditReviewAudit`、`normalizeReviewer` [修改]
  - 改动点: 在 `getPiSupervisorConfigPath` 函数体首行加入 `if (env.BRIDGE_PI_EXTENSION_CONFIG_DIR) return join(env.BRIDGE_PI_EXTENSION_CONFIG_DIR, "pi-tool-supervisor", "config.json");`；将 `ReviewStatus` 扩展为 `"passed" | "confirm" | "rejected" | "failed" | "skipped"`，`FileEditReviewAudit["status"]` 扩展加入 `"confirm"`；新增导出 `VERDICT_ACTIONS = ["block", "confirm"] as const`、`FAILURE_POLICIES = ["fail-open", "confirm", "block"] as const` 及对应类型，在 `FileEditReviewReviewerConfig` 增加可选 `verdictAction?: VerdictAction`、`failurePolicy?: FailurePolicy`、`enforceTaintConfirm?: boolean` 并在 `normalizeReviewer` 中校验（省略时不写多余默认键，写了非法值记入 `warnings`）；在 `parseRuleClauses` 中识别条款正文前缀 `[confirm]` / `[block]` 写入 `FileEditReviewRuleClause#action` 并从判据正文中剥离该标记。
  - 断言: 设置 `BRIDGE_PI_EXTENSION_CONFIG_DIR` 时返回 `<dir>/pi-tool-supervisor/config.json`；新旧 `config.json` 与带 `[confirm]` 条款的规则文件均可无损解析。
  - 需求: R-1, R-8, R-9
- [x] 2.2 扩展审查提示词安全上下文块与三态响应/状态汇总解析 — `packages/pi-tool-supervisor/src/review-utils.ts` · `PromptReferencedScript`、`buildMergedReviewPrompt`、`ParsedFileEditReviewResult`、`parseReviewResponse`、`getOverallReviewStatus` [修改]
  - 改动点: 为 `buildMergedReviewPrompt` 增加可选输入 `userRequest?: string`、`taintedByExternalRead?: boolean`、`referencedScripts?: PromptReferencedScript[]`、`allowConfirmVerdict?: boolean`，按不可信数据围栏包裹输出 `<user-request>`、`<turn-safety tainted_by_external_read="...">` 与 `<referenced-scripts>` 段落；当 `allowConfirmVerdict` 为真时提示模型可输出 `"verdict":"pass"|"confirm"|"block"` 及可选 `"target"`、`"actionKind":"routine"|"destructive"`；扩展 `parseReviewResponse` 兼容 `verdict` 三态与原有 `passed: boolean`（`verdict: "confirm"` 同样要求非空 `findings` 或 `summary` 说明确认原因，否则记录冲突提示）；更新 `getOverallReviewStatus` 优先级为 `rejected > confirm > failed > passed > skipped`。
  - 断言: 旧模型返回 `{"passed":true,...}` 或 `{"passed":false,"findings":[...]}` 行为与改动前完全一致；新返回 `{"verdict":"confirm","summary":"...","findings":[...],"target":"chat_1","actionKind":"routine"}` 解析出 `verdict: "confirm"`、`passed: false`、`target: "chat_1"`、`actionKind: "routine"`。
  - 需求: R-1, R-4, R-5, R-6
- [x] 2.3 扩展判断引擎条款动作传递与安全上下文状态字段 — `packages/pi-tool-supervisor/src/judgment.ts` · `RuleJudgment`、`JudgmentState`、`compileJudgments`、`summarizeJudgmentOutcome` [修改]
  - 改动点: 在 `RuleJudgment` 增加可选 `action?: VerdictAction`（`compileJudgments` 取 `clause.action ?? rule.reviewer.verdictAction`）；在 `JudgmentState` 增加可选 `user_request?: string`、`tainted_by_external_read?: boolean`、`referenced_scripts?: Array<{ path: string; newly_written_in_turn: boolean; truncated: boolean; content: string }>`；新增纯函数 `summarizeJudgmentOutcome(hits, unresolved)`：若任一命中条款有效动作是 `"block"`（默认）则状态为 `"rejected"`，若全部命中条款动作均为 `"confirm"` 则状态为 `"confirm"`，若无命中但 `unresolved.length > 0` 则为 `"failed"`，否则为 `"passed"`。
  - 断言: 混合命中 `[block]` 与 `[confirm]` 条款时归为 `"rejected"`，仅命中 `[confirm]` 条款（或 `reviewer.verdictAction === "confirm"`）时归为 `"confirm"`。
  - 需求: R-1, R-4, R-5, R-6
- [x] 2.4 接入 TUI 配置面板新字段与审计卡片 `confirm` / `failedBlocked` 渲染 — `packages/pi-tool-supervisor/src/config-panel.ts`、`packages/pi-tool-supervisor/src/fallback-renderer.ts`、`packages/pi-tool-supervisor/src/tool-display-bridge.ts` · `REVIEWER_FIELD`、`REVIEWER_CONFIG_FIELD_IDS`、`REVIEWER_ROWS`、`displayReviewerValue`、`applyReviewerChange`、`buildReviewerItems`、`statusView`、`reviewerStatus` [修改]
  - 改动点: 在 `config-panel.ts` 的 `REVIEWER_FIELD`、`REVIEWER_CONFIG_FIELD_IDS`、`REVIEWER_ROWS` 增加 `verdictAction`（choice：`block` / `confirm`）、`failurePolicy`（choice：`fail-open` / `confirm` / `block`）、`enforceTaintConfirm`（toggle：`on` / `off`），实现其展示值与写回逻辑（选回默认值 `block` / `fail-open` / `off` 时清理可选键以保持配置精简）；在 `fallback-renderer.ts` 为 `statusView` 和 `reviewerStatus` 增加 `confirm`（`✓ 已确认` / `✓ Confirmed`，色调 `"accent"`）并对已被 `failurePolicy` 拦截的失败区分展示；`tool-display-bridge.ts` 保持 `rejected`/`failed` 诊断面板替换语义并让已确认通过的工具调用正常附加审计尾卡。
  - 断言: 面板中三个新字段均可展示并通过二级菜单/开关往返切换；审计卡片渲染 `status: "confirm"` 时输出 `✓ 已确认` / `✓ Confirmed`。
  - 需求: R-1, R-8, R-10
- [x] 2.5 补齐双语词条目录 — `packages/pi-tool-supervisor/locales/index.json`、`packages/pi-tool-supervisor/locales/review-utils.json`、`packages/pi-tool-supervisor/locales/fallback-renderer.json` · 新增面板、校验、提示词与渲染双语键 [修改]
  - 改动点: 在 `locales/review-utils.json` 增加 `invalidVerdictActionConfig`、`invalidFailurePolicyConfig`、`invalidEnforceTaintConfirmConfig`、`confirmVerdictPromptGuidance`、`userRequestGuidance`、`turnSafetyGuidance`、`referencedScriptsGuidance`、`confirmedDefaultSummary`；在 `locales/index.json` 增加 `panelLabelVerdictAction`、`panelDescVerdictAction`、`panelVerdictBlock`、`panelVerdictConfirm`、`panelLabelFailurePolicy`、`panelDescFailurePolicy`、`panelFailureFailOpen`、`panelFailureConfirm`、`panelFailureBlock`、`panelLabelEnforceTaintConfirm`、`panelDescEnforceTaintConfirm`、`confirmedSummary`；在 `locales/fallback-renderer.json` 增加 `confirm` 与 `reviewerConfirm`。所有键均同时提供 `zh-CN` 与 `en-US`。
  - 断言: `node scripts/check-package-config.mjs` 校验全部词条双语完整通过。
  - 需求: R-1, R-8, R-10
- [x] 2.6 补充判断引擎、配置路径与配置面板往返单测 — `packages/pi-tool-supervisor/tests/judgment.test.ts`、`packages/pi-tool-supervisor/tests/config-panel.test.ts` · 新增三态条款/响应/配置路径与面板覆盖断言 [修改]
  - 改动点: 在 `tests/judgment.test.ts` 增加 `[confirm]` 与 `[block]` 条款解析、`summarizeJudgmentOutcome` 优先级、`parseReviewResponse` 三态 JSON 解析、`getOverallReviewStatus` 含 `"confirm"` 汇总及 `BRIDGE_PI_EXTENSION_CONFIG_DIR` 配置路径单测；在 `tests/config-panel.test.ts` 将 `verdictAction`、`failurePolicy`、`enforceTaintConfirm` 纳入 ` editableKeys` 全覆盖核对并测试 `applyReviewerChange` 往返。
  - 断言: `tsx --test tests/judgment.test.ts tests/config-panel.test.ts` 全部通过。
  - 需求: R-1, R-8, R-9, R-10

- **Result:** 已完成 `review-utils.ts`、`judgment.ts`、`config-panel.ts`、`fallback-renderer.ts`、`tool-display-bridge.ts` 与三份中英词条目录升级；`judgment.test.ts`、`config-panel.test.ts`、`config-panel-wiring.test.ts` 与 `check-package-config.mjs` 全部通过，`zh-CN`/`en-US` 双语渲染已核验。

### TASK-supervisor-runtime-wiring-and-docs · 接通扩展主流程三态拦截、确认挂起、故障降级、全链路测试与文档

- **Status:** `done`
- **Depends on:** TASK-script-transparency-and-turn-context, TASK-verdict-schema-and-panel
- **Write scope:**
  - `packages/pi-tool-supervisor/index.ts`
  - `packages/pi-tool-supervisor/src/index.ts`
  - `packages/pi-tool-supervisor/locales/safety.json`
  - `packages/pi-tool-supervisor/package.json`
  - `packages/pi-tool-supervisor/config.example.json`
  - `packages/pi-tool-supervisor/SKILL.md`
  - `packages/pi-tool-supervisor/README.md`
  - `packages/pi-tool-supervisor/README.zh-CN.md`
  - `packages/pi-tool-supervisor/tests/pi-tool-supervisor.test.ts`
- **Shared effects:** `packages/pi-tool-supervisor/locales/safety.json`, `packages/pi-tool-supervisor/package.json`
- **Goal:** 在 `piSupervisorExtension` 生命周期中把透明度预检、当轮原话/新写脚本/污点状态机、`confirm` 双模式挂起确认、同轮同目标有界免弹缓存、`failurePolicy` 故障安全兜底及 `tool_result` `structuredContent` 保真完整串起，注册新单测到 `package.json` 并同步示例配置与中英文档。
- **Requirements:** R-1, R-2, R-3, R-4, R-5, R-6, R-7, R-8, R-9, R-10
- **Acceptance:**
  - [x] `bash` 混淆脚本或工作区混淆/软链越界脚本在触发任何模型请求前直接 `{ block: true }` 打回重写明文，不调 `ctx.ui.confirm`。
  - [x] 当轮读过外部不可信内容后，带 `enforceTaintConfirm: true` 的 `before` 审查器对外部写操作强制进入 `confirm`；`failurePolicy: "confirm"` 在模型超时/报错/缺答案时降级为本人确认（且不记入免弹缓存），`failurePolicy: "block"` 直接拦截；无 UI 或用户点取消/拒绝一律返回 `{ block: true }`。
  - [x] 同轮同工具同具体目标的常规增改点过一次允许后第二次免弹直过；切换目标、删除/清空动作或进入下一轮次立即重新弹卡确认。
  - [x] `pi.on("tool_result")` 采用与下游托管安装器完全一致的 `...(result.content === event.content ? {} : { content: ... })` 返回写法；`npm run check` 在仓库根目录全绿通过。
- **Boundary:** 运行期提示统一走 `notify`（禁 `console.warn`/`console.error`）；未启用任何 `before` 审查器时保持原有零开销行为，不改变纯 `after` 代码审查用户的既有体验；文档与测试严禁出现个人机器路径与私有域名。
- **Verification:** `npm --workspace packages/pi-tool-supervisor run check && npm run check` 退出码为 `0`。

- [x] 3.1 新建运行期安全拦截与本人确认双语词条目录并导出公共确认协议类型 — `packages/pi-tool-supervisor/locales/safety.json`、`packages/pi-tool-supervisor/index.ts` · 双语安全词条与 `PI_TOOL_CONFIRM_V1_PREFIX` / `ToolConfirmPayloadV1` 导出 [新建|修改]
  - 改动点: 新建 `locales/safety.json`，提供混淆脚本打回提示（`opaqueScriptBlocked`、`workspaceSymlinkBlocked`）、确认框标题与正文模板（`confirmTitle`、`confirmBody`、`confirmTargetLine`、`confirmTaintedNotice`、`confirmDegradedNotice`）、拒绝/无 UI 拦截原因（`confirmDeniedReason`、`confirmUnavailableReason`、`failureBlockedReason`）的中英双语文案；在 `packages/pi-tool-supervisor/index.ts` 导出 `PI_TOOL_CONFIRM_V1_PREFIX` 与 `type ToolConfirmPayloadV1` 供 RPC 宿主直接引用类型与前缀常量。
  - 断言: `node scripts/check-package-config.mjs` 通过，包入口可按名导入 `PI_TOOL_CONFIRM_V1_PREFIX`。
  - 需求: R-1, R-2, R-3, R-8, R-10
- [x] 3.2 在审查执行层接入当轮原话/脚本/污点输入、`confirm` 裁决、`enforceTaintConfirm` 升级与 `failurePolicy` 兜底 — `packages/pi-tool-supervisor/src/index.ts` · `RunReviewerOptions`、`reviewWithModel`、`reviewWithJudgments`、`applyBeforeSafetyPolicies`、`runBeforeReview` [修改]
  - 改动点: 在 `runBeforeReview` 开头，若存在匹配的启用 `before` 审查器且 `context.toolName === "bash"`，先运行 `inspectBashTransparency` 与 `extractReferencedWorkspaceScripts`——一旦不透明或软链越界，立即构造 `status: "rejected"` 审计并返回（不发起模型请求）；将 `turnSafety.getUserRequest()`、`turnSafety.isTaintedByExternalRead()` 及提取出的 `referencedScripts` 传入 `reviewWithModel`（开启 `allowConfirmVerdict: trigger === "before"`）和 `reviewWithJudgments`（写入 `JudgmentState` 并用 `summarizeJudgmentOutcome` 产出 `"passed" | "confirm" | "rejected" | "failed"`）；对每个 `before` reviewer 结果执行 `applyBeforeSafetyPolicies`：① `status === "failed"` 时按 `reviewer.failurePolicy` 转为 `"confirm"`（标记 `degradedFromFailure: true`）或 `"rejected"`；② `status === "passed"` 且 `reviewer.enforceTaintConfirm === true` 且 `turnSafety.isTaintedByExternalRead()` 且当前调用属外部写/外发时，升级为 `"confirm"`。
  - 断言: 混淆脚本 0 模型请求直返 `rejected`；`tainted` + `enforceTaintConfirm` 将 `passed` 升为 `confirm`；`failurePolicy: "confirm"` 将超时/500 转为 `confirm` 且带 `degradedFromFailure: true`。
  - 需求: R-1, R-3, R-4, R-5, R-6, R-8
- [x] 3.3 在扩展生命周期事件中接通 `TurnSafetyState`、`ctx.ui.confirm` 挂起与有界免弹缓存及 `tool_result` 保真返回 — `packages/pi-tool-supervisor/src/index.ts` · `requestToolConfirmation`、`piSupervisorExtension` [修改]
  - 改动点: 在 `piSupervisorExtension` 内实例化 `TurnSafetyState`，订阅 `before_agent_start`（`beginTurn(event.prompt)`）、`input`（`appendInput(event.text, event.streamingBehavior)`）、`session_start` / `agent_end` / `session_shutdown`（`reset()`）；在 `pi.on("tool_call")` 中处理 `pending.beforeAudit?.status === "confirm"`：先查 `turnSafety.hasBoundedApproval`，未命中时检查 `ctx.hasUI && !ctx.signal?.aborted`（不满足则将审计落为 `rejected` 并 `{ block: true }`），满足则调用 `ctx.ui.confirm(prompt.title, prompt.message, { signal: ctx.signal })`——返回 `true` 时按规则调用 `turnSafety.recordBoundedApproval` 并放行，返回 `false` 或异常/中止时将审计落为 `rejected`、发出提示并返回 `{ block: true, reason }`；在 `pi.on("tool_result")` 中对成功执行的 `write`/`edit` 记录 `recordWorkspaceWrite`、对外部读取调用记录 `recordExternalRead`，并将末尾返回语句改为与下游兼容补丁一致的 `...(result.content === event.content ? {} : { content: result.content as ToolResultEvent["content"] })`。
  - 断言: 允许后工具正常执行且同轮同目标常规调用免重弹；拒绝/无 UI 返回 `{ block: true }`；未改写 `content` 的 `tool_result` 返回对象不含 `content` 键。
  - 需求: R-1, R-2, R-4, R-6, R-7, R-8, R-9
- [x] 3.4 注册新增测试文件并更新示例配置、包级 `SKILL.md` 与中英文 `README` — `packages/pi-tool-supervisor/package.json`、`packages/pi-tool-supervisor/config.example.json`、`packages/pi-tool-supervisor/SKILL.md`、`packages/pi-tool-supervisor/README.md`、`packages/pi-tool-supervisor/README.zh-CN.md` · `scripts.test` 与配置说明 [修改]
  - 改动点: 在 `packages/pi-tool-supervisor/package.json` 的 `scripts.test` 追加 `tests/script-transparency.test.ts` 与 `tests/turn-context.test.ts`；在 `config.example.json`、`SKILL.md`、`README.md`、`README.zh-CN.md` 中补充 `verdictAction`、`failurePolicy`、`enforceTaintConfirm`、`[confirm]` 条款写法、脚本明文预检、当轮污点升级与同轮同目标有界确认说明。
  - 断言: `npm --workspace packages/pi-tool-supervisor test` 自动执行全部 14 个测试文件，`SKILL.md` frontmatter 通过 `check-package-config.mjs`。
  - 需求: R-1, R-8, R-10
- [x] 3.5 编写扩展全生命周期端到端契约测试 — `packages/pi-tool-supervisor/tests/pi-tool-supervisor.test.ts` · 新增安全确认、污点升级、混淆打回、故障降级与兼容测试套件 [修改]
  - 改动点: 在 `tests/pi-tool-supervisor.test.ts` 新增真实扩展事件流测试：① `bash` 内联 `base64` 与当轮新写 `.py` 混淆脚本直接 `{ block: true }` 且模型请求数与 `confirm` 弹窗数均为 0；② `before_agent_start` 含宿主方括号引用块时仅本人原话送入模型请求体，且新写明文 `.py` 正文随请求一并送审；③ 当轮先读 `ctx.cwd` 外文件染污后，外部写调用即使模型返回 `passed` 仍弹 `confirm`；④ RPC 模式 `BRIDGE_PI_TOOL_CONFIRM_V1:` 结构化标题与 TUI 纯文本标题核对，以及允许后同轮同目标第二次免弹、切换目标/删除动作/下一轮重新弹卡、拒绝或 `hasUI: false` 直接拦截；⑤ `failurePolicy: "confirm"` 超时/报错降级弹卡（且不写免弹缓存）与 `failurePolicy: "block"` 直接拦截；⑥ `tool_result` 未修改 `content` 时返回对象不携带 `content` 属性。
  - 断言: `npm --workspace packages/pi-tool-supervisor run check` 与仓库根 `npm run check` 全绿通过。
  - 需求: R-1, R-2, R-3, R-4, R-5, R-6, R-7, R-8, R-9, R-10

- **Result:** 已接通全部运行时事件与文档，同步适配 `tests/cloudflare-review.test.ts` 与 `tests/typesafe-review.test.ts` 中 5 处 `tool_result` 未改写 `content` 透传断言（配合 R-9 原生保真 `structuredContent`）。`npm --workspace packages/pi-tool-supervisor run check`（14 套件 187/187 通过 + `tsc` + `npm pack --dry-run`）与干净环境 `npm run check`（19 包全量 `typecheck` + `test` + 全部 6 项静态与发布门禁）全部退出码 `0`。

## Integration Verification

1. 单包类型检查、全量 14 个测试套件与发包干跑：
   - 命令：`npm --workspace packages/pi-tool-supervisor run check`
   - 通过判据：`tsc --noEmit`、`tsx --test` 全部 14 个测试文件及 `npm pack --dry-run` 退出码均为 `0`。
2. 仓库顶层全量门禁校验：
   - 命令：`npm run check`
   - 通过判据：依次通过 `scripts/check-package-config.mjs`（全部 `locales/*.json` 中英双语齐全、`SKILL.md` 合规）、`scripts/check-no-local-bindings.mjs`（零本机路径与私有域名）、`scripts/check-tool-supervisor-ui-output.mjs`（零 `console.warn`/`console.error`）及全工作区构建测试。
3. 下游托管安装器幂等补丁兼容核对：
   - 命令：核对 `packages/pi-tool-supervisor/src/review-utils.ts` 中 `getPiSupervisorConfigPath` 首行与 `packages/pi-tool-supervisor/src/index.ts` 中 `pi.on("tool_result")` 返回块字面文本。
   - 通过判据：两处目标字符串完全匹配下游幂等 `source.includes(...)` 条件，应用补丁结果与原文件逐字节一致。

## E2E

- **E2E Required:** `not_applicable`
- **Evidence publication:** `not_applicable`
- **Rationale（可核对依据）:**
  1. 本仓库 `pi-extensions` 是离线确定性测试的 Pi 扩展库单仓，不含任何独立 Web 前端、数据库、飞书机器人进程或可启动的本地业务服务栈（见仓库根 `AGENTS.md` 测试隔离规范：「Tests should be deterministic and must not require API keys, a live reviewer model, or a particular filesystem layout」及同仓既有扩展计划 `docs/plans/2026-08-18-001-feat-tool-supervisor-tool-lifecycle-plan.md`）。
  2. 本计划全部可观察行为（`R-1..R-10`）在仓内由 `tests/pi-tool-supervisor.test.ts` 驱动真实 `piSupervisorExtension(pi)` 事件总线（`before_agent_start` → `tool_call` → `ctx.ui.confirm` → `tool_result` → `agent_end`）及 `npm run check` 静态门禁做 100% 确定性实测覆盖。
  3. 真实飞书话题卡片渲染、仅发起人本人可点（防群友代点）与外层容器沙箱联合端到端验收，将在下游宿主仓第四刀升级锁定本包新提交后，通过真实飞书消息链路统一执行并发布验证报告。

### Planned Coverage（仓内替代验证映射）

| 需求 | 分支 | 仓内验证入口 | 判定材料与通过标准 |
|---|---|---|---|
| R-1 | `confirm` 允许 / 拒绝 / 中止 / `hasUI=false` | `tests/judgment.test.ts`、`tests/pi-tool-supervisor.test.ts` | 允许时工具执行且审计状态为 `confirm`；拒绝、中止或无 UI 时返回 `{ block: true }` 且审计状态为 `rejected` |
| R-2 | `mode="rpc"` 结构化确认头 vs `mode="tui"` 纯文本标题 | `tests/turn-context.test.ts`、`tests/pi-tool-supervisor.test.ts` | `rpc` 模式 `title` 以 `BRIDGE_PI_TOOL_CONFIRM_V1:` 开头且 JSON 字段完整；`tui` 模式不含该前缀 |
| R-3 | 内联与脚本文件混淆/动态执行前置硬拦截 | `tests/script-transparency.test.ts`、`tests/pi-tool-supervisor.test.ts` | 返回 `{ block: true }`，审查模型调用次数 `=== 0` 且 `ui.confirm` 调用次数 `=== 0` |
| R-4 | 宿主方括号上下文块与引用块剥离 | `tests/turn-context.test.ts`、`tests/pi-tool-supervisor.test.ts` | 送审 `<user-request>` / `user_request` 仅含末尾本人输入，不含头部引用块中的伪造指令 |
| R-5 | 工作区脚本提取与软链接越界阻断 | `tests/script-transparency.test.ts`、`tests/pi-tool-supervisor.test.ts` | `cwd` 内明文脚本进入送审载荷并标注 `newlyWrittenInTurn`；指向 `cwd` 外的软链脚本被硬拦截 |
| R-6 | 当轮外部不可信读取污点升级 | `tests/turn-context.test.ts`、`tests/pi-tool-supervisor.test.ts` | 当轮读过外部内容后，外部写操作即使模型返回 `passed` 也必须触发 `ui.confirm` |
| R-7 | 同轮同目标常规动作免重弹及四类失效边界 | `tests/turn-context.test.ts`、`tests/pi-tool-supervisor.test.ts` | 同轮同目标第二次 `routine` 调用 `ui.confirm` 不再增加；换目标、`destructive`、故障降级或下一轮重新触发 `ui.confirm` |
| R-8 | `failurePolicy` 超时/报错降级确认与直接拦截 | `tests/pi-tool-supervisor.test.ts` | 模拟超时/500/缺答案时，`"confirm"` 触发确认（无 UI 拦截），`"block"` 直接拦截，默认 `"fail-open"` 保持旧兼容 |
| R-9 | `BRIDGE_PI_EXTENSION_CONFIG_DIR` 与 `tool_result` `content` 保真 | `tests/judgment.test.ts`、`tests/pi-tool-supervisor.test.ts` | 环境变量生效定位配置路径；未改动 `content` 时 `tool_result` 返回值无 `content` 自有属性 |
| R-10 | 配置面板全字段覆盖、双语词条与无私有绑定门禁 | `tests/config-panel.test.ts`、根 `npm run check` | `npm run check` 全部子检查 0 错误退出 |

## Risks / Open Questions

- **既有用户升级平滑性（已闭环）**：未配置 `verdictAction`、`failurePolicy`、`enforceTaintConfirm` 的存量 `config.json` 继续保持 `verdictAction: "block"`、`failurePolicy: "fail-open"`、`enforceTaintConfirm: false`，不会让普通本地 TUI 代码风格审查用户突然弹出确认框。
- **正常多行内联 Python/Node 脚本误伤控制**：`inspectBashTransparency` 只拦截明确隐藏意图的解码执行（`base64`/`xxd`/`openssl` → 解释器）、动态求值（`eval` / `exec` / `new Function`）、转义命令头与变量拼接命令头；常规明文 `python3 -c "import json, sys; ..."` 算表与数据处理脚本不判定为混淆，交由审查规则与当轮原话正常判断。
- **无未决产品问题**：模块 D 全部交互边界已在 SSOT v1.4（`DEC-04`、`DEC-05`）冻结，可直接按本计划并行切片实施。

## Execution Summary

- Verification: passed (`npm --workspace packages/pi-tool-supervisor run check` 193/193 pass; `npm run check` 19 workspaces + all 6 static/release gates exit 0 under clean CI env; note: in shells carrying live personal provider API keys like `GEMINI_API_KEY`/`DEEPSEEK_API_KEY`, untouched `pi-models-discovery` tests intercept extra built-in provider refreshes unless run under clean CI env)
- Review: fixed (12/12 must_fix closed in local follow-up commit; no re-review required)
- E2E: not_applicable
- Delivery: committed locally on `feat/atlas-tool-supervisor` (not pushed)

## Sources

- Origin: `atlas_convergence_and_safety_ssot.md` (`v1.4`, 模块 D / `DEC-04` / `DEC-05` / `DEC-06` / `DEC-09`)
- Code:
  - `packages/pi-tool-supervisor/src/index.ts`
  - `packages/pi-tool-supervisor/src/review-utils.ts`
  - `packages/pi-tool-supervisor/src/judgment.ts`
  - `packages/pi-tool-supervisor/src/condition-utils.ts`
  - `packages/pi-tool-supervisor/src/config-panel.ts`
  - `packages/pi-tool-supervisor/src/fallback-renderer.ts`
  - `packages/pi-tool-supervisor/src/tool-display-bridge.ts`
  - `docs/plans/2026-08-18-001-feat-tool-supervisor-tool-lifecycle-plan.md`
