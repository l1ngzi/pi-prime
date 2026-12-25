<div align="center">
  <img alt="pi-prime" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/icon.png" width="96">
  <h1>pi-prime</h1>
  <p><strong>THE BEST YOU CAN GET.</strong> <em>Until you build your own.</em></p>
  <p>一条命令为 <a href="https://pi.dev">Pi</a> 装上原生终端与文件工具。运行时无需第三方 npm 依赖，仍可按自己的习惯定制 Agent。<br>代码与测试全部开源，欢迎反馈问题、分享复现结果或直接参与改进。</p>
  <p>
    <a href="https://arena.frontierharness.org/review/#run-70"><img alt="FrontierHarness Arena Lite 92% #1" src="https://img.shields.io/badge/FrontierHarness_Arena_Lite-92%25_%231-C4321D?style=flat&labelColor=101419"></a>
    <a href="https://www.npmjs.com/package/pi-prime"><img alt="npm version" src="https://img.shields.io/npm/v/pi-prime?style=flat&label=npm&color=1D3557&labelColor=101419"></a>
    <a href="https://pi.dev"><img alt="Pi Extension" src="https://img.shields.io/badge/Pi-extension-1D3557?style=flat&labelColor=101419"></a>
    <a href="https://github.com/l1ngzi/pi-prime/blob/main/LICENSE"><img alt="Apache-2.0 License" src="https://img.shields.io/badge/license-Apache--2.0-565B61?style=flat&labelColor=101419"></a>
  </p>
  <p><a href="https://github.com/l1ngzi/pi-prime/blob/main/README.md">English</a> · <a href="https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.zh-CN.md">高速文件系统评测</a></p>
</div>

```bash
pi install npm:pi-prime
```

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself-still.png">
    <img alt="介绍" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/introduce-yourself.webp">
  </picture>
</p>

## FrontierHarness Arena Lite

