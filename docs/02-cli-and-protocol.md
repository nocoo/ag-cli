# 02 · CLI 接口与交互协议

> 状态：`v0.3-locked`（2026-11-14 · 已锁定 NPM 包名 `@nocoo/ag` 与 CLI 命令 `ag-cli`）
> 索引：[docs/README.md](./README.md)
> 前置文档：[01-overview-and-architecture.md](./01-overview-and-architecture.md)
> 详细状态机制：[03-state-and-storage.md](./03-state-and-storage.md)

---

## 1. CLI 顶层概览

`ag-cli` 的子命令命名、分组及输出心智严格对齐 `hc --help`：

```text
ag-cli - dispatch tasks to local Antigravity conversations and collect results

Usage: ag-cli <command> [options]

Conversations
  run [template] <prompt>     Start (or --reuse) a conversation and wait (--bg: don't wait)
  ls                          List active conversations (--all: include killed/unmanaged)
  get [c]                     Show observed state, status, tokens, and artifacts
  read [c]                    Print the latest reply and artifacts (--steps: show trace)
  kill <c>                    Cancel a running turn or mark conversation terminated
  rm <c>                      Remove a conversation from ag-cli registry (--purge-brain / --delete)
  archive <c>                 Archive or --unarchive a conversation via ConversationService
  label <c> <k=v...>          Set or clear labels (key= removes)
  search <query>              Full-text search conversations via native FTS5 index

Talk & Wait
  send <c> <text>             Send a message to a conversation (--wait: wait for turn completion)
  interrupt <c>               Cancel the currently running turn in a conversation
  wait [c]                    Wait until done, blocked, or error (--children: any|all)

More
  models                      List available Antigravity models and quota
  projects                    List registered Antigravity projects
  templates                   List templates (~/.config/ag-cli/templates)
  events                      Follow state and step changes live (JSON Lines when piped)
  status                      Inspect Antigravity daemon, database, and agentapi health
  update                      Check or install @nocoo/ag updates from npm
  schema                      Print the CLI/API JSON Schema

Run ag-cli --version for the installed version, or ag-cli --skill for the embedded manual.

<c> is a target like c7, a name (clip-worker), a UUID prefix, or a full UUID.
Piped output is JSON except `run` (text status/summary) and `read` (Markdown reply).
Use `ag-cli <command> --help` for exact arguments.
Agent? Run: ag-cli --skill
```

### 1.1 输出模式契约（TTY vs Piped vs `--json`）

| 命令 | TTY 终端直接运行 | 管道输出（Piped） | 显式传入 `--json` |
| --- | --- | --- | --- |
| `ag-cli run` | 等待时实时进度；结束输出摘要文本 | 同步时输出最终结果文本；`--bg` 时输出单行摘要 | 始终输出完整 JSON 对象 |
| `ag-cli read` | 格式化输出 Markdown 回复与 Artifacts 路径 | 仅输出纯净回复正文（方便重定向到文件或管道） | 输出包含 `reply`、`artifacts`、`steps`、`telemetry` 的完整 JSON |
| `ag-cli ls` / `ag-cli get` / `ag-cli search` / `ag-cli archive` / `ag-cli status` / `ag-cli models` / `ag-cli projects` / `ag-cli templates` / `ag-cli send` / `ag-cli wait` / `ag-cli update` | 人类可读的紧凑表格或键值摘要 | **自动切换为 JSON**（对齐 `hc` 设计） | 始终输出 JSON |
| `ag-cli events` | 人类可读的事件时间线 | 逐行输出 JSON Lines（NDJSON） | 逐行输出 JSON Lines（NDJSON） |

### 1.2 NPM 包名与 CLI 命令名实测及决议（D2）

在锁定包名与二进制命令名前，通过官方 NPM 注册表（`https://registry.npmjs.org/`）及本机 `PATH` 进行了实测排查：

| 候选名称 | NPM 注册表状态 | 本机 `PATH` 占用 | 说明 |
| --- | --- | --- | --- |
| `@nocoo/ag` | **可用（HTTP 404）** | 无冲突（CLI 命令仍为 `ag-cli`） | 归属 `@nocoo` scope，规避 npm 无 scope 相似名拦截，命令名保持 `ag-cli` |
| `ag-cli` | **`GET` HTTP 404，`PUT` 发布被拒（HTTP 403）** | 无冲突 | npm 无 scope 相似名规则拦截：与已存在的 `agcli` 过于相似 |
| `nullg` | **`GET` HTTP 404，`PUT` 发布被拒（HTTP 403）** | 无冲突 | npm 无 scope 相似名规则拦截：与已存在的 `bull` 过于相似（形似/编辑距离拦截） |
| `tg` | **已被占用（HTTP 200）** | 无冲突 | NPM 包名已被第三方占坑 |
| `antigravity-cli` | **已被占用（HTTP 200）** | — | NPM 包名已被占用 |

