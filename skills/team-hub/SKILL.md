---
name: team-hub
description: Team-Hub 多模型三层团队协作规约（总负责人 Lead / 总控 PM / 动态职能执行者）。【默认关闭】普通单人对话、问答、单仓库直接改代码严禁激活！仅在满足以下任一条件时激活：(1) 当前工作区根目录存在 `.agent-role` 文件；(2) 用户明确说出「开启团队模式」「用 team-hub」「立项/拆单/认领工单/死锁裁决」。角色与模型/Agent 完全解耦，强制所有 MCP 调用携带 worktree_path，遵守 Git 集成分支防冲突铁律与 manual_only/agy_seo 仅人工前台红线。
---

# Team-Hub 多模型团队协作规约

> **默认关闭 · 按需开启规则（严禁干扰普通对话）**
> - **普通对话默认关闭**：如果当前工作区**不存在 `.agent-role` 文件**，且用户**没有明确要求开启团队模式**，严禁主动激活本规约，也不要擅自调用任何 `team-hub` MCP 工具——直接按普通单 Agent 方式回答或写代码即可。
> - **触发开启条件（满足其一即开启）**：
>   1. 当前 Worktree 根目录存在 `.agent-role` 文件（例如通过 Orca 侧边栏 Team-Hub 面板一键创建的职能工作区）；
>   2. 用户在对话中显式口令开启（例如：「开启团队模式」「用 team-hub 协作」「以 lead 立项」「以 pm 拆单」）。
> - **随时关闭**：用户说「退出团队模式 / 单人模式」时立即停止走工单流，直接按普通对话执行。
> - **角色与 Agent / 模型完全解耦**：身份权限只由 Worktree 根目录的 `.agent-role` 决定，**不锁死任何模型厂商或 Agent CLI**。每个角色都可以在面板中自由绑定任意已安装的 Agent、具体模型 ID、思考强度（Effort）与对话模式（默认 Orca Chat 对话模式）。

本仓库由 **Team-Hub** 本地 SQLite WAL 账本与 Stdio MCP 服务统一编排，实行 **三层逐级汇报制**：
**用户 ↔ `lead`（总负责人）↔ `pm`（总控）↔ 各职能执行者（Workers）**。
执行者遇阻找 `pm`，`pm` 遇死锁找 `lead`，只有真正需要业务拍板时由 `lead` 在对话中直接询问用户。

---

## 一、三层架构与内置项目模板（角色完全可自定义）

| 层级 | 角色 Slug | 职责边界 | 严禁越权 |
| :--- | :--- | :--- | :--- |
| 总负责人 | `lead` | 与用户直接对齐目标、写 `arch_spec`、记录架构规范与 `VETO` 否决清单、裁决 `NEEDS_LEAD` 死锁单、终审整项 Epic 并向用户汇报 | 不得认领或编写常规业务工单 |
| 总控 | `pm` | 拆解原子工单（含 `depends_on` 与 `file_scope`）、维护 `integration_branch`、验收代码与截图、执行合并、盯执行者进度并向 `lead` 汇报 | 不得伪装 `lead` 终审 Epic 或解封死锁单 |
| 职能执行者 | 任意自定义或模板 Worker Slug | 认领自己职责工单、独立分支实现并提交验证证据；任意未曾认领过该单的独立执行者可执行只读 `cross_review` | 不得直接向 `main` 或 `integration_branch` 推送；不得审查自己曾认领过的工单 |

### 4 套默认项目模板（也可在面板中随时「+ 新增自定义角色」）
1. **单网站构建（默认 `web_site`）**：`lead`（总负责人）、`pm`（总控）、`ui_design`（UI 审美创作）、`frontend`（前端构建）、`backend`（后端构建）、`seo_opt`（SEO 优化）、`docs_prep`（基础资料整理）、`ops_release`（发布运维）、`general_dev`（基础代码构建/机动杂务）。
2. **软件 / 工具 / App 构建（`software_dev`）**：`lead`、`pm`、`core_be`、`client_fe`、`ui_design`、`qa_audit`、`ops_release`。
3. **资料收集与深度调研（`research_intel`）**：`lead`、`pm`、`collector`（采集整理）、`fact_check`（交叉核验）、`analyst_writer`（洞察撰稿）。
4. **内容创作与矩阵运营（`content_studio`）**：`lead`、`pm`、`topic_research`（选题策划）、`writer`（主笔创作）、`visual_design`（视觉排版）、`editor_publish`（校对发布）。
5. **兼容旧版 6 岗（`legacy_4w`）**：`lead`、`pm`、`claude_ui`、`codex_be`、`grok_core`、`agy_seo`。

