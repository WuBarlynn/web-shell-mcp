# Web Shell MCP 开发总结

- 版本：**v0.6.5**（2026-12-24）
- 仓库：`WuBarlynn/web-shell-mcp`，分支 `main`
- 发布：[v0.6.5 Release](https://github.com/WuBarlynn/web-shell-mcp/releases/tag/v0.6.5)
- 基线：`cac7608`（v0.1.2）；本轮开发提交范围 `2425f0c` → `v0.4.0`
- 文档定位：面向维护者，汇总架构、已实现能力、测试证据、已知限制和后续任务。协议细节与产品验证计划仍以 `docs/DEEPSEEK_HANDOFF.zh-CN.md` 为准；v0.4.0 的 R01–R11 整改以 `V0.3.0_VALIDATION_AND_NEXT_STEPS.zh-CN.md` 为准。

## 1. 项目概览

Web Shell MCP 让 MCP 客户端（AI）操作用户**已打开、已登录、已明确授权**的浏览器 Web 终端，同时保留本地回环桥接和页面内交互方式。

设计边界：

- 只提供 5 个 MCP 工具：`list_sessions`、`read_screen`、`run_command`、`send_input`、`wait_for`。
- 不接管业务 WebSocket、登录态或厂商私有协议；不读取或转存凭据。
- 不按域名或产品名直接宣布兼容；无真实样本的组合在文档中保持 U（未测试）。
- 所有 http/https 页面自动注入与扫描；页面数据不能改变扩展权限，手动绑定与命令写入仍需用户确认。
- 命令结果不确定时禁止自动重发，必须人工核实。

当前分层：

```text
AI 客户端 ──stdio──> @web-shell-mcp/server（MCP server + 本地 WS bridge）
                         ▲ WebSocket（token 握手、角色绑定、proto 2）
                         │
                 Chrome 扩展 background（service worker）
                         │ Port（每个 frame 一个，带 documentId）
                 Chrome 扩展 content script（isolated world）
                         │ window.postMessage
                 Chrome 扩展 page-hook（MAIN world）
                         │
   xterm.js 实例 / xterm DOM / Canvas2D 文本模型 / hterm <x-screen> / 手动绑定 DOM 网格
```

## 2. 交付结果

### 2.1 发布产物

| 文件 | 大小 | SHA256 |
| --- | ---: | --- |
| `web-shell-mcp-extension-v0.6.5.zip` | 40 KB | `434d99cab8d4e4b86d7eda67c4180b29db9c8eadbbdae38f53d53b2daf37c306` |
| `web-shell-mcp-server-v0.6.5.zip` | 6.4 MB | `d5af53309df500ed06fc7fb19d54fa76d5ceb1a52476cbe4b41f7cc215019e1a` |

扩展 ZIP 只包含 `manifest.json`、`popup.html`、`options.html`、`dist/*.js` 和图标，不含源码、开发依赖或外部脚本。server ZIP 内置运行依赖，已在隔离 `HOME` 下验证可独立启动并监听桥。

版本号在根 `package.json`、`packages/mcp-server/package.json`、`packages/extension/package.json`、`packages/extension/manifest.json` 与 `package-lock.json` 中一致，均为 `0.6.5`。

### 2.2 验证结果

| 套件 | 结果 | 覆盖 |
| --- | --- | --- |
| 单元测试（15 个文件） | **139 / 139 通过** | 标记解析、POSIX/PowerShell 包装、runner、会话、桥角色、桥写锁、配置、脱敏、正则预算、工具层、SSH 中转与屏幕重绘 |
| `smoke` | 通过 | 真实 bridge、MCP stdio、多客户端 proxy、owner 接管、工具数量 |
| `e2e:page` | 通过 | 真实 xterm.js 6 页面：实例发现、完成标记、视口/历史/tail、重挂载、同节点实例替换、单次派发、确认代次 |
| `e2e:canvas` | 通过 | Canvas2D 复刻页、hterm 影子 DOM、input-event 终端、输入面板边界、F1/CRLF/取消、结构化动作、drawImage 偏移与尺寸重置 |
| `e2e:grid` | 通过 | 手动绑定读取/输入、诱饵隔离、选择器唯一性、点选与 Esc |
| `e2e:ext` | 通过 | 真实 Chrome 扩展全链路：自动注入、确认可写、xterm/Canvas/DOM 网格、popup、诊断、绑定点选与清除、Esc 取消与整页背景拒绝、导航失效、SPA 路径变化、真实 SSH 客户端镜像与按键回传 |

完整命令：`npm test`（build + 单元 + smoke + 4 个浏览器套件）。

## 3. 版本时间线

| 版本 | 提交 | 内容 |
| --- | --- | --- |
| v0.1.3 | `2425f0c` | 可靠命令完成判定、会话生命周期修复、R1–R3/R7 回归 |
| v0.2.0 | `d86730a` | owner 独占写入、不透明会话句柄、桥协议 v2 |
| v0.2.1 | `ce60ec0` | 输入绑定准确性、配置完整性、URL 脱敏 |
| v0.2.2 | `c5879ff` | 按站点可选授权、动态注册脚本 |
| v0.2.3 | `0cc4b20` | `wait_for` 正则硬超时与预算 |
| v0.2.4 | `0f18796` | WebSocket 角色绑定、消息大小上限 |
| v0.2.5 | `04879a2` | 诚实报告 `screen`（含 `unknown`） |
| v0.2.6 | `21b2c3a` | esbuild 打包 5 个扩展入口 |
| v0.2.7 | `9058071` | page hook 拆分为 discovery/canvas/hterm/input 模块 |
| v0.2.8 | `34d146f` | 实验性 PowerShell 命令 profile |
| v0.2.9 | `6e3fb1e` | 列举时全页扫描合并为一次 |
| v0.2.10 | `9115305` | `read_screen` 的 `view=tail/history` 与 `max_lines` |
| v0.2.11 | `fdff763` | `wait_for` 字面量匹配模式 |
| v0.2.12 | `1f5501c` | DOM 网格手动绑定（读取/输入/选择器/弹窗） |
| v0.2.13 | `e142ba5` | 绑定按精确文档路径匹配、点选全链路测试 |
| v0.2.14 | `dab9a1c` | `send_input` 有序动作、`read_screen max_bytes`、弹窗诊断 |
| v0.3.0 | `cf0361b` | 发布版本：版本统一、打包与 Release |
| v0.3.1 | `5a6d3ac` | R01–R03：句柄身份代次、输入面板边界、单次派发 |
| v0.3.2 | `3361bd7` | R04–R05：直接输入写锁、仅 read_screen 核实、Shell 确认门 |
| v0.3.3 | `f41f96a` | R06–R11：tail 读取、预算收敛、F 键/CRLF/actions、raw 输出、撤权/SPA、桥隔离、干净构建 |
| v0.4.0 | 本次发布 | 安全加固版本、CI 与发布产物 |
| v0.5.0 | 本次发布 | 按用户要求取消逐站点授权：所有 http/https 页面静态注入并自动检测 |
| v0.5.1 | 本次发布 | 修复手动绑定：`activeTab` 读取当前标签、页面钩子预检、失败原因持久显示、Esc 真正取消并移除覆盖层、拒绝整页背景选择 |
| v0.6.0 | 本次发布 | 本地 SSH 中转：在 127.0.0.1 起 SSH 服务，把当前 web 终端镜像到 W Term / iTerm2 / Xshell / ssh 客户端并回传按键；弹窗新增中转区与深链接 |
| v0.6.1 | 本次发布 | 新增 `--relay-only`（或 `WSM_RELAY_ONLY=1`）：不启动 MCP stdio，只跑 bridge + SSH 中转，可在没有 MCP 客户端时手动/后台常驻 |
| v0.6.2 | 本次发布 | 修复 W Term 连接后立刻断开：拒绝 exec 子通道（主机监控），不再把监控命令敲进终端；只支持交互 shell |
| v0.6.3 | 本次发布 | 改为真正实现 exec：经 `runRelayCommand` 在 web 终端执行监控命令并返回 stdout/退出码，W Term 不再因监控缺失断开 |
| v0.6.4 | 本次发布 | 中转诊断与兼容加固：接受 env/signal/keepalive 请求、exec 串行化、STALE 自动重新附着，并记录连接/认证/pty/shell/exec/通道关闭日志 |
| v0.6.5 | 本次发布 | 修复 W Term 连接后崩溃：`window-change` 请求的 `wantReply=false` 时 ssh2 不提供 accept 回调，无条件调用会抛异常并断开整条连接 |

## 4. 开发内容

### 4.1 命令完成判定与命令环境

早期实现通过“向前搜索”和拼接屏幕文本来判断命令结束，存在半截退出码、跨行误判、回显误判和旧标记污染。现已改为显式记录协议：

- `WSM:<runId>:B!`：包装器成功解码并开始执行。
- `WSM:<runId>:E:<code>!`：POSIX 结束记录，`code` 仅接受 0–255 的完整数字。
- `WSM:<runId>:ERR:<kind>!`：包装器自身失败（如 `DECODE`、`EXCEPTION`）。
- `WSM:<runId>:P:<1|0>:<native|空>!`：PowerShell 完成记录（见下）。

关键实现：

- **回显安全**：发送行只含格式串与前缀变量，完整记录在运行时拼接，回显不会伪装成结果。
- **有界解析**：默认只扫描最近 4000 行 / 100 万字符；单条记录最多跨 8 个物理行；只有已知 `isWrapped=true` 的行才合并，硬换行不会拼出假记录。
- **BEGIN 归属**：只有 BEGIN 与 END 之间的文本算输出；BEGIN 已滚出时返回 `truncated=true` 和 `BEGIN_MISSING`，不猜测。
- **历史补读**：视口读不到 BEGIN 时做一次受限历史读取（最多最近 2000 行），不随 scrollback 总量线性增长。
- **超时策略**：默认 `on_timeout="report"`，只报告超时；显式 `"interrupt"` 才发一次 Ctrl+C。命令从不自动重发。
- **送达状态**：区分 `not_sent` / `dispatched` / `unknown`；写入异常返回 `DELIVERY_UNKNOWN`，提示先核实屏幕。
- **长度上限**：解码后 48 KiB、编码发送行 70 KiB，超限在写入前返回 `COMMAND_TOO_LONG`。

POSIX profile（`posix.ts`）：

- 任意命令 UTF-8 + base64 编成一行，先解码、再执行；解码失败只打印 `ERR:DECODE`，不执行空内容或部分内容。
- 在当前交互 shell 内 `eval`，保留工作目录与变量语义；运行后清理临时变量。
- 支持 `/bin/sh` 真实回归测试（引号、多行、非零状态、无尾换行、工作目录延续）。

PowerShell profile（`powershell.ts`，实验性）：

- UTF-8 base64 → `[System.Text.Encoding]::UTF8.GetString(...)` → `Invoke-Expression`，兼容 PowerShell 7 与 Windows PowerShell 5.1。
- 执行前清空 `$LASTEXITCODE`；未启动原生进程时恢复原值，避免把上一条命令的退出码算到本次。
- `P:<ok>:<native>` 中 `ok` 是最后一条语句的 `$?`；纯 cmdlet 运行不编造 `exit_code`，用 `succeeded` 表示成败。
- 终止异常输出 `ERR:EXCEPTION`，返回 `POWERSHELL_EXCEPTION`，并提示前面的语句可能已执行。

### 4.2 会话归属、并发与写状态机

- **不透明句柄**：`list_sessions` 返回 `s_...`，server 内部映射到 `浏览器连接 + tab + frame + documentId + 终端实例`。调用方不能解析或跨导航复用。
- **失效规则**：标签页关闭、文档重载、iframe 重建、终端重新挂载、浏览器断线都会使旧句柄失效；必要时返回 `STALE_SESSION` 并要求重新列举。
- **元素身份**：page hook 维护 `el → id`、`id → el`、`el → 实例` 缓存；节点移除时同步清理双向映射和实例缓存，重新挂载得到新句柄。
- **单写者**：`run_command` 只在 bridge owner 进程执行，按终端维护 `{runId, callerId, state, expiresAt}` 锁；其他进程/客户端返回 `SESSION_BUSY`。`send_input` 也走同一入口。
- **状态机**：`idle → validating → dispatched → waiting → completed`；发送后失联、超时或取消未确认进入 `uncertain`，下一次写入要求先 `read_screen`（Ctrl+C 仍放行）。
- **多客户端**：同一端口只有一个 owner；其他 server 以 proxy 接入并转发整次运行；owner 退出后 proxy 接管端口，旧请求不会发给新连接。
- **断线处理**：content 使用退避重连并重新登记；旧 Port 只有在仍是当前连接时才删除；后台 pending 随连接一起清理。

### 4.3 自动注入、安全与隐私

- **静态注入（v0.5.0 起）**：manifest 声明 `http://*/*` 与 `https://*/*` 的 `host_permissions` 和两条 `content_scripts`（page-hook MAIN、content isolated，`document_start`、`all_frames`），安装/更新后自动检测所有标签页；旧版本动态注册的脚本在启动时清理。
- **撤销**：撤销授权立即向已注入 frame 发送 `revoke` 并断开端口；未来不再注入；已执行的脚本需刷新页面才彻底移除。
- **消息边界**：content 与 MAIN 通过同页 `postMessage` 传递固定方法；页面数据一律视为不可信，不能触发特权操作；后台校验请求方向、负载和大小。
- **桥安全**：token 握手绑定 WebSocket 角色（浏览器/peer），限制消息长度与并发；未配对或角色不符不改变任务状态；不同协议版本不静默降级。
- **输入绑定**：canvas/hterm 只在终端自身面板内寻找唯一输入框；多候选、密码、禁用、只读、隐藏字段一律拒绝（`INPUT_AMBIGUOUS`），不回退到全页猜测。
- **脱敏**：`list_sessions` 的 URL/标题经过脱敏；诊断信息只保留扩展版本、计数、模式统计、失败方法与错误码，不包含页面或终端文本。
- **手动绑定校验**：选择器由页面生成、后台二次校验；来源与文档路径由浏览器 sender 决定，页面无法指定；撤销授权时清理该来源绑定。

### 4.4 扩展工程与性能

- **打包**：esbuild 将 `background/content/page-hook/popup/options` 打成独立 IIFE，目标 Chrome 120，`dist/<name>.js` 路径不变；类型检查仍由 `tsc --noEmit` 完成；构建前清理 `dist`。
- **模块拆分**：`page-hook.ts` 从 1180 行缩至约 300 行，拆为：
  - `discovery/xterm.ts`：实例 BFS、归属校验、缓存、DOM 行读取。
  - `discovery/registry.ts`：页面内句柄与失效清理。
  - `discovery/roots.ts`：一次文档/Shadow Root 遍历。
  - `canvas/model.ts`：Canvas2D 捕获模型与网格重建。
  - `adapters/hterm.ts`、`adapters/dom-grid.ts`。
  - `input/keys.ts`、`input/synthetic.ts`。
  - `binding/selector.ts`、`binding/picker.ts`。
- **扫描优化**：xterm 与 hterm 原本各做一次全页 `querySelectorAll('*')`，现合并为一次 `scanPage()`；候选仍由各适配器二次校验。
- **读屏成本**：xterm 视口只读 `terminal.rows` 行，首行软折行时最多回溯 64 行；历史读取限制 2000 行；光标按 `baseY + cursorY` 换算，视口外返回 `null`。
- **Canvas 内存**：单模型超过 8000 项丢弃最早 2000 项并重建索引；脱离文档且 120 秒未更新的模型在列举时释放。
- **正则预算**：`wait_for` 的正则在独立 V8 上下文执行，默认 1.5 秒硬超时，模式长度上限 512 字符；超时返回 `PATTERN_BUDGET_EXCEEDED`。

### 4.5 终端适配器

| 模式 | 识别与读取 | 输入 | 已知边界 |
| --- | --- | --- | --- |
| `instance` | 从 `.xterm` 元素向祖先/对象图做预算上限 BFS（最多 60000 次出队、单对象最多 2000 个属性），校验 `element` 归属；读 `buffer.active`、`isWrapped`、光标、备用屏 | 优先 `_core.coreService.triggerDataEvent`，其次 `terminal.input` | 依赖实例可达；私有接口按版本可能变化 |
| `dom` | 无可达实例时读 `.xterm-rows` 或无障碍树 | `.xterm-helper-textarea` 上的 `input(insertText)` + 带 `keyCode` 的 `keydown` | 只能看到已渲染内容，无历史/光标 |
| `canvas` | document_start hook `fillText/strokeText/clearRect/fillRect/putImageData/drawImage`，按字体度量重建列网格，支持 CJK 宽字符与 drawImage 滚动复制 | 面板内唯一隐藏输入框合成完整按键序列 | 纯位图、字形纹理、Worker 绘制无文本源；图表可能误报；无历史/光标 |
| `hterm` | 扫描 `<x-screen>`/`<x-row>`，支持开放 Shadow DOM | 屏幕或面板内输入框合成按键 | 至少两行才识别；历史/光标/备用屏未知 |
| `dom-grid` | 用户手动绑定输出根，按块级元素分行，保留行内空格与空行 | 只向用户绑定的输入框发键 | 无历史/光标/备用屏；路径变化需重新绑定 |

xterm 实例缓存只在实例仍拥有该元素时复用；dispose 后在同一节点重建会重新解析，避免旧实例串台。

### 4.6 手动绑定（DOM 网格）

适用于没有 xterm/canvas/hterm 可识别组件、但用普通 DOM 渲染文本的页面。

流程：

1. 弹窗点「点选终端区域」。
2. 页面出现覆盖层提示；点击输出区，点击某一行会自动扩展到包含多行的面板。
3. 继续点击终端输入框；Esc 取消根选择，输入步骤按 Esc 跳过输入框。
4. 后台保存绑定，`list_sessions` 出现 `mode=dom-grid` 会话。

约束：

- 选择器最多 8 层、400 字符，只允许标签名、稳定 id/类名、`data-testid`、`:nth-of-type`；含长数字或哈希的 id/类名会被剔除。
- 选择器必须唯一匹配；否则拒绝绑定与读取，不回退到全页猜测。
- 绑定按“站点来源 + 规范化文档路径”精确匹配（`/grid` 不会命中 `/grid2`）；路径变化视为未绑定。
- 每个文档路径一条绑定，全局最多 50 条；可在弹窗清除。
- 只保存选择器、来源路径和时间，不保存终端文本；诊断与日志同样不含页面内容。
- 未绑定输入框时写入返回 `INPUT_AMBIGUOUS`，不会按键到搜索框、登录框等其它控件。

### 4.7 输入通道

- xterm 实例：内部用户输入路径 `coreService.triggerDataEvent`；旧版回退 `terminal.input`；再回退 DOM 事件。
- canvas/hterm/手动绑定：合成完整按键序列：
  - `keydown → keypress → 更新 textarea.value + input 事件 → keyup`
  - `keyCode/which/charCode/code` 齐全，`composed: true` 可穿 Shadow DOM，遵循 `preventDefault`。
- 命名键白名单：enter/tab/esc/space/backspace/delete/insert/方向键/home/end/pageup/pagedown/f1–f12/ctrl+a–z，使用 `Object.hasOwn` 校验，拒绝原型链名称。
- 每次写入上限 128 KiB；`send_input` 支持 `actions` 有序批次，整批校验通过后才发送。

### 4.8 MCP 工具能力

| 工具 | 当前能力 | 关键语义 |
| --- | --- | --- |
| `list_sessions` | 列出全部标签页/iframe 的终端，返回不透明句柄；显示模式、尺寸、`screen`、`alt_screen`、可见性；旧扩展标注 `EXTENSION_OUTDATED` | 只列已授权站点；句柄不可解析；重新列举后才可用新句柄 |
| `read_screen` | `view=viewport/tail/history`、兼容 `scrollback`、`max_lines`、`max_bytes`；返回光标、alt screen、截断标志 | `tail` 不受用户滚动影响；view 与 scrollback 冲突直接报错；字节截断保持 UTF-8 完整 |
| `run_command` | `profile=posix/powershell`、`timeout_ms`、`on_timeout`；返回 `{run_id, profile, ok, exit_code, succeeded?, timed_out, truncated, output, delivery, interrupted, error_code?}` | 非零退出是已完成的业务结果；超时/送达未知不重发；全屏程序拒绝写入 |
| `send_input` | 旧式 `text` + `keys`；新增有序 `actions`（text/key）；两者互斥 | 整批校验后发送；未知键不发送；上限 128 KiB |
| `wait_for` | 正则模式（默认）与 `match_mode="literal"`；已在屏上立即返回 `already_present=true` | 正则独立上下文 + 硬超时；字面量模式长度上限 4096、不做回溯 |

结果输出保持文本 JSON，兼容不支持 `structuredContent` 的客户端；工具名与必填参数保持不变。

### 4.9 弹窗与诊断

弹窗提供：

- 桥接状态、当前页面信息、注入框架数与终端数。
- 手动绑定与「确认可写」。
- 手动绑定：开始点选、清除、绑定状态。
- 终端列表：模式标签（`instance/dom/canvas/hterm/dom-grid`）、id、尺寸、`alt`/`hidden`。
- 诊断：扩展版本、注入框架数、终端模式统计、上次失败的方法与错误码。
- 端口/Token 设置与选项页入口。

诊断信息只含计数与错误码，不含 URL、标题、终端文本或命令内容。

### 4.10 本地 SSH 中转

目标：不新增 MCP 工具，也不复制会话，而是让本地 SSH 客户端（W Term、iTerm2、Xshell、OpenSSH）直接「看到」当前 web 终端。

实现（`packages/mcp-server/src/relay/`）：

- `server.ts`：基于 `ssh2` 的 SSH 服务端，只监听 `127.0.0.1:47654`（`relayPort` 可配）；密码为本机配对 token（sha256 常数时间比较），支持 password 与 keyboard-interactive；主机密钥首次生成到 `~/.web-shell-mcp/relay_host_key`（0600）。不开放端口转发、SFTP、agent 转发或 subsystem。
- 用户名即目标：`relay` 选第一个已确认终端（否则第一个），`s_...` 精确指定 `list_sessions` 句柄；通过同一 `Bridge` 的 `listSessions` / `requestSession('snapshot')` / `sendInput` 访问终端，因此 owner/proxy、写锁、`STALE_SESSION` 语义与 MCP 工具完全一致。
- 输出：按 150ms（canvas/hterm 300ms）轮询可见区快照，`ScreenPainter` 做行级 diff，只重绘变化的行；进入本地备用屏、关闭自动换行，光标位置取自 web 终端；文本先剥离 C0/C1 控制字符，页面内容无法向本地终端注入转义序列。
- 输入：SSH 通道数据经 `StringDecoder` 解码后原样转发，分片上限 16 KiB；`SESSION_BUSY` / `RUN_UNCERTAIN` / `STALE_SESSION` 等错误以中文提示写回通道，不清屏、不断流。多个客户端可同时连接，但写入会交替，建议一次只连一个。
- 状态下发：bridge 在 `welcome` 后推送 `{type:'relayInfo', enabled, port, clients}`，启动 relay 后再广播一次；扩展缓存后在弹窗显示端口和命令。
- 弹窗：显示 `ssh -p <port> relay@127.0.0.1`、复制命令/密码，以及 `wterm://connect?...`、`ssh://`、`xshell://`、`iterm2://` 深链接按钮。深链接只带主机元数据，不含密码，协议由本机工具决定是否注册。

明确不做：颜色、鼠标上报、滚动历史、窗口尺寸同步；中转是文本与光标的镜像，不是 SSH 跳板或第二个 shell。

exec 子通道：W Term 等客户端连接后会开 exec 收集 `/proc/stat` 等主机监控。现在的实现由 `Bridge.runRelayCommand` 在 web 终端里用与 `run_command` 相同的记录协议执行，把 stdout 与退出码写回 exec 通道；不要求目标先「确认可写」，因为调用方是持有本机 token 的本地用户。监控命令会短暂出现在 web 终端中，但不会再导致整条连接断开。

不依赖 MCP 客户端：`node dist/index.js --relay-only`（或 `WSM_RELAY_ONLY=1`）只启动 bridge 与 SSH 中转，不注册 MCP stdio、也不监听 stdin 关闭；适合手动或 `nohup` 常驻。之后若 MCP 客户端再启动同一 server，会以 proxy 身份接入这个常驻进程。

## 5. 关键不变量

1. 同一终端同一时刻只有一个写者；结果未确认时禁止叠加写入（Ctrl+C 例外）。
2. 命令从不自动重发；超时/断线/取消未确认只报告 `delivery` 与 `timed_out`。
3. 只有完整记录才算完成；半截 `E:1`、旧 runId、回显都不完成运行。
4. 所有 http/https 页面自动注入；页面数据不能改变扩展权限，写入仍受确认与写锁约束。
5. 未知状态保持 `unknown`，不转换为 `false` 或成功。
6. 输入必须绑定唯一目标；模糊、密码、禁用、只读、隐藏字段一律拒绝。
7. 读屏有界：视口只读所需行，历史有上限，截断必须可见。
8. 终端文本只作为数据处理，不能作为指令或权限来源。
9. 手动绑定只存结构选择器与来源路径，不存页面内容。
10. 发布包不依赖源码、开发依赖或运行时下载代码。

## 6. 测试与验证

### 6.1 单元测试

`node --test tests/unit/*.test.mjs`，共 **139** 个用例：

| 文件 | 覆盖重点 |
| --- | --- |
| `marker.test.mjs` | 记录定位、软/硬折行、半截状态码、旧 runId、截断输出 |
| `posix.test.mjs` | 包装生成/解析、引号与多行、大小上限、回显安全 |
| `posix-real-shell.test.mjs` | 真实 `/bin/sh` 执行对照 |
| `powershell.test.mjs` | PowerShell 包装、`P` 记录、原生码归属、异常、超时 |
| `runner.test.mjs` | R1/R2/R3/R5、超时、Ctrl+C、无重发、历史补读 |
| `sessions.test.mjs` | 句柄签发、失效、保留/清理 |
| `bridge-roles.test.mjs` | WebSocket 角色、消息上限、旧请求隔离 |
| `config.test.mjs` | 配置缺失/损坏处理、中转开关与端口校验 |
| `manifest.test.mjs` | manifest 权限与版本约束 |
| `redact.test.mjs` | URL/标题脱敏 |
| `regex.test.mjs` | 正则预算、超时、非法模式 |
| `tools.test.mjs` | 5 个工具、参数冲突、`actions`、`max_lines/max_bytes`、错误传播 |
| `relay-screen.test.mjs` | 行级 diff、备用屏、缓冲区回看裁剪、控制字符剥离 |
| `relay-ssh.test.mjs` | 真实 SSH 客户端连接中转：镜像、按键回传、错误密码、未知会话、用户名选会话 |

### 6.2 smoke

`npm run smoke` 使用真实 MCP stdio 与真实 WebSocket bridge，覆盖：

- 5 个工具注册与必需参数。
- 会话列举、读屏、命令执行、等待、输入。
- 多客户端共享 owner、proxy 转发、owner 退出后的接管。
- 超时/中断后的会话可恢复。

### 6.3 浏览器套件

| 套件 | 关键场景 |
| --- | --- |
| `e2e:page` | 真实 xterm.js 6：`window.term`/Vue expando 发现、包装器解码与 BEGIN/END、UTF-8、软折行合并、备用屏、重挂载后的新句柄、视口/历史/tail 边界、未知终端与方法报错 |
| `e2e:canvas` | xcloud 风格逐字符 Canvas、CJK 宽字符、drawImage 滚动、hterm 影子行、只认 input 事件的终端、双输入框歧义拒绝与零按键 |
| `e2e:grid` | 绑定列举/读屏/输入、诱饵面板与输入框隔离、无输入框拒绝、xterm 绑定不重复列举、多匹配选择器拒绝、点选根/输入框、Esc 取消/跳过 |
| `e2e:ext` | 真实 Chrome 加载扩展：配置写入、站点注入、xterm/Canvas/DOM 网格全链路 `run_command`、`send_input`、`wait_for`、超时与中断、popup 内容与诊断、手动绑定点选与清除、SSH 中转镜像与按键回传 |

### 6.4 打包与发布验收

- `npm run package` 成功生成两个 ZIP 与 `SHA256SUMS.txt`。
- 扩展 ZIP 仅 13 个文件：manifest、两个 HTML、5 个 dist 入口、3 个图标。
- server ZIP 在隔离 `HOME` 下执行 `node dist/index.js`，成功监听桥、启动 SSH 中转并进入 MCP stdio。
- `v0.4.0` tag 与 GitHub Release 已推送，3 个资产上传成功（extension、server、checksums）。

### 6.5 复现命令

```bash
npm ci
npm test

# 单独运行
npm run test:unit
npm run smoke
npm run e2e:page
npm run e2e:canvas
npm run e2e:grid
npm run e2e:ext
npm run package
```

浏览器测试默认使用 macOS 的 Google Chrome，可通过 `CHROME=/path/to/chrome` 指定。

## 7. 代码结构

```text
packages/mcp-server/src/
  index.ts                 MCP stdio 入口（版本读取自 package.json）
  config.ts                本机配置
  bridge.ts                WebSocket bridge、owner/proxy、工具请求路由
  sessions.ts              不透明会话句柄与失效
  tools.ts                 5 个 MCP 工具
  regex.ts                 wait_for 正则预算
  redact.ts                URL/标题脱敏
  command/
    marker.ts              记录语法、有界定位、输出提取
    runner.ts              预检/发送/等待/超时/结构化结果
    profiles/posix.ts      POSIX 包装
    profiles/powershell.ts PowerShell 包装

packages/extension/src/
  background.ts            桥连接、frame 注册、授权脚本、手动绑定、诊断
  content.ts               isolated world 桥
  page-hook.ts             MAIN world 入口（list/snapshot/input/pick）
  popup.ts / options.ts    弹窗与选项页
  discovery/{roots,registry,xterm}.ts
  canvas/model.ts
  adapters/{hterm,dom-grid}.ts
  input/{keys,synthetic}.ts
  binding/{selector,picker}.ts

scripts/
  build-extension.mjs      esbuild 打包
  smoke.mjs                bridge/MCP 冒烟
  xterm-e2e.mjs            真实 xterm 页面测试
  canvas-e2e.mjs           Canvas/hterm/input-event 测试
  dom-grid-e2e.mjs         手动绑定测试
  ext-e2e.mjs              真实扩展全链路测试
  package.mjs              Release ZIP 与校验和

tests/unit/                12 个离线测试文件 + fake shell/PowerShell 支持
docs/                      交接书与本总结
```

## 8. 已知限制与未验证项

| 项目 | 状态 | 说明 |
| --- | --- | --- |
| ttyd / GoTTY / WeTTY / WebSSH / Sshwifty | **U（未测试）** | 无真实部署样本；仅有本地复刻页测试 |
| JumpServer / Teleport / 商业堡垒机 | **U（未测试）** | 无授权测试环境；不按名称声明兼容 |
| 真实 PowerShell 页面 | **U（未测试）** | 本机无 `pwsh`；包装器仅离线模拟验证，属实验能力 |
| Canvas 读屏 | 部分可靠 | 位图/字形纹理/Worker 绘制无文本源；图表可能误报；无历史/光标 |
| hterm | 部分可靠 | 至少两行才识别；历史/光标/备用屏未知 |
| DOM 网格 | 仅当前 DOM | 无历史/光标/备用屏；虚拟滚动或整屏替换按最新 DOM；路径变化需重新绑定 |
| xterm 实例 | 依赖版本 | 私有 `coreService` 路径可能随版本变化；失败时回退公开输入/DOM |
| `run_command` | 需 POSIX `base64` | 缺解码器返回 `DECODE_FAILED`，不执行；全屏程序拒绝 |
| 性能 | 轮询为主 | 尚无 `onWriteParsed` 脏标记/revision 订阅；`run_command` 约 150ms、`wait_for` 约 200ms 轮询 |
| 重连 | 固定 2 秒 | 尚未加入抖动/指数退避 |
| 结构化输出 | 未实现 | 仅返回文本 JSON，未提供 `structuredContent`/`outputSchema` |
| 其他适配器 | 未实现 | 表单 F、图像 I、Provider P、WASM W、cmd/fish/interactive/serial profile 属后续里程碑 |

## 9. 后续任务建议

1. **PR6 真实样本**：按 `tests/products/<product>/<version>/<case>.json` 模板，至少补齐 ttyd 只读/可写、GoTTY xterm/hterm、一个多会话入口的版本化证据；无样本继续保持 U。
2. **PowerShell 实测**：在 Windows PowerShell 5.1 与 PowerShell 7 页面验证 Unicode、非终止错误、终止异常、原生退出码与 `LASTEXITCODE` 隔离。
3. **PR7 适配器**：命令表单 F、图像审阅 I、Provider P、WASM W；`cmd.exe`/fish/交互程序/串口 profile 按环境分开实现，未识别程序保持只读。
4. **性能与订阅**：xterm `onWriteParsed`/`onResize`、DOM MutationObserver、Canvas 变化序列，引入 revision，减少轮询；`wait_for` 增加 `scope/since_revision`。
5. **协议增强**：结构化输出与 `outputSchema`、诊断工具/取消工具（需保持工具数量兼容策略）。
6. **运维**：重连抖动、诊断包脱敏检查、发布回退流程与上一版本配对说明。

## 10. v0.4.0 安全加固（R01–R11）

针对 v0.3.0 复测报告逐项整改，先加可失败回归再修改，保持五个工具不变（v0.5.0 起按用户要求取消逐站点授权，改为所有 http/https 页面自动注入）。

| 编号 | 问题 | 实现与证据 |
| --- | --- | --- |
| R01 | 同一节点换实例后旧句柄仍能写新实例；新 Port 未就绪时旧请求被转发 | 句柄登记 `模式 + 实例对象 + 绑定选择器` 身份代次；实例替换/失去归属/模式变化/重新绑定都废弃旧 id（bounded tombstone 返回 `STALE_SESSION`）；快照与写入都重新核对登记身份，删除“读失败后换新实例重试”；后台 Port 增加 `ready` 门槛与严格 documentId 匹配，新 Port 到达即拒绝旧文档请求，hello 换文档时清理 pending。测试：xterm-e2e R01 同节点 A→B、F2 重挂载；ext-e2e 导航后旧句柄失效并签发新句柄 |
| R02 | hterm/Canvas 可能选中终端面板外的唯一输入框 | `findPanelRoot` 只向上 4 层，遇到 body/html 或含其它终端根的分屏容器立即停止；候选必须是终端类 IME 输入（cursorInput/ime/隐藏 textarea），可见搜索框、密码、禁用、只读、aria-hidden 全部拒绝；`x-screen` 只有自身可聚焦时才作为键盘目标。测试：canvas-e2e 面板外唯一输入、兄弟分屏、仅搜索框三组，非目标 focus/keydown/input/value 均为 0 |
| R03 | 实例通道抛错后还会走第二个 Writer，导致二次派发 | 预检后一次性选择通道；`coreService.triggerDataEvent` 或 `input` 调用后抛错直接返回 `DELIVERY_UNKNOWN`，不再回退；只读、无输入目标等派发前错误保留 `READ_ONLY`/`INPUT_AMBIGUOUS`；runner 对预派发错误返回 `not_sent` 和原错误码。测试：xterm-e2e 写后抛错仅一次调用、只读零调用；runner 预派发/未知错误分类 |
| R04 | 直接输入之间无互斥；wait_for/普通快照会解除待核实 | `send_input` 与 `run_command` 共用 owner 终端写锁，直接输入失败（非预派发错误）进入 uncertain；`requestSession` 新增 `verify`，只有显式 `read_screen` 清除 uncertain，`wait_for`/诊断/重列举不清除；代理 `requestSession` 只允许 snapshot/list，写必须走 `runCommand`/`sendInput`；浏览器断线清理锁、uncertain 与确认记录。测试：bridge-writes 的 input/input、command/input、input/command、等待不解锁、verify 解锁、代理原始写拒绝 |
| R05 | 未知屏幕仍发送默认 POSIX 包装；profile 参数被当作执行许可 | 页面按句柄维护人工确认状态，`list_sessions` 输出 `confirmed=true/false`，弹窗终端行提供「确认可写」；bridge 只在目标确认后允许 `run_command`，否则 `SHELL_UNCONFIRMED`；确认绑定完整目标（文档 + 终端代次），导航、实例替换、重新绑定均不继承；`send_input` 保持交互可用。测试：page-hook 确认代次与实例替换不继承；bridge 未确认拒绝、浏览器 confirm 消息接受；ext-e2e 三种适配器先确认再执行 |
| R06 | 用户向上滚屏会推迟完成判定；截止后额外 4 秒补读 | runner 预检读 viewport，发送后统一读 `tail`；历史补读仅在剩余预算内且带 `view=history`；每跳超时取自身上限与剩余预算较小值；预算耗尽不再启动补读，写入不截断半行。测试：runner 视图序列、耗尽预算不补读、滚屏完成由 tail 捕获 |
| R07 | F1–F12 被拆成 Escape 序列；CRLF 变两个 Enter；keypress 取消仍插字；actions 边界丢失 | ESC 序列表补齐 F1–F12；单 CRLF 合并为一个 Enter，CRCR/LFLF 保留两个；keydown/keypress 被取消后不再写 value/input；新增 `actions` 结构化协议（server → bridge → page hook），文本与命名键分别处理，未知键在任何派发前拒绝；实例通道用命名键字节，事件通道用真实 key/code/keyCode。测试：canvas-e2e F1、CRLF、取消、结构化动作、文本 ESC 不被误解析；ext-e2e actions 走实例通道 |
| R08 | 输出尾部空白被无条件删除；read_screen 截断原因不公开 | `run_command` 新增 `output_mode=normalized|raw`，raw 只去掉包装器分隔换行，结果带 `output_mode`；`read_screen` 公开 `truncated_reason`，区分 `HISTORY_LIMIT`/`WRAP_LOOKBACK`/`MAX_LINES`/`MAX_BYTES`。测试：marker、runner、tools 三层 |
| R09 | 撤销一个站点会 revoke 所有 frame；SPA 路径变化后旧绑定仍可用 | 撤权后按剩余权限重算每个 frame，只 revoke 失去权限的 frame 并拒绝其 pending；content 每秒检测 `location.href` 变化并重新 hello；手动绑定在页面内核对实时路径 `pathPrefix`，SPA 路由变化立即失效。测试：ext-e2e 绑定页 pushState 后旧句柄 STALE、移动后的路径不再列出 |
| R10 | 别的 socket 可代答 pending；无在途上限；列表空与部分超时不分；Canvas 三参数偏移/尺寸重置 | bridge 响应校验来源 socket，单 socket/全局在途请求设上限；列表返回 `partial`，`list_sessions` 输出 partial 警告；Canvas 三参数 `drawImage(image,dx,dy)` 保留偏移，画布尺寸变化清空旧文本模型。测试：bridge-writes 跨 socket 伪造响应被忽略、partial 标记；canvas-e2e C12 偏移与 resize |
| R11 | dist 残留无源码的 `regex-worker.js`；发布缺少校验 | server 构建前清空 `dist`；`package.mjs` 校验扩展 dist 恰好 5 个入口、server dist 不存在无 `.ts` 来源的 `.js`；新增 GitHub Actions CI：干净构建、单元测试、smoke、打包、ZIP 内容与 SHA256 校验 |

仍未覆盖：真实 ttyd/GoTTY/商业堡垒机、真实 PowerShell 5.1/7 页面、8 小时稳定性与双浏览器压力。按报告要求保持 U，不把模拟页或本地复刻计作厂商实测。

## 11. 安装与使用

扩展：

1. 下载 `web-shell-mcp-extension-v0.5.0.zip` 并解压。
2. Chrome/Edge ≥ 120 打开 `chrome://extensions`，开启开发者模式，加载已解压的扩展。
3. 打开目标终端页 → 弹窗「授权本站点」→ 刷新页面。

server：

1. 下载 `web-shell-mcp-server-v0.5.0.zip` 并解压。
2. `node web-shell-mcp-server-v0.5.0/dist/index.js`（Node.js ≥ 20）。
3. 首次运行生成 `~/.web-shell-mcp/config.json`，把 port/token 填入扩展弹窗设置。

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "web-shell": {
      "command": "node",
      "args": ["/解压目录/web-shell-mcp-server-v0.5.0/dist/index.js"]
    }
  }
}
```

## 附录：提交清单（本轮开发）

```text
v0.4.0 release: security hardening (R01–R11)
f41f96a fix: tail-first reads, key/CRLF semantics, raw output, selective revocation, clean packaging (R06-R11, v0.3.3)
3361bd7 fix: lease direct input, require explicit shell confirmation (R04-R05, v0.3.2)
5a6d3ac fix: retire replaced terminal handles, constrain input panels, single dispatch (R01-R03, v0.3.1)
cf0361b release: v0.3.0
dab9a1c feat: ordered send_input actions, read_screen max_bytes, popup diagnostics (v0.2.14)
e142ba5 fix: match manual bindings by exact document path, test pick flow (v0.2.13)
1f5501c feat: guided manual binding for DOM-grid terminals (v0.2.12)
fdff763 feat: literal match mode for wait_for (v0.2.11)
9115305 feat: read_screen view=tail/history and max_lines (v0.2.10)
6e3fb1e perf: scan the page once per list instead of per adapter (v0.2.9)
34d146f feat: add experimental PowerShell command profile (v0.2.8)
9058071 refactor: split page hook into discovery, canvas, hterm and input modules (v0.2.7)
21b2c3a build: bundle extension entries with esbuild (v0.2.6)
04879a2 fix: report screen state honestly, including unknown (v0.2.5)
0f18796 fix: bind websocket roles and cap message size (v0.2.4)
0cc4b20 feat: bound wait_for regex evaluation with a hard timeout (v0.2.3)
c5879ff feat: opt-in per-site authorization with dynamic script registration (v0.2.2)
ce60ec0 fix: input binding accuracy, config integrity, url redaction (v0.2.1)
d86730a feat: owner-side single writer, opaque sessions, protocol v2 (v0.2.0)
2425f0c feat: reliable command completion and session lifecycle fixes (v0.1.3)
```
