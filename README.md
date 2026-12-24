# Web Shell MCP

让 AI（MCP 客户端）通过浏览器控制 Web 端堡垒机里的 shell。

通用设计：**不依赖任何堡垒机厂商协议**，按页面渲染方式分层适配市面上常见的 Web 终端：

| 终端实现 | 典型产品 | 识别方式 | 模式 |
| --- | --- | --- | --- |
| xterm.js（实例可达） | JumpServer Luna/Koko、Teleport、ttyd/GoTTY、Sshwifty、行云、齐治等大多数堡垒机 | 从 `.xterm` 元素做对象图 BFS（全局 `window.term`、Vue `__vue__`、React fiber、Angular `__ngContext__`、任意 expando），校验实例归属 | `instance` |
| xterm.js（实例不可达） | 同上的少数打包方式 / 非标准渲染 | `.xterm-rows` / 无障碍树 DOM 抓屏 + 合成 xterm 内部事件 | `dom` |
| 自研 Canvas2D 终端 | 云桌面类平台（如 xcloud 等，SSH 以 `fillText` 逐字符画布渲染，私有 WebSocket 协议） | hook `fillText/clearRect/fillRect/drawImage/putImageData` 重建文本网格（含 CJK 宽字符、drawImage 滚动复制） | `canvas` |
| hterm | Chromium Secure Shell 系、部分嵌入 hterm 的堡垒机 | 扫描 `<x-screen>`/`<x-row>`（含 shadow DOM） | `hterm` |
| 手动绑定 DOM 网格 | 无标准终端组件、用普通 DOM 显示文本的自研/封闭页面 | 弹窗触发后在页面上点选输出区与输入框，保存受限结构选择器，按块级元素还原行 | `dom-grid` |

输入同理：xterm 实例走 `coreService.triggerDataEvent`；canvas/hterm 向页面自己的隐藏 textarea 合成 `keydown/keypress/keyup`（带 `keyCode/which/charCode`，遵循 `preventDefault` 语义），并自动定位焦点元素/隐藏输入框；手动绑定只向用户点选的输入框发键。

## 架构

```
AI 客户端 ──stdio──> @web-shell-mcp/server（MCP server + 本地 WS bridge 127.0.0.1:47653）
                         │                          └─ 本地 SSH 中转 127.0.0.1:47654（可选）
                         ▲ WebSocket（token 握手，扩展主动外连）
                         │
                 Chrome 扩展 background (service worker)
                         │ chrome.runtime.Port（每个 frame 一个）
                 Chrome 扩展 content script（isolated world）
                         │ window.postMessage
                 Chrome 扩展 page-hook（MAIN world）
                         │
      xterm.js 实例 / xterm DOM / Canvas2D 文本模型 / hterm <x-screen> / 手动绑定 DOM 网格
```

