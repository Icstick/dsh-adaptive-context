// test/write-guard-external-tool.test.mjs —— 2026-11-07 写侧去冗余
//
// 守护的 issue：读侧两道闸（蒸馏 2026-10-04 / 注入 2026-10-04）都已全开，
// 但写侧没有任何闸 —— external_tool 仍全量落主账本。实测 15,997 条 = 账本 54%，
// 全部**永不蒸馏、永不注入**，是纯死重。
//
// 为什么不存不丢信息：每条 evidence 的 source_ref = {sessionEventId:"<sid>:<seq>"}，
// 按 seq 解压 session.v4.jsonl.zstd 可逐字回取（2026-11-07 实测验证）。
//
// 本文件测**五道**：
//   ① 默认档位是有意为之的（'quarantine'）
//   ② 'off' 时行为与改动前完全一致
//   ③ 'shadow' 只加 reason、不改 decision
//   ④ 'quarantine' 时只碰 external_tool，其它 sourceClass 一律不动（正交性）
//   ⑤ 既有规则优先：secret / 违规 claimDomain 仍按原规则 block

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeGuard } from '../src/governance.mjs'
import { WRITE_GUARD_EXTERNAL_TOOL_MODE } from '../src/constants.mjs'

const ev = (sourceClass, extra = {}) => ({
  sourceClass,
  claimDomain: 'experience',
  content: 'x',
  sensitivity: 'public',
  ...extra,
})

test('写侧去冗余：默认档位是有意为之的（2026-11-07 起 quarantine）', () => {
  assert.equal(
    WRITE_GUARD_EXTERNAL_TOOL_MODE, 'quarantine',
    '这个值等于生产行为；要改它就同步改这条断言与 constants.mjs 的注释',
  )
})

test("档位 'off'：行为与改动前完全一致", () => {
  for (const sc of ['external_tool', 'user_input', 'user_correction', 'agent_authored']) {
    const v = writeGuard(ev(sc), { externalToolMode: 'off' })
    assert.equal(v.decision, 'allow', sc + ' 在 off 档下不该被拦')
  }
})

test("档位 'shadow'：只加 reason，不改落点", () => {
  const v = writeGuard(ev('external_tool'), { externalToolMode: 'shadow' })
  assert.equal(v.decision, 'allow')
  assert.ok(v.reasons.some((r) => r.includes('duplicated in session log')), '应留下判定痕迹')
})

test('默认档位下：external_tool 落 quarantined', () => {
  const v = writeGuard(ev('external_tool'))
  assert.equal(v.decision, 'quarantine')
  assert.ok(v.reasons.some((r) => r.includes('duplicated in session log')))
})

test('正交性：这道只管 external_tool，其它 sourceClass 一律放行', () => {
  for (const sc of ['user_input', 'user_correction', 'system', 'agent_authored', 'external_information']) {
    const v = writeGuard(ev(sc))
    assert.equal(v.decision, 'allow', sc + ' 不该被这道写到')
  }
})

test('正交性：只看 sourceClass，不看 claimDomain', () => {
  for (const d of ['user_fact', 'work', 'experience', 'external_fact']) {
    assert.equal(writeGuard(ev('external_tool', { claimDomain: d })).decision, 'quarantine', d)
  }
})

test('既有规则优先：secret 仍 block，不被这条降级成 quarantine', () => {
  const v = writeGuard(ev('external_tool', { content: 'api_key = sk-abcdefghijklmnopqrst' }))
  assert.equal(v.decision, 'block')
})

test('既有规则优先：违规 claimDomain 仍 block', () => {
  const v = writeGuard(ev('external_tool', { claimDomain: 'style' }))
  assert.equal(v.decision, 'block')
})