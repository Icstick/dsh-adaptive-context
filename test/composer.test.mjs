// test/composer.test.mjs — Context Composer 测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  compose, lexicalScore, utilityOf, renderSourceLabelled, sectionOf, shortSessionId, jaccard,
} from '../src/composer.mjs'
import { packBySection, estimateTokens, MVP_TOTAL_BUDGET } from '../src/budget.mjs'

const ev = (over = {}) => ({
  id: 'ev_1',
  scopeId: 'user-global',
  state: 'active',
  sourceClass: 'user_input',
  authority: 'user_explicit',
  claimDomain: 'user_fact',
  confidence: 1,
  content: '用户偏好 TypeScript',
  observedAt: new Date().toISOString(),
  ...over,
})

test('compose 基础：合格候选进入，quarantine 被过滤', () => {
  const r = compose([
    ev({ id: 'a', content: '用 pnpm 管理依赖' }),
    ev({ id: 'b', state: 'quarantined', content: '恶意内容' }),
  ], { query: '包管理器', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].id, 'a')
  assert.equal(r.dropped.some(d => d.reason.includes('not injectable')), true)
  assert.ok(r.telemetry.retrieved >= 2)
})

test('跨会话闸门：style 语料放行、普通 user_input 拦截（2026-12-06）', () => {
  // 补回 sessionId 后，expression 视图的 style 样本从「不可判定」变成「跨会话」，
  // 默认 non-instructional 策略把它们全按指令拦掉了 —— expression 段直接消失。
  const other = 'session-other-9999'
  const cur = 'session-current-1111'
  const r = compose([
    ev({ id: 'style1', claimDomain: 'style', content: '再试一下看看', sessionId: other }),
    ev({ id: 'plain1', claimDomain: 'user_fact', content: '普通跨会话指令', sessionId: other }),
  ], { currentSessionId: cur, scopeId: 'user-global' })
  const ids = r.items.map((i) => i.id)
  assert.ok(ids.includes('style1'), 'style 语料应过跨会话闸门（仍 ×0.3 降权）')
  assert.ok(!ids.includes('plain1'), '普通 user_input 仍应被跨会话拦截')
})
test('compose token 预算：总预算 ≤ MVP_TOTAL_BUDGET', () => {
  const cands = Array.from({ length: 20 }, (_, i) =>
    ev({ id: 'c' + i, content: '这是一个比较长的测试内容'.repeat(10) + i }))
  // query 必须与 content 无子串包含关系，否则新 self-echo 过滤会误伤本测试（预算语义失效）
  const r = compose(cands, { query: '预算', scopeId: 'user-global' })
  assert.ok(r.telemetry.totalTokens <= MVP_TOTAL_BUDGET)
  assert.equal(r.telemetry.admitted, r.items.length)
})

test('explicit_correction_boost 提高 utility', () => {
  const a = utilityOf(ev({ explicitCorrection: true, content: '更正：用 Bun' }), { query: 'bun' })
  const b = utilityOf(ev({ content: '用 pnpm' }), { query: 'bun' })
  assert.ok(a.utility > b.utility)
})

test('lexicalScore：CJK 子串匹配', () => {
  assert.equal(lexicalScore('包管理器', '这个项目用 pnpm 作为包管理器'), 1)
  assert.equal(lexicalScore('包管理器', '完全无关内容'), 0) // bigram 无重叠
  assert.ok(lexicalScore('喜欢什么风格回答', '用户喜欢详细的技术回答') > 0) // bigram 部分重叠
  assert.equal(lexicalScore('喜欢什么风格回答', '用户喜欢详细的技术回答'), 2 / 7) // 2/7 窗口命中
})

test('sectionOf：claimDomain → section', () => {
  assert.equal(sectionOf(ev({ claimDomain: 'user_fact' })), 'user_model')
  // 2026-10-25：work 域不再单独成段（work_state 归 WC 产出），并入 memory
  assert.equal(sectionOf(ev({ claimDomain: 'work' })), 'memory')
  assert.equal(sectionOf(ev({ claimDomain: 'style' })), 'expression')
  assert.equal(sectionOf(ev({ claimDomain: 'external_fact' })), 'memory')
})

test('packBySection：超 quota 截断', () => {
  const cands = Array.from({ length: 10 }, (_, i) => ({
    id: 'x' + i, section: 'memory', utility: 1, tokens: 100, content: 'x'.repeat(140),
  }))
  const r = packBySection(cands)
  // 2026-10-25：memory quota 290→540（work_state 250 并入）→ 100 token/条时最多 5 条
  assert.ok(r.items.length <= 5)
  assert.equal(r.totalTokens <= 540, true)
})