- **配对**：server 首次运行生成 `~/.web-shell-mcp/config.json`（port + token）；扩展弹窗的「设置」填入同一组值。
- **多客户端**：同一端口只有一个 server 进程当 owner；其它 MCP 客户端再拉起 server 时自动以 proxy 身份接入同一个 bridge（工具照常可用），owner 退出后 proxy 会自动接管端口，浏览器无缝重连。
- **会话句柄与独占写入**：`list_sessions` 返回不透明句柄（`s_...`），由 owner 映射到 `浏览器连接 + tab + frame + documentId + 终端实例`；同一终端重复列举得到同一句柄，导航/重载/终端实例替换后旧句柄返回 `STALE_SESSION`。`run_command` 与 `send_input` 都走 owner 的同一终端写锁：同一时刻只有一个写者，其它进程/客户端得到 `SESSION_BUSY`，Ctrl+C 也受同一把锁约束。超时或送达未知的运行进入待核实状态；只有显式 `read_screen` 能解除，`wait_for`、普通快照、重列举和诊断都不能替代核实。
- **自动注入**：manifest 静态声明所有 http/https 页面的 page-hook（MAIN）与 content（isolated）脚本（`document_start`、`all_frames`），安装/更新后自动检测，无需逐站点授权；旧版本动态注册的脚本会在启动时清理。页面本身仍不能提升权限或伪造会话；手动绑定仍需用户在弹窗点选。扩展更新前已打开的页面请刷新一次。
- **协议协商**：扩展与 server 的 `hello/welcome` 交换 `proto` 与 `features`。旧扩展（proto 1）仍可读屏和运行命令（回落到 3 段内部 key、无 `lines` 元数据），但 `list_sessions` 会标注 `warnings: EXTENSION_OUTDATED`；server 与扩展请成对升级。
- **终端发现**：xterm 实例从元素向上/向对象图做有预算上限的 BFS 并校验 `element` 归属（多终端互不串台）；canvas 终端以「文字量 + 重绘次数 + 画布尺寸」阈值过滤，避免误报图表；hterm 直接按 `<x-screen>` 抓。
- **iframe**：`all_frames` + `match_about_blank` + `match_origin_as_fallback`，覆盖 `about:blank`/`srcdoc`/`blob:` 内嵌终端（很多堡垒机把终端放在动态 iframe 里）。
- **输入**：xterm 实例直接调 `coreService.triggerDataEvent(data, true)`（内部用户输入路径）；xterm DOM 兜底按 xterm 源码规则合成 `input(insertText)` + 带 `keyCode` 的 `keydown`；canvas/hterm 合成**完整真实按键序列**到隐藏 textarea —— `keydown → keypress → 更新 textarea.value + input 事件 → keyup`（`keyCode/which/charCode/code` 齐全、`composed: true` 可穿 shadow DOM、遵循 `preventDefault`），兼容只认 keypress 的老式处理器和只认 input 事件的 textarea 处理器。
- **读屏**：xterm 用 `buffer.active` 重建逻辑行（合并 `isWrapped`，带光标/alt screen）；canvas 用 hook 到的绘制模型按字体度量反推列网格；hterm 读行元素。
- **命令完成判定**：`run_command` 把任意命令（含多行、引号、UTF-8）base64 后包成一行 POSIX 包装器，在当前 shell 里解码、执行，并用带随机 `runId` 的显式记录界定结果：
  `WSM:<runId>:B!`（开始）/ `WSM:<runId>:E:<code>!`（结束，code 0–255）/ `WSM:<runId>:ERR:<kind>!`（包装器自身失败，例如没有 `base64`）。
  回显行里不含完整记录（记录在运行时由格式串拼出），因此不会被误判为结果；记录跨越终端软折行时按 `isWrapped` 元数据在有界窗口内拼接，半截状态码（`E:1` 还没变成 `E:123!`）不会提前完成。只有 BEGIN 与 END 之间的文本算命令输出；BEGIN 已滚出时返回 `truncated=true` 和原因，不猜测。

## 扩展弹窗

点击浏览器工具栏里的 **Web Shell MCP** 图标（绿色 `>_`）弹出窗口：

- 顶部：状态点（绿=已连上 MCP server、黄=已配置等待 server、红=未配对）+ 状态文字 + 刷新按钮
- 当前页面：当前标签页标题与 URL、已注入的页面框架数、探测到的终端总数
- 探测到的终端：按页面/框架分组列出**所有标签页**里的终端——模式标签（`instance` / `dom` / `canvas` / `hterm` / `dom-grid`）、终端 id、`cols×rows`、`alt`/`hidden`/`已确认` 标记；未确认的终端旁有「确认可写」按钮
- 手动绑定：点「点选终端区域」后在页面上点输出区（Esc 取消），再点输入框（Esc 跳过）。绑定后该页面会出现 `dom-grid` 终端；只保存结构选择器与页面路径，不保存终端文本
- 本地 SSH 中转：显示中转端口与 `ssh -p <port> relay@127.0.0.1` 命令，可复制命令/密码，或用 W Term / ssh:// / Xshell / iTerm2 深链接打开本地工具（协议未注册时请用复制命令）
- 诊断：扩展版本、注入框架数、终端模式统计、上次失败的方法与错误码；只显示计数与错误码，不含页面或终端内容
- 设置：直接在弹窗里填端口和 Token（同 `~/.web-shell-mcp/config.json`）点保存，扩展立刻重连；底部「选项页 ↗」打开完整选项页

