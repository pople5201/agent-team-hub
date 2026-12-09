<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Team-Hub — Multi-Model AI Dev Team Orchestration Ledger" width="100%" />

  <h1>Team-Hub</h1>
  <p><strong>开箱即用的本地优先 · 多模型三层 AI 研发团队编排账本</strong></p>
  <p>
    <code>Lead → PM → 多职能 Workers</code> · SQLite WAL 状态机 · Git Worktree 物理隔离 · 原生 Stdio MCP · Orca v2 插件 &amp; 全屏 Web 看板
  </p>

  <p>
    <a href="https://github.com/pople5201/agent-team-hub/releases"><img src="https://img.shields.io/github/v/release/pople5201/agent-team-hub?style=flat-square&color=4f46e5" alt="GitHub Release" /></a>
    <a href="https://github.com/pople5201/agent-team-hub/actions/workflows/ci.yml"><img src="https://github.com/pople5201/agent-team-hub/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1.svg?style=flat-square" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >=22.5" />
    <img src="https://img.shields.io/badge/Dependencies-Zero%20Native%20Deps-0ea5e9?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Protocol-MCP%20Stdio-8b5cf6?style=flat-square" alt="MCP Stdio" />
    <img src="https://img.shields.io/badge/Co--Created%20with-Antigravity%20AI-ec4899?style=flat-square" alt="Co-Created with Antigravity AI" />
  </p>

  <p>
    ✨ <strong>联合共创（Human × AI Co-Creation）</strong>：由 <a href="https://github.com/pople5201"><strong>饭团🍙 (@pople5201)</strong></a> 与 <a href="https://github.com/google-antigravity"><strong>Antigravity (@google-antigravity)</strong></a> 共同打造 · <a href="AUTHORS.md">创作者名单</a>
  </p>

  <p>
    <strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="https://github.com/pople5201/agent-team-hub/releases">版本发布 (Releases)</a> · <a href="https://github.com/pople5201/agent-team-hub/discussions">架构讨论 (Discussions)</a>
  </p>
</div>

---

## 💬 为什么开源这个项目？（诚邀拍砖 & 交流）

目前「多 Agent 协同研发团队」整个行业都还处在摸索期，**没有任何一套 100% 完美的银弹方案**。

**Team-Hub** 不是一个纸上谈兵的 Demo，而是我在真实同时推进多个全栈、运维和内容项目时，被「多窗口文件打架、模型忘记历史架构决策、上下文爆炸、半夜死循环烧 Token、不同厂商模型（Claude / Codex / Antigravity / Gemini）各自为战」逼出来的一套**工程化本地账本 + 编排插件**。

把完整代码和插件原样开源，私心非常直接：
> **希望能让更多正在折腾多 Agent 协作的朋友直接装上去跑起来，用完之后狠狠给我提意见！**
> 无论是架构设计上的槽点、工作流里的反人类细节、更好的跨模型审查/唤醒策略，还是你自己在多 Agent 团队实战里踩过的坑，都非常欢迎在 [Issues](../../issues) 或 [Discussions](../../discussions) 里直接拍砖交流。

---

## 🖼️ 实机效果一览（Orca 三栏工作台 + 全屏 Web 看板）

### 1. Orca 侧边栏插件 · 三栏多模型协同实战界面

**左栏**自动按「总负责人 + 总控 ↳ 多职能子工作区」分组呈现独立 Git Worktree；**中栏**为当前角色调用 `team-hub` MCP 验收/合并工单的实时对话流；**右栏**为开箱即用的 **Team-Hub 编排面板**（实时 KPI、Epic 进度、自动唤醒开关、单主会话复用与网页总控热切换）：

<div align="center">
  <img src="docs/assets/orca-workspace-demo.png" alt="Team-Hub in Orca 3-Pane Workspace Preview" width="100%" />
</div>

### 2. 全屏本地 Web 看板（Obsidian Glass 深色主题）

随 Orca 插件自动托管于 `http://127.0.0.1:3888`（脱离 Orca 也可通过 `npm run daemon` 独立运行），零构建步骤、零前端依赖：

<div align="center">
  <img src="docs/assets/web-board-demo.png" alt="Team-Hub Web Dashboard Preview" width="100%" />