**已锁定决议（D2）**：
- **NPM 包名**：锁定为 **`@nocoo/ag`**（`package.json` `"name": "@nocoo/ag"`，`"publishConfig": { "access": "public" }`）。
- **CLI 命令入口**：在 `package.json` `"bin"` 暴露主命令 **`"ag-cli": "dist/index.js"`**；单二进制构建默认输出 `dist/ag-cli`。

---

## 2. 寻址协议（Target Resolution `<c>`）

任何接受 `<c>`（Conversation Target）参数的命令按以下**严格优先级**解析目标：

1. **精确别名（`name`）**：在 `state.db` 活跃会话（或开启 `--all` 时含已归档）中匹配唯一 `name`（校验规则与 `hc` 一致：`^[a-z0-9][a-z0-9_-]{0,31}$`）。
2. **本地短 ID（`cN`）**：如 `c1`、`c7`、`c42`（匹配 `^c[0-9]+$`），对应 `state.db` 自增主键。
3. **UUID 唯一前缀**：长度 `>= 4` 的十六进制前缀（如 `990014f6`），同时扫描 `state.db` 与 `conversation_summaries.db`；若匹配多条则报错 `ambiguous_target` 并列出候选 ID 与标题，绝不猜测。
4. **完整 36 位 UUID**：直接匹配精确 `conversation_id`（即使该会话最初不是由 `ag-cli` 创建，只要存在于 Antigravity 数据库或 `/brain/` 目录中即可接管交互）。

### 默认目标推导
- 当从 Antigravity 会话内部 shell 调用（存在环境变量 `ANTIGRAVITY_CONVERSATION_ID`）且省略 `[c]` 时：
  - `ag-cli get`、`ag-cli read` 默认指向当前自身会话；
  - `ag-cli wait --children <any|all>` 默认等待当前会话派生的所有子会话。
- 在外部终端调用且省略 `[c]` 时：若未指定 `--children` 或目标，报错 `missing_target`（退出码 `2`）。

---

## 3. 逐命令详细规范

### 3.1 `ag-cli run` — 创建或复用会话并派发任务

```text
Usage: ag-cli run [OPTIONS] [TEMPLATE_OR_PROMPT] [PROMPT]
```

**参数解析逻辑**：
- 仅传入 1 个位置参数时，视为 `<PROMPT>`。
- 传入 2 个位置参数且第 1 个匹配 `~/.config/ag-cli/templates/<name>.md` 时，第 1 个为 `<TEMPLATE>`，第 2 个为 `<PROMPT>`；否则报 `template_not_found`。

