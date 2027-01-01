# AGENTS.md — Knowl Pad

> 本文件是 **AI 编程工具的指令入口**，不是需求文档、也不是实现文档。
>
> **职责边界（技术方案 §13.4 强制约定）**：本文件只做**指针引用**与**红线声明**。
> 禁止在此复制粘贴技术栈版本号、模块清单、IPC 接口清单、DDL——那些内容一旦在此重复，
> 就会形成第二处维护点并与真相源分叉。**所有细节一律指向 PRD 与技术方案的具体章节。**

---

## 1. 三层文档职责（先读这个，再动手）

| 文档 | 角色 | 何时查 |
| --- | --- | --- |
| **`docs/Knowl-Pad-PRD.md`** | **需求真相源** | 要改「做什么」：功能行为、数据模型、接口契约、验收标准、性能与安全指标 |
| **`docs/Knowl-Pad-完整技术方案.md`** | **实现真相源** | 要改「怎么做」：架构、算法、配置文件、CI/CD、勘误留痕 |
| **本文件** | 索引与红线 | 每次开始编码前通读一遍，确认自己没有触碰红线 |

**冲突裁决规则**：若技术方案与 PRD 冲突，**以 PRD 为准**，并同步修正技术方案。
若本文件与上述任一文档冲突，**以那两份文档为准**——本文件不得自行定义需求或实现。

---

## 2. 三条架构底线（不可协商）

完整表述见 PRD §1.2 的 P-1~P-5 与 §2.1~§2.5。以下三条是**最常被无意破坏**的，特别提示：

1. **Markdown 文件是唯一真相源**（PRD P-1 / §2.3）
   索引库是纯派生数据。**禁止**在索引库存放任何无法从 `.md` 重建的信息。
   自检方式：删掉 `.knowlpad/` 后重建，结果必须与删除前逐表一致（PRD SJ-03、AC-06）。

2. **永不静默破坏用户数据**（PRD P-2）
   任何写操作必须原子化；任何批量改写必须先备份、可预览、可回滚、失败即中止并保留原状。
   实现细节见技术方案 §6.1（链接改写）、§6.3（原子写入）。

3. **不执行任何第三方代码**（PRD P-4 / X-01）
   本项目**没有插件系统**，这是核心决策，不是遗漏。渲染用户 Markdown 的 HTML 输出必须经 DOMPurify 净化。
   **禁止**提出、设计或实现任何形式的插件机制、用户脚本、远程代码加载。

---

## 3. 红线清单（违反即视为缺陷）

**权威定义在 PRD §8.2 的 R-01~R-17。** 此处仅列编号与一句话摘要，便于快速自查；
措辞以 PRD 为准，**不要**依据本文件的摘要做实现决策。

| # | 一句话摘要 | 权威出处 |
| --- | --- | --- |
| R-01 | 前端不得直接读写文件（必须走自定义 Command） | PRD §8.2 / AC-01 |
| R-02 | 前端不得引入 WASM SQLite 或直连数据库 | PRD §8.2 / AC-02 |
| R-03 | 索引库不得存储无法从 Markdown 重建的数据 | PRD §8.2 / AC-06 |
| R-04 | 不得用 `v-html` 渲染未净化的 HTML | PRD §8.2 / SEC-01 |
| R-05 | 不得使用 `DOMPurify.setConfig()` | PRD §8.2 / SEC-01 |
| R-06 | 不得非原子写入（禁止直接 `fs::write` 覆盖用户文件） | PRD §8.2 / NFR-REL-01 |
| R-07 | 不得静默覆盖用户数据（重名、外部冲突、批量改写） | PRD §8.2 / P-2 |
| R-08 | IPC/主线程同步操作 > 16ms 须异步化；任何 > 50ms 的阻塞即缺陷 | PRD §8.2 / AC-04 |
| R-09 | 不得硬编码平台路径或分隔符 | PRD §8.2 / NFR-PLAT-02 |
| R-10 | 不得授予 Tauri 宽泛的文件 / shell 权限 | PRD §8.2 / SEC-05 |
| R-11 | 不得加入任何遥测、统计、崩溃自动上报 | PRD §8.2 / SEC-16 |
| R-12 | 不得在日志中记录笔记正文或搜索词 | PRD §8.2 / SEC-09 |
| R-13 | 不得自动加载远程资源 | PRD §8.2 / SEC-08 |
| R-14 | 不得引入插件系统或任何第三方代码执行机制 | PRD §8.2 / X-01 |
| R-15 | 不得 `catch {}` 空吞错误 | PRD §8.2 / ERR-01 |
| R-16 | 不得使用已停更的依赖 | PRD §8.2 / SEC-06 |
| R-17 | CI / 生产不得用会自行解析新版本的安装命令（`pnpm install`、`npm install`），必须 `pnpm install --frozen-lockfile`；lockfile 变更须单独成 commit | PRD §8.2 / SEC-06 |

