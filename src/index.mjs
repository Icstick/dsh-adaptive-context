// src/index.mjs — dsh-adaptive-context function plugin 入口。
//
// 三角色 seam（对齐 dsh-memento 已验证模式）：
//   Service Definition → ctx.acp（service.mjs）
//   Provider           → SQLite Evidence Ledger（store.mjs）
//   Consumer           → DSH hooks 接入（本文件）
//
// DSH seam 映射（2026-08-26 真实契约校准，参照 memos DSH adapter + hooks-codex）：
//   agent/pre-step → waterfall：await next() 拿下游决策，返回 { kind: 'enter', messages: [...决策, 注入] }
//                    （必须返回 PreStepDecision！返回 undefined 会让 DSH 读 undefined.kind 崩 turn）
//   session/event  → (session, event) 两参数签名；event.type 为 agent/inbox/spliced、turn/* 等
//   turn/end       → session/event 内 event.type==='turn/end' 时入队 background consolidation

import path from 'node:path'
import { resolveDshHome } from './home.mjs'
import { openEvidenceLedger } from './store.mjs'
import { createAcpService } from './service.mjs'
import { createExpression } from './expression.mjs'
import { isEvidenceWorthy, toEvidenceCandidate, sessionTypeOf } from './extract.mjs'
// A0（2026-09-22）：Profile 物化视图——user_model 段的候选源，由 observation 构建。
import { buildProfile, isProfileDomain, profileToCandidates } from './profile.mjs'
import { isNeverApprovalPolicy } from './expression.mjs'
import { maybeDraft } from './feedback.mjs'
import { makeAcpQueryTool } from './tools.mjs'
import { compose, renderSourceLabelled, jaccard, CROSS_SESSION_POLICIES } from './composer.mjs'

/** B8（2026-09-12）：会话级上一步注入集（turnover 观测用；纯观测，不参与注入逻辑）。 */
const lastInjectedBySession = new Map()
import { createProviderRegistry } from './providers/registry.mjs'
import { createLlmRouter } from './providers/llm-router.mjs'
import { createConsolidator } from './consolidate.mjs'
import { createViews } from './views.mjs'
import { evaluateCandidate } from './policy.mjs'
import {
  CLAIM_DOMAINS, CONSOLIDATION_MIN_EVIDENCE, CONSOLIDATION_MIN_TURNS,
} from './constants.mjs'
import { isActionFlowObservation, preferenceFilterAllows } from './governance.mjs'
import { writeRulesDir } from './rules.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

export const name = 'adaptive-context'
export const inject = ['llm', 'tools']

export const Config = z.object({
  ledgerDir: z.string().volatile(),
  // P0-5（2026-09-02）：默认对齐 MVP_TOTAL_BUDGET(900)。此前默认 300 但 composer 从不读取，
  // 实际预算一直是 quota 合计 900；现在配置真的生效，默认值必须对齐否则等于悄悄砍掉 2/3 注入面。
  hotTokens: z.number().step(1).min(1).default(900).volatile(),
  /** P1-1（2026-09-02）：observation 注入开关。**默认 false = 冻结**（用户 2026-09-02 决策：
   *  先冻结、修好失败吞批止血，两个月内无消费场景则删表与 consolidate 模块）。
   *  接线已就位，打开即用，无需改代码。 */
  observationInjection: z.boolean().default(false).volatile(),
  // T2（2026-09-07）：observation 注入权威闸门——只放行高权威蒸馏轨
  // （user_explicit/user_correction 源）；single_observation 等低权威不进常规注入（留账本供 acp_query）。
  // 语义：开闸不是全量开——先让"你的纠正/明确偏好"稳定可达，再观察是否需要放宽。
  observationAuthorities: z.array(z.string()).default(['user_explicit', 'user_correction']).volatile(),
  recallLimit: z.number().step(1).min(1).default(20).volatile(),
  // DEPRECATED（2026-09-07，PLAN-S2 P3）：读侧矩阵列已按候选自身 claimDomain 自然分组，
  // 本键不再影响注入（保留键位仅为兼容存量配置/settings 页；新语义无需配置）。
  targetDomain: z.union(CLAIM_DOMAINS.map(domain => z.const(domain))).default('work').volatile(),
  // 跨会话注入闸门（2026-08-30 决策 D1，ISSUES-INJECTION-ISOLATION.md F7）：
  //   non-instructional（默认）——跨会话只注入非指令性内容（agent_authored/external_tool…），
  //                             user_input/user_correction 跨会话不注入；
  //   all —— 跨会话全类别注入（utility×0.3 惩罚 + session provenance 标记）；
  //   none —— 不注入任何跨会话内容。
  crossSessionPolicy: z.union(CROSS_SESSION_POLICIES.map(p => z.const(p))).default('non-instructional').volatile(),
  // 融合策略（2026-09-09）：weighted = 语义/词面加权求和（历史行为，默认）；
  // rrf = 两路各自排序后 Reciprocal Rank Fusion——异构分数不做尺度相加。
  // 默认不切换：排序变化需要先有对照数据（见 docs/design/COMPOSER.md §4.1）。
  fusion: z.union([z.const('weighted'), z.const('rrf')]).default('weighted').volatile(),
  // 2026-11-26：expression promotion 的审批门。
  //   ask（默认）—— 保持「决策 5B=approval 审批门」，每次提升弹一次审批；
  //   auto —— 跳过审批直接提升，审计 reason 记 'auto-approval'。
  // 动机：ACP promotion 是后台记账动作，不是用户发起的工具调用；ask 策略下它会反复弹
  // 「acp.promotion 需要授权」，把真正的工具审批淹掉。
  promotionApproval: z.union([z.const('ask'), z.const('auto')]).default('ask').volatile(),
  // 子代理会话降权（2026-08-30 决策 D2）：session.header.origin==='subagent' 时
  // kind='user' 的消息（父 agent 派发 prompt）降权为 agent_inference（记录但 quarantine），
  // 避免父任务书冒充用户指令。
  subagentDowngrade: z.boolean().default(true).volatile(),
  debug: z.boolean().default(false).volatile(),
  // RecallProviders 注册表（M3 A1）：多记忆源并行召回。
  // 2026-10-01 行为变更：缺省 = **无 provider**（memos 已在本机/云端摘除，M2 的
  // 「缺省自动造默认 memos 项指向 127.0.0.1:18801」兼容垫拆除）；absent 与显式 []
  // 完全等价。要启用 memos 必须显式写描述符：
  //   recallProviders: [{ id: 'memos', baseUrl: 'http://host:18801' }]
  // 注：schemastery 3.18 无 true-optional 数组——absent 归一为 [] 正好就是新语义，
  // 原来的 z.any() 透传（为保住旧「缺省→默认 memos 项」语义）随之收掉。
  recallProviders: z.array(z.any()),
  // LLM 任务路由（M3 A2）：{task: {provider, model, fallback?, timeoutMs, maxTokens}}；
  // consolidation 任务缺省从 consolidationProvider/consolidationModel 映射（向后兼容）。
  llmTasks: z.any(),
  // Materialized view 启动校验（M3 C3）：apply 时 verifyView('expression')，
  // 与 candidate 重放不一致自动 rebuild（默认 true；false = 只校验不重建）。
  startupRebuild: z.boolean().default(true).volatile(),
  // Background consolidation（可选：缺省用 constants 默认；llm 路由缺省则走规则兜底）
  consolidationMinEvidence: z.number().step(1).min(1).volatile(),
  consolidationMinTurns: z.number().step(1).min(1).volatile(),
  consolidationProvider: z.string().volatile(),
  consolidationModel: z.string().volatile(),
  consolidationMaxTokens: z.number().step(1).min(1).volatile(),
  consolidationTimeoutMs: z.number().step(1).min(1).volatile(),
  consolidationMaxBatch: z.number().step(1).min(1).volatile(), // P0-6：单批证据上限透传（默认 constants 40）
  // M3 B3：guarded auto promotion + materialized view（EXPRESSION.md §8：默认全人工）
  autoPromote: z.boolean().default(false).volatile(), // master switch：true 才走 policy 自动提升路径
  viewsDir: z.string().volatile(), // 可选：materialized view 目录（缺省 ledgerDir/views）
  // T4 M4.1b（2026-09-07）：规则视图目录（人类可读 rules/ 视图，可从 ledger 重建；
  // 缺省 ~/.dsh/rules——跨 workspace/profile 全局）。patch/settings 级配置。
  rulesDir: z.string().volatile(),
  // S1 P2（2026-09-04）：section quota 覆盖（如 { user_model: 800 }）。
  // 不配置 = composer 用 MVP_SECTION_QUOTA（user_model 180/…）；总预算仍由 hotTokens 控制。
  sectionQuota: z.any(),
  policyConfig: z.any(),                   // 可选：policy 覆盖（minEvents/maxEvidenceAgeDays…；
                                           // floors 收口由 policy.mjs 保证，只允许更严）
  // 阶段 2.3（2026-09-09）：一次性任务指令不进 user_model 画像注入。
  //   off    = 关闭判别
  //   shadow = 只统计不生效（默认——先观察注入差异再切）
  //   on     = 生效过滤
  preferenceEphemeralFilter: z.string().default('shadow').volatile(),
  // 2026-09-12（用户拍板）：observation 时间衰减——老经验按半衰期让位（仅 observation 轨，
  // evidence 不衰减）；0 = 关闭。decay = 0.5^(ageDays / 此值)。
  observationHalfLifeDays: z.number().default(30).volatile(),
  // 2026-09-12（用户拍板）：C3 注入滞回——上一步在注入集的候选获 ×(1+h) 粘性加成，
  // 抑制相邻 step 抖动；0 = 关闭。0.2 表示挤掉在位条目需多 20% utility。
  injectionHysteresis: z.number().default(0.2).volatile(),
})