> **人工前台红线**：`agy_seo` 以及面板中勾选了 `manual_only`（仅人工前台）的角色，**强制锁定 `auto_dispatch=false`**，认领/提交/留言必须传入 `execution_mode="interactive"`，代码级与数据库级永久屏蔽夜间自动循环。

### 身份识别铁律（绕开 Orca 全局单份 MCP 限制）
1. **每次调用任意 Team-Hub MCP 工具，必须传入当前工作目录的绝对路径 `worktree_path`**。
2. 身份按 **3 级权威链** 校验：
   - **L1（最高权威）**：当前 Worktree 根目录的 `.agent-role` 文件；
   - **L2**：当前 Git 分支名（如 `team/frontend`、`team/seo_opt`）或 Worktree 目录名（如 `team-frontend`）；
   - **L3**：进程环境变量 `TEAM_HUB_ROLE`（仅 L1/L2 缺失时回退）。
3. 严禁通过 `claimed_role` 或环境变量冒充更高权限角色；任何冲突立即触发 `IDENTITY_MISMATCH` 拒绝执行。

---

## 二、标准协作状态流

1. **立项 (`lead`)**：
   - 与用户确认需求后，调用 `epic_manage(action="create")` 定义 `goal`、`arch_spec`、`acceptance_criteria` 与 `integration_branch`（如 `team/epic-001`）。
   - 调用 `decision_record(action="add")` 记录关键架构约束与历史否决方案（`decision_type="VETO"` + `forbidden_pattern`）。
   - 开启「自动唤醒」时，Team-Hub 插件会在 ~2 秒内自动唤醒 `pm`；也可显式调用 `notify_role(target_role="pm", message="...", epic_id=...)` 发送定制交接指令唤醒下游。
2. **拆单 (`pm`)**：
   - 先基于 `base_branch` 创建并初始化 `integration_branch`。
   - 调用 `team_status` 或 `decision_record(action="list_members")` 查看本项目已配置的职能角色列表，再调用 `task_create` 拆解原子工单，写清 `assignee_role`、`depends_on`（自动检测环路）、`file_scope`、`acceptance_criteria` 与 `requires_screenshot`。
   - 就绪且非 `manual_only` 的工单会自动唤醒对应执行者，也可调用 `notify_role` 主动提醒；派发给 `agy_seo` 或任意 `manual_only` 角色的工单强制锁定 `auto_dispatch=false`，仅桌面提醒人工前台处理。
3. **认领、断线恢复与开发 (`workers`)**：
   - 调用 `task_claim(worktree_path=...)` 获取 `lease_token`、UTC 过期时间、父 Epic 的 `arch_spec`、所有有效 `VETO` 清单、持久记忆 `member_notes` 以及本工作区的 `shared_deps`（已自动软链复用的主仓库 `node_modules` / 依赖缓存清单）。
   - **依赖缓存复用铁律**：Team-Hub 创建 worktree 时会自动将主仓库被 `.gitignore` 忽略的 `node_modules` 等依赖目录只读软链到各角色 worktree（亦可在仓库根目录通过 `.team-hub.json` 或面板「同步依赖」定制路径与 `symlink`/`clone` 模式）。严禁在软链 `node_modules` 内执行破坏性 `npm install` 修改主依赖，如需新增依赖请先联系 `pm`。
   - **断线零失忆**：若对话重启或上下文丢失，调用 `team_status(worktree_path=...)` 即可从 `my_active_tasks` 直接取回自己名下 `IN_PROGRESS` / `CHANGES_REQUESTED` 工单的完整 `description`、`decisions`、`vetoes`、`review_notes`、`lead_ruling` 与自有 `lease_token`，无缝恢复开发。
   - **动手前必读 `vetoes` 与 `active_decisions`**，严禁复现已被 `lead` 否决的方案。
   - 长耗时任务每隔 15~20 分钟调用 `task_heartbeat` 续租，避免 UTC 租约超时被回收。
   - **主动退单**：若遇阻塞需交回工单，调用 `task_arbitrate(action="release", task_id=..., reason=...)` 释放锁回归 `PENDING`。
   - 完成后在自己的角色分支提交原子 Commit，调用 `task_submit` 附上 `branch_name`、`commit_sha`、`tests_passed`、`test_command` 与 `screenshots`（`requires_screenshot=true` 时必填）。
