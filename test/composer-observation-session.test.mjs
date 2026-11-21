// test/composer-observation-session.test.mjs —— B3 记忆分通道（2026-11-21）
//
// 背景：observation 表没有 session_id 列，旧闸门只看 cand.sessionId，空值直接放行。
// 于是「只来自某一个会话」的蒸馏结论会进到别的会话里（2026-11-20 折叠工件 12 条约束中 8 条来自别处）。
// 新判据：候选带 sourceSessions（证据来源会话集合）时，
//   - 来源只含**一个**别的会话 → 视为指令性，默认策略下丢弃
//   - 来源跨**多个**会话 → 稳定画像，放行但降权
//   - 来源含当前会话 → 正常放行
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compose } from '../src/composer.mjs'

const CURRENT = 'session-current'

const obs = (over = {}) => ({
  id: 'obs_1',
  scopeId: 'user-global',
  state: 'active',
  sourceClass: 'observation',
  authority: 'user_explicit',
  claimDomain: 'user_fact',
  confidence: 0.6,
  durability: 0.6,
  sensitivity: 'private',
  content: 'CI 三条流水线跑完了',
  observedAt: new Date().toISOString(),
  isObservation: true,
  evidenceIds: ['ev_1'],
  sourceSessions: [],
  ...over,
})

const run = (cands, opts = {}) => compose(cands, {
  // query 必须与 content 无子串包含关系，否则触发 self-echo 过滤（见 composer.test.mjs 同款注释）
  query: '包管理器',
  scopeId: 'user-global',
  currentSessionId: CURRENT,
  ...opts,
})

test('单会话来源的 observation（非当前会话）→ 默认策略丢弃', () => {
  const r = run([obs({ sourceSessions: ['session-other'] })])
  assert.equal(r.items.length, 0)
  assert.ok(r.dropped.some((d) => d.reason === 'cross-session-single-observation'),
    'reason 应为 cross-session-single-observation，实际：' + JSON.stringify(r.dropped))
})

test('多会话来源的 observation（非当前会话）→ 放行且降权', () => {
  const r = run([obs({ sourceSessions: ['session-a', 'session-b'] })])
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, true, '应带 crossSession 标记（供 utility 降权）')
})

test('来源含当前会话 → 正常放行，不降权', () => {
  const r = run([obs({ sourceSessions: [CURRENT] })])
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, undefined)
})

test('多会话来源里含当前会话 → 正常放行', () => {
  const r = run([obs({ sourceSessions: [CURRENT, 'session-b'] })])
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, undefined)
})

test('没有 sourceSessions 的候选行为不变（向后兼容）', () => {
  const r = run([obs({ sourceSessions: [] })])
  assert.equal(r.items.length, 1, '空跨度 = 判不出来，维持旧行为放行')
})

test('policy=none 时跨会话 observation 一律丢弃', () => {
  const r = run([obs({ sourceSessions: ['session-a', 'session-b'] })], { crossSessionPolicy: 'none' })
  assert.equal(r.items.length, 0)
  assert.ok(r.dropped.some((d) => d.reason === 'cross-session-blocked'))
})

test('policy=all 时单会话 observation 也放行（只降权）', () => {
  const r = run([obs({ sourceSessions: ['session-other'] })], { crossSessionPolicy: 'all' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, true)
})