// test/observation-sessions.test.mjs — v8：observation 来源会话集（b3 机制层）
//
// 背景：b3-memory-channel-design-20261121 定位到 composer 的跨会话闸门「看不见蒸馏产物」。
// 2026-12-01 实测：composer 侧判据（composer.mjs:287-321）早已写好，缺的是数据——
// observation 表没有 source_sessions 列，cand.sourceSessions 永远是 undefined。
// 本测试守三件事：迁移回填、写入汇总、闸门真的按来源会话挡人。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openEvidenceLedger } from '../src/store.mjs'
import { observationToCandidate } from '../src/candidates.mjs'
import { compose } from '../src/composer.mjs'
import { SCHEMA_VERSION } from '../src/constants.mjs'

function freshLedger(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-v8-'))
  const ledger = openEvidenceLedger({ dir })
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }) })
  return { ledger, dir }
}

const evInput = (sid, content) => ({
  sourceClass: 'user_input',
  authority: 'user_explicit',
  confidence: 1,
  durability: 0.9,
  sensitivity: 'private',
  claimDomain: 'user_fact',
  content,
  observedAt: '2026-12-01T00:00:00.000Z',
  sessionId: sid,
  sourceRef: { kind: 'user_message' },
})

const obsCand = (over = {}) => ({
  id: 'obs_x',
  scopeId: 'user-global',
  state: 'active',
  sourceClass: 'observation',
  authority: 'single_observation',
  claimDomain: 'experience',
  confidence: 0.6,
  durability: 0.6,
  content: '某次会话里得出的结论',
  observedAt: new Date().toISOString(),
  ...over,
})

test('v7 → v8 迁移：旧库加 source_sessions 列，并从 evidence 回填', (t) => {
  const { ledger, dir } = freshLedger(t)
  const a = ledger.append(evInput('session-A', 'A 会话里说的事'))
  ledger.upsertObservation({ subject: 's', predicate: 'p', claimDomain: 'work', text: 't', evidenceIds: [a.id] })
  ledger.close()

  // 降级成 v7：删列、版本回退、清标记
  const raw = new DatabaseSync(path.join(dir, 'acp-ledger.db'))
  raw.exec('ALTER TABLE observation DROP COLUMN source_sessions')
  raw.exec("UPDATE acp_meta SET value = '7' WHERE key = 'schema_version'")
  raw.exec("DELETE FROM acp_meta WHERE key = 'backfill_source_sessions'")
  raw.close()

  const again = openEvidenceLedger({ dir })
  try {
    const cols = again.db.prepare('PRAGMA table_info(observation)').all().map((c) => c.name)
    assert.ok(cols.includes('source_sessions'), 'source_sessions 列应已加')
    assert.equal(again.getMeta('schema_version'), String(SCHEMA_VERSION))
    assert.equal(again.getMeta('backfill_source_sessions'), '1', '回填标记应写入')
    const rows = again.db.prepare("SELECT source_sessions FROM observation WHERE source_sessions <> '[]'").all()
    assert.equal(rows.length, 1, '存量行应被回填')
    assert.deepEqual(JSON.parse(rows[0].source_sessions), ['session-A'])
  } finally {
    again.close()
  }
})

test('upsertObservation 自动汇总来源会话集（去重 + 排序）', (t) => {
  const { ledger } = freshLedger(t)
  const a = ledger.append(evInput('session-B', 'B 会话的事'))
  const b = ledger.append(evInput('session-A', 'A 会话的事'))
  const r = ledger.upsertObservation({ subject: 's', predicate: 'p', claimDomain: 'work', text: 't', evidenceIds: [a.id, b.id] })
  assert.deepEqual(r.row.sourceSessions, ['session-A', 'session-B'])
})

test('无证据 / 证据无会话 → sourceSessions 为空（未知，不误挡）', (t) => {
  const { ledger } = freshLedger(t)
  const r = ledger.upsertObservation({ subject: 's', predicate: 'p', claimDomain: 'work', text: 't' })
  assert.deepEqual(r.row.sourceSessions, [])
})

test('observationToCandidate 透传 sourceSessions（此前一直是 undefined）', (t) => {
  const { ledger } = freshLedger(t)
  const a = ledger.append(evInput('session-A', 'A 的事'))
  const r = ledger.upsertObservation({ subject: 's', predicate: 'p', claimDomain: 'work', text: 't', evidenceIds: [a.id] })
  const cand = observationToCandidate(r.row, 'user-global')
  assert.deepEqual(cand.sourceSessions, ['session-A'])
})

test('闸门：只来自单个别的会话的 observation → 被挡', () => {
  const r = compose([obsCand({ id: 'single', sourceSessions: ['other-session'] })], {
    query: '依赖管理', scopeId: 'user-global', currentSessionId: 'cur-session',
  })
  assert.equal(r.items.length, 0)
  assert.ok(r.dropped.some((d) => d.id === 'single' && d.reason === 'cross-session-single-observation'))
})

test('闸门：多会话来源的 observation → 放行但带 crossSession 惩罚标记', () => {
  const r = compose([obsCand({ id: 'multi', sourceSessions: ['a-session', 'b-session'] })], {
    query: '依赖管理', scopeId: 'user-global', currentSessionId: 'cur-session',
  })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, true)
})

test('闸门：来源含当前会话 → 不受影响', () => {
  const r = compose([obsCand({ id: 'mine', sourceSessions: ['cur-session', 'other-session'] })], {
    query: '依赖管理', scopeId: 'user-global', currentSessionId: 'cur-session',
  })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].crossSession, undefined)
})

test('闸门：sourceSessions 为空 → 维持旧行为放行（fail-open，不误挡存量）', () => {
  const r = compose([obsCand({ id: 'unknown', sourceSessions: [] })], {
    query: '依赖管理', scopeId: 'user-global', currentSessionId: 'cur-session',
  })
  assert.equal(r.items.length, 1)
})
test('v8：append 默认用 observed_at 填 valid_from（显式传入优先）', (t) => {
  const { ledger } = freshLedger(t)
  const a = ledger.append(evInput('session-A', '默认锚点'))
  assert.equal(a.row.validFrom, a.row.observedAt, '未显式传入时 valid_from 应等于 observed_at')
  const b = ledger.append({ ...evInput('session-A', '显式锚点'), validFrom: '2020-01-01T00:00:00.000Z' })
  assert.equal(b.row.validFrom, '2020-01-01T00:00:00.000Z', '显式 validFrom 必须优先')
})
