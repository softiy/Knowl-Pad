# M7 收尾独立审查（m7-closure-review，2026-12-27）原始清单（补档）

> **补档说明（2026-12-31）**：本文件为 M7 收尾阶段只读独立审查子代理 `m7-closure-review` 两轮原始结论的逐字归档，此前未随仓库入库（登记为证据归档缺口，见 DEBT-56）。2026-12-31 从本机 DSH 会话缓存（子代理会话 `b844cc5d-95c5-42b1-8ac3-ebf158e05c32`，`~/.dsh/sessions/--C-DSHpro-Knowl_Pad--/<session>/session.v4.jsonl.zstd`）恢复两轮完整响应文本，**正文未改写、未删节**；仅补本说明与章节标题。
>
> **审查基线**：第一轮 `b7ac42f`（`feat/m7-20261226`，只读）；第二轮随后对整改后的工作树复核。文中行号、链接（历史路径 `C:/DSHpro/Knowl_Pad/...`）、exe hash 均为当时基线事实，不代表 2026-12-31 的最终状态。
>
> **后续整改与结论去向**：第一轮 P0-1/P0-4/P0-5、P1-1/P1-3 等已在 `a4b2c33`/`94f4bad`/`1acf7ee` 等整改并由第二轮复核确认；第二轮列出的 3 个硬性阻断（最终 exe 重跑 AC-SEC-03、最终 HEAD CI/Platform Smoke、报告/状态与证据归档）已在 2026-12-27 PR #190 及 2026-12-31 复验中处理。2026-12-31 的 release 重建与 7 份 M7 E2E 复跑、DEBT-14/21/56/57 收口见 [M7完成报告-2026-12-27.md](./M7完成报告-2026-12-27.md) §11 与 [M1-M7整改记录-2026-12-30.md](./M1-M7整改记录-2026-12-30.md)。

## 第一轮（基线 b7ac42f）

**审查基线：`b7ac42f`（`feat/m7-20261226`，只读）。** 期间 lead 的工作区修复未计入本报告；下列行号均为该基线 HEAD。复跑结果：`ac_rel_04` 注入测试通过，`global_startup` 锁库测试通过（2.71s），`check-file-length` 实测 15/18、`check-naming --self-test` 9/9 通过；`cargo check --release -p kp-domain --test reliability` 失败（见 P2）。

## P0 — 阻断 M7 完成