在与 Claude Code、Codex CLI、Antigravity CLI、OpenCode、原生 Pi、ZCode 等 [22 组官方基线](https://arena.frontierharness.org/)的比较中，pi-prime 用**最低的成本**、**最快的速度**，取得了**最高的通过率——[92%](https://arena.frontierharness.org/review/#run-70)**。官方基线中，OpenCode v2 以 **89%** 的通过率居首。

### 每次通过，耗时比其余最佳 (ZCode) 少 59%

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-zh-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-portrait-zh-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-zh-light.png">
    <img alt="FrontierHarness Arena Lite。pi-prime 通过率为 92%，平均每次通过耗时 6 分 50 秒。22 组基线中，最快的 ZCode 用时 16 分 45 秒，OpenCode v2 通过率最高，为 89%。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/score-zh-light.png">
  </picture>
</p>

### 每次通过，成本比其余最佳 (OpenCode v1) 低 12%

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-zh-dark.png">
    <source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-portrait-zh-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-zh-light.png">
    <img alt="通过率与每次通过成本。pi-prime 的成绩为 92%、4.02 美分。基线前沿依次为 OpenCode v1（80%、4.56 美分）、ZCode（88%、4.95 美分）和 OpenCode v2（89%、5.63 美分）。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/cost-zh-light.png">
  </picture>
</p>

> \* DeepSeek-V4.1-Flash-1017

## 核心特性

<details>
<summary><strong>持久化 Rust 终端与高速文件系统</strong> — <code>/reload</code> 后会话保留。Windows 预热后列出 VS Code 的 <code>src</code> 全部文件，速度是 Codex CLI 的 72.4 倍。</summary>

**持久化 Rust 终端**让 PTY / ConPTY 会话在 `/reload` 后继续运行，用 `/terminal` 就能接回。`exec_command` 返回 `session_id` 后，用 `terminal_io` 读取新增输出。启动时设了 `tty=true`，还可以向程序发送输入。

要让开发服务器在退出 Pi 后继续运行，可以用 `exec_command({ cmd: "npm run dev", detach: true })`。返回的 PID 和日志路径说明进程已启动，服务是否就绪还要单独检查。原会话关闭后，如果进程仍在运行，Pi 会在下次交互式启动时提醒你。用 `/terminal detached` 查看进程和日志路径，选中并确认后才会终止该进程及其子进程。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-zh-light.png">
    <img alt="持久化 Rust 终端示意图：Pi 执行 /reload 重载时，底层 Rust 守护进程与 PTY / ConPTY 会话持续运行不中断，重载后可通过 /terminal 无缝接回。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/persistent-terminal-zh-light.png">
  </picture>
</p>

**高速文件系统**通过常驻 Rust 进程执行常用搜索、目录枚举和简单命令，免去反复启动 Shell 的开销。Windows 下使用当前用户的权限并行调用 `NtQueryDirectoryFile`，无需管理员权限，也不安装系统服务。

用 `rg -t ts -n 'parseConfig' src` 搜索 TypeScript 代码，或用 `rg --files -g '*.ts' -g '!*.test.ts'` 列出排除测试文件后的清单，两者都能走快路径。文件类型沿用本机 ripgrep 的定义，按类型重复搜索时可以复用工作区索引。

用 `rg -F 'parseConfig' src` 这类区分大小写的字面量搜索时，已建好的索引可以跳过确定不含目标字串的大文本文件。其余候选文件仍由匹配器逐一核对。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-zh-light.png">
    <img alt="pi-prime 0.1.38 在 VS Code 仓库（21724 个跟踪文件）的 5 次热运行中位耗时。Windows 列出 src 全部文件耗时 43.60 ms，Codex CLI 为 3156.47 ms（72.4×）。Windows 定向搜索耗时 9.96 ms，Codex CLI 为 407.47 ms（40.9×）。macOS 递归 grep 耗时 176.91 ms，Codex CLI 为 3297.15 ms（18.6×）。Linux 定向搜索耗时 7.51 ms，Claude Code 为 60.45 ms（8.0×）。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/fast-filesystem-zh-light.png">
  </picture>
</p>

[查看 pi-prime 0.1.38 的 21 项 CLI 实测与 26 项原生 Shell 对照 →](https://github.com/l1ngzi/pi-prime/blob/main/docs/filesystem-benchmark.zh-CN.md)

</details>

<details>
<summary><strong>Smart Fold</strong> — 折叠冗余测试与刷屏日志，1000 条测试从约 10700 token 压到不到 300</summary>

面向模型自动折叠大批量通过的测试、重复轮询帧和进度条刷屏，把真正的报错留在视野正中；完整原始日志仍留在磁盘上，TUI 中按 `Ctrl+O` 可随时展开原文。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-zh-light.png">
    <img alt="Smart Fold 示意图：1000 个测试中仅有第 500 项失败时，原始约 10700 token 的日志被折成 3 行，仅向模型发送约 266 token，节省 97%。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-fold-zh-light.png">
  </picture>
</p>

- **测试、轮询与进度条去噪** — 自动折叠重复的测试通过记录和轮询输出。[0.1.38 公开实测](https://github.com/l1ngzi/pi-prime/actions/runs/50308084690)中，进度条刷新 5000 次，三个平台上回传给模型的结果均为 **75 B**。Claude Code 为 2235–2263 B，Codex CLI 为 10213 B。
- **报错自带源码**：构建、类型检查或测试失败时直接附带出错位置附近的真实源码，省掉一轮读文件。

</details>

<details>
<summary><strong>Smart Edit</strong> — 联动 Smart Read，支持行号锚点、首尾范围替换与单步重试</summary>

`read` 与 `edit` 在同一会话分支里共享已读记录与行号定位：先按需读出干净片段，再以极低输出 token 精准改写长代码块，避免同名误改或整批重发。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-zh-light.png">
    <img alt="Smart Edit 联动示意图：左侧 Smart Read 通过 forEdit 返回无分页噪音的 atLine 和 oldText 并记录读取指纹；右侧 Smart Edit 基于读取结果提供 atLine 按行锁定、through 首尾锚点替换长块与 retry 单步修正。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/smart-edit-zh-light.png">
  </picture>
</p>

- **文件路径**和终端工作目录都保留开头的 `@`。`@types/global.d.ts` 和 `types/global.d.ts` 指向两个不同的文件。
- **Smart Read 标记读取**：`forEdit: true` 直接返回干净的 `{ atLine, oldText }` 块，同时记录已读范围指纹并校验 UTF-8 与路径边界。
- **Smart Edit 精准写入**：同名文本用 `atLine` 锁行，已读长代码块用 `oldText` + `through` 替换免复述全文；遇歧义返回最短区分候选块，批量编辑单条失败时只传 `retry` ID 与修正行号即可复核落盘。

</details>

<details>
<summary><strong>Compact &amp; Recall</strong> — 结构化交接与编号约束继承，压缩后仍可按需找回原话</summary>

压缩后的交接摘要会写明你要做什么、哪些结果已经验证、接下来从哪里继续。你的要求单独保存，方便在多轮压缩后继续沿用。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-zh-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-zh-light.png">
    <img alt="Compact & Recall 示意图：长会话分支压缩为结构化 summary 与编号继承的 remember/forget 约束；压缩后自动激活 session_recall，可随时按关键词或角色从原分支找回精确原话。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/launch/compact-recall-zh-light.png">
  </picture>
</p>

- **保留授权边界** — 压缩提示要求模型保留授权范围和条件，移除已过期或已用完的授权。拿不准是否用过时，标明再次行动前要核实什么。
- **按需找回原话** — 压缩后，`session_recall` 可以按关键词、发言角色、工具名或执行结果检索当前分支。它不可用时，交接摘要会附上已保存的全部要求。

</details>

<details>
<summary><strong>独立代码审核</strong> — 直接请主 Agent 找审核员复核</summary>

> 让独立审核员检查一下最近一次提交有没有破坏分页逻辑，和上一个版本对照验证。

主 Agent 调用 `spawn_agent`，指定 `type: "reviewer"`，等审核报告返回后再继续。期间可以照常发消息，Pi 会按原生机制排队。按 Esc 中断当前任务。

**Reviewer** 卡片用一行显示当前状态和最近的操作，包括 Code Mode 里的调用。展开卡片（默认 Ctrl+O），可在固定 12 行的窗口里回看最近 12 张工具卡片。全屏模式下把鼠标移到窗口内滚动，两种模式都可用 Alt+PgUp / Alt+PgDn 翻页。滚到底部后自动跟随新输出。审核完成后，展开可查看原始报告。

审核员只接收任务说明和仓库概况，在临时 Git 副本里检查和测试，看不到主对话历史。交付前如果审核目标已经改变，pi-prime 会拦下过期报告。单独请求审核不代表授权修改工作区。

审核员默认沿用主 Agent 的模型和思考等级。可通过 `PI_PRIME_REVIEW_MODEL=provider/model:high` 指定专用模型。

**旧版升级提示** — 已移除 `/review` 命令和 `review` 工具。需要审核时直接告诉主 Agent。此前用 `-review` 禁用独立审核的用户，请把工具配置改为 `-spawn_agent`。

</details>

<details>
<summary><strong>交互与底座增强</strong> — 新版 <code>/model</code> 选择器、实时 TPS、TUI 密钥脱敏与高缓存命中</summary>

把日常高频用到的 TUI 交互和底层服务商细节一并打磨顺手，不打扰原有工作流。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
    <img alt="在 Pi 中搜索并收藏模型，将思考等级设为 high，再移动到收藏列表顶部。" src="https://raw.githubusercontent.com/l1ngzi/pi-prime/main/docs/assets/model-picker-light.gif">
  </picture>
</p>

输入 `/model` 打开选择器，直接打字即可跨服务商模糊搜索：

| 按键 | 操作 |
|---|---|
| `Enter` | 切换到当前选中的模型 |
| `Ctrl+S` | 设为默认模型（默认键位） |
| `Ctrl+D` | 收藏或取消收藏当前模型 |
| `→` / `↑↓` / `←` | 在已收藏模型上按 `→` 进入思考等级，`↑↓` 调整，`←` 返回 |
| `Alt+↑` / `Alt+↓` | 调整收藏列表顺序（也支持拖拽排序） |
| `Esc` | 返回上一级或关闭选择器 |

- **底栏实时 TPS 指示器**：在 Pi 原生底栏实时显示每秒输出速率（覆盖正文、思考与工具调用，中英文分别估算），响应快慢一目了然。
- **TUI 显示层自动脱敏**：共享屏幕或录屏时，界面自动遮蔽 API Key、JWT、私钥与敏感环境变量值；脱敏仅作用于显示层，不破坏模型输入与磁盘完整日志。
- **Code Mode** 默认在 12 秒后将长脚本转入后台，可用 `job_id` 取回结果或取消。脚本由 QuickJS 执行，语法出错时用 V8 辅助定位。
- **服务商适配**支持 OpenRouter 临时 `402` 重试、Gemini 提示前缀缓存保持（Arena Lite 实测缓存命中率 98.44%）及 Linux cgroup 资源限额感知。

**文件改到一半，Pi 中断了怎么办？** 重新打开已保存会话的原分支，或执行 `/reload`。如果看到中断提示，告诉 Pi「继续核验刚才的文件」。用提示里的 `job_id` 继续等待时，扩展会校验脚本和已写文件的 SHA-256，重放已确认的结果，后续只允许读取。等待时间设为 0 只查状态。取消会清除恢复记录，保留已写入的内容。

恢复仅适用于只使用 `read`、`edit`、`write` 的脚本。写入结果不明、文件已变化或脚本还要继续写入时都会停下。临时记录保存在 Pi 的 agent 目录下的 `pi-prime-recovery`，可能包含之前读到的文本。敏感信息检测命中或整条记录超过 512 KiB 时跳过保存。取回结果或取消后清除记录。闲置记录在 48 小时后过期，打开已保存会话时清理。

</details>

<details>
<summary><strong>Harness 指令与提示词工程</strong> — 针对 GPT-6.2 Sol、GPT-6.2 Astra 与 Gemini 4 Neon 定点调校的极简高密度准则</summary>

- **核心准则** — 要求模型按你的实际目标完成任务，保护已有成果并遵守授权范围，遇到卡点时用证据检验不同解释，最后从你实际使用的入口验证结果。
- **模型适配的工具策略**：对 GPT 系列自动启用 Code Mode 的 `only` 模式以减少多步往返，其他模型（如 Gemini、Claude、DeepSeek 等）同时保留直接工具调用与 Code Mode，在 Arena Lite 实测中对其他现代推理模型同样有效。
- **低侵入、可定制**：不绑死提示词，你随时可以在项目指令或自定义扩展中叠加自己的工作流规则；对于推理与指令遵循能力较弱的早期模型，建议按需补充更细化的步骤约束。

> \* 提示：这套指令面向真实世界的工程交付——跑通测试只是底线，模型还会兼顾整体架构、可维护性与对人类友好的代码质量，因此日常任务中可能带来稍长的耗时或更高的单次成本

</details>

## 安装与更新

**0.1.39 更新** — 完整适配 Pi 1.11–1.12（含 `gemini-helium`、`directCallError` 与干净的 Unicode/`@` 图片路径），同步升级交互式终端 ANSI 渲染与零阻塞缓冲、结构化锁竞争/未发送输入回执及原子化的 `read(forEdit)`。

**从 0.1.34 之前的 Windows 版本升级** — 如果旧版装过文件系统服务，请先在旧版中执行 `/terminal fs uninstall`，再更新扩展。更新不会自动卸载已有服务。

<details>
<summary><strong>安装要求、临时试用与更新</strong> — Node.js 22.19+、Windows PowerShell 7</summary>

使用最新稳定版 [Pi](https://pi.dev) 和 Node.js 22.19.0 或更新版本。Windows 需要 PowerShell 7（`pwsh`），Linux 和 macOS 使用 `bash`。

```bash
pi install npm:pi-prime                # 安装扩展
pi -e npm:pi-prime                     # 不安装，单次临时试用
pi update --extension npm:pi-prime     # 更新扩展
```

Windows、Linux 和 macOS 均提供 x64 和 ARM64 版本。默认安装只下载扩展和一份匹配的原生程序，无需管理员权限。若主动省略可选依赖，Pi 会保留内置 Shell 工具。需要原生终端时，可核对并执行 `[pi-prime] Native terminal skipped` 提示中的 `node` 命令，再执行 `/reload`。

npm 包只加载一个 ESM 扩展文件，源码开发仍使用 TypeScript 入口。要在本地验证发布包，依次运行 `npm ci --legacy-peer-deps`、`npm test` 和 `npm run pack:extension`。最后一步会在临时目录启动本地测试仓库，禁用安装脚本，通过 Pi 安装并验证主包和本机平台包。

</details>

---

[更新日志](https://github.com/l1ngzi/pi-prime/blob/main/CHANGELOG.md) · [Apache-2.0](https://github.com/l1ngzi/pi-prime/blob/main/LICENSE) · [版权声明](https://github.com/l1ngzi/pi-prime/blob/main/NOTICE) · [第三方许可](https://github.com/l1ngzi/pi-prime/blob/main/THIRD-PARTY-NOTICES.txt)