页面本身不做任何 UI 注入。

## 手动绑定（无标准终端组件）

页面没有 xterm/canvas/hterm 可识别组件、但确实用普通 DOM 渲染终端时，用弹窗手动绑定，不需要写规则或自定义 JS：

1. 打开要绑定的页面（安装或更新扩展后先刷新一次）；打开弹窗，在「手动绑定」里点「点选终端区域」。
2. 页面上出现提示条；点击终端输出区域（点击某一行会自动扩展到包含多行的面板），Esc 取消。
3. 接着点击终端的输入框（如隐藏 textarea），Esc 跳过输入框（只读屏）。
4. 重新打开弹窗可看到绑定状态；`list_sessions` 会出现 `mode=dom-grid` 的会话。先用 `read_screen` 确认内容，再到弹窗点「确认可写」，之后 `send_input` / `run_command` 与其它模式一致。

约束与隐私：

- 只读当前 DOM 已渲染的文本行（块级元素分行、保留行内空格与空行），没有 scrollback、光标和备用屏状态；已知状态报 `screen=unknown`，不猜。
- 选择器最多 8 层、400 字符，只允许标签名、稳定 id/类名、`data-testid` 与 `:nth-of-type`；含长数字/哈希的 id 与类名会被剔除。匹配数不为 1 时拒绝绑定和读取，不会退化成全页猜测。
- 输入只发往已绑定的输入框；未绑定输入框时 `send_input` / `run_command` 返回 `INPUT_AMBIGUOUS`，不会按键到页面上的搜索框、登录框等其它控件。
- 绑定按站点来源 + 页面路径保存（`chrome.storage.local`），页面路径变化后视为未绑定，需要重新点选；可在弹窗「清除绑定」删除。
- 只保存选择器、来源路径和时间，不保存任何终端文本或页面内容。

## 本地 SSH 中转（把 web 终端接到本地 SSH 工具）

server 启动时会在 `127.0.0.1:47654` 起一个真实的 SSH 服务，把当前 web 终端镜像到本地 SSH 客户端：

```bash
ssh -p 47654 relay@127.0.0.1     # 密码 = ~/.web-shell-mcp/config.json 里的 token
```

- 用户名可以是 `relay`（自动选第一个已确认终端，没有确认则选第一个），也可以是 `list_sessions` 返回的 `s_...` 句柄（镜像指定终端）。
- 连接后进入备用屏，实时重绘 web 终端的可见文本与光标；本地按键原样回传到 web 终端（与 `send_input` 走同一把写锁，遇到 `SESSION_BUSY` 会提示）。
- 扩展弹窗「本地 SSH 中转」区会显示端口，并提供 `wterm://connect?...`、`ssh://`、`xshell://`、`iterm2://` 深链接按钮；深链接只带主机元数据，不含密码，且需要对应工具注册了该协议，未生效时用「复制命令」。
- 配置：`~/.web-shell-mcp/config.json` 里 `relayEnabled`（默认 `true`）与 `relayPort`（默认 `47654`，不能与 `port` 相同）。首次启动会在同目录生成 `relay_host_key`（0600）。
- 只镜像文本与光标：不还原颜色、鼠标上报、滚动历史、窗口尺寸变化；`vim`/`less` 等全屏程序会按当前视口重绘。
- exec 子通道（W Term 连接后自动执行的 `/proc/stat`、内存、loadavg 等主机监控）会交给 web 终端执行，并把真实输出与退出码返回给客户端；监控命令会短暂出现在 web 终端里，这是无法避免的，但连接不会再因此断开。
- iTerm2 默认不注册 `iterm2://`，点按钮通常只会把 iTerm2 唤到前台；请在 iTerm2 里把 `ssh://` 设为打开方式，或直接用「复制命令」粘贴 `ssh -p 47654 relay@127.0.0.1`。

### 不装 MCP 客户端也能用