> **红线有自动化门禁兜底**：R-01 / R-09 由 `scripts/check-path-encapsulation.sh` 扫描（技术方案 §11.7.8）；
> 命名规范由 `scripts/check-naming.mjs` 的注释感知扫描检查（PRD §0.2、门禁 13；`check-naming.sh` 兼容入口转调它）；
> R-17 由门禁 8（`pnpm install --frozen-lockfile --dry-run` 校验 lockfile 与 manifest 一致，M0 实测支持）兜底；
> R-04 / R-05 部分由 ESLint 规则覆盖（技术方案 §11.7.5）。
> **但门禁不完备**——不得因为「CI 没报错」就认为红线未被触碰。

---

## 4. 模块边界纪律（最容易随迭代退化）

| 层 | 约束编号 | 权威出处 |
| --- | --- | --- |
| 前端 feature 划分与依赖方向 | `FE-01`~`FE-05` | PRD §2.5.1 |
| Rust 分层（`commands` / `domain` / `storage` / `platform`） | `RS-01`~`RS-06` | PRD §2.5.2 |
| 目录结构（前端 / 后端 / 脚本） | — | 技术方案 §2.1、§2.2、§2.3 |

**两条最常被破坏的边界**：

- `RS-01`：`commands/` 是**薄壳**——只做参数反序列化、调 `domain/`、映射错误。
  **禁止**在 Command 里写 SQL、文件 IO、业务分支。单函数建议 ≤ 30 行。
- `FE-04`：`features/` **禁止**直接调用 `@tauri-apps/api` 的 `invoke`，必须走 `core/ipc/` 的类型安全封装。

依赖方向严格单向：`commands → domain → storage`。禁止反向依赖与循环依赖（`RS-05`）。

---

## 5. 编码规范（摘要）

**权威定义在 PRD §8.1 的 CODE-01~CODE-11。** 以下仅列 AI 编码时最易忽略的四条：

- **CODE-01**：TypeScript 开启 `strict`；**禁止 `any`**，确需时用 `unknown` + 类型收窄。
- **CODE-04**：Vue 组件用 `<script setup lang="ts">`；**禁止**选项式 API 与 mixin。
- **CODE-07**：**禁止**提交 `console.log` / `dbg!` / `println!` 到生产代码，调试日志走统一 logger。
- **CODE-10**：注释解释「为什么」而非「做什么」。复杂算法（链接改写、分词、索引一致性）**必须**有设计说明注释。

命名一律遵循 **PRD §0.2**（产品名 `Knowl Pad`、包名 `knowl-pad`、数据目录 `.knowlpad`、
Bundle ID `com.knowlpad.desktop`、Rust 模块 `knowl_pad::*`）。该节是唯一权威，且有 CI 门禁 13 兜底。

---

## 6. 关键命令