**选项清单**：

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--bg` | boolean | `false` | 派发后立即返回，打印短 ID 与 UUID（同 `hc run --bg`）。默认同步等待首轮结束 |
| `--name <NAME>` | string | 无 | 分配人类可读唯一名称（如 `deps-clip`）。默认若同名活跃会话已存在则报错 `name_conflict` |
| `--reuse` | boolean | `false` | 必须与 `--name` 联用：若同名且未终止（`killed = 0`）的会话已存在，**直接复用**该会话并通过 `send-message` 派发本轮任务（彻底替代手工查 SQL）；若不存在则新建并绑定该名称 |
| `--cwd <DIR>` | path | 当前工作目录 | 目标工作目录；未传 `--project` 时自动匹配 Antigravity 中绑定该路径的唯一项目并注入 `ANTIGRAVITY_PROJECT_ID`（若多个项目共用同一目录，报 `ambiguous_target` 并列出候选 ID 与名称），同时在首条消息上下文标注工作路径 |
| `--project <ID\|NAME>` | string | 无 | 显式绑定目标 Antigravity 项目（支持精确 UUID 或精确项目名），优先级高于模板 `project` 与 `--cwd` 自动匹配。完整解析顺序：`--project` > 模板 `project` > `--cwd` 唯一匹配 > 仅当未显式指定 `--project` 与 `--cwd` 时回退环境变量 `ANTIGRAVITY_PROJECT_ID` |
| `--model <MODEL>` | string | `flash` | 模型档位或精确 ID，如 `flash`、`flash_lite`、`pro`、`gemini-4-neon-medium` |
| `--profile <PROFILE>` | string | 无 | 透传给 `agentapi new-conversation --profile` |
| `--title <TITLE>` | string | 自动生成 | 在 Antigravity 侧边栏显示的会话标题（未传时优先取 `--name`，否则截断 prompt 前 40 字符） |
| `--label <K=V>` | string[] | `[]` | 可重复传参，为会话打标签（如 `--label task=deps-fix --label repo=clip`） |
| `--parent <C>` | string | 自动探测 | 显式指定父会话（未传时若检测到 `$ANTIGRAVITY_CONVERSATION_ID` 或 `$HC_TERMINAL_ID` 则自动记录） |
| `--no-parent` | boolean | `false` | 不绑定任何父子关系 |
| `--no-notify` | boolean | `false` | 不在消息尾部注入 `<ag-cli ... reach="...">` 回调信封 |
| `--raw` | boolean | `false` | 保持 prompt 原文一字不改，不注入 `<ag-cli>` 信封和工作区声明 |
| `--timeout <SEC>` | integer | `180` | 同步模式（无 `--bg`）等待超时时间（秒）。超时后会话继续运行，返回退出码 `124` |
| `--json` | boolean | 自动 | 强制输出 JSON |

**`ag-cli run --bg --json` 返回示例**：

```json
{
  "shortId": "c12",
  "conversationId": "990014f6-f6d1-4567-adcf-6182cead394c",
  "name": "deps-clip",
  "title": "deps-clip",
  "reused": false,
  "model": "gemini-4-neon-medium",
  "projectId": "e80ab9ca-b14a-4dc9-9c0c-e6a931f333e4",
  "cwd": "/Users/nocoo/workspace/personal/clip",
  "watermarkStep": 0,
  "status": "working"
}
```

**`ag-cli run` 同步模式超时行为**：
- 超过 `--timeout` 秒未完成时，输出提示 `[ag-cli] still working as c12 (deps-clip, 990014f6-...)` 并以退出码 `124` 退出；Antigravity 会话在后台保持运行，后续可用 `ag-cli wait c12` 继续等待。

---

### 3.2 `ag-cli send` — 向已有会话发送指令

```text
Usage: ag-cli send [OPTIONS] <C> <TEXT>
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--if <STATUS>` | enum (`idle` \| `done` \| `working`) | 前置状态断言；不满足则拒绝发送并返回退出码 `3`（防并发踩踏） |
| `--force` | boolean | 允许向当前处于 `blocked`（等待人工确认/回答问题）状态的会话发送消息 |
| `--wait` | boolean | 发送后同步阻塞等待本轮执行完成（等价于发送后立即执行 `ag-cli wait <C>`） |
| `--timeout <SEC>` | integer | 配合 `--wait` 使用，默认 `180` 秒 |
| `--title <TITLE>` | string | 透传 `agentapi send-message --title`（与 `--as-user` 互斥） |
| `--as-user` | boolean | 透传 `agentapi send-message --as-user`（仅 sidecar / 定时任务可用；以用户身份投递消息） |
| `--model <MODEL>` | string | 配合 `--as-user` 使用，透传 `agentapi send-message --model` 指定续聊模型 |
| `--no-notify` / `--raw` | boolean | 同 `ag-cli run` |
| `--json` | boolean | 输出发送回执 JSON（含更新后的 `watermarkStep`） |

**安全保护规则**：
- 若目标会话当前处于 `blocked` 且未传 `--force`，`ag-cli send` 拒绝投递并返回错误码 `blocked_conversation`（提示先 `ag-cli read` 查看问题或审批）。
- 若目标会话当前处于 `working` 且未显式传 `--if working` 或 `--force`，默认仍允许排队发送（Antigravity 原生支持 queued user input），但在返回 JSON 中显式标记 `"queued": true`。

发送到已有会话时，明确拒绝会恢复之前的等待起点。如果回执中断或内容矛盾，命令会报错并保留本轮等待起点。请先检查会话，确认未送达再重发。

回执缺少步号时，`send --wait`、`run --reuse` 和后续 `wait` 会核对日志中的入站指令。若回复时间明确早于指令，继续等待。无法确认时，等待超时返回 124，回复预览为空。即使回执含步号，`wait` 也会隐藏时间明确早于该步指令的预览。请等待发送命令返回后再单独运行 `wait`。同一秒内重复发送相同正文可能无法区分。

---

### 3.3 `ag-cli wait` — 事件驱动等待会话完成

```text
Usage: ag-cli wait [OPTIONS] [C]
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `--children <MODE>` | enum (`any` \| `all`) | 等待当前 caller（或 `<C>`）名下所有活跃子会话。<br>`any`：任一子会话到达 `done`/`blocked`/`error` 或当前 caller 收到入站新消息即返回。<br>`all`：直到所有子会话均脱离 `working` 状态才返回 |
| `--timeout <SEC>` | integer | 超时秒数，默认 `180`（`0` 表示无限等待）。超时返回退出码 `124` |
| `--json` | boolean | 输出结构化等待结果 |