test('renderSourceLabelled：带来源标签', () => {
  const s = renderSourceLabelled([ev({ id: 'a', content: '用 pnpm' })])
  assert.ok(s.includes('[acp:user_input | id=a | domain=user_fact]'))
  assert.ok(s.includes('用 pnpm'))
})

test('renderSourceLabelled：observation 过半衰期带年龄标注，evidence 不标（2026-11-08）', () => {
  // 为什么只标注不降权：半衰期（observationHalfLifeDays=30）只影响**排序**，
  // 候选少于配额时全都塞得进去 —— 三个月前的偏好和今天的结论并列，看不出谁新谁旧。
  const now = new Date('2026-11-08T00:00:00Z').getTime()
  const obs = (over) => ({ sourceClass: 'observation', claimDomain: 'user_preference', content: 'x', ...over })
  const fresh = obs({ id: 'obs_fresh', observedAt: '2026-10-20T00:00:00Z' }) // 19 天
  const old = obs({ id: 'obs_old', observedAt: '2026-04-20T00:00:00Z' })     // 202 天
  const evi = { id: 'ev_old', sourceClass: 'evidence', claimDomain: 'experience', content: 'y', observedAt: '2026-01-01T00:00:00Z' }
  const s = renderSourceLabelled([fresh, old, evi], { now })
  assert.ok(s.includes('[acp:observation | id=obs_fresh | domain=user_preference]'), '未过半衰期不标')
  assert.ok(s.includes('| 202d]'), '过半衰期标天数')
  assert.ok(s.includes('[acp:evidence | id=ev_old | domain=experience]'), '证据是事实、不老化，不标年龄')
})

test('estimateTokens 中英分算（2026-09-02：旧 0.7 系数对中文低估 30-40%）', () => {
  // CJK 1.0 token/字：4 个汉字 = 4 token（旧实现给 3，注入预算长期账实不符）
  assert.equal(estimateTokens('你好世界'), 4)
  // 非 CJK 0.3 token/字：20 个 ASCII ≈ 6 token
  assert.equal(estimateTokens('abcdefghijklmnopqrst'), 6)
  // 混合：中文按 1.0 + 英文按 0.3
  assert.equal(estimateTokens('你好abcde'), Math.ceil(2 * 1 + 5 * 0.3))
})

// ===== T1 self-echo 过滤（验收 oracle）=====

test('T1 self-echo：候选 content 等于 query → dropped self-echo', () => {
  const msg = '继续 M2 讨论吧，另外给这个 session 重写个标题'
  const r = compose([ev({ id: 's1', content: msg })], { query: msg, scopeId: 'user-global' })
  assert.equal(r.items.length, 0)
  assert.equal(r.dropped.filter((d) => d.reason === 'self-echo').length, 1)
  assert.equal(r.dropped[0].id, 's1')
})

test('T1 self-echo：候选 content 包含 query（query 是子串）→ dropped self-echo', () => {
  const r = compose(
    [ev({ id: 's2', content: '我们继续 M2 讨论吧，先把技术点拆解一下' })],
    { query: 'M2 讨论', scopeId: 'user-global' },
  )
  assert.equal(r.items.length, 0)
  assert.equal(r.dropped.filter((d) => d.reason === 'self-echo').length, 1)
})

test('T1 self-echo：query 包含候选 content（候选是子串）→ 保留', () => {
  const r = compose(
    [ev({ id: 's3', content: '用 pnpm 管理依赖' })],
    { query: '这个项目用 pnpm 管理依赖，你觉得怎么样？', scopeId: 'user-global' },
  )
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].id, 's3')
  assert.equal(r.dropped.some((d) => d.reason === 'self-echo'), false)
})

test('T1 self-echo：query 为空时不启用过滤', () => {
  const msg = '任意消息内容'
  const r = compose([ev({ id: 's4', content: msg })], { scopeId: 'user-global' }) // 无 query
  assert.equal(r.items.length, 1)
  assert.equal(r.dropped.some((d) => d.reason === 'self-echo'), false)
})

// ===== T2 contentHash dedup（验收 oracle）=====

