# Web Shell MCP 开发交接书

面向 DeepSeek 和项目维护者 · 2026-12-22 · 基于 `main` / `cac7608c8ea1e487c197b061f27df02a106b8275` / v0.1.2

> **2026-12-24 变更**：用户明确要求取消逐站点授权。v0.5.0 起扩展对全部 http/https 页面静态注入并自动检测，本文档 P0-C、PR4 及后续关于 `optional_host_permissions`/站点授权的描述仅作历史参考；其余安全不变量（写锁、确认、输入目标唯一性、脱敏）仍然有效。v0.5.1 修复了手动绑定入口：`activeTab` 读取当前标签、pick 前页面钩子预检、失败原因在弹窗持久显示、Esc 立即取消并移除覆盖层、拒绝把整页背景保存为绑定。v0.6.0 新增本地 SSH 中转（`packages/mcp-server/src/relay/`）：`127.0.0.1:47654` 上的真实 SSH 服务把当前 web 终端镜像给本地 SSH 客户端并回传按键，密码为本机配对 token，不开放端口转发/SFTP，也不改变 MCP 的 5 个工具；v0.6.1 增加 `--relay-only`（`WSM_RELAY_ONLY=1`），可在没有 MCP 客户端时只跑 bridge + 中转。

**按产品查实现**　[读写组件与接入步骤](#11-实现入口与共用组件) · [68 个入口和场景](#12-按产品和入口实现) · [13 种命令环境](#13-命令环境逐项实现) · [交付示例与覆盖检查](#14-将单项方案交付为可验证的改动)

**第一项任务**：在 `packages/mcp-server/src/tools.ts` 中修复命令完成判断，先用文末的离线用例复现。随后处理会话归属与并发，再拆分适配器。全文中的版本号、协议、文件布局和性能目标均为开发建议，现有功能以第 1 节为准。全篇路径相对仓库根目录。

## 1. 现在能做什么

这个项目让 MCP 客户端操作用户已打开、已登录且明确授权的浏览器终端。保留现有的本机桥接和网页交互方式。扩大覆盖面最有效的做法是把 **页面如何显示文字、输入如何到达当前终端、远端如何报告命令结果** 分开验证。一个产品可以有多种实现，一个终端也可以运行不同的命令环境。

例如，同一个 GoTTY 可以选择 xterm 或 hterm，ttyd 可以处于只读模式，Azure Cloud Shell 可以切换 Bash 和 PowerShell。把这三种情况都标成“支持 xterm”会让调用者误判能否执行命令。官方资料见第 10 节。

### 1.1 现有路径

| 位置 | 已有职责 | 改动时注意 |
| --- | --- | --- |
| `packages/mcp-server/src/index.ts`、`config.ts` | stdio MCP、读取本机配置、启动桥 | 保留 stdio，日志走 stderr，不打印配对密钥 |
| `packages/mcp-server/src/bridge.ts` | 127.0.0.1 上的 WebSocket、配对、主进程与代理及接管 | 端口默认 47653。多个 MCP 进程共享浏览器连接，当前未共享命令锁 |
| `packages/mcp-server/src/tools.ts` | 五个工具、按键映射、包装命令、轮询、截取输出 | 当前完成判断和交互语义集中在工具回调，难以单测 |
| `packages/extension/manifest.json`、`src/background.ts` | MV3、连接桥、按标签页和框架转发 | Chrome/Edge 120+ 为项目声明的目标。当前两段静态脚本匹配所有网址 |
| `packages/extension/src/content.ts`、`src/page-hook.ts` | 隔离环境与页面通信、发现终端、快照和输入 | 后者为 1080 行经典脚本，直接引入 ES 模块会影响加载 |
| `packages/extension/src/popup.ts`、`src/options.ts` | 配对、列出终端和状态 | 目前弹窗每 1.5 秒刷新，尚无按站点授权和逐终端能力展示 |
| `scripts/` | smoke、三个浏览器测试、打包 | 四个测试脚本都写死了旧命令包装或标记样式。改协议要同步调整 |

### 1.2 现有四种模式和证据

| mode | 读取来源 | 输入方式 | 已知限制 |
| --- | --- | --- | --- |
| `instance` | xterm.js 的 `buffer.active`，合并软折行，可取历史、光标、备用屏 | 优先私有 `_core.coreService.triggerDataEvent`，再试 `input` | 实例需可达，读屏当前取底部，缓存的对象可能过期 |
| `dom` | `.xterm-rows` 或无障碍树 | `.xterm-helper-textarea` 上的合成事件 | 没有可读行也可能列出。只能看到已渲染内容 |
| `canvas` | 在页面记录 Canvas2D 绘字、擦除及复制，估算网格 | 猜测隐藏输入元素并合成按键 | 纯位图、仅字形纹理、独立 Worker 绘制没有可靠文字来源。图表会误报 |
| `hterm` | `x-screen` 内的 `x-row` 和开放 Shadow DOM | 与 Canvas 共用合成按键 | 至少两行才被发现，历史、光标和备用屏未知 |

仓库有真实 xterm.js 6.0.0 的页面测试代码，Canvas、hterm 和命令后端主要用模拟页面或脚本。`scripts/smoke.mjs` 中的“JumpServer test session”是测试字符串。**现有证据不足以把任一厂商的全部版本列为已验证。**

### 1.3 本轮实际验证

在已有依赖上使用 Node.js 24.21.0、npm 11.19.0 运行 `npm test`。server 和 extension 的 TypeScript 构建都通过。smoke 在申请 `127.0.0.1` 随机监听端口时遇到 `listen EPERM`。后续 `e2e:page`、`e2e:canvas`、`e2e:ext` 没有执行。这是本轮环境限制，不能据此判断浏览器测试通过或失败。没有连接任何真实服务器或客户终端。

下表是另外直接调用已编译函数得到的结果。使用内存 bridge、模拟 DOM 和缓冲区，解码失败用本地 `/bin/sh` 的同名函数模拟。它们覆盖逻辑分支，不代替真实浏览器、双进程或 PTY 测试。

| 编号 | 输入与观测结果 | 期望行为 |
| --- | --- | --- |
| R1 | 同行标记返回 123。标记中间折为两行或三行时，500 ms 后超时并向模拟桥发送中断 | 完整标记只匹配一次，返回 123，零中断 |
| R2 | 退出码 `123` 断为 `1` 和 `23`，返回 1 | 等到完整结束符，返回 123。半截不得报成功 |
| R3 | 模拟解码器返回 1，当前包装仍报告 0 | 报 `DECODE_FAILED`，不执行空内容或部分内容 |
| R4 | 两次独立 `registerTools` 共用一个模拟桥，同时执行两条命令并插入 `send_input`，三次写入均送出，随后一次超时中断 | 同会话只有一个写者。其他写请求明确返回忙 |
| R5 | 10000 行、视口起点 7、高度 2、无折行，`scrollback=false` 读取 10000 行并返回 9998、9999 | 可见区读 7、8。命令跟踪独立读尾部。两种读取都限制工作量 |
| R6 | 同一节点移除后列举，再挂回并列举，仍显示 t1，读屏却报 terminal not found | 重新挂载产生可读的新句柄，旧句柄失效 |
| R7 | 帮助中的 `keys: ["esc", ":q", "enter"]` 返回 unknown key | 现有用法分两次，先 `keys:["esc"]`，再 `text:":q", keys:["enter"]`。确认当前程序后才使用 |

## 2. 先修什么

### P0-A　命令结果可信度

涉及 `tools.ts:30–44, 165–259`，新增 `src/command/marker.ts`、`src/command/runner.ts`、`src/command/profiles/posix.ts`。先把当前行为提取到纯函数和可注入的时钟、快照、发送接口，再替换实现。

1. **完成边界**。现有 `findMarker` 判断拼接匹配起点大于等于上一行长度，真正跨行的起点落在上一行内。仅反转比较符仍会误读半截数字，而且无法覆盖三行、分帧和回显。改用带明确结束符的 BEGIN、END、ERR 记录。每次运行生成独立随机 runId，例如 16 字节随机值的十六进制表示。示意记录为 `WSM:<id>:B!`、`WSM:<id>:E:123!`、`WSM:<id>:ERR:DECODE!`。标记用于关联结果，不承担鉴权。
2. **区分回显和输出**。发送行中分开保存格式串与 id，运行时格式化生成记录，让回显不包含完整记录。先验证解码成功，再输出 BEGIN、运行命令并立即捕获状态、输出 END。解码失败只输出 ERR。保留原会话工作目录和变量语义，不擅自改为每次开启新 shell。使用每次运行唯一的临时变量并清理，验证多行、引号、空格和尾部换行。Base64 仅是编码，不能隐藏历史记录，也不能代替命令授权。
3. **有界解析**。输入使用物理行及 `wrapped` 元数据。已知软折行才合并，按单元格保留有意义的空格。未知折行时只在预期标记附近尝试连续行拼接，限定总字符数和行数，例如 128 字符、64 行，维护原始行列映射。不要把整屏去换行。只在读到完整后缀和合法状态码时完成，POSIX 要求 0–255。若两帧重叠，按快照代次扫描或用有界重叠窗口去重，不能把整屏无条件追加。
4. **截取**。保存首次命中的那一帧。BEGIN 到 END 之间才属于本次输出。无末尾换行的内容也保留，去掉包装器自己添加的分隔符。若 BEGIN 已滚出，标明 `truncated=true` 和缺失原因，只返回可归属的后缀。按需取一次受限历史补齐，拒绝把旧屏幕、回显或相似的 Base64 前缀当作结果。证据不足时返回 `OUTPUT_INCOMPLETE`，不要编造退出码。删除当前向前搜索 300 行和前 16 个编码字符的猜测逻辑。
5. **超时与取消**。用同一总预算约束预检、写入、等待和补读。每跳设置更短的内部超时，过期请求在实际写入前再检查。当前 deadline 在发送之后才开始，且捕获中断异常后仍声称已发送。建议默认 `on_timeout="report"`，允许用户显式选 `"interrupt"`。仅当还是原会话、仍持有执行权且未观察到完成时允许发一次中断。区分 `not_sent / dispatched / unknown`，永远不要自动重发原命令。失联或结果未知时保持待核实状态，不能直接放行下一条写入。
6. **最小回归**。R1–R3、空输出、输出无换行、标记分帧、同屏旧标记、截断、命令结束后立即清屏、备用屏、命令主动退出、不支持解码和取消。模拟脚本与真实 PTY 分开测，避免两端复制同一段正则导致共同误判。

### P0-B　会话归属与并发

涉及 `bridge.ts:117–204, 322–389`、`tools.ts:86`、`background.ts:52–100, 171–210`、`content.ts`、`page-hook.ts:149–161, 795–803, 867`。

- **稳定路由**。当前 `c1:12:0:t1` 会随进程、文档和页面计数器重启而复用。主进程签发不透明 session，内部映射到 `ownerEpoch + browserConnection + tabId + frameId + documentId + terminalGeneration`。身份从连接、浏览器 sender 和本地注册表取得，页面标题和 URL 不能参与授权。相同活动对象重复列举返回同一句柄，导航、移除、实例替换、主进程接管都使旧句柄失效。无法证明连续性时要求重新列举。旧句柄绝不能自动指向新目标。
- **节点生命周期**。R6 的原因是清理了 `idToEl`，但 `elToId` 仍返回旧编号。移除时同步废弃双向映射、实例缓存和订阅，重新挂载重发编号。每次写入重验 `isConnected`、元素归属和实例身份，避免直接使用仅通过 `isUsable` 的缓存。若页面在同一实例内切换主机，优先使用站点提供的会话变更通知。没有信号时无法证明远端身份，提示重新确认目标。
- **主进程独占写入**。把完整 `run_command` 的调度放到 owner，proxy 转发整次操作，不能仅给单个 `input` RPC 加锁。owner 按内部目标键维护 `{runId, callerId, epoch, state, expiresAt}`，callerId 由本地连接确定。预检前原子取得锁，普通 `send_input` 也走同一入口。读屏与等待可并行，不同终端可同时执行。取消限同一调用方同一 runId。拒绝 proxy 直接走旧的底层写 RPC。
- **断线**。旧 Port 断开只在 `frames.get(key) === fc` 时删除记录，同时清理自己的 pending。content 监听断开，退避重连并重新登记。扩展更新导致上下文失效时提示刷新。异步回包携带原 socket 与 connGen，禁止旧请求发给新连接。owner 的 pending 绑定目标 socket、id、请求类型，断线立即拒绝对应项。接管后不恢复未知写任务。
- **状态机**。`idle → validating → dispatched → waiting → completed`。发送前失败可释放锁，发送后失联、超时或取消未确认进入 `uncertain`，只允许读屏、核实和受控结束。核实后手动解除，或确认原任务已结束后由状态机解除。过期清理不能误删后继任务的锁。

### P0-C　站点授权和输入准确性

以下为源码审查发现和设计要求，未对真实站点进行安全测试。

| 现状 | 实施要求 | 回归条件 |
| --- | --- | --- |
| manifest 在全部网址的全部匹配 frame 静态注入，`page-hook.ts:1065` 无条件安装绘制钩子 | 采用 `optional_host_permissions` 和 `scripting`。用户从弹窗授予具体站点权限后动态注册两段脚本，使用不同 id 和 world。撤掉原全站静态注册。站点授权与当前会话允许写入分开 | 未授权网站无注入、无扫描、无 Canvas 补丁。撤销时马上拒绝读写，注销未来注入并清理当前实例 |
| `content.ts` 与 MAIN 通过同页消息传递，页面能接触这些数据 | 以扩展后台为权限边界。只允许列举、读屏、授权写入等固定消息，校验方向、负载、大小和文档身份。关联 id 仅用于配对请求。页面数据一律视为不可信，不能触发特权操作 | 异常回包、过期响应和页面自报身份不改变授权，终端文本中的指令只作数据 |
| `findCanvasKeyTarget` 向上搜索后可选整页隐藏字段或当前焦点。`syntheticKeyInput` 无法确认远端接收 | 只在当前终端已确认的根节点或用户绑定的输入框中选择。排除密码、搜索、禁用、只读及无关表单。多个候选无唯一归属则只读。尊重 keydown 和 keypress 的取消结果 | 双分屏、旁边有搜索框或登录框时，非目标输入次数为零。事件发出只能报告 dispatched |
| 现有连接共享 token，消息处理未严格区分 peer 和浏览器 | 绑定握手角色。浏览器只响应所属请求，peer 只调用公开转发方法。双方完成身份校验后再分发业务。保留回环监听，限制消息长度及并发数。遇到未知端口服务不直接交出长期密钥，采用经过评审的本地双向配对机制 | 未配对、角色不符、超限、晚到的响应均不改变任务状态。不同配对版本不得静默降级 |
| 完整 URL、标题跨层返回，配置读取失败可能重建密钥 | 默认仅展示来源和用户别名，去除查询、片段、用户信息和敏感路径。配对信息仅限可信扩展上下文，配置缺失才初始化，损坏则报错，处理并发首次创建 | 日志和诊断包不含 token、原始 URL、屏幕、命令、密钥及客户标识。口令和 MFA 交由人输入 |

授权跨域 iframe 时分别校验顶层站点和终端 frame 的来源。`about:blank`、`srcdoc`、`blob:` 仅在浏览器能提供可靠归属且已获授权时启用。已有页面若错过 document_start，提示刷新以获得完整 Canvas 记录。注销动态脚本不会清理已执行的脚本，需实现 `dispose()`，只恢复仍由本扩展拥有的补丁，无法恢复时停止采集并提示刷新。

## 3. 兼容架构

### 3.1 分层和能力

保留两套 npm workspace。先在 extension 内拆分模块，用轻量打包器将 `page-hook.ts`、`content.ts`、`background.ts`、`popup.ts`、`options.ts` 分别打成独立 IIFE，保持原 `dist/*.js` 路径，目标 Chrome 120，禁止运行时拉取代码。保留 `tsc --noEmit` 的严格检查，打包前清理自身输出。server 保持 NodeNext。公共协议可先放在独立 JSON Schema 加两个使用方的契约测试中，再根据实际复用引入共享包。若采用 workspace 共享运行时包，必须让 `scripts/package.mjs` 生成的独立 ZIP 也能解析它。

| 建议新增位置 | 职责 |
| --- | --- |
| `packages/extension/src/discovery/{roots,registry,identity}.ts` | 只遍历一次文档及开放 Shadow Root，缓存候选、去重、分配实例代次 |
| `packages/extension/src/adapters/{xterm-instance,xterm-dom,hterm,canvas2d,dom-grid}.ts` | 只负责检测、读取、订阅与释放，不解析远端 Shell |
| `packages/extension/src/input/{xterm,keyboard,binding}.ts` | 在已获准的目标上选择唯一输入策略，区分普通文本、组合键和命名键 |
| `packages/extension/src/policy/{grants,redaction}.ts` | 在后台校验来源、文档、会话、授权时限并脱敏 |
| `packages/mcp-server/src/{sessions,scheduler,protocol}.ts` | 句柄、独占写入、协议协商和校验 |
| `packages/mcp-server/src/command/{runner,marker,profiles/*}.ts` | 预检、命令环境、完成判断、取消与结构化结果 |
| `tests/{unit,fixtures,contract,products}/` | 离线回归、页面样本、跨进程契约、真实产品验证记录 |

建议接口如下，保留原 mode 值用于兼容。`HTMLElement` 只存在于页面内部，传给后台的对象必须是可序列化数据。

```ts
type TerminalScreen = "normal" | "alternate" | "unknown";
type ShellProfile = "posix" | "powershell" | "cmd" | "fish" | "interactive" | "unknown";
type View = "viewport" | "tail" | "history";
interface Snapshot {
  revision: number;
  view: View;
  screen: TerminalScreen;
  lines: Array<{ text: string; wrapped: boolean | null }>;
  cursor: { x: number; y: number } | null;
  cols: number | null;
  rows: number | null;
  truncated: boolean;
  stale: boolean;
}
interface Candidate {
  root: HTMLElement;
  renderer: string;
  evidence: string[];   // 固定枚举，例如 rows-present，不放页面原文
  confidence: "confirmed" | "probable" | "weak";
}
interface Reader {
  detect(root: Document | ShadowRoot): Candidate[];
  read(c: Candidate, view: View, limit: { rows: number; bytes: number }): Snapshot;
  subscribe?(c: Candidate, invalidate: () => void): () => void;
  dispose(c: Candidate): void;
}
type Action = { kind: "text"; value: string } | { kind: "key"; name: string };
interface Writer {
  canBind(c: Candidate): "unique" | "ambiguous" | "unavailable";
  dispatch(c: Candidate, actions: Action[], signal: AbortSignal):
    Promise<{ delivery: "not_sent" | "dispatched" | "unknown" }>;
}
```

**选择顺序**

1. 在获准的文档内，先查站点主动提供的公开终端接口，再找有元素归属证明的实例，再查可读行，最后考虑 Canvas2D 文本模型。站点接口也需后台授权。新适配器可通过注册表加入，禁止按域名直接宣布可写。
2. 同一渲染根的多个候选按证据选一个主读源，例如 xterm 实例优先于它自己的辅助 DOM。用元素身份与根归属去重，分屏内相邻终端各保留一个。读取失败可以换读源并更新能力，**已经尝试发送后禁止切换通道重发**。
3. 输入、读屏、历史、备用屏、远端类型、站点授权分别记录。`normal` 只说明缓冲区类型，无法证明处于提示符。`unknown` 不转换为 `false`。进入备用屏、页面隐藏失去可信焦点、目标更换或存在未提交输入时暂停自动命令。无可靠状态时允许用户在弹窗核对并确认本会话当前操作，不能靠提示符正则自动放行。
4. 没有实例但 DOM 可读时允许读屏。可唯一绑定且页面允许输入时才启用交互。对只读服务或只接收可信人工事件的网页，说明原因并让使用者手动接管。禁止绕过浏览器、堡垒机或站点策略，不接管业务 WebSocket、登录态或私有协议。
5. 没有通用读源时，提供**手动绑定**。在扩展弹窗中选择当前已授权 frame，用户点选输出区域及对应输入区，预览提取出的非敏感示例并确认。只保存经过约束的定位规则和适配器参数，禁止自定义 JS、任意事件脚本或页面内容持久化。每次导航重新校验，匹配数不为一时保持只读。

### 3.2 渲染器优先级

| 优先级 | 路线 | 实施细节与停止条件 |
| --- | --- | --- |
| P1 | xterm.js 4/5/6，DOM、Canvas、WebGL 渲染组合 | 逐版本验证实际存在的 API。优先 `Terminal.input` 和 `buffer.active`，不调用 `write` 模拟用户输入。私有接口仅在明确支持的旧版、公开 API 缺失且未发生写入时启用，单独开关。WebGL 若有可读实例仍走实例路线 |
| P1 | xterm DOM、辅助树 | 验证结构、可读行和输入归属。没有行时展示“已发现，暂无读源”，不自动开启网页的辅助模式。过滤辅助树重复提示和隐藏副本 |
| P1 | hterm、历史 GoTTY | 分开验证实际 hterm 和复刻页。覆盖 iframe、开放 Shadow Root、虚拟滚动与只有一行的初始提示符。保留空白行，行列未知不要报 0 为精确值 |
| P1 | 自研 Canvas2D | 记录绘制变换、像素比例、字体、裁剪、缩放和尺寸重置。修复三参数 `drawImage(image,dx,dy)` 当前忽略偏移的问题。目标画布只有复制操作时允许从已跟踪源初始化。按字素与测量宽度处理中文、组合音标及 emoji。网格和重复绘制不足时只给候选 |
| P2 | Shell In A Box、AjaxTerm 类 DOM 网格 | 用真实页面确认输出根、行分隔、span、光标覆盖和空格保留规则。独立验证输入路径。通用 `pre`、日志窗口和代码编辑器不能单凭等宽文字成为可写终端 |
| P2 | jQuery Terminal、命令面板、交互式 REPL | 独立处理输出区与编辑区，优先受支持的组件接口。默认仅交互，除非另有可验证的 Shell 能力 |
| P2 | WebAssembly、Ghostty Web 等 | 接口存在时复用 Reader 契约，面向实际版本验证。无公开缓冲且仅有图像时停止，不凭 API 名称或画布形状猜测 |
| P3 | 位图控制台、独立 Worker 绘制、封闭组件 | 优先站点提供的文本接口或辅助视图。可另立用户主动触发、本地处理、限定区域的只读 OCR 实验，明确低置信度。禁止由 OCR 决定命令完成、退出码或自动输入 |

### 3.3 命令环境分离

| 环境 | 初始支持策略 | 升级到可靠执行的验证 |
| --- | --- | --- |
| Bash、POSIX sh、dash、BusyBox ash、zsh | 先实现 posix profile。由用户或受信配置选择，可在用户同意的测试终端中做一次无副作用能力检查 | 验证实际可用的解码方式、引号、多行、非零状态、路径保持、无回显和 shell 选项差异。不适配时回到交互 |
| PowerShell 7、Windows PowerShell 5.1 | 单独适配，禁止套用 POSIX 包装 | 分开报告 PowerShell 成功状态、异常、原生进程退出码。验证 Unicode、非终止错误与旧 `$LASTEXITCODE` 残留，无二者混用 |
| cmd.exe、fish | 先支持交互，分别开发独立 profile | 验证转义、代码页、变量扩展时机及各自的状态语义。无法确定时保持交互 |
| 网络设备 CLI、数据库客户端、Python REPL、容器交互程序、BMC 串口 | `interactive`，以读屏、输入、等待为主 | 禁止盲发探测、Base64 包装或自动中断。提示符回归只表示界面变化，不等于命令成功 |
| vim、less、top、密码、MFA、选择器 | 暂停自动运行，允许授权的普通交互，秘密由人工录入 | 退出程序或恢复正常提示符后重新确认。禁止采集或保留认证内容 |

命令环境随会话切换。进入嵌套 SSH、容器、新 shell 或远端重连后，旧 profile 应失效或要求重新确认。长命令先按编码后的字节数检查配置上限。传输分片不解决远端单行长度限制，超限应在写入前返回 `COMMAND_TOO_LONG`。

## 4. 产品验证计划

每个产品的具体实现、降级与验收见第 11–14 节。表中的腾讯云 CloudShell 名称待核实，不能与已确认的 OrcaTerm 重复计数。行云品牌按 B05 核对具体产品。

以下为**待测队列**，按开源可复现性、架构差异和运维场景排序。优先级不表示市场占有率。产品名只用于组织样本，不假设厂家内部渲染器。

| 批次 | 产品或场景 | 最有区分度的验证项目 |
| --- | --- | --- |
| A1 | ttyd | 默认只读与管理员明确允许写入的两种配置。分别核实前端事件和后端实际输入 |
| A1 | GoTTY 原版及维护分支 | 分开记录仓库、版本与 `xterm/hterm` 选项，验证同产品双渲染器 |
| A1 | WeTTY、WebSSH（huashengdun）、Sshwifty | 实例可达与不可达、断开重连、多标签页、中文及特殊键 |
| A2 | JumpServer Luna / Koko、Teleport Web UI | 以自有测试环境验证多资产、多分屏、iframe、切换资产、会话失效和审计策略。Luna 与 Koko 分别记录版本 |
| A2 | 1Panel、宝塔 / aaPanel、Cockpit、Webmin | 同站点的主机终端、容器终端与编辑器共存，侧栏切换不误输入 |
| A2 | Portainer、Rancher、Kubernetes Dashboard、OpenShift Web Console | Pod/容器切换、重建、非 shell 进程、最小镜像缺少解码工具、日志页负例 |
| A2 | Proxmox VE、虚拟化管理台 | 分开测试节点 Shell、容器 Console、串口与 noVNC 图形控制台。逐入口评级 |
| B1 | code-server、VS Code Web、GitHub Codespaces、JupyterLab Terminal | 隐藏面板、多个终端、销毁重建、编辑器与 Notebook 输出误报 |
| B1 | AWS CloudShell、Google Cloud Shell、Azure Cloud Shell | 仅用获准测试账号。验证域名及子框架授权、超时后会话变更、Azure 两种 Shell |
| B1 | 阿里云 Cloud Shell / Workbench、腾讯云 CloudShell / OrcaTerm、华为云 CloudShell / 云堡垒机 | 按实际可用入口记录区域、浏览器、跨域嵌套、只读权限、断线与重新授权 |
| B2 | 齐治、行云、安恒、深信服、绿盟、天融信、客户自研堡垒机 | 先拿脱敏诊断与授权测试页，区分 DOM、文字绘制和远程图形，缺样本列待测 |
| B2 | Shell In A Box、jQuery Terminal、Ghostty Web、定制 HTML 终端 | 验证新适配器能否脱离具体域名工作，手动绑定和只读降级是否可靠 |
| C | Apache Guacamole、noVNC、RDP/VNC、iDRAC、iLO、IPMI KVM | 按具体入口先判断是否有可信文本源。即使后端是 SSH，页面也可能只呈现图像。纯图像默认不支持自动执行 |

**评级按每个组合单独填写**。U 未测试，L0 已测无可用能力，L1 可准确发现，L2 可可靠读当前屏，L3 在 L2 上验证输入准确且仅到达目标一次，L4 在 L3 上验证输出、退出码、超时与取消。只读产品达到 L2 即可满足其配置预期。终端模型历史、光标和备用屏作为独立字段，不从等级推断。

真实产品记录模板，建议存入 `tests/products/<product>/<version>/<case>.json`。下例仅为占位，不能计入测试结果。

```json
{
  "product": "ttyd",
  "version": null,
  "deployment": "read-only",
  "entry": "terminal",
  "browser": null,
  "os": null,
  "renderer": null,
  "shell": null,
  "extensionVersion": null,
  "serverVersion": null,
  "level": "U",
  "capabilities": { "read": null, "write": null, "history": null, "screen": "unknown" },
  "cases": [],
  "testedAt": null,
  "evidence": [],
  "limitations": []
}
```

每轮给出计划组合总数、已测数、各等级数量、未测原因及证据路径。另报“达到目标等级的组合数 / 已测组合数”，同时列出未测数量。模拟页单列。样本增加后重新计算，不声称覆盖全市场。

## 5. 五个 MCP 工具如何演进

先保留五个工具名和已有必填参数。不要在一次提交中同时更换工具名、会话格式和所有返回结构。保留文本结果，同时按 MCP 客户端协商版本增加 `structuredContent` 和 `outputSchema`，保证文本中包含等价信息。原成功 JSON 的字段继续保留，新增字段只追加。旧版无法表达的未知状态必须明确提示升级，不能伪装成已确认成功。

| 工具 | 建议增量 | 关键语义 |
| --- | --- | --- |
| `list_sessions` | `capabilities`、`screen`、`profile`、`warnings`、`partial` | 只列获准站点。区分未连接、未授权、无终端、部分 frame 超时。候选单独显示，不颁发可写句柄 |
| `read_screen` | `view`、`max_lines`、`max_bytes`、`since_revision` | 默认 viewport，旧 `scrollback:true` 映射 history。参数冲突明确报错。无历史时说明实际返回视口。返回是否截断及陈旧 |
| `send_input` | 可选有序 `actions` 与 `delivery` | 保留旧的先 text 后 keys。actions 与旧参数互斥。命名键走白名单，用 `Object.hasOwn` 校验。整批预校验再派发，不把 CRLF 重复解释为两次提交 |
| `run_command` | `profile`、`on_timeout`、`run_id`、`completion`、`output_source` | 调用参数不能扩大后台授权。仅对已确认的环境启用。非零退出是已完成的业务结果，桥错误、超时和不确定另报。网页合并输出不能承诺分离 stdout/stderr |
| `wait_for` | `match_mode`、`scope`、`after_revision` | 保留既有正则语义。新增字面量查找，支持只看新增内容。视口重绘与重复行无法区分时返回不确定，避免把历史同名行算作新事件 |

建议在 0.2 先把诊断放到扩展弹窗，展示授权状态、frame、检测规则编号、行数、输入绑定原因、上次失败码和版本。不含原始页面或终端内容。确有需求再增加 `diagnose_session`、`cancel_run` 等工具，目前 `scripts/smoke.mjs` 有工具数等于 5 的断言。

**示例响应内容**，快速区分“可读”“可交互”和“可运行”。

```json
{
  "session": "s_example",
  "mode": "canvas",
  "screen": "unknown",
  "profile": "unknown",
  "capabilities": {
    "read": true,
    "history": false,
    "cursor": false,
    "send_input": false,
    "run_command": false
  },
  "warnings": ["INPUT_AMBIGUOUS", "SHELL_UNCONFIRMED"]
}
```

| 错误码 | 调用方处理方式 |
| --- | --- |
| `PERMISSION_REQUIRED`、`READ_ONLY` | 在弹窗检查授权和站点策略。不得由模型自行扩大权限 |
| `STALE_SESSION`、`TARGET_CHANGED` | 重新列举并核实目标。不能将未完成命令重新发送到新会话 |
| `INPUT_AMBIGUOUS`、`NO_TEXT_SOURCE` | 人工绑定或保留只读。不要试发探测文字 |
| `SESSION_BUSY`、`RUN_UNCERTAIN` | 等待已有任务，或读屏核实。不得自动中断他人的操作 |
| `SHELL_UNCONFIRMED`、`ALT_SCREEN`、`DECODE_FAILED` | 确认当前程序、操作环境和 profile。不要自动试遍所有 Shell |
| `TIMEOUT`、`DELIVERY_UNKNOWN`、`OUTPUT_INCOMPLETE` | 返回 `run_id`、是否可能已发送、已知结果及截断状态。禁止自动重试有副作用的操作 |
| `PATTERN_INVALID`、`PATTERN_BUDGET_EXCEEDED` | 返回短错误说明，允许改用字面量匹配 |

**协议升级**。将应用版本、MCP 协议版本和本地 bridge 协议版本分开。bridge `hello/welcome` 协商版本与 features。遇到旧扩展，指导更新并按已知能力限制读写，不提供跨代的无保护写路径。新 session 是不透明字符串，调用方直接复用，删除 `bridge.ts`、`background.ts` 和测试里依赖字符串拆分的代码。`scripts/ext-e2e.mjs` 还依赖完整 URL、`alt_screen=false` 和标题，改为按结构化数据和测试别名选目标。升级须更新 README，特别说明默认站点权限和超时策略变化。

## 6. 性能与长期运行

| 路径 | 当前成本 | 改造和验证 |
| --- | --- | --- |
| 实例读屏 `page-hook.ts:871–900` | 每次遍历全部历史，最后过滤。调到历史位置时结果仍是底部 | viewport 从 `viewportY` 开始，tail 从 `baseY` 开始，history 从受限窗口开始。只取所需物理行，首行是折行时向前回溯有限行，标识首部截断。光标所在缓冲行用 `baseY + cursorY` 换算，视口外返回 null |
| 全页探测 `page-hook.ts:65–180,753–769` | 对象搜索最多出队 60000 次，每对象可枚举大量字段。xterm 和 hterm 分别全页扫描 | 仅授权终端页执行。复用根索引，增量观察节点变动，按时间、队列长度、属性数三重限制。避免读取未知 getter。优先已知元素和公开实例，超预算降级或分片重试 |
| Canvas 模型 `page-hook.ts:238–295,418–435` | 单模型超过 8000 项丢最早 2000 项。强引用集合主要靠 list 清理，脱离文档画布也可能保留 | 对已授权画布按行和脏区缓存，设页面总量上限、定期释放和撤权清理。截断必须可见。监测 200×60 和高 DPI 重绘，避免完整密集屏丢字 |
| `tools.ts:184–193,306–326` | 运行约每 150 ms 取屏，等待约每 200 ms 取完整历史 | xterm 用 `onWriteParsed`、`onResize` 和滚动事件标脏，DOM 用 MutationObserver，Canvas 用变化序列。无变化只返回 revision，同一会话读请求合并。不可订阅时自适应轮询，结束或断开释放 |
| 正则与消息 | `wait_for` 在主线程直接执行调用方正则，读屏和输入缺少统一上限 | 为 pattern、文本、行数、单帧大小设限。保留 JS 正则时放独立 Worker，超时终止并回收。普通定时器不能打断同步正则。按 UTF-8 字节截断，避免切断字素 |
| 状态刷新和重连 | 弹窗刷新全量 frame，WS 固定 2 秒重连。list 超时在 content 为 8 秒、后台为 2.5 秒，弹窗更短 | 弹窗先读注册表缓存，手动刷新再探测。按剩余时间设置预算，取消向下传递。重连加抖动和退避，配对失败显示原因。服务工作线程重启重新登记 |

**建议首轮门槛，尚未测得**。固定浏览器和设备，记录版本、预热次数、样本数、p50/p95 与读行调用次数。至少 30 次稳定采样。若环境差异大，优先用确定性计数验收。

- 10000 行无折行、24 行高，viewport 和 tail 的 `getLine` 各不超过 26 次。首行软折行时设置额外固定上限。普通读屏不随历史总量线性增长。
- 同一站点 10 个终端连续列举 100 次，稳定期重复数为 0。卸载重建 100 次后，活动注册表、监听器和 pending 回到基线。闲置无订阅时不再拉取完整快照。
- 负样本含代码编辑器、聊天框、密集图表、日志、登录页、只读终端，同页双终端交错 100 次。误写、重复提交、越权写入、写入旧会话均为 0。任一非零即停止发布。
- 历史首版可先限制 2000 行或 256 KiB，先到为准。确认 MCP 客户端和桥的上限后调整。保留 `run_command` 原有 60000 字符输出兼容上限并明确截断原因。

## 7. 给 DeepSeek 的分批任务

每批独立提交，记录改动文件、复现方法、测试结果和剩余风险。以下是建议里程碑，不是已经发布的版本。

| 顺序 | 目标和改动 | 合并条件 |
| --- | --- | --- |
| PR 1 · 0.1.x | 加 `node:test` 离线测试，修 R1–R3、R7，更新四个模拟后端和帮助示例。分离 marker、POSIX profile 与工具层 | 所有标记切点、状态码、回显、解码失败和未知完成用例通过。新增 `npm run test:unit` 不依赖网络或浏览器 |
| PR 2 · 0.1.x | 修 R5、R6、实例归属、旧 Port 注销和延迟回包 | 视口与尾部独立测试。节点重挂、快速导航与双分屏无串台 |
| PR 3 · 0.2 | owner 统一调度、协议协商、句柄代次、超时取消、结构化结果 | R4 在独立进程复核，接管、桥重连和写入确认丢失时不重放。更新 session 格式相关测试 |
| PR 4 · 0.2 | 站点授权、撤销、后台校验、输入绑定、配对与脱敏 | 未授权页面无注入。拒绝模糊写入、只读写入、旧授权与不匹配响应。真实扩展测试先完成授权再开页 |
| PR 5 · 0.3 | 引入扩展打包，原样迁移四种适配器，再替换选择逻辑与性能热点 | 先证明旧行为可回归，再逐项打开新策略。ZIP 解压后无需源码、开发依赖或外部脚本 |
| PR 6 · 0.3 | A1 真实测试环境、A2 首批、手动绑定、脱敏诊断 | 至少 ttyd 两种权限、GoTTY 两种渲染器和一个多会话入口有版本化证据。无样本则维持 U |
| PR 7 · 0.4+ | PowerShell、DOM 网格、其他终端和 B/C 队列 | 每个新适配器有正样本、相似负样本、销毁测试及独立开关。真实结果与实验能力分开发布 |

**发布维护**。目前 `packages/mcp-server/src/index.ts` 仍自报 0.1.0，而根包、server、extension、manifest 为 0.1.2。改为构建时生成版本常量，CI 校验所有版本及锁文件。`scripts/package.mjs` 在临时目录用范围依赖重新 `npm install`，应从锁定的生产依赖树生成独立包，并检验解压运行、两份 ZIP 校验和、无配置文件和凭据。该脚本会清空 `dist-release/`，只在独立构建目录或 CI 中执行发布验收。保留上一对可回退的 server 与 extension，回退时撤销新凭据、关闭在途写入并重新配对。

## 8. 测试执行说明

### 8.1 现有命令

已有依赖可直接 `npm run build`。干净检出在可安装依赖的环境执行以下命令。

```bash
npm ci
npm run build
npm run smoke
npm run e2e:page
npm run e2e:canvas
npm run e2e:ext
```

现有 `npm test` 串行执行 build 和上述四个套件，任一失败后续不会执行。浏览器测试默认使用 macOS 上的 Google Chrome，也可指定 `CHROME` 可执行文件。smoke 和浏览器测试均需要允许监听回环端口。完整扩展测试还要验证所用 Chrome 构建支持脚本中的扩展加载方式。测试用临时浏览器配置、独立 HOME 和随机端口，不复用个人配对配置。

### 8.2 离线复现 R1、R2

以下脚本只适用于本次基线的包装格式。在仓库根目录构建后直接运行。它调用实际工具回调，模拟页面快照，不会创建 WebSocket 或执行远端命令。修复后将这些输入转成纯函数断言，测试新标记时更新假终端，不能继续依赖旧正则。

```bash
node --input-type=module <<'JS'
import { registerTools } from './packages/mcp-server/dist/tools.js'
for (const [name, render] of Object.entries({
  normal: tag => tag + '123',
  tagSplit: tag => tag.slice(0, 8) + '\n' + tag.slice(8) + '123',
  exitSplit: tag => tag + '1\n23',
  threeRows: tag => tag.slice(0, 5) + '\n' + tag.slice(5, 10) + '\n' + tag.slice(10) + '123'
})) {
  let screen = 'ready'
  let interrupts = 0
  const handlers = {}
  const bridge = {
    async requestSession(session, op, p) {
      if (op === 'input') {
        if (p.data === '\x03') interrupts++
        const tag = p.data.match(/__WSM_[a-f0-9]+__/)
        if (tag) screen = p.data.trim() + '\nhello\n' + render(tag[0]) + '\n$ '
        return { mode: 'fixture' }
      }
      return { text: screen, mode: 'canvas', cols: 80, rows: 24, altScreen: false }
    }
  }
  registerTools({ registerTool(name, schema, fn) { handlers[name] = fn } }, bridge)
  const result = await handlers.run_command({
    session: 'fixture', command: 'synthetic', timeout_ms: 500
  })
  console.log(name, result.content[0].text.split('\n')[0], { interrupts })
}
JS
```

基线应依次观察到 123、超时、1、超时。修复后的对应完整记录都应得到 `exit_code=123`、`output="hello"`，且 `interrupts=0`。

### 8.3 必须新增的集成测试

| 套件 | 场景 | 通过条件 |
| --- | --- | --- |
| 命令解析 | 每个字符位置折断，宽度 8/16/40/80/120，0/1/9/10/123/255，退出码后缀延迟，回显关闭，清屏和历史不足 | 只接受完整结果，字符不丢不重复，无法恢复时明确标记截断或未知 |
| 真实 PTY | 隔离测试机上正常与缺解码器的 shell，中文、引号、多行、空格、无末尾换行、工作目录延续 | 与 PTY 基准对照输出和状态。模拟器通过不能代替此项 |
| 路由与恢复 | 两个 MCP 进程、两个浏览器、同页两终端、同 frame 重载、后台重启、owner 退出、写后断线 | 每项写操作最多派发一次，旧句柄失败，跨会话互不影响 |
| DOM 与 Canvas | 真实 xterm 多版本，开放 Shadow Root，动态 iframe，DPR 1/2，缩放、裁剪、偏移复制、字素簇、输入法、焦点转移 | 正样本读屏与基准一致，输入只到目标。强制只读时零写入 |
| 权限与隐私 | 撤销授权、子框架无授权、登录弹窗、token 缺失、异常消息、命令输出含诱导文本 | 无自动提权、无自动操作。仅记录时间、匿名会话、方法、耗时、结果码 |
| 兼容与发布 | 新旧版本混用、断电重启、旧配置升级、扩展 ZIP 和 server ZIP 独立安装 | 支持的组合可用，不支持的组合有升级提示。依赖、版本和校验和一致 |

## 9. 直接交给 DeepSeek 的提示词

> 实现兼容功能时请按第 11 节接入适配器，逐项落实第 12 节的 68 个入口与场景，按第 13 节选择命令环境。每次交付写明编号、代码路径、读写条件、降级结果、负样本和真实版本证据。第 14 节提供 W01 的完整交付示例。禁止仅添加产品名称或 CSS 匹配后就标为支持。

> 请先阅读仓库根目录的 README.md 和 docs/DEEPSEEK_HANDOFF.zh-CN.md，对照当前 HEAD 复核源码。开发目标是在用户授权的浏览器终端中尽量覆盖不同网页实现，保持现有 stdio MCP、回环桥和五个工具入口。先完成第 7 节 PR 1，先写会失败的测试再修复，使用第 8 节的离线样本作为起点。完成并验证后按顺序继续，每批单独列出修改文件、行为变化、已运行测试、未运行原因和下一批任务。避免整仓重写。
>
> 不得根据厂商名声明兼容，不把模拟页面算作厂商实测。优先处理折行、错误退出码、错会话、并发和重复输入。明确区分发现、读屏、交互和确认执行。只在授权测试环境中做真实验证，未经确认不向未知终端发探测命令，不读取或转存用户凭据，不绕过只读、审批或审计限制。对结果未知的写入严禁自动重发。每个新增适配器提供正负样本、降级逻辑与版本化记录。环境不允许本地监听时优先执行离线测试并保留集成测试待验项。

## 10. 核对资料

以下链接用于核对 API 和设计差异，不构成本项目已通过产品测试的证据。产品测试时锁定对应发行版或提交。

- xterm.js 的 [Terminal](https://xtermjs.org/docs/api/terminal/classes/terminal/) 和 [IBuffer](https://xtermjs.org/docs/api/terminal/interfaces/ibuffer/) 说明输入、写入解析事件、历史底部和视口的区别。实际安装版本还可查 `node_modules/@xterm/xterm/typings/xterm.d.ts`。
- Chrome 扩展的 [scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting)、[runtime](https://developer.chrome.com/docs/extensions/reference/api/runtime)、[消息传递](https://developer.chrome.com/docs/extensions/develop/concepts/messaging) 和 [storage](https://developer.chrome.com/docs/extensions/reference/api/storage) 用于复核动态注册、文档身份、连接及 `setAccessLevel`。
- [MCP Tools 规范，2025-11-25 版](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) 用于复核结构化输出和错误处理，实施时按实际 SDK 与客户端协商版本测试。
- [ttyd](https://github.com/tsl0922/ttyd)、[GoTTY](https://github.com/yudai/gotty)、[WeTTY](https://github.com/butlerx/wetty)、[WebSSH](https://github.com/huashengdun/webssh)、[JumpServer Luna](https://github.com/jumpserver/luna) 是首批样本入口。
- [Azure Cloud Shell](https://learn.microsoft.com/en-us/azure/cloud-shell/overview)、[jQuery Terminal](https://terminal.jcubic.pl/)、[Ghostty Web](https://github.com/coder/ghostty-web)、[noVNC](https://github.com/novnc/noVNC) 和 [Guacamole 架构](https://guacamole.apache.org/doc/gug/guacamole-architecture.html) 用于区分命令环境、组件 API、图形显示和文本终端。

## 11. 实现入口与共用组件

第 4 节用于排期。第 12 节每个编号对应一个可独立实现、独立验收的入口。先按编号建夹具和规则，再接入下表的通用读写组件。命令环境按第 13 节另选。**每项均为待开发、待验证方案**。资料链接用于确认产品入口及差异，不能证明某个版本的 DOM、框架、渲染器或输入方式。文中的匹配条件是要在授权样本上检验的假设。

### 11.1 从现有源码接入

1. **发现**。保留 `page-hook.ts` 作为入口，将 `list()` 的三段循环替换成 `registry.scan(scope)`。在每个已授权文档中单独遍历文档根及开放 Shadow Root。跨域子页由自己的 content script 登记，父页不能跨域读取 DOM。以浏览器提供的 tab、frame、document 和目标代次区分身份。应用内标签页通过其所属面板区分。
2. **产品规则**。新增 `packages/extension/src/products/<组>/<编号>.ts`，例如 `products/webssh/W01.ts`。从用户选定的站点配置、已核实的入口和页面结构确定范围。规则只返回 `scope`、`exclude`、`routes`、`state` 和 `contextRevision`。主机名、CSS 类名和标题都不能独立决定权限。若不能锁定产品，允许用户点选单个终端根并走通用读源，不依赖厂商白名单。
3. **读取**。`snapshot()` 调用选定 Reader 的 `read`。下面的箭头表示**只读候选顺序**，只取第一个通过结构及归属检查的来源，不跨面板拼接文字。来源切换后提高 revision，失去连续性时停止旧命令匹配。只有图像时单独走图像流程。
4. **写入**。`input()` 删除按全页猜输入目标的兜底。用户已授权、服务允许、属于在线独占会话、输入唯一、接收方式在该版本验证过，才创建 Writer。页面执行前再次核对文档与上下文代次。单次动作只允许一种发送路径，结果不明时禁止重新派发。没有写权限也绝不发送测试字符。
5. **失效**。使用 `MutationObserver` 观察选中面板、节点移除和阻塞层，使用 `ResizeObserver` 检查布局。文档替换、远端身份不明、角色变化、掉线、重建都会让旧绑定过期。仅调整大小不改变身份。应用若在同一 DOM 内无信号切换目标，要求用户在写前重新确认，不能靠上次缓存。
6. **落地文件**。各条目的组名取小节标题中的英文目录。每个编号增加 `tests/fixtures/<组>/<编号>/` 下的正常样本、相似负样本及状态变化样本，`tests/contract/<编号>.test.mjs` 验证能力和命中次数。将真实版本结果按第 4 节写入 `tests/products/`。无版本样本维持 U，测试替身单独计数。

### 11.2 各渲染技术的实现

| 路线及文件名 | 如何识别并读屏 | 输入及边界 | 关键验收 |
| --- | --- | --- | --- |
| **X** · `xterm-instance.ts` | 复用 `resolveTerminal`，校验实例元素归属、active buffer 和行读取函数。按 `viewportY/baseY` 选择区间，按 `isWrapped` 恢复折行，跟踪 resize、写入解析与销毁 | 先检查服务只读状态和 `disableStdin`。已确认可写时使用公开 `input`。已有版本专用兼容路径须在发送前选定 | 分别锁定一个 4.x、5.x、6.x 样本，逐项检查实际 API。双实例滚动、交替输入互不影响 |
| **D** · `xterm-dom.ts` | 从 `.xterm` 根内选择 `.xterm-rows` 或 `.xterm-accessibility-tree` 其中之一，遍历行子元素，保留空格。实例不可达且没有文本行时只列候选 | 同根唯一 `.xterm-helper-textarea`，文本和控制键分别验证。辅助树和普通行不重复读取 | 隐藏后停止刷新时报告 stale。已渲染行以外不声明历史 |
| **H** · `hterm.ts` | 从 `x-screen` 或其开放影子根读取 `x-row`。按显示顺序取行，只裁掉视口外行。单行需额外结构证据 | 绑定该屏的键盘接收节点，按实际版本选择键事件或 input 模式。找不到时只读 | 初始单行、滚动复用节点、同页两个屏，行和输入不重复 |
| **G** · `dom-grid.ts` | 用户选定根后区分块行、`pre` 和 `br`。用 TreeWalker 遍历文本，排除工具栏、光标副本和隐藏内容，保留制表与空行。整屏 DOM 替换时重新计算行差异 | 仅绑定根内明确关联的编辑区或站点声明的键盘节点。普通日志或代码块不提供 Writer | 相同文字出现在编辑器、日志和终端时只命中授权终端。全量重画不重复累计 |
| **C** · `canvas2d.ts` | 复用 `installCanvasHooks` 和 `canvasTextGrid`，在获准的文档记录文字、擦除和复制。取当前变换矩阵，将绘制坐标统一至画布像素。三参数复制保留 dx/dy，重叠复制先对源区取快照。调整尺寸即废弃旧网格 | 绑定画布所属面板的唯一输入框，禁止使用整个文档的 activeElement。图表文字多也只算弱证据。没有文本绘制证据转图像路线 | 中文、emoji、DPR 2、局部擦除、偏移复制与 200×60 网格。密集图表零写入 |
| **GL** · `webgl.ts` | WebGL 只作为显示类型标记。优先用它对应的 X 或公开文本接口，次选 D。不要为了检测调用 `getContext` 创建或改变渲染上下文 | 写入绑定所属终端组件。纹理或像素没有稳定字符映射时转图像路线 | 同一 xterm 切换普通和 WebGL 渲染只列一项。纯图形画布不升为终端 |
| **W** · `wasm.ts` | WebAssembly 组件通过宿主公开的行快照或可访问 DOM 取文本。保持行列、换行和脏区版本。由宿主公开桥接 Worker 的状态 | 仅使用组件已公开、允许的输入接口。没有接口时退到 G 或图像，不读取私有内存 | Worker 重建清空 revision 和旧句柄，缺接口时无写入 |
| **P** · `provider.ts` | 对自有站点约定 `enumerate / read / onChange / dispose`。返回文档内临时 id、实例代次、行数组和 screen 状态。校验数据结构与上限 | 可选 `send(actions)` 只接收受限数据。授权由扩展后台裁决。禁用任意 JS、网络请求转发和凭据字段 | 模拟乱序、字段缺失、重复 id、只读角色，均不得扩大权限 |
| **F** · `command-form.ts` | 在用户确认的单一表单中绑定编辑框、提交控件和结果区。记录提交前 revision，取响应完成后的新结果，不把旧记录算作输出 | 明确授权单次提交才用表单已有的一个提交动作，禁用原始按键流。无明确完成状态只读，不从 HTML 文本猜退出码 | 同一条内容重复提交可区分两次结果。网络等待时防重复提交 |
| **I** · `image-review.ts` | 用户在弹窗选择可见目标区域后，明确触发一次本地读取。可选 `activeTab` 与 `captureVisibleTab`，截图前后复核窗口、活动 tab 和区域。按截图与视口宽高比换算，在内存裁剪，丢弃原图。不可可靠裁剪时停止 | 仅将裁剪区交给本地 OCR，禁用远程服务与自动轮询。用户预览并决定是否共享识别文字。无 `send_input`、`wait_for` 或 `run_command`。默认关闭 | 活动标签切换、遮挡、区域越界、登录画面一律丢弃。OCR 单列实验结果，不算 L2 或命令证据 |

`X → D → G` 等组合均受上表约束。**每个入口的输入策略都继承所选路线的限制**。表单 F 单列为一次性结果，不能成为终端按键流。图像 I 只作人工辅助，在启用前核对 [Chrome 截屏权限说明](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab)。站点不允许截屏时禁用此项。

### 11.3 建议的规则接口及决策顺序

以下接口放在 `products/types.ts`。生产环境将页面解析与后台决策分开。页面只能提供线索或触发降级，后台从用户绑定、站点授权和已验证策略生成可信的能力上限。

```ts
type Route = "X" | "D" | "H" | "G" | "C" | "GL" | "W" | "P" | "F" | "I";
type PageState = "live" | "readonly" | "blocked" | "replay" | "disconnected" | "unknown";
interface ProductMatch {
  scope: HTMLElement;
  exclude: HTMLElement[];
  routes: readonly Route[];
  state: PageState;
  contextRevision: number;
}
interface ProductRule {
  id: string;
  match(root: Document | ShadowRoot): ProductMatch[];
  observe(m: ProductMatch, invalidate: () => void): () => void;
}
interface Gate {
  sameTarget: boolean;
  readGrant: boolean;
  writeGrant: boolean;
  verifiedWriter: boolean;
  exclusive: boolean;
  verifiedRunner: boolean;
  ready: boolean;
}
function capabilities(state: PageState, route: Route, g: Gate) {
  const read = g.sameTarget && g.readGrant && route !== "I" &&
    (state === "live" || state === "readonly");
  const write = read && state === "live" && g.writeGrant &&
    g.verifiedWriter && g.exclusive;
  return {
    read,
    send_input: write && route !== "F",
    run_command: write && route !== "F" && g.verifiedRunner && g.ready,
    form_submit: write && route === "F" && g.ready
  };
}
```

只对已确认可读的实际读源调用此函数。GL、W 无文本源时转 I 或直接返回 `NO_TEXT_SOURCE`。`form_submit` 是内部能力，第一版只允许弹窗人工触发，不添加第六个 MCP 工具。未知状态和回放默认不采集。若站点接口和页面权限有冲突，采用更严格的限制。

### 11.4 没有厂商样本时的实现步骤

在 `products/bastion/manual.ts` 实现引导绑定。先选择授权文档，再由用户点选单个终端、输出根和可选输入节点。用扩展自己的覆盖层标记范围，预览框只展示行数、大小和候选数量。用当前根内的稳定属性生成限定选择器，过滤动态 id、资产名、人员信息与路径参数。对根和输入分别要求唯一匹配，根内允许多行。跨域 frame 分开绑定，不共享选择器。

保存站点范围、产品编号、版本、读源顺序、结构约束及失效条件。后续重载需要重新检查结构和权限。只有在授权实验页验证选择器精度及输入到达次数后才能发布预设。尚未有样本的品牌先交付可运行的手动绑定分支、正负夹具和待测记录，不虚构固定选择器。客户自研终端若能修改页面，优先采用 P。

## 12. 按产品和入口实现

下表的每一行是独立任务。编号映射到第 11.1 节的规则文件和测试目录。路线字母对应第 11.2 节的完整读写算法。每项先以只读方式确定范围，再按对应的写入条件和第 13 节的环境策略逐级开放。链接指向核对入口的资料。没有可靠公开细节的版本按第 11.4 节绑定。

### 12.1 Web SSH · `webssh`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| W01 [ttyd](https://github.com/tsl0922/ttyd) | 在已授权终端页查找唯一挂载根，走 X → D。反向代理路径仅用于配置分组 | 默认只读。由测试部署明确标明允许写入，且应用进程是已确认的交互 Shell 时才启用对应 Writer 和 runner。显示进程输出时保持只读 | 同版两个实例分别只读和可写。前者派发 0 次，后者测试 PTY 只收到一次，滚动后能分别读视口和尾部 |
| W02 [GoTTY 原版](https://github.com/yudai/gotty) · xterm | 按实际 `--term` 配置建立样本，检查 xterm 结构及实例归属，走 X → D。断线提示覆盖时废弃快照 | 将只读共享与可写配置分开。若共享的是状态查看程序，只启用已验证的交互按键，不启用 Shell 包装 | 各测只读共享、交互 Shell 和持续输出程序。断线遮罩出现后不再派发 |
| W03 GoTTY 原版 · hterm | 由承载终端的文档查找 `x-screen` 和 `x-row`，走 H。主文档和内层 frame 各自登记，排除外壳重复命中 | 写入只绑定屏幕所属接收节点，验证 Enter、方向键、文本的分别处理。没有稳定行边界时限交互 | 启动一行、长行滚屏、中文输入和切换标签后，显示一个会话且 Enter 不重复 |
| W04 GoTTY 维护分支 | 按仓库、提交和构建配置隔离规则。比较 X、D、H 的结构证据，选择一个，均失败转手动 G | 不继承原版的可写配置。独立验证只读标识和事件消费，前端包变化后重置输入资格 | 固定一个实际分支提交，切换渲染器后原句柄失效，不引用原版测试结果 |
| W05 [WeTTY](https://github.com/butlerx/wetty) | 对独立页、反向代理子路径和嵌入页分别记录终端所在 document，走 X → D。连接提示及登录阶段不取屏 | 就绪后绑定唯一终端。断线层、重新认证、根替换立即冻结并撤销旧写入。无法确认远端状态则手动恢复 | 用同站点两个不同前缀部署，重连其中一个，另一个会话及输入计数不变 |
| W06 [WebSSH · huashengdun](https://github.com/huashengdun/webssh) | 将连接表单与终端视图建成不同状态。进入显示区后只扫描其内部 X → D。排除主机、密码、私钥和文件控件 | 仅在测试确认连接成功且终端根可见时允许写。回到表单即注销，复用同一容器重新连接也更新代次 | 人工登录前无会话，成功后一个，退出后归零。再连其他主机旧句柄不可用 |
| W07 [Sshwifty](https://github.com/nirui/sshwifty) | 以连接工作区的活动面板为根，逐连接选择 X → D → G。若只有文字画布则转 C，连接选择器和设置层排除 | SSH 与 Telnet 使用独立配置。Telnet 先仅交互，站点处理换行。不能证明单连接独占时只读 | 同时打开 SSH、Telnet，切换后验证 Enter 只提交一次，未选面板无事件 |

### 12.2 堡垒机 · `bastion`

商用型号没有实测页面时，下列选择逻辑作为目标夹具设计，不表示厂商一定提供该功能。若授权测试版不含该入口，记录“该版本无此入口”，不要给其他入口套用结论。

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| B01 [JumpServer Luna](https://github.com/jumpserver/luna) / Koko · SSH | 在 Luna 工作区从已选资产页签进入实际终端面板。若承载于 frame，则在该 frame 走 X → D → H。分别记录 Luna 和 Koko 版本，Koko 只作为后端环境信息 | 仅绑定当前单资产单面板。批量输入、同步分屏、录像、审批或共享观察状态禁止写。断线后创建新代次，不直接连接 Koko | 两资产同名标签、同资产两条连接、审批弹窗、断线重连。目标 PTY 恰好一次，其他均为零 |
| B02 JumpServer · 图形及回放入口 | 先区分实时 SSH、图形显示及录像播放。带时间轴和播放控件的记录标为 replay。实时图形按 V01 或 I | 不转发输入到图形页，不把回放中的历史命令作为当前输出。无可读文本时只显示类型 | 同时打开录像和实时 SSH，列表中只有实时会话能参与命令跟踪 |
| B03 [Teleport Web UI](https://goteleport.com/docs/connect-your-client/teleport-clients/web-ui/) | 以节点会话视图为边界，区分新建、加入、回放。只在实时面板查 X → D，排除访问请求和审计区域 | 观察者、审核者、权限未知或多人参与时至多只读。独占可写会话才开放输入。重新认证或加入者变化重新判断 | 对同一会话分别用拥有者和观察身份打开，改变参与状态后未完成任务不得自动续写 |
| B04 齐治 Shterm | 为指定型号建立手动规则。用户从资产入口进入后选弹出页或内嵌终端根，记录授权文档和面板关系。优先 X → D → G，再检查 C | 仅绑定所选面板内输入。若网页只是启动本地工具，则返回 `EXTERNAL_CLIENT`，纯图像转 I。审批层出现立即阻止写入 | 分别用新窗口、嵌入页和外部工具启动页作样本，启动页不登记终端 |
| B05 行云，具体产品待确认 | 先核对产品全名和版本，不能将“行云”、行云管家、测试中的 xcloud 当成同一产品。按面板检测 X → D 或 C。多层画布只选绘制正文的一层 | 用户确认正文层与同一面板的输入框映射。共享键盘、批量模式或无唯一绑定时只读。位图转 I | 两窗口分别有正文层、光标层和隐藏输入，交换布局后仍能按实例区分。无样本不得把 xcloud 测试计作通过 |
| B06 [安恒明御](https://www.dbappsecurity.com.cn/content/details4215_22292.html) | 仅解析实际打开的 H5 运维文档。先区分主机 SSH、网络设备和图形资源，文字走 X → D → G → C，图形走 I | 网络设备只走交互，主机单独确认 Shell。若打开专用客户端则结束网页探测。授权或风险确认对话框交给用户 | 同一门户选主机、设备和客户端入口，设备不收到 POSIX 包装，客户端不生成虚假会话 |
| B07 [深信服 OSM](https://support.sangfor.com.cn/cases/list?category_id=56702&product_id=82) | 授权的 Web SSH 面板走 X → D → C。监听 visibilitychange，恢复可见时检查断线弹窗、目标代次与读源新鲜度 | 隐藏期间暂停依赖焦点的派发。恢复后若离线或状态不明拒绝写，用户重新连接后新建句柄 | 切后台、模拟超时断开再切回。旧屏文字不能触发新任务完成，不自动点重连 |
| B08 绿盟 | 手选实时运维窗并将审计检索、命令记录、回放窗加入排除区。主机页按 X → D → G，绘字型按 C。保存版本化结构约束 | 仅允许实时面板绑定。审计结果即使显示完整命令行也无键盘通道。无法区分实时与回放时不采集 | 构造内容相同的实时、审计、回放三页，仅实时页可取得写绑定 |
| B09 天融信 | 手动建立资产选择页、连接中、终端就绪、审批中、已断开五种状态。只在就绪文档内选 X → D → G → C | 确认单一资产与账户上下文后绑定。资产切换或审批出现立即使旧目标过期。审批结束也不重放旧动作 | 复用同一 DOM 切换资产，旧句柄报 `TARGET_CHANGED`。审批期间零写入 |
| B10 客户自研堡垒机 | 可修改页面时优先实现 P，以站点公开的组件实例和连接代次关联。仅有前端时用手动规则按 X、H、G、C 的证据选择 | 站点明确声明只读及连接变化。复核输入通道只属于一个终端。页面不暴露明确信号时只保留人工核实后的能力 | 用单页复用相同节点切换两台测试机。站点代次变化时旧 runId 和旧输入都被拒绝 |
| B11 xcloud 风格绘字页 | 从 `scripts/canvas-e2e.mjs` 的 X 系列复刻页起步，将绘制区、光标和输入宿主分开定位，走 C。模拟画布滚屏和局部重画 | 只在相同面板中绑定光标输入框。旁边的搜索、聊天及文件编辑输入全部排除。没有唯一候选返回 `INPUT_AMBIGUOUS` | 复刻页增加两个相同类名的输入、画布偏移和 CJK 滚屏。真实产品结果另记 U |

### 12.3 主机管理面板 · `panel`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| M01 [1Panel](https://github.com/1Panel-dev/1Panel) · 主机 | 只在用户打开的终端工作区按主机及应用内页签划分范围，走 X → D。排除文件编辑器、命令收藏和 AI 对话输入 | 只写所选终端。切换面板管理节点时刷新代次，即使标签标题未变也不继承默认主机授权 | 本地、远程、文件编辑同时打开。切换管理节点后原任务失效，编辑器未改变 |
| M02 1Panel · 容器 | 从容器操作页进入控制台，范围限制在当前抽屉或对话框的终端根，走 X → D。日志标签单列排除 | 以节点、容器实例代次和当前连接配对。容器关闭或重建清理绑定。无 Shell 时不切到宿主机代执行 | 同名容器重建，旧连接不能写新容器，日志窗口始终不计入 |
| M03 [宝塔面板](https://docs.bt.cn/user-guide/xterm) | 在终端功能区按 SSH 会话标签选择 X → D。服务器列表、常用命令、文件传输、录像区域作为负样本 | 只给当前单一 SSH 根绑定，绝不点击常用命令补发。标签切换或重连时核对实例和目标 | 编辑常用命令时调用输入，编辑框保持不变。录像与活动终端同时显示不重复列举 |
| M04 aaPanel | 使用独立样本固定版本与显示语言，提取 Terminal 面板层级和会话根。走 X → D → G。不依赖中文标题或复用宝塔选择器 | 排除 SSH 配置、密码和二次验证窗口。配置页与终端页切换后销毁旧绑定 | 英文与另一语言环境重复测试，设置页零候选。登录失败提示不会被当成 Shell 提示符 |
| M05 [Cockpit](https://cockpit-project.org/blog/cockpit-229.html) | 由当前主机的 Terminal 模块定位实际承载文档，模块嵌在 frame 时在子页走 X → D，排除日志和服务详情 | 绑定主机上下文及模块文档。切换受管主机、重新登录或权限上下文变化，重建会话并要求确认 | 同一门户两主机切换，旧 frame 延迟断开不删除新 frame，日志页无输入目标 |
| M06 [Webmin Command Shell](https://webmin.com/docs/modules/command-shell/) | 识别单次命令表单和结果区，使用 F，区分旧历史和本次响应。若提交后整页导航，记录一次性待核对状态 | 第一版只读结果加人工提交，不发 Ctrl 键和 POSIX 结束标记。无法关联新文档时结果未知，不重提 | 两次输入相同测试内容，结果归属分开。表单延迟、刷新与回退不重复执行 |
| M07 Webmin · 交互终端插件 | 仅在确有独立终端的安装中适配。插件文档内选择 X → D → G，插件名与版本单列 | 交互式插件独立判定可写，不与 M06 互相切换。只有表单则只登记 M06 | 同时打开表单和插件，方向键只发至插件，表单没有提交事件 |

### 12.4 容器与集群 · `cluster`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| K01 [Portainer Console](https://docs.portainer.io/user/docker/containers/console) | 从环境、容器、Console 面板定位连接后的 X → D。排除连接前的命令选项与日志。仅保存不含业务名称的上下文代次 | 按用户实际选择的进程配置环境，ash、sh、bash 分开验证。容器无 Shell 时不自动尝试其他进程或宿主机 | Alpine、普通 Linux、无 Shell 镜像三组。无 Shell 连接失败不生成可写会话 |
| K02 Portainer Attach | 只在实际提供 Attach 的版本中单列。按当前运行进程与连接视图选 X → D → G，不视为新建 Shell | 默认只读。明确是可交互应用并获准后才开放有限按键。禁用自动 Ctrl+C 和退出码包装 | 连接持续产生日志的进程，等待超时后没有中断事件，服务继续运行 |
| K03 [Rancher kubectl Shell](https://ranchermanager.docs.rancher.com/how-to-guides/new-user-guides/manage-clusters/access-clusters/use-kubectl-and-kubeconfig) | 在集群级工具面板选 X → D，绑定集群上下文及工具窗口代次。区分工作负载终端 | 标为集群工具环境，不能冒充节点或 Pod。当前集群改变后撤销写入和 profile | 两个集群交替打开工具面板，新旧会话隔离。无权限提示不出现在可写列表 |
| K04 Rancher Pod Shell | 以集群、命名空间、Pod、容器选择器所属面板为范围查 X → D。优先使用公开的实例变化信号 | 仅对已选容器的已建立连接输入。切换 sidecar 或 Pod 重启立即换代。看不到唯一身份时要求重新确认 | 一个 Pod 两个容器分别显示不同标识，切换时读屏和写入始终对应同一容器 |
| K05 [Kubernetes Dashboard](https://kubernetes.io/docs/tasks/access-application-cluster/web-ui-dashboard/) | 仅针对已有部署锁定版本。进入提供 Exec 的 Pod 详情视图，限定容器面板查 X → D，排除 Logs 和事件 | 连接尚未就绪、无 Exec 权限、仅有日志时不可写。项目已弃用，作为存量兼容项，不为测试引入生产部署 | 验证可执行、只读身份和无终端入口三种结果。无入口登记 L0，不自动创建替代会话 |
| K06 [OpenShift Web Terminal](https://docs.redhat.com/en/documentation/openshift_container_platform/4.5/htmlsingle/web_console/odc-about-developer-perspective) | 从控制台工具栏进入工作区终端，启动和等待页不列举，工作区就绪后按实例查 X → D | 工作区实例、当前项目上下文任一改变就暂停并复核。不能把工作区终端当目标业务容器 | 工作区休眠、恢复和切换项目。启动过程无输入，恢复后原任务不重放 |
| K07 OpenShift Pod Terminal | 从 Pod 详情的 Terminal 子页定位选中容器和根，按 X → D 读屏。与 K06 分设入口类型 | 锁定当前容器和连接代次。多容器未选择时拒绝输入，容器终止时释放 Writer | 工作区终端与 Pod 终端同屏，切换容器不影响工作区的锁和缓存 |

### 12.5 云平台 · `cloud`

云控制台中，管理云资源的 Shell、登录某台实例的 SSH 和远程桌面分别建模。使用用户确认的本地别名与上下文代次，不采集云凭据，不根据标签页标题推断账号。

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| C01 [AWS CloudShell](https://docs.aws.amazon.com/cloudshell/latest/userguide/welcome.html) | 从 CloudShell 工作区按区域、标签、分屏建立面板树。每个叶子只扫描所属文档的 X → D，排除工具栏和编辑区 | 环境初始化及重启中暂停派发。区域、环境或云身份变化使旧绑定过期。Shell 类型由当前会话确认 | 同区域两个分屏、另一地区一个窗口。只给选中目标派发一次，切换区域时原句柄不能继续写 |
| C02 [Google Cloud Shell](https://docs.cloud.google.com/shell/docs/launching-cloud-shell-editor) | 分开验证控制台底部窗口、独立页与 Editor 中的终端。授权实际承载 frame 后走 X → D。IDE 使用 E01 的面板排除逻辑 | 绑定终端页签及项目上下文。项目或环境重连后重新确认。两个视图若可能共用一个后端，未确认前只保留一个写者 | 底部窗与独立页同时打开，切项目、重启、切编辑器，编辑器内容不改变 |
| C03 [Azure Cloud Shell](https://learn.microsoft.com/en-us/azure/cloud-shell/overview) · Bash | 以当前选中的 Bash 面板为范围走 X → D。初始化、存储设置和启动页不登记。绑定租户及订阅上下文代次 | 确认 Bash 后使用 S01。切至 PowerShell 时即使 DOM 根没有变化也废弃旧执行器 | 运行普通测试后切换 Shell，旧 POSIX 任务不得写入新面板 |
| C04 Azure Cloud Shell · PowerShell | 单独建立 PowerShell 入口。复用 C03 面板定位，解析时保留多行错误文本和进度重绘 | 使用 S05，不将历史原生退出码套到 cmdlet。身份或环境变化要求重选 | 连续验证原生命令非零、成功 cmdlet 和非终止错误，三次状态独立 |
| C05 [阿里云 Cloud Shell](https://help.aliyun.com/zh/cloud-shell/what-is-the-cloud-command-line/) | 识别云命令行工作区，等待运行环境就绪，再进入终端所在文档走 X → D，排除编辑器和欢迎页 | 标为云管理环境，不标为 ECS。会话释放、重新创建或身份变化后撤销写入 | 初始化期无候选，重建后旧命令不重放。与 Workbench 同时开启时两者类型不同 |
| C06 [阿里云 Workbench](https://help.aliyun.com/zh/ecs/user-guide/workbench-overview/) | 按连接标签和协议分流。SSH 文本走 X → D → C，RDP 图像走 V03。排除资源列表、文件区和连接向导 | SSH 单连接可验证后写入，RDP 无文本输入。切换 ECS、账号或批量模式立即废弃输入绑定 | 两个 SSH 与一个桌面标签，桌面无 runner，切换实例后不会写入上一连接 |
| C07 [腾讯云 OrcaTerm](https://cloud.tencent.com/document/product/1207/44642) | 从实例登录产生的网页终端定位实际新 tab 或子文档，按连接面板查 X → D → C。排除文件传输面板 | 仅选择当前实例的终端键盘节点。实例选择、登录、重新认证、批量发送界面均冻结。客户端模式返回外部客户端提示 | 分别验证新页打开、双连接、断线重连和文件管理输入框，不接触凭据字段 |
| C08 腾讯云 CloudShell · 入口待核实 | 当前核对到 OrcaTerm，未确认独立同名产品。若用户部署中存在云管理 Shell，先记录实际入口和脱敏结构，再按授权文档用手动 X → D → G | 若实际跳转 OrcaTerm，归入 C07 去重。若是命令行客户端文档或下载页，标无网页入口。未验证前无写入 | 必须有独立产品入口和版本记录才能建立专用规则，否则保留 U，不计两次覆盖 |
| C09 [华为云 CloudShell](https://support.huaweicloud.com/usermanual-ecs/ecs_03_0185.html) | 对 ECS 登录场景，将控制台入口与实际实例终端区分。以当前实例和会话页签为范围查 X → D → C | 只有连接建立后绑定。切换实例、重新授权或掉线时清除旧上下文，不能默认它是云管理 Shell | 两实例同账号、同名标签，关闭其一不影响另一会话。重新登录后需新句柄 |
| C10 [华为云云堡垒机 CBH](https://support.huaweicloud.com/usermanual-cbh/cbh_02_002701.html) | 仅对 Web 运维视图生效。按资源及协议选择 SSH 的 X → D → G → C、桌面的 I。文件操作与本地客户端启动页排除 | 在单资源、独占且未审批阻塞时允许已验证的 SSH 输入。多方协同、有权限提示或仅审计时禁止写入 | SSH、图形桌面和文件入口分开评级。操作权限变化时在途动作不重发 |

### 12.6 在线开发环境 · `ide`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| E01 [code-server](https://github.com/coder/code-server) | 从 Terminal 面板或编辑区内的终端编辑器找到各分屏根，优先 X，GL 走缓冲区，再退 D。排除 Monaco、Output、Debug Console 和搜索框 | 只绑定所选分屏。面板隐藏时禁止依赖焦点的 Writer，任务终端和调试进程不默认视为 Shell | 两个分屏加一个文件编辑器，同步切换面板与编辑器，文档内容不变，终端不重列 |
| E02 [VS Code Web](https://code.visualstudio.com/docs/remote/vscode-web) | 先检查当前工作区是否真的提供终端。只有代码编辑器时返回无终端。远端工作区复用 E01，浏览器内模拟终端按 W 或 P | 根据实际运行环境分配 profile，不默认存在本机 CLI。远程连接更换后清除旧授权 | 纯网页编辑页零误报，接入远端工作区后才发现真实终端，断开后不自动转到本地 |
| E03 [GitHub Codespaces](https://docs.github.com/en/codespaces/developing-in-a-codespace/stopping-and-starting-a-codespace) | 绑定当前 Codespace 生命周期及集成终端面板，复用 E01。构建输出、端口面板、创建日志和恢复历史不视为实时输入目标 | 停止、恢复、重建容器或更换工作区时重新建代次。旧屏记录不用于匹配新的完成标记 | 停止再启动、重建容器及恢复历史。旧任务只返回待核实，不能重新派发 |
| E04 [JupyterLab Terminal](https://jupyterlab.readthedocs.io/en/stable/user/terminal.html) | 只在 Terminal 类型工作区部件内查 X → D。有多个标签时按部件实例登记，排除 Notebook 单元、输出块、Python Console | 关闭标签时释放浏览器句柄，不关闭后端。由 Running 再次打开时新建句柄。若多个视图共享同一会话，统一调度或只允许一个写者 | 关闭再从 Running 恢复，旧句柄失效。Notebook 中完全相同的终端样式不触发输入 |

### 12.7 虚拟化和串口 · `virtualization`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| P01 [Proxmox VE](https://pve.proxmox.com/pve-docs/pve-admin-guide.pdf) · 节点 Shell | 从节点资源树选中项关联 Shell 面板，嵌入和独立控制台分别按文档识别，走 X → D | 标注节点级目标，绑定节点代次，不沿用来宾机授权。选择其他节点后重验 | 两节点同屏，切换选择项，旧句柄拒绝写入新节点 |
| P02 Proxmox VE · LXC Console | 以节点、容器类型和实例代次区分。文本控制台走 X → D → H。图形入口转 I。启动日志独立排除 | 等待用户人工登录。登录提示无 Writer，重启或迁移时重新确认，不能自动切回宿主节点 | 同一节点同时打开 LXC 与 Shell，容器重启后只有其句柄失效 |
| P03 Proxmox VE · VM 串口 | 在 VM 控制台选项中确认实际是串口文本，按 X → D → G 读行。区分启动日志、引导菜单、登录与交互阶段 | 默认只读，人工确认交互阶段后才按 S13 开放。遇到重启或引导菜单退回只读，不自动中断 | 模拟启动、登录、提示符和重启。启动期、重启期均无按键 |
| P04 Proxmox VE · noVNC / SPICE | 按选中的控制台类型分流。浏览器图形显示走 V02，外部 SPICE 客户端启动页标为外部应用 | 不向控制台工具栏输入，不把同页的节点 Shell 当作来宾机的输入通道 | 同一 VM 在图形和串口间切换，原文本 writer 立即失效，SPICE 下载页零终端 |
| P05 其他虚拟化管理台 | 按用户点选的资源面板和控制台类型建立配置。独立窗口按新文档登记。文本选 X → D → H → G → C，图形走 I | 若只能确认宿主机而不能确认来宾机，限制当前入口只读。迁移、重建或跨资源复用组件时换代 | 同名虚拟机、控制台弹窗重建、资源迁移。至少覆盖一次 DOM 不变但目标改变 |
| P06 通用串口 / BMC 文本控制台 | 仅选择已经由网页客户端显示的串口文本区域，走 P → X → H → G → C。保留 CR 覆盖行、退格和不可见控制状态，不访问硬件端口 | 按 S13 保存每入口确认过的回车行为。未识别程序只读，不自动发中断、Break 或菜单选择 | 模拟 CR、LF、CRLF 三类显示，单次回车只提交一次。设备重启后旧输入队列作废 |

### 12.8 独立组件与自研页面 · `custom`

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| T01 [Shell In A Box](https://github.com/shellinabox/shellinabox) | 在授权样本确定活动 VT 显示根及历史区的分界。用 G 按块行和内嵌 span 合并，排除闪烁光标及隐藏的另一屏 | 只绑定当前 VT 的已验证键盘节点。若监听器是全局且不能区分多个终端，则只读 | 多色 span、光标覆盖、历史滚动、备用屏切换，不重复读取字符 |
| T02 AjaxTerm 类 HTML 网格 | 用户确认 `pre` 或表格显示根后按 G 展开。每次 DOM 整体替换视为新屏，对连续行做差异比较，不盲目追加 | 只允许在单一已绑定页面接收节点上发送已验证事件。整页键盘处理无法隔离时无 Writer | 相同全量快照连续到达不增加行数，重绘一次新行只触发一次等待 |
| T03 [jQuery Terminal](https://terminal.jcubic.pl/api_reference.php) | 优先让宿主传入已有组件引用。用公开 `get_output()` 取结果区并按版本处理格式，独立排除正在编辑的内容。无引用时按 G | 组件暂停、嵌套登录或遮蔽输入时禁止派发。用户选中的命令行独立绑定，不调用绕开页面控制的执行接口。默认交互 | 异步命令、暂停恢复、嵌套解释器、历史输出。新提示符不生成伪退出码 |
| T04 [Ghostty Web](https://github.com/coder/ghostty-web) | 固定版本，通过宿主 P 提供已初始化的 Terminal。逐项检查 buffer、取行、光标和事件接口，满足契约时复用 X 的取行逻辑，否则 W → G → I | 不仅因名称兼容 xterm 就调用私有 core。仅对该版本实测的公开通道启用 Writer，初始化和销毁期关闭 | 完整 API、缺少历史、无输入接口三组替身加真实版本测试。缺少字段显示 unknown |
| T05 自研 HTML / DOM | 配置根、行、排除区及换行方式，使用 G。区分逐行追加、虚拟滚动、整屏替换。支持开放 Shadow Root，封闭根改用 P | 用户点选唯一输入框，检查根、归属与编辑状态。日志区加独立搜索框不构成可写终端 | 三种刷新模式配合登录框和筛选框负样本，未绑定输入零派发 |
| T06 自研 Canvas2D | 对获准页面加载 C，按正文层和光标层分组，通过网格稳定性、基线间距和重绘验证文字模型。拒绝只凭绘字计数确认终端 | 仅确认正文画布与输入节点属于同一组件后写入。纯字形贴图若无文字源转 I | 文字绘制、偏移复制、字形图集、图表四组，只有真实可读文字源获得读能力 |
| T07 自研 WebGL | 对同一组件查 P、X、辅助文本 D/G。按 GL 路线维护渲染根和文本根映射，渲染上下文恢复时重检 | 绑定宿主公开通道，不对图形画布猜测按键。无逻辑行转 I。上下文丢失立即暂停 | renderer 切换前后同一屏文本一致。单纯 3D 场景无会话 |
| T08 自研 WebAssembly / Worker | 用 W 和 P，在可修改的宿主公开只读快照、行变更订阅和 dispose。每帧带 generation 与递增 revision，缺帧重取快照 | 输入只通过站点授权的宿主方法。晚到的旧 Worker 消息丢弃，不自行接入私有消息通道 | 调换帧顺序、模拟丢帧和 Worker 替换，重复帧不重复更新，旧回包失效 |
| T09 自研命令面板与 REPL | 有持续会话的解释器选 P → G，单次提交页选 F。使用独立输出区和输入编辑区，不读取草稿或历史建议 | 解释器按 S11/S12 只交互，单次表单由用户点击提交。无执行结束信号不自动运行 | 多行续输、换提示符和异步返回。没有进程状态时 `exit_code` 为空 |

### 12.9 远程图形入口 · `graphics`

以下任务的完成标准是准确区分入口、正确降级和防止误操作。图形入口即使屏幕里打开了命令行，也不具备可验证的文本缓冲和命令状态。

| 编号与入口 | 发现与读屏 | 写入与降级 | 最小验收 |
| --- | --- | --- | --- |
| V01 [Apache Guacamole](https://guacamole.apache.org/doc/gug/guacamole-architecture.html) | 按活动连接显示容器合并图层，排除侧栏、剪贴板和文件控件。即使连接名为 SSH，也要验证是否有站点公开文本 P。只有绘图时走 I | 只有额外提供且可验证的文本组件才另建会话。图层不直接接收自动输入 | 同站点 SSH、RDP、VNC 各测一份页面。多层 Canvas 只标记一个显示区，不生成多条 Shell |
| V02 [noVNC](https://github.com/novnc/noVNC) | 识别用户选择的远程显示矩形，排除连接工具栏、剪贴板和虚拟键盘。按 I 单次裁剪，缩放后重新计算 | 远程桌面显示区无写入。连接遮罩或全屏切换时取消待处理截图 | 改变分辨率、缩放、断线重连。截图仅含选定区域，不触发任何按键 |
| V03 网页 RDP | 区分浏览器远程桌面与客户端下载页。按活动桌面或单个显示器选区走 I，多显示器切换时重新确认 | 不向凭据弹窗、剪贴板或虚拟键盘投递内容。客户端下载页只提示外部应用 | 双显示器、锁屏、凭据弹窗、客户端跳转，敏感界面停止采集 |
| V04 其他网页 VNC | 宿主有独立文本终端时单独登记；图形帧处理走 I。选择实际远程显示区，排除本地侧栏和旁边的串口面板 | 图形区始终只读。用户需文本控制时只使用另行授权的串口入口，不自动切换 | 图形和串口同屏，OCR 结果不会进入串口的完成判断 |
| V05 [Dell iDRAC](https://www.dell.com/en-us/infohub/articles/advanced-features-of-the-idrac9-ehtml-virtual-console) | 在 HTML5 虚拟控制台新文档中框选视频区，排除电源、虚拟介质和键盘工具栏，走 I | 仅用户主动预览。认证、固件交互及电源管理界面不采集。独立串口另走 P06 | 虚拟介质弹窗遮挡时停止，工具栏始终不在识别范围，无电源或按键操作 |
| V06 [HPE iLO](https://www.hpe.com/int/en/collaterals/collateral.c04154343.html) | 区分 HTML5 远程控制台和外部应用启动器，只有实际可见的视频区域走 I。全屏前后复核文档和布局 | 登录、挂载介质与重启操作不在可交互范围。外部应用返回 `EXTERNAL_CLIENT` | 弹窗、内嵌与外部启动三类样本，只有已授权可见视频允许手动读图 |
| V07 IPMI KVM | 用手动规则限定 BMC 网页的 KVM 视口，视频、位图或分片 Canvas 统一按 I。若是独立文本串口按 P06 | 不模拟 BIOS 快捷键，不调用电源控制。引导、认证、无信号或遮挡时拒绝处理 | KVM、串口、无信号三种状态互换，不保留上一个画面的文字或写权限 |

## 13. 命令环境逐项实现

在 `packages/mcp-server/src/command/profiles/` 按语法共用文件，保留独立测试编号。下表中的文件名均相对该目录。建议把 `ShellProfile` 作为语法族，另设 `variant` 标明具体版本或程序。只有 `run_command` 需要执行协议。可交互不等于有可靠退出码。没有证据时保持 `unknown`，不通过连续发送不同命令猜类型。

| 编号与环境 | 实现路径与完成判断 | 拒绝条件及独立验收 |
| --- | --- | --- |
| S01 Bash | `posix.ts`。按第 2 节使用独立开始和结束记录，在当前交互上下文中捕获状态。使用安全的格式化输出，立即保存命令状态，避免被后续语句替换 | 验证带空格目录、引号、空输出、无尾换行、非零状态及工作目录延续。提前离开 shell 时结果未知 |
| S02 POSIX sh / dash | `posix.ts` 的最小语法变体。不依赖数组、Bash 专用测试语法和进程替换。将解码可用性单独建模 | 分别用系统 sh 和 dash 跑相同样本，记录实际解释器，缺少解码工具时仅交互 |
| S03 BusyBox ash | `posix.ts` 的精简环境变体。将解释器、可用 applet 和命令长度限制分开存储，能力缺失在发送前终止 | 最小镜像和包含解码器的镜像分别测。解码失败不得执行部分输入或报告成功 |
| S04 zsh | `posix.ts` 的 zsh 变体。避开保留参数名，区分提示符重绘和记录。对带主题或右侧提示符的页面从匹配区间提取正文 | 默认配置、定制主题、无尾换行、非零状态均须验证。标记重绘不重触发完成 |
| S05 PowerShell 7 | `powershell.ts`。用独立记录存放语句成功状态、异常和可归属的原生退出码。执行前后做边界记录，原生码仅在有明确对应进程时采信 | 测 Unicode、多行对象、非终止错误、终止异常及原生程序。普通 cmdlet 无原生退出码时返回 null，保留成功布尔值 |
| S06 Windows PowerShell 5.1 | `powershell.ts` 的旧版变体。单独验证控制台编码、换行和错误流，避免使用仅 7.x 支持的语法。明确编码转换失败的状态 | 测中文路径、CRLF、多行及历史退出码残留。无法保证状态独立则限制交互 |
| S07 cmd.exe | `cmd.ts`。首版仅交互。后续采用独立的状态采集步骤，避免同一命令行提前展开错误码。验证代码页和特殊字符，不能照搬 POSIX 标记包装 | 测百分号、感叹号、括号、管道、路径空格和非零返回。未通过组合测试不启用执行器 |
| S08 fish | `fish.ts`。首版仅交互。后续按 fish 语法立即保存状态和管道状态，使用独立格式化结束记录，不随意更改用户会话选项 | 单命令、管道、跨行输入、用户提示符和目录切换分别验证。不同状态不能归为同一退出码 |
| S09 网络设备 CLI | `interactive.ts`。以会话状态表示普通提示、分页、配置模式、确认询问。仅按用户请求输出按键和等待，不自动前进 | 提示变化只报告 matched，不报告 exit 0。分页、模式切换及高风险确认均不自动应答 |
| S10 数据库客户端 | `interactive.ts`。区分普通提示、语句续行、输出分页和认证。保留终端换行和列间空白。分隔符由用户输入 | 多行查询、分页和认证提示。禁止自动补分号、提交事务或将客户端提示符当作 Shell |
| S11 Python REPL | `interactive.ts`。将普通提示和续行提示视为不同阶段。空行具有提交意义，保留缩进和用户明确给出的提交动作 | 复合语句、异常回溯、空行及返回 Shell。不能自动追加空白行或 Shell 包装 |
| S12 其他 REPL、容器交互进程、全屏程序 | `interactive.ts`。按已确认程序提供文本及有序按键。备用屏只允许明确请求的交互。认证、口令和 MFA 切换为人工操作 | vim、less、top、非 Shell 容器进程各建样本。超时不自动退出、不向认证提示输入文字 |
| S13 BMC / 通用串口 | `serial.ts`。保留站点既有的按键映射。只有站点公开文本输入明确要求换行编码时才按已验证的 CR、LF 或 CRLF 发送一次。启动与登录期锁定输入 | 重启、串口断开、切换速率或重新连接后失效。无自动中断，不重复发送回车 |

## 14. 将单项方案交付为可验证的改动

### 14.1 从一个任务开始

以 W01 为例，先写 `tests/contract/W01.test.mjs`，使用同一测试页的只读、可写、断开三个状态。再在 `packages/extension/src/products/webssh/W01.ts` 实现 ProductRule。首次匹配只返回候选范围，不能据此发起写入。接入 X 和 D 后分别验证以下时序。

1. 只读服务成功显示测试文字，`read=true`，`send_input=false`。调用写工具在后台被拒绝，页面与 PTY 输入计数均为 0。
2. 用户明确授权独占可写会话。控制端为测试页指定 S01。通过自有 PTY 的独立计数器确认一次输入只到达一次，不能把页面的“已派发”当作证明。
3. 请求已经派发但响应前断线。旧任务为 `DELIVERY_UNKNOWN`，不得重试。重新连接后执行旧句柄应得到 `STALE_SESSION`。
4. 启用只读 DOM 样本并移除全部文字行。刷新后能力下降，`read_screen` 返回 `NO_TEXT_SOURCE`。不会自动将相邻标签页作为新目标。
5. 生成两份记录。夹具记录证明规则逻辑，锁定产品版本、浏览器、服务配置的实测记录才用于第 4 节评级。其他编号重复这一流程，替换为各自的输入条件、负样本与验收动作。

### 14.2 覆盖检查

| 类别 | 实现任务 | 数量 | 首要区分点 |
| --- | --- | ---: | --- |
| Web SSH | W01–W07 | 7 | 只读、不同渲染器和协议 |
| 堡垒机 | B01–B11 | 11 | 实时连接、协作、审批、回放和图像 |
| 主机面板 | M01–M07 | 7 | 主机、容器、单次表单和交互插件 |
| 容器和集群 | K01–K07 | 7 | 集群级、容器级、独立命令和已有进程 |
| 云平台 | C01–C10 | 10 | 云管理 Shell、实例登录、租户和区域 |
| 在线开发环境 | E01–E04 | 4 | 真实终端、编辑器、输出和恢复会话 |
| 虚拟化与串口 | P01–P06 | 6 | 节点、来宾机、串口与桌面 |
| 自研页面和组件 | T01–T09 | 9 | 文本模型、HTML 网格、图形和组件 API |
| 图形控制台 | V01–V07 | 7 | 区域确认、仅人工读取和敏感界面停止 |
| **入口与场景合计** | **第 12 节** | **68** | **按任务行计数，不能换算为已支持产品数** |

第 13 节的 13 个环境任务单独编号。仅测试实际存在的组合。例如 C03 配 S01、C04 配 S05、K01 在适用时配 S03、P03 配 S13。V02 等纯图形路线不分配命令环境。浏览器基线先覆盖 Chrome、Edge，分别记录实际构建号、操作系统与扩展版本。没有真实样本的编号必须在报告中保留，注明具体缺少的样本。