**`ag-cli wait --json` 返回结构**：

```json
{
  "reason": "done",
  "target": {
    "shortId": "c12",
    "conversationId": "990014f6-f6d1-4567-adcf-6182cead394c",
    "name": "deps-clip",
    "status": "done",
    "turn": 2,
    "stepCount": 64
  },
  "durationMs": 48210,
  "latestReplyPreview": "已完成 @biomejs/biome 与 hono 升级并合并 PR #238..."
}
```

`reason` 枚举严格限定为以下 5 种：
- `done`：目标完成本轮（已越过投递水位线且尾部为稳定态 `PLANNER_RESPONSE`）
- `blocked`：目标遇到审批请求或调用 `ask_question`，需人工或调用方介入
- `error`：目标步进发生错误或被外部终止（`killed = 1` / `ERROR`）
- `message`：在等待子会话期间，caller 自己收到了入站消息（对齐 `hc wait --children any`）
- `timeout`：达到 `--timeout` 上限（退出码 `124`）

---

### 3.4 `ag-cli read` — 读取结构化回复、步骤轨迹与产物

```text
Usage: ag-cli read [OPTIONS] [C]
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--turns <N>` | integer | `1` | 读取最近 `N` 轮对话的最终回复 |
| `--steps` | boolean | `false` | 展开显示步骤流水（含 `[think]`、`[tool]`、`[system]`、`[reply]`、`[error]`、`[checkpoint]`、`[media]`） |
| `--lines <N>` | integer | `50` | 配合 `--steps` 使用，限制最近输出条数 |
| `--full` | boolean | `false` | 自动关联读取 `transcript_full.jsonl`，恢复在 `transcript.jsonl` 中被 `truncated_fields` 截断的长文本 |
| `--artifact <NAME>` | string | 无 | 直接读取 `~/.gemini/antigravity/brain/<conv_id>/<NAME>` 文件正文 |
| `--json` | boolean | 自动 | 输出完整 JSON（含 `model`, `turns[]`, `artifacts[]`, `telemetry`） |

**`ag-cli read <c>` 默认人类可读输出示例**：

```markdown
# c12 (deps-clip) · Turn 2 · done

已完成 `nocoo/clip` 的依赖批量升级并合并 PR #238。

---
Artifacts (1):
- deps_fix_report_20261114.md  (/Users/nocoo/.gemini/antigravity/brain/990014f6-.../deps_fix_report_20261114.md)
```

**`ag-cli read <c> --json` 输出 Schema 核心字段**：

```json
{
  "shortId": "c12",
  "conversationId": "990014f6-f6d1-4567-adcf-6182cead394c",
  "name": "deps-clip",
  "model": "gemini-4-neon-high",
  "status": "done",
  "turn": 2,
  "reply": "已完成 `nocoo/clip` 的依赖批量升级...",
  "artifacts": [
    {
      "name": "deps_fix_report_20261114.md",
      "path": "/Users/nocoo/.gemini/antigravity/brain/990014f6-f6d1-4567-adcf-6182cead394c/deps_fix_report_20261114.md",
      "bytes": 4820,
      "modifiedAt": "2026-11-14T02:27:38Z"
    }
  ],
  "telemetry": {
    "inputTokens": 18420,
    "cacheReadTokens": 142500,
    "outputTokens": 2310,
    "stepCount": 64
  }
}
```

---

### 3.5 `ag-cli ls` / `ag-cli get` / `ag-cli label` / `ag-cli kill` / `ag-cli rm` / `ag-cli interrupt`