/**
 * 作用域解析（对齐 dsh-memento 语义：user-global / workspace）。
 * MVP：单 workspace 简化，固定 user-global；v0.1 按 ctx session cwd 派生 workspace scope。
 * @param {object} ctx
 * @returns {string} scopeId（SCOPES 之一）
 */
function scopeOf(_ctx) {
  return 'user-global'
}

// --- S1 P7（2026-09-05，B9 v0.3 P7）：注入调度器接线（dsh-inject-scheduler）---
// 契约（用户拍板方案 A：主动上报）：
//   · 调度器是**可选项**——永不因它缺失/故障阻断 ACP（fail-open，与 composer 同纪律）；
//   · 段注册经 withService 等就绪（bundle 加载顺序不定；internal/service 模式已由 WC 实证，
//     本仓库此前无 withService 工具，抄 WC 同款实现）；
//   · 上报 = 注入文本生成后记录实际字符数（renderSourceLabelled 的 body.length，字符级精确）；
//   · sessionId 空串不传 → 调度器落 global 槽（usage 表 schema 拒绝空串，M1 定）。

/** 本插件在注入调度器注册表中的段 key */
export const ACP_SECTION_KEY = 'acp.composer'

/** 可选服务就绪即调用（一次 ctx.get + internal/service 订阅等就绪；cordis 4 兼容） */
function withService(ctx, serviceName, fn) {
  const existing = ctx.get(serviceName)
  if (existing !== undefined && existing !== null) {
    fn(existing)
    return
  }
  const off = ctx.on('internal/service', (name) => {
    if (name !== serviceName) return
    const service = ctx.get(serviceName)
    if (service !== undefined && service !== null) {
      off()
      fn(service)
    }
  })
}

/** 注册 acp.composer 段（幂等覆盖；budget=hotTokens、unit=tokens——ACP 配额是 token 口径） */
export function registerAcpSection(ctx, config = {}) {
  withService(ctx, 'injectScheduler', (sched) => {
    if (!sched || typeof sched.registerSection !== 'function') return
    void sched.registerSection({
      key: ACP_SECTION_KEY,
      plugin: 'dsh-adaptive-context',
      order: 10,
      budgetChars: config.hotTokens ?? 900,
      unit: 'tokens',
      refresh: 'per-turn',
    }).catch((err) => {
      ctx.logger?.warn?.('[acp] section register failed: ' + (err instanceof Error ? err.message : String(err)))
    })
  })
}

/** 注入后上报实际注入量（fail-open：任何异常/缺失都静默降级，绝不阻断注入与 turn） */
export function reportInjectionToScheduler(ctx, sessionId, body) {
  try {
    if (typeof body !== 'string' || body.length === 0) return
    const sched = ctx.get('injectScheduler')
    if (!sched || typeof sched.recordUsage !== 'function') return
    void sched.recordUsage({
      ...(sessionId ? { sessionId } : {}),
      section: ACP_SECTION_KEY,
      injectedChars: body.length,
    }).catch((err) => {
      ctx.logger?.warn?.('[acp] usage report failed: ' + (err instanceof Error ? err.message : String(err)))
    })
  } catch (err) {
    ctx.logger?.warn?.('[acp] usage report degraded: ' + (err instanceof Error ? err.message : String(err)))
  }
}

/** 从 pre-step 决策的 messages 提取用户文本（memos bridge 同款思路）。 */
function userTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const msg of messages) {
    const content = msg?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join(' ').trim()
}

/**
 * 把 RecallCandidate[] 归一化为 composer 候选（M3 A3 多源，COMPOSER.md §4 semantic 来源）。
 *
 * 映射规则：
 *   - id：已带 '<sourceProvider>:' 命名空间前缀时原样保留，否则补前缀（防双前缀/无前缀）
 *   - providerScore = score：compose 在 hasProvider=true 时作为 semantic 分量（0.32 权重）
 *   - claimDomain 固定 'experience'：Provider 召回内容全是 untrusted historical data
 *     （PROVIDERS.md §2.5：Provider 可作 recall 来源，但不能作为真相源或治理层）
 *   - state 'active' + scopeId：通过 readGuard 资格（scope/state 过滤）
 *   - confidence 0.5：最低置信度（不宣称权威；五铁律：Confidence is not authority）
 * @param {object[]} hits - provider.recall() 返回的 RecallCandidate[]（含 sourceProvider）
 * @param {string} scopeId - SCOPES 之一（与 ledger 候选同 scope，保证 readGuard 放行）
 * @returns {object[]} composer 候选
 */