</div>

- **顶部角色矩阵**：实时显示每个职能角色绑定的 Agent CLI、具体模型 ID、在线/工作状态、当前工单与持久记忆卡；支持随时切换模型、增删自定义角色。
- **Epic 进度中枢**：集成分支名、合并进度条、自动投递队列数，全部工单合入后自动开放终审。
- **五列工单看板**：`待认领/退回` → `执行中(带租约倒计时)` → `待验收(PM/跨审)` → `已通过/已合并` → `熔断待裁决(NEEDS_LEAD)`，附带「架构规范与历史否决（VETO）」及「审计时间线」。

---

## 🔥 它解决什么痛点？

| 常见多 Agent 踩坑 | 朴素脚本 / 聊天室方案 | Team-Hub 工程化解法 |
| :--- | :--- | :--- |
| **并行改代码互相覆盖** | 多个 Agent 共用同一目录，频繁脏工作区冲突 | 每岗独立 **Git Worktree + 独立分支 + `.agent-role` 身份锚点**，`file_scope` 冲突提示，PM 独占 `integration_branch` 合并权 |
| **模型越权 / 自己审自己** | 仅靠 Prompt 叮嘱「你是后端别改架构」 | **3 级权威身份链（`.agent-role` > Git 分支 > 环境变量）**在 MCP 代码层强制鉴权；`cross_review` 物理禁止作者自审 |
| **断线丢状态 / 死循环烧钱** | 聊天上下文断了就全忘，失败无限重试 | **SQLite WAL 原子事务账本 + 租约 TTL 自动回收 + `max_retries` 熔断自动升级 `NEEDS_LEAD`** |
| **反复重复踩历史坑** | 每次新会话都要重新解释之前否决过的方案 | **`VETO` 否决决策账本 + 每岗持久记忆卡**，每次 `task_claim` 自动注入上下文 |
| **疯狂新开会话导致混乱** | 每来一条通知就 spawn 一个新窗口 | **单主会话长期复用 + SQLite `pending_deliveries` 合并队列**：目标正在工作时自动攒批，空闲瞬间一次投递 |
| **安装配置地狱** | 手动改 5 份 JSON、编译原生 C++ sqlite 依赖 | **零 npm 依赖（Node 22 内置 `node:sqlite`）+ 自动生成便携 `~/.team-hub/mcp-entry.mjs` + 自动同步 `SKILL.md`** |

---

## 🏛️ 核心架构

### 1. 三层逐级汇报 & Git Worktree 隔离

```mermaid
flowchart LR
  User(("人类 / 决策者")) <--> Lead["Tier 1: Lead 总负责人\n(Orca 会话 或 浏览器 Web AI)"]
  Lead <-->|"立项 / 架构决策 / 死锁裁决"| PM["Tier 2: PM 总控\n(拆单 / 验收 / 独占集成分支合并)"]

  subgraph Hub["Team-Hub 本地核心 (Node 22 + SQLite WAL + Stdio MCP)"]
    DB[("SQLite WAL 账本\nEpics · Tasks · Decisions · Deliveries")]
    MCP["Stdio MCP Server\n11 个强鉴权工具"]
    UI["Orca 侧边栏面板 + 127.0.0.1:3888 看板"]
    MCP <--> DB
    UI <--> DB
  end

  subgraph Workers["Tier 3: 动态职能执行者 (独立 Git Worktree + 任意模型自由混搭)"]
    W1["ui_design / frontend\n(Claude / Antigravity)"]
    W2["backend / core_be\n(Codex / Claude)"]
    W3["ops_release / qa / 自定义\n(任意 Agent CLI)"]
  end

  PM <-->|"派单 / 跨模型盲审 / 合并"| W1
  PM <-->|"派单 / 跨模型盲审 / 合并"| W2
  PM <-->|"派单 / 跨模型盲审 / 合并"| W3
  Lead -.-> MCP
  PM -.-> MCP
  W1 -.-> MCP
  W2 -.-> MCP
  W3 -.-> MCP
```

### 2. 工单状态机与熔断机制