```bash
# ── 安装（必须用 pnpm；版本由 package.json 的 packageManager 字段锁定）──
# 依赖管理策略：声明层面兼容（package.json 用 ^/~ 范围），安装层面锁定
# （pnpm-lock.yaml 锁精确版本）。CI 与生产一律用 --frozen-lockfile，禁止用
# 会自行解析新版本的裸 `pnpm install` / `npm install`。升级依赖是显式动作，
# lockfile 变更单独成 commit。详见技术方案 §3.6.1（红线 R-17）。
pnpm install --frozen-lockfile

# ── 开发 ──────────────────────────────────────────
pnpm tauri dev              # 启动桌面应用（含热重载）
pnpm dev                    # 仅前端（浏览器调试，IPC 不可用）

# ── 质量检查（提交前自查；编号与 PRD §8.4 一致；flags 只在 package.json 维护）──
pnpm ci                     # ⚠️ 一次性跑完全部门禁（= node scripts/run-gates.mjs）
                            #    与 npm 的 `npm ci`（安装命令）无关，勿混淆；CI 中的安装命令
                            #    一律是 `pnpm install --frozen-lockfile`（红线 R-17）。
pnpm typecheck              # 门禁 1：TypeScript 类型检查
pnpm lint                   # 门禁 2：前端 Lint
pnpm gate:clippy            # 门禁 3：Rust Lint
pnpm gate:fmt               # 门禁 4：Rust 格式
pnpm test:coverage          # 门禁 5：前端单元/组件测试 + 覆盖率
pnpm gate:rust-test         # 门禁 6：Rust 单元/集成测试
cargo audit --file Cargo.lock   # 门禁 7（工具直调；需先 cargo install cargo-audit --locked）
pnpm gate:lockfile          # 门禁 8：Lockfile 一致性
pnpm tauri build            # 门禁 9：生产构建
pnpm test:perf              # 门禁 10：性能基准
pnpm test:security          # 门禁 11：安全测试集（AC-SEC）
pnpm test:reliability       # 门禁 12：可靠性测试集（AC-REL）
pnpm gate:naming            # 门禁 13：命名一致性
pnpm build:verify           # 门禁 14：前端构建 + 完整性
pnpm gate:coverage          # 门禁 15：Rust domain 覆盖率 ≥ 85%（门禁 15b 命令层覆盖率 ≥ 56% 由 run-gates 执行）
pnpm gate:path-encapsulation # 门禁 16：路径封装检查
pnpm contract:verify        # 门禁 17：IPC 契约一致性（TS ↔ Rust）
pnpm gate:rust              # 仅 Rust 侧聚合（门禁 3/4/6/7/15），改 Rust 代码时用

# ── 构建 ──────────────────────────────────────────
pnpm build                  # 前端产物
pnpm tauri build            # 门禁 9：完整安装包
pnpm build:verify           # 构建 + Vite 8 chunk 完整性校验

# ── 发布准备（DEBT-11 已关闭）─────────────────────
pnpm changelog:gen          # 依据 Conventional Commits 打印变更日志（dry-run）
pnpm release:prepare        # 推断版本 → 同步四处 + 写 CHANGELOG（dry-run；--write 落盘）

# ── PR 流程（分支保护已启用，禁止直推 main）───────
pnpm pr                     # 推送分支 → 开 PR → 等必需检查 → 合并 → 同步 main（可续跑）
pnpm pr -- status           # 查看当前 PR 与必需检查状态
pnpm pr -- open             # 只推送分支并开 PR（不等待、不合并）
pnpm pr -- merge            # 等待检查全绿后合并

# ── 测试夹具与基准 ─────────────────────────────────
pnpm fixture:gen -- --tier standard --out /tmp/std-vault   # 生成基准数据集
pnpm test:perf -- --baseline .perf-baseline.json           # 性能基准比对
```

**完整的 `scripts` 定义见技术方案 §3.6；CI 门禁 17 项（PRD §8.4 的 13 项基准 + 4 项扩展）的完整清单见 PRD §8.4。**

---

## 7. 工具链硬约束

> 按 §13.4 约定，本节**不复制版本号清单**（权威矩阵在技术方案 §3.2 / §3.5 与 PRD §2.2）。
> 以下若干条是会**直接导致构建失败或误判**的环境陷阱，必须知晓：

1. **Rust MSRV = 1.90**
   由 `tauri 2.12.0` 家族（含 `tauri-utils 2.10.0`、`muda 0.20.0`）的 `rust-version` 决定；
   `time` / `image` 的 1.88 已不再是约束（2026-09-30 更新）。
   低于 1.90 的 toolchain **必然构建失败**。固定方式见**仓库根**的 `rust-toolchain.toml`（技术方案 §9.4.2）——必须放根目录，否则工作区根/`crates/` 下的 `cargo` 不会应用该固定。
   相关权衡登记为 `DEBT-08`（技术方案 §13.2）。
   ⚠️ 依赖解析由 `.cargo/config.toml` 的 MSRV 感知解析（+ 工作区 `resolver = "3"`）保证不会选到高于 1.90 的依赖；
   门禁与 CI 的 cargo 命令一律带 `--locked`（Rust 版 R-17）。**不要删除 `.cargo/config.toml`**，详见技术方案 §3.6.1。