中转和 MCP 跑在同一个进程里，但**不依赖 MCP 客户端**。手动启动（保持窗口打开）：

```bash
node "/解压目录/web-shell-mcp-server-vX.Y.Z/dist/index.js" --relay-only
```

后台常驻（关掉终端也不退出）：

```bash
nohup node "/解压目录/web-shell-mcp-server-vX.Y.Z/dist/index.js" --relay-only > /tmp/web-shell-mcp.log 2>&1 &
```

也可以设置环境变量 `WSM_RELAY_ONLY=1` 代替 `--relay-only`。

前提只有两个：扩展弹窗里填了同一份 `port` / `token`（状态变绿），浏览器里打开了终端页。之后：

- 本地 SSH 工具直接用 `ssh -p 47654 relay@127.0.0.1`；
- 如果之后还想让 AI 用 MCP 工具，让 MCP 客户端再启动同一个 server 即可，它会以 proxy 身份接入这个已在运行的进程，五个工具照常可用；
- 这个常驻进程退出前，MCP 客户端启动的进程不会抢占端口。

## 安装

### 从 Release 安装（免构建）

到 [Releases](../../releases) 下载对应版本：

- **`web-shell-mcp-extension-vX.Y.Z.zip`**：解压后，Chrome/Edge（≥ 120）打开 `chrome://extensions` → 开启开发者模式 → **加载已解压的扩展程序** → 选择解压出来的目录。建议把扩展固定到工具栏（点击 `>_` 图标弹出状态窗口）。
- **`web-shell-mcp-server-vX.Y.Z.zip`**：解压到任意目录（已内置运行依赖，无需 `npm install`，需要 Node.js ≥ 20）。MCP 客户端配置：

```json
{
  "mcpServers": {
    "web-shell": {
      "command": "node",
      "args": ["/解压目录/web-shell-mcp-server-vX.Y.Z/dist/index.js"]
    }
  }
}
```

- `SHA256SUMS.txt`：两个包的校验和。

配对：客户端启动一次 server 后生成 `~/.web-shell-mcp/config.json`（含 `port`、`token`）；点击扩展图标，在弹出的窗口「设置」区填入 `port` 和 `token` 保存，状态点变绿（`已连接 127.0.0.1:<port>`）即成功。

**自动检测（无需授权）**：安装/更新扩展后，打开或刷新任意 http/https 终端页；扩展会在 `document_start` 注入并自动识别终端。点击图标可查看探测结果；之后让 AI 调 `list_sessions`。

### 源码构建（开发）

```bash
npm install
npm run build
```

1. Chrome/Edge（≥ 120）打开 `chrome://extensions` → 开发者模式 → **加载已解压的扩展程序** → 选 `packages/extension`。
2. 在 MCP 客户端配置里加入（路径按实际修改）：

```json
{
  "mcpServers": {
    "web-shell": {
      "command": "node",
      "args": ["/Users/a5580/dev/web-shell-mcp/packages/mcp-server/dist/index.js"]
    }
  }
}
```

3. 客户端启动一次 server 后，`~/.web-shell-mcp/config.json` 会生成（含 `port`、`token`）。
4. 点击工具栏扩展图标，在弹窗「设置」里（或选项页）粘贴 `port` 和 `token` 保存，状态点变绿即配对成功。
5. 打开堡垒机终端页（安装/更新扩展后刷新一次）→ 点击扩展图标确认已探测到终端。
6. 让 AI 调 `list_sessions`。

