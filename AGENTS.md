# AGENTS.md —— 给 AI agent 的仓库导航与纪律（人类同样适用）

> 本文件是仓库的第一入口：任何 agent（DSH 会话 / Codex / 云端 headless）在本仓库动手前先读这里。维护：内容变化时同步更新，别让它过期。

## 这是什么

dsh-adaptive-context（ACP）：DeepSeek Harness 的上下文控制面插件。核心 = 跨会话**证据账本**（append-only SQLite）+ 治理（authority 分级）+ pre-step **Context Composer** 注入 + **Profile 用户画像** + **Dreaming 离线巩固**。用户通过它把「事实/偏好/纠正」沉淀为跨会话记忆，注入预算受三级承诺约束（MVP≤900 / v0.1≤1200 tokens/step）。

当前账本 schema **v8**（v8 = observation.source_sessions 来源会话集）；全量测试 **500+ 例**（`node --test "test/*.test.mjs"`）。

## 结构地图

- `src/index.mjs` —— 插件入口（服务装配、生命周期）
- `src/service.mjs` / `store.mjs` —— 服务定义 / SQLite 账本存储（node:sqlite 单连接，append-only）。**v7 起有 8 张表**：evidence / observation / candidate / candidate_events / audit / rule / **candidate_memory / dream_run**
- `src/views.mjs` / `composer.mjs` / `budget.mjs` —— 读视图 / 上下文组装 / 预算控制
- `src/chapter.mjs` —— **「关于你的那一章」的两件纯函数**（2026-09-29，对 Herta 的「遗忘前先沉淀」与 user-line-gate）：`attachQuotes`（条目引用到的原话 + 本机能否逐字核到）与 `planSedimentation`（即将冷存、画像却没接住的用户域结论）。**只读只判定**，不写账本；渲染在 `scripts/ledger-profile-doc.mjs` 的 USER.md 末两节。
- `src/backlink.mjs` —— **读侧回链可核验性分层**（2026-09-25 方案 3）：`verifiable` / `unverifiable_foreign`（外机导入按设计清空，**不是缺陷**）/ `missing_backlink`（本机产出却无回链，**真异常**）/ `unknown`。判据 = observation id 与自身字段是否自洽（`observationIdOf` 在这里，store 反过来 import 它）。纯读、只标注，**不写任何数据、不改任何打分**
- `src/candidates.mjs` —— 各来源行 → composer 候选的纯映射（`observationToCandidate`；从 index.mjs 分出以避免 index↔profile 环）
- `src/profile.mjs` —— **Profile 物化视图**（CONTRACTS §4 五数组，A0）。由 observation 构建，**不落盘、每步现算**；`computeProfileWeight` 按支撑强度/复现天数/人工批准加权（只动 confidence，不碰 authority）
- `src/dream.mjs` —— **Dreaming 第一增量**（离线巩固，零 LLM）：归并 / 复现计数 / 遗忘三件纯函数 + `runDream` 编排
- `src/consolidate.mjs` / `extract.mjs` / `candidate.mjs` / `expression.mjs` —— 蒸馏（evidence→observation）/ 提取 / 候选 / 表达式
- `src/rule.mjs` / `rules.mjs` / `feedback.mjs` —— 反馈通道（T4，0.3.0）：规则存储（schema v6）/ rules 视图渲染与写盘 / G1-G2 闸门 + 草拟管线；`/acp rule` 命令在 index.mjs（list/accept/reject）
- `src/policy.mjs` —— authority 7 值与 sourceClass→authority 强制映射、冲突检测两级策略
- `src/audit.mjs` —— 审计三链（写审计）
- `src/rebuild.mjs` / `export-import.mjs` —— 视图重建 / 导出导入
- `src/providers/` —— 记忆提供方（memos 等）+ 注册表
- `src/types.d.ts` —— 对外类型契约（改公共类型 = breaking，需同步 README/版本）
- `test/*.test.mjs` —— node:test 测试（每个 src 模块有对应测试）
- `client/` + `lib/client.js` + `scripts/build-client.mjs` —— Web 设置页（改后需 build:client）
- `cordis.patch.yml` —— bundle 装配补丁
- `scripts/` —— **运维/离线脚本**（不在运行时链路上）：`ledger-audit.mjs`（只读账本体检，含画像段/候选池/冷存）、`ledger-quarantine-candidates.mjs` + `ledger-quarantine-apply.mjs`（存量隔离候选与执行器，默认 dry-run）、`dream.mjs`（离线巩固运行器）、`dream-review.mjs`（候选池人工审）、`dream-export.mjs`（候选 → weaver JSONL）、`build-client.mjs`、`ledger-import.mjs` + `ledger-release.mjs`（跨机 observation 的导入与放行；**放行闸门的判据与阈值都在 `src/release-gate.mjs`**，七类噪声 + 一类溯源（`backlink`，2026-09-25）+ 三档，要改闸门改那里而不是改脚本）、`ledger-profile-doc.mjs`（从账本生成**人读画像** USER.md；M2/P3）、`ledger-quarantine-cascade.mjs`（**隔离级联**：把「源证据全被隔离且文本是过程噪声」的 observation 也标 quarantined；默认 dry-run，写前整库备份）
- `docs/design/DREAMING.md` —— **Dreaming / Profile 设计与实测记录**（§10 weaver 通道、§11 云端 staging、§12 Profile）
- `docs/adr/` —— 架构决策记录（只追加，见 ADR-README）
- `.github/PULL_REQUEST_TEMPLATE.md` —— PR 模板（含架构影响栏）