4. **验收与合并 (`pm` + 可选独立执行者跨审)**：
   - 高风险、UI 或核心工单可先由**从未认领过该单**的独立执行者（如 `backend`、`qa_audit`、`fact_check`、`codex_be`）只读查看 diff 并调用 `task_review(mode="cross_review", verdict="LGTM|CONCERNS|BLOCK")`。
   - `pm` 检查 diff、测试输出与截图证据，调用 `task_review(mode="pm_gate", verdict="approve|reject", screenshot_verified=true)`。
   - 被退回次数达到 `max_retries`（默认 3 次）或租约超时超限时，状态机自动升级为 `NEEDS_LEAD` 死锁单。
   - `pm` 将 `APPROVED` 提交合并至 `integration_branch`，验证通过后调用 `task_merge(merge_commit_sha=...)`。
5. **死锁裁决、强制解锁、废单取消与终审 (`lead` / `pm`)**：
   - **废单取消**：`pm` / `lead` 可调用 `task_arbitrate(action="cancel", reason=...)` 作废重复或过期工单；当剩余有效工单全部 `MERGED` 时自动推进 Epic 至 `READY_FOR_LEAD`。
   - **强制解锁与改派**：遇卡死单，`pm` / `lead` 可调用 `task_arbitrate(action="force_unlock", task_id=..., reason=..., reassign_role=...)` 立即解锁并改派角色。
   - 面对 `NEEDS_LEAD` 死锁单，`lead` 调用 `task_arbitrate(action="resolve")` 给出绑定裁决（可重派角色、重置重试计数、追加 `decision_record`）；仅当涉及业务方向拍板时由 `lead` 向用户确认。
   - 当全部非取消工单到达 `MERGED`，Epic 自动进入 `READY_FOR_LEAD`；`lead` 终审并调用 `epic_manage(action="finalize_review", verdict="approve|reject")`，完成后向用户汇报整项成果。
   - **严禁 MCP 冒充 `human`**：`human` 角色仅限用户在 Web 看板或 Orca 面板内做运维应急操作，MCP 入口永久拒绝 `human`。

---

## 三、Git 合并与防冲突铁律（必须严格执行）

1. **集成分支唯一出口**：
   - 每个 Epic 只有一条集成分支 `integration_branch`（例如 `team/epic-001`），**仅 `pm` 拥有向 `integration_branch` 合并的权限**。
   - 所有执行者严禁直接向 `main` 或 `integration_branch` 提交或强推（`git push --force`）。
2. **执行者开工前必须同步**：
   - 执行者认领工单后，先在自己的独立 Worktree 分支同步最新 `integration_branch`：
     ```bash
     git fetch . team/epic-001:team/epic-001 2>/dev/null || true
     git rebase team/epic-001
     ```
   - 仅修改工单 `file_scope` 内的文件；若 `task_claim` 返回 `file_scope_warnings`，立即与 `pm` 确认边界，禁止盲目并发改同一文件。
3. **冲突处理红线**：
   - 遇到无法机械解决的合并冲突或发现必须改动 `file_scope` 之外的共享接口时，**禁止覆盖他人改动**，立即调用 `task_arbitrate(action="escalate")` 上报。
4. **提交卫生**：
   - 每个工单交付至少一个干净、可运行测试的原子提交；不得把 `.agent-role`、临时截图缓存或未跟踪构建产物提交进 Git。
5. **PM 合并顺序**：
   - `pm` 合并前必须确认 `git status` 干净，切至 `integration_branch`，执行 `git merge --no-ff <commit_sha>`（或干净 cherry-pick），跑完集成测试后再调用 `task_merge` 写入真实 `merge_commit_sha`。

---

## 四、MCP 11 工具速查

