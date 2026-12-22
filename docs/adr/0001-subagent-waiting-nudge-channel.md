# 父端催办运行中子 Agent：sidecar 文件 + 子端 inbox

父端观测到子 Agent 连续等待（30/60 秒）时需要"催一下"它，但 Pi 没有向运行中子会话注入消息的公共 API：`pi-terminal-mux` 的 `sendCommand` 在 headless 模式直接返回，在 mux 模式下等价于向子 pane 打字，会与子端自身输入/工具使用竞争且没有投递确认；`subagent_resume` 会新起进程，与运行中的子会话冲突。因此决定由父端原子写 `${sessionFile}.nudge`（JSON：id、里程碑、正文、时间），由子端 `subagent-done` 在自主模式、空闲、无排队消息、未上报、未接管时读文件并以 `followUp` 用户消息注入一次后删除。

**考虑过的选项**：直接向 pane 打字（无确认、headless 不支持）；新起 resume 进程（与运行会话冲突、成本高）；只在父端反复提醒（与 90 秒唤醒父端重复，失去"先让子 Agent 自救"的作用）。

**后果**：新增一个跨包可选文件契约，兼容方向单调（旧父端不写、旧子端不读均无副作用）；sidecar 与 inbox 可整块移除而不影响其他机制；子端需要一次低频率轮询（仅在等待期运行）。

**补充（审查后）**：

- 定时器被挂起跨过 30/60 秒时，父端只发一条 90 秒唤醒，但会把被跳过的子端里程碑随动作携带并补写一次 sidecar——快进路径也要保留“先让子 Agent 自救”。正常节奏下 30/60 已触发，不补写、不重复。
- 子 Agent 收尾（`forgetRunningSubagent`）时删除未消费的 sidecar：否则“60 秒催办后一秒内自己上报完成”会留一个文件，`subagent_resume` 的下一次空闲会把它当成新提醒注入。删除是安全的，因为该文件只是可选提示，不是状态来源。
- 已知缺口：交互式子 Agent（`planner`、`interactive: true`、`auto-exit` 不为 `true` 的角色）不在本通道和压缩补偿范围内，压缩后静默停住时仍只能靠用户查看 pane。若要覆盖，需要先决定“用户接管后是否允许父端催促”，不在本次范围。
- 跨包顺序契约：本消费者要求 `pi-session-tools:squash-completed` 在当前轮 `agent_end` 之后到达（生产者在 `agent_settled` 发出）。若上游把 emit 前移，提醒会被静默丢弃且不重试；`test/squash-done-integration.test.ts` 用真实生产者锁定该顺序。

**补充（验收补齐）**：

- **真人接管走活动文件，不走父端猜测**：父端无法区分“子端在等模型”和“人已经在 pane 里”，所以由子端在活动快照里写 `hasUserTakeover`（只有非 `extension` 来源的 `input` 事件才置位，扩展注入的压缩提示与父端催促不算）。父端读到后清掉该子 Agent 的 `waitingWatchdog`、不再写 `.nudge`、不发 `subagent_waiting_blocked`，并删掉已写入但未消费的 sidecar；`markWaitingBlocked` 与 widget 的 `blocked` 标签同样跳过。选择活动文件而不是新开一条父端消息通道：快照已经是父端每个 tick 都读的单一真相，不会多一个可竞态的信号源。
- **显示开关不再连带关掉保护**：`status.enabled=false` 只能关掉 widget 状态标签与 `subagent_status` 里程碑播报；等待催办是保护，现在由 `shouldStartStatusRefresh` 单独判断“有没有需要盯的自主子 Agent”，所以关掉状态面板不会让 90 秒唤醒一起失效。
- **压缩补偿提醒保留完整结论**：正常长度（≤ `SQUASH_NUDGE_INLINE_MAX_CHARS` = 12000 字）的最后正常文本全文内联，事故现场 8851 字的回答不再被截到 2000 字只剩开头；超长时提醒只带约 2000 字节选 + 总字数 + 只读原文路径 `${sessionFile}.last-normal-text.md`，由子 Agent 用 `read` 按需取回。选择“提醒内联正常长度 + 超长按需读取”而不是“全都按需读取”：压缩后最需要的就是直接复用结论，多一次工具调用就多一次失败机会；而全文无上限内联会把提醒本身变成下一次压缩的导火索。文件每次写入覆盖、在 `session_start` / `session_shutdown` 删除，从不写 `.exit`，所以旧任务的结论不会串进新任务，也不会变成自动交付。
