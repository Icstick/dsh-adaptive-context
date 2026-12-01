// backfill-valid-from.mjs —— 回填 evidence.valid_from（2026-12-01）
//
// 背景：valid_from / valid_until 字段建了但 17296 条全空。读侧 AS OF 过滤
// （store.mjs:431）一直在用「valid_from IS NULL OR valid_from <= ?」——NULL 的语义是
// 「一直有效」，所以填一个错的锚点比留空更糟，这条一直不敢动。
//
// 取值口径：**直接取 observed_at**。依据不是猜的——
// 2026-12-01 用 source_ref.sessionEventId 回查了 114 个会话日志（session.v4.jsonl.zstd），
// 命中 4238 条，observed_at 与来源事件 time 的差值 p50/p90/p99/max **全为 0.0 秒**。
// 即 ACP 摄入时用的就是事件本身的 time，所以「从来源填」与「取 observed_at」等价；
// 后者能覆盖全部行（含会话日志已清理的 10853 条），前者只能覆盖 24%。
//
// 语义：事实从它被说出来的那一刻起有效。valid_until 保持 NULL = 一直有效。
// 安全性：validAt 目前没有任何生产调用方（src/test 之外零调用），填这一列不改变现有注入行为，
// 只是把未来的 AS OF 查询准备好。
//
// 用法：node scripts/backfill-valid-from.mjs --dir <ledgerDir> [--apply]
// 默认 dry-run；只写空值行，不动其它列。

import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const arg = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def }
const dir = arg('--dir', join(homedir(), '.dsh', 'acp'))
const apply = argv.includes('--apply')

const db = new DatabaseSync(join(dir, 'acp-ledger.db'))
const rows = db.prepare("SELECT id, observed_at FROM evidence WHERE valid_from IS NULL OR valid_from = ''").all()
const bad = rows.filter((r) => !r.observed_at || Number.isNaN(Date.parse(r.observed_at))).length

let written = 0
if (apply) {
  const upd = db.prepare("UPDATE evidence SET valid_from = ? WHERE id = ? AND (valid_from IS NULL OR valid_from = '')")
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const r of rows) {
      if (!r.observed_at || Number.isNaN(Date.parse(r.observed_at))) continue
      upd.run(r.observed_at, r.id)
      written += 1
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const after = db.prepare("SELECT COUNT(*) n, SUM(CASE WHEN valid_from IS NOT NULL AND valid_from <> '' THEN 1 ELSE 0 END) filled FROM evidence").get()
console.log(JSON.stringify({
  mode: apply ? 'APPLY' : 'DRY-RUN',
  candidates: rows.length,
  unparsable: bad,
  written,
  evidence: { total: after.n, validFromFilled: after.filled },
}, null, 2))
db.close()