```mermaid
stateDiagram-v2
  [*] --> PENDING: PM task_create (含 depends_on 环路检测)
  PENDING --> IN_PROGRESS: Worker task_claim (签发 lease_token)
  IN_PROGRESS --> PENDING: 租约超时自动回收 / 强制解锁
  IN_PROGRESS --> IN_REVIEW: Worker task_submit (commit + 测试 + 截图证据)
  IN_REVIEW --> IN_REVIEW: 独立执行者 cross_review (禁止自审)
  IN_REVIEW --> APPROVED: PM pm_gate approve (校验截图门禁)
  IN_REVIEW --> REJECTED: PM pm_gate reject (未达 max_retries)
  REJECTED --> IN_PROGRESS: 原/改派执行者重新认领修复
  IN_REVIEW --> NEEDS_LEAD: 拒绝次数 >= max_retries 自动熔断
  NEEDS_LEAD --> PENDING: Lead task_arbitrate (解封/改派/降级)
  NEEDS_LEAD --> CANCELLED: Lead/PM 废止工单
  APPROVED --> MERGED: PM task_merge (真实 --no-ff SHA)
  MERGED --> [*]: 全部合入后 Epic 自动转为 READY_FOR_LEAD
```

---

## ⚡ 30 秒开箱即用

### 环境要求