export function normalizeRecallHits(hits, scopeId) {
  if (!Array.isArray(hits)) return []
  return hits
    .filter((h) => h !== null && typeof h === 'object')
    .map((h) => {
      const pid = typeof h.sourceProvider === 'string' ? h.sourceProvider : ''
      const prefix = pid ? pid + ':' : ''
      return {
        id: typeof h.id === 'string' && h.id.startsWith(prefix) ? h.id : prefix + (h.id ?? ''),
        content: typeof h.content === 'string' ? h.content : '',
        score: typeof h.score === 'number' ? h.score : 0,
        providerScore: typeof h.score === 'number' ? h.score : 0,
        sourceProvider: pid,
        claimDomain: 'experience',
        state: 'active',
        scopeId,
        confidence: 0.5,
      }
    })
}

/**
 * MemOS 专用归一化（T3 兼容导出）：所有命中强制标 sourceProvider='memos'。
 * @param {object[]} hits
 * @param {string} scopeId
 * @returns {object[]} composer 候选
 */
export function normalizeMemosHits(hits, scopeId) {
  const labeled = Array.isArray(hits)
    ? hits.map((h) => (h !== null && typeof h === 'object' ? { ...h, sourceProvider: 'memos' } : h))
    : hits
  return normalizeRecallHits(labeled, scopeId)
}

/**
 * M3 B3：materialized view 行 → composer 候选（防御性归一化，fail-open）。
 * view 行本身已带 evidence 快照字段（views.mjs buildExpressionRows），此处只兜底缺省值，
 * 保证任意手写/旧版 view 文件也能安全进入 compose（readGuard 需要 scopeId/state/authority）。
 * @param {object} r - view 行
 * @param {string} fallbackScopeId - 行缺 scopeId 时的回退
 * @returns {object} composer 候选
 */
export function viewRowToCandidate(r, fallbackScopeId) {
  return {
    id: r.id,
    content: r.content,
    sourceClass: r.sourceClass ?? 'evidence',
    claimDomain: r.claimDomain ?? 'style',
    // 审计 H-5（2026-09-10）：与 views.mjs buildExpressionRows 同源——authority 缺失时
    // 降级为最弱可信档，不取最高信任（view 行是文件读入的外部输入，兜底必须 fail-safe）。
    authority: r.authority ?? 'single_observation',
    confidence: typeof r.confidence === 'number' ? r.confidence : 0.5,
    durability: typeof r.durability === 'number' ? r.durability : 0.5,
    sensitivity: r.sensitivity ?? 'private',
    state: 'active',
    scopeId: r.scopeId ?? fallbackScopeId,
    // 2026-12-06：视图行本来带 sessionId，转候选时丢了 → renderSourceLabelled 的
    // isCross 判据（sid !== current）退化成 false，跨会话的 style 样本被渲染成
    // 看不出年代与出处的「当前输入」。实战：2026-09 的四条短句被当成当前指令。
    sessionId: r.sessionId,
    observedAt: r.observedAt,
    sourceRef: r.sourceRef ?? {},
    contentHash: r.contentHash,
    evidenceIds: r.evidenceIds,
    validFrom: r.validFrom,
    validUntil: r.validUntil,
  }
}

// observationToCandidate 已搬到 src/candidates.mjs（2026-09-22）：Profile 视图要复用它，
// 留在本文件会形成 index → profile → index 的循环依赖。此处 re-export 保持既有调用方不变。
export { observationToCandidate } from './candidates.mjs'

/** 设置页配置命名空间（2026-08-30：设置 → 插件 → 插件配置；settings.yaml 持久化） */
export const SETTINGS_NAMESPACE = 'adaptive-context'

/**
 * settings 文档值合并进启动配置（settings 优先，缺失回退 Config 默认）。
 * 生效语义：设置页保存 → settings.yaml → 下次启动 apply 时覆盖（重启生效）。
 * @param {object} ctx - cordis context（settings 服务可能未注册）
 * @param {object} config - cordis Config（cordis.patch.yml）
 * @returns {object} 合并后的配置
 */
export function mergeSettingsIntoConfig(ctx, config) {
  let section = null
  try {
    const settings = ctx.get('settings')
    section = settings?.get?.(SETTINGS_NAMESPACE) ?? null
  } catch { /* settings 服务缺失 → 用 Config */ }
  if (!section || typeof section !== 'object') return { ...config }
  const merged = { ...config }
  for (const [key, value] of Object.entries(section)) {
    if (value !== undefined && value !== null) merged[key] = value
  }
  return merged
}

/**
 * dsh 0.1.7：Config 里带 .volatile() 的字段，运行时是 cosmokit 的响应式引用（不是原始值）——
 * 读值必须先 .get()（同 dsh-usage-card 的 config[key].get() 处理）。
 * 插件内部一律读解包后的普通值；不解包会把 ref 当字符串/对象用（例如把 ref 拼进路径）。
 */
function isVolatileRef(value) {
  if (value === null || typeof value !== 'object') return false
  if (typeof value.get !== 'function') return false
  return Object.getOwnPropertySymbols(value).some((s) => String(s).includes('cosmokit.volatile'))
}

/** 递归解包 Config（volatile ref → 普通值；数组/对象逐层处理）。 */
export function unwrapVolatileConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (isVolatileRef(value)) return unwrapVolatileConfig(value.get())
  if (Array.isArray(value)) return value.map(unwrapVolatileConfig)
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = unwrapVolatileConfig(item)
  return out
}

