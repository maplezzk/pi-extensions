# pi-interactive-subagents

为 [pi](https://github.com/badlogic/pi-mono) 提供异步交互式子 agent —— 在终端复用器分屏中启动、编排和管理子会话。**完全非阻塞**：子 agent 在后台运行时，主 agent 可继续工作。

> **Fork 说明：** 本包 fork 自 [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents)（MIT 协议）。设计与实现的版权归原作者 **HazAT** 所有。本 fork 的变更：monorepo 集成与 scoped npm 发布。完整文档见 [README.md](./README.md)。

## 工作原理

调用 `subagent()` 后**立即返回**，子 agent 在自己的终端分屏中运行。输入框上方的实时 widget 展示所有运行中的 agent 及其状态（`starting`、`active`、`waiting`、`stalled`、`running`）。子 agent 完成后，结果以异步通知形式**回流**到主会话，触发新一轮处理。完成提醒仅在模型正常停止后注入；用户手动终止或提供方异常不会触发。

spawn 与 resume 会传入已解析的实际模式 `PI_SUBAGENT_INTERACTIVE=1|0`；子扩展必须使用该显式值，不能从 `PI_SUBAGENT_AUTO_EXIT` 猜测。未传 `agent`、也没有对应 agent 定义时，普通 `subagent({ name, task })` 调用默认按自主模式运行；交互模式需要显式 `interactive` 参数或用户驱动的 agent 角色。收到 `pi-session-tools:squash-completed` 的成功 `next-user` 压缩事件时，只有自主子 agent（`0`）最多补偿一次延迟完成提醒。禁用提醒、人工接管、中断、新活动、过期 session/leaf 事件和已上报完成都会抑制提醒；`auto` 压缩和交互子 agent 不会收到此补偿。

由编排器启动的 agent 不出现在这个 widget 里：通过 `__pi_subagents` 桥并带上 `hiddenFromWidget: true` 启动的子 agent（目前是 `pi-dynamic-workflows` 的每个 `agent()`）会被排除，因为这些 agent 已由 Workflow 面板展示。隐藏只影响展示，子 agent 仍在运行集合中，监听、状态判定、中断和结果回流都照常工作。如果本次运行只有 workflow 子 agent，就完全不显示 Subagents widget。

### 父端等待催办

`waiting` 不会被判成 `stalled`（快照健康，只是模型停了、在等输入），所以“压缩后停在那里”无法靠 stalled/recovered 发现。父端对每个仍在 `waiting` 的 Pi 子 agent 单独计时，并按里程碑升级：30 秒写一次 `${sessionFile}.nudge` 催子 agent 上报结果或阻塞原因，60 秒再催一次（后写的替换前一个），90 秒向父会话排队一条 `subagent_waiting_blocked` 跟随消息（不打断正在进行的轮次）并把 widget 标成 `blocked`。子端只在自主模式、空闲、无排队消息、未上报完成、未被接管时，以 2 秒间隔轮询并消费该文件（`PI_SUBAGENT_NUDGE_INBOX_INTERVAL_MS` 可调），注入一条 `followUp` 用户消息后删除文件。活动 `sequence`/`phase` 变化或新的 `waitingSince` 会清零重新计时并清掉 `blocked` 标签；已完成、交互式、Claude 子进程和无 session 文件的子 agent 不参与。

**显示和保护解耦。** 该监督是保护而不是展示：`status.enabled` 为 `false` 只关掉 widget 右侧状态标签和 `subagent_status` 的 stalled/recovered 播报，等待催办对自主子 agent 照常运行，关掉状态面板不会连带关掉 90 秒唤醒。

**真人在 pane 里输入就由人接管。** 子端收到真实人工输入（`interactive`/`rpc`，扩展注入的压缩提示和父端催促不算）时，在活动快照里写入 `hasUserTakeover`；父端看到后立即退出该子 agent 的等待计时：不再写催促、不发 `subagent_waiting_blocked`、清掉尚未消费的 `.nudge` 文件，也不再显示 `blocked` 标签。扩展输入绝不能被当成人工接管。

**压缩补偿提醒保留结论。** 成功的 `next-user` 压缩提醒会带上最后一次正常 stop 的 assistant 文本，让压缩后的子 agent 确认结果而不是重跑任务：12,000 字以内全文内联（事故现场的回答是 8851 字，截断到前 2000 字等于丢掉大半结论）；超过就缩为约 2000 字节选，完整原文写到子会话旁的 `${sessionFile}.last-normal-text.md`，供子 agent 用 `read` 工具按需读取。该文件每次写入覆盖、在 `session_start`/`session_shutdown` 时删除；提醒本身从不写 `.exit`、也不会替子 agent 上报完成。

这条排除留了一个已知缺口：交互式子 agent（`planner`、`interactive: true`，或 `auto-exit` 不为 `true` 的角色）既收不到压缩补偿提醒，也不在等待催办范围内，压缩后安静停住时只能靠用户自己去看它的 pane。端到端受保护的只有裸 spawn 和自主角色。

```typescript
subagent({ name: "Scout: Auth", agent: "scout", task: "分析 auth 模块" });
subagent({ name: "Scout: DB", agent: "scout", task: "梳理数据库 schema" });
// 两者立即返回，结果各自独立回流
```

## 安装

```bash
pi install npm:@maplezzk/pi-interactive-subagents
```

支持的终端复用器：[cmux](https://github.com/manaflow-ai/cmux)、[tmux](https://github.com/tmux/tmux)、[zellij](https://zellij.dev)、[WezTerm](https://wezfurlong.org/wezterm/)、[herdr](https://herdr.dev)、[Otty](https://otty.sh)、[Orca](https://orca.dev)。

在其中启动 pi：

```bash
cmux pi
# 或
tmux new -A -s pi 'pi'
# 或
zellij --session pi   # 然后运行 pi
```

可选：设置 `PI_SUBAGENT_MUX=muxy|cmux|tmux|zellij|wezterm|herdr|otty|orca` 强制指定后端。Herdr 默认保持原有分屏布局；设置 `PI_SUBAGENT_HERDR_MODE=tab` 后每个 subagent 创建独立后台 Tab，设置为 `split` 可显式选择分屏模式。

也可以在 Pi 内通过 `/config:subagent` 配置：不带参数打开选择菜单，或直接运行
`/config:subagent auto|muxy|cmux|tmux|zellij|wezterm|herdr [split|tab]|otty|orca`。例如 `/config:subagent herdr tab` 会同时持久化 Herdr 后端与 Tab 模式。选择会保存到 Pi 的用户扩展配置目录；显式设置的 `PI_TERMINAL_MUX` / `PI_SUBAGENT_MUX` 与 `PI_SUBAGENT_HERDR_MODE` 优先级更高。`/subagent-config` 和 `/pi-subagent-config` 仍作为兼容别名保留。

## 主要能力

- **4 个主会话工具 + 2 个命令**：`subagent`、`subagent_interrupt`、`subagents_list`、`subagent_resume`；命令 `/plan`、`/subagent`
- **内置 agent**：planner、scout、worker、reviewer、visual-tester
- **`/plan` 工作流**：调研 → 规划 → 确认 → 执行 → 审查 的完整流水线
- **caller_ping**：子 agent 向父 agent 求助的机制
- **自定义 agent**：在 `.pi/agents/` 或 `~/.pi/agent/agents/` 放置 `.md` 定义文件

完整的参数、frontmatter 字段、工具访问控制、Role Folders 等说明见 [README.md](./README.md)。

## 配置

持久化的 Herdr 模式、子 agent 创建策略和子 agent 扩展列表读取自用户扩展配置 `~/.pi/agent/extensions/pi-interactive-subagents/config.json`（遵循 `PI_CODING_AGENT_DIR`）。状态面板的 `status.enabled` 读取已安装包目录的 `config.json`，不存在时回退到 `config.json.example`。`config.json.example` 仅用于说明字段；向用户配置添加 `allowSubagentSpawning` 和 `subagentExtensions` 时不要覆盖已有的 mux 设置：

```json
{
  "herdrMode": "split",
  "allowSubagentSpawning": false,
  "subagentExtensions": [],
  "status": {
    "enabled": true
  }
}
```

`herdrMode` 支持 `split`（默认，兼容原有分屏布局）和 `tab`（每个 subagent 独立后台 Tab）。`allowSubagentSpawning` 是全局开关，控制子 agent 是否可以创建或管理其他 subagent，默认值为 `false`；设置为 `true` 后，子 agent 才会获得这些生命周期工具。`subagentExtensions` 是可选的内置扩展标识和文件路径列表；子 agent 不再自动发现项目级和全局扩展，只加载列表中的扩展，`subagent-done.ts` 始终加载。路径可以是绝对路径、`~/` 路径，或相对于 `PI_CODING_AGENT_DIR` 的路径。`/config:subagent herdr split|tab` 会更新 Herdr 字段。

现在也可以直接在输入框使用斜杠命令配置扩展：`/config:subagent extensions` 会先列出 Pi 内置扩展，再列出项目级和全局扩展，可逐项切换。内置的 `subagent-done.ts` 会显示为必选项，始终加载且不能取消。已卸载的插件会显示为缺失并被跳过；保存候选列表时会清理这些残留路径。也可以选择“手动输入路径或内置扩展名”，每行填写一项。直接配置仍然支持 `/config:subagent extensions path-a.ts,path-b.ts`，清空可使用 `/config:subagent extensions clear`。另提供 `/config:subagent-extensions`（别名 `/subagent-extensions`），用法相同。修改会在下一个子会话启动时生效。

要让子会话加载 codemode，同时保留扩展隔离，勾选 `builtin:codemode` 并保存即可。列表还提供 `builtin:tool-search`、`builtin:mcp` 和 `builtin:llama.cpp`，默认都不勾选。内置标识可与文件路径混用，例如 `"subagentExtensions": ["builtin:codemode", "~/extensions/example.ts"]`。带参数的命令会**替换整个列表**。新建和恢复的 Pi 子会话（包括使用 subagent 后端的 Workflow）都会通过 `--extension` 将标识原样传给 Pi，请使用支持相应标识的 Pi 版本。加载扩展不会覆盖工具选择：还需在子会话的 `defaultTools` 中启用 codemode（例如 `["+codemode"]`），有显式工具白名单时则需把 `codemode` 加入白名单。

## 致谢

- 原作者 **HazAT** 的设计与实现（[原始仓库](https://github.com/HazAT/pi-interactive-subagents)）
- 子 agent 状态监督与 turn 级中断功能受 [RepoPrompt](https://repoprompt.com/) 启发

## 许可证

MIT


## 与命名插件组合

子代理插件不依赖 `pi-naming`。终端创建时在支持的范围内设置初始 surface 名称；不安排延迟覆盖标题，也不因 `/plan` 修改父终端名称。子代理身份与活动状态仍在 widget 中显示。

每次启动（Pi 或 Claude）以及 Pi 恢复时，通过 `pi-terminal-mux` 写入新的 `PI_TERMINAL_RENAME_CONTEXT` 归属信息，覆盖继承值。配合命名插件时，只允许更新子代理明确拥有的终端目标，不修改共享 workspace。共享或无法确认独占的 window/tab 保持不变。

如需在 Pi 子代理中使用自动标题或 `/rename`，将已安装的 `pi-naming` 入口显式加入 `subagentExtensions`。仅在父会话安装两个包不会开启隔离子会话的扩展。naming 通过相同的 mux 协议协作，不导入本包。

发布时 terminal-mux 依赖版本必须包含归属 API。