打包发布产物：`npm run package`（输出到 `dist-release/`）。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `list_sessions` | 列出所有已连接浏览器/标签页/iframe 里的终端，返回不透明会话句柄（`s_...`，不要在客户端解析或缓存过期句柄） |
| `read_screen` | 读屏（默认可见区；`scrollback=true` 或 `view="history"` 含历史；`view="tail"` 读缓冲区末尾，不受用户滚动影响；`max_lines` / `max_bytes` 只保留最后 N 行或字节预算内的尾部）；`truncated=true` 时同时给出 `truncated_reason`（`HISTORY_LIMIT` / `WRAP_LOOKBACK` / `MAX_LINES` / `MAX_BYTES`）；返回光标、`alt_screen` 等元信息 |
| `run_command` | 执行 shell 命令，返回 JSON `{run_id, profile, output_mode, ok, exit_code, timed_out, truncated, output, delivery, interrupted}`；需先在弹窗对该目标点「确认可写」；`profile="posix"`（默认）或 `"powershell"`；`output_mode="normalized"`（默认）去除尾部空白，`"raw"` 保留用户尾部空格/换行；`on_timeout="report"`（默认）只报告超时，`"interrupt"` 额外发一次 Ctrl+C |
| `send_input` | 发送原样文本 + 命名按键（`enter`、`ctrl+c`、`esc`、`up`、`f1..f12`、`ctrl+a..z` 等），处理 sudo 提示、pager、vim 等交互；也可用有序 `actions`（text/key）替代 `text`/`keys`；结构化动作保留文本与按键边界，整批校验后才发送 |
| `wait_for` | 等输出出现匹配正则的新行（已在屏上则立即返回 `already_present=true`）；`match_mode="literal"` 改为精确文本查找，不做正则回溯 |

工作流：`list_sessions` → `read_screen` → `run_command`；卡在交互界面时 `send_input` + `read_screen`。

`run_command` 结果字段说明：

| 字段 | 含义 |
| --- | --- |
| `exit_code` | 命令退出码（POSIX 0–255）；只有看到完整 END 记录才给出，否则为 `null`。PowerShell 运行只在确实启动了原生进程时给出，纯 cmdlet 运行为 `null` |
| `profile` | 本次使用的命令环境：`posix` 或 `powershell` |
| `output_mode` | 本次使用的输出模式：`normalized` 或 `raw`；raw 只移除包装器引入的一个分隔换行，终端渲染仍可能无法逐字节还原 stdout |
| `succeeded` | 仅 PowerShell 运行：最后一条语句的 `$?` 成功状态；`false` 表示非终止错误，不影响 `ok`（命令本身已完成） |
| `output` | BEGIN 与 END 之间的输出；`truncated_reason` 说明为何不完整（`BEGIN_MISSING` / `OUTPUT_TOO_LONG` / `TIMEOUT`） |
| `delivery` | `not_sent`（未写入）/ `dispatched`（已写入）/ `unknown`（无法确认是否送达） |
| `timed_out` / `interrupted` | 是否超时、是否按 `on_timeout="interrupt"` 发过 Ctrl+C |
| `run_id` | 本次运行的随机 id，可用于对照屏幕上的 `WSM:<run_id>:...` 记录 |

写入未确认或超时后**不会自动重发**：先用 `read_screen` 核实，再决定是否重试。常见错误码：

| 错误码 | 含义与处理 |
| --- | --- |
| `STALE_SESSION` | 句柄已失效（标签页关闭、文档重载、终端重建、浏览器重连），重新 `list_sessions` |
| `SESSION_BUSY` | 另一个进程/客户端正在该终端执行命令或发送输入，等待并用 `read_screen` 观察 |
| `RUN_UNCERTAIN` | 上一次写入结果未知，先 `read_screen`（只有它能解除）；需要中断时 `send_input` 仍可发 Ctrl+C |
| `SHELL_UNCONFIRMED` | 该目标还没有在弹窗里确认成「可执行命令的 shell」；先点「确认可写」再重试 |
| `ALT_SCREEN` / `DECODE_FAILED` | 全屏程序占用或 shell 缺 base64 解码器，先恢复普通提示符或改用 `send_input` |
| `POWERSHELL_EXCEPTION` | PowerShell 命令抛出终止异常，前面的语句可能已执行；先 `read_screen` 核实再决定下一步 |
| `TIMEOUT` / `DELIVERY_UNKNOWN` | 命令可能仍在运行/可能已送达，禁止直接重发 |

## 限制与注意