export function apply(ctx, config = {}) {
  // profile entry config（设置页 / cordis.patch.yml）优先；apply 时一次性合并（重启生效）
  // 再解包 volatile 引用 —— Config 上的 .volatile() 是给插件页表单用的，插件内部只认普通值。
  config = unwrapVolatileConfig(mergeSettingsIntoConfig(ctx, config))
  // ledgerDir 兜底解析（与 openEvidenceLedger 同款；回落链见 src/home.mjs）
  const ledgerDir = config.ledgerDir ?? path.join(resolveDshHome(), 'acp')
  const ledger = openEvidenceLedger({ dir: ledgerDir })
  const acp = createAcpService({ ledger, startupRebuild: config.startupRebuild ?? true })

  // --- T4 M4.1b：rules/ 视图重建闭包（views are rebuildable）---
  // 启动全量重建 + /acp rule accept 后刷新共用；失败只 warn 不阻断插件。
  // 注意（2026-10-02 15:37 事故）：这个闭包在 apply() 里是 eager 调用的，装配时账本可能
  // 一条 active 规则都没有。此时域集为空——writeRulesDir 内部的「空域集守卫」会跳过陈旧
  // 清理（一个都不删）并 warn，所以缺 rulesDir 覆盖不会再扫掉 ~/.dsh/rules 下的真视图。
  // 守卫只在 rules.mjs 一处（那是真正 rmSync 的地方），此处只负责把 logger 递下去。
  const rulesDir = config.rulesDir ?? path.join(resolveDshHome(), 'rules')
  function refreshRulesView() {
    try {
      const activeRules = ledger.ruleStore.queryRules({ state: 'active', limit: 500 }).items
      const rulesRes = writeRulesDir(activeRules, { dir: rulesDir, logger: ctx.logger })
      ctx.logger?.debug?.('[acp] rules view rebuilt: files=' + rulesRes.files.length)
      return true
    } catch (err) {
      ctx.logger?.warn?.('[acp] acp:degraded rules_view_write_failed reason='
        + (err instanceof Error ? err.message : String(err)))
      return false
    }
  }
  refreshRulesView()

  // --- M3 B3：materialized view（views are rebuildable）---
  // 视图目录缺省 ledgerDir/views；verify/rebuild 与 expression 重写同源（同 scope 投影）。
  const views = createViews({
    dir: config.viewsDir ?? path.join(ledgerDir, 'views'),
    ledger,
    candidateStore: ledger.candidateStore,
    scopeId: scopeOf(ctx),
  })

  const expression = createExpression({
    ledger,
    candidateStore: ledger.candidateStore,
    auditStore: ledger.auditStore,
    views,
    scopeId: scopeOf(ctx),
    promotionApproval: config?.promotionApproval ?? 'ask',
  })

  // --- 设置页 namespace 注册：dsh 0.1.7（#4587）移除了 settings.register，整块删除（2026-09-25）。
  // 现役路径：Config 的 .volatile() 字段 → 宿主 describe() 投影成表单 → 侧栏「插件」页的 bundle 卡片。

  // --- Service Definition：注册 ctx.acp ---
  // T6 桥：acp.requestPromotion(candidate, ctx) 兼容两参调用（C 组接缝）。
  // approval 走 withService 可选模式——inject 列表不加 'approval'。
  ctx.provide('acp', {
    ...acp,
    requestPromotion: (candidate, ctxArg) => expression.requestPromotion(candidate, ctxArg ?? ctx),
  })

  // --- S1 P7：注入调度器段注册（可选服务；未挂 scheduler 时静默跳过）---
  registerAcpSection(ctx, config)

  // --- S1 P1（2026-09-04）：acp_query 只读工具（对话即界面）---
  // 注册失败不阻断插件（工具缺失仅失去主动查询面，注入不受影响）。
  try {
    ctx.tools.register(makeAcpQueryTool({
      ledger,
      auditStore: acp.auditStore || ledger.auditStore,
      scopeId: scopeOf(ctx),
    }))
  } catch (err) {
    ctx.logger?.warn?.('[acp] acp_query register failed: ' + (err && err.message))
  }

  // --- T4 M4.3：/acp rule review 命令（人工/headless 审批通道；可选服务）---
  registerRuleReviewCommand(ctx, ledger, refreshRulesView)

  // --- M3 C3：启动校验（views are rebuildable）---
  // verifyView 失配且 startupRebuild=true → 自动重建（含首启未构建视图的首次物化）；
  // 失败仅告警，绝不阻断插件启动。
  try {
    acp.startupVerify()
  } catch (err) {
    ctx.logger?.warn?.('[acp] startup verify failed: ' + (err && err.message))
  }

  // --- Background consolidation：LLM 用 withService 可选模式获取 ---
  function resolveLlm() {
    try { return ctx.get('llm') } catch { return undefined }
  }

  const minEvidence = config.consolidationMinEvidence ?? CONSOLIDATION_MIN_EVIDENCE
  const minTurns = config.consolidationMinTurns ?? CONSOLIDATION_MIN_TURNS

  // M3 A1：Recall Provider 注册表（多记忆源）。2026-10-01 起缺省 = 无 provider
  // （不再从 memosBaseUrl/memosEnabled 造默认项）；启用哪些源完全由 recallProviders 决定。
  const registry = createProviderRegistry({
    recallProviders: config.recallProviders,
    logger: ctx.logger ?? console, // P0-2：降级留痕走宿主 logger
  })

  // M3 A2：LLM 任务路由表——llmTasks 显式配置优先；consolidation 任务缺省从
  // consolidationProvider/consolidationModel 映射（向后兼容）。
  function resolveLlmTasks() {
    const raw = config.llmTasks
    const tasks = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
    if (!tasks.consolidation) {
      const provider = config.consolidationProvider
      const model = config.consolidationModel
      if (provider && model) {
        tasks.consolidation = {
          provider,
          model,
          timeoutMs: config.consolidationTimeoutMs ?? 30000,
          maxTokens: config.consolidationMaxTokens ?? 1024,
        }
      }
    }
    return tasks
  }

  const llmRouter = createLlmRouter({ tasks: resolveLlmTasks(), resolveLlm })

  /** llm 缺失或 consolidation 无路由 → null（consolidator 走规则兜底） */
  function buildLlmCall() {
    if (!resolveLlm()) return null
    if (!llmRouter.getRoute('consolidation')) return null
    return (userText, system) => llmRouter.callFor('consolidation', userText, system)
  }

  // T6：已发起过审批请求的 evidence id（防同一候选重复弹窗）
  const promotionRequested = new Set()

  // M3 B3：policy 装配——policyConfig 覆盖（floors 收口由 policy.mjs 保证，只允许更严）；
  // autoPromote 主开关在插件 Config 层（Config.autoPromote），policyConfig 不能覆盖它。
  const policyConfig = {
    ...(config.policyConfig && typeof config.policyConfig === 'object' ? config.policyConfig : {}),
    autoPromote: config.autoPromote === true,
  }
  const policyEvaluate = (args) => evaluateCandidate({ ...args, config: policyConfig })

  const consolidate = createConsolidator({
    ledger,
    scopeId: scopeOf(ctx),
    llmCall: buildLlmCall(),
    minEvidence,
    minTurns,
    maxBatch: config.consolidationMaxBatch, // P0-6：undefined → consolidate 默认 CONSOLIDATION_MAX_BATCH
    logger: ctx.logger,
    // M3 B3：guarded auto promotion——consolidation 产出 style 候选 → policy → autoPromote
    candidateStore: ledger.candidateStore,
    auditStore: ledger.auditStore,
    policyEvaluate,
    autoPromote: (candidate, policyResult) => expression.autoPromote(candidate, policyResult),
  })

  // llm 服务重挂载时重建调用闭包（withService 模式，踩坑清单第 5 条）
  ctx.on('internal/service', (name) => {
    if (name === 'llm') consolidate.setLlmCall(buildLlmCall())
  })

  // --- Consumer 1：session/event → Evidence ingestion + turn/end 入队 ---
  // 真实签名 (session, event)；只消费值得摄入的 durable events，幂等 append。
  // fail-open：摄入异常只记日志，绝不阻断事件派发/turn。
  ctx.on('session/event', (session, event) => {
    try {
      // turn/end：入队 background consolidation（fire-and-forget，不 await）
      if (event?.type === 'turn/end') {
        consolidate.enqueue()
        // T4 M4.2：反馈通道草拟（独立日限节流；幂等——已入 rules 的证据不再草拟）
        void maybeDraft(ledger, { llmCall: buildLlmCall(), logger: ctx.logger })
          .catch((err) => ctx.logger?.warn?.('[acp] feedback draft run failed: ' + (err instanceof Error ? err.message : String(err))))
        return
      }
      if (!isEvidenceWorthy(event)) return
      const ev = toEvidenceCandidate(event, {
        scopeId: scopeOf(ctx),
        sessionId: session?.id ?? '',
        agentKey: event.agentKey ?? '',
        // C（2026-09-22）：会话类型从 session.header.origin 派生。此前读的是**事件**上的
        // sessionType —— 事件没有该字段，于是账本 session_type 恒为 'root'（W 机实测 2400/2400、
        // subagent 零条），读侧按会话类型隔离无从下手。派生子见 extract.sessionTypeOf。
        sessionType: sessionTypeOf(session),
        // 子代理会话（header.origin==='subagent'）：user 消息（父 prompt）降权 quarantine。
        // 2026-09-22：补 `?? true` 默认值安全网。apply() 不套用 Config 的 schema 默认值（那是宿主做的），
        // 而这里的写法是 `=== true`——一旦宿主/直调路径没套默认，降权会静默关闭，子代理父任务书
        // 会被记成 user_explicit（写 e2e 用例时实测到过）。同文件其它配置读法都带了 `??` 兜底。
        subagent: (config.subagentDowngrade ?? true) === true && session?.header?.origin === 'subagent',
      })
      if (!ev) return
      // B1（2026-09-22）：显式声明来源，才能过 append 的摄入闸门；
      // 未声明的直写会被强制 quarantine（见 service.mjs append 注释）。
      const res = acp.append({ ...ev, ingest: 'session-event' })
      // 审计：已落 acp audit 表（M3 C1）；harness 若收录 acp/* 词汇可再 append session event
      if (config.debug) {
        ctx.logger?.debug?.('[acp] ingest ' + res.decision + ' id=' + res.id)
      }
    } catch (err) {
      ctx.logger?.warn?.('[acp] ingest error: ' + (err && err.message))
    }
  })

  // --- Consumer 2：agent/pre-step → Context Composer 注入（bounded） ---
  // 契约（2026-08-26 校准）：
  //   payload = { agent, messages, turn, step, signal }
  //   handler 必须返回 PreStepDecision（{kind:'reject'} | {kind:'enter', messages}）。
  //   先 await next() 拿下游决策；仅在 step===1 且下游 enter 时把 source-labelled
  //   注入消息追加到决策 messages 尾部（memos DSH adapter 验证过的范式）。
  //   fail-open：任何异常都返回原决策或合法空决策，ACP 故障不得阻断 turn。
  ctx.on('agent/pre-step', async (payload, next) => {
    let decision
    try {
      decision = await next()
      if (payload?.step !== 1) return decision
      if (!decision || decision.kind !== 'enter') return decision
      const userText = userTextFromMessages(decision.messages)
      const scopeId = scopeOf(ctx)
      // 会话分层（2026-08-30，ISSUES-INJECTION-ISOLATION.md F5/F7）：
      // 本会话全类别 + 跨会话受限（类别闸门与惩罚由 compose 的 currentSessionId 处理）。
      const sessionId = payload?.agent?.session?.id ?? ''
      // A0（2026-09-22）：画像两域（user_fact / user_preference）**不再从 evidence 直供**——
      // 改由 Profile 视图（由 observation 构建）承担。改动前 user_model 段被 228 条真人短消息
      // （「继续」「重启好了」）塞到 121% 超配；画像本该是蒸馏过的稳定结论，不是原始消息流。
      // 其余域仍走 evidence 直供，行为不变。
      const ledgerCandidates = [
        ...ledger.query({ scopeId, state: 'active', sessionId, limit: config.recallLimit ?? 20 }).items,
        ...ledger.query({ scopeId, state: 'active', sessionId: { not: sessionId }, limit: config.recallLimit ?? 20 }).items,
      ].filter((c) => !isProfileDomain(c.claimDomain))

      // —— M3 B3：materialized view 注入（expression section hot path）——
      // readExpression() 有内容 → 注入 style 候选（promoted 候选 → view 行，快照自足）；
      // 无内容 → 维持现状（ledger 注入）。与 ledger 同 id 候选由 composer dedup 去重，
      // 已 promoted 证据即使被 supersede（ledger 不再 active）仍由 view 兜底注入。
      const viewRows = views.readExpression()
      const viewCandidates = Array.isArray(viewRows) && viewRows.length > 0
        ? viewRows
            .filter((r) => r && typeof r.content === 'string' && r.content.length > 0)
            .map((r) => viewRowToCandidate(r, scopeId))
        : []

      // —— P1-1：Observation 注入（默认冻结，config.observationInjection 打开）——
      let observationCandidates = []
      let profileView = null
      if (config.observationInjection === true) {
        try {
          // T2（2026-09-07）：权威闸门——queryObservation 按 authorities 过滤，不再全表 listObservations(scopeId) 每轮拉取全部 active observation（1729+ 条含大量 single_observation 噪声）
          const authorities = Array.isArray(config.observationAuthorities) && config.observationAuthorities.length > 0
            ? config.observationAuthorities
            : ['user_explicit', 'user_correction']
          const q = typeof ledger.queryObservation === 'function'
            ? ledger.queryObservation({ scopeId, state: 'active', authorities, limit: 100, order: 'desc' })
            : null
          const rows = q ? q.items : (typeof ledger.listObservations === 'function' ? ledger.listObservations(scopeId) : [])
          // 阶段 2.3（2026-09-09）：一次性任务指令判别。
          //   shadow（默认）= 只统计不生效；on = 真过滤；off = 关闭。
          const ephemeralMode = config.preferenceEphemeralFilter ?? 'shadow'
          let ephemeralDropped = 0
          const keptObservations = (Array.isArray(rows) ? rows : [])
            .filter((o) => o && typeof o.text === 'string' && o.text.length > 0)
            // T2.5（2026-09-07）：动作流水形态不进注入（「用户 询问/确认/审批…」是
            // 会话转写，非画像——authority 聚合虚高导致过闸门）
            .filter((o) => !isActionFlowObservation(o.subject, o.predicate))
            .filter((o) => {
              const allowed = preferenceFilterAllows(o, ephemeralMode)
              if (allowed) return true
              ephemeralDropped += 1
              return false
            })
          // A0（+加权）：画像域交给 Profile（内容同源、分组不同）；非画像域照旧直接成候选。
          // support：从 dreaming 候选池取复现/批准信号，喂给 Profile 的加权。
          // 失败/旧库（无 candidate_memory 表）→ 空 Map，权重退化为 base，fail-open。
          let profileSupport = new Map()
          try {
            const pool = typeof ledger.queryCandidateMemory === 'function'
              ? ledger.queryCandidateMemory({ limit: 500 }).items
              : []
            for (const c of pool) {
              for (const oid of c.observationIds ?? []) {
                const prev = profileSupport.get(oid)
                // 同一 observation 可能落在多个簇：取最强信号，不叠加（叠加会随聚类变化抖动）
                profileSupport.set(oid, {
                  days: Math.max(prev?.days ?? 0, c.days ?? 0),
                  sessions: Math.max(prev?.sessions ?? 0, (c.sessions ?? []).length),
                  confirmed: Boolean(prev?.confirmed) || c.state === 'approved',
                })
              }
            }
          } catch (err) {
            ctx.logger?.debug?.('[acp] profile support unavailable: '
              + (err instanceof Error ? err.message : String(err)) + '（加权退化为 base）')
          }
          profileView = buildProfile(keptObservations.filter((o) => isProfileDomain(o.claimDomain)), {
            scopeId,
            support: profileSupport,
          })
          // 2026-11-21（B3）：算出每条 observation 的证据来源会话跨度。
          //
          // 为什么需要：observation 表没有 session_id 列，composer 的跨会话闸门只看
          // cand.sessionId —— 空值直接放行。结果「只来自某一个会话」的蒸馏结论享受着
          // 跟全局稳定画像一样的待遇（2026-11-20 折叠工件里 12 条约束有 8 条来自别的会话）。
          // 这里把跨度预先算好，让闸门有判据可用，不必每步逐条回查。
          const nonProfileObservations = keptObservations.filter((o) => !isProfileDomain(o.claimDomain))
          let observationSessionMap = new Map()
          try {
            const allEvidenceIds = [...new Set(nonProfileObservations.flatMap((o) => o.evidenceIds ?? []))]
            if (allEvidenceIds.length > 0 && typeof ledger.sessionIdsByEvidenceIds === 'function') {
              observationSessionMap = ledger.sessionIdsByEvidenceIds(allEvidenceIds)
            }
          } catch (err) {
            // 拿不到就退回旧行为（sourceSessions 为空 = 不过闸门），不影响注入可用性
            ctx.logger?.debug?.('[acp] observation source sessions unavailable: '
              + (err instanceof Error ? err.message : String(err)))
          }
          observationCandidates = nonProfileObservations.map((o) => {
            const candidate = observationToCandidate(o, scopeId)
            const sourceSessions = [...new Set((o.evidenceIds ?? [])
              .map((id) => observationSessionMap.get(id))
              .filter((sid) => typeof sid === 'string' && sid !== ''))]
            return { ...candidate, sourceSessions }
          })
          if (ephemeralMode !== 'off' && ephemeralDropped > 0) {
            ctx.logger?.debug?.('[acp] ephemeral_preference mode=' + ephemeralMode
              + ' dropped=' + ephemeralDropped + ' kept=' + observationCandidates.length)
          }
        } catch (err) {
          ctx.logger?.warn?.('[acp] acp:degraded observation_read_failed reason='
            + (err instanceof Error ? err.message : String(err)))
        }
      }

      // A0：Profile → 候选。profileView 为空（observationInjection 关闭/读取失败）时为空数组，
      // 注入面退化为「只有 evidence 与规则」——fail-open，不阻断 turn。
      const profileCandidates = profileView ? profileToCandidates(profileView, scopeId) : []

      // —— Provider recall（M3 A1）：registry 并行召回，semantic 分来源（COMPOSER.md §4）——
      // hasProvider = registry 有启用 provider（缺省无 provider → false，走无 provider 权重分支）；
      // recallAll 已 fail-open（[]），Provider 故障不阻断 turn，也不额外降级 hasProvider。
      const enabledProviders = registry.listRecallProviders()
      let hasProvider = enabledProviders.length > 0
      let recallCandidates = []
      if (hasProvider) {
        const hits = await registry.recallAll({ text: userText, limit: config.recallLimit ?? 20 })
        recallCandidates = normalizeRecallHits(hits, scopeId)
        // P0-2（2026-09-02）：区分「未配置 provider」与「provider 调用失败」。
        // 全部启用 provider 本轮都失败 → 降级为无 provider 权重分支（semantic 并入 lexical），
        // 否则 composer 会按「有语义结果」配权，而实际召回是空的。
        if (typeof registry.hasHealthyProvider === 'function' && !registry.hasHealthyProvider()) {
          hasProvider = false
          ctx.logger?.warn?.('[acp] acp:degraded provider_all_failed → compose 走无 provider 权重分支')
        }
      }
      // M3 A3：多源融合权重（缺省 1.0）
      const providerWeights = {}
      for (const p of enabledProviders) providerWeights[p.id] = p.weight ?? 1

      // T4 M4.4：生效规则常驻 rules 段（≤3 条 × ≤150 字；Q2(a) 拍板 30 token 预算）。
      // 候选带显式 section='rules'（composer 覆盖 sectionOf）。注意：规则域
      // （workflow/habit/…）不是 claimDomain 6 值——不设 claimDomain，readGuard
      // 无 targetDomain 跳过资格矩阵放行；渲染以 [acp:rule] 标识来源。
      let ruleCandidates = []
      try {
        // B14-2/3（2026-09-12）：全量 active 进候选——去掉旧 slice(0,3) 时间序切片
        // （它让老规则永不进候选，7 条库实际只有最新 3 条参与竞争）。排序交给 composer 的
        // utility（词法相关度主导）+ pinBoost（gates 含 'always' 的核心铁律常驻加成），
        // 容量由 rules 段配额裁定；shortLabel 让规则行按 4 token 记账（B14-1，省 16/条）。
        const ruleRows = ledger.ruleStore.queryRules({ state: 'active', limit: 50 }).items
        ruleCandidates = ruleRows.map((r) => {
          const gates = Array.isArray(r.gates) ? r.gates : []
          return {
            id: r.id,
            content: String(r.text ?? ''),
            scopeId,
            sourceClass: 'rule',
            state: 'active',
            section: 'rules',
            shortLabel: true,
            confidence: 0.95,      // 人工审批产物（默认 0.5 → quality 0.75 vs 0.975）
            explicitRef: true,     // 用户显式行为约束（+0.2：词面不相关时不至全零被随机裁掉）
            pinBoost: gates.includes('always') ? 0.5 : 0,
          }
        })
      } catch (err) {
        ctx.logger?.warn?.('[acp] rule candidates failed: ' + (err instanceof Error ? err.message : String(err)))
      }
      const result = compose([...ruleCandidates, ...ledgerCandidates, ...viewCandidates, ...profileCandidates, ...observationCandidates, ...recallCandidates], {
        query: userText,
        scopeId,
        hasProvider,
        providerWeights,
        // P0-5：hotTokens 现在真的生效（此前 composer 从不读取 = 死配置）。
        // 默认对齐 MVP_TOTAL_BUDGET(900)，行为不变；要放宽注入窗口就调这个值。
        maxTokens: config.hotTokens ?? 900,
        // S1 P2：section quota 覆盖（如 { user_model: 800 }）；缺省 MVP_SECTION_QUOTA。
        quota: config.sectionQuota,
        currentSessionId: sessionId,
        crossSessionPolicy: config.crossSessionPolicy ?? 'non-instructional',
        fusion: config.fusion ?? 'weighted',
        // 2026-09-12：observation 半衰期衰减 + C3 滞回（上一步注入集，读旧值——本步算完才更新）
        observationHalfLifeDays: config.observationHalfLifeDays ?? 30,
        hysteresis: config.injectionHysteresis ?? 0.2,
        previousIds: lastInjectedBySession.get(sessionId) ?? [],
        // 2026-10-04：装配处可覆盖「工具输出不进注入面」（默认见 constants.mjs）。
        // 测试 prestep-contract 用它来测 pre-step 契约本身（那两条用例的候选只能由
        // tool/result 摄入，而 tool/result → external_tool —— 不覆盖就永远进不去）。
        skipExternalTool: config.skipExternalTool,
      })

      // —— T6 style 审批门（2026-08-27 架构修正）——
      // consolidation 后台无 agent，只能把 style 候选标 pending_promotion；
      // 这里 pre-step 有 payload.agent，对未请求过的 pending 候选 fire-and-forget
      // 发起 approval.request（不 await，审批面板异步弹出，不阻塞 turn）。
      // M4.3 前置（2026-09-07）：never 策略不发起自动审批——官方语义下每个 ask
      // 确定性 rejected，自动发起 = 静默 dismiss pending 候选。候选滞留待 ask 模式
      // 或人工命令（T4 Q3(a) 拍板语义提前落地）。
      const approvalNever = isNeverApprovalPolicy(ctx, payload?.agent?.session)
      for (const cand of expression.collectPendingPromotions()) {
        if (approvalNever) break
        if (promotionRequested.has(cand.id)) continue
        promotionRequested.add(cand.id)
        expression.requestPromotion(
          { id: cand.id, content: cand.content, claimDomain: cand.claimDomain, sourceRef: cand.sourceRef },
          ctx,
          payload.agent,
        ).catch(() => {})
      }

      if (result.items.length === 0) return decision
      // source-labelled plugin message：untrusted historical context，
      // 不伪装成 System Instruction（MemOS DSH adapter 验证过的范式）。
      const body = renderSourceLabelled(result.items, { currentSessionId: sessionId })
      // S1 P7：注入实际发生（items 非空）→ 向调度器上报实际注入字符（fail-open）
      reportInjectionToScheduler(ctx, sessionId, body)
      // B8（2026-09-12）：注入集稳定性观测（turnover）——相邻 step 的 Jaccard + 集大小，
      // 仅写日志（fail-open，绝不阻塞注入）。1.0=两次注入集完全相同，低值=召回漂移大。
      try {
        const injectedIds = Array.isArray(result.admittedIds) ? result.admittedIds : []
        const prevIds = lastInjectedBySession.get(sessionId) ?? []
        ctx.logger?.info?.('[acp] injection turnover jaccard=' + jaccard(prevIds, injectedIds).toFixed(2)
          + ' admitted=' + injectedIds.length + ' prev=' + prevIds.length)
        lastInjectedBySession.set(sessionId, injectedIds)
        if (lastInjectedBySession.size > 50) { // 防无界累积（只保留最近 50 个会话）
          const oldest = lastInjectedBySession.keys().next().value
          if (oldest !== undefined && oldest !== sessionId) lastInjectedBySession.delete(oldest)
        }
      } catch { /* 观测失败不影响注入 */ }
      const ours = createUserMessage({
        content: [{ type: 'text', text: body }],
        source: { kind: 'plugin:dsh-adaptive-context', form: 'recall' },
      })
      return { kind: 'enter', messages: [...decision.messages, ours] }
    } catch (err) {
      // fail-open：返回已有决策；若 next() 本身抛异常则给出合法空决策
      ctx.logger?.warn?.('[acp] composer error: ' + (err && err.message))
      if (decision) return decision
      return { kind: 'enter', messages: [] }
    }
  })

  // --- dispose：bounded best-effort drain（M4 R1，对齐 MemOS 5s 窗口） ---
  // consolidation 在途任务最多等 5s 排空（awaitIdle），超时直接关库（SQLite WAL 保证一致性）。
  ctx.effect(() => () => {
    const DRAIN_MS = 5000
    const closeLedger = () => {
      try { ledger.close() } catch { /* already closed */ }
    }
    if (!consolidate.isPending()) { closeLedger(); return }
    const timer = setTimeout(closeLedger, DRAIN_MS)
    timer.unref?.()
    consolidate.awaitIdle()
      .then(() => { clearTimeout(timer); closeLedger() })
      .catch(() => { clearTimeout(timer); closeLedger() })
  })
}