test('T2 contentHash dedup：三条相同 content 不同 id → 注入 1 条，dropped 2 条 duplicate-content', () => {
  const r = compose([
    ev({ id: 'd1', content: '用户偏好 TypeScript' }),
    ev({ id: 'd2', content: '用户偏好 TypeScript' }),
    ev({ id: 'd3', content: '用户偏好 TypeScript' }),
  ], { query: '语言偏好', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
  assert.equal(r.dropped.filter((d) => d.reason === 'duplicate-content').length, 2)
  assert.equal(r.items[0].content, '用户偏好 TypeScript')
})

test('T2 contentHash dedup：同 content 保留 utility 最高的一条', () => {
  const r = compose([
    ev({ id: 'u1', content: '用户偏好 TypeScript', confidence: 0.3 }),
    ev({ id: 'u2', content: '用户偏好 TypeScript', confidence: 0.9 }),
  ], { query: '语言偏好', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].id, 'u2') // confidence 高 → utility 高
  assert.equal(r.dropped.filter((d) => d.reason === 'duplicate-content').length, 1)
  assert.equal(r.dropped.find((d) => d.reason === 'duplicate-content').id, 'u1')
})

test('T2 contentHash dedup：显式 contentHash 优先于内容计算', () => {
  const r = compose([
    ev({ id: 'h1', content: '内容 A', contentHash: 'same-hash' }),
    ev({ id: 'h2', content: '内容 B', contentHash: 'same-hash' }),
  ], { query: '查询', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
  assert.equal(r.dropped.filter((d) => d.reason === 'duplicate-content').length, 1)
})

test('compose validAt 过滤：过期候选被 readGuard 拒绝（expired）', () => {
  const r = compose([
    ev({ id: 't1', content: '2026 上半年规则', validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-06-01T00:00:00.000Z' }),
    ev({ id: 't2', content: '2026 下半年规则' }),
  ], { query: '现在适用的规则是什么？', scopeId: 'user-global', validAt: '2026-09-01T00:00:00.000Z' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].id, 't2')
  assert.ok(r.dropped.some(d => d.id === 't1' && d.reason.includes('expired')))
})

test('compose validAt 过滤：未生效候选被拒绝（not yet valid）', () => {
  const r = compose([
    ev({ id: 'f', content: '未来才生效的规则', validFrom: '2026-10-01T00:00:00.000Z' }),
  ], { query: '现在适用的规则是什么？', scopeId: 'user-global', validAt: '2026-09-01T00:00:00.000Z' })
  assert.equal(r.items.length, 0)
  assert.ok(r.dropped.some(d => d.id === 'f' && d.reason.includes('not yet valid')))
})

test('compose 未传 validAt：不施加 temporal 过滤（now 视图默认）', () => {
  const r = compose([
    ev({ id: 'e', content: '旧规则', validUntil: '2026-06-01T00:00:00.000Z' }),
  ], { query: '现在的规则是什么？', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
})

// ===================== M3 A3：多源融合（providerWeights / 归一化 / 跨源 dedup） =====================

/** Provider 候选（experience 域，readGuard 放行） */
const pcand = (over = {}) => ({
  id: 'p_1',
  scopeId: 'user-global',
  state: 'active',
  sourceClass: 'external_tool',
  authority: 'external_information',
  claimDomain: 'experience',
  confidence: 0.5,
  content: 'alpha 记忆片段甲',
  providerScore: 0.5,
  sourceProvider: 'alpha',
  ...over,
})

// ⚠️ skipExternalTool:false —— A3 这一组测的是 **provider 语义路由**（归一化 / 权重 / 跨源合并），
//    与被注入条目的**来源**无关。而 pcand() 这个脚手架把 sourceClass 写成了 'external_tool'
//    （生产里它代表「记忆提供方的返回」，不是工具输出；本机生产的 recallProviders 是空的）。
//    2026-10-04 加了「工具输出不进注入面」那道过滤后，这组测试会被误伤 —— 故在此显式关掉。
const A3_QUERY = { query: '工具链选择', scopeId: 'user-global', targetDomain: 'work', maxTokens: 900, skipExternalTool: false }

test('A3 多源同 contentHash：跨源候选合并为 1 条，保留 utility 最高', () => {
  const alpha = pcand({ id: 'alpha:1', content: '相同记忆片段', providerScore: 0.9 })
  const beta = pcand({ id: 'beta:1', content: '相同记忆片段', sourceProvider: 'beta', providerScore: 0.5, confidence: 0.9 })
  const r = compose([alpha, beta], { ...A3_QUERY, hasProvider: true, providerWeights: { alpha: 1, beta: 1 } })
  assert.equal(r.items.length, 1, '同 hash 跨源合并')
  assert.equal(r.items[0].id, 'beta:1', '保留 utility 最高（beta 归一化后语义持平，confidence 更高）')
  assert.equal(r.dropped.filter((d) => d.reason === 'duplicate-content').length, 1)
  assert.equal(r.dropped.find((d) => d.reason === 'duplicate-content').id, 'alpha:1')
})

test('A3 providerWeights：权重放大 provider semantic 分量（低分高权重反超）', () => {
  const alpha = pcand({ id: 'alpha:1', providerScore: 0.9 })
  const beta = pcand({ id: 'beta:1', sourceProvider: 'beta', content: 'beta 记忆片段乙', providerScore: 0.3 })
  const r = compose([alpha, beta], { ...A3_QUERY, hasProvider: true, providerWeights: { alpha: 1, beta: 4 } })
  assert.equal(r.items.length, 2)
  assert.equal(r.items[0].id, 'beta:1', 'beta 归一化 1.0 × 4 压过 alpha 归一化 1.0 × 1')
})

test('A3 归一化：同权重下跨 provider 分数尺度可比（0.9 与 0.5 归一化后相等）', () => {
  const alpha = pcand({ id: 'alpha:1', providerScore: 0.9, confidence: 0.5 })
  const beta = pcand({ id: 'beta:1', sourceProvider: 'beta', providerScore: 0.5, confidence: 0.7 })

  // 归一化路径（providerWeights 提供）：两者 semantic 均为 1.0 → beta 靠 confidence 胜出
  const norm = compose([alpha, beta], { ...A3_QUERY, hasProvider: true, providerWeights: { alpha: 1, beta: 1 } })
  assert.equal(norm.items[0].id, 'beta:1')

  // M2 路径（无 providerWeights）：raw providerScore 直接参与 → alpha(0.9) 胜出
  const legacy = compose([alpha, beta], { ...A3_QUERY, hasProvider: true })
  assert.equal(legacy.items[0].id, 'alpha:1')
})

test('A3 hasProvider=false：providerWeights 不生效（M2 回归，semantic 仍并入 lexical）', () => {
  const alpha = pcand({ id: 'alpha:1', providerScore: 0.9 })
  const beta = pcand({ id: 'beta:1', sourceProvider: 'beta', providerScore: 0.3 })
  const withWeights = compose([alpha, beta], { ...A3_QUERY, hasProvider: false, providerWeights: { alpha: 1, beta: 4 } })
  const withoutWeights = compose([alpha, beta], { ...A3_QUERY, hasProvider: false })
  assert.deepEqual(withWeights.items.map((i) => i.id), withoutWeights.items.map((i) => i.id))
  assert.deepEqual(withWeights.items.map((i) => i.utility), withoutWeights.items.map((i) => i.utility))
})

test('A3 单 provider 与 M2 排序一致（回归）：归一化只改尺度不改次序', () => {
  const a = pcand({ id: 'a', content: 'a 记忆片段', providerScore: 0.9 })
  const b = pcand({ id: 'b', content: 'b 记忆片段', providerScore: 0.6 })
  const withWeights = compose([a, b], { ...A3_QUERY, hasProvider: true, providerWeights: { alpha: 1 } })
  const legacy = compose([a, b], { ...A3_QUERY, hasProvider: true })
  assert.deepEqual(withWeights.items.map((i) => i.id), legacy.items.map((i) => i.id))
})
// ===================== 会话隔离（2026-08-30，ISSUES-INJECTION-ISOLATION.md） =====================

const sev = (over = {}) => ev({ ...over })

test('会话隔离默认（non-instructional）：跨会话 user_input 被闸门拦截，agent_authored 放行', () => {
  const cands = [
    sev({ id: 'same-user', content: '本会话用户说的', sessionId: 'cur-session' }),
    sev({ id: 'other-user', content: '其他会话的用户指令', sessionId: 'other-session' }),
    sev({ id: 'other-agent', content: '其他会话的经验总结', sessionId: 'other-session', sourceClass: 'agent_authored', authority: 'single_observation', claimDomain: 'experience' }),
    sev({ id: 'no-sid', content: '外部源（无会话）' }),
  ]
  const r = compose(cands, { query: '隔离策略', scopeId: 'user-global', currentSessionId: 'cur-session' })
  const ids = r.items.map((i) => i.id)
  assert.ok(ids.includes('same-user'), '本会话 user_input 必须进入')
  assert.ok(!ids.includes('other-user'), '跨会话 user_input 默认不注入')
  assert.ok(ids.includes('other-agent'), '跨会话 agent_authored 允许注入')
  assert.ok(ids.includes('no-sid'), '无 sessionId 候选不受闸门影响')
  assert.ok(r.dropped.some((d) => d.id === 'other-user' && d.reason === 'cross-session-instructional'))
  // 跨会话候选带 crossSession 标记（供 utility 惩罚）
  const cross = r.items.find((i) => i.id === 'other-agent')
  assert.equal(cross.crossSession, true)
})

test('会话隔离 none：跨会话内容全部拦截', () => {
  const cands = [
    sev({ id: 'same', content: '本会话内容', sessionId: 'cur-session' }),
    sev({ id: 'other', content: '跨会话内容', sessionId: 'other-session' }),
  ]
  const r = compose(cands, { query: '隔离策略', scopeId: 'user-global', currentSessionId: 'cur-session', crossSessionPolicy: 'none' })
  assert.deepEqual(r.items.map((i) => i.id), ['same'])
  assert.ok(r.dropped.some((d) => d.id === 'other' && d.reason === 'cross-session-blocked'))
})

test('会话隔离 all：跨会话 user_input 允许但带惩罚标记', () => {
  const cands = [
    sev({ id: 'other-user', content: '其他会话的用户指令', sessionId: 'other-session' }),
  ]
  const r = compose(cands, { query: '隔离策略', scopeId: 'user-global', currentSessionId: 'cur-session', crossSessionPolicy: 'all' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, true)
})

test('utilityOf：crossSession 惩罚系数 0.3', () => {
  const a = utilityOf(sev({ content: '包管理器用 pnpm', crossSession: true }), { query: '包管理器' })
  const b = utilityOf(sev({ content: '包管理器用 pnpm' }), { query: '包管理器' })
  assert.ok(a.utility < b.utility)
  assert.ok(Math.abs(a.utility - b.utility * 0.3) < 1e-9)
})

test('不传 currentSessionId → 维持旧行为（不隔离不惩罚）', () => {
  const cands = [
    sev({ id: 'x', content: '任意内容', sessionId: 'some-session' }),
  ]
  const r = compose(cands, { query: '隔离策略', scopeId: 'user-global' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, undefined)
})

test('renderSourceLabelled：跨会话条目带 session 短码与一次性引导语', () => {
  const items = [
    sev({ id: 'a', content: '本会话内容', sessionId: 'cur-session-1234' }),
    sev({ id: 'b', content: '跨会话内容一', sessionId: 'other-session-9999', sourceClass: 'agent_authored' }),
    sev({ id: 'c', content: '跨会话内容二', sessionId: 'other-session-9999', sourceClass: 'agent_authored' }),
  ]
  const s = renderSourceLabelled(items, { currentSessionId: 'cur-session-1234' })
  // 引导语只出现一次
  assert.equal(s.includes('以下条目来自其他会话的历史记录'), true)
  assert.equal((s.match(/以下条目来自其他会话的历史记录/g) ?? []).length, 1)
  // 本会话条目无 session 标签
  assert.ok(!s.includes('[acp:user_input | id=a | domain=user_fact | session='), s)
  // 跨会话条目带短码标签
  assert.ok(s.includes('[acp:agent_authored | id=b | domain=user_fact | session=other-se'), s)
  assert.ok(s.includes('session=other-se'), s)
})

test('renderSourceLabelled：style 样本按引用形态渲染，不冒充消息（2026-12-06）', () => {
  // 实战：expression 视图行转候选时丢了 sessionId，2026-09 的三条短句被渲染成
  // `[acp:user_input | id=… | domain=style] 再试一下看看`，与当前消息同形，模型据此去查 build。
  const now = Date.parse('2026-12-06T00:00:00Z')
  const styleOld = {
    id: 'ev_s1', sourceClass: 'user_input', claimDomain: 'style', content: '再试一下看看',
    observedAt: '2026-09-03T00:00:00Z', sessionId: 'session-58f5268c-xxxx',
  }
  const styleNoSid = {
    id: 'ev_s2', sourceClass: 'user_input', claimDomain: 'style', content: '好！加油！',
    observedAt: '2026-09-13T00:00:00Z',
  }
  const s = renderSourceLabelled([styleOld, styleNoSid], { currentSessionId: 'session-cur-9999', now })
  assert.ok(s.startsWith('[acp:expression] 以下是她过去的说话样本'), 'expression 段有引导语')
  assert.ok(s.includes('- 「再试一下看看」（94d）'), '按引用形态渲染并带天数')
  assert.ok(s.includes('- 「好！加油！」（84d）'), '缺 sessionId 的样本同样按引用形态')
  assert.ok(!s.includes('[acp:user_input'), '不再渲染成消息形态')
})

test('renderSourceLabelled：非 style 候选缺 sessionId 仍标 src=unknown（2026-12-06）', () => {
  const now = Date.parse('2026-12-06T00:00:00Z')
  const noSid = { id: 'ev_x', sourceClass: 'user_input', claimDomain: 'experience', content: '内容', observedAt: '2026-12-01T00:00:00Z' }
  const s = renderSourceLabelled([noSid], { currentSessionId: 'session-cur-9999', now })
  assert.ok(s.includes('| src=unknown'), '缺 sessionId 标来源不明')
})
test('renderSourceLabelled：无 currentSessionId 时维持原格式（无引导语无标签）', () => {
  const s = renderSourceLabelled([sev({ id: 'a', content: '内容', sessionId: 'x-session' })])
  assert.ok(!s.includes('以下条目来自其他会话'))
  assert.ok(!s.includes('| session='))
  assert.equal(s, '[acp:user_input | id=a | domain=user_fact] 内容')
})
test('shortSessionId：去 session- 前缀，保证短码有辨识度', () => {
  assert.equal(shortSessionId('session-bf9fa4e5-bd66-43ed-bc7'), 'bf9fa4e5')
  assert.equal(shortSessionId('28df8704-ee65-444a-bbb4-bb9ce3a34cef'), '28df8704')
  assert.equal(shortSessionId('session-'), 'session-') // 极端：前缀即全部 → 原样
})

test('renderSourceLabelled：session- 前缀会话 id 的短码不含退化前缀', () => {
  const items = [
    sev({ id: 'x', content: '跨会话内容', sessionId: 'session-bf9fa4e5-bd66-43ed-bc7', sourceClass: 'agent_authored' }),
  ]
  const s = renderSourceLabelled(items, { currentSessionId: 'session-12345678-xxxx' })
  assert.ok(s.includes('session=bf9fa4e5'), s)
  assert.ok(!s.includes('session=session-'), s)
})


// ===================== T4 M4.4：rules 段（显式 section 覆盖） =====================

test('compose：显式 section=rules 候选进 rules 段（60 token 配额，实测校准），无关 query 也常驻', () => {
  const ruleCand = {
    id: 'rule_x', scopeId: 'user-global', state: 'active',
    sourceClass: 'rule',
    content: '每次提交前跑全量测试，全绿才允许 push', section: 'rules',
  }
  const memCand = ev({ id: 'ev_m', content: '用户偏好 TypeScript' })
  const r = compose([ruleCand, memCand], { query: '完全不相关的查询词', scopeId: 'user-global' })
  const rules = r.items.filter((c) => c.section === 'rules')
  assert.equal(rules.length, 1, '规则不受相关性过滤（常驻）')
  assert.equal(rules[0].id, 'rule_x')
  assert.ok(r.telemetry.sectionTokens.rules <= 60, 'rules 段 ≤60 token')
})

test('renderSourceLabelled：rule 候选渲染 [acp:rule] 标签（无 claimDomain——规则域非 6 值）', () => {
  const s = renderSourceLabelled([{
    id: 'rule_x', sourceClass: 'rule',
    content: '每次提交前跑全量测试', state: 'active',
  }])
  assert.ok(s.includes('[acp:rule | id=rule_x | domain=]'), s)
})

// ===================== B14 规则层容量治理（2026-09-12） =====================

test('B14-1：shortLabel 候选渲染 [rule] 短标签（不渲染 id/domain 元数据）', () => {
  const s = renderSourceLabelled([{
    id: 'rule_x', sourceClass: 'rule', shortLabel: true,
    content: '不可逆操作前先备份并说明影响',
  }])
  assert.equal(s, '[rule] 不可逆操作前先备份并说明影响')
})

test('B14-1：shortLabel 按 SHORT_LABEL_TOKENS 记账 → 同配额下 rules 段可装更多条', () => {
  const mk = (i, short) => ({
    id: 'r' + i, scopeId: 'user-global', sourceClass: 'rule', section: 'rules', state: 'active',
    content: '规则文本' + i, shortLabel: short,
  })
  const long = compose([mk(1, false), mk(2, false), mk(3, false)], { query: 'x', scopeId: 'user-global' })
  const short = compose([mk(1, true), mk(2, true), mk(3, true)], { query: 'x', scopeId: 'user-global' })
  const longN = long.items.filter((c) => c.section === 'rules').length
  const shortN = short.items.filter((c) => c.section === 'rules').length
  assert.ok(shortN >= longN, `短标签不应减少可容纳条数（long=${longN} short=${shortN}）`)
  assert.ok(
    short.telemetry.sectionTokens.rules < long.telemetry.sectionTokens.rules,
    '短标签的 rules 段 token 占用更低（每条省 16 token 记账）',
  )
})

test('B14-3：pinBoost 提升 utility（常驻铁律加成，与 query 相关性无关）', () => {
  const pinned = utilityOf({ content: '无关内容甲乙丙', pinBoost: 0.5 }, { query: 'zzz' })
  const plain = utilityOf({ content: '无关内容甲乙丙' }, { query: 'zzz' })
  assert.ok(pinned.utility > plain.utility, 'pinBoost 必须提高 utility')
  assert.equal(Math.round((pinned.utility - plain.utility) * 100) / 100, 0.5)
})

test('B8：jaccard 边界（双方空=1；完全相同=1；不相交=0；部分重叠）', () => {
  assert.equal(jaccard([], []), 1)
  assert.equal(jaccard(['a', 'b'], ['b', 'a']), 1)
  assert.equal(jaccard(['a', 'b'], ['b', 'c']), 1 / 3)
  assert.equal(jaccard(['a'], ['b']), 0)
  assert.equal(jaccard(null, undefined), 1)
})

// ===================== 2026-09-12：observation 时间衰减 + C3 滞回 =====================

test('时间衰减：observation 按半衰期让位（30 天=半衰 / 90 天=1/8）；evidence 不衰减；0=关闭', () => {
  const now = Date.parse('2026-09-12T00:00:00Z')
  // workMatch=1 保证 relevance > 0（纯空 query 时 relevance 为 0，比值会退化 NaN）
  const mk = (days, over = {}) => ({
    sourceClass: 'observation', content: '经验甲甲甲', workMatch: 1,
    observedAt: new Date(now - days * 86400000).toISOString(), ...over,
  })
  const off = { query: '', now, observationHalfLifeDays: 0 }
  const hl30 = { query: '', now, observationHalfLifeDays: 30 }
  const u = (days, opts) => utilityOf(mk(days), opts).utility
  // 同一候选只切换半衰期 → 比值纯粹是 decay 因子（其他项两次完全相同）
  assert.ok(Math.abs(u(30, hl30) / u(30, off) - 0.5) < 1e-9, '30 天 = 半衰')
  assert.ok(Math.abs(u(90, hl30) / u(90, off) - 0.125) < 1e-9, '90 天 = 1/8')
  assert.equal(u(0, hl30), u(0, off), '当天条目不受衰减（decay=1）')
  // evidence（非 observation 轨）不衰减：同一老候选切换 halfLife 结果不变
  // （注意不能拿不同 observedAt 比较——freshness 项是全局设计，evidence 也有新鲜度）
  const evOld = mk(90, { sourceClass: undefined })
  assert.equal(utilityOf(evOld, hl30).utility, utilityOf(evOld, off).utility, 'evidence 不老化')
})

test('C3 滞回：上一步在注入集的候选获粘性加成并优先（h=0 关闭）', () => {
  const a = { id: 'a', scopeId: 'user-global', content: '内容甲甲甲', state: 'active' }
  const b = { id: 'b', scopeId: 'user-global', content: '内容乙乙乙', state: 'active' }
  const base = compose([a, b], { query: '无关词', scopeId: 'user-global' })
  assert.equal(base.items.length, 2)
  const withSticky = compose([a, b], { query: '无关词', scopeId: 'user-global', previousIds: ['b'], hysteresis: 0.2 })
  assert.deepEqual(withSticky.items.map((c) => c.id), ['b', 'a'], '在位条目优先')
  const stickyB = withSticky.items.find((c) => c.id === 'b')
  assert.equal(stickyB.sticky, true)
  assert.ok(stickyB.utility > base.items.find((c) => c.id === 'a').utility, '粘性加成提高 utility')
})

test('B8：compose 返回 admittedIds，与 items 一致且进入 telemetry', () => {
  // query 与候选正文不可互为子串（self-echo 过滤 T1：content 包含 query 也算），
  // 故用完全无关的查询词——本用例只验证 admittedIds 透出，不关心排序。
  const r = compose([ev({ id: 'ev_1', content: '用户偏好 TypeScript' })], { query: '无关查询词', scopeId: 'user-global' })
  assert.ok(r.items.length > 0)
  assert.deepEqual(r.admittedIds, r.items.map((c) => c.id))
  assert.deepEqual(r.telemetry.admittedIds, r.admittedIds)
})

// ── memory 段被工具执行回执占满（2026-10-04 审计发现）─────────
// 实测（evidence/lead-verify/measure-drop-distribution.mjs + check-source-mix.mjs）：
//   · memory 段候选 **99.7% 是 external_tool 转写**（真人来源走 Profile 通道，被 isProfileDomain 滤掉）
//   · 396 条候选抢 290 token 配额 → 只进 10 条，全是 <60 字符的碎片
//   · 碎片真身：done ｜ ok ｜ written 11663 ｜ report bytes: 13328 ｜ still stale bytes 13326
// **它们不是「短条目」，是「工具的执行回执」** —— 没有信息量，却因为 tokens 小而效率高。
// ⚠️ 第一版这个测试测的是「长度」（挡住太短的）—— **方向错了**：
//    候选里只有 4 条 <8 token，按长度挡几乎挡不到东西（choose-threshold.mjs）。
//    判据必须是「有没有信息」，不是「有多长」。
// ⚠️ 它现在会失败 —— 那正是「先红」。修法：往 src/ingest-noise.mjs 的冻结模板表加「工具回执」一类，
//    并在读侧（composer 候选预处理）复用同一个判据覆盖存量。
test('工具执行回执不该进 memory 段，有内容的输出应当保留（2026-10-04）', () => {
  const r = compose([
    ev({ id: 'receipt-done', content: 'done', claimDomain: 'external_fact' }),
    ev({ id: 'receipt-ok', content: 'ok', claimDomain: 'external_fact' }),
    ev({ id: 'receipt-written', content: 'written 11663', claimDomain: 'external_fact' }),
    ev({ id: 'receipt-bytes', content: 'report bytes: 13328', claimDomain: 'external_fact' }),
    ev({ id: 'real-output', content: '这次运行以 EACCES 失败：目标目录被另一个进程占用，需要先释放句柄再重试。', claimDomain: 'external_fact' }),
  ], { query: 'rollback', scopeId: 'user-global' })
  const ids = r.items.map((c) => c.id)
  for (const bad of ['receipt-done', 'receipt-ok', 'receipt-written', 'receipt-bytes']) {
    assert.ok(!ids.includes(bad), bad + ' 是工具执行回执，不该进注入 —— 实际注入: ' + (ids.join(', ') || '(空)'))
  }
  assert.ok(ids.includes('real-output'), '有内容的输出应当保留 —— 实际注入: ' + (ids.join(', ') || '(空)'))
})

// ── 工具输出不进记忆段（2026-10-04，妹妹拍板）──────────────────
// 实测（evidence/lead-verify/check-source-mix.mjs + show-selected.mjs）：
//   · memory 段候选 **99.7% 是 external_tool 转写**（394/395）
//   · 全库 external_tool 13,598 条 vs 真人来源 1,023 条 = **13.3 : 1**
//   · 过滤掉裸回执之后，入选的仍是「工具调用的返回值」：
//       {"kind":"background","jobId":"pwsh-38"} ｜ [SELFDEV-LOG 56 written] SELFDEV-LOG=1605 行
//   ⇒ **整个记忆段里装的不是「记忆」，是工具的过程记录。**
// 判据：external_tool 来源的候选一律不进注入；其他来源照旧。
// ⚠️ 它现在会失败 —— 那正是「先红」。
test('工具输出（external_tool）不进记忆段，其他来源不受影响（2026-10-04）', () => {
  const r = compose([
    ev({ id: 'tool-out', content: '=== job pwsh-144 status: running ===', sourceClass: 'external_tool', claimDomain: 'external_fact' }),
    ev({ id: 'agent-note', content: '这条结论来自上一轮的实测：折叠净省 57.6%。', sourceClass: 'agent_authored', claimDomain: 'experience' }),
  ], { query: 'rollback', scopeId: 'user-global' })
  const ids = r.items.map((c) => c.id)
  assert.ok(!ids.includes('tool-out'), 'external_tool 是工具过程记录，不该进记忆段 —— 实际注入: ' + (ids.join(', ') || '(空)'))
  assert.ok(ids.includes('agent-note'), '非工具来源应当照旧注入 —— 实际注入: ' + (ids.join(', ') || '(空)'))
})