- `run_command` 需要先在弹窗把目标确认为可执行 shell（`list_sessions` 显示 `confirmed=true`）；确认只对当前文档和终端代次有效，导航、实例替换或重新绑定后必须重新确认。`alt_screen=true`（vim/less/top 等全屏程序）会直接拒绝。canvas/hterm 模式拿不到 alt screen 状态，全屏程序里请用 `send_input` + `read_screen`。
- `run_command` 的 POSIX 包装器需要 shell 里能解码 base64（bash/sh/dash/ash/zsh + `base64`，Linux 堡垒机标配）。缺解码器时包装器只输出 `ERR:DECODE`，返回 `error_code=DECODE_FAILED`，不执行任何命令。
- `run_command` 的 PowerShell 包装器面向 PowerShell 7 与 Windows PowerShell 5.1（`profile="powershell"`）：命令以 UTF-8 base64 传入并用 `Invoke-Expression` 在当前会话执行；执行前清空 `$LASTEXITCODE`，未启动原生进程时恢复原值，因此不会把上一条命令的退出码算到本次；纯 cmdlet 运行不编造 `exit_code`，用 `succeeded` 表示成败。该路径尚未在真实 PowerShell 页面上验证，属于实验能力，首次使用请先跑无副作用命令确认。
- 命令默认超时**不再自动发 Ctrl+C**（`on_timeout="report"`），因为盲目中断可能打断别人的操作或留下半执行状态；需要中断时显式传 `on_timeout="interrupt"`。
- 单条命令解码后上限 48 KiB（编码后的发送行上限 70 KiB），超出直接返回 `COMMAND_TOO_LONG`，不会写入终端。
- canvas 终端读屏是**所见即所得**的视口文本重建：没有 scrollback 历史（`scrollback` 参数无效）、没有光标坐标；软折行不可知，输出里的行边界按物理行保留。滚动历史由页面自己的本地分页机制管理。屏幕上的 DOM 弹层（非 canvas 绘制）不会混入。
- xterm 实例读屏：可见区从 `viewportY` 开始只读所需行，`view="tail"` 改从缓冲区末尾（`baseY`）读，历史读取限制在最近 2000 行（`truncated_reason=HISTORY_LIMIT`），不再随 scrollback 总量线性变慢；用户向上滚动时读的是当前视口而不是底部。`view` 与 `scrollback` 取值冲突时直接报错，不会猜测。
- 会话句柄与浏览器文档绑定：页面刷新、iframe 重建、终端重新挂载都会让旧句柄失效；server 与扩展的协议版本需成对升级（旧扩展仍可工作，但会标注 `EXTENSION_OUTDATED`）。
- 同一终端同一时刻只允许一个写入者（由 owner 进程裁决，跨 MCP 客户端生效）；运行结束后若结果未确认，需先读屏再继续写入。
- `wait_for` 的正则在一个带超时预算的隔离上下文中执行（默认 1.5s）：非法模式返回 `PATTERN_INVALID`，灾难性回溯返回 `PATTERN_BUDGET_EXCEEDED`，不会卡死 MCP server；优先用字面量或简单模式。
- canvas/hterm 终端需要在其所属面板内找到唯一的隐藏输入框；若页面同时暴露多个无法区分的候选（例如两个相同的 textarea），输入会以 `INPUT_AMBIGUOUS` 拒绝，而不是猜一个。
- canvas 终端输入依赖页面处理合成键盘事件（绝大多数 jQuery/原生监听器都会处理；若页面校验 `isTrusted` 则无效——目前未见到此类堡垒机）。
- 云桌面（RDP/VNC 位图模式，`putImageData`/`drawImage` 整屏位图）不是文本终端，不做文本重建，不支持。
- 输出超过终端 scrollback 容量（xterm 默认 1000 行左右）会被截断（`truncated: true`）；canvas/hterm 只有当前视口。
- xterm DOM 兜底模式没有光标、没有 scrollback；后台标签页里 xterm DOM 渲染器可能不刷新导致抓屏滞后——实例模式不受影响。
- MV3 service worker 靠 WebSocket 心跳 + 重连保活，server 未启动时扩展每 2 秒重试。
- 修改 `packages/extension` 代码后需 `npm run build` 并在 `chrome://extensions` 里点重新加载（`manifest.json` 需要 Chrome/Edge ≥ 120）。
- 扩展在页面 `document_start` 自动注入所有 http/https 标签页与 iframe；安装或更新扩展前已打开的页面需要刷新一次才能获得脚本。
- 手动绑定只保存结构选择器与页面路径，不保存终端文本；`run_command` 仍需用户在弹窗确认「可写」。如只希望检测固定几台堡垒机，可在 `manifest.json` 里收窄 `host_permissions` 与 `content_scripts.matches` 后重新构建。
- 本地 SSH 中转只监听 `127.0.0.1`，只接受密码（= 本地配对 token），不开放密钥登录、端口转发、SFTP 或 subsystem；它服务的对象就是当前 web 终端，不额外持有远端凭据。
- 中转是文本镜像：不还原颜色、鼠标、滚动历史和窗口尺寸变化；`canvas`/`hterm` 模式按 300ms 轮询，`vim`/`less` 等全屏程序会按视口重绘，输入延迟明显高于本地终端。
- 中转与 MCP 工具共用同一把终端写锁：同一终端上同时运行 `run_command` 时，中转里的按键会收到 `SESSION_BUSY`，反之亦然；需要交互时请暂停另一侧的写入。多个本地 SSH 客户端同时连同一个中转会交替写入，建议一次只连一个。