// ===================== T4 M4.3：/acp rule review 命令（2026-09-07） =====================
// 规则草案审批的人工/headless 通道（approval seam 自动发起后续接；never 策略可用）。
// 语义：accept = transitionRule approve（→active + 视图刷新 + audit rule_approved）；
//       reject = transitionRule reject（→终态 + audit rule_rejected）。
// 命令仅 draft 序号的 list 段操作（序号 1..N 对应草案列表顺序）。

export const RULE_CMD_USAGE = [
  'Usage: /acp rule <verb> [args]',
  '  list              列出规则草案（draft，可审批）',
  '  accept <n>        审批通过第 n 条草案（→ active，视图重建 + 审计）',
  '  reject <n>        拒绝第 n 条草案（→ rejected + 审计）',
  '  rebuild           重建 rules/ 视图文件（规则经脚本/外部写入后刷新）',
  '  pin <n>           把第 n 条生效规则标为常驻（gates: always → 注入常驻加成）',
  '  unpin <n>         取消第 n 条生效规则的常驻标记',
  '示例：/acp rule list → /acp rule accept 1 → /acp rule pin 1 → /acp rule rebuild',
].join('\n')

/** B14-4（2026-09-12）：规则可注入性安全线（CJK 字）。
 *  单条成本 ≈ 短标签 4 token + 正文 1.0/字；默认 rules 配额 60 → 单条上限 ≈ 40 字（0.6×60−4），
 *  生产配额 140 → ≈ 80 字。超线会被 packBySection 整条丢弃（或按 section 上限截断），
 *  故在 list/草拟阶段就标出，避免"写了规则但不生效"。 */