**P0-1｜DEBT-41 的“非模态可见提示”在真正的降级启动首屏不可达，按现状不能关闭 DEBT-41。**
- [main.rs:120-171](<C:/DSHpro/Knowl_Pad/src-tauri/src/main.rs#L120-L171>)：`Degraded` 分支只 `set_global_startup_degraded`，不设置 global 库，也不调用 `restore_last_vault`（它在 Ready 分支内，:149）。
- [router/index.ts:19-25](<C:/DSHpro/Knowl_Pad/src/app/router/index.ts#L19-L25>)：`vault.current === null` ⇒ 首屏守卫重定向 `/welcome`。[VaultList.vue:19-21](<C:/DSHpro/Knowl_Pad/src/features/vault/components/VaultList.vue#L19-L21>) 只 `store.init()`，不读 `system_info`、不显示降级提示；而 [vault.rs:257-260](<C:/DSHpro/Knowl_Pad/src-tauri/src/commands/vault.rs#L257-L260>) 在无 global 库时把 `vault_list` 当 `Ok([])` 返回，欢迎页显示“还没有知识库”。
- `checkGlobalRecovery()` 只在 [WorkspaceLayout.vue:96](<C:/DSHpro/Knowl_Pad/src/app/layout/WorkspaceLayout.vue#L96>) 调，横幅也只在 :239-247——**降级后用户必须先通过“打开已有文件夹”重新打开一个 Vault，才会看到提示**。唯一测试是直接挂载 WorkspaceLayout + mock `systemInfo`，未覆盖真实启动路径。
- **建议**：把降级横幅提升到 App.vue/VaultList（或在 VaultList 调 `system_info`），并在无 global 库时不要把空列表伪装成“没有知识库”；补真实锁库启动的 E2E。**你们准备做的 VaultList 修复可解决可达性，但必须带真实启动断言（不只是组件 mock 测试），且解决后还要重跑门禁。** 其余 P0 不因此消失。

**P0-2｜AC-SEC-03 与 Windows E2E 的通过证据都早于当前 HEAD；M7 清单自己写明“需按最终 exe 重跑”。**
- [M7 清单:459](<C:/DSHpro/Knowl_Pad/docs/history/M7任务拆解与验收清单-2026-12-23.md#L459>) 明说：§18.6 重建了 release 后，AC-SEC-03 的 10 分钟报告基于旧 exe，最终收尾前必须重跑。之后没有更新记录。
- [perf/m7-sec03-zero-network.json:2-11](<C:/DSHpro/Knowl_Pad/perf/m7-sec03-zero-network.json#L2-L11>) 是 2026-12-25 的报告（600s、passed）；[M7安全验收证据:8](<C:/DSHpro/Knowl_Pad/docs/history/M7安全验收证据-2026-12-24.md#L8>) 记录的 exe sha256 为 `ea10a758…`，14,773,760 字节。**我实测当前 `target/release/knowl-pad.exe` 为 `A7943490…`，14,811,136 字节，最后写入 2026-12-26 11:43:55**，早于 `190818c`（11:54）和 `b7ac42f`，所有 E2E 脚本默认用的就是该 exe（如 [m7-trash-e2e.mjs:10](<C:/DSHpro/Knowl_Pad/scripts/m7-trash-e2e.mjs#L10>)）；各 E2E JSON 的日期全部为 12-25/12-26，10 分钟探针更早。之后没有新的 SEC-03 / trash E2E 报告。
- **为什么**：AC-SEC-03 的通过结论不能沿用到最终 exe；后续又改了路由、虚拟滚动、FR-LINK-23 UI、DEBT-41 前端与启动路径。DEBT-41 前端甚至尚未进入过任何 E2E 的 exe。
- **建议**：从最终 HEAD 重建 release，记录新 exe 的 sha256/字节数；用同一 exe 重跑 `m7-sec03-network --minutes 10`、`m7-trash-e2e`、`m7-trash-kill-e2e`、`m7-trash-expire-e2e`、`m7-link-format-e2e`，把 exe sha 写进每个报告，再更新文档。

**P0-3｜最终 HEAD 的 CI/收尾并未闭合，且没有最终逐条对账与完成报告。**
- 审查时（2026-12-27T02:13Z 左右）GitHub：[CI run 52041543498](https://github.com/softiy/Knowl-Pad/actions/runs/52041543498)（b7ac42f）仍 `in_progress`，其中 Windows 冒烟已 success；[Platform Smoke 52041543509](https://github.com/softiy/Knowl-Pad/actions/runs/52041543509) success。上一次完整绿是 `190818c`（CI 51893095190 + Smoke 51893095187）；PR #190 仍是 draft、未合并。
- 无 `M7完成报告`；[M7 清单:198](<C:/DSHpro/Knowl_Pad/docs/history/M7任务拆解与验收清单-2026-12-23.md#L198>) 的 M7-7 要求“按当前 HEAD 实测全绿 + 完成报告 + 状态一致”。§5–§8 的表仍是初始 ☐/◐（只有 §16–§20 的散文进度），未做逐条最终状态回写。[docs/AGENTS.md:282](<C:/DSHpro/Knowl_Pad/docs/AGENTS.md#L282>) 仍写“M7 执行中”，[docs/history/README.md:31](<C:/DSHpro/Knowl_Pad/docs/history/README.md#L31>) 仍写“M7 未完成”，[README.md:6](<C:/DSHpro/Knowl_Pad/README.md#L6>) 甚至仍写“M0 已完成，功能开发尚未开始”。
- **建议**：等 b7ac42f（或修复后的新 SHA）CI + Smoke 真绿并合并；按 §5–§8 逐行给“✅ 证据/去向”，写 M7 完成报告并统一回写 AGENTS/README/history README。AC-SEC-04 的“CI”要求也不能用旧 SHA 的绿代替。

**P0-4｜PERF-02 的 >200 虚拟滚动实际会行重叠；现有测试测不出。**
- [TrashView.vue:24-56](<C:/DSHpro/Knowl_Pad/src/features/trash/components/TrashView.vue#L24-L56>) 用 56px 固定行高与 `translateY(index*56px)`；但 [TrashView.vue:170](<C:/DSHpro/Knowl_Pad/src/features/trash/components/TrashView.vue#L170>) 给行加 `padding:6px 0` 和 `border-bottom:1px`，全仓没有全局 `box-sizing:border-box`（`src` 中仅 TrashView.vue:164 与 CommandPalette.vue:123 两处设置）。默认 content-box 下实际行盒为 56+12+1=**69px**，位移却按 56px ⇒ 相邻行重叠 13px；列表总高 `items.length*56` 也偏小。仅在 `total>200` 时出现。
- [trash-view.spec.ts:128-148](<C:/DSHpro/Knowl_Pad/tests/unit/trash-view.spec.ts#L128-L148>) 是 jsdom，只断言行 id 和数量，不做布局；[m7-trash-e2e 报告](<C:/DSHpro/Knowl_Pad/perf/m7-trash-e2e-2026-12-25.json>) 的夹具 total<200，未走虚拟路径。
- **你们准备加的 `box-sizing:border-box` 可修正行高**；但仍需补一条真实 >200 的 UI/E2E（至少断言相邻行 `getBoundingClientRect` 不重叠、滚动后窗口移动、滚动条高度）；否则 PERF-02 仍不能凭 jsdom 单测宣称通过。

**P0-5｜DEBT-36 没有按 M7 约定关闭：220 例外没下调，技术方案也没有结项记录。**
- [eslint.config.js:53-55](<C:/DSHpro/Knowl_Pad/eslint.config.js#L53-L55>) 仍写 `max: 220`、注释“当前最大 208”；全仓没有将该上限下调（[技术方案:4267](<C:/DSHpro/Knowl_Pad/docs/Knowl-Pad-完整技术方案.md#L4267>) 原文要求“每次拆分后下调 220 这个例外值”）。doc 只写 §17.2“DEBT-36 部分推进”，技术方案 4267 行仍停在 M7 待办，没有“已处置”。
- **建议**：下调并实测 lint；更新 eslint 注释、DEBT-36 结项文案、CODE-11 复测记录。**阈值 + 文档的修复可解决此条**，但须重新跑 lint/typecheck 并提交。DEBT-36 的最终状态不能只留在聊天里。

## P1 — 重要缺口

**P1-1｜DEBT-41 的锁错误分类在“迁移阶段”会失效，可能仍把健康库走保留重建。**
- [global_startup.rs:32-39](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/global_startup.rs#L32-L39>) 的 `is_lock_contention` 只在 `to_string()`/`log_detail()` 中找 `locked|busy|timed out`；但 [migrate.rs:128-131](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/migrate.rs#L128-L131>) 的 `map_err` 抛的是没有 detail 的 `AppError::db("执行数据库迁移")`（schema_version 等同样走它）。当旧 schema 的库在迁移写入时遇到 SQLITE_BUSY，错误文本不含这些词 ⇒ `is_lock_contention=false` ⇒ [global_recovery.rs:94-104](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/global_recovery.rs#L94-L104>) 进入“原库改名 `.corrupt-*` 并重建”的路径，而不是有界重试/保留原库。
- **建议**：按 SQLite 错误码（SQLITE_BUSY/LOCKED）判类，或至少让 migration 的 `map_err` 改 `db_with` 保留 detail；补“旧 schema + 外部写锁”用例。现有测试只覆盖未建池前的排他锁。

**P1-2｜“每次尝试 700ms / 最坏 2.4s”不是严格有界，且仍是 setup 主线程同步等待。**
- [global_startup.rs:12-14](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/global_startup.rs#L12-L14>) 的预算只是每步的 `busy_timeout`/r2d2 `connection_timeout`；[pool.rs:136](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/pool.rs#L136>) 的 `ready_rx.recv()` 没有 deadline，[pragma.rs:55-66](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/pragma.rs#L55-L66>) 每条 PRAGMA 都单独等 `busy_timeout`，迁移也可多次等待。锁在 `prepare_wal` 后进入时，没有机制保证单次 ≤700ms、总 ≤2.4s；测试只断言 `waited_ms<5000`（[global_startup.rs:99](<C:/DSHpro/Knowl_Pad/src-tauri/src/storage/global_startup.rs#L99>)），实测 2.71s。
- 且 [main.rs:120](<C:/DSHpro/Knowl_Pad/src-tauri/src/main.rs#L120>) 在 `.setup` 里同步 `std::thread::sleep`，不是 D-68 字面的“后台等待”。**建议**：用绝对 deadline 把剩余时间传给 pool/迁移/逐条 PRAGMA；断言上界（如单次 ~700ms 而非 5s）；若接受同步阻塞，就在真相源登记“有界同步等待”的口径变更，并对最坏场景留实测。

**P1-3｜SEC-14 的态度是诚实的（未写成 ✅、承认反证），但归属还不在真相源，引用也不完整。**
- [M7 清单:505-507](<C:/DSHpro/Knowl_Pad/docs/history/M7任务拆解与验收清单-2026-12-23.md#L505-L507>) 承认 release exe 嵌入配置仍含 `localhost:1420`，完整包核对转 M9 §11.6。但 PRD 里 SEC-14 仍是 P0（[PRD:2185](<C:/DSHpro/Knowl_Pad/docs/Knowl-Pad-PRD.md#L2185>)）；技术方案 §11.6 的检查项 14（[技术方案:3537](<C:/DSHpro/Knowl_Pad/docs/Knowl-Pad-完整技术方案.md#L3537>)）只写 “sourcemap、devtools”，**不含 devUrl**，PRD 也没有 SEC-14 转 M9 的勘误；目前仅有计划 §20.3 的自记。也**没有**“devUrl 字串仍存在”的直接处置结论。
- **建议**：在 PRD 勘误 / 技术方案 §11.6 #14 正式补上 devUrl 检查与 M9 去向，并把“本轮是构建核验、打包验收未做”写明。否则“安全闭环”仍缺一个 P0 的正式去处。

**P1-4｜DEBT-39/CODE-11 的记录回写不完整（代码本身看起来成立）。**
- `scripts/check-naming.mjs` 注释感知 + 自测 9/9 我实测通过；但[技术方案:4270](<C:/DSHpro/Knowl_Pad/docs/Knowl-Pad-完整技术方案.md#L4270>) 仍是“M7 未处置”的旧文，无“已关闭”。CODE-11 实测 15/18 只出现在 M7 清单 §20；PRD CODE-11 仍写 2026-10-13 的 15⇒18 初始口径（[PRD:2339](<C:/DSHpro/Knowl_Pad/docs/Knowl-Pad-PRD.md#L2339>)），“M7 完成后再实测并按公式复核”未回写 15/18 结果。
- **建议**：补 DEBT-39/36 的关闭文字与 CODE-11 复测记录；你准备做的 DEBT-39 文档修复只能解决账面，不改变实现。另注意 TS scanner 没调用 `reScanSlashToken`，正则字面量中的 `//` 可能被当注释、把它后面的代码整段屏蔽（潜在假阴性，建议加一条回归样例）。

## P2 — 建议

- **门禁归档不能证明对应哪个 HEAD**：`perf/m7-full-gates-2026-12-27-debt33-41.json` 只有 `generatedAt` 与 20 条结果（无 SHA、无测试计数/汇总），时间 10:01:56 比 b7ac42f 的提交时间 10:02:04 早 8 秒；建议在 [run-gates.mjs:79](<C:/DSHpro/Knowl_Pad/scripts/run-gates.mjs#L79>) 的归档 JSON 写入 `git rev-parse HEAD`、dirty 状态和关键测试计数。当前只能按时间推信。
- **release profile 测试编译坏**：`cargo check -p kp-domain --test reliability --release --locked` 报 `unresolved import kp_domain::note_io::fault`（[note_io.rs:11-13](<C:/DSHpro/Knowl_Pad/crates/kp-domain/src/note_io.rs#L11-L13>) `#[cfg(debug_assertions)]` 与 [reliability.rs:276](<C:/DSHpro/Knowl_Pad/crates/kp-domain/tests/reliability.rs#L276>) 的无条件 import 矛盾）。当前 CI/门禁都跑 debug，所以没红；请给该测试加相同的 `cfg(debug_assertions)`，或始终提供测试专用的无副作用注入 API。
- **AC-TRASH-01 的 15→10→15 链接状态断言**仍在 Rust 测试里走 `delete_path` + `delete_changes`/`apply_changes` helper（[trash_tests.rs:188-199](<C:/DSHpro/Knowl_Pad/src-tauri/src/commands/trash_tests.rs#L188-L199>)、:227-244），E2E 的精确夹具只断言 graph nodeCount/search/tag/file_tree（[m7-trash-e2e.mjs:131-143](<C:/DSHpro/Knowl_Pad/scripts/m7-trash-e2e.mjs#L131-L143>)），没有直接查 `link_outgoing` 的状态。建议在 E2E 补一条 `link_outgoing`/backlinks 断言（否则“出链原样 resolved、入链 dangling→resolved”的 AC 字面证据分散在两处）。
- 状态文档：README 仍说 M0 完成、功能未开始；docs/AGENTS 仍写 2026-12-23 的“M7 执行中”。标记 M7 完成前要统一（属于 P0-3 的收尾部分）。

## 逐项抽查简要结论

- **AC-TRASH-01~04 / FR-TRASH 12 条**：抽样看，E2E、域单测、设置/日志断言与代码路径能对上（含 AC-04 真启动两次、OS taskkill 恢复、1000 文件进度取消、清空损坏 manifest 保证据）；没有发现新的功能反证。**但通过记录全是旧 exe/旧 HEAD（P0-2）**；AC-01 链接状态证据分布见上。
- **AC-SEC-02 / SEC-07 / SEC-09 / FR-LINK-23**：CSP 配置、caps、navigation_guard、日志标记与 E2E 断言基本吻合；FR-LINK-23 的 preview→m4 apply→rollback、索引不一致 fail-closed 抽查合理，未发现新阻断。同样受旧 exe 限制。
- **AC-SEC-04**：本地 gate 7/8 的 20/20 报告在，旧 SHA 的远程 CI 全绿；**最终 SHA CI 仍 in_progress**。
- **DEBT-33**：注入逻辑只 debug 生效、三阶段都清理 tmp、E_IO_FAILURE 文案含“磁盘空间”、旧文件与重试断言成立；我复跑通过。P2 是 release 测试编译。
- **DEBT-41**：见 P0-1、P1-1、P1-2——当前不能关闭。
- **CODE-11**：15/18、硬上限 0、行内 0/5 实测成立；文档回写见 P1-4。
- **`/trash` 路由**：真实 route + 共用 `loadWorkspace` loader + 路由 watch 开闭，没有发现阻断。

## 当前是否可标 M7 完成：**否**。还需：

1. 修掉 **P0-1 的提示可达性**、**P0-4 的行高/布局**、**P0-5 的 DEBT-36 阈值与结项**，并处理 P1-1/P1-2 的 DEBT-41 分类与上界问题。
2. 按最终 HEAD **重建 release**、用同一 exe **重跑 AC-SEC-03 的 10 分钟探针和全部 M7 E2E**，把新结果与 exe sha 归档（P0-2）。
3. 等 **b7ac42f/新 SHA 的 CI + Platform Smoke 全绿**并走 PR 合并（P0-3）。
4. 写 **M7 完成报告 + §5–§8 逐条最终对账**，回写 AGENTS/README/history README，关闭 DEBT-36/39、把 CODE-11 复测数字与 SEC-14 去向写进真相源。
5. 对最终代码再跑一遍完整门禁并归档带 HEAD 的 gate report。

## 第二轮（整改后复核）

**结论：这一轮整改解决了原先的 P0-1、P0-4、P0-5 和 P1-1、P1-3 的主要问题，但 M7 现在仍不能标记为完成：还有 3 个硬性阻断项。**

**已核实、可以关闭的事项：**
- VaultList 现在会读取 `systemInfo()` 并显示降级横幅，且已带真实组件测试；3 个相关测试文件共 18 条通过。
- 行高 `box-sizing:border-box` 已修复；`perf/m7-perf02-virtual-e2e` 真机 205 条、行高 56px、无重叠且滚动后窗口移动，`passed:true`。
- `eslint.config.js` 的 store 上限已降到 200；全量 ESLint 通过；CODE-11 实测 15/18。DEBT-36/39 文档已关闭，完整 naming gate（462 个文件）与 self-test 11/11 通过。
- `migrate::map_err` 已改为 `db_with`，新测试通过；`cargo check --release -p kp-domain --test reliability` 现在编译通过。
- `run-gates` 已写 `gitSha/gitDirty`；trash E2E 已加 `link_outgoing`/dangling 断言且新报告通过；§20.2 已如实说明“同步有限重试、非严格 hard deadline”的边界，可以接受。

**仍阻断 M7 完成：**
1. **AC-SEC-03 没有按最终 exe 重跑。** `perf/m7-sec03-zero-network.json` 仍是 12-25 的旧报告（旧 exe `ea10a758…`）；当前 exe 已是 `08D5BB99…`（94f4bad 构建）。必须用最终 exe 重跑 10 分钟探针并归档，否则 AC-SEC-03 仍只能算旧构建通过（M7 清单:459 自己写明需重跑）。
2. **94f4bad 还没 push，最终 HEAD 没有 CI/Platform Smoke。** 本地 `origin` 和 PR #190 仍指向 `b7ac42f`（ahead 2、draft）；已绿的 CI 只能证明 b7ac42f。整改后也**没有完整 20/20 门禁**：当前 `gate-report.json`（gitSha=94f4bad, gitDirty=false）只有 gate 7 一条，最新完整归档仍是旧 HEAD（b7ac42f）的。需 `node scripts/run-gates.mjs` 全量重跑、推送并等新 SHA 的 CI + Smoke 全绿。
3. **6 份 12-27 E2E/provenance 证据还是 untracked**（未进 commit）；M7 清单没有把本轮新结果写进 §20.4，`docs/AGENTS.md`、`README.md`、history README 仍停留在旧状态，也仍无 M7 完成报告与 §5–§8 逐条最终对账状态回写。这是 M7-7 的硬要求，需提交证据、写报告、更新状态并完成 PR 合并。

**非阻断建议：** DEBT-41 降级现在只有 mock 组件测试，建议补一条真实“锁住 global.db 启动 → `/welcome` 显示横幅”的 E2E；`migrate` 修复目前只有错误分类单测，建议再补旧 schema + 外部锁的集成路径。另外，D-68 的“后台等待”字面与已接受的“同步有限重试”仍不一致，最好在 PRD 勘误里正式落一句，而不只写在 M7 清单。