2. **Node = 24.19.0，包管理器 = pnpm**
   `.nvmrc` 与 `package.json` 的 `engines` / `packageManager` 三处必须一致（技术方案 §11.2）。
   **禁止**用 npm / yarn 安装依赖——会生成错误的 lockfile 并破坏门禁 8。

3. **门禁脚本依赖 `ripgrep`**
   `check-path-encapsulation.sh` 需要 `rg`（内置依赖守卫，缺失以退出码 2 硬性失败）；
   命名门禁 13 已改为 `scripts/check-naming.mjs` 的注释感知扫描（DEBT-39），不再依赖 rg。本地安装方式见技术方案 §11.7.8。

4. **环境地雷：宿主时钟回拨会让 node 子进程 abort（本机已取证，2026-10-04）**
   症状：`Assertion failed: new_time >= loop->time, file src\win\core.c, line 327`，退出码 **`0xC0000409`**
   （PowerShell 里显示 `-1073740791` 或 `3221226505`）；常见于 `vitest`、以及门禁批量派生 node 的场景，
   表现为「一批命令在 0.2 秒内集体失败」。
   根因：本机是虚拟化桌面（`HypervisorPresent: True`），宿主/内核对 guest 校时**含向后跳变**
   （实例：`2026-10-04 10:02:59` 内核把系统时间**回拨 171 秒**，事件 `Kernel-General` Id=1；
   `W32Time`/`vmictimesync`/`autotimesvc` 均为 Stopped，校时来自 PID 4 与某个 svchost 组件）。
   libuv 的单调时钟断言因此失败——**与项目代码无关**；GitHub runner 不受影响，**CI 始终是权威**。
   判定命令（失败时刻附近若有"时间增量更改"即为本因）：
   `Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=1} -MaxEvents 10 | ForEach-Object { '{0:MM-dd HH:mm:ss}  {1}' -f $_.TimeCreated, ($_.Message -replace "`r?`n",' ') }`
   处置：① 本地优先**直连** `node scripts/xxx.mjs`，不经 `cmd.exe`——`scripts/run-gates.mjs` 与
   `scripts/lib/spawn-tool.mjs` 已内建「优先原生 .exe + pipe 捕获回显 + 崩溃码重试一次」；
   ② `pnpm test` / `pnpm test:coverage` 走 `scripts/run-with-retry.mjs`，**只对该崩溃码**重试（会打印重试次数）；
   ③ 看到非零退出码，先判断**是不是崩溃码**再下结论；④ **禁止**为了让本地"变绿"而放宽门禁或覆盖率阈值。

5. **环境地雷：`cargo llvm-cov` 会沿用陈旧的仪表化产物 ⇒ 本地门禁 15 可能给出偏低的"假红"（本机已取证，2026-10-17 M5 批次 4）**
   症状：本地 `cargo llvm-cov -p kp-domain --locked --fail-under-lines 85`（门禁 15）报**总行覆盖低于 85%**
   （实测 **80.80%**，退出码 1），而同一条命令在 **CI 上是绿的**；本地在**清掉 llvm-cov 构建产物**后同一条命令为 **93.48%**。
   为什么与项目代码无关：三轮实测里**代码几乎没动**（批次 4 的域层改动只有两个文件），变的是"被测行数"本身 ——

   | 轮次 | 树状态 | 是否清过 llvm-cov 产物 | TOTAL 行覆盖 | 退出码 |
   | --- | --- | --- | --- | --- |
   | A | 基线 `114dd0c8` | 否（沿用既有 `target/llvm-cov-target`） | 4126 行 / 792 未覆盖 = **80.80%** | 1 |
   | B | 批次 4 HEAD | 否 | 3797 行 / 398 = **89.52%** | 0 |
   | C | 批次 4 HEAD | `cargo llvm-cov clean --workspace` 后 | 3636 行 / 237 = **93.48%** | 0 |

   逐文件位移的例子（这些文件那一批**一行都没改**）：`error.rs` 被测行 134 → 77、`file_ops.rs` 274 → 199、
   `tokenize.rs` / `note_io.rs` 同样变化 ⇒ 变动的是**计量**（仪表化构建与合并），不是覆盖率本身。
   C 档与历史记录吻合（`docs/history/M1-M3复核台账-2026-10-07.md` 记 **92.32%**，两份 `CI证据-*.md` 记门禁 15 ✅ 通过），
   **CI 仍是权威**（`ci.yml` 跑 `node scripts/run-gates.mjs`、runner 是干净的 `ubuntu-22.04`）。
   处置：① 本地跑门禁 15 前先执行 **`cargo llvm-cov clean --workspace`**（只清 `target/llvm-cov-target`，不碰源码与仓库文件）；
   ② 看到本地覆盖率红，先确认不是"陈旧产物"再下结论；③ **禁止**用改阈值 / 加 `--ignore-filename-regex` / 登记 DEBT 来"解决"它
   —— 它不是产品缺陷，而是本地环境陷阱；④ 报告本地覆盖率时必须写明"是否清过产物"，否则数字不可比。
   注：CI 侧的具体百分比拿不到（GitHub 的 `actions/jobs/{id}/logs` 对未认证请求返回 **403**）；判定依据是
   "CI 全绿 + 本地清过产物后的数字与历史吻合"。