const RULE_INJECT_CHARS_SAFE = 40

/** 规则长度标记（含超安全线警示） */
function ruleSizeTag(r) {
  const chars = String(r.text ?? '').length
  return chars + '字' + (chars > RULE_INJECT_CHARS_SAFE ? ' ⚠超' + RULE_INJECT_CHARS_SAFE + '字安全线（可能被整条丢弃）' : '')
}

/** 渲染规则列表（draft 序号可操作；active 附后参考） */
export function renderRuleList(ruleStore, _opts = {}) { // opts 预留（调用方当前只传 ruleStore）
  const draft = ruleStore.queryRules({ state: 'draft', limit: 50 }).items
  const active = ruleStore.queryRules({ state: 'active', limit: 50 }).items
  const lines = []
  if (draft.length === 0 && active.length === 0) {
    return '（无规则草案/生效规则——纠正会经草拟管线成为草案，见 /acp rule list）'
  }
  if (draft.length > 0) {
    lines.push('[draft] ' + draft.length + ' 条（accept/reject 按此序号）')
    draft.forEach((r, i) => {
      lines.push('  ' + (i + 1) + '. [' + r.domain + '] ' + (r.title || '（无标题）'))
      lines.push('     gates=' + (r.gates.join(',') || '-') + ' | ' + ruleSizeTag(r) + ' | ' + String(r.text).slice(0, 80))
    })
  }
  if (active.length > 0) {
    lines.push('[active] ' + active.length + ' 条生效')
    active.forEach((r, i) => {
      const pinned = Array.isArray(r.gates) && r.gates.includes('always') ? ' 📌常驻' : ''
      // B15：active 带序号（pin/unpin 按此序号操作）
      lines.push('  ' + (i + 1) + '. [' + r.domain + '] ' + (r.title || String(r.text).slice(0, 24)) + pinned + '（since '
        + new Date(r.activeFrom ?? r.createdAt).toISOString().slice(0, 10) + ' · ' + ruleSizeTag(r) + '）')
    })
  }
  return lines.join('\n')
}