- **`ag-cli ls [OPTIONS]`**：
  - 默认展示所有由 `ag-cli` 管理或活跃中的未归档会话（`--all` 展示 Antigravity 库中所有历史与非托管会话；`--managed` 仅看 `ag-cli` 托管会话；`--include-archived` 包含已归档会话）。
  - 支持 `--label <K=V>`（可多次叠加 AND 过滤）、`--children`（仅看当前 caller 子会话）、`--status <idle|working|done|blocked|error>`、`--project <ID|NAME>`（按项目精确过滤）、`--source <app|cli>`（按来源过滤）及 `--limit <N>`（限制最多返回条数）。
  - 支持跨 `app_data_dir` 观测（自动读取 `antigravity-cli` 来源的 `transcript.jsonl`），并从只读 `annotations/<id>.pbtxt` 识别 `archived` 状态。
  - TTY 表格列：`SHORT` | `NAME` | `STATUS` | `TURN` | `STEPS` | `TITLE` | `PROJECT/CWD` | `UPDATED`。
- **`ag-cli get [C]`**：
  - 展示单条会话完整观测快照（ID、别名、标题、实际模型 `model`（取自最新 `PLANNER_RESPONSE.model`，回退受管 `model`）、推导状态、父会话、Labels、Token 累加、Watermark、Artifact 列表（自动排除 `*.metadata.json` 伴生元数据）、未自愈的 `latestError`）。
- **`ag-cli search <QUERY> [OPTIONS]`**：
  - 只读查询 `conversation_summaries.db` 原生 `conversations_fts` FTS5 索引（默认安全转义连字符等特殊字符，`--raw` 透传原生 FTS5 表达式；支持 `--limit <N>`、`--include-archived`、`--json`），按 `bm25` 相关性排序并按会话去重返回摘要片段。
- **`ag-cli archive <C> [--unarchive] [--json]`**：
  - 通过本地 `product.v1.ConversationService/UpdateConversation` 将会话标记为归档或取消归档（使用 `x-antigravity-csrf-token`）。
- **`ag-cli label <C> <K=V>...`**：
  - 写入或删除（`key=`）`state.db` 中的标签，支持同名覆盖。
- **`ag-cli interrupt <C>`**：
  - 向本地 `language_server` 调用 `CancelCascadeInvocation` RPC（传 `{ cascadeId }`）中断当前正在进行的 turn（保留会话上下文，使状态退回可继续交互态）；若 RPC 不可用，返回明确错误提示，不假装成功。
- **`ag-cli kill <C>`**：
  - 先尝试 `CancelCascadeInvocation` 停止运行中步骤，然后在 `state.db` 标记该会话 `terminated = 1`（使其脱离默认 `ag-cli ls` 与 `--reuse` 池）。
- **`ag-cli rm <C> [--purge-brain] [--delete]`**：
  - 允许解析已被 `ag-cli kill` 标记为 `terminated` 的别名，保证 `ag-cli kill <name> && ag-cli rm <name>` 闭环可用。
  - 从 `ag-cli` 本地 `state.db` 移除记录并释放 `name` 别名；**默认绝对不删除** `~/.gemini/antigravity/brain/<conv_id>` 与原生数据。传入 `--purge-brain` 时清理对应的 Artifact 目录；传入 `--delete` 时调用 `product.v1.ConversationService/DeleteConversation` 永久删除 Antigravity 原生会话（并同步清理本地注册记录，非托管会话也可通过 `--delete` 删除）。

---

### 3.6 `ag-cli events` / `ag-cli models` / `ag-cli projects` / `ag-cli templates` / `ag-cli status` / `ag-cli update` / `ag-cli schema` / `ag-cli --version` / `ag-cli --skill`

- **`ag-cli events [OPTIONS]`**：
  - 过滤参数：`--target <C>`、`--children-of <C>`、`--label <K=V>`。
  - 持续输出事件流（Piped / `--json` 下为 NDJSON）：`created`、`status`、`step`、`turn`、`artifact`、`heartbeat`（每 15s）。
- **`ag-cli models [--json]`**：
  - 连接本机 `language_server` daemon，调用 `GetUserStatus` 解析可用模型目录与实时配额（`id`、`label`、`remainingFraction`、`resetTime`）。
- **`ag-cli projects [--json]`**：
  - 连接本机 `language_server` daemon，调用 `ListProjects` 与 `ReadProject({ id })` 列出当前注册的 Antigravity 项目（输出字段 `id`、`name`、`folderUris`），便于在共用目录的多项目场景中查询 `--project` 目标。
- **`ag-cli templates`**：
  - 扫描 `~/.config/ag-cli/templates/*.md`，支持 YAML frontmatter 字段 `name`、`description`、`model`、`profile`、`cwd`、`project`、`notify`、`raw`、`timeout`，输出模板列表与默认配置。