---

## 8. 动手前必查的章节索引

| 你要做的事 | 先读 |
| --- | --- |
| 新增 / 修改一个 IPC Command | PRD §5.3（Command 清单）、§5.2（错误码）、技术方案 §8（IPC 实现与契约生成） |
| 写 Markdown 解析逻辑 | PRD §3.1（解析规则 MD-WL / MD-TAG / MD-FM）、附录 B（测试集）、技术方案 §5 |
| 改数据库 schema | PRD §3.2 / §3.3（DDL）、§3.6（迁移策略）、技术方案 §4（连接与事务） |
| 实现文件写入 / 重命名 / 删除 | 技术方案 §6.1（链接改写两阶段）、§6.3（原子写入协议）、PRD §6.2（可靠性需求） |
| 做搜索 | PRD §3.4（中文分词方案）、§4.5、技术方案 §5（索引引擎） |
| 加权限 / 碰 Capabilities | PRD §6.3（威胁模型与 SEC 需求）、技术方案 §9.1 |
| 处理跨平台路径 / 回收站 | 技术方案 §6.2（路径安全）、§10（跨平台）、PRD §6.4 |
| 改 CI / 发布流程 | 技术方案 §11.4（CI）、§11.5（发布链路与版本自动化）、§11.7（配置文件） |
| 看当前已知技术债与妥协 | 技术方案 §13.2（DEBT 登记）、§13.3（已知妥协）、§12（对 v5 的勘误） |
| 确认某功能是否在本版范围 | PRD §1.4（In / Out of Scope）、§9.3（V1.1 候选，**不承诺**） |

---

## 9. 开发纪律

1. **先查真相源，再动手**。本文件不含需求与实现细节，不要依据本文件的摘要做设计决策。
2. **不臆造版本号**。新增依赖必须联网核实当前稳定版（crates.io / npm 官方 API），
   并同步更新技术方案 §3.2 / §3.5 的矩阵。历史教训见技术方案 §12 的 D-09 系列。
3. **不扩大范围**。PRD §1.4 的 Out of Scope（X-01~）明确排除的功能，
   不得「顺手实现」——尤其是插件系统（R-14）。
4. **测试跟着改**。修 bug 必须附回归测试（PRD TEST-03）；改接口必须同步契约测试（门禁 17）。
5. **发现文档矛盾就登记，不要悄悄绕过**。按技术方案 §13.2 的格式新增 `DEBT-NN` 条目，
   或直接修正真相源并在 §12 留痕。
6. **禁止直接推送 `main`**（PRD CODE-09）：分支保护已启用（PR 必需、2 项必需检查 = 门禁 17 项 + Windows 冒烟、
   `strict` 要求分支最新、禁止强推/删除、`enforce_admins` 开启）。流程：新建分支 → 本地 `pnpm ci` 全绿 →
   推送**分支** → 开 PR（模板含自检清单）→ CI 全绿后合并。PR 模板见 `.github/pull_request_template.md`。

7. **里程碑收尾必做「交付行对账」**。把计划文档里每条 `交付：` 逐项列出，状态**只能**写
   「✅ 已实现（提交号）」或「顺延（顺延到哪个里程碑 + 依据 + 登记在哪）」，**不允许留空**。
   > 教训（M1，2026-10-01）：计划的 WP3 交付行写了「打开时恢复上次 Vault」（FR-VAULT-06，P1），
   > 实现没做、完成报告的顺延表里也没写——**三次自检（17 门禁 / CI 全绿 / 验收清单 11/11）
   > 全部没抓到**，最终由独立上下文审查发现。根因是「对账基准用了『我做了什么』而不是『承诺了什么』」。