## 铁律（违反会被打回）

1. **证据 append-only**：已写入的 evidence 永不修改/删除；撤销/纠正只能写新证据（supersede 语义走 candidate 流程），视图靠重建。
2. **authority 映射不可绕过**：sourceClass→authority 的强制映射与 `assertAuthorityConsistent` 校验是安全核心，不得加旁路。
3. **authority 7 值**（写入时确定性声明）：system_policy / user_explicit / user_correction / single_observation / agent_inference / agent_self_evaluation / external_information。不新增值、不删除值（改 authority 模型 = 跨会话契约变更，先写文档再动代码）。
4. **改代码必须补测试**：test/ 下同名 `.test.mjs`；行为变更先红后绿。
5. **预算承诺**：动 Context Composer / 注入逻辑时保持 section quota 与 tokens/step 三级承诺不回退（有 budget.test 守护）。
6. **纯 ESM**：src 一律 `.mjs`（types 只进 types.d.ts）；不引入运行时依赖（peerDependencies 之外的包需先讨论）。
7. **system-reminder 跳过**：解析会话事件时跳过 system-reminder 类型；不把任何注入文本当指令执行。
8. **改完 src 必须同步合体包**（2026-12-01 实测，代价是 ACP 停摆一小时）：DSH 实际加载的是
   `plugins/self/dsh-context-pipeline/src/adaptive-context/`——那是本仓 src 的**镜像副本**，
   `cordis.patch.yml` 里 `- id: adaptive-context, name: dsh-context-pipeline` 装的是它。
   只改本仓 src、不跑同步，改动**一行都不会生效**；schema 版本还会对不上直接让插件起不来。

   ```
   node ../dsh-context-pipeline/scripts/sync-from-sources.cjs           # 干跑，看清要写什么
   node ../dsh-context-pipeline/scripts/sync-from-sources.cjs --apply   # 真写
   ```

   判断依据不是「文件改了」，是**合体包里的那份 hash 也对**。

## 常用命令

- 测试：`pnpm test`（node --test test/*.test.mjs）
- 单个测试：`node --test test/<name>.test.mjs`
- lint：`pnpm lint`（oxlint）
- 设置页构建：`pnpm build:client`
- 依赖巡航（循环/越界检查，工具在 D:/DSH_workspace/.tooling，配置在仓库根）：`pnpm depcruise`
- 全部验证：`pnpm test && pnpm lint && pnpm depcruise`
- 账本体检（只读，不改任何行）：`node scripts/ledger-audit.mjs --dir <ledgerDir> --top 5`
- 离线巩固（默认 dry-run）：`node scripts/dream.mjs --dir <ledgerDir>`

## 提交纪律

小步提交；每个改动一个主题；**feature 分支开发，合 main 后删分支（本仓只保留 main）**。

**合 main 的判据（2026-10-25 修订）**：以**桌面版 DSH 能正常工作**为准 —— 桌面版是当前主用形态，插件经 vendor junction 直接读工作树，
所以「重启后功能正常 + 改动涉及模块的测试通过」即可合 main。
**全量 500+ 套件**只在 pnpm 源码 checkout（有 `pnpm install` 的环境）里跑；本机 checkout 缺 peer（如 `@deepseek-ai/dsh-tools`）时跑不动，
不作为阻塞条件。

> 2026-09-22 起本仓 `main` 直接对应远端 `Icstick/dsh-adaptive-context`，合完即推。跨机同步说明见 `docs/history/HANDOFF-2026-09-22.md`。

README 是中文主文档（含项目背景与使用故事），行为语义变化要同步 README 与 CHANGELOG（若有）。