- **Node.js `>= 22.5.0`**（直接使用内置 `node:sqlite`，**零 `npm install`、零原生编译**）
- **Git**（用于 Worktree 隔离与分支合并）
- **macOS / Linux**（推荐搭配 [Orca](https://github.com/stablyai/orca) 使用完整插件体验，也可脱离 Orca 独立用于 Claude Code / Codex / Cursor）

### 方式一：Orca 一键安装（推荐 · 开箱即用）

```bash
git clone https://github.com/pople5201/agent-team-hub.git
cd agent-team-hub
./scripts/install.sh
```

一条命令自动完成全部初始化：
1. 跑完完整自动化测试套件（验证本地 `node:sqlite` 与状态机）
2. 生成便携启动入口 `~/.team-hub/mcp-entry.mjs`（无需手改任何绝对路径）
3. 自动安装 `SKILL.md` 到 `~/.agents/skills/team-hub/` 及本机已有的 Claude / Codex / Antigravity Skills 目录
4. 注册并安装 Orca v2 插件（**内置 MCP 服务 + 侧边栏编排面板 + 自动托管 `http://127.0.0.1:3888` 全屏看板**）

> 首次安装 `trusted-worker` 插件时，若 Orca 安全门禁输出确认指纹，按提示补执行 `./scripts/install.sh --approve <fingerprint>` 即可。
> 安装完成后，在 Orca 左侧栏打开 **Team-Hub**，点击 **`+ 建项目`** 选择任意本地 Git 仓库和模板，即可一键拉起整套多角色 Worktree 团队！

### 方式二：脱离 Orca 独立运行（Claude Code / Codex / Cursor）

```bash
git clone https://github.com/pople5201/agent-team-hub.git
cd agent-team-hub
./scripts/install.sh --skip-orca
```

1. 在你的 Agent 客户端 MCP 配置中加入一份全局 Stdio MCP：
   ```json
   {
     "mcpServers": {
       "team-hub": {
         "command": "node",
         "args": ["--no-warnings", "/Users/you/.team-hub/mcp-entry.mjs"]
       }
     }
   }
   ```
2. 初始化角色 Worktree（或直接使用模板脚本）：
   ```bash
   ./scripts/init-worktrees.sh /path/to/your-git-repo
   ```
3. 启动本地全屏 Web 看板：
   ```bash
   npm run daemon
   # 访问 http://127.0.0.1:3888
   ```

> **安全边界提示**：Team-Hub 的 `SKILL.md` 遵循**「默认关闭、按需激活」**原则——普通单人对话或没有 `.agent-role` 的仓库绝不会触发团队工单流，不污染你的日常单 Agent 体验。

---

## 🧩 内置模板与 11 个 MCP 工具

### 4 套开箱模板（角色 & 模型完全解耦，支持随时自定义增删）

| 模板 ID | 适用场景 | 预置职能角色 |
| :--- | :--- | :--- |
| `web_site`（默认） | 完整网站 / 全栈 SaaS | `lead`, `pm`, `ui_design`, `frontend`, `backend`, `seo_opt`, `docs_prep`, `ops_release`, `general_dev` |
| `software_dev` | 客户端 / 工具 / App | `lead`, `pm`, `core_be`, `client_fe`, `ui_design`, `qa_audit`, `ops_release` |
| `research_intel` | 深度调研 / 竞品情报 | `lead`, `pm`, `collector`, `fact_check`, `analyst_writer` |
| `content_studio` | 内容矩阵 / 专栏创作 | `lead`, `pm`, `topic_research`, `writer`, `visual_design`, `editor_publish` |

### 11 个 Stdio MCP 工具（强鉴权 + 零 stdout 污染）

| 工具名 | 权限层级 | 核心职责 |
| :--- | :--- | :--- |
| `team_status` | 全员 | 拉取精简全局态势、自动回收超时租约、查看待办队列与活跃决策 |
| `epic_manage` | `lead` | 立项 (`create`)、更新架构规格 (`update`)、终审收口 (`finalize_review`) |
| `decision_record` | `lead` / 全员读 | 记录架构约束 (`ARCH`)、历史否决红线 (`VETO`)、角色持久记忆与列表查询 |
| `task_create` | `pm` | 拆解原子工单，内置 `depends_on` DAG 环路检测、`file_scope` 与截图门禁 |
| `task_claim` | Workers | 认领工单、签发租约 `lease_token`，自动注入 `arch_spec`、`VETO` 与共享依赖清单 |
| `task_heartbeat` | Workers | 续约心跳并汇报阶段进展，防止长任务误判超时 |
| `task_submit` | Workers | 提交真实 `commit_sha`、测试结果、截图证据与实现摘要 |
| `task_review` | Workers / `pm` | 独立执行者只读盲审 (`cross_review`，严禁自审) & PM 正式验收门禁 (`pm_gate`) |
| `task_merge` | `pm` | 登记 `integration_branch` 真实合并 SHA，自动解锁下游依赖工单与 Epic 终审 |
| `task_arbitrate` | `lead` / `pm` | 死锁裁决、强制解锁、改派角色、废止工单、人工升级 |
| `notify_role` | `lead` / `pm` / Workers | 写入可靠投递队列并按需唤醒目标角色主会话（支持多消息合并防轰炸） |

---

## 🌐 可选扩展：双通道总控（Orca 原生 ⇄ 浏览器网页 AI）

部分重度用户习惯用**浏览器网页版长上下文模型（如 Gemini Web / Claude Web）**担任 Tier-1 总负责人（Lead）把控架构和方向，同时让本地 Orca 里的 PM 和各路 CLI 模型写代码跑测试。

Team-Hub 内置了可随时热切换的双通道能力（**100% 可选，不用可完全忽略**）：
- 侧边栏一键在 **Orca 原生主会话** 与 **Web / 浏览器对话** 之间切换，随时回退不锁死；
- 仓库附带 [`extras/web-lead-proxy/`](extras/web-lead-proxy/README.md)，包含零依赖严格只读代码检查 MCP（`lead-readonly-mcp.mjs`，自动屏蔽 `.env*`、私钥与 `.local/`）及本地 SSE 代理启动脚本。

---

## 🧠 开放探讨：多 Agent 团队的未解难题（欢迎一起讨论！）

正如开头所说，这套系统目前还在高频演进中。以下 4 个问题我自己也仍在反复权衡，非常欢迎你在 [Discussions](../../discussions) 或 [架构讨论 Issue](../../issues/new?template=architecture_discussion.md) 里分享你的看法：

1. **三层架构（Lead → PM → Workers）vs 扁平 Swarm**：引入 PM 层带来极强的合并秩序和架构一致性，但也多了一跳交接延迟和 Token 成本。你的项目规模多大时觉得值得分层？
2. **「单主会话长期复用」vs「每张工单开全新短会话」**：Team-Hub 默认优先复用每岗主会话（靠 `pending_deliveries` 排队投递）以保留项目默契，但上下文增长到 120K+ 后模型注意力的衰减该如何优雅轮换？
3. **跨模型盲审（Cross-Review）的性价比**：目前让另一角色做只读 diff 审查 + 强制 UI 截图验收确实拦下了大量低级幻觉，还有哪些低成本、高信噪比的自动化门禁值得引入？
4. **本地多仓库共享依赖缓存 vs 完全独立环境**：我们在 Worktree 创建时做了依赖缓存软链复用加速，但在 Monorepo / Python venv / Go workspace 场景下还有哪些边界情况？

---

## 📁 项目结构

```text
team-hub/
├── orca-plugin.json          # Orca v2 插件清单（零硬编码本机路径，支持便携引导）
├── src/
│   ├── core/                 # 纯 Node + node:sqlite 状态机、鉴权、模板、工作区编排、监控
│   ├── mcp/server.js         # 零 stdout 污染的 Stdio MCP Server（11 工具）
│   ├── daemon/web-server.js  # 本地多项目全屏 Web 看板（默认 127.0.0.1:3888）
│   └── plugin/               # Orca trusted-worker 后台守护 & 侧边栏 HTML 面板
├── skills/team-hub/SKILL.md  # 多模型协作规约（默认关闭、按需激活）
├── scripts/
│   ├── install.sh            # 一键测试 + 便携 MCP 引导 + 安装 Skill + 注册 Orca 插件
│   ├── init-worktrees.sh     # 脱离 Orca 时手动初始化 Worktree 的 CLI 脚本
│   ├── team-hub-cli.sh       # 轻量 CLI 封装
│   └── sync-github.sh        # 带隐私/密钥漏出守卫的一键同步推送脚本
├── extras/web-lead-proxy/    # 可选扩展：浏览器 Lead 只读代码 MCP + 本地 SSE 代理
├── docs/                     # 24h 自动化巡检 Prompt 模板与视觉素材
└── tests/engine.test.js      # 完整端到端状态机、鉴权、并发与引导测试套件
```

---

## 🧪 开发、测试与持续同步

```bash
# 运行完整自动化测试套件（Node >= 22.5）
npm test

# 校验 Orca v2 插件清单
npm run validate:orca

# 带隐私路径/密钥扫描 + 测试校验的一键 GitHub 同步
npm run sync:github -- "feat: your commit message"
```

提交 PR 或架构改进前，建议先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 中的核心工程约束（如 `src/core/*` 与 `src/mcp/*` 严禁 `console.log`、统一 UTC ISO 时间戳、SQLite `BEGIN IMMEDIATE` 事务等）。

---

## ✨ 创作者 / Creators

本项目是一次真实落地的 **Human × AI 联合共创（Co-Creation）**：

<table>
  <tr>
    <td align="center" width="220">
      <a href="https://github.com/pople5201">
        <img src="https://github.com/pople5201.png?size=96" width="64" height="64" alt="饭团🍙" style="border-radius:50%;" /><br />
        <strong>饭团🍙 (@pople5201)</strong>
      </a><br />
      <sub>发起人 &amp; 产品架构师</sub>
    </td>
    <td align="center" width="220">
      <a href="https://github.com/google-antigravity">
        <img src="https://github.com/google-antigravity.png?size=96" width="64" height="64" alt="Google Antigravity" style="border-radius:50%;" /><br />
        <strong>Antigravity (@google-antigravity)</strong>
      </a><br />
      <sub>AI 联合创作者 &amp; 工程搭档</sub>
    </td>
  </tr>
</table>

- **饭团🍙 ([@pople5201](https://github.com/pople5201))**：提出三层研发团队协作理念、实战多项目压测验证、核心产品决策与交互打磨。
- **Antigravity ([@google-antigravity](https://github.com/google-antigravity))**：协同设计并实现 SQLite WAL 状态机账本、11 工具 Stdio MCP 服务、Orca v2 便携插件、双端 UI 重构与 32 项自动化测试套件。

详细共创记录见 [AUTHORS.md](AUTHORS.md)。也欢迎更多开发者加入共创，提交 PR 或在 [Discussions](../../discussions) 中贡献你的多 Agent 工程实践！

---

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源。如果它帮你的多 Agent 协作少踩了一点坑，欢迎点个 ⭐ Star，更欢迎把你的改进想法写进 Issues / Discussions！