8. **顺延只能落在真相源或台账**：PRD 口径/勘误表、完成报告的顺延表、DEBT 台账——三者至少一处。
   **PR 描述不算**（它是过程记录，没有人会在判定里程碑是否完成时回读它）。
   > 同一教训：FR-VAULT-06 的"顺延"当时只写在 PR #12 的描述里，等于没写。
9. **验收清单是子集，必须在报告里声明覆盖范围**。例如「本清单覆盖 AC 与质量门禁，
   **不覆盖** P1 功能承诺，后者见交付行对账表」——否则会出现「清单全绿 = 里程碑完成」的假信号。
10. **关键里程碑收尾做一次独立上下文审查**（新会话/子代理，基线取里程碑末次提交）。
    自证只能验证一致性，**发现不了自己漏掉的那一行**；M1 的独立审查抓到 2 条 major + 1 条 P1 缺口。
11. **CI / Platform Smoke 失败时，先用真实日志定位，不许猜**。顺序固定：失败作业 → 失败步骤（`actions/jobs/{id}` 的 `steps[]`）
    → 日志原文（`actions/jobs/{id}/logs`，**不要**带 `Accept: application/vnd.github+json`）→ 门禁汇总行（`门禁 N ❌ 失败` / `❌ 失败：<命令>`）
    → 本地复现同一条命令拿到文件/行号。**在拿到这条链之前不提交修复**；本地绿而 CI 红时，先怀疑"验证的不是同一个组合"。
    可用路径与实例见 [M1-M4 复核台账](history/M1-M4复核台账-2026-10-11.md) §5.1 第③条。

---

## 10. 里程碑

**M0~M10 共 11 个里程碑**，完整规划、交付物与阶段验收（DoD）见 **PRD §9.1**，
关键路径与并行关系见 **PRD §9.2**。