- **`ag-cli status`**（别名 `ag-cli doctor`）：
  - 检查：① `~/.gemini/antigravity/daemon/hub_*.json` 是否存在且 PID 存活、`/healthz` 是否可达；② `conversation_summaries.db` 是否可读；③ `~/.gemini/antigravity/bin/agentapi` 是否存在可执行；④ `state.db` 状态。
- **`ag-cli update [--check] [--version <VER>] [--registry <URL>] [--force] [--json]`**：
  - 调用 `npm view @nocoo/ag@<spec> version` 查询目标版本（默认 `latest`；若指定 `--registry` 或环境中存在 `NPM_CONFIG_REGISTRY`/`npm_config_registry`，按显式指定源查询；默认附带 `--prefer-online` 避免读取过期缓存）。
  - 传入 `--check` 或当前版本已是最新（未传 `--force`）时仅返回对比结果（`package`、`currentVersion`、`latestVersion`、`updateAvailable`、`updated: false`、`registry`）；需要升级或传入 `--force` 时执行 `npm install -g @nocoo/ag@<latestVersion>`。
- **`ag-cli --version`**（别名 `-v`、`-V`、`version`）：
  - 打印当前已安装 `package.json` 的版本号。
- **`ag-cli schema`**：
  - 输出全量命令参数与 JSON 返回结构的 JSON Schema / OpenRPC 描述文档，方便外部工具自动生成客户端绑定。
- **`ag-cli --skill`**：
  - 向 stdout 打印精炼自包含的 Agent 操作手册（详见 [04-skill-and-workflows.md](./04-skill-and-workflows.md)）。

---

## 4. 跨 Agent 协同信封协议（`<ag-cli>` Envelope）

参考 `hc` 的 `<hc from="..." reach="...">` 机制，`ag-cli` 在 `ag-cli run` 与 `ag-cli send` 派发任务时（除非指定 `--no-notify` 或 `--raw`），自动探测调用者上下文并在消息头部/尾部注入轻量协同信封：

### 4.1 场景 A：Antigravity 会话 → Antigravity 会话（同构调用）
当环境变量存在 `ANTIGRAVITY_CONVERSATION_ID`（如 `a464a19f-...`）时，注入：

```text
<ag-cli from="c3 a464a19f" cwd="/Users/nocoo/workspace/personal/clip" reach="ag-cli send c3 \"<summary or artifact path>\" when done or blocked">
请升级 @biomejs/biome 并创建 PR。
</ag-cli>
```

### 4.2 场景 B：`hc` 终端里的 Bot（如 `pi` / Claude Code） → Antigravity 会话（异构跨界调用）
当外部无 `ANTIGRAVITY_CONVERSATION_ID` 但检测到 `$HC_TERMINAL_ID`（如 `t7`）时，自动生成跨界回调指令：

```text
<ag-cli from="hc:t7" cwd="/Users/nocoo/workspace/personal/clip" reach="hc send t7 \"<summary or artifact path>\" when done or blocked">
请在浏览器验收 localhost:3000 登录流并将截图路径回传。
</ag-cli>
```

这样被调用的 Antigravity 会话完成后，只需执行信封中给定的 `reach` 命令，即可把最终结果和 Artifact 路径精确送回 `hc` 终端里的 `pi` 或另一个 Antigravity 会话，实现完全异步、零轮询的网格协同。

---

## 5. 错误结构与退出码契约

在 `--json` 或管道模式下，所有错误均以标准 JSON 格式输出到 `stderr`：

```json
{
  "error": {
    "kind": "precondition_failed",
    "message": "conversation c12 (deps-clip) is currently working, expected idle",
    "hint": "Run `ag-cli wait c12` first or omit `--if idle` to queue the message."
  }
}
```

| 退出码 | 错误类别 (`kind`) | 触发条件 |
| --- | --- | --- |
| `0` | — | 成功完成 |
| `1` | `runtime_error` / `not_found` / `ambiguous_target` / `name_conflict` / `blocked_conversation` | 目标不存在、名称冲突、会话处于 `blocked` 未传 `--force` 等 |
| `2` | `invalid_usage` | 非法命令行参数、非法别名格式、缺少必填目标 |
| `3` | `precondition_failed` | `--if <status>` 状态断言不满足 |
| `4` | `daemon_unavailable` | 未找到存活的 `language_server` daemon 或 `agentapi` 不可用 |
| `124` | `timeout` | `ag-cli run`（同步）或 `ag-cli wait` 到达 `--timeout` 超时（目标仍在后台运行） |