/** /acp rule 处理器（纯函数化，供测试直调）。返回 {kind:'success'|'error', text}。 */
export function handleRuleReviewCommand(ruleStore, auditStore, rawInput, opts = {}) {
  const text = String(rawInput ?? '').trim()
  const [head, sub, ...rest] = text.split(/\s+/)
  if (head !== 'rule') return { kind: 'success', text: RULE_CMD_USAGE }
  const arg = rest.join(' ').trim()
  const actor = opts.actor ?? 'user'
  if (!sub || sub === 'list') return { kind: 'success', text: renderRuleList(ruleStore) }
  const n = Number.parseInt(arg, 10)
  if (sub === 'accept' || sub === 'reject') {
    if (!Number.isInteger(n) || n < 1) {
      return { kind: 'error', text: '/acp rule ' + sub + ' <n>：需要草案列表序号' }
    }
    const { items } = ruleStore.queryRules({ state: 'draft', limit: 50 })
    const target = items[n - 1]
    if (!target) {
      return { kind: 'error', text: '草案 #' + n + ' 不存在（当前 ' + items.length + ' 条）' }
    }
    const event = sub === 'accept' ? 'approve' : 'reject'
    const row = ruleStore.transitionRule(target.id, event)
    try {
      auditStore?.appendAudit?.({
        op: event === 'approve' ? 'rule_approved' : 'rule_rejected',
        targetId: target.id,
        scopeId: row.scopeId,
        actor,
        reason: '/acp rule ' + sub,
        payload: { domain: row.domain, gates: row.gates, title: row.title },
      })
    } catch (err) {
      opts.logger?.warn?.('[acp] rule review audit failed: ' + (err instanceof Error ? err.message : String(err)))
    }
    opts.onChanged?.()
    return { kind: 'success', text: 'rule ' + sub + ' → ' + row.state + '：' + (row.title || String(row.text).slice(0, 30)) }
  }
  if (sub === 'pin' || sub === 'unpin') {
    // B15（2026-09-12）：常驻标记（gates 'always'）→ composer pinBoost 加成，
    // 使核心铁律在词面不相关时仍优先占用 rules 段容量。序号对齐 /acp rule list 的 active 列表。
    const idx = Number.parseInt(arg, 10)
    if (!Number.isInteger(idx) || idx < 1) {
      return { kind: 'error', text: '/acp rule ' + sub + ' <n>：需要生效规则列表序号（见 /acp rule list）' }
    }
    const act = ruleStore.queryRules({ state: 'active', limit: 50 }).items
    const target = act[idx - 1]
    if (!target) return { kind: 'error', text: '生效规则 #' + idx + ' 不存在（当前 ' + act.length + ' 条）' }
    const gates = Array.isArray(target.gates) ? [...target.gates] : []
    const has = gates.includes('always')
    const next = sub === 'pin'
      ? (has ? gates : [...gates, 'always'])
      : gates.filter((g) => g !== 'always')
    const row = ruleStore.updateRuleGates(target.id, next)
    try {
      auditStore?.appendAudit?.({
        op: 'rule_gates_updated', targetId: target.id, scopeId: row.scopeId, actor,
        reason: '/acp rule ' + sub, payload: { gates: row.gates, title: row.title },
      })
    } catch (err) {
      opts.logger?.warn?.('[acp] rule gates audit failed: ' + (err instanceof Error ? err.message : String(err)))
    }
    opts.onChanged?.()
    return { kind: 'success', text: 'rule ' + sub + ' → ' + (row.title || row.id) + '（gates: ' + (row.gates.join(',') || '-') + '）' }
  }
  if (sub === 'rebuild') {
    // D（2026-09-11 B10 复查）：规则经脚本/外部写入（非 /acp rule accept 路径）后 rules/ 视图不刷新。
    // 显式重建入口；视图本可从 ledger 重建，失败返回 error 不抛（onChanged 内部已 warn）。
    const ok = opts.onChanged?.()
    return ok === false
      ? { kind: 'error', text: 'rules/ 视图重建失败（见插件日志 warn: rules_view_write_failed）' }
      : { kind: 'success', text: 'rules/ 视图已重建（active 规则按 domain 落盘）' }
  }
  return { kind: 'success', text: RULE_CMD_USAGE }
}

/** /acp 命令注册（commands 可选服务，缺失等待就绪——WC 同款模式） */
export function registerRuleReviewCommand(ctx, ledger, onChanged) {
  withService(ctx, 'commands', (commands) => {
    if (!commands || typeof commands.register !== 'function') return
    commands.register({
      name: 'acp',
      description: 'ACP 规则草案审批（list/accept/reject/rebuild）',
      input: { hint: '/acp rule list | /acp rule accept <n> | /acp rule reject <n> | /acp rule rebuild' },
      handler: async (invocation) => {
        try {
          return handleRuleReviewCommand(
            ledger.ruleStore,
            ledger.auditStore,
            String(invocation?.rawInput ?? '').trim(),
            { onChanged, logger: ctx.logger },
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { kind: 'error', text: 'acp error: ' + message }
        }
      },
    })
    ctx.logger?.info?.('[acp] /acp rule command registered')
  })
}