当前项目状态（2027-01-01，M5 收口 hotfix 后；证据见 [M5 收口 hotfix 复测](history/M5收口hotfix复测-2027-01-01.md)、 [M7 完成报告](history/M7完成报告-2026-12-27.md) §9.2、[M1-M7 独立复核](history/M1-M7独立复核-2026-12-29.md) §12.5、[M1-M7 整改记录](history/M1-M7整改记录-2026-12-30.md) §6）：**M1–M4、M6 整改后复验通过（M0 历史完成）**（附正式顺延/挂账，PRD D-74/D-77）；**M5 通过（2027-01-01 收口 hotfix 后由有条件通过改判）**——B2（DEBT-59）/G2（DEBT-60）/P2（DEBT-61）/F4（DEBT-62，D2=A）修复并补回归；`PARSER_VERSION` 1→2；release 重建并刷新 provenance（产品 exe `550B00C3…`/14,866,432B、e2e 测量 `889973F7…`/14,866,944B；NSIS `AD6CAFA3…`/6,969,891B、MSI `9161AE87…`/8,458,240B）；caps-audit 32/32；真机复测 12/12 必需项 + 18/18 检查通过（P2 12/12、B2、B5=13 标签/392 未分类、G2 欢迎页横幅恰好 1 个、5.3 官方夹具标签跟随、5.7=3 处、A4、5.6 前台焦点 3/3）；11.2 安装包/开始菜单快捷方式验收通过（`acceptance11_2=pass`、23 步全 pass）；测试包 2027-01-01 勘误 + A4 夹具修正 + installers 替换；DEBT-59~62/64 关闭、DEBT-63 文档澄清关闭、G3 记为已知限制、DEBT-55 归 M8-A2；NFR-PERF-04 端到端→M9；其余自动测试/历史挂账按 D-45/D-49/D-51/D-52/D-54/D-74/D-75）；**M7 复验通过（附 D-49 release 测量构建口径说明）**——产品 release exe `506B9BD5…`/14863360B 重建并单独审计（5 项 ACL 无 opener、caps-audit 32/32）；7 个 M7 E2E 在与产品同代码提交的 release 测量构建上全部 passed（含 AC-SEC-03 600s 三路 0 外连；发现并修复 WebView2 后台配置/组件更新请求：`--disable-background-networking --disable-component-update`）；`m7-closure-review` 原始清单已补档；DEBT-21 关闭、DEBT-14/57 分派 M8/M9、DEBT-56 关闭；**M8-A1 已启动（2027-01-01，D4/D-86）**：T3 capabilities 收窄为 3 项、DEBT-54 `E_FILE_TOO_LARGE` 已完成；其余 A1 基础项进行中；M9–M10 未开始。**本地全量 20/20 门禁通过**（`perf/m1-m7-closure-gates-2026-12-31.json`；2027-01-01 hotfix：`perf/m5-hotfix-gates-2027-01-01.json`，gitSha `65de061`、dirty=false、tree 与 main 一致）；**CI/Platform Smoke：已通过（PR #195、PR #196、PR #201，均 5/5 checks success）**。P0 全部关闭；P1 均有实现或正式去向；P2：DEBT-14/57 已分派 M8/M9（命令包装层测试床）、DEBT-21 关闭、closure 原始清单归档缺口关闭、release E2E 按 D-49 测量构建口径完成。**2027-01-01 M5 冒烟复测**：89 项 85 通过 / 3 失败（P2 间歇、B2、G2）/ 1 未完整核验（11.2）；新发现 B2 is_leaf、G2 横幅不可达、状态栏完成事件竞态、标签起始边界；DEBT-59~64；M5 当时维持有条件通过（[复测报告](history/M5真机冒烟复测-2027-01-01.md)、PRD D-82）；**2027-01-01 M5 收口 hotfix（D-84，PR #201，main `b06a0f4`）**：B2/G2/P2/F4 修复+回归、`PARSER_VERSION` 1→2、release 重建（产品 exe `550B00C3…`/14,866,432B、e2e 测量 `889973F7…`/14,866,944B；NSIS `AD6CAFA3…`、MSI `9161AE87…`）+ provenance、caps-audit 32/32；真机复测 12/12 必需项 + 18/18 检查通过（P2 12/12、B5=13 标签/392 未分类、G2 欢迎页横幅 1 个、5.3 官方夹具标签跟随、5.7=3 处、A4、5.6 前台焦点 3/3）；11.2 安装包/开始菜单快捷方式验收通过（`acceptance11_2=pass`、23 步全 pass）；**M5 改判通过**；DEBT-59~62/64 关闭、DEBT-63 文档澄清、DEBT-55→M8-A2、G3 已知限制（[M5 收口 hotfix 复测](history/M5收口hotfix复测-2027-01-01.md)、PRD D-85、技术方案 §12.11.1）；**PR #196 已合并（CI/Platform Smoke 5/5；main `eb7b7a1`）**；**M8 开工前待裁定/待办清单见 [M8启动前任务清单](history/M8启动前任务清单-2027-01-01.md)（2027-01-01 记录）**；**D3–D5 已于 2027-01-01 按建议裁定（PRD D-83）；D1、D2 均按推荐 A 裁定（PRD D-84：先 M5 收口 hotfix 再开 M8；F4 全角标点修复）；按业主指示不单独起草《M8 任务拆解与验收清单》；M5 收口 hotfix 已完成（见上）；**2027-01-01 M8-A1 已启动（D4/D-86）**：T3 capabilities 收窄 3 项 + DEBT-54 `E_FILE_TOO_LARGE`（DEBT-54 关闭）；其余 A1 项进行中；证据边界：M5 exe 仅覆盖至 main `e91573f`，不用于 M8-A1；[M8-A1 启动记录](history/M8-A1启动记录-2027-01-01.md)、PRD D-86、技术方案 §12.11.2**。M5/M6 历史收尾记录见 [M5完成报告](history/M5完成报告-2026-12-16.md)、[M6完成报告](history/M6完成报告-2026-12-23.md) 与 PRD 勘误 D-45/D-49/D-50/D-51/D-52/D-53/D-54。 **M8 首批范围已确认（PRD D-81）**：capabilities 收窄 3 项、DEBT-14/57 命令包装层测试床、DEBT-54 `E_FILE_TOO_LARGE`、DEBT-55 三选项、DEBT-53/58 备份清理与 NFR-REL-05 缺口、FR-FILE-27、AC-EDITOR-02/NFR-PERF-07、9 项设置（files+search）、FR-LINK-12、FR-EDITOR-20~24、图谱 RSS 同进程观察。
> 更新说明：本段 2027-01-01 补 M5 冒烟复测，2026-12-31 按第 1 步复验更新；2026-12-30 按第三轮独立复评收口更新；2026-10-11 曾校正“下一步 M3”与“M3 ✅ 完成”的矛盾。历史里程碑记录见下方条目与对应报告。
> M4 收尾对账见 [M4 任务拆解与验收清单](history/M4任务拆解与验收清单-2026-10-07.md) §10；M1~M4 遗留陷阱核查见 [M1-M4 复核台账](history/M1-M4复核台账-2026-10-11.md)。
- M1：[完成报告](history/M1完成报告-2026-10-01.md)、[独立审查与修复](history/独立审查与修复-2026-10-01.md)
- M2：[完成报告](history/M2完成报告-2026-10-05.md)、[独立审查与修复](history/M2独立审查与修复-2026-10-05.md)、[任务拆解与验收清单](history/M2任务拆解与验收清单-2026-10-02.md)、[M1-M2 复核与遗漏登记](history/M1-M2复核与遗漏登记-2026-10-05.md)
- **M6（图谱与附件）✅ 完成**（2026-12-23，D-67 收尾；详见 [M6完成报告](history/M6完成报告-2026-12-23.md)）
- **M5（搜索与标签）✅ 完成**（2026-12-17；DoD 三项达标：NFR-13 编辑 5 篇按 D-49 release+CDP 口径（D-53 优化前）481.6–485.8MB/峰值 491.4–496.2MB < 500MB；D-54 最终见上（release 477.2–482.4/487.9–491.9），PRD 300 按 D-45 红；debug 峰值边界/余量 → DEBT-51；其余证据/顺延/挂账/审查整改见 [M5完成报告](history/M5完成报告-2026-12-16.md)；性能口径 D-49；D-50/D-51/D-52/D-53；DEBT-50/51；真实命令 16 条）
- **M3（解析与索引引擎）✅ 完成**（2026-10-06；余项均有正式去向，**无静默跳过**）：
  - 计划与验收：[任务拆解与验收清单](history/M3任务拆解与验收清单-2026-10-05.md) —— §4 的 **24 行验收逐条给出状态与去向**（✅ 6 / ⚠️ 9 / ⏭️ 8 / ⏳ 1）、§5.4 按批次入账、§5.5 写明性能设施真实位置；
  - 独立审查：[M3独立审查与修复台账](history/M3独立审查与修复台账-2026-10-06.md) —— **独立上下文 subagent 对抗性核查**（1 blocker + 7 major + 9 minor，逐条给证据、处置与去向）；blocker（附录 B 只有 19/25、且准确率分母取自夹具自身）已修复为 **25/25 全有着落 + 清点测试**（对着 PRD 数满 25 条，夹具变少不会再"提高"准确率）；
  - 交付：Markdown 解析器（27 条规则 24 条 + 附录 B 25/25）、jieba 分词 + FTS 查询构造、全量索引引擎（链接裁决 + 标签计数）、`index_rebuild`/`index_cancel` + 4 个 `kp://index/*` 事件、增量索引 + 文件监听 + 4 个 `kp://fs/*` 事件、文件树切索引数据源、前端事件层（`events.ts` + 状态栏真实信号）、门禁收窄（**15b / 10b / 事件名 / 目录阈值 / 脚本硬化**）、存储面遗留（**DEBT-23 / DEBT-24①**）；
  - 关键实测：**DEBT-04 750,890 ms → 1,597–2,066 ms（约 300–470×）**；**AC-REL-03 八表逐字符一致 + 任意 100 查询一致**；**AC-SEARCH-04 端到端 203 ms**（口径 ≤2s）；**AC-FILE-06 10050 文件：根 28 ms / 子目录 1 ms**；
  - 本地门禁现状：**19/19 全绿**（含新增 10b/15b 与门禁 7 依赖审计）；
  - 顺延去向：搜索域 6 命令 + AC-SEARCH-01 与 NFR-PERF 系列 → **M5**；`DEBT-26`（歧义候选未记录）→ **M4**；B-25（远程图片占位，PRD 勘误 **D-24**）→ **M6**；DEBT-24②（Windows ACL）→ **M9**。

最高技术风险环节：**M3（解析器）** 与 **M4（链接改写）**——PRD §9.2 已明确提示，
建议优先建立测试集后再动实现代码。

各里程碑的依赖版本引入时机见技术方案 §3.5.2 的「引入阶段」列。