## 安全

- 桥只监听 `127.0.0.1`，连接需 token（`hello` 握手，sha256 常数时间比较）；token 存于 `~/.web-shell-mcp/config.json`（0600）。握手角色分离：浏览器连接只应答请求，代理 peer 只能转发公开工具方法，角色不符会被断开；单条消息上限 4 MiB。
- 配置只在**文件不存在**时生成；文件损坏、JSON 非法或字段无效会直接报错退出，不会静默重建 token 让你重配对。首次创建使用独占写，多个 server 同时启动不会互相覆盖。
- `list_sessions` 默认只返回来源信息：URL 去掉查询串、片段和用户信息（保留 scheme/host/port/path），标题折叠空白并限长。
- 输入绑定只在终端自身面板内寻找唯一的隐藏输入框；出现多个无法区分的候选时返回 `INPUT_AMBIGUOUS` 并拒绝发送，绝不回退到整页搜索框/登录框。
- 扩展默认申请所有 http/https 页面的注入权限，这是自动检测的必要条件；只应从可信来源安装构建产物。更新扩展后建议刷新已打开的终端页，以加载新的 page hook 并清理旧动态脚本。
- SSH 中转只在回环地址监听，认证密码是本地配对 token（常数时间比较）；主机密钥保存在 `~/.web-shell-mcp/relay_host_key`（0600）。它不提供命令执行 API，只转发当前终端的输入输出。
- 建议客户端侧按需确认高危命令；所有经桥的命令天然出现在终端回显里，便于审计。

## 测试

```bash
npm test              # = build + test:unit + smoke + e2e:page + e2e:canvas + e2e:ext
npm run test:unit     # 离线单测（node:test）：标记切分/退出码/回显/解码失败/超时策略/工具层/SSH 中转与屏幕重绘，不需要网络或浏览器
npm run smoke         # MCP server + 假浏览器客户端（协议/标记/超时/按键/多进程 proxy）
npm run e2e:page      # headless Chrome + 真 xterm.js 6 测 page-hook（发现路径、DOM 兜底、换行合并、alt screen、视口/历史、重挂载）
npm run e2e:canvas    # headless Chrome + canvas 终端复刻页（xcloud 画法：逐字符 fillText、宽字符、光标、drawImage 复制）+ hterm 复刻页
npm run e2e:ext       # 全栈：真 Chrome 加载扩展（CDP Extensions.loadUnpacked）+ 真 MCP server + xterm 页与 canvas 页两个会话全流程 + 真实 SSH 客户端镜像与输入回传
```

`e2e:page` / `e2e:canvas` / `e2e:ext` 需要 macOS 上的 Google Chrome（或 `CHROME=/path/to/chrome`）。

## License

[MIT](LICENSE)