| 工具名 | 适用角色 | 核心用途 |
| :--- | :--- | :--- |
| `team_status` | 全体 | 查看全局看板、成员角色配置、`shared_deps` 共享依赖、`my_active_tasks` 断线恢复、`my_member_notes` 持久记忆与超时回收 |
| `epic_manage` | `lead` / `pm`(仅集成分支) | 立项、设置集成分支、列出 Epic、终审整项 Epic（`create` 自动触发唤醒 `pm`） |
| `decision_record` | `lead`(规范/否决) / `lead`&`pm`(请用户拍板) / 全体(读 & 成员记忆) | 记录/查询架构规范、历史 `VETO`、持久成员记忆卡（`set_member_note` / `list_members`）以及**请求业主拍板强提醒**（`action="ask_human"`） |
| `task_create` | `pm` | 拆解原子工单至任意职能角色（含 `depends_on` 环检测、`file_scope` 与可选 `rotate_session=true` 跨阶段轮换；就绪单自动投递唯一主会话） |
| `task_claim` | 任意执行者 | 原子抢单加 UTC 租约，记入 `task_claim_history` 并返回 `arch_spec`、`vetoes`、`member_notes`、`shared_deps` |
| `task_heartbeat` | 任意执行者 | 续租并上报进度 |
| `task_submit` | 任意执行者 | 提交分支、SHA、测试与截图证据进入 `IN_REVIEW`（支持 `expected_version` 乐观锁，自动排队投递给 `pm` 主会话） |
| `task_review` | `pm` / 独立执行者(跨审) | PM 正式验收；任意独立执行者只读跨审（**历史 Claim 过该单的角色永久禁止审查**） |
| `task_merge` | `pm` | 记录合并至集成分支的 `merge_commit_sha`，自动解锁并投递下游工单 |
| `task_arbitrate` | `lead` / `pm` / 执行者 | 交接留言（`comment` + 乐观锁 CAS）、主动退单（`release`）、强解改派（`force_unlock`）、升级（`escalate`）、裁决（`resolve`）、废单（`cancel`） |
| `notify_role` | 全体 | 主动唤醒或通知目标角色（支持 `pm` 对 Worker 传 `rotate_session=true`；默认排队合并投递至唯一主会话，严守 `lead`/`pm` 人工开窗与 `agy_seo` 前台红线） |

---

## 五、单主会话复用与治理层开窗硬锁铁律

1. **一岗一主会话、长期复用、并发排队合并**：
   - 每个角色仅绑定唯一一条 `orca_chat_session_id`，所有派单、送审、跨审、返工、提醒一律通过 `orca orchestration send --from team_hub --to orca_session_id:<id>` 投递到原主会话。
   - 目标角色主会话正在 `working` 时，新到达事件自动写入 SQLite `pending_deliveries` 队列按角色合并去重，待 `done` 后打包一次性投递，绝不另开第二条会话引发同 worktree Git 冲突。
2. **两级新开对话权限硬锁**：
   - **`lead`（总负责人）& `pm`（总控）**：代码级永久禁止后台 worker、MCP 工具及任何 Agent 自动执行 `agent launch`；未绑定或不可达时保留队列并弹窗提醒人工手动打开并点击「绑定主会话」。
   - **其余职能执行者（Workers）**：仅 3 种场景允许建新会话：① 首次冷启动或原主会话已关闭/不可达；② `pm` 显式传入 `rotate_session=true`（**代码级硬禁止**：处于 `CHANGES_REQUESTED` 返工态期间、或 `ops_release` 发布窗口未结案期间严禁轮换）；③ 空闲（`done`）时检测到面板切换了 Agent/模型，平滑重建一次并注入 `member_notes` 零失忆交接。
3. **严禁轮询占线（事件驱动铁律）**：
   - **严禁** `pm`、`lead` 或任何执行者在等待下游提交/跨审时调用 `schedule` / `sleep` 挂起循环！挂起 `schedule` 会让 Orca 一直判定你处于 `working`，导致 Team-Hub 队列持续积压无法即时投递。请直接结束本轮对话回到 `done`，Team-Hub 事件引擎会在下游提交/合并后 ~2 秒内自动唤醒你。
4. **需要业主拿主意 / 拍板时必须发强提醒**：
   - 当 `lead`（总负责人）或 `pm` 需要用户做方案选择、发布授权或明确拍板时，**除在对话中说清楚外，务必顺手调用**：
     `decision_record(worktree_path=..., action="ask_human", title="一句话明确问题", rationale="核心利弊对比", options=["方案 A：...", "方案 B：..."])`
   - 系统会立即触发**桌面弹窗 + 底部状态栏红标「🙋 等你拍板」+ 跨项目置顶决策横幅（支持一键点选项/行内直接回复）**，确保连贯多任务下绝不遗漏用户决策。
