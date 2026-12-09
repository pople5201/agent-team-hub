/**
 * Project Archetype Templates & Curated Model/Effort Catalog.
 *
 * Roles are strictly functional (job duties), completely decoupled from any specific
 * Agent CLI or LLM model. Every role can bind to ANY installed Agent + Model + Effort
 * + Surface (defaults to Orca native `chat` mode).
 */

export const RESERVED_ROLES = new Set(['human', 'system', 'all', 'admin', 'root', 'default']);

export const EFFORT_LEVELS = Object.freeze([
  { id: '', label: '默认（跟随模型）' },
  { id: 'low', label: 'Low（轻量快速）' },
  { id: 'medium', label: 'Medium（均衡）' },
  { id: 'high', label: 'High（深度思考）' },
  { id: 'xhigh', label: 'XHigh（超强推理）' },
  { id: 'max', label: 'Max（极限推理）' },
]);

export const FALLBACK_MODELS_BY_AGENT = Object.freeze({
  antigravity: [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  ],
  claude: [
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
  ],
  codex: [
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex' },
    { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
    { id: 'o3', label: 'o3' },
  ],
  grok: [
    { id: 'grok-4', label: 'Grok 4' },
    { id: 'grok-3', label: 'Grok 3' },
    { id: 'grok-code-fast-1', label: 'Grok Code Fast' },
  ],
});

/**
 * 4 Practical Project Archetype Templates (+ legacy_4w compatibility preset).
 * Every template keeps the strict 3-tier reporting chain:
 *   Human <-> lead (总负责人) <-> pm (总控) <-> execution workers
 */
export const PROJECT_TEMPLATES = Object.freeze({
  web_site: {
    id: 'web_site',
    name: '单网站构建（默认）',
    description: '独立站 / 官网 / Web 应用全链路构建：UI、前后端、SEO、资料整理、运维发布与机动代码。',
    roles: [
      {
        role: 'lead',
        tier: 'lead',
        label: '总负责人',
        description: '与你直接沟通定方向、写架构规范与否决决策、裁决死锁、终审并向你汇报。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'pm',
        tier: 'pm',
        label: '总控',
        description: '拆解工单与依赖、管集成分支、验收代码/截图并合并、向总负责人汇报。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'ui_design',
        tier: 'worker',
        label: 'UI 审美创作',
        description: '视觉风格、配色排版、交互细节与高审美页面打磨（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'frontend',
        tier: 'worker',
        label: '前端构建',
        description: '页面组件、路由状态、接口联调与响应式工程实现（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'backend',
        tier: 'worker',
        label: '后端构建',
        description: 'API、数据库设计、鉴权与安全逻辑，兼任其他工单的只读代码审查。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'seo_opt',
        tier: 'worker',
        label: 'SEO 优化',
        description: 'TDK、结构化数据 JSON-LD、Sitemap、语义化标签与 Core Web Vitals 优化。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'docs_prep',
        tier: 'worker',
        label: '基础资料整理',
        description: '产品文案、FAQ、行业参考资料归档、字段词典与站点静态内容整理。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'ops_release',
        tier: 'worker',
        label: '发布运维',
        description: '构建脚本、CI/CD、服务器/宝塔/域名与 HTTPS 发布、线上巡检回归。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'general_dev',
        tier: 'worker',
        label: '基础代码构建（机动杂务）',
        description: '项目脚手架、小工具脚本、杂项修补、批量替换与通用代码杂务。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
    ],
  },

  software_dev: {
    id: 'software_dev',
    name: '软件 / 工具 / App 构建',
    description: '桌面端、插件、CLI 或 SaaS 软件研发：核心后端、客户端、UI、测试审查与打包发布。',
    roles: [
      {
        role: 'lead',
        tier: 'lead',
        label: '总负责人',
        description: '定技术架构、技术边界与否决清单、裁决死锁、终审并向你汇报。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'pm',
        tier: 'pm',
        label: '总控',
        description: '拆单排依赖、管集成分支、验收合并、盯执行者进度。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'core_be',
        tier: 'worker',
        label: '核心逻辑 / 后端',
        description: '核心状态机、数据结构、协议/API 与持久化实现。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'client_fe',
        tier: 'worker',
        label: '客户端 / 前端构建',
        description: '界面工程、交互逻辑与跨平台适配（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'ui_design',
        tier: 'worker',
        label: 'UI 交互审美',
        description: '设计规范、视觉抛光、空态与动效体验打磨（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'qa_audit',
        tier: 'worker',
        label: '测试与只读审查',
        description: '单元测试、边界回归、安全审计与跨工单只读代码审查。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'ops_release',
        tier: 'worker',
        label: '打包发布与运维',
        description: '打包脚本、安装器、CI 流水线与版本发布说明。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
    ],
  },

  research_intel: {
    id: 'research_intel',
    name: '资料收集与深度调研',
    description: '行业研报、竞品拆解、政策/技术情报收集与交叉核验。',
    roles: [
      {
        role: 'lead',
        tier: 'lead',
        label: '总负责人',
        description: '定调研课题、核心问题与最终结论把关，向你交付终版结论。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'pm',
        tier: 'pm',
        label: '总控',
        description: '拆解调研维度、分配检索任务、查验引用来源并合稿。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'collector',
        tier: 'worker',
        label: '资料采集与整理',
        description: '一手网页/论文/数据采集、去重清洗与结构化归档。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'fact_check',
        tier: 'worker',
        label: '交叉核验与去伪',
        description: '多源事实核查、时效性验证、标出矛盾与不确定项（只读审查）。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'analyst_writer',
        tier: 'worker',
        label: '洞察分析与撰稿',
        description: '提炼核心洞察、制作对比表格与可执行决策研报。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
    ],
  },

  content_studio: {
    id: 'content_studio',
    name: '内容创作与矩阵运营',
    description: '公众号、小红书、X/推文、视频脚本等选题、撰稿、视觉排版与发布。',
    roles: [
      {
        role: 'lead',
        tier: 'lead',
        label: '总负责人',
        description: '定账号定位、内容调性与最终终审，向你汇报成果。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'pm',
        tier: 'pm',
        label: '总控',
        description: '排期拆单、统筹素材到成稿链路、验收定稿。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'topic_research',
        tier: 'worker',
        label: '选题策划与资料整理',
        description: '热点追踪、竞品拆解、素材卡片与文章大纲策划。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'writer',
        tier: 'worker',
        label: '主笔创作',
        description: '深度长文、短帖、分镜脚本撰写与多标题备选打磨。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'visual_design',
        tier: 'worker',
        label: '视觉审美与排版配图',
        description: '封面图、信息图、排版样式与审美把关（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'editor_publish',
        tier: 'worker',
        label: '质检校对与发布运营',
        description: '事实与合规校对、SEO 关键词、多平台适配与发布归档。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
    ],
  },

  legacy_4w: {
    id: 'legacy_4w',
    name: '经典 6 岗（兼容旧版角色名）',
    description: '兼容旧版 lead / pm / claude_ui / codex_be / grok_core / agy_seo 六角色配置。',
    roles: [
      {
        role: 'lead',
        tier: 'lead',
        label: '总负责人',
        description: '架构规范、否决决策、死锁裁决与终审汇报。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'pm',
        tier: 'pm',
        label: '总控',
        description: '拆单、集成分支、验收合并与汇总。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'claude_ui',
        tier: 'worker',
        label: 'UI 精修',
        description: '高审美 UI 与交互精修（需截图验收）。',
        requires_screenshot: true,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'codex_be',
        tier: 'worker',
        label: '后端与跨审',
        description: '后端逻辑、数据流与跨厂只读代码审查。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'grok_core',
        tier: 'worker',
        label: '综合执行',
        description: '综合功能实现与夜间批处理。',
        requires_screenshot: false,
        manual_only: false,
        default_checked: true,
      },
      {
        role: 'agy_seo',
        tier: 'worker',
        label: '前端与 SEO',
        description: '基础前端脚手架与 SEO（硬红线：仅人工前台交互执行）。',
        requires_screenshot: true,
        manual_only: true,
        default_checked: true,
      },
    ],
  },
});

export function getTemplate(templateId) {
  return PROJECT_TEMPLATES[templateId] || PROJECT_TEMPLATES.web_site;
}

export function listTemplates() {
  return Object.values(PROJECT_TEMPLATES);
}

export function findRoleTemplateMeta(role) {
  for (const tpl of Object.values(PROJECT_TEMPLATES)) {
    const found = tpl.roles.find((r) => r.role === role);
    if (found) return found;
  }
  return null;
}
