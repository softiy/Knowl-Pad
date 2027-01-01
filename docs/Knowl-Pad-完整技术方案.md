# Knowl Pad 完整技术方案

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v6.3 |
| 编写日期 | 2026-09-17（v6.0），2026-09-22（v6.1 修正），2026-09-25（v6.2 开发可用性修订），2026-09-29（v6.3 M0 收尾修订） |
| 文档状态 | 评审修正版（v6.3：M0 收尾修订，含契约同步决策与门禁 17，见 §8.3/§12.2；历史修订见 §12.1/§12.2；应用图标补注见 §12.3；M0 本地核实见附录 D） |
| 配套文档 | 《Knowl-Pad-PRD》v2.3（需求真相源）、《Knowl-Pad-架构图》v2.4 |
| 上游基线 | 《Knowl_Pad_完整技术方案_v5》依赖锁定矩阵与安全审计结论 |
| 架构形态 | 模块化单体（Modular Monolith），**无插件系统** |
| 项目状态 | **2027-01-01 M5 收口 hotfix 完成（D1=A / D2=A，PRD D-84；PRD D-85）**：B2（DEBT-59）/G2（DEBT-60）/P2（DEBT-61）/F4（DEBT-62）修复并补回归；`PARSER_VERSION` 1→2；release 重建并刷新 provenance（产品 exe `550B00C3…`/14,866,432B、e2e 测量 `889973F7…`/14,866,944B；NSIS `AD6CAFA3…`/6,969,891B、MSI `9161AE87…`/8,458,240B；caps-audit 32/32）；受影响项真机复测 12/12 必需项 + 18/18 检查通过；11.2 安装包/开始菜单快捷方式验收通过（`acceptance11_2=pass`、23 步全 pass）；测试包 2027-01-01 勘误 + A4 夹具修正 + installers 替换；**M5 由有条件通过改判通过**（NFR-PERF-04 端到端→M9；DEBT-55→M8-A2）；DEBT-59~62/64 关闭、DEBT-63 文档澄清关闭、G3 已知限制；PR #201 已合并（CI/Platform Smoke 5/5；main `b06a0f4`）；本地 20/20 门禁（`perf/m5-hotfix-gates-2027-01-01.json`）；**M8-A1 已启动（2027-01-01，D4/D-86）**：T3 capabilities 收窄为 3 项、DEBT-54 `E_FILE_TOO_LARGE` 已完成；其余 A1 基础项进行中。历史：**M1–M4、M6、M7 通过（M0 历史完成）**（附正式顺延/挂账；M7 复验通过附 D-49 口径，产品旧 exe `506B9BD5…` 仅 M7 历史证据；DEBT-21 关闭、DEBT-14/57 分派 M8/M9、DEBT-56 关闭）；M8–M10 未开始。详见 [M5 收口 hotfix 复测](M5收口hotfix复测-2027-01-01.md)、§12.11、§13.2、§13.3 |

> **本文档定位**：PRD 定义「做什么」与「验收标准」，本文档定义「怎么做」。凡与 PRD 冲突之处，以 PRD 为准。
>
> **相对 v5 的关系**：v5 的内容实质是「依赖版本锁定矩阵 + 安全漏洞修复清单 + 版本管理与 CI/CD 方案」，**不含任何架构设计、数据设计或核心算法设计**。本文档在完整继承 v5 依赖与安全基线的前提下，补齐从架构到实现的全部技术设计，并修正 v5 中的 7 处技术错误（见 §12）。

---

## 目录

| 章节 | 内容 |
| --- | --- |
| §1 | 架构总览：进程模型、数据流、分层 |
| §2 | 工程结构：目录布局与模块边界落地 |
| §3 | 技术选型：完整依赖矩阵、新增依赖、风险与降级 |
| §4 | 数据架构：数据库设计、连接管理、迁移 |
| §5 | 核心引擎：Markdown 解析、分词、索引、文件监听 |
| §6 | 关键算法：链接改写、路径安全、原子写入 |
| §7 | 前端架构：状态管理、渲染管线、性能 |
| §8 | IPC 实现：类型安全、契约同步 |
| §9 | 安全实现：四层防护的具体落地 |
| §10 | 跨平台实现 |
| §11 | 质量保障：测试、CI/CD、发布、自动更新 |
| §12 | v5 勘误与修正留痕 |
| §13 | 实施路线与技术债 |
| 附录 | A 配置清单、B 性能基准实现、C 风险登记 |

---

## 1. 架构总览

### 1.1 设计出发点

三条硬约束决定了整体架构形态：

| 约束 | 来源 | 架构后果 |
| --- | --- | --- |
| **Markdown 文件是唯一真相源** | PRD P-1 | 必须存在一个「文件 → 索引」的单向派生管线，且索引可随时丢弃重建。数据库不是主存储，因此不需要复杂的 ORM 或数据同步层。 |
| **UI 永不阻塞在 IO 上** | PRD P-3 | 文件 IO、解析、分词、索引、搜索全部下沉 Rust 侧异步执行；前端只发请求、收事件。这排除了「前端用 WASM SQLite 直连」的方案。 |
| **不执行任何第三方代码** | PRD P-4 | 无插件系统 → 无沙箱层、无插件 API、无权限提升防护、无插件市场。威胁模型从可扩展架构的五层收敛为四层，安全设计与测试成本显著下降。 |

### 1.2 进程模型

Tauri 2 应用由两类进程构成：

```
┌──────────────────────────────────────────────────────────────┐
│  Rust 主进程（knowl-pad.exe / Knowl Pad.app）                 │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ 主线程：Tauri 事件循环、窗口管理、IPC 分发               │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────────────┐  │
│  │ tokio 运行时  │ │ 索引工作线程池 │ │ 文件监听线程          │  │
│  │ (异步 IO)    │ │ (解析+分词)   │ │ (notify crate)       │  │
│  └──────────────┘ └──────────────┘ └──────────────────────┘  │
│           │                │                  │              │
│           └────────────────┴──────────────────┘              │
│                            ▼                                 │
│              ┌──────────────────────────┐                    │
│              │ SQLite (rusqlite, WAL)   │                    │
│              │ index.db / global.db     │                    │
│              │ 单写连接 + 多读连接        │                    │
│              └──────────────────────────┘                    │
└───────────────────────▲──────────────────────────────────────┘
                        │ Tauri IPC
                        │ invoke(命令) / event(事件)
                        │ 受 Capabilities 白名单约束
┌───────────────────────┴──────────────────────────────────────┐
│  Webview 进程（系统 WebView：WebView2 / WKWebView / WebKitGTK）│
│                                                              │
│  Vue 3 SPA：文件树 · 编辑器 · 搜索 · 图谱 · 标签 · 设置        │
│  markdown-it 渲染 + DOMPurify 净化                            │
│  Pinia 状态 · vue-router 路由 · cytoscape 图谱                │
└──────────────────────────────────────────────────────────────┘
```

**线程模型要点**

| 线程/池 | 职责 | 约束 |
| --- | --- | --- |
| 主线程 | Tauri 事件循环、窗口、IPC 分发 | **禁止**执行同步耗时 > 16ms 的操作（PRD AC-04；16ms 为单帧预算，> 50ms 即红线 R-08 违规） |
| tokio 异步运行时 | 文件 IO、数据库异步访问、长任务编排 | 多工作线程，IO 密集型任务在此调度 |
| 索引工作线程池 | Markdown 解析 + jieba 分词（CPU 密集） | 默认 `num_cpus - 1`，可配置；**只做纯计算，不写库** |
| DB 写线程 | 索引结果串行写入 SQLite | **单线程独占写连接**，避免 WAL 写锁竞争 |
| 文件监听线程 | `notify` 事件接收与去抖动归并 | 事件归并后经通道投递至索引队列 |

> **关键设计**：解析（CPU 密集、可并行）与写库（IO 密集、需串行）分离。工作线程池并行解析文件产出 `ParsedNote`，通过 `mpsc` 通道投递给单一 DB 写线程批量入库。这既利用了多核，又规避了 SQLite 的写并发限制。
>
> **实现注记（2026-12-16）**：M3 落地时实际为单线程串行；2026-12-16 起在 **Force 全量索引**中按上述模型实现（并行准备 + 流水线 + 单写线程；见 §5.3.2 实现注记）。SkipUnchanged / 增量路径仍为串行（避免为未变文件做解析）。

### 1.3 端到端数据流

#### 1.3.1 打开 Vault（冷启动关键路径）

```
用户选择目录
   │
   ▼
[vault_open] ──► 路径合法性与可访问性校验
   │
   ▼
创建/打开 .knowlpad/index.db ──► PRAGMA 初始化（WAL、synchronous、foreign_keys）
   │
   ▼
计算当前索引签名（schema版本 + 解析器版本 + 分词器版本&词典哈希 + Vault绝对路径）
   │
   ├─ 签名匹配 ──► 读取 meta，进入增量模式
   │                  │
   │                  ▼
   │            启动文件监听 ──► 扫描 mtime 差异 ──► 仅处理变更文件
   │
   └─ 签名不匹配 / 无索引 ──► 全量重建
                              │
                              ▼
                        walkdir 遍历（跳过 .knowlpad/、.obsidian/、隐藏文件）
                              │
                              ▼
                        文件清单入索引队列 ──► 工作线程池并行解析+分词
                              │                        │
                              │                        ▼
                              │                  mpsc → DB写线程
                              │                        │
                              │                        ▼
                              │                  批量事务提交（200文件/批）
                              │                        │
                              ▼                        ▼
                        kp://index/progress ◄──── 节流 ≥100ms
                              │
                              ▼
                        链接解析器：裁决全部 link 的 resolved/dangling/ambiguous
                              │
                              ▼
                        写入 index_signature ──► kp://index/completed
```

**性能关键点**

| 环节 | 优化手段 |
| --- | --- |
| 目录遍历 | `walkdir` 流式遍历，不一次性载入全部路径；遍历时即过滤忽略目录 |
| 文件读取 | 并行读取（线程池），单文件超 5MB 跳过并警告（SEC-11） |
| 解析 | 纯函数、无锁、可并行；frontmatter 用零拷贝切片解析 |
| 分词 | jieba 实例**线程本地复用**（初始化开销大，禁止每文件新建） |
| 写库 | 单写线程 + 批量事务；`INSERT` 用预编译语句复用 |
| 链接裁决 | 全部文件入库后**统一**执行（需全局 stem 视图），用一次 SQL JOIN 完成而非逐链接查询 |
| 进度上报 | 节流 ≥ 100ms（EVT-02），避免事件风暴淹没前端 |

#### 1.3.2 编辑保存（热路径）

```
用户输入 ──► 编辑器内存状态更新（同步，< 16ms）
   │
   ▼ 防抖 1000ms（可配置）
[note_write] { rel_path, content, base_mtime }
   │
   ▼
Rust: base_mtime 与磁盘 mtime 比对
   ├─ 不一致 ──► 返回 E_FILE_EXISTS/冲突 ──► 前端弹出三选项（FR-EDITOR-34）
   └─ 一致 ──► 原子写入协议（§6.3）
                 │
                 ▼
              写临时文件 → fsync → rename → fsync 父目录
                 │
                 ▼
              入增量索引队列（单文件重解析）
                 │
                 ▼
              emit kp://note/updated { rel_path }
                 │
                 ▼
前端刷新反链面板、标签面板（局部失效，不全量刷新）
```

> **实际实现（2026-12-30 复评 I-7 / PRD D-76）**：`note_write` 当前**不 emit** `kp://note/updated`；前端靠命令返回与 `kp://fs/*`/`kp://index/completed` 刷新。上图 `emit` 为目标契约；是否补发或正式改写数据流 → **M8** 复评。

#### 1.3.3 重命名 + 链接改写（最高风险路径）

```
[file_rename] { from: "A.md", to: "B.md" }
   │
   ▼
1. 前置校验：目标合法性、重名检测、from 存在性
   │
   ▼
2. [link_rewrite_preview] { from_ref: "A", to_ref: "B" }
   │     └─► SQL: 查找全部指向 A 的 link 记录
   │     └─► 读取各源文件，定位精确的 [[...]] 文本区间（复用解析器的 line/col）
   │     └─► 排除代码块/行内代码内的匹配（MD-WL-05）
   │     └─► 返回 { preview_id, 文件数 N, 处数 M, 逐文件明细 }
   │
   ▼
3. 前端展示「将修改 N 个文件中的 M 处链接」──► 用户确认
   │
   ▼
4. [link_rewrite_apply] { preview_id, rename? }
   │     └─► a. 备份全部 N 个文件至 .knowlpad/backup/<ts>/
   │     │      备份失败 ──► 返回 E_BACKUP_FAILED，操作中止（SEC-12）
   │     └─► b. 【先】执行文件重命名（原子 rename）
   │     │      失败 ──► 未改写任何链接，直接中止（避免"链接指新名、文件仍旧名"）
   │     └─► c. 事务内逐个原子改写（仅替换 [[...]] 内的目标引用子串）
   │     │      任一失败 ──► 回滚全部已改文件 **并撤销 rename** ──► E_REWRITE_FAILED
   │     └─► d. 增量重算受影响的链接状态
   │     └─► emit kp://link/changed { affected_files }
   │
   ▼
5. 前端刷新文件树、编辑器标签（跟随新路径，FR-FILE-28）、反链面板
```

> **实际实现（2026-12-30 复评 I-7 / PRD D-76）**：链接改写当前**不 emit** `kp://link/changed`；前端靠 `link_rewrite_apply` 返回值与 `kp://index/completed` 刷新。上图 `emit` 为目标契约；补发/勘误 → **M8** 复评。

**为什么这个流程不能简化**：链接改写是本产品唯一会**批量修改用户既有文件**的操作。一旦出错，损坏的是用户多年积累的知识网络，且难以人工修复。因此 PRD 将「备份 + 预览 + 全有或全无 + 回滚」定为 P0 红线（P-2、SEC-12），本方案在实现层严格对应。

**为什么 rename 要放在改写之前**：若先改写全部链接、再改名，改名一旦失败（目标被占用、权限不足），磁盘上就留下「300 处链接全部指向 B、文件却仍叫 A」的大规模悬空链接，而失败路径并不会触发回滚——因为回滚只在改写阶段触发。把 rename 前置后，rename 失败时磁盘零改动，rename 成功后才进入可回滚的改写阶段，消除了该中间态。

### 1.4 分层与依赖方向

```
┌─────────────────────────────────────────────────┐
│ 前端 Vue 3                                       │
│  app（装配） → features（业务） → core（内核）     │
│         依赖方向：单向向下，禁止反向               │
└──────────────────┬──────────────────────────────┘
                   │ core/ipc（唯一出口）
┌──────────────────┴──────────────────────────────┐
│ Rust                                             │
│  commands（薄壳） → domain（业务） → storage（存储）│
│                        ↓                         │
│                   platform（平台适配）            │
│         依赖方向：单向，禁止循环（RS-05）          │
└─────────────────────────────────────────────────┘
```

**分层价值**：`domain/` 不依赖 Tauri 类型（RS-02），因此可脱离桌面环境做纯单元测试——这对解析器、链接改写器这类正确性关键的纯逻辑模块至关重要。`storage/` 独占 SQL（RS-03），使数据库 schema 变更的影响面收敛在单一层。

---

## 2. 工程结构

### 2.1 仓库布局

```
knowl-pad/
├── package.json                  # 前端依赖与脚本
├── pnpm-lock.yaml                # 提交入库（SEC-06）
├── .nvmrc                        # 24.19.0
├── tsconfig.json                 # TS 6.0 配置（§3.3）
├── tsconfig.node.json
├── vite.config.ts                # Vite 8 配置（§3.4）
├── tailwind.config.ts
├── components.json               # shadcn-vue 配置
├── index.html
├── assets/
│   └── brand/                    # 应用图标：SVG 设计源 + 1024 导出 + 预览（§10.4）
├── README.md                     # 项目说明（指针型，不复制版本矩阵）
├── LICENSE-MIT / LICENSE-APACHE  # MIT OR Apache-2.0 双许可（与两个 crate 的 license 字段一致）
├── .github/
│   └── workflows/
│       ├── ci.yml                # 17 项门禁（§11.4）
│       ├── platform-smoke.yml    # 三平台窗口启动冒烟（§10）
│       └── release.yml           # 多平台构建 + 发布 + Gitee 同步（§11.5）
├── .gitee/
│   └── README.md                 # Gitee Go 已迁移说明（DEBT-06）
├── src/                          # 前端源码（§2.2）
├── src-tauri/                    # Rust 后端（§2.3）
├── tests/                        # 跨端集成与 E2E
│   ├── unit/                     #   vitest 前端单测（含 setup.ts：mock __TAURI_INTERNALS__）
│   ├── e2e/                      #   tauri-driver + WebDriverIO
│   ├── security/                 #   AC-SEC 自动化用例
│   ├── reliability/              #   AC-REL 故障注入
│   ├── perf/                     #   性能基准
│   └── fixtures/
│       ├── standard-vault/       #   标准库 3000 篇（生成脚本产出）
│       ├── large-vault/          #   大库 20000 篇
│       ├── stress-vault/         #   压力库 100000 篇
│       └── syntax-compat/        #   附录 B 扩展语法解析测试集（结构化断言夹具）
├── scripts/
│   ├── gen-fixture-vault.mjs          # 基准数据集生成（三档夹具，附录 B）
│   ├── gen-icons.mjs                  # 应用图标生成（§10.4；tauri icon，非门禁）
│   ├── verify-ipc-contract.mjs        # 前后端类型契约校验（§8.3）
│   ├── bump-version.mjs               # 版本号四处同步（§11.3）
│   ├── verify-build-integrity.mjs     # Vite 8 chunk 完整性校验（§3.4.2，门禁 9）
│   ├── compare-build-manifests.mjs    # 三次构建产物一致性比对（门禁 9）
│   ├── check-path-encapsulation.sh    # 前端禁止直接路径操作的 lint 补充（SEC PATH-02）
│   └── check-naming.sh                # 命名一致性检查（PRD §0.2，门禁 13）
└── docs/
    ├── Knowl-Pad-PRD.md
    ├── Knowl-Pad-完整技术方案.md
    ├── Knowl-Pad-架构图.html
    └── AGENTS.md                 # AI 编程工具指令入口（§13.4）
```

> **脚本清单说明**：其余 7 个脚本（不含 `gen-icons.mjs`）与 §11.4 CI 配置中引用的脚本**一一对应**，无遗漏；`gen-icons.mjs` 是应用图标资产生成脚本（§10.4），不参与门禁。`check-path-encapsulation.sh` 与 `check-naming.sh` 为 shell 脚本（纯文本扫描，无需 Node 依赖），其余为 `.mjs`（ESM Node 脚本）。

### 2.2 前端结构（对应 PRD FE-01~05）

```
src/
├── main.ts                       # 应用入口
├── app/
│   ├── router/                   # 路由定义与守卫（PRD §7.3）
│   ├── stores/                   # 跨 feature 的全局 store 注册
│   ├── layout/                   # 三栏布局容器、标题栏、状态栏
│   └── bootstrap.ts              # 启动流程编排（Vault 恢复、偏好加载）
├── core/
│   ├── ipc/
│   │   ├── client.ts             #   invoke/event 的类型安全封装
│   │   ├── commands.ts           #   71 个 Command 的强类型定义（自动生成，§8.3）
│   │   ├── events.ts             #   15 个事件的载荷类型
│   │   └── errors.ts             #   KpError 与错误码常量
│   ├── markdown/
│   │   ├── renderer.ts           #   markdown-it 实例与插件链
│   │   ├── sanitize.ts           #   DOMPurify 封装（SEC-01）
│   │   └── highlight.ts          #   代码高亮（纯文本→span，无执行路径）
│   ├── theme/                    #   CSS 变量、深浅主题、缩放
│   ├── shortcut/                 #   快捷键注册中心（平台映射，NFR-PLAT-07）
│   ├── logger/                   #   前端日志（转发至 Rust 统一落盘）
│   └── utils/                    #   纯函数（无副作用、无状态）
├── features/
│   ├── vault/        { components/ composables/ stores/ types.ts index.ts }
│   ├── file-tree/    …
│   ├── editor/       …           #   含 md-editor-v3 与 CodeMirror 双内核适配层
│   ├── link/         …
│   ├── search/       …
│   ├── graph/        …
│   ├── tag/          …
│   ├── attachment/   …
│   ├── palette/      …
│   ├── trash/        …
│   ├── settings/     …
│   └── update/       …
└── shared/
    ├── components/               # shadcn-vue 封装的通用组件
    └── types/                    # 跨 feature 共享类型
```

**编辑器双内核适配**：为支持 PRD §4.3 的分阶段策略（MVP 用 `md-editor-v3`，正式版换 CodeMirror 6），`features/editor/` 内定义统一接口：

```typescript
// features/editor/types.ts
interface KpEditorAdapter {
  mount(el: HTMLElement, opts: EditorOptions): void;
  getValue(): string;
  setValue(content: string): void;
  on(event: 'change' | 'cursor' | 'save', handler: (...args: unknown[]) => void): void;
  insertLink(target: string, alias?: string): void;
  triggerSuggest(kind: 'link' | 'tag' | 'heading'): void;
  find(query: string, opts: FindOptions): InFileMatch[];
  replace(matches: InFileMatch[], replacement: string): ReplaceResult;
  destroy(): void;
}
```

MVP 阶段实现 `MdEditorV3Adapter`，M8 阶段实现 `CodeMirror6Adapter`。其余模块只依赖 `KpEditorAdapter` 接口，内核替换不外溢。

### 2.3 Rust 结构（对应 PRD RS-01~06）

```
src-tauri/
├── Cargo.toml                    # §3.5
├── Cargo.lock                    # 提交入库（SEC-06）
├── tauri.conf.json               # §9.5 CSP、Capabilities、updater
├── capabilities/
│   └── default.json              # 最小权限白名单（SEC-05）
├── icons/                        # 桌面端图标产物（§10.4；设计源在 assets/brand/）
└── src/
    ├── main.rs                   # 入口：Builder 装配、Command 注册
    ├── lib.rs
    ├── state.rs                  # AppState（Vault 句柄、DB 池、队列、取消令牌）
    ├── error.rs                  # AppError 枚举 + 错误码映射（PRD §5.2）
    ├── commands/                 # 薄壳层（RS-01：≤30 行，无业务逻辑）
    │   ├── mod.rs
    │   ├── vault.rs   note.rs    file.rs    search.rs
    │   ├── graph.rs   tag.rs     attach.rs  trash.rs
    │   └── settings.rs update.rs index.rs   rewrite.rs
    ├── domain/                   # 业务逻辑（可脱离 Tauri 单测，RS-02）
    │   ├── vault.rs              #   生命周期、路径解析
    │   ├── path_guard.rs         #   路径安全校验（SEC-02，§6.2）
    │   ├── note_io.rs            #   读写、原子写入、备份
    │   ├── fs_ops.rs             #   CRUD、重命名、移动、删除
    │   ├── md_parse/             #   Markdown 解析器（§5.1）
    │   │   ├── mod.rs            #     ParsedNote 与入口
    │   │   ├── frontmatter.rs
    │   │   ├── wikilink.rs
    │   │   ├── tag.rs
    │   │   ├── heading.rs
    │   │   ├── block_id.rs
    │   │   └── code_fence.rs     #     代码块/行内代码区间识别（供排除用）
    │   ├── tokenize.rs           #   jieba-rs 封装（§5.2）
    │   ├── index_engine/         #   索引引擎（§5.3）
    │   │   ├── mod.rs            #     编排：全量/增量
    │   │   ├── queue.rs          #     任务队列与去重
    │   │   ├── worker.rs         #     工作线程池
    │   │   ├── writer.rs         #     单写线程 + 批量事务
    │   │   ├── link_resolve.rs   #     链接裁决（全局 stem 视图）
    │   │   └── signature.rs      #     索引签名
    │   ├── search.rs             #   FTS5 查询构造、bm25 排序、snippet
    │   ├── graph.rs              #   图谱构建、N 跳裁剪、降级判定
    │   ├── tag.rs                #   规范化、层级、计数维护
    │   ├── rewrite.rs            #   链接/标签批量改写（§6.1，最高风险模块）
    │   ├── trash.rs              #   软删除、恢复、过期
    │   └── watcher.rs            #   文件监听、去抖动归并（§5.4）
    ├── storage/                  # 存储层（SQL 唯一所在地，RS-03）
    │   ├── db.rs                 #   连接管理、PRAGMA、事务辅助
    │   ├── global_db.rs          #   全局库 schema + 迁移 + DAO
    │   ├── index_db.rs           #   索引库 schema + DAO
    │   └── dao/                  #   按实体拆分的 DAO（file/link/tag/heading/...）
    └── platform/                 # 平台差异（NFR-PLAT-15）
        ├── mod.rs
        ├── path.rs               #   分隔符、长路径、大小写
        ├── fs_atomic.rs          #   rename 语义差异（§6.3）
        ├── perms.rs              #   .knowlpad 目录权限（SEC-15）
        └── menu.rs               #   macOS 原生菜单
```

### 2.4 AppState 设计

```rust
pub struct AppState {
    /// 当前打开的 Vault（None 表示未打开）。
    /// ⚠️ 必须是**异步锁**：Command 中会 `.read().await`（见 §8.1）；
    ///    且禁止在持有该锁期间执行文件 IO 或再发起 IPC（避免在 .await 中持锁跨调用）。
    pub vault: tokio::sync::RwLock<Option<VaultHandle>>,
    /// 全局库连接（单写连接 + 读连接池）
    pub global_db: DbPool,
    /// 索引任务队列发送端
    pub index_tx: mpsc::Sender<IndexTask>,
    /// 长任务取消令牌注册表（operation_id → token）
    pub cancellations: DashMap<Uuid, CancellationToken>,
    /// 改写预览缓存（preview_id → 预览明细，TTL 10 分钟）
    pub previews: DashMap<Uuid, RewritePreview>,
    /// jieba 分词器（内部 Arc，线程安全复用）
    pub jieba: Arc<Jieba>,
    /// 应用配置目录
    pub config_dir: PathBuf,
}

pub struct VaultHandle {
    pub id: i64,
    pub root: PathBuf,               // 规范化后的绝对路径（路径校验基准）
    pub canonical_root: PathBuf,     // 解析符号链接后的真实路径（SEC-02）
    pub index_db: DbPool,
    pub watcher: Option<RecommendedWatcher>,
    pub signature: IndexSignature,
}
```

**设计要点**

| 要点 | 理由 |
| --- | --- |
| `vault` 用 `RwLock<Option<..>>` | 支持运行时切换 Vault；读多写少 |
| 同时保存 `root` 与 `canonical_root` | 路径校验必须用 canonical 形式，否则符号链接可逃逸（SEC-02 / T-04） |
| `cancellations` 注册表 | 满足 NFR-REL-10（长任务可取消）；`operation_id` 由前端持有 |
| `previews` 带 TTL | 预览与执行分离（两步式改写），TTL 防止内存泄漏；执行时校验 preview 未过期 |
| `jieba` 全局单例 | 分词器初始化含词典加载（数十 MB），**禁止**每文件新建 |

---

## 3. 技术选型

### 3.1 选型原则

| 原则 | 说明 |
| --- | --- |
| **继承 v5 基线** | v5 的依赖矩阵已经过一轮安全审计与漏洞修复对比（v2→v5 的演进即为安全更新过程），本文档不重复评估已锁定项，仅继承并补充风险预案 |
| **不臆造版本号** | v5 未涵盖的新增依赖（分词、文件监听、哈希等）**不编造精确版本号**，仅给出主版本约束并标注「开发前需核实当前稳定版」。理由：编造版本号会导致 `Cargo.toml` 无法解析或引入不存在/有漏洞的版本 |
| **优先纯 Rust / 无原生依赖** | 降低三平台交叉编译复杂度（如选择 `rusqlite` 的 `bundled` feature 避免依赖系统 SQLite） |
| **停更包一律替换** | v5 已确立此规则（`vuedraggable` → `vue-draggable-next`），本文档延续 |

### 3.2 前端依赖矩阵（继承 v5）

#### 3.2.1 运行环境与构建

| 依赖 | 锁定版本 | 用途 | 风险 |
| --- | --- | --- | --- |
| Node.js | `v24.19.0` | 运行时（LTS 支持至 2028-04） | ⚪ 无 |
| pnpm | `12.4.1` | 包管理（Rust 重写版，兼容 pnpm 11 命令与 lockfile 格式） | 🟡 主版本，需验证 CI 缓存键 |
| TypeScript | `6.0.3` | 类型系统 | 🟡 **刻意停留在 6.x**：npm `latest` 已是 `7.0.2`（Go 重写版 tsgo），见下方「TS 版本决策」 |
| Vite | `^8.3.7`（2026-12-17 安全补丁；8.x 范围，见 §12.5） | 构建（Rolldown + Oxc + Lightning CSS） | 🟡 **已决策不回退**（2026-09-21）：保留 8.x，回归风险改为「必须规避」而非「可回退」，见 §3.4.3 |
| `@vitejs/plugin-vue` | `^6.0.9` | Vue SFC 编译（Vite 8 要求 6.0+） | ⚪ 已核实 |
| `vue-tsc` | `^3.3.11` | 类型检查（3.0+ 才完整支持 TS 6） | ⚪ 已核实 |

> **TS 版本决策（2026-09-21）**：`typescript` 的 npm `latest` tag 已指向 **7.0.2**（Go 重写版）。本项目**刻意不跟进**，保持 `~6.0.3`，理由：
> ① TS 7 是 Go 实现的全新编译器，与 6.x 的 API/插件生态（`vue-tsc`、`typescript-eslint`、`@vue/language-core`）兼容性需重新验证；
> ② 本项目尚未开始开发，无理由在 M0 同时承担「Vite 8 回归 + TS 7 编译器换代」两项高风险变更；
> ③ `~6.0.3` 的范围写法**天然阻断**自动升到 7.x（`~` 只允许 patch），配合 `--frozen-lockfile` 可确保 CI 不会意外拉取 TS 7。
> **重新评估时点**：TS 7 生态成熟且 `vue-tsc` 明确支持后，作为独立决策项评估，不与功能开发混排。届时需同步更新 §3.3 的 tsconfig 与 `ignoreDeprecations` 设置。

#### 3.2.2 前端核心

| 依赖 | 锁定版本 | 用途 | 备注 |
| --- | --- | --- | --- |
| `vue` | `^3.5.43` | UI 框架 | 2026-09-21 跟进上游（3.5.42→3.5.43，patch） |
| `pinia` | `^4.0.3` | 状态管理 | **仅支持 ESM**；项目本身即 ESM，无影响 |
| `vue-router` | `^5.3.1` | 路由 | 2026-09-21 跟进上游（5.2.0→5.3.1，minor）；整合文件式路由，官方声明无破坏性变更 |
| `@tauri-apps/api` | `^2.11.1` | IPC 客户端 | — |
| `@tauri-apps/cli` | `^2.11.5` | 构建工具（devDep） | 2026-09-21 跟进（2.11.4→2.11.5）；与 Rust crate 版本体系独立，无需一致 |
| `@vue/devtools-api` | `^8.2.1` | 开发调试 | 仅 dev；由 `8.x` 范围写法收敛为具体版本 |

#### 3.2.3 UI 与样式

| 依赖 | 锁定版本 | 用途 | 备注 |
| --- | --- | --- | --- |
| `tailwindcss` | `4.3.3` | 原子化 CSS | 支持 `--watch --poll` |
| `shadcn-vue` | `2.8.2` | 组件库（基于 Reka UI） | 组件**复制入仓**而非依赖，便于定制 |
| `lucide-vue-next` | `1.0.0` | 图标 | 主版本；按需 tree-shaking 引入 |
| `reka-ui` | 随 shadcn-vue | 无样式组件底座 | 由 shadcn-vue 引入 |

#### 3.2.4 编辑器与渲染

| 依赖 | 锁定版本 | 用途 | 备注 |
| --- | --- | --- | --- |
| `md-editor-v3` | `^6.5.6` | MVP 阶段编辑器 | M2 使用，M8 被替换。⚠️ **刻意不升到 7.0.0**：上游已发布 major 版（2026-09-21 核实 latest = 7.0.0），但该包在 M8 即被 CodeMirror 6 整体替换，为将废弃的临时方案做 breaking 升级投入产出比过低。`^6.5.6` 的范围天然阻断升到 7.x |
| **CodeMirror 6**（M8 引入） | 见下方子包清单 | 正式版编辑器内核 | ✅ **2026-09-21 已锁定各子包版本**（原为「各子包最新，开发前核实」） |
| `markdown-it` | `^15.0.3` | Markdown → HTML | 🔴 安全版：修复 linkify DoS、smartquotes 二次复杂度 |
| `dompurify` | `^3.5.1` | HTML 净化 | 🔴 安全版：修复 `setConfig()` 绕过 clone-guard 的 XSS；2026-09-21 跟进上游（3.4.12→3.4.17）；2026-12-15 `895bc11` 再升至 3.5.1（patch，安全库建议及时跟进） |
| 代码高亮 | **两阶段，均不引入第三方高亮库** | 代码块着色 | 详见下方「代码高亮方案」 |

##### CodeMirror 6 子包清单（M8 引入，2026-09-21 核实 latest）

| 包 | 版本 | 用途 | 是否高亮必需 |
| --- | --- | --- | --- |
| `codemirror` | `^6.0.2` | meta 包，含 `basicSetup` | 可选（手动组装时不需要） |
| `@codemirror/state` | `^6.7.5` | `EditorState` | 必需（编辑器基础） |
| `@codemirror/view` | `^6.43.12` | `EditorView`；`syntaxHighlighting()` 返回的 `ViewPlugin` 需由此挂载 | ✅ **高亮必需** |
| `@codemirror/language` | `^6.12.4` | **导出 `syntaxHighlighting()` 与 `HighlightStyle.define()`** | ✅ **高亮必需** |
| `@codemirror/commands` | `^6.11.1` | 编辑命令与快捷键 | 编辑器需要，高亮不需要 |
| `@codemirror/search` | `^6.7.2` | 查找替换（FR-EDITOR-09） | 编辑器需要，高亮不需要 |
| `@codemirror/autocomplete` | `^6.20.3` | `[[` 链接补全、`#` 标签补全 | 编辑器需要，高亮不需要 |
| `@codemirror/lang-markdown` | `^6.5.2` | Markdown 语言支持（含 wikilink/tag 扩展语法的挂载点） | ✅ 必需 |
| `@codemirror/lang-javascript` | `^6.2.5` | 代码块内 JS/TS 高亮 | ✅ 阅读态需要 |
| `@lezer/highlight` | `^1.2.3` | **导出 `tags`、`classHighlighter`、`highlightCode()`、`highlightTree()`** | ✅ **高亮必需** |
| `@lezer/markdown` | `^1.7.2` | Markdown 的 Lezer 语法树 | ✅ 必需 |
| `@lezer/javascript` | `^1.5.5` | 阅读态 JS 代码块解析 | 阅读态需要。⚠️ 导出名为 `parser`（`LRParser` 实例），**不是** `javascript` |
| `@codemirror/legacy-modes` | `^6.5.4` | 约 100 种语言的移植 mode（sql/shell/ruby/toml/powershell/lua/perl/swift/clike 等） | 🟡 **待 M8 spike 验证可用性**（`DEBT-09`）：其导出为 StreamParser，能否供 `highlightCode()` 使用未验证。按 `./mode/<lang>` 子路径导出，可 tree-shake |
| `@codemirror/lang-sql` | `^6.10.0` | SQL 语言支持（`@lezer/sql` **不存在**，SQL grammar 在此包内） | 若需 SQL 高亮则必需；已核实真实存在 |
| `@lezer/python`、`@lezer/css`、`@lezer/html`、`@lezer/json`、`@lezer/xml`、`@lezer/rust`、`@lezer/go`、`@lezer/java`、`@lezer/cpp`、`@lezer/php`、`@lezer/yaml` 等 | **M8 前逐个核实** | 阅读态其他语言代码块解析 | 官方 `@lezer/*` 约 14 种（已核实 `rust` 1.0.3、`yaml` 1.0.4 活跃）；**`@lezer/sql`、`@lezer/bash` 不存在**。按支持的语言清单引入，不支持的语言不引入 |

> **易错点（已核实）**：`HighlightStyle`、`defaultHighlightStyle`、`syntaxHighlighting()` 三个符号**属于 `@codemirror/language`**，不在 `@lezer/highlight` 中；后者提供的是 `tags`、`styleTags`、`classHighlighter`、`tagHighlighter`、`highlightTree()`、`highlightCode()`、`getStyleTags()`。M8 实现时按此对应关系 import，勿混淆。
>
> 各 `@lezer/<语言>` parser 包为独立发布、版本号互不相同（如 javascript 1.5.5、python 1.1.19），**M8 启动前需逐个核实**当前 latest 后锁定；本项目不支持的语言**不引入**其 parser，以控制包体与攻击面。

##### 代码高亮方案（两阶段，统一由 CodeMirror 6 / Lezer 体系承担）

> **决策日期 2026-09-21**：M8 替换为 CodeMirror 6 后，**全部代码高亮统一使用 CodeMirror 6 原生方案**，不引入 `shiki`、`highlight.js` 等任何第三方独立高亮库。此前 §3.2.4 标注的「M8 需单独选型（倾向 shiki）」作废。

| 阶段 | 高亮路径 | 实现 |
| --- | --- | --- |
| **MVP（M2~M7）** | `md-editor-v3` **内置** highlight.js 集成 | 开箱即用，仅需 `codeTheme` 属性选主题（如 `github`）；**不在 `dependencies` 中单独声明高亮库**，随 `md-editor-v3` 一同引入、M8 一并移除 |
| **正式版（M8+）·编辑态** | CodeMirror 6 原生 | `syntaxHighlighting(HighlightStyle.define(...))` 作为 `EditorView` extension；`@lezer/highlight` 的 `tags` 提供语义标签，`@codemirror/lang-markdown` 提供 Markdown 语法树 |
| **正式版（M8+）·阅读态** | **Lezer 独立高亮 API**（关键） | `@lezer/highlight` 的 **`highlightCode()`** |

**阅读态是必须单独说明的关键点**：阅读态的渲染管线是 `markdown-it` → HTML 字符串 → DOMPurify → 插入 DOM（§7.2），**完全不经过 CodeMirror 编辑器实例**，因此 `syntaxHighlighting()` extension 在此**不生效**。解决方式是使用 `@lezer/highlight` 提供的、可脱离 `EditorView` 独立调用的函数：

```typescript
// core/markdown/highlight.ts —— 阅读态代码块高亮（M8+）
import { highlightCode, classHighlighter } from '@lezer/highlight';
import type { LRParser } from '@lezer/common';

// ⚠️ 导入名易错点（已核实 2026-09-21）：`@lezer/*` 语言包导出的是名为 `parser`
// 的 LRParser 实例，**不是**以语言名命名的变量。
// 正确：import { parser } from '@lezer/javascript'
// 错误：import { javascript } from '@lezer/javascript'  ← 该导出不存在，无法编译
import { parser as jsParser } from '@lezer/javascript';
import { parser as pyParser } from '@lezer/python';

/// 超过此行数的代码块跳过高亮（见 HL-07：highlightCode 是同步函数，会阻塞主线程）
const HIGHLIGHT_LINE_LIMIT = 2000;

/// parser 模块级单例复用（HL-04）。键为小写规范化后的 info string。
const PARSERS: ReadonlyMap<string, LRParser> = new Map([
  ['javascript', jsParser], ['js', jsParser], ['jsx', jsParser],
  // ⚠️ TS/TSX 没有官方 Lezer grammar：不得映射到 jsParser（会错误高亮类型语法），
  //    按 HL-03 降级为纯文本；是否引入 TS grammar 见 DEBT-09。
  // ['typescript', jsParser], ['ts', jsParser], ['tsx', jsParser],
  ['python', pyParser], ['py', pyParser],
  // 其余语言按需注册，见下方「语言覆盖」表
]);

/**
 * 将代码文本转为带 class 的 span 片段（纯文本 → HTML，无执行路径，满足 FR-EDITOR-44）。
 * 输出随后仍须经 sanitizeHtml() 净化（§9.3），不得跳过。
 */
export function highlightCodeBlock(code: string, lang: string): string {
  const parser = PARSERS.get(lang.trim().toLowerCase());
  // HL-03：未支持的语言降级为纯文本转义，不报错、不破版
  if (!parser) return escapeHtml(code);
  // HL-07：超大代码块跳过解析，避免同步高亮长时间阻塞主线程
  if (countLines(code) > HIGHLIGHT_LINE_LIMIT) return escapeHtml(code);

  const tree = parser.parse(code);
  const parts: string[] = [];
  // highlightCode(code, tree, highlighter, putText, putBreak, from?, to?)
  highlightCode(
    code,
    tree,
    classHighlighter,   // 输出 `tok-keyword` / `tok-comment` / `tok-string` 等可读类名（非混淆名）
    (text, classes) => {
      // HL-02：转义必须发生在包裹 span 之前
      parts.push(classes ? `<span class="${classes}">${escapeHtml(text)}</span>` : escapeHtml(text));
    },
    () => parts.push('\n'),
  );
  return parts.join('');
}
```

**与 markdown-it 的集成方式**：覆盖 `md.renderer.rules.fence`，在其中调用 `highlightCodeBlock(token.content, token.info)`。要点：

- `token.info` 是 fence 的 info string（` ```rust ` 中的 `rust`），**可能含额外参数**，须 `trim().split(/\s+/)[0]` 取首段
- **inline 代码（单反引号）不做语法高亮**：内容过短无法可靠判定语言，主流实现（含 markdown-it 生态）亦默认关闭
- 未知语言 fallback 为 `<pre><code>` 纯文本，**不做**语言自动探测（探测有误判风险且增加开销）

> **M5 已先落地（2026-10-21，DEBT-18 处置；仍在 ED-06 的约束内）**：M8 的 Lezer 方案尚未引入（`@lezer/*` 是 M8 依赖），
> 渲染态先由**纯自研的线性扫描**兜住 —— `core/markdown/{highlight,highlightLangs,highlightCode,highlightMarkdown,escapeHtml}.ts`，
> 零第三方高亮库，走的就是上文这条「覆盖 `md.renderer.rules.fence` → `highlightCodeBlock(content, info)`」的集成方式。
> class 用仓库既有前缀 **`kp-hl-*`**（`kp-hl-keyword`/`string`/`comment`/`number`/`literal`/`var`/`heading`/`quote`/`list`/`code`/`link`/`url`/`strong`/`em`），
> 与上面示例里 `@lezer/highlight` 的 `classHighlighter`（输出 `tok-*`）是**两套口径**：M8 换 Lezer 时把 tag 映射到这套 class（或整体替换 CSS）即可，
> `HL-01`~`HL-07` 的约束不变。语言先只覆盖 **js/ts、rust、json、bash、markdown**（理由见 `highlightLangs.ts` 的模块注释：按本产品实际会出现的五类取最小集），
> 其余按 `HL-03` 降级为纯文本。

**DOMPurify 兼容性（已核实）**：`<span>` 标签与 `class` 属性均在 DOMPurify **默认白名单内**，无需为本方案额外放宽配置——§9.3 现有配置即可放行高亮结果，同时仍拦截 `script`/`iframe`/`on*`。⚠️ 但 §9.3 的 `FORBID_TAGS` **必须**保留 `style`：若高亮改为输出内联 `style=""` 属性或注入 `<style>` 块，会绕过 `class`-based 的主题隔离，形成 CSS 注入面（`DEBT-02`）。**本方案坚持只用 `class`，不用内联样式**。

##### 语言覆盖（2026-09-21 核实，这是本方案的主要权衡点）

CodeMirror 体系的语言支持分三层，覆盖面差异很大：

| 层 | 包 | 语言数 | 语法精度 | 说明 |
| --- | --- | --- | --- | --- |
| ① Lezer 原生 grammar | `@lezer/*` | **约 14 种** | 最高（真实语法树） | javascript、python、css、html、json、xml、rust、go、java、cpp、php、sass、markdown、yaml。**已核实 `@lezer/rust` 1.0.3、`@lezer/yaml` 1.0.4 真实存在且活跃**；**`@lezer/sql`、`@lezer/bash` 确认不存在（npm 404）** |
| ② CodeMirror 官方语言包 | `@codemirror/lang-*` | 十余种 | 高 | 部分语言只在 `@codemirror/lang-*` 中提供 grammar 而无独立 `@lezer/*` 包，例如 **`@codemirror/lang-sql` 6.10.0 已核实存在**（内置 SQL grammar）。SQL 可高亮，但需从此包取 parser |
| ③ 移植的 legacy modes | `@codemirror/legacy-modes` 6.5.4 | **约 100 种** | 中（基于旧 StreamParser，正则式） | 已核实含 `sql`、`shell`、`ruby`、`toml`、`powershell`、`lua`、`perl`、`swift`、`r`、`haskell`、`erlang`、`dockerfile`、`nginx`、`protobuf`、`diff`、`clike`（C/C++/C#/Java/Scala 等）、`vbscript`、`yaml`、`xml`… 按 `./mode/<lang>` 子路径导出，可 tree-shake 按需引入 |

> ⚠️ **②③ 层的可用性需 M8 spike 验证**（诚实标注：本次未验证）：`legacy-modes` 导出的是 **StreamParser**（旧式流式接口），需经 `StreamLanguage.define()` 包装为 `Language` 后，才能取其内部 `LRParser` 供 `highlightCode()` 使用。**该链路是否可行、以及包装后的语法树能否被 `highlightCode()` 正确遍历，未经实测**。M8 必须先做一个最小 spike（取 `legacy-modes/mode/shell` 走通一次高亮）再决定语言覆盖范围。若不可行，②③ 层语言在阅读态将无法高亮，只能走 `HL-03` 的纯文本降级。

**结论与权衡**：

| 维度 | 本方案（Lezer） | 对照：highlight.js | 对照：shiki |
| --- | --- | --- | --- |
| 语言数 | ①层 14 种可靠；③层约 100 种**待验证** | 193 种，成熟 | 200+，成熟 |
| 语法精度 | **最高**（真实语法树） | 中（正则近似） | 高（TextMate） |
| 与编辑态一致性 | **✅ 同一套语法体系，编辑/阅读高亮必然一致** | ❌ 两套体系，配色与切分可能不同 | ❌ 两套体系 |
| 运行时开销 | 同步解析，需 `HL-07` 守卫 | 正则匹配，较轻 | 构建期预渲染则为零 |
| 额外依赖 | 无（M8 本就要装 CodeMirror） | +1 个库 | +1 个库（含 grammar 数据，体积较大） |

**本方案的核心优势是「编辑态与阅读态共用一套语法体系」**——这是 `HL-05`（两态配色一致）能低成本达成的根本原因，也避免了引入第三方库。**代价是①层语言仅 14 种**，超出部分依赖③层的可行性验证。

**若 M8 spike 证明③层不可用**，则出现取舍：
- **选项 1**：接受 14 种语言上限，其余纯文本降级（保持零第三方依赖与两态一致）
- **选项 2**：阅读态改用 highlight.js/shiki，接受两套语法体系（违反 `ED-06`，需正式变更该约束）

此为 `DEBT-09`，决策点在 M8 spike 之后、M8 实现之前。

**M8 实现约束**

| 约束 | 内容 |
| --- | --- |
| `HL-01` | 阅读态高亮输出**必须**继续经 `sanitizeHtml()`（§9.3）净化后再入 DOM，**不得**因「内容是自家生成的」而跳过净化 |
| `HL-02` | `escapeHtml` 必须对 `&`、`<`、`>`、`"`、`'` 全部转义；高亮片段的拼接顺序必须保证转义发生在**包裹 span 之前** |
| `HL-03` | 未支持的语言**降级为纯文本转义**，不得报错或渲染破损 |
| `HL-04` | parser 实例**必须**复用（模块级单例），禁止每个代码块重新创建——`@lezer/*` parser 的构造有开销 |
| `HL-05` | 主题一致性：编辑态 `HighlightStyle.define()` 的配色与阅读态 `classHighlighter` 的 class 映射**必须**共用同一套 CSS 变量（`core/theme/`），避免同一笔记在编辑/阅读两态下代码配色不同 |
| `HL-06` | 移除 `md-editor-v3` 时**必须**同步移除其内置的 highlight.js 相关样式与主题配置，避免遗留死代码与重复 CSS |
| `HL-07` | **大代码块守卫（性能）**：`highlightCode()` 是**同步**函数、一次性遍历整棵语法树，无分块或增量能力。超过 `HIGHLIGHT_LINE_LIMIT`（默认 2000 行，可配置）的代码块**跳过解析**，直接输出转义后的纯文本。理由：主线程长时间阻塞会破坏 `NFR-PERF-07`（输入延迟）与滚动流畅度；阈值应经 M8 实测标定 |
| `HL-08` | **只用 `class`，禁止内联样式**：高亮输出必须走 `class` + `core/theme/` 的 CSS 变量，**禁止**输出 `style="..."` 内联属性或注入 `<style>` 块。理由：① 内联样式会绕过主题隔离，且 `<style>` 标签构成 CSS 注入面（`DEBT-02`）② §9.3 的 `FORBID_TAGS` 已含 `style`，输出内联样式将与净化配置冲突 |
| `HL-09` | **语言映射表集中管理**：info string → parser 的映射（含 `js`/`javascript`/`jsx` 等别名归一化）必须集中在单一模块，**禁止**在各渲染钩子内散落 `switch`。大小写一律归一化为小写后查表 |

#### 3.2.5 功能组件

| 依赖 | 锁定版本 | 用途 | 备注 |
| --- | --- | --- | --- |
| `cytoscape` | `3.34.3` | 知识图谱可视化 | ✅ 已核实为 npm 当前 latest |
| `cytoscape-fcose` | `2.2.0` | 大图力导向布局 | ✅ 2026-09-19 核实；peerDep 为 `cytoscape ^3.2.0`，与 `3.34.3` 兼容。fCoSE 为 Bilkent 大学针对大规模图优化，优于 `cytoscape-cola`/`cytoscape-dagre`（后者列为备选） |
| `@tanstack/vue-virtual` | `3.13.39` | 文件树/搜索结果的虚拟滚动 | ✅ **新增选型**（原缺项）：支撑 G6「1 万条列表 ≥55fps」。Headless 组合式 API、`sideEffects: false` 可完全 tree-shake；备选 `vue-virtual-scroller 3.0.5`（组件式，原生支持动态高度） |
| `dayjs` | `1.11.23` | 时间显示、相对时间、回收站按月目录命名 | ✅ **新增选型**（原缺项）：核心 gzip ≈3KB，按需加载 `timezone`/`locale` 插件；备选 `date-fns 4.4.0`（tree-shake 更彻底）、`luxon 3.7.2`（体积过重，不采用） |
| `fuse.js` | `7.5.0` | **命令面板**模糊匹配 | 纯前端，不走 IPC（PRD **FR-PALETTE-10** 原文：命令面板「本地模糊匹配，不走 IPC」）；**快速打开的匹配不在前端** —— 由后端 `search_quick_open` 承担（PRD FR-SEARCH-40，2026-10-14 裁定） |
| `vue-draggable-next` | `2.3.0` | 拖拽排序 | 替换已停更的 `vuedraggable`（SEC-06 / R-16） |

### 3.3 TypeScript 6.0 配置

TS 6.0 是 Go 重写版（TS 7.0）之前**最后一个 JS 实现版本**，API 与 5.9 兼容，但多项默认值发生重大变更。

#### 3.3.1 默认值变更与应对

| 配置项 | 5.x 默认 | 6.0 默认 | 影响 | 本项目应对 |
| --- | --- | --- | --- | --- |
| `strict` | `false` | `true` | 新项目直接获得严格模式 | 符合 CODE-01，无需改动 |
| `types` | 自动包含全部 `@types` | `[]` | **内置模块类型大量丢失** | 必须显式声明 `"types": ["node", "vite/client"]` |
| `module` | `commonjs` | `esnext` | 符合 ESM 项目 | 无需改动 |
| `target` | `es5` | 当前年份 ES 版本 | 输出更现代 | 显式设 `es2024`，避免随年份漂移导致产物变化 |
| `rootDir` | 自动推断 | 不推断，默认 `.` | 输出路径可能变为 `./dist/src/index.js` | 显式设 `"rootDir": "./src"` |

#### 3.3.2 tsconfig.json

```json
{
  "compilerOptions": {
    "strict": true,
    "types": ["node", "vite/client"],
    "module": "esnext",
    "target": "es2024",
    "rootDir": "./src",
    "moduleResolution": "bundler",
    "jsx": "preserve",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noFallthroughCasesInSwitch": true,
    "exactOptionalPropertyTypes": true,
    "skipLibCheck": true,
    "ignoreDeprecations": "6.0",
    "baseUrl": ".",
    "paths": {
      "@/*": ["./src/*"],
      "@core/*": ["./src/core/*"],
      "@features/*": ["./src/features/*"],
      "@shared/*": ["./src/shared/*"]
    }
  },
  "include": ["src/**/*.ts", "src/**/*.vue"],
  "exclude": ["node_modules", "dist", "src-tauri"]
}
```

测试文件的类型检查由独立配置承担（避免 TS6059）：

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "rootDir": ".",
    "noEmit": true,
    "types": ["node", "vitest/globals"]
  },
  "include": ["tests/**/*.ts", "src/**/*.test.ts", "src/**/*.spec.ts"]
}
```

| 配置说明 | 理由 |
| --- | --- |
| `ignoreDeprecations: "6.0"` | 暂时忽略 6.0 中标记废弃但尚未移除的选项，为 TS 7.0 迁移留缓冲 |
| `exactOptionalPropertyTypes: true` | 与 Rust `Option<T>` 语义对齐，避免 `undefined` 与「字段缺失」混淆导致的 IPC 契约错位 |
| `verbatimModuleSyntax: true` | 强制显式 `import type`，配合 `isolatedModules` 保证 Rolldown/Oxc 单文件转译正确 |
| `paths` 别名 | 支撑 §2.2 的模块边界；ESLint 规则据此强制 FE-02/03（禁止 feature 互引、禁止 core 反向依赖） |
| `skipLibCheck: true` | TS 6 新默认值变更可能导致第三方 `.d.ts` 报错，此项避免被上游类型问题阻塞 |
| `types: ["node","vite/client"]` | **前置条件**：devDependencies 必须包含 `@types/node`（TS 6 默认 `types: []`，缺失会丢内置模块类型） |
| `rootDir: "./src"` 且 `include` 不含 `tests/**` | 二者**互斥**：把测试文件放进 `include` 会触发 TS6059（文件不在 rootDir 下）。测试类型检查由独立的 `tsconfig.test.json` 承担，命令：`vue-tsc -p tsconfig.test.json --noEmit`（并入 CI 门禁 1） |

> **vue-tsc 兼容性**：Vue 语言工具团队已在 PR #6123 适配 TS 6/7 的 API 变更；`@vue/tsconfig` 已将对等依赖放宽至 `>= 5.8`（含 TS 6）。M0 阶段必须实测验证（RISK-02）——✅ **M0 已实测通过（2026-09-25，附录 D.1）**：`vue-tsc --noEmit` 在 TS 6.0.3 下通过。
>
> **迁移工具**：官方提供 `ts5to6`，可自动调整 `baseUrl` 与 `rootDir`。本项目为新建，无需迁移。**TS 版本不再保留回退选项**（2026-09-21 决策，见 PRD 附录 A.2）：TS 6.0 与 5.9 API 兼容，回退无实际收益，反而使 `tsconfig` 需维护两套默认值假设。

### 3.4 Vite 8 风险评估与配置

#### 3.4.1 破坏性变更对照

| 旧配置（Vite 6） | 新配置（Vite 8） | 处理 |
| --- | --- | --- |
| `build.rollupOptions` | `build.rolldownOptions` | 使用新名（旧名自动转换但已弃用） |
| `worker.rollupOptions` | `worker.rolldownOptions` | 同上 |
| `manualChunks`（对象形式） | `codeSplitting` | 使用新形式。⚠️ M0 实测：`advancedChunks` 在 Vite 8.3.x **已废弃**（构建时输出 `advancedChunks option is deprecated, please use codeSplitting instead`） |
| `import.meta.hot.accept(URL)` | **已移除** | 改用模块 ID 字符串形式；本项目 HMR 依赖 `@vitejs/plugin-vue` 自动注入，无需手写 |

#### 3.4.2 v5 已确认的生产回归

| # | 问题 | 对本项目的实际影响评估 | 规避手段 |
| --- | --- | --- | --- |
| 1 | **字符串枚举别名编译错误**：对带别名成员的字符串 `const enum` 生成错误代码（输出反转映射） | 🟡 **中等**。本项目在 IPC 错误码中大量使用字符串枚举（PRD §5.2 的 `KpErrorCode`）。若使用 `const enum` + 别名成员会直接命中此 bug | **规避**：错误码与全部跨边界枚举**不使用 `const enum`**，改用 `as const` 对象字面量 + 联合类型。这同时更符合 `isolatedModules`/`verbatimModuleSyntax` 约束 |
| 2 | **`writeBundle` hook 非确定性遗漏 chunk**：约每 28 次生产构建有 1 次遗漏一个已发出的 chunk | 🔴 **高**。本项目为 Tauri 桌面应用，遗漏 chunk 会导致生产包白屏或部分视图加载失败，且**间歇性**难以复现排查 | **规避**：① 本项目不使用自定义 `writeBundle` 插件 ② CI 中对构建产物执行**完整性校验**（§11.4 门禁 9 扩展：校验 `dist/assets/` 中每个被 `index.html` 与懒加载路由引用的 chunk 均存在）③ 生产构建重复执行 3 次并比对产物文件清单一致性 |
| 3 | **DevBundle 崩溃**：开发 bundle 在 TypeScript 项目上崩溃、chunk 数量增加、DevTools 构建回归 | 🟡 **中等**。仅影响开发体验，不影响生产产物 | **规避**：若开发期频繁崩溃，临时用 `vite build --watch` 替代 dev server。**不回退 Vite 版本**（§3.4.3 已决策）；崩溃情况记录后跟踪 Rolldown/Oxc 的 patch 更新 |

#### 3.4.3 决策结论：确定采用 Vite 8，**不设回退路径**

> **决策日期 2026-09-21，状态：已决（`OPEN-01` 关闭）**。此前版本将「回退 Vite 6.4.3」列为备选方案，现**正式取消该退路**。

| 决策 | 内容 |
| --- | --- |
| **采用** | Vite `^8.3.0`（2026-09-21 核实 latest 仍为 8.3.0） |
| **不回退** | 不再保留 6.4.3 作为备选。理由见下 |
| **风险处置方式** | §3.4.2 的三项回归由「可规避/可回退」升级为「**必须规避，规避失败即阻断发布**」 |

**取消回退路径的理由**

1. **回退会重新引入安全风险**。§3.4.2 之所以选 8.x，部分原因是它覆盖了 CVE-2026-39364、CVE-2026-53571 的 ReDoS 修复；回退 6.4.3 需重新论证其安全状态（v5 自身在这点上的表述互相矛盾，见 §12 的 D-11）。保留一条「可能不安全」的退路，等于把安全门禁变成可选项。
2. **双轨维护成本高**。保留回退方案意味着 `vite.config.ts` 要同时兼容 `rolldownOptions`/`rollupOptions`、`codeSplitting`/`manualChunks` 两套写法，CI 也要跑两套构建验证——这是长期负担，而收益只是心理安慰。
3. **回退窗口已过**。回退的唯一合理时机是 M0 脚手架阶段；一旦 M1 之后代码依赖 Vite 8 的产物结构，再回退就是破坏性变更。把它作为常驻备选反而诱导拖延决策。

**因此，§3.4.2 的三项规避手段从「建议」升级为「硬性门禁」**

| # | 回归问题 | 硬性要求 | 门禁 |
| --- | --- | --- | --- |
| 1 | 字符串枚举别名编译错误 | 跨边界枚举**禁止**使用 `const enum`，一律用 `as const` 对象 + 联合类型 | ESLint 规则拦截（§11.7.5）+ 门禁 2 |
| 2 | `writeBundle` 非确定性遗漏 chunk | **禁止**使用自定义 `writeBundle` 插件；CI 必须连续 3 次生产构建并比对产物清单一致；必须校验 `dist/assets/` 中每个被引用的 chunk 均存在 | 门禁 9（`verify-build-integrity.mjs` + `compare-build-manifests.mjs`，§11.4） |
| 3 | DevBundle 在 TS 项目崩溃 | 若开发期崩溃，用 `vite build --watch` 替代 dev server 作为临时手段，**不视为回退理由** | M0 实测记录 |

**M0 必须完成的验证**（`OPEN-01` 的验收内容）

1. 用 `as const` 对象替代 `const enum` 后，验证枚举在开发/生产两种模式下取值一致
2. 连续执行 30 次生产构建，比对产物文件清单，确认无间歇性遗漏
3. 校验 `dist/` 中全部懒加载 chunk 均存在且可被正确引用
4. **验证失败时的处置**：不再回退 Vite 版本，而是① 记录具体失败模式 ② 评估是否可通过 Vite 插件配置或升级 Vite patch 版解决 ③ 若 Vite 8 分支存在无法规避的阻断性缺陷，作为**独立的高优先级决策项**上报，重新评审而非静默降级

> **附录 A 的同步修正**：PRD 附录 A 与本文档 §3.2.1 中「回退 Vite 6.4.3」的降级预案已作废，改为「升级 Vite patch 版 / 调整规避手段」。PRD `RISK-01` 的缓解措施同步更新。

#### 3.4.4 vite.config.ts

```typescript
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@core': resolve(__dirname, 'src/core'),
      '@features': resolve(__dirname, 'src/features'),
      '@shared': resolve(__dirname, 'src/shared'),
    },
  },
  // Tauri 需要固定端口，失败即报错而非自增
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  // 生产构建不生成 sourcemap（SEC-14：禁止公开分发 source map）
  build: {
    target: 'es2024',
    sourcemap: false,
    minify: 'oxc',
    // Vite 8：使用 rolldownOptions（非 rollupOptions）
    rolldownOptions: {
      output: {
        // Vite 8.3：使用 codeSplitting（advancedChunks 已废弃，见 M0 核实报告）
        codeSplitting: {
          groups: [
            { name: 'vendor-vue', test: /node_modules[\\/](vue|@vue|pinia|vue-router)[\\/]/ },
            { name: 'vendor-editor', test: /node_modules[\\/](md-editor-v3|markdown-it|dompurify|@codemirror|@lezer)[\\/]/ },
            { name: 'vendor-graph', test: /node_modules[\\/](cytoscape|cytoscape-fcose)[\\/]/ },
          ],
        },
      },
    },
  },
  // 环境变量前缀：仅 VITE_ 开头暴露给前端，防止误泄 Rust 侧配置
  envPrefix: 'VITE_',
});
```

> **注（M0 已核实，2026-09-25）**：`minify: 'oxc'` 是 Vite 8 的**默认值**且取值合法（官方类型为 `boolean | 'oxc' | 'terser' | 'esbuild'`）；`build.rolldownOptions.output.advancedChunks` 可用但**已废弃**，应改用 `codeSplitting.groups`（两者结构相同，实测均能正确产出 vendor chunk）。

### 3.5 Rust 依赖矩阵

#### 3.5.1 继承 v5 的已锁定项（已复核）

> **核实日期 2026-09-19，2026-09-21 跟进上游更新**，数据源为 crates.io 官方 API。下列版本经复核**真实存在且为当前稳定版**，其中 `tauri-build` 修正了 v5 的过期版本。

| Crate | 锁定版本 | 复核结论 | 用途 |
| --- | --- | --- | --- |
| `tauri` | `2.12.0` | ✅ 2026-09-30 跟进（2.11.6→2.12.0，minor）；**要求 rustc ≥ 1.90**，据此把项目 MSRV 提升至 1.90；`3.0.0-alpha.x` 为预发布，禁用 | 桌面框架 |
| `tauri-build` | `2.7.0` | ✅ 与 tauri 2.12.0 配套（随 MSRV 1.90 一并跟进） | 构建脚本 |
| `rusqlite` | `0.40.2`（`bundled`） | ✅ `bundled` feature 确认存在 | SQLite 访问 |
| `serde` | `1.0.229`（`derive`） | ✅ | 序列化 |
| `serde_json` | `1.0.151` | ✅ | JSON |

#### 3.5.2 新增依赖（版本号已于 2026-09-19 联网核实并锁定）

> ✅ **原 `TBD` 占位已全部替换为核实过的版本号**（数据源：crates.io 官方 API）。
> 下表「锁定版本」列指 **M0 首次 `cargo build` 后应写入 `Cargo.lock` 的精确值**；
> 写入 `Cargo.toml` 时按 Cargo 的 caret 语义声明为范围（见 §3.6.1）。
>
> ⚠️ **MSRV 硬约束（2026-09-30 再次修正）**：`tauri 2.12.0` 及其同族 crate（`tauri-build 2.7.0`、`tauri-utils 2.10.0`、`tauri-runtime 2.12.0`、`tauri-runtime-wry 2.12.0`、`tauri-codegen/macros/plugin 2.7.0`、`muda 0.20.0`）的 `rust-version` 均为 **1.90**，因此**本项目实际有效 MSRV 为 1.90**。

| Crate | 锁定版本 | 用途 | 选型理由 | 备选 | 引入阶段 |
| --- | --- | --- | --- | --- | --- |
| `jieba-rs` | `0.11.0` | 中文分词（FTS5 预分词） | 纯 Rust、词典内置、无原生依赖、社区活跃（2026-09-16 刚发布） | `tantivy`（自带 CJK tokenizer，但引入完整搜索引擎偏重）、`cang-jie`（绑定 jieba C++，需交叉编译） | M3 |
| `notify` | `8.2.0` | 跨平台文件监听 | Rust 生态事实标准，统一封装 inotify/FSEvents/ReadDirectoryChangesW。⚠️ `9.0.0-rc.5` 为预发布，禁用 | M3（原标 M1，实际在 M3 的 WP5 引入——M1 复核发现的漂移，2026-10-05 修正） | M1 |
| `notify-debouncer-full` | `0.7.0` | notify 去抖动封装（索引器必需，避免保存时重复触发） | 与 `notify 8.x` 配套（依赖 `notify ^8`）。⚠️ 两者版本号**不要求相同**，但 `0.8.0-rc.2` 为预发布，禁用 | M3（同上） | M1 |
| `walkdir` | `2.5.0` | 递归目录遍历 | 流式迭代、内存友好、支持深度控制与过滤 | M3（全量索引遍历，WP4） | M1 |
| `sha2` | `0.11.0` | SHA-256（索引签名、更新校验、内容哈希） | RustCrypto 出品，纯 Rust。⚠️ **major bump**（0.10→0.11）：移除了 `asm`/`compress`/`force-soft`，新增 `alloc`/`oid`/`zeroize`，MSRV 1.85 | `ring`（含加密原语，但体积大且构建复杂） | M1 |
| `thiserror` | `2.0.21` | `AppError` 枚举派生 | 库层错误定义标准做法。⚠️ **major bump**（1.x→2.x），API 有 breaking change，代码示例按 2.x 语义书写 | 手写 `Display`/`Error` 实现 | M0 |
| `anyhow` | `1.0.104` | Command 层错误聚合 | 应用层错误处理便利 | 仅用 `thiserror` | M0 |
| `tokio` | `1.53.1` | 异步运行时 | Tauri 2 已内置 tokio，复用即可，**注意避免引入第二个运行时**。所需 features `rt-multi-thread`/`sync`/`fs`/`macros` 均确认存在 | Tauri 自带的 `tauri::async_runtime` | M0 |
| `yaml-rust2` | `0.13.0` | frontmatter YAML 解析 | ✅ **选型已确认**：`serde_yaml` 已于 2024-03-25 标记 deprecated 停止维护，社区接续版 `serde_yml` **也已废弃**（其最新版明确指向 `noyalib`）。`yaml-rust2` 为当前**唯一活跃维护**的纯 Rust YAML 解析器（2026-09-11 更新），MSRV 1.85 | 自研极简 YAML 子集解析器（仅需支持 frontmatter 常见结构，可控且无依赖风险）；若需 serde `Deserialize` 派生则改用 `noyalib` | M3 |
| `regex` | `1.13.1` | 搜索高级语法解析、wikilink 匹配 | Rust 官方 regex，线性时间保证（无 ReDoS） | `fancy-regex`（若需回溯特性，但引入 ReDoS 风险，**不建议**） | M3 |
| `tracing` | `0.1.44` | 结构化日志 | 生态标准，支持级别过滤与多 sink | `log` + `fern` | M0 |
| `tracing-subscriber` | `0.3.23`（`env-filter`） | 日志过滤与格式化 | 与 `tracing` 配套，`env-filter` feature 确认存在 | — | M0 |
| `tracing-appender` | `0.2.5` | 日志按日滚动（PRD §2.4.2 保留 14 天） | 与 `tracing` 配套，`rolling::daily` 原生支持 | 手写滚动 | M0 |
| `uuid` | `1.26.1`（`v4`） | `operation_id` / `preview_id` | 取消令牌与预览缓存的键。`v4` feature 确认存在（依赖 `rng`），MSRV 1.85 | **未引入**（原标 M1 但从未引入；需要时再评估，2026-10-05 修正） | M1 |
| `dashmap` | `6.2.1` | 并发哈希表（cancellations、previews） | 无锁读、分片写。⚠️ `7.0.0-rc2` 为预发布，禁用 | **未引入**（原标 M1 但从未引入；需要时再评估，2026-10-05 修正） | M1 |
| `time` | `0.3.55`（`formatting`, `local-offset`） | 时间戳、回收站按月目录、过期计算 | ✅ **选型已确认**：`time` 比 `chrono` 更轻量无历史包袱。其自身要求 Rust ≥ 1.88，**低于项目 MSRV 1.90，自 2026-09-30 起不再是瓶颈** | `chrono`（生态更广，MSRV 更低） |
| `dunce` | `1.0.5` | Windows 路径规范化（去除 `\\?\` 前缀的可读形式） | 解决 Windows 长路径显示问题（NFR-PLAT-10），无 features | 手写 | M1 |
| `base64` | `0.23.1` | 剪贴板图片 IPC 传输编码（`attachment_paste_image`） | 标准实现。⚠️ **major bump**（0.22→0.23），`Engine` trait 用法与 0.21 不同，代码示例按 0.23 API 书写 | Tauri 自带的 IPC 二进制传输（若支持则更优，避免 base64 膨胀 33%） | M6 |
| `image` | `0.25.10`（`default-features = false`, `png`/`jpeg`/`webp`） | 剪贴板图片格式转换与尺寸读取 | 纯 Rust，三个 feature 均确认存在。其自身要求 Rust ≥ 1.88，**低于项目 MSRV 1.90，不再是瓶颈**；⚠️ `webp` 现委托 `image-webp` crate 实现 | 仅存原始字节不转换（更轻，但无法生成缩略图） |

#### 3.5.3 Tauri 插件（版本已核实，2026-09-19）

> 所有插件均需与 `tauri 2.12.x` 配套（当前锁定 `tauri 2.12.0`；2026-09-30 随 MSRV 1.90 跟进）。下列版本为 2026-09-21 crates.io 核实的当前稳定版；**每个插件都存在 `3.0.0-alpha.0` 预发布版，一律禁用**。

| 插件 | 锁定版本 | 用途 | Capabilities 权限 |
| --- | --- | --- | --- |
| `tauri-plugin-updater` | `2.12.0` | 自动更新（PRD §4.12；实现归 M9） | 当前 capabilities **不授予** `updater:default`；启用时按 SEC-05/AC-SEC-02 复审 |
| `tauri-plugin-dialog` | `2.8.0` | 原生文件/文件夹选择对话框（Vault 选择） | `dialog:allow-open` |
| `tauri-plugin-shell` | `2.4.0` | 插件仍注册但**不授予前端权限**（M8-A1/T3，D-81/D-86）；笔记外链实际由 Rust 侧 `open_external`（白名单 `http`/`https`/`mailto`）交系统浏览器打开 | **无**（2027-01-01 已移除 `shell:allow-open`；caps-audit 禁止 `shell:*` 回归） |
| `tauri-plugin-opener` | `2.7.0` | 「在文件管理器中显示」（`file_reveal`）、附件打开（`attachment_open`）、外部 URL（`open_external`）与远程 URL 占位点击。**仅在 Rust 侧调用**（自定义 Command 内） | 无（Rust 侧调用不经过 Capabilities；**不授予 `opener:*`**，见 §9.1.1 与 AC-01；D-73） |
| `tauri-plugin-process` | `2.4.0` | 更新后重启应用（M9 才接线） | **无**（M8-A1/T3 已移除 `process:allow-restart`；M9 更新链路需要重启时按 SEC-05 复审加回；禁止 `process:allow-exit` 等宽权限） |
| `tauri-plugin-log` | 不引入 | 前端日志转发 | 改用自研 `log_report` Command，统一落盘路径与轮转策略（§9.5），避免与 `tracing` 形成两套日志体系 |

> **明确不引入**：`tauri-plugin-fs`（违反 PRD AC-01，全部文件操作走自定义 Command 以统一施加路径校验与原子写入）、`tauri-plugin-sql`（违反 AC-02）、`tauri-plugin-store`（偏好存储走自定义 `global.db`，保持单一数据层）。
>
> ⚠️ M0 实测：`tauri-plugin-fs` 会作为**间接依赖**被其他插件拉入依赖树（编译日志中出现 `tauri-plugin-fs v2.5.2`）。这不违反本约束——约束针对的是**直接声明依赖与前端能力**：`capabilities/default.json` 中不得出现任何 `fs:*` 权限，前端也不得 import `@tauri-apps/plugin-fs`（由 `check-path-encapsulation.sh` 守护）。

#### 3.5.4 Cargo.toml

```toml
[package]
name = "knowl-pad"
version = "0.1.0"
edition = "2021"
rust-version = "1.90"          # ⚠️ 实际有效 MSRV：由 tauri 2.12 家族（含 muda 0.20.0）决定，2026-09-30 核实
description = "跨平台本地优先笔记与知识管理软件"
license = "MIT OR Apache-2.0"

[build-dependencies]
tauri-build = { version = "2.6.3", features = [] }   # 修正：与 tauri 2.11.x 配套（v5 的 2.1.0 已过期）

[dependencies]
# ── 继承 v5 锁定（2026-09-19 复核；2026-09-30 随 MSRV 1.90 跟进 tauri 至 2.12.0）───
tauri = { version = "2.12.0", features = [] }
rusqlite = { version = "0.40.2", features = ["bundled"] }
serde = { version = "1.0.229", features = ["derive"] }
serde_json = "1.0.151"

# ── Tauri 插件（2026-09-21 跟进；全部禁用 3.0.0-alpha 预发布）──
tauri-plugin-updater     = "2.12.0"   # 2026-09-21 跟进（2.11.0→2.12.0，minor）
tauri-plugin-dialog      = "2.7.3"
tauri-plugin-shell       = "2.3.6"
tauri-plugin-opener      = "2.5.5"
tauri-plugin-process     = "2.3.1"

# ── 新增依赖（2026-09-19 联网核实并锁定，crates.io 官方 API）──
jieba-rs              = "0.11.0"          # 中文分词，M3
notify                = "8.2.0"           # 文件监听（禁用 9.0.0-rc），M1
notify-debouncer-full = "0.7.0"           # 去抖动，与 notify 8.x 配套（禁用 0.8.0-rc），M1
walkdir               = "2.5.0"           # 目录遍历，M1
sha2                  = "0.11.0"          # SHA-256（major bump 0.10→0.11），M1
thiserror             = "2.0.21"          # 错误派生（major bump 1.x→2.x）；M0 实测 2.0.21 可用
anyhow                = "1.0.104"         # Command 层错误聚合，M0
tokio                 = { version = "1.53.1", features = ["rt-multi-thread", "sync", "fs", "macros"] }  # 复用 Tauri 运行时，M0
yaml-rust2            = "0.13.0"          # frontmatter 解析（serde_yaml/serde_yml 均已废弃），M3
regex                 = "1.13.1"          # 搜索语法/wikilink，线性时间无 ReDoS，M3
tracing               = "0.1.44"          # 结构化日志，M0
tracing-subscriber    = { version = "0.3.23", features = ["env-filter"] }  # M0
tracing-appender      = "0.2.5"           # 日志按日滚动，M0
uuid                  = { version = "1.26.1", features = ["v4"] }          # 操作/预览令牌，M1
dashmap               = "6.2.1"           # 并发哈希表（禁用 7.0.0-rc2），M1
time                  = { version = "0.3.55", features = ["formatting", "local-offset"] }  # 其 MSRV 1.88 < 项目 1.90，不再是瓶颈；M1
dunce                 = "1.0.5"           # Windows 路径规范化，M1
base64                = "0.23.1"          # 剪贴板图片编码（major bump 0.22→0.23），M6
image                 = { version = "0.25.10", default-features = false, features = ["png", "jpeg", "webp"] }  # 其 MSRV 1.88 < 项目 1.90；M6
r2d2                  = "0.8.10"           # 读连接池，M1
r2d2_sqlite           = "0.35.0"           # ✅ M0 实测：crate 名为下划线 `r2d2_sqlite`（连字符名在 Cargo 中解析失败）；
                                          # 0.35.0 依赖 rusqlite ^0.40，与 0.40.2 配套；版本号**不跟随** rusqlite
tokio-util            = { version = "0.7.19", features = ["rt"] }  # 异步工具（与 tokio 1.x 配套），M0

[dev-dependencies]
# 测试专用依赖（§11.1）；M0 已复核（附录 D.1：tempfile 3.27.0 编译通过）
tempfile = "3.27.0"
tokio = { version = "1.53.1", features = ["rt-multi-thread", "macros", "test-util"] }

[profile.release]
panic = "abort"        # 发布版直接终止，避免 unwind 后的不确定状态
codegen-units = 1      # 更好的优化
lto = "fat"            # 全量链接时优化，换取最优运行时性能
opt-level = 3          # 性能优先（2026-09-20 决策：暂不考虑打包体积，索引与搜索的运行时性能优先）
strip = true           # 去除符号
debug = false          # 生产不含调试信息（SEC-14）

[profile.release-debug]  # 用于排查发布版问题的独立 profile
inherits = "release"
debug = true
strip = false
```

> **版本锁定纪律**：以上版本号已于 **2026-09-19** 通过 crates.io 官方 API（`https://crates.io/api/v1/crates/<name>`）**抽样核实**为当时稳定版，不再是 `TBD` 占位。⚠️ 该结论不可离线复核，且 `0.x` crate 的适配关系（尤其 `r2d2-sqlite` 与 `rusqlite`）历史上存在失配：**原计划 M0 逐项重新核实并以实际 `Cargo.lock` 回写** —— ✅ **M0 已复核（2026-09-25，附录 D.1）**：`cargo check` 在 rustc 1.98.1 与 **1.88.0** 下均通过，`0.x` 适配关系由真实 `Cargo.lock` 验证（`r2d2_sqlite` 实测取 `0.35.0` 配 `rusqlite ^0.40`）。 ⚠️ **2026-09-30 复核定版**：随 MSRV 提升至 1.90，tauri 家族升到 2.12.0 一档（详见 `docs/history/MSRV升至1.90-2026-09-30.md`）；此后由 `.cargo/config.toml` 的 MSRV 感知解析保证解析结果不越界。
>
> **三条后续纪律**：
> 1. **禁用预发布**：`notify 9.0.0-rc`、`notify-debouncer-full 0.8.0-rc`、`dashmap 7.0.0-rc2`、所有 tauri 插件的 `3.0.0-alpha.0` 均为预发布，**不得**误用。
> 2. **major bump 复核（M0 已实测，2026-09-25）**：`sha2`（0.10→0.11）、`thiserror`（1→2）、`base64`（0.22→0.23）三个 crate 的 API 均已通过真实编译验证。其中一条**必须注意**：`sha2 0.11` 的 `finalize()` 返回 `hybrid-array` 的 `Array`，**不再实现 `LowerHex`**，`format!("{:x}", h.finalize())` 会报 E0277；十六进制需手动编码（如 `d.iter().map(|b| format!("{b:02x}")).collect::<String>()`）。`base64 0.23` 需 `use base64::Engine` trait 才能调用 `.encode()`。
> 3. **MSRV 门禁**：`tauri 2.12.0` 家族要求 Rust ≥ 1.90（`time 0.3.55` 与 `image 0.25.10` 的 1.88 已不再是约束），故 `rust-toolchain.toml`（§9.4.2）与 CI 的 Rust 安装步骤**必须**固定 `1.90` 或更高，低于此版本构建必然失败。

### 3.6 package.json（继承 v5，补充脚本）

```json
{
  "name": "knowl-pad",
  "version": "0.1.0",
  "description": "跨平台本地优先笔记与知识管理软件",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24.19.0" },
  "packageManager": "pnpm@12.4.2",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "build:verify": "pnpm build && node scripts/verify-build-integrity.mjs",
    "preview": "vite preview",
    "tauri": "tauri",
    "tauri:dev": "tauri dev",
    "tauri:build": "tauri build",
    "typecheck": "vue-tsc --noEmit && vue-tsc -p tsconfig.test.json --noEmit",
    "lint": "eslint . --max-warnings 0",
    "lint:fix": "eslint . --fix",
    "format": "prettier --write \"src/**/*.{ts,vue,css,json}\"",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:coverage": "vitest run --coverage",
    "test:e2e": "wdio run tests/e2e/wdio.conf.ts",
    "test:security": "node scripts/run-security.mjs",
    "test:reliability": "node scripts/run-reliability.mjs",
    "test:perf": "node scripts/run-perf.mjs",
    "contract:verify": "node scripts/verify-ipc-contract.mjs",
    "fixture:gen": "node scripts/gen-fixture-vault.mjs",
    "gate:clippy": "cargo clippy --workspace --all-targets -- -D warnings",
    "gate:fmt": "cargo fmt --all --check",
    "gate:rust-test": "cargo test --workspace",
    "gate:coverage": "cargo llvm-cov -p kp-domain --fail-under-lines 85",
    "gate:lockfile": "pnpm install --frozen-lockfile --dry-run",
    "gate:naming": "node scripts/run-shell-gate.mjs check-naming",
    "gate:path-encapsulation": "node scripts/run-shell-gate.mjs check-path-encapsulation",
    "gate:rust-build": "cargo build --manifest-path src-tauri/Cargo.toml",
    "gate:rust": "pnpm gate:clippy && pnpm gate:fmt && pnpm gate:rust-test && pnpm gate:coverage && cargo audit --file Cargo.lock",
    "ci": "node scripts/run-gates.mjs"
  },
  "dependencies": {
    "vue": "^3.5.43",
    "pinia": "^4.0.3",
    "vue-router": "^5.3.1",
    "@tauri-apps/api": "^2.11.1",
    "md-editor-v3": "^6.5.6",
    "markdown-it": "^15.0.3",
    "dompurify": "^3.5.1",
    "cytoscape": "^3.34.3",
    "cytoscape-fcose": "^2.2.0",
    "@tanstack/vue-virtual": "^3.13.39",
    "dayjs": "^1.11.23",
    "fuse.js": "^7.5.0",
    "vue-draggable-next": "^2.3.0",
    "lucide-vue-next": "^1.0.0"
  },
  "devDependencies": {
    "@tauri-apps/cli": "^2.11.5",
    "@vue/devtools-api": "^8.2.1",
    "@types/node": "^24.0.0",
    "husky": "^9.1.0",
    "lint-staged": "^15.2.0",
    "typescript": "~6.0.3",
    "vite": "^8.3.0",
    "@vitejs/plugin-vue": "^6.0.9",
    "vue-tsc": "^3.3.11",
    "tailwindcss": "^4.3.3",
    "@tailwindcss/vite": "^4.3.3",
    "shadcn-vue": "^2.8.2",
    "eslint": "^9.0.0",
    "@eslint/js": "^9.0.0",
    "typescript-eslint": "^8.0.0",
    "eslint-plugin-vue": "^9.0.0",
    "vue-eslint-parser": "^9.0.0",
    "@vue/eslint-config-typescript": "^14.0.0",
    "prettier": "^3.0.0",
    "prettier-plugin-tailwindcss": "^0.6.0",
    "vitest": "^3.0.0",
    "@vue/test-utils": "^2.4.0",
    "@vitest/coverage-v8": "^3.0.0",
    "jsdom": "^25.0.0",
    "@wdio/cli": "^9.0.0"
  }
}
```

> **CodeMirror 6 / Lezer 子包不在 M0 的 `dependencies` 中**：它们自 M8 才被使用（M2~M7 用 `md-editor-v3`），M8 启动时执行 `pnpm add` 引入，lockfile 变更单独成 commit（§3.6.1 规则 3）。版本清单见 §3.2.4；**禁止提前引入**，以保持包体与攻击面最小。

> **与 v5 的差异**：v5 的 `package.json` 缺少 `@tailwindcss/vite`（Tailwind 4 的 Vite 集成方式，不再用 PostCSS 插件）、测试工具链、Lint 工具链与 CI 脚本。这些是实现 PRD §8.3/§8.4 的必要条件，故补齐。`shadcn-vue` 从 `dependencies` 移至 `devDependencies`——它是 CLI 工具（组件复制入仓），运行时不依赖。

> **CodeMirror 6 子包（`@codemirror/*`、`@lezer/*`）的引入时机**：这批依赖**在 M8 才真正使用**（MVP 阶段 M2~M7 用 `md-editor-v3`）。可在 M8 启动时再 `pnpm add`，届时 lockfile 变更单独成 commit（§3.6.1 规则 3）。**代码高亮不引入任何第三方库**（`shiki` / `highlight.js` 等）：MVP 用 `md-editor-v3` 内置高亮；M8 起编辑态用 `syntaxHighlighting()`、阅读态用 `@lezer/highlight` 的 `highlightCode()`，全部出自 CodeMirror 6 / Lezer 体系（详见 §3.2.4「代码高亮方案」）。`@lezer/javascript` 等语言 parser 按实际支持的语言清单引入，M8 前逐个核实 latest 后锁定。

> **`md-editor-v3` 保持 `^6.5.6`、不升 7.0.0**：上游已发布 major 版（2026-09-21 核实 latest = 7.0.0），但该包在 M8 即被整体替换，为临时方案做 breaking 升级得不偿失；`^6.5.6` 的范围写法天然阻断升到 7.x。

#### 3.6.1 依赖管理策略：**声明层面兼容，安装层面锁定**

> **决策日期：2026-09-20**（取代本文档此前「生产依赖用精确版本」的写法，见 §11.4 的「精确版本锁定」条目已同步修正）

核心思想：**`package.json` 表达「哪些版本是可接受的」，`pnpm-lock.yaml` 决定「实际装的是哪个」**。两者职责分离，使更新流程受控而非随机。

| 层面 | 载体 | 写法 | 作用 |
| --- | --- | --- | --- |
| **声明** | `package.json` | 向后兼容范围（`^` / `~`） | 表达兼容性意图，允许维护者在范围内做安全补丁升级 |
| **锁定** | `pnpm-lock.yaml`（**提交入库**） | 精确版本 + 完整性哈希 | 保证所有人、所有环境、所有构建装到**逐字节相同**的依赖树 |
| **安装** | CI / 生产 | `pnpm install --frozen-lockfile` | 严格按 lockfile 安装；**lockfile 与 manifest 不一致即失败**，绝不自行解析新版本 |

**三条硬性规则**：

1. **CI 与生产环境一律用 `pnpm install --frozen-lockfile`**（npm 生态的等价物是 `npm ci`）。
   **禁止**在 CI 中用 `pnpm install` / `npm install`——那会在 lockfile 落后于 manifest 时静默解析新版本，
   使构建结果不可复现，且可能引入未经审计的代码（违反 `SEC-06` / 威胁 T-09）。
2. **`pnpm-lock.yaml` 与 `Cargo.lock` 必须提交入库**（`.gitignore` 中不得排除，见 §11.7.2）。
   门禁 8 用 `pnpm install --frozen-lockfile --dry-run` 校验一致性（PRD §8.4；M0 实测 pnpm 12.4.2 支持 `--dry-run`）。
3. **升级依赖是显式动作，不是自动行为**：
   `pnpm update <包名>` → 本地跑全部门禁（`pnpm ci`）→ lockfile 变更**单独成 commit**，
   commit message 写明升级原因（安全修复 / 功能需要 / 例行）。**禁止**把 lockfile 变更混在功能提交里，
   否则 review 无法看出依赖树发生了什么变化。

**Rust 侧的等价规则（2026-09-30 补充，起因见 §12 勘误 R-11）**：

| 层面 | 载体 | 写法 | 作用 |
| --- | --- | --- | --- |
| 声明 | `src-tauri/Cargo.toml`、`crates/*/Cargo.toml` | 向后兼容范围（`^` / `~`）+ `rust-version = "1.90"` | 表达兼容性意图 |
| 锁定 | `Cargo.lock`（**提交入库**，工作区根唯一一份） | 精确版本 | 保证所有人构建同一依赖树 |
| 解析 | `.cargo/config.toml` 的 `[resolver] incompatible-rust-versions = "fallback"` + 工作区 `resolver = "3"` | **MSRV 感知解析** | 自动挑选与 1.90 兼容的版本，不会解析到超出已固定 toolchain 能力的依赖 |
| 构建 | CI 与门禁 | `cargo ... --locked` | lockfile 与 manifest 不一致即失败，**绝不自行解析新版本**（Rust 版的 R-17） |

> ⚠️ **不得删除 `.cargo/config.toml`**：缺少它时 cargo 按「最新可用」解析依赖，一旦依赖抬高 MSRV，CI（固定 rustc 1.90）会在 `cargo check` 计划阶段直接失败。
> 也**不能只靠 `--locked`**：它保证「不再重新解析」，防不住**首次解析 / 删锁重建**时选中过高版本——两者互补，缺一不可。

**范围符的选择依据**：

| 包 | 声明 | 为什么用这个范围符 |
| --- | --- | --- |
| 绝大多数依赖 | `^X.Y.Z` | SemVer 承诺 minor/patch 向后兼容，允许自动获得修复 |
| `typescript` | **`~6.0.3`** | ⚠️ **刻意收紧**：TypeScript 的 **minor 版本历来包含破坏性变更**（新增的类型检查会揭示既有代码的错误），`^6.0.3` 会放行 6.1/6.2。TS 官方也不遵循严格 SemVer，故只允许 patch 升级 |
| `dompurify` | `^3.5.1` | 安全关键依赖，但净化库的 patch 常含安全修复，需要能及时获得；配合门禁 7 的 `pnpm audit` 兜底 |
| `vite` | `^8.3.7` | 🟡 已知存在生产回归（§3.4.2），但**已决策不回退 6.x**（§3.4.3）。`^` 范围允许自动获得 8.x 内的 patch 修复——这正是保留 `^` 而非锁死的理由：回归修复通常以 patch 形式发布 |

**lockfile 当前锁定值**（2026-09-19 经 npm 官方 API 核实，即 M0 首次 `pnpm install` 后应产出的锁定结果）：

> **决策日期 2026-09-21：跟进上游更新**。下表为跟进后的锁定值。`typescript` 与 `md-editor-v3` 为**刻意不跟进**项，理由见备注。

| 包 | 声明范围 | lockfile 锁定 | 上游 latest | 说明 |
| --- | --- | --- | --- | --- |
| `vue` | `^3.5.43` | `3.5.43` | `3.5.43` | ✅ 已跟进（3.5.42→3.5.43，patch） |
| `vue-router` | `^5.3.1` | `5.3.1` | `5.3.1` | ✅ 已跟进（5.2.0→5.3.1，minor） |
| `dompurify` | `^3.5.1` | `3.5.1` | `3.5.1` | ✅ 已跟进（安全库 patch；2026-12-15 `895bc11` 由 3.4.17→3.5.1） |
| `@tauri-apps/cli` | `^2.11.5` | `2.11.5` | `2.11.5` | ✅ 已跟进 |
| `@vue/devtools-api` | `^8.2.1` | `8.2.1` | `8.2.1` | ✅ 已跟进（原 `8.x` 范围收敛为具体值） |
| `@vitejs/plugin-vue` | `^6.0.9` | `6.0.9` | `6.0.9` | ✅ 已跟进 |
| `vue-tsc` | `^3.3.11` | `3.3.11` | `3.3.11` | ✅ 已跟进 |
| `vite` | `^8.3.0` | `8.3.0` | `8.3.0` | — 无更新 |
| `pinia` | `^4.0.3` | `4.0.3` | `4.0.3` | — 无更新 |
| `@tauri-apps/api` | `^2.11.1` | `2.11.1` | `2.11.1` | — 无更新 |
| `cytoscape` / `cytoscape-fcose` | `^3.34.3` / `^2.2.0` | `3.34.3` / `2.2.0` | 同 | — 无更新 |
| `@tanstack/vue-virtual` | `^3.13.39` | `3.13.39` | `3.13.39` | — 无更新 |
| `dayjs` | `^1.11.23` | `1.11.23` | `1.11.23` | — 无更新 |
| `markdown-it` | `^15.0.3` | `15.0.3` | `15.0.3` | 2026-10-21 升到 15.0.3（GHSA-gfr2-rv44-r23c 补丁版） |
| `tailwindcss` / `@tailwindcss/vite` | `^4.3.3` | `4.3.3` | `4.3.3` | — 无更新 |
| `shadcn-vue` | `^2.8.2` | `2.8.2` | `2.8.2` | — 无更新 |
| **`typescript`** | **`~6.0.3`** | `6.0.3` | `7.0.2`（latest） | ⛔ **刻意不跟进**：`~` 阻断 7.x。理由见 §3.2.1「TS 版本决策」。6.x 分支当前最新即 6.0.3 |
| **`md-editor-v3`** | **`^6.5.6`** | `6.5.6` | `7.0.0` | ⛔ **刻意不跟进**：major breaking，且 M8 即被替换（§3.2.4） |

> **Rust 侧无需改动**：`Cargo.toml` 的 `foo = "0.11.0"` 在 Cargo 语义下**本就是** `^0.11.0`
> （Cargo 默认 caret 匹配，只有 `0.x` 版本例外——`0.11.0` 视为 `^0.11.0`，即允许 `>=0.11.0, <0.12.0`），
> 而 `Cargo.lock` 负责锁定精确版本与 checksum。因此 Rust 侧**已天然符合**本策略，
> 文档中的 crate 版本号写法保持不变，只需确保 `Cargo.lock` 入库（§11.7.2）。
> ⚠️ **`0.x` 版本的语义差异**：Cargo 的 caret 对主版本为 0 的依赖更保守。
> `sha2 = "0.11.0"` 解析为 `>=0.11.0, <0.12.0`（**只允许同 minor 内升级**），
> 而 `tauri = "2.11.6"` 解析为 `>=2.11.6, <3.0.0`（允许整个 major 内升级）。
> 这恰好符合 `sha2`、`base64`、`notify-debouncer-full`、`yaml-rust2`、`dashmap` 等 `0.x` 库
> API 尚未稳定、minor 即可能破坏兼容的现实，**无需额外收紧**。
> 注意 `Cargo.lock` 仍锁定精确版本，因此 `cargo build` 不会自行升级；
> 升级需显式执行 `cargo update -p <crate>` 并跑通门禁后单独提交。

**pnpm 隔离式 node_modules 的作用**（`.npmrc`，§11.7.3）：pnpm 默认的 `node-linker=isolated`
可防止**幽灵依赖**（未在 `package.json` 声明、却因扁平化提升而可被 import 的包）。
幽灵依赖会绕过本策略——它不受 lockfile 的范围约束，升级时可能被静默改变。
⚠️ 注意：本项目的 `.npmrc` **显式设置了 `strict-peer-dependencies=false`**（避免 peer 冲突阻塞安装），
它**不承担**防幽灵依赖职责；该职责由隔离式 node_modules 承担。两者不可混为一谈。

---

## 4. 数据架构

Schema 定义见 PRD §3.2/§3.3（本节不重复 DDL），此处定义**连接管理、PRAGMA 策略、事务模式与迁移实现**。

### 4.1 连接管理策略

SQLite 的并发模型是「单写多读」。本项目的读写比极不均衡（索引期写密集，浏览期读密集），因此采用**分离式连接池**：

```rust
pub struct DbPool {
    /// 唯一的写连接：由专用线程独占，全部写任务经 channel 串行送入
    writer: SyncSender<Job>,
    /// 读连接池（r2d2，默认 4 条连接）
    readers: r2d2::Pool<SqliteConnectionManager>,
}

/// 写任务：持有写连接可变引用的闭包，由调用方通过 `with_writer` 提交
type Job = Box<dyn FnOnce(&mut Connection) + Send + 'static>;

impl DbPool {
    /// 打开（或创建）库：应用 PRAGMA → 执行迁移 → 启动写线程；
    /// **迁移完成前 open 不返回**，失败则直接失败（不留半迁移状态）
    pub fn open(path: &Path) -> Result<Self, AppError>;

    /// 在唯一写连接上执行闭包（写操作由此串行化，天然满足 NFR-REL-09）
    pub fn with_writer<T, F>(&self, f: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static;

    /// 从读连接池取一条连接执行闭包（读操作可并发）
    pub fn with_reader<T, F>(&self, f: F) -> Result<T, AppError>
    where
        F: FnOnce(&Connection) -> Result<T, AppError>;
}
```

> **实现说明（2026-10-01，PR-1）**：早期草稿用 `enum WriteJob { IndexBatch, Single, Transaction }` 枚举写任务类型；
> 实现改为**闭包式任务**——同样满足「单写连接 + channel 串行化」的核心约束，且避免为每种写场景新增枚举分支。
> 索引批量写入（`BEGIN IMMEDIATE` + 批量 INSERT）在 M3 落地时通过 `with_writer` 提交事务闭包即可。
> 实现代码：`src-tauri/src/storage/pool.rs`。

| 设计决策 | 理由 |
| --- | --- |
| **写连接单线程独占** | 彻底规避 `SQLITE_BUSY` 与写锁竞争。全部写操作经 channel 串行化，天然满足 PRD NFR-REL-09 |
| **读连接池化** | 读操作（搜索、反链、图谱查询、文件树）可并发，池大小默认 4，可按平台调整 |
| **索引批量走专用通道** | `IndexBatch` 携带完整批次，写线程内部开单一事务批量提交（PERF-05），避免逐条 `INSERT` 的事务开销 |
| **读写不共用连接** | WAL 模式下读者不阻塞写者，但同一连接上混用会导致事务语义混乱 |

### 4.2 PRAGMA 配置

```sql
-- 索引库与全局库均适用
PRAGMA journal_mode = WAL;          -- 写前日志：读写并发、崩溃可恢复（NFR-REL-03）
PRAGMA synchronous = NORMAL;        -- WAL 模式下 NORMAL 已保证崩溃一致性，FULL 会显著拖慢索引
PRAGMA foreign_keys = ON;           -- 外键约束（rusqlite 默认关闭，必须显式开启）
PRAGMA busy_timeout = 5000;         -- 写锁等待上限，超时报错而非死等（⚠️ 不适用于 journal_mode 转换，见下方注记）
PRAGMA cache_size = -64000;         -- 64MB 页缓存（负数表示 KB）
PRAGMA mmap_size = 268435456;       -- 256MB mmap，加速大库读取
PRAGMA temp_store = MEMORY;         -- 临时表在内存
PRAGMA wal_autocheckpoint = 1000;   -- 每 1000 页自动 checkpoint，防 WAL 文件无限增长（全量索引期间临时延后，见下）
```

> ⚠️ **`busy_timeout` 的边界（2026-10-16 实测）**：它**不适用于 `journal_mode` 转换** —— 把库从 delete 切成 WAL 需要**排他锁**，
> 而该语句**不咨询 busy handler**（锁被占时实测约 1.7 ms 即返回 `SQLITE_BUSY`，不是等 5 s）。因此「`busy_timeout` 会兜住并发建连」
> 这个直觉不成立：首次建库时 r2d2 读池的 3 条连接会同时抢这把锁（详见 §13.2 的 `DEBT-40`）。

| PRAGMA | 权衡说明 |
| --- | --- |
| `synchronous = NORMAL` | 在 WAL 模式下，NORMAL 保证**进程崩溃**不丢数据；**系统断电**时可能丢失最后一批未 checkpoint 的事务。对索引库（可重建）完全可接受。**全局库**因含用户配置，同样用 NORMAL——因为配置丢失的后果远轻于笔记丢失，且笔记数据的安全性由 §6.3 的 fsync 保证，不依赖 SQLite |
| `cache_size = -64000` | 64MB 对 8GB 内存的基准环境合理。压力库场景下若内存吃紧可降至 32MB，通过配置项暴露 |
| `mmap_size` | 显著加速大库随机读（FTS5 查询）。Windows 上 mmap 行为需 M1 实测验证 |
| `foreign_keys = ON` | **必须**。`ON DELETE CASCADE` 依赖它，否则删除 `file` 行会留下孤立的 `link`/`tag` 关联，破坏一致性 |

> **批量全量索引的 checkpoint 策略（2026-12-16，M5 性能修复）**：`full_index` 期间在唯一写连接上临时置 `wal_autocheckpoint = 0`，收尾（裁决 → 计数 → 孤儿清理 → 恢复二级索引 → 清重建标记）后显式 `PRAGMA wal_checkpoint(TRUNCATE)` 一次，再恢复 `1000`；取消/错误路径同样恢复。原因：每 200 文件一批的 `COMMIT` 都可能触发 checkpoint；2026-12-15 同档 runner 实测标准档 `txn_commit` 3.7s、大库重建 247s。改为末尾一次后（叠加 §5.3.2 的并行/批量写入）标准档首次索引 3.6–7.3s（debug，随 runner CPU 波动）/ 2.1s（release），大库 46.5–67.8s（debug）/ 27.6s（release，慢 runner）。WAL 的进程崩溃一致性、AC-REL-02 标记与取消语义不变。

### 4.3 事务模式

| 场景 | 事务类型 | 说明 |
| --- | --- | --- |
| 索引批量写入 | `BEGIN IMMEDIATE` + 批量 `INSERT` + `COMMIT` | `IMMEDIATE` 立即获取写锁，避免 deferred 模式下的升级死锁 |
| 单文件增量索引 | 单一事务内：删旧记录（`file_id` 级联）→ 插新记录 → 更新 FTS | **必须**原子，否则中途失败会留下「有 file 无 link」的半索引状态 |
| 偏好写入 | 前端防抖 500ms 后批量 `INSERT OR REPLACE` 单事务 | PERF-06 |
| 回收站恢复 | 单一事务：更新 `deleted` 标记 + 移动文件 + 重算链接 | 文件移动在事务外先执行（IO 无法回滚），失败则不进事务 |
| 全量重建 | **不用单一大事务**。分批提交（每 200 文件），配合 `meta` 中的重建进度标记 | 单一大事务在 10 万文件下会撑爆 WAL 且不可中断（违反 NFR-REL-07/10） |

> **2026-12-16 批量写补充**：分批大小仍为 200；**空库 + Force** 时把 `link` 的 3 个二级索引与 `file_tag(file_id)` 临时延后到收尾 `CREATE INDEX IF NOT EXISTS`（`resolve` / `recount_tags` / 孤儿清理不需要它们；`idx_filetag_tag` 保留）。任何 Force 收尾都会恢复索引；崩溃后的非空库重建也走恢复路径（`IF NOT EXISTS`），不会留下缺索引的库。非空库不延后：`delete_old` 的级联依赖这些索引。

### 4.4 索引库迁移：丢弃重建

PRD MIG-01 已定策略。实现细节：

```rust
pub fn ensure_index_db(vault_root: &Path, expected: &IndexSignature) -> Result<DbPool> {
    let db_path = vault_root.join(".knowlpad/index.db");
    let fresh = !db_path.exists();

    let pool = open_pool(&db_path)?;

    if fresh {
        create_schema(&pool)?;                 // 执行完整 DDL
        write_meta(&pool, expected)?;
        return Ok(pool);
    }

    let stored = read_signature(&pool)?;
    if stored == *expected {
        // 检查是否有未完成的重建（NFR-REL-07）
        if read_meta(&pool, "rebuild_in_progress")?.is_some() {
            return rebuild_from_scratch(pool, expected);
        }
        return Ok(pool);
    }

    // 签名不匹配 → 丢弃重建
    emit_event("kp://index/rebuild-required", &json!({
        "reason": stored.diff_reason(expected),
        "old_sig": stored, "new_sig": expected,
    }));
    rebuild_from_scratch(pool, expected)
}

fn rebuild_from_scratch(pool: DbPool, sig: &IndexSignature) -> Result<DbPool> {
    // 目标：同时满足 FR-SIG-03（可中断续做）与 FR-SIG-02（重建期间旧索引只读可用）
    // 1. 新建独立库文件 index.db.rebuild（全程不触碰正在服务的 index.db）
    // 2. 在 rebuild 库中写入 meta: rebuild_in_progress = <timestamp>
    // 3. 触发全量索引，全部写入 index.db.rebuild
    // 4. 完成后清除 rebuild_in_progress 并 fsync
    // 5. 原子切换：rename(index.db -> index.db.old)
    //              rename(index.db.rebuild -> index.db)
    //              删除 index.db.old 与其 -wal/-shm
    // 6. 启动时若发现 index.db.rebuild（上次中断）：丢弃它，按当前 index.db 状态重新开始
}
```

> **实现说明（2026-10-02，M1 收尾）**：上述文件级机制（步骤 1/2/4/5/6：独立文件建库 → 原子切换 → 丢弃残留）**已实现**，见 `src-tauri/src/storage/index_rebuild.rs`；
> 就绪结果以 `RebuildOutcome`（Fresh / Rebuilt{reason} / Unchanged）返回，供上层决定是否发事件。
> **明确顺延 M3**：`kp://index/rebuild-required` 事件本体、重建进度上报，以及「重建期间读池只读旧库」的编排
> （需要索引引擎与 UI 消费方）；步骤 3「全量索引内容」本身即 M3 的索引引擎。

**关键点**：重建在**独立文件** `index.db.rebuild` 中进行，因此旧 `index.db` 全程可读，满足 PRD FR-SIG-02「重建期间可继续使用旧索引只读浏览」；`rebuild_in_progress` 标记必须在**重建完成时**才清除，若进程在重建中被杀，下次启动检测到 `index.db.rebuild` 即丢弃并重新开始（PRD FR-SIG-03、AC-REL-02），绝不会把半索引当作有效索引使用。两次 `rename` 的原子切换保证任何时刻 `index.db` 要么是完整旧库、要么是完整新库。

### 4.5 全局库迁移：版本化脚本

```rust
struct Migration {
    version: i32,
    description: &'static str,
    up: fn(&Connection) -> Result<()>,
}

const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, description: "初始 schema", up: m001_init },
    // 后续版本追加于此，禁止修改已发布的迁移脚本
];

pub fn migrate(conn: &Connection) -> Result<()> {
    let current: i32 = conn
        .query_row("SELECT value FROM meta WHERE key='schema_version'", [], |r| r.get(0))
        .unwrap_or(0);

    // MIG-03：拒绝降级
    let latest = MIGRATIONS.last().map(|m| m.version).unwrap_or(0);
    if current > latest {
        return Err(AppError::DbError(format!(
            "数据库版本 v{current} 高于当前软件支持的 v{latest}，请升级 Knowl Pad"
        )));
    }

    for m in MIGRATIONS.iter().filter(|m| m.version > current) {
        // 每个迁移独立事务（MIG-02）
        let tx = conn.unchecked_transaction()?;
        (m.up)(&tx)?;
        tx.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version',?1)",
            [m.version.to_string()],
        )?;
        tx.commit()?;
        tracing::info!(version = m.version, desc = m.description, "全局库迁移完成");
    }
    Ok(())
}
```

| 纪律 | 说明 |
| --- | --- |
| 已发布脚本**只增不改** | 修改历史迁移会导致不同用户的库处于不同实际状态 |
| 每个迁移独立事务 | 失败时只回滚当前迁移，已完成的保留 |
| 迁移必须有测试 | MIG-05：构造 v(N-1) 库 → 执行迁移 → 断言 v(N) 结构与数据 |
| 降级明确拒绝 | MIG-03：不静默损坏，提示用户升级 |

### 4.6 索引签名实现

```rust
pub struct IndexSignature {
    pub schema_version: u32,
    pub parser_version: u32,
    pub tokenizer_version: String,     // jieba-rs crate 版本
    /// 词典指纹。jieba-rs 的词典**编译期内嵌**（私有 static，且被 zstd 压过），仓库里没有独立词典文件、
    /// 也没有公开访问器 ⇒ **没有可哈希的词典字节**。因此该值 = 构建期由 `kp-domain/build.rs` 对
    /// 「能导致词典变化的那条因果链」算出的 **SHA-256 前 16 位**：解析出的 jieba-rs 版本（读 `Cargo.lock`，
    /// 并 `rerun-if-changed`）+ 其 feature 集合（含 `default-features`）+ `TOKENIZER_VERSION` + 包版本 +
    /// 自定义词典（若有，`custom-dict=sha256:<16>`）。**预留**：将来引入 jieba 的 `with_dict` 自定义词典时，
    /// 必须把该文件的**字节**并入清单（build.rs 已留钩子）。词典变更若无法感知，会破坏 AC-REL-03 的重建一致性。
    /// （2026-10-21 DEBT-28：此前该值是手写 FNV-1a64 常量，升级 jieba 不会自动变 —— 口径与本段已同步更正。）
    pub tokenizer_dict_hash: String,
    pub vault_root: String,            // 规范化绝对路径（SEC-10 / T-13）
    pub digest: String,                // 上述字段规范化拼接后的 SHA-256
}
```

`digest` 计算方式：字段按固定顺序以 `\n` 拼接（值本身不含换行，无需转义），取 SHA-256 十六进制。

**版本号维护纪律**：

| 变更类型 | 必须递增 |
| --- | --- |
| 索引库表结构（DDL） | `schema_version` |
| wikilink/tag/heading/frontmatter/block_id 任一解析规则（PRD §3.1 的 MD-* 规则） | `parser_version` |
| jieba-rs 升级 | `tokenizer_version` |
| jieba 词典变更（自定义词典或 crate 内置词典升级） | `tokenizer_dict_hash`（`build.rs` 在构建期对**因果清单**算 SHA-256 前 16 位：jieba-rs 版本 + features + TOKENIZER_VERSION + 包版本 + 自定义词典；升级 jieba-rs 会自动变，见 DEBT-28） |

> 这四项任一变化都会使既有索引失效并触发重建。这是**正确性优先于性能**的刻意选择：解析规则变了而索引不重建，会导致链接/标签数据与实际文件内容不一致，这类静默错误极难排查。

> **`PARSER_VERSION` 的当前值（2027-01-01，M5 收口 hotfix / DEBT-62 F4）：`2`。** 2026-10-17（M5 批次 4）先由 `0` 升到 `1`（此前恒为 `0`，正是审计 **M9** 登记的缺口）
> （「解析规则变了索引却不失效」）。升版的机制就是上面这张表：版本号是 `IndexSignature` 的一部分，因此
> **任何 `parser_version` 与当前值不等的索引库**在打开时就会被 `ensure_index_db` 判为过期（`Inspect::Stale`）
> 并**整体丢弃重建**（§4.4 的文件级原子切换；索引是派生数据，重建即恢复，不需要也不应该做 ALTER TABLE 增量迁移）。
> **2027-01-01（D-84 / D2=A / DEBT-62 F4）：`1 → 2`** —— `md_parse/tag.rs::is_start_boundary` 接受中文全角标点
> （`标签：#移动用例` 现在入库），属解析规则语义变化 ⇒ 既有索引在下次打开时全量重建。`parser_source_guard` 同步更新
> 源码指纹基准与配对版本号；判据 `parser_source_guard` 与 `index_built_by_older_parser_version_is_rebuilt` 保持通过。
> **`SCHEMA_VERSION` 的当前值（2026-12-18，M6）：`3`。** 2026-10-17（M5 批次 4）先升到 `2`：给 `file_tag` 增加了 `source` / `explicit` 两列
> （FR-TAG-10 的来源可区分 + FR-TAG-03 的 `include_children` 生效），属 DDL 变更 ⇒ 按上表递增到 2。
> 2026-12-18（M6）再升到 `3`：`link.ambiguous_candidates` 随关系数据落库（DEBT-26）。本行此前仍写 `2`，2027-01-01 与代码对齐更正为 `3`。
> 与 `parser_version` 同理：旧库（`schema_version = 1`）在打开时被判为过期并**整体丢弃重建**，不做 ALTER TABLE。
> 判据：`storage/index_tests.rs` 的 `file_tag_source_and_explicit_columns_exist`。

> 判据：`storage/index_tests.rs` 的 `index_built_by_older_parser_version_is_rebuilt`（构造 `parser_version = 0` 的**真实签名**，
> 断言被判为 `Rebuilt` 且原因点名 `parser_version`）＋ `parser_source_guard`（源码指纹变了而版本没变 ⇒ 直接红）。

---

## 5. 核心引擎

### 5.1 Markdown 解析器

实现于 `domain/md_parse/`。设计目标：**纯函数、单次遍历、位置精确**。

#### 5.1.1 接口

```rust
/// 纯函数：输入文件字节，输出解析结果。无 IO、无全局状态、无副作用。
pub fn parse_note(bytes: &[u8]) -> ParsedNote;

pub struct ParsedNote {
    pub frontmatter: Option<Frontmatter>,
    pub frontmatter_error: Option<String>,
    pub links: Vec<ParsedLink>,
    pub tags: Vec<ParsedTag>,
    pub headings: Vec<ParsedHeading>,
    pub block_ids: Vec<ParsedBlockId>,
    pub plain_text: String,          // 供 FTS5 索引（已去标记、去代码块）
    pub warnings: Vec<ParseWarning>, // 非致命，不中断索引
}

pub struct ParsedLink {
    pub target_ref: String,          // '#' 前部分（已 trim，MD-WL-09）
    pub anchor: Option<Anchor>,      // Heading(String) | BlockId(String)
    pub alias: Option<String>,
    pub link_kind: LinkKind,         // Link | Embed
    pub line: u32,
    pub col: u32,
    /// 链接在原始字节中的精确区间 —— 链接改写（§6.1）依赖此项
    pub span: Span,
}

pub struct Span { pub start: usize, pub end: usize }
```

> **`span` 是设计关键**：链接改写必须精确替换 `[[...]]` 内的目标子串而不动别名与锚点（PRD FR-FILE-23）。若解析阶段不记录字节级区间，改写时就不得不用正则重新扫描全文——那会引入「解析」与「改写」两套不一致的匹配逻辑，是 bug 温床。记录 span 后，改写器只需做字节切片拼接，正确性由解析器单点保证。

#### 5.1.2 解析流程（单次遍历）

```
输入 bytes
   │
   ▼
① UTF-8 校验与 BOM 检测（NFR-PLAT-06）
   │  非 UTF-8 → warnings.push(InvalidEncoding)，按有损转换继续
   ▼
② frontmatter 提取（仅当第 1 行第 1 列为 "---"，MD-FM-01）
   │  找到闭合 "---" → YAML 解析 → 失败则 frontmatter_error + 降级
   │  正文起始偏移 body_start 确定
   ▼
③ 逐行扫描 body，维护状态机：
   │
   │  状态：Normal | FencedCode(lang) | IndentedCode
   │
   │  FencedCode 进出：行首 ``` 或 ~~~（≥3 个，可带语言标注）
   │  IndentedCode：行首 ≥4 空格且当前不在列表中
   │
   │  Normal 状态下按序处理：
   │    a. ATX 标题：^(#{1,6})\s+(.*)$  → headings（MD-H-01）
   │    b. Setext 标题：上一行非空 + 本行 ^(=+|-+)\s*$ → 回溯修正上一行为 heading
   │    c. 行内扫描（跳过行内代码 `...` 区间，MD-WL-05）：
   │         · 行内代码区间先行标记（正则或手写扫描 `+ 配对）
   │         · wikilink：!?\[\[ ... \]\] → links（记录 span）
   │         · 转义 \[[ 跳过（MD-WL-08）
   │         · tag：#[^\s#] 开头 + 合法字符集 → tags（MD-TAG-01/02）
   │         · 排除 "# " 标题形式（MD-TAG-04）
   │         · 排除已在行内代码区间的匹配
   │    d. Block ID：行尾 \^([a-zA-Z0-9-]+)\s*$ → block_ids（MD-BID-01）
   │    e. 累积 plain_text（跳过代码块内容，去除 MD 标记）
   ▼
④ frontmatter tags 与 aliases 合并入 tags（line = -1，MD-TAG-06）
   │  层级标签展开：#a/b/c → [a/b/c, a/b, a]（MD-TAG-03）
   ▼
⑤ 返回 ParsedNote
```

#### 5.1.3 实现要点

| 要点 | 说明 |
| --- | --- |
| **不使用完整 Markdown AST** | 结构化解析只需要链接/标签/标题/块ID 四类实体，构建完整 AST（如 `pulldown-cmark`）开销大且无收益。采用轻量行扫描 + 行内正则 |
| **代码块区间优先识别** | `code_fence.rs` 先产出全文的「代码区间列表」，wikilink/tag 匹配时用二分查找判断是否落在区间内。这比在状态机里逐字符判断更清晰、更易测 |
| **正则必须用 `regex` crate** | Rust 官方 regex 保证线性时间，**天然免疫 ReDoS**（对应 SEC-03 的 DoS 防护）。禁止引入回溯型正则引擎 |
| **span 用字节偏移** | 非字符偏移。改写时直接对 `&[u8]` 切片，避免 UTF-8 边界问题 |
| **解析失败永不抛错** | 任何异常降级为 warning（MD-FM-03）。解析器返回 `ParsedNote` 而非 `Result`——这是刻意的：单个文件的解析问题不应中断整库索引 |
| **超时保护** | 单文件解析设 10s 超时（SEC-03）。实现方式：工作线程中用 `tokio::time::timeout` 包裹；超时则跳过该文件并记 warning |
| **纯函数可测** | 无 IO 无状态，可用附录 B 的 25 个用例做穷尽单元测试（TEST-01） |

### 5.2 中文分词

#### 5.2.1 索引侧

```rust
pub struct Tokenizer {
    jieba: Arc<Jieba>,   // 全局单例（AppState 持有），词典加载仅一次
}

impl Tokenizer {
    /// 将原文转为空格分隔的分词结果，用于写入 note_fts.plain_text
    pub fn tokenize_for_index(&self, text: &str) -> String {
        self.jieba
            .cut(text, false)          // 非 HMM 模式：确定性更强，避免概率模型导致的索引不稳定
            .into_iter()
            .map(|t| t.trim())
            .filter(|t| !t.is_empty() && !is_stop_token(t))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

fn is_stop_token(t: &str) -> bool {
    // 过滤纯空白与单字符标点，减少 FTS 索引体积
    t.chars().all(|c| c.is_whitespace() || c.is_ascii_punctuation() || is_cjk_punct(c))
}
```

#### 5.2.2 查询侧

```rust
/// 将用户查询转为 FTS5 MATCH 表达式
pub fn build_match_expr(&self, query: &str, mode: MatchMode) -> Result<String> {
    // 1. 提取高级语法前缀（path: file: tag: line:），剩余部分作为全文关键词
    let (filters, text) = extract_filters(query)?;   // 语法错误 → E_SEARCH_SYNTAX

    // 2. 处理引号短语（FR-SEARCH-24）：双引号内不拆词
    let phrases = extract_quoted(&text)?;            // 未闭合引号 → E_SEARCH_SYNTAX
    let rest = remove_quoted(&text);

    // 3. 处理排除项（FR-SEARCH-25）：- 前缀
    let (excludes, includes) = split_negation(rest);

    // 4. 对 includes 与 excludes 各自分词
    let inc_tokens = self.jieba.cut(&includes, false);
    let exc_tokens = self.jieba.cut(&excludes, false);

    // 5. 构造 MATCH 表达式
    let joiner = match mode { MatchMode::All => " AND ", MatchMode::Any => " OR " };
    let mut parts: Vec<String> = Vec::new();
    parts.extend(phrases.iter().map(|p| format!("\"{}\"", escape_fts(p))));
    parts.extend(inc_tokens.iter().map(|t| escape_fts(t)));
    let positive = parts.join(joiner);
    // FTS5 的 NOT 是【二元】运算符（expr1 NOT expr2），不能作为前缀单独出现。
    // 多个排除词用链式 `expr NOT a NOT b`（左结合）表达，语义为同时排除 a 与 b。
    let negative = exc_tokens.iter()
        .map(|t| escape_fts(t))
        .collect::<Vec<_>>().join(" NOT ");

    Ok(match (positive.is_empty(), negative.is_empty()) {
        (true, _) => return Err(AppError::SearchSyntax("查询内容为空".into())),
        (_, true) => positive,
        _ => format!("({positive}) NOT {negative}"),
    })
}
```

| 要点 | 说明 |
| --- | --- |
| **非 HMM 模式** | `cut(text, false)` 关闭 HMM 新词发现。理由：HMM 的概率输出可能随词典或版本微变，导致同一文本两次索引结果不同——这会让 AC-REL-03（重建一致性）失败。确定性优先 |
| **FTS5 转义** | `escape_fts` 必须处理 FTS5 的特殊字符（`"`、`*`、`^`、`:`、`(`、`)`、`-`、`+`），否则用户输入含这些字符时会产生语法错误或意外语义。分词后的 token 用双引号包裹最安全 |
| **高亮还原（FR-SEARCH-04）** | FTS5 的 `snippet()` 作用于**分词后**的文本，直接返回会带空格。实现方式：不用 `snippet()`，改为① 从 FTS 取得命中 rowid ② 读取原文 ③ 在原文中定位命中词（对每个 token 做原文子串查找）④ 截取 ±N 字符窗口并在前端高亮。这样保证片段与原文逐字一致 |
| **词典体积** | jieba 默认词典约 5MB，全量内置进入安装包。✅ **OPEN-02 已决（2026-09-20）：采用全量内置**，以换取完全离线可用与开箱即用的分词质量；`DEBT-03` 随之关闭——当前阶段不以打包体积为约束条件，故不采用精简词典或按需下载方案。**若未来重新引入体积约束**，改为精简词典会使索引结果变化，须同时递增索引签名版本以触发重建 |
| **中英混排** | jieba 对连续英文数字不切分（FTS-03），因此 `Rust学习笔记` 会切为 `Rust` / `学习` / `笔记`，搜索 `rust` 可命中（FTS5 大小写不敏感由 `unicode61` 保证） |

### 5.3 索引引擎

#### 5.3.1 任务队列与去重

```rust
pub enum IndexTask {
    /// 新增或修改（含内容重解析）
    Upsert { rel_path: String, mtime_ms: i64, seq: u64 },
    /// 删除
    Remove { rel_path: String, seq: u64 },
    /// 重命名/移动（等价于 Remove + Upsert，但可复用旧记录的链接裁决）
    Rename { from: String, to: String, seq: u64 },
}

pub struct IndexQueue {
    /// 待处理路径 → 最新任务（去重：同一文件多次变更只保留最后一个）
    pending: Mutex<HashMap<String, IndexTask>>,
    /// 单调递增序号，用于判定任务新旧
    seq: AtomicU64,
    /// 通知工作线程有新任务
    notify: Notify,
    /// 取消令牌（FR-SIG-03 / NFR-REL-10）
    cancel: CancellationToken,
}
```

**去重规则**：同一 `rel_path` 在队列中只保留 `seq` 最大的任务。这在文件监听风暴（如 Git 切换分支修改上千文件）下至关重要——避免对同一文件重复解析。

#### 5.3.2 全量索引流程

```
① 标记 meta.rebuild_in_progress = now()
② walkdir 遍历 vault_root
   · 跳过：.knowlpad/、.obsidian/、以 . 开头的目录（除非配置显示隐藏）、node_modules/、.git/
   · 分类：.md → note；图片/PDF/音视频扩展名 → attachment；其余 → other
   · 超 5MB 的 note → 跳过 + warning（SEC-11）
   · 收集 (rel_path, size, mtime) 三元组，total = 数量
③ 分块投递至工作线程池（chunk = 200）
   每个工作线程：
     for file in chunk:
        read bytes → parse_note() → tokenize_for_index()
        产出 IndexRow { file_meta, parsed, tokenized_text }
        通过 mpsc 发送至 DB 写线程
        每完成一个 → progress_tx.send()（节流层聚合）
④ DB 写线程：
   累积至 200 条或 500ms → BEGIN IMMEDIATE
     · INSERT INTO file (...)
     · 对 note：DELETE FROM note_fts WHERE rowid=? ; INSERT INTO note_fts(rowid, plain_text)
     · 批量 INSERT link / tag / file_tag / heading / block_id（暂不含 dst_file_id 与 status）
   COMMIT
⑤ 全部文件入库后 → 链接裁决阶段（§5.3.3）
⑥ 标签 ref_count 重算（一次 GROUP BY 更新）
⑦ 写入 meta.index_signature；DELETE meta.rebuild_in_progress
⑧ emit kp://index/completed { stats, duration_ms }
```

**进度上报节流**（EVT-02）：工作线程发送的是无节流的原子计数递增；由独立的节流任务每 100ms 读取当前值并 emit 一次。避免 10 万文件产生 10 万条事件。

> **实现注记（2026-12-16，M5 性能修复）**：实际实现位于 `src-tauri/src/index_bulk.rs` 与 `index_bulk_prepare.rs`（单文件路径仍在 `index_engine.rs`）：
> - **Force 全量索引**按 200 文件 chunk，在 `available_parallelism() - 1`（上限 8）个工作线程上并行「读盘 + 指纹 + 解析 + 分词」，结果按 chunk 原顺序交给唯一写线程；并与写入做流水线（准备 chunk N+1 与写 chunk N 重叠）。**SkipUnchanged** 仍串行（先读后判跳过，避免未变文件解析）。
> - 每 chunk 仍是 `BEGIN IMMEDIATE … 标签 flush … COMMIT`；`link` 用多行 INSERT（120 行/语句）、`file_tag` 用多行 INSERT（150 行/语句），单行仍走缓存语句。
> - 裁决 `resolve_links` 改为 `CASE/IN` 批量 UPDATE（300 行/语句）+ 借用候选映射（不再逐条 clone 路径）。**不用 `UPDATE … FROM` 临时表**：SQLite 对该写法的计划是 SCAN link，会退化为 O(N²)（实测大库挂起 7 分钟）。
> - 空库 + Force 时延后 link/file_tag 二级索引，收尾统一创建（见 §4.3）；WAL checkpoint 延后到收尾一次（见 §4.2）。
> - 2026-12-16 同档 runner 实测（最终 d761852）：**release（产品口径）**标准档 2,072ms（预算 10,000）、大库 27,607ms（预算 60,000，慢 runner EPYC 7763）、大库搜索 62ms（预算 200）；**debug（既有判据）**标准档 3,627ms，大库在快 runner 46,454ms / 慢 runner 67,751ms（后者超 60s），大库搜索 196 / 358ms —— debug 绝对值对 runner CPU（calib 919 vs 1866µs）敏感；详见 `docs/history/M5同档环境性能证据-2026-12-15.md` §10。

#### 5.3.3 链接裁决（全局阶段）

链接的 `resolved`/`dangling`/`ambiguous` 状态**无法在单文件解析时判定**——需要全库的文件名视图。因此设计为独立的批量阶段：

```sql
-- 步骤 1：为每个 link 找出全部候选目标（大小写不敏感的 stem 匹配）
CREATE TEMP TABLE link_candidates AS
SELECT l.id AS link_id, f.id AS candidate_id, f.rel_path
FROM link l
JOIN file f ON (lower(f.stem) = lower(l.target_ref)
             OR lower(f.rel_path) = lower(l.target_ref)
             OR lower(f.rel_path) = lower(l.target_ref || '.md'))
WHERE f.deleted = 0
  -- embed（![[...]]）可指向附件；普通 link 只解析到笔记（FR-LINK-05）
  AND ( (l.link_kind = 'link'  AND f.kind = 'note')
     OR (l.link_kind = 'embed' AND f.kind IN ('note', 'attachment')) );

-- 步骤 2：别名匹配（frontmatter aliases）—— 需额外的 alias 表，见下
INSERT INTO link_candidates
SELECT l.id, f.id, f.rel_path
FROM link l
JOIN file_alias fa ON lower(fa.alias) = lower(l.target_ref)
JOIN file f ON f.id = fa.file_id
WHERE f.deleted = 0;

-- 步骤 3：按候选数量判定状态
--   0 个候选 → dangling
--   1 个候选 → resolved
--   >1 个候选 → 应用 MD-WL-04 消歧规则后：唯一则 resolved，仍多个则 ambiguous
```

**消歧规则实现（MD-WL-04）**：候选 > 1 时，在 Rust 侧对每个 link 执行：

```rust
fn disambiguate(link: &ParsedLink, src_rel_path: &str, candidates: &[FileRow]) -> Disambiguation {
    // 1. 完整路径精确匹配优先（若 target_ref 含 '/'）
    if link.target_ref.contains('/') {
        let exact: Vec<_> = candidates.iter()
            .filter(|c| eq_ignore_ascii_case(&c.rel_path, &link.target_ref)
                     || eq_ignore_ascii_case(&c.rel_path, &format!("{}.md", link.target_ref)))
            .collect();
        if exact.len() == 1 { return Resolved(exact[0].id); }
        if exact.len() > 1 { return Ambiguous(exact.iter().map(|c| c.id).collect()); }
        // 完整路径无匹配 → 继续走 stem 逻辑
    }
    // 2. 同目录优先
    let src_dir = parent_dir(src_rel_path);
    let same_dir: Vec<_> = candidates.iter().filter(|c| parent_dir(&c.rel_path) == src_dir).collect();
    if same_dir.len() == 1 { return Resolved(same_dir[0].id); }
    // 3. 最短路径优先
    let mut by_depth = candidates.to_vec();
    by_depth.sort_by_key(|c| (c.rel_path.matches('/').count(), c.rel_path.len()));
    let min_depth = by_depth[0].rel_path.matches('/').count();
    let tied: Vec<_> = by_depth.iter().take_while(|c| c.rel_path.matches('/').count() == min_depth).collect();
    if tied.len() == 1 { return Resolved(tied[0].id); }
    // 4. 仍歧义
    Ambiguous(by_depth.iter().map(|c| c.id).collect())
}
```

> **性能考量**：`link_candidates` 的 JOIN 在 10 万文件 × 平均 5 链接 = 50 万链接的规模下，若走全表扫描会很慢。因此 `file(stem)` 必须有索引（PRD §3.2.1 已有 `idx_file_stem`），且 `lower(stem)` 的函数索引可进一步优化：`CREATE INDEX idx_file_stem_lower ON file(lower(stem))`。该函数索引**已定稿在 PRD §3.2.1 的 DDL 中**（真相源），实现时直接使用，不再另行补充。

#### 5.3.4 增量索引

单文件变更的处理（`Upsert`）：

```
① 读取文件 → parse_note → tokenize
② BEGIN IMMEDIATE
     DELETE FROM file WHERE rel_path = ?     -- 外键 CASCADE 自动清理 link/tag/file_tag/heading/block_id
     DELETE FROM note_fts WHERE rowid = ?
     INSERT INTO file (...) VALUES (...)
     INSERT INTO note_fts (rowid, plain_text)
     批量 INSERT 该文件的 link（仅 src 侧）/ tag / heading / block_id
   COMMIT
③ 重算「指向该文件」与「该文件指向」的链接状态
     · 出链：用该文件的 target_ref 查 file 表裁决（局部，快）
     · 入链：其他文件中 target_ref 匹配该文件 stem/path/alias 的 link 需重算
       → SQL: UPDATE link SET dst_file_id=?, status='resolved'
              WHERE lower(target_ref) IN (lower(?stem), lower(?path), ...aliases)
                AND status IN ('dangling','ambiguous')
     · 反向：若该文件被删除/重命名，原本 resolved 指向它的 link 需改为 dangling
④ 更新 tag.ref_count（仅受影响的 tag_id）
⑤ **目标**：emit kp://note/updated / kp://link/changed；**当前实现不 emit**（PRD D-76）：前端靠命令返回/改写返回值与 `kp://fs/*`/`kp://index/completed` 刷新；补发或勘误 → M8
```

**增量正确性的关键**：步骤 ③ 的入链重算范围必须精确。若文件名从 `A.md` 改为 `B.md`，则原先匹配 `A` 的 link 要变 dangling，原先匹配 `B` 的 dangling link 要变 resolved。这通过 `fs_ops.rs` 在重命名时传递 `(old_stem, new_stem)` 给索引引擎实现，不做全库扫描。对应 AC-LINK-02 的「未触发全量重建」断言。

### 5.4 文件监听

```rust
pub fn start_watcher(vault: &VaultHandle, queue: IndexQueue) -> Result<RecommendedWatcher> {
    let (tx, rx) = std::sync::mpsc::channel();
    let root = vault.root.clone();

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, Error>| {
        if let Ok(event) = res { tx.send(event).ok(); }
    })?;

    watcher.watch(&root, RecursiveMode::Recursive)?;

    // 独立线程：去抖动 + 归并 + 过滤
    std::thread::spawn(move || {
        let mut buffer: HashMap<PathBuf, DebouncedState> = HashMap::new();
        let mut last_flush = Instant::now();

        loop {
            // 200ms 窗口（EVT-01）
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(event) => {
                    if should_ignore(&event, &root) { continue; }
                    merge_into(&mut buffer, event);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            // 窗口到期 → 冲刷
            if last_flush.elapsed() >= Duration::from_millis(200) && !buffer.is_empty() {
                for (path, state) in buffer.drain() {
                    if let Some(task) = state.into_index_task(&root) {
                        queue.push(task);
                    }
                }
                emit_merged_fs_events(&vault, &state_snapshot);
                last_flush = Instant::now();
            }
        }
    });

    Ok(watcher)
}

/// 单一真相源：遍历（§5.3.2）与监听（§5.4）**必须复用同一份忽略规则**。
/// 否则会出现「遍历跳过但监听不跳过」的索引风暴（例如 git checkout），或反之的索引遗漏。
pub const IGNORED_DIRS: &[&str] = &[".knowlpad", ".obsidian", ".git", "node_modules"];

fn should_ignore(event: &Event, root: &Path) -> bool {
    event.paths.iter().any(|p| {
        // 忽略 .knowlpad/ 自身变更（否则索引写入会触发监听死循环！）
        p.starts_with(root.join(".knowlpad"))
        // 忽略临时文件
        || p.file_name().map(|n| n.to_string_lossy().starts_with(".kp-tmp-")).unwrap_or(false)
        // 忽略 .obsidian/（FR-STORAGE-02）、.git/、node_modules/ 等，与遍历规则一致
        || p.components().any(|c| IGNORED_DIRS.contains(&c.as_os_str().to_string_lossy().as_ref()))
    })
}
```

**事件归并规则（EVT-01）**

| 窗口内的事件序列 | 归并结果 | 理由 |
| --- | --- | --- |
| Create → Modify → Modify | 单次 `Upsert` | 编辑器保存常触发多次 modify |
| Create → Remove | **丢弃**（净效果为无变化） | 临时文件场景 |
| Modify → Remove | `Remove` | 最终状态优先 |
| Remove → Create | `Upsert` | 视为内容替换 |
| Rename(from, to) | `Rename` 任务 | 可复用旧记录的链接裁决，比 Remove+Upsert 快 |

> **死循环防护是本模块最高优先级**：索引写入 `index.db` 位于 `.knowlpad/` 内，而 `.knowlpad/` 在 Vault 根下。若不过滤，每次索引写入都会触发监听 → 再次索引 → 无限循环。`should_ignore` 的第一条规则即为此存在。**M3 必须有针对性测试**：索引进行中人为在 Vault 内修改文件，断言不产生循环。

**inotify watch 上限处理（NFR-PLAT-09）**：Linux 默认 `fs.inotify.max_user_watches` 通常为 8192，大 Vault（数千目录）会耗尽。捕获 `notify::ErrorKind::MaxFilesWatch` 后：① 记录日志 ② 通过 `kp://index/failed` 上报，`detail` 含具体的 `sysctl` 修改建议 ③ 降级为「轮询模式」（每 5s 扫描 mtime），保证功能可用但性能下降。

---

## 6. 关键算法

本章覆盖三个正确性要求最高、一旦出错即损坏用户数据的模块。

### 6.1 批量链接改写器（最高风险模块）

对应 PRD FR-FILE-20~25、FR-TAG-07、SEC-12、NFR-REL-04、AC-FILE-01/02、AC-TAG-02。

#### 6.1.1 两阶段设计：预览与执行分离

改写**必须**分两个 Command 完成（PRD §5.3.3），不允许一步到位：

| 阶段 | Command | 产出 | 副作用 |
| --- | --- | --- | --- |
| 预览 | `link_rewrite_preview` | `preview_id` + 明细（文件数、处数、逐处 diff 片段） | **只读**，写入 `AppState.previews` 缓存（TTL 10 分钟） |
| 执行 | `link_rewrite_apply` | `operation_id` + 结果 | 备份 → 改写 → 重命名 → 重算索引 |

> **重命名与改写同属一次操作**：当改写由重命名/移动触发时，rename 规格随预览一并冻结，并在执行阶段作为同一事务的补偿步骤处理（§6.1.3 步骤 2.5）。**不存在**「只改名不改链接」或「只改链接不改名」的中间态。

分离的理由：① 满足 FR-FILE-21 的用户确认要求 ② 预览阶段的定位结果被冻结，执行阶段直接复用 `span`，**不重新扫描**——避免「预览时看到 N 处、执行时改了 M 处」的不一致 ③ 预览结果可供 UI 展示 diff，用户能真正理解将发生什么。

#### 6.1.2 预览阶段实现

```rust
pub fn build_preview(
    vault: &VaultHandle,
    from_ref: &str,                    // 如 "A" 或 "folder/A"
    to_ref: &str,                      // 如 "B" 或 "folder/B"
    rename_spec: Option<RenameSpec>,   // 由重命名/移动触发时携带，执行阶段纳入同一可回滚操作
) -> Result<RewritePreview> {
    // 1. 从索引库找出全部指向 from_ref 的链接（含 dangling，因为可能刚好要修复）
    let links = dao::link::find_by_target_ref(vault, from_ref)?;

    // 2. 按源文件分组
    let mut by_file: HashMap<i64, Vec<LinkRow>> = HashMap::new();
    for l in links { by_file.entry(l.src_file_id).or_default().push(l); }

    // 3. 逐文件计算精确的替换区间
    let mut edits: Vec<FileEdit> = Vec::with_capacity(by_file.len());
    let mut total_spans = 0;

    for (file_id, file_links) in by_file {
        let file = dao::file::get_by_id(vault, file_id)?;
        let bytes = fs::read(vault.root.join(&file.rel_path))?;

        // 关键：重新解析以获取代码区间，确保排除代码块内的匹配（FR-FILE-24）
        let parsed = parse_note(&bytes);
        let code_spans = collect_code_spans(&bytes);   // 代码块 + 行内代码区间

        let mut spans: Vec<ReplaceSpan> = Vec::new();
        for l in &file_links {
            // 双重校验：索引记录的 span 必须仍与当前文件内容匹配
            // （文件可能在索引后被外部修改 —— 见 6.1.5 陈旧检测）
            let Some(actual) = verify_span(&bytes, l.span, &l.target_ref) else {
                // span 失效 → 从解析结果中按 target_ref 重新定位
                match relocate(&parsed, &l.target_ref, &code_spans) {
                    Some(s) => s,
                    None => continue,   // 确实不存在（已被用户手改），跳过并记录 warning
                }
            };
            // 排除落在代码区间内的匹配
            if code_spans.iter().any(|c| overlaps(c, &actual)) { continue; }
            spans.push(actual);
            total_spans += 1;
        }

        if !spans.is_empty() {
            spans.sort_by_key(|s| s.start);          // 必须排序：从后往前替换
            edits.push(FileEdit { file_id, rel_path: file.rel_path.clone(), spans });
        }
    }

    let preview = RewritePreview {
        preview_id: Uuid::new_v4(),
        from_ref: from_ref.into(),
        to_ref: to_ref.into(),
        rename: rename_spec,           // 冻结 rename 规格，执行阶段直接复用（§6.1.3 步骤 2.5）
        file_count: edits.len(),
        span_count: total_spans,
        edits,
        created_at: OffsetDateTime::now_utc(),
        /// 记录各文件的 mtime，执行时校验是否被改动（6.1.5）
        mtimes: collect_mtimes(&edits, vault)?,
    };
    Ok(preview)
}
```

#### 6.1.3 执行阶段实现

```rust
pub fn apply_preview(
    vault: &VaultHandle,
    preview_id: Uuid,
    cancel: CancellationToken,
) -> Result<RewriteResult> {
    let preview = state.previews.remove(&preview_id)
        .ok_or(AppError::PreviewExpired)?;

    // TTL 校验
    if preview.created_at + Duration::minutes(10) < OffsetDateTime::now_utc() {
        return Err(AppError::PreviewExpired);
    }

    // ── 步骤 1：陈旧检测（6.1.5）──────────────────
    verify_mtimes_unchanged(vault, &preview.mtimes)?;   // 失败 → E_REWRITE_FAILED，不改任何文件

    let op_id = Uuid::new_v4();
    let backup_dir = vault.root.join(".knowlpad/backup")
        .join(format!("{}", op_id));

    // ── 步骤 2：备份（必须先于任何写入，SEC-12）────
    // 备份失败 → E_BACKUP_FAILED，操作中止，磁盘零改动
    fs::create_dir_all(&backup_dir)?;
    let mut backed_up: Vec<PathBuf> = Vec::new();
    for e in &preview.edits {
        let src = vault.root.join(&e.rel_path);
        let dst = backup_dir.join(&e.rel_path);
        if let Err(err) = fs::create_dir_all(dst.parent().unwrap()).and_then(|_| fs::copy(&src, &dst)) {
            cleanup_backup(&backed_up);          // 回滚已备份的（仅删备份，不动原文件）
            return Err(AppError::BackupFailed { path: e.rel_path.clone(), source: err });
        }
        backed_up.push(src);
    }

    // ── 步骤 2.5：若本次操作由重命名/移动触发，先执行 rename ──────
    // 顺序理由（FR-FILE-22）：rename 与链接改写必须同属一次可回滚操作。
    //   先 rename：若 rename 失败，磁盘上尚无任何链接被改写，直接中止即可；
    //   若先改写后 rename，rename 失败会留下「链接已指向 B、文件仍叫 A」的大规模悬空链接。
    let renamed: Option<RenameSpec> = match preview.rename.clone() {
        Some(spec) => {
            let from = vault.root.join(&spec.from);
            let to = vault.root.join(&spec.to);
            if let Err(err) = fs::rename(&from, &to) {
                cleanup_backup(&backed_up);
                return Err(AppError::IoFailure(format!("重命名失败，未改写任何链接：{err}")));
            }
            Some(spec)
        }
        None => None,
    };

    // 统一的失败补偿：回滚已改文件 + 撤销 rename；两者都失败则返回 RollbackFailed
    let compensate = |modified: &[PathBuf], renamed: &Option<RenameSpec>| -> Result<()> {
        let mut failures: Vec<(PathBuf, io::Error)> = Vec::new();
        if let Err(e) = rollback_all(vault, &backup_dir, modified) { failures.push((backup_dir.clone(), e)); }
        if let Some(spec) = renamed {
            let to = vault.root.join(&spec.to);
            let from = vault.root.join(&spec.from);
            if let Err(e) = fs::rename(&to, &from) { failures.push((to, e)); }
        }
        if failures.is_empty() { Ok(()) }
        else { Err(AppError::RollbackFailed { failures, backup_dir: backup_dir.clone() }) }
    };

    // ── 步骤 3：逐文件原子改写 ────────────────────
    let mut modified: Vec<PathBuf> = Vec::new();
    for e in &preview.edits {
        if cancel.is_cancelled() {
            compensate(&modified, &renamed)?;               // NFR-REL-10
            return Err(AppError::Cancelled);
        }
        let path = vault.root.join(&e.rel_path);
        match rewrite_file(&path, &e.spans, &preview.from_ref, &preview.to_ref) {
            Ok(()) => modified.push(path),
            Err(err) => {
                // 全有或全无：回滚全部已改文件，并撤销 rename（NFR-REL-04 / FR-FILE-22）
                compensate(&modified, &renamed)?;
                return Err(AppError::RewriteFailed {
                    failed_path: e.rel_path.clone(),
                    rolled_back: modified.len(),
                    source: err,
                });
            }
        }
        emit_progress(op_id, modified.len(), preview.edits.len());
    }

    // ── 步骤 4：保留备份供用户回滚，登记 operation_id（含 rename 规格）──
    // 备份不立即删除：FR-FILE-21 允许用户事后 link_rewrite_rollback；
    // link_rewrite_rollback 必须同时撤销 rename（先改回链接，再把文件改回原名）。
    register_operation(op_id, backup_dir.clone(), modified.clone(), renamed);

    Ok(RewriteResult { operation_id: op_id, file_count: modified.len(), span_count: preview.span_count })
}

/// 单文件改写：从后往前替换，保证前面的 span 偏移不失效
fn rewrite_file(path: &Path, spans: &[ReplaceSpan], from: &str, to: &str) -> Result<()> {
    let mut bytes = fs::read(path)?;
    // spans 已按 start 升序 → 反向遍历
    for s in spans.iter().rev() {
        // 仅替换 target_ref 子区间，保留 [[ ]]、别名、锚点（FR-FILE-23）
        let new_seg = build_replacement(&bytes[s.target_start..s.target_end], from, to);
        bytes.splice(s.target_start..s.target_end, new_seg.bytes().copied());
    }
    atomic_write(path, &bytes)?;      // §6.3
    Ok(())
}
```

#### 6.1.4 替换内容构造（保留别名与锚点）

`build_replacement` 必须只改目标引用部分：

| 原链接 | `from = "A"`, `to = "B"` | 结果 |
| --- | --- | --- |
| `[[A]]` | 目标 = `A` | `[[B]]` |
| `[[A\|我的别名]]` | 目标 = `A` | `[[B\|我的别名]]` ← **别名保留** |
| `[[A#某标题]]` | 目标 = `A` | `[[B#某标题]]` ← **锚点保留** |
| `[[A#^bid]]` | 目标 = `A` | `[[B#^bid]]` |
| `[[folder/A]]` | `from = "folder/A"`, `to = "folder/B"` | `[[folder/B]]` |
| `![[A]]` | — | `![[B]]` ← **嵌入前缀 `!` 保留** |

实现要点：`ReplaceSpan` 记录的 `target_start..target_end` **仅覆盖 `#` 之前、`[[` 或 `![[` 之后的那一段**，不包含 `[[`、`#`、`|`、`]]`。因此替换天然是局部的，无需字符串解析。这是 §5.1.1 中 `span` 设计的直接收益。

#### 6.1.5 陈旧检测（防 TOCTOU）

预览与执行之间可能间隔数秒（用户在看确认对话框），期间文件可能被外部修改。若不检测，`span` 偏移会错位，导致**改写位置错误、损坏无关内容**——这是最危险的失败模式。

```rust
fn verify_span(bytes: &[u8], span: Span, expected_target: &str) -> Option<ReplaceSpan> {
    // 校验 span 位置的实际内容是否仍是预期的 target_ref
    let actual = bytes.get(span.target_start..span.target_end)?;
    if !eq_ignore_ascii_case_bytes(actual, expected_target.as_bytes()) {
        return None;   // 位置内容不符 → span 已失效
    }
    // 校验前后定界符仍是 [[ 与 ]]/# /|
    if !ends_with_open_bracket(bytes, span.target_start) { return None; }
    Some(/* 完整 ReplaceSpan */)
}

fn verify_mtimes_unchanged(vault: &VaultHandle, mtimes: &HashMap<String, i64>) -> Result<()> {
    let mut changed = Vec::new();
    for (rel, expected) in mtimes {
        let actual = fs::metadata(vault.root.join(rel))?.modified_ms()?;
        if actual != *expected { changed.push(rel.clone()); }
    }
    if !changed.is_empty() {
        return Err(AppError::RewriteFailed {
            failed_path: changed.join(", "),
            rolled_back: 0,
            source: io::Error::new(io::ErrorKind::Other,
                "文件在预览后已被外部修改，请重新执行操作"),
        });
    }
    Ok(())
}
```

双重保护：mtime 整体校验（快速失败）+ 逐 span 内容校验（精确定位）。任一失败都不改动磁盘。

#### 6.1.6 回滚实现

```rust
fn rollback_all(vault: &VaultHandle, backup_dir: &Path, modified: &[PathBuf]) -> Result<()> {
    let mut failures = Vec::new();
    for path in modified {
        let rel = path.strip_prefix(&vault.root)?;
        let backup = backup_dir.join(rel);
        if backup.exists() {
            // 用原子写入恢复，保证回滚过程本身也是崩溃安全的
            if let Err(e) = atomic_write(path, &fs::read(&backup)?) {
                failures.push((path.clone(), e));
            }
        }
    }
    if !failures.is_empty() {
        // 回滚失败是最严重的状态：必须在 UI 显著提示并保留备份目录
        tracing::error!(?failures, "链接改写回滚失败，备份保留于 {:?}", backup_dir);
        return Err(AppError::RollbackFailed { failures, backup_dir: backup_dir.to_path_buf() });
    }
    Ok(())
}
```

> **回滚失败的处理**：这是唯一无法保证「用户数据完好」的路径。此时**必须**：① 返回专用错误码（在 PRD §5.2 的 `E_REWRITE_FAILED` 基础上扩展 `context.rolled_back` 与 `context.backup_dir`）② UI 弹出不可忽略的模态提示，明确告知哪些文件可能不一致、备份在何处 ③ 写入 ERROR 级日志。**禁止**静默降级为普通失败提示。

### 6.2 路径安全校验

对应 PRD SEC-02、AC-SEC-01、威胁 T-03/T-04。

```rust
pub struct PathGuard {
    /// 规范化后的 Vault 根（含符号链接解析）
    canonical_root: PathBuf,
}

impl PathGuard {
    /// 校验相对路径并返回安全的绝对路径
    pub fn resolve(&self, rel_path: &str) -> Result<PathBuf> {
        // ① 拒绝空路径
        if rel_path.is_empty() {
            return Err(AppError::PathOutsideVault("路径为空".into()));
        }

        // ② 拒绝绝对路径（AC-07：除 Vault 注册接口外一律相对路径）
        let p = Path::new(rel_path);
        if p.is_absolute() || rel_path.starts_with('/') || rel_path.contains(':') {
            return Err(AppError::PathOutsideVault("不接受绝对路径".into()));
        }

        // ③ 拒绝 NUL 字节（截断攻击）
        if rel_path.bytes().any(|b| b == 0) {
            return Err(AppError::PathEscapeDeny("路径含非法字符".into()));
        }

        // ④ 逐段检查，拒绝 "." 与 ".."（规范化前拦截，防止依赖平台规范化行为）
        for comp in p.components() {
            match comp {
                Component::ParentDir => {
                    return Err(AppError::PathOutsideVault("路径不得包含 ..".into()))
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(AppError::PathOutsideVault("不接受绝对路径".into()))
                }
                Component::CurDir => {
                    return Err(AppError::PathEscapeDeny("路径不得包含 .".into()))
                }
                Component::Normal(seg) => {
                    let s = seg.to_string_lossy();
                    // 段级校验：非空、非纯点号、不含平台非法字符
                    if s.is_empty() || s.trim_end_matches('.') .is_empty() {
                        return Err(AppError::InvalidFilename(s.into_owned()));
                    }
                    validate_segment(&s)?;      // FR-FILE-12 的字符集与保留名检查
                }
            }
        }

        // ⑤ 拼接并规范化（词法层面）
        let joined = self.canonical_root.join(p);
        let lexical = lexical_normalize(&joined);

        // ⑥ 前缀校验（词法层面第一道）
        if !lexical.starts_with(&self.canonical_root) {
            return Err(AppError::PathOutsideVault("路径越界".into()));
        }

        // ⑦ 符号链接解析后再次校验（关键：防 T-04 逃逸）
        //    仅在路径已存在时才能 canonicalize；不存在时用「最近的已存在祖先」策略
        let canonical = canonicalize_existing(&lexical)?;
        if !canonical.starts_with(&self.canonical_root) {
            tracing::warn!(?lexical, ?canonical, "符号链接指向 Vault 外，已拒绝");
            return Err(AppError::PathEscapeDeny("符号链接指向知识库外部".into()));
        }

        Ok(canonical)
    }
}

/// 路径可能尚不存在（新建文件），逐级向上找到已存在的祖先做 canonicalize
fn canonicalize_existing(path: &Path) -> Result<PathBuf> {
    let mut tail = Vec::new();
    let mut cur = path.to_path_buf();
    loop {
        match fs::canonicalize(&cur) {
            Ok(c) => {
                let mut full = c;
                for t in tail.iter().rev() { full = full.join(t); }
                return Ok(full);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                match (cur.file_name(), cur.parent()) {
                    (Some(name), Some(parent)) => {
                        tail.push(name.to_os_string());
                        cur = parent.to_path_buf();
                    }
                    _ => return Err(e.into()),
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
}
```

**为什么需要七步而非「一次 canonicalize + 前缀检查」**：

| 单独手段 | 可被绕过的方式 |
| --- | --- |
| 仅 `canonicalize` + 前缀检查 | 新建文件时目标不存在，`canonicalize` 直接失败（`NotFound`），若因此放行则绕过全部检查 |
| 仅词法检查 `..` | 符号链接：`vault/link` → `/etc`，词法上完全合法 |
| 仅 `starts_with` | Windows 下 `C:\vault` 与 `C:\vault-evil` 的字符串前缀关系；必须先规范化再比较**路径组件** |

七步中 ④ 拦截词法穿越、⑦ 拦截符号链接逃逸、⑥ 用组件级前缀比较拦截同前缀目录混淆。三者互补，缺一不可。

**审计要求**：全部拒绝路径（⑥⑦ 触发）必须写入 WARN 级日志，含 `lexical` 与 `canonical` 两个值。这既是安全审计线索，也是排查误拦截的依据。

**残留竞态（TOCTOU）**：`canonicalize` 校验通过到实际读写之间仍存在窗口，攻击者可在窗口内替换符号链接。缓解：① 校验后尽量以「已打开的句柄」或「canonical 父目录 + 末段」方式操作；② POSIX 下对末段使用 `O_NOFOLLOW`；③ Windows 下使用 reparse-point 语义打开。该残留风险登记为 `TR-10`（附录 C），不承诺完全消除。

### 6.3 原子写入

对应 PRD NFR-REL-01/02、§6.2.1 协议、AC-REL-01。

```rust
pub fn atomic_write(target: &Path, content: &[u8]) -> Result<()> {
    let parent = target.parent().ok_or_else(|| AppError::IoFailure("无父目录".into()))?;

    // 临时文件必须与目标同目录 —— 跨文件系统的 rename 不是原子操作
    let tmp = parent.join(format!(
        ".kp-tmp-{}-{}",
        std::process::id(),
        Uuid::new_v4().simple()
    ));

    // 步骤 1-3：写入 + fsync
    let written = (|| -> Result<()> {
        let mut f = OpenOptions::new()
            .write(true).create_new(true)     // create_new：临时文件名冲突即报错，不覆盖
            .open(&tmp)?;
        f.write_all(content)?;
        f.flush()?;
        f.sync_all()?;                        // 数据落盘，而非仅在 OS 缓存
        Ok(())
    })();

    // 记录目标文件原有权限位：直接给临时文件设 0600 会在 rename 后
    // **静默改变用户文件的权限**，因此改为「先记录、切换后恢复」。
    #[cfg(unix)]
    let prev_perms = fs::metadata(target).ok().map(|m| m.permissions());

    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);        // 步骤 7：异常清理
        return Err(e);
    }

    // 步骤 4：备份由调用方负责（批量改写场景），单文件保存场景依赖 base_mtime 冲突检测

    // 步骤 5：rename（平台差异见下）
    if let Err(e) = platform::fs_atomic::replace(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }

    // 步骤 6：fsync 父目录，确保目录项本身落盘
    //   缺少此步：断电后文件内容在盘上，但目录项丢失 → 文件"消失"
    if let Ok(dir) = fs::File::open(parent) {
        #[cfg(unix)]
        let _ = dir.sync_all();
        // Windows 上目录 fsync 无对应 API，依赖 NTFS 日志保证
    }

    // 恢复目标文件原有权限位（新建文件不适用，保持平台默认 + umask）
    #[cfg(unix)]
    if let Some(p) = prev_perms {
        let _ = fs::set_permissions(target, p);
    }

    Ok(())
}
```

**平台差异（`platform/fs_atomic.rs`，对应 RISK-09）**

| 平台 | `rename` 目标已存在时的行为 | 实现 |
| --- | --- | --- |
| POSIX（Linux/macOS） | 原子替换，旧目标被丢弃 | 直接 `fs::rename` |
| Windows | 目标存在时 `MoveFileEx` 需 `MOVEFILE_REPLACE_EXISTING` 标志；`std::fs::rename` 在 Rust 中已使用该标志，**但**目标为只读或被占用时失败 | 先尝试 `fs::rename`；失败且为 `AlreadyExists`/`PermissionDenied` 时，走「备份旧文件 → rename → 失败则还原备份」的三段式 |

```rust
#[cfg(windows)]
pub fn replace(tmp: &Path, target: &Path) -> Result<()> {
    match fs::rename(tmp, target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
            // 目标被占用（如另一程序打开）→ E_FILE_LOCKED，不强行处理
            Err(AppError::FileLocked(target.display().to_string()).into())
        }
        Err(e) => {
            // 其他失败：tmp 已在上层清理，target 未被触碰 → 原内容完整保留
            Err(e.into())
        }
    }
}
```

> **实现决策（登记为 §12 勘误 D-17）**：上表「三段式（备份旧文件 → rename → 失败则还原备份）」与紧随其后的代码示例（PermissionDenied ⇒ `E_FILE_LOCKED`）**互相矛盾**。
> 实现采用**代码示例**的语义：目标被占用时**不强行替换**，返回 `E_FILE_LOCKED`（PRD §5.2，423）并保持旧内容完整。
> 理由：目标被占用时，用备份文件去 rename 覆盖**同样会失败**，三段式不产生额外成功率，却引入「备份残留」与「还原也可能失败」两个新失败面。
> 实现见 `crates/kp-domain/src/fs_atomic.rs`。

**崩溃安全性论证**（对应 AC-REL-01）：

| 崩溃时刻 | 磁盘状态 | 结果 |
| --- | --- | --- |
| 步骤 1-3 之间 | `target` 完整旧内容；`tmp` 部分写入 | ✅ 旧内容完整。`tmp` 残留在**用户目录**内（非 `.knowlpad/`），启动时按 `.kp-tmp-*` 模式清理 |
| 步骤 3 后、5 前 | `target` 完整旧内容；`tmp` 完整新内容 | ✅ 旧内容完整，`tmp` 清理 |
| 步骤 5 执行中 | rename 是原子的：要么旧、要么新 | ✅ 不存在中间态 |
| 步骤 5 后、6 前 | 文件内容在盘上，目录项可能未落盘 | ⚠️ 断电可能"丢失"新文件，但**旧内容或新内容二者之一完整**，不会出现半截文件。这满足 NFR-REL-01 的要求 |

> **临时文件位置的权衡**：`.kp-tmp-*` 必须与目标同目录（否则 rename 非原子）。这意味着用户目录中会短暂出现临时文件。缓解：① `create_new` 避免命名冲突 ② 命名含 PID + UUID 便于识别与清理 ③ 启动时扫描 Vault 清理残留 ④ 文件监听中过滤 `.kp-tmp-` 前缀（§5.4）避免触发索引。

### 6.4 回收站追加日志与可取消批删除（M7，勘误 D-68）

**清单是追加日志，不是整表 JSON**：`.knowlpad/trash/manifest.json` 仍用此文件名，但内容为 JSONL——每行一个独立 JSON 对象。最少定义三类行：`intent`（含 `v`、`kind`、`trashId`、`originalRelPath`、`isDir`、`deletedAtMs`、`trashRelPath`）、`commit`（`v`、`kind`、`trashId`）、`abort`（回滚完成，同 commit 的引用字段）。批作业的子项可用带 `parentTrashId` 的行追踪，但对外的 `TrashItem` 仍是一条顶层记录。写入用 `OpenOptions::create(true).append(true)`：若尾行没有换行先补换行，再写完整 JSON 行和 `\n`，随后 `sync_data`/`sync_all`；清单新建后对父目录做可用的 fsync（Windows 无目录 fsync API，依赖 NTFS 日志，平台差异如实记录）。**不得**为追加读回整份数组再重写，也不走临时文件替换；这条是 PRD §6.2.1 的明示例外（D-68）。

**崩溃协议**：
1. 先追加 `intent` 并 fsync → 再移动实体（目录可整体 rename；可取消批作业按子项）→ 成功后追加 `commit` 并 fsync。
2. 启动读清单按行独立解析，坏行/半行跳过并计入 `TrashPage.warnings`，不阻断其余条目与后续追加；读失败报权限/IO 错误，不能当作空清单。
3. 对只有 `intent` 没有 `commit` 的项：原路径仍在且回收站副本不在 ⇒ 追加 `abort`（无移动）；原路径已不在且回收站副本在 ⇒ 追加 `commit`（自愈）；两边都在或都不在 ⇒ 不擅自删除任何一边，保留原样并给可见告警/待恢复诊断。
4. 没有 `intent` 的回收站目录不能被静默删；给可见异常告警并保留原文件。验收须覆盖在 intent 后/移动后/commit 前强杀以及在回滚中强杀；不得只在同一个函数的 `Err` 分支测回滚。

**可取消批作业（FR-TRASH-10）**：前端生成活动作业内唯一的 `operation_id`（1–128 个 `[A-Za-z0-9_-]`），调用 `trash_delete_batch` 并监听 `kp://trash/progress { operationId, phase, done, total }`（`phase ∈ moving|rollingBack`；按≥100ms 节流，事件只作 UI，不替代命令结果）。取消调用 `trash_delete_cancel { operation_id }`：停止后续移入，逐项把已移入实体恢复到原路径（原字节一致）并追加回滚/`abort` 记录；**只有全部已移项回滚完成，原批命令才以 `E_CANCELLED` 结束、取消命令才返回 `null`**。回滚失败返回 `E_*`，不得冒充成功；未知或已结束的 `operation_id` 幂等返回 `null`。批作业中间状态不得出现在 `trash_list`，只有顶层 `commit` 完成才成一条 `TrashItem`（`isDir`/`childCount`/`sizeBytes` 与实际一致）。

**实现注记（2026-12-24）**：可取消批作业只写一个顶层 `TrashRecord` 的 `intent` → 逐项创建目录/`rename` 文件 → `remove_dir_all` 空原目录 → `commit`，没有写 `parentTrashId` 子行。取消或失败时 `rollback_processed` 逆序逐项恢复并 `append_abort`；`trash_delete_cancel` 等 `finished` 后才返回。启动 `recover_manifest` 对「pending + is_dir + 原目录与回收站目录同时存在」的半批窗口调用 `rollback_partial_batch`（全批 rename 不会两边都在），一边存在仍按既有 commit/abort。`trash_index::sync_deleted` / `sync_restored` 在删除/恢复成功链里同步 `apply_changes` 并 emit `kp://fs/*`（目录则枚举全部文件）；同步刷新失败只记 WARN 并等 watcher 补偿，不把已成功的文件操作回滚掉。

**恢复契约**：`trash_restore` 默认 `on_conflict=fail`；`renameNew` 在原目录内选第一个未占用 `<stem> N.<ext>`；`{ targetDir }` 只接受已存在、经 SEC-02 路径守卫的 Vault 相对目录并保留原名，目标占用同样 `E_TRASH_RESTORE_CONFLICT`。所有分支均不覆盖，不提供 overwrite。恢复/永久删除/清空均须让 `index.db` 的索引与链接最终与实际一致（FR-TRASH-05/11）；不能只等 watcher 的偶然时序。

---

## 7. 前端架构

### 7.1 状态管理分层

Pinia 4.x（仅 ESM）。按**数据归属**而非按视图划分 store，避免同一数据在多处重复缓存导致不一致。

| Store | 归属 | 数据内容 | 失效策略 |
| --- | --- | --- | --- |
| `useVaultStore` | 全局 | 当前 Vault 信息、Vault 列表、索引状态 | `kp://vault/changed`、`kp://index/*` |
| `useFileTreeStore` | Vault | 树节点（虚拟滚动数据源）、展开/折叠状态 | `kp://fs/*` 四个事件 → 局部节点增删改 |
| `useEditorStore` | Vault | 打开的标签页列表、活动标签、各标签的脏标记与滚动位置 | 用户操作；`kp://fs/removed` 时关闭对应标签 |
| `useNoteStore` | Vault | 已加载笔记的内容缓存（LRU，上限 20 篇） | `kp://note/updated`、`kp://fs/modified` |
| `useLinkStore` | Vault | 当前笔记的反链/出链（仅当前笔记，不全局缓存） | `kp://note/updated`、`kp://link/changed` |
| `useTagStore` | Vault | 标签树（含计数） | `kp://note/updated`、`kp://link/changed` |
| `useSearchStore` | 瞬时 | 查询串、结果、分页、加载态 | 每次查询整体替换 |
| `useGraphStore` | 瞬时 | 图谱数据、过滤条件、cytoscape 实例引用 | 视图关闭时**必须**置空并 destroy 实例（AC-GRAPH-04） |
| `usePreferenceStore` | 全局 | 全部偏好项（本地镜像） | 写入时防抖 500ms 提交（PERF-06） |
| `usePaletteStore` | 全局 | 注册的命令列表、最近使用 | 命令注册在模块初始化时静态完成 |

> **事件订阅注记（2026-12-30，PRD D-76）**：`kp://vault/changed`/`kp://note/updated`/`kp://link/changed` 当前**不 emit**；上表为目标契约，对应 store 仍保留订阅。当前实际刷新路径为命令返回 + `kp://fs/*`/`kp://index/completed`；是否补发或正式改写数据流 → **M8** 复评。

#### 7.1.1 缓存一致性规则

| 约束 | 内容 |
| --- | --- |
| `ST-01` | **同一份数据只在一个 store 中持有权威副本**。视图组件通过 getter 派生，不得自行缓存到 `ref` |
| `ST-02` | 事件驱动的失效必须**局部化**：`kp://note/updated { rel_path }` 只失效该笔记相关的缓存，禁止全量刷新（否则大库下每次保存都会引发整树重渲染） |
| `ST-03` | `useNoteStore` 用 LRU 限制内存（20 篇），超出淘汰最久未访问且非脏的项；脏项**禁止**淘汰（会丢用户输入） |
| `ST-04` | 全部 store 的 action 中调用 IPC 时**必须**处理错误分支（ERR-01），失败时回滚乐观更新或标记错误态 |
| `ST-05` | 禁止在 store 中直接 `invoke`，必须经 `core/ipc/`（FE-04） |

#### 7.1.2 乐观更新与冲突

编辑保存采用**悲观**策略（不乐观更新），因为 `note_write` 有 `base_mtime` 冲突检测：

```typescript
// features/editor/composables/useNoteSave.ts
async function save(note: OpenNote): Promise<SaveOutcome> {
  try {
    const res = await ipc.noteWrite({
      relPath: note.relPath,
      content: note.buffer,
      baseMtime: note.loadedMtime,     // 冲突检测依据
    });
    note.loadedMtime = res.newMtime;
    note.dirty = false;
    return { kind: 'saved' };
  } catch (err) {
    const e = asKpError(err);
    if (e.code === 'E_WRITE_CONFLICT') {
      // FR-EDITOR-34：外部修改冲突，交 UI 弹三选项
      return { kind: 'conflict', externalMtime: e.context.externalMtime };
    }
    if (e.code === 'E_IO_FAILURE') {
      note.dirty = true;               // 内容不丢（NFR-REL-08 / AC-REL-04）
      return { kind: 'failed', error: e };
    }
    throw e;                           // 其余错误上抛，由全局错误处理记录
  }
}
```

### 7.2 Markdown 渲染管线

```
笔记原文（string）
   │
   ▼
① markdown-it 15.0.2 解析 → HTML 字符串
   │   配置：html: true（允许原始 HTML，但下一步净化）
   │         linkify: false（wikilink 由自定义插件处理，且 linkify 是 DoS 面之一）
   │         typographer: false（smartquotes 是 DoS 面之一，见 SEC-03）
   │   自定义插件：wikilink 规则、tag 规则、block-id 锚点、frontmatter 剥离
   ▼
② DOMPurify 3.5.1 净化 → 安全 HTML
   │   配置逐次传参（禁止 setConfig，SEC-01）
   │   ADD_ATTR: ['data-kp-link','data-kp-tag','data-kp-anchor']  ← 供点击委托识别
   │   FORBID_TAGS: ['script','iframe','object','embed','form','input','style']
   │   FORBID_ATTR: ['onerror','onclick','onload', ...全部 on*]
   │   ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|asset|tauri):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i
   ▼
③ 远程图片处理（SEC-08）
   │   遍历 <img>，src 为 http(s):// 的替换为占位组件（data-kp-remote-src 暂存）
   │   ⚠️ 应用内**永不加载**远程图片：点击占位符时仅调用系统浏览器打开该 URL
   │      （经 Rust 侧 open_external 的 http/https/mailto 白名单；前端 shell:allow-open 仅 https/mailto），应用进程保持零网络请求（AC-SEC-03）
   │   本地附件 src 转为 asset:// 协议（需在 tauri.conf.json 配置 assetProtocol 及其 scope）
   │   全部 <img> 设 referrerPolicy="no-referrer"、loading="lazy"
   │   data: URI 策略：**移除 src** 并标记 \`data-kp-blocked="inline"\`
   │     （DOMPurify 对 img 的 DATA_URI_TAGS 默认放行 data:；SVG 形态可携带脚本，故显式阻止）
   ▼
④ 插入 DOM（v-html 到此才允许使用）
   │
   ▼
⑤ 事件委托（不在每个链接上绑定监听器）
       容器级 click 监听 → 读 data-kp-* → 分派至路由/命令
```

**性能与安全的双重考量**

| 措施 | 理由 |
| --- | --- |
| `linkify: false` + `typographer: false` | 这两个选项正是 markdown-it DoS 漏洞（CVE 修复项）的触发面。本产品用 wikilink 而非自动 URL 识别，关闭它们既减少攻击面又提升解析速度 |
| 净化配置逐次传参 | 直接对应 PRD FR-EDITOR-42 与 v5 记录的 DOMPurify `setConfig()` 绕过漏洞 |
| 事件委托 | 一篇 5000 字笔记可能含数百个链接/标签，逐个绑定监听器会造成内存与性能问题；委托到容器只需一个监听器 |
| 渲染结果缓存 | 同一笔记内容未变时缓存净化后 HTML（以 content 哈希为键，LRU 20 项），避免滚动/切换标签时重复渲染 |
| **禁止**在 Web Worker 中渲染 | Worker 无 DOM，DOMPurify 需要 DOM 环境。若用 `jsdom` 模拟反而引入新依赖与不一致风险 |

### 7.3 虚拟滚动实现

PERF-02 要求文件树、搜索结果、反链列表、回收站、标签笔记列表在 > 200 项时启用虚拟滚动。

| 列表 | 数据规模 | 行高 | 方案 |
| --- | --- | --- | --- |
| 文件树 | 可达 10 万节点 | 固定 28px | **扁平化 + 虚拟滚动**：树结构展开为一维数组（含 `depth` 与 `visible` 标记），仅渲染可视窗口 ±10 行缓冲 |
| 搜索结果 | 通常 < 1000 | 可变（含片段） | 虚拟滚动 + 动态高度测量缓存 |
| 反链列表 | 可达数千 | 可变（上下文片段） | 同上；片段默认折叠，展开时才测量 |
| 回收站 | 分页 50/页；>200 项时窗口化当前页 | 固定 56px | 分页契约不变；`total > 200` 时对当前页 50 条启用定高窗口化（overscan 4、默认视口 400px），`data-testid=trash-scroll` 上 `data-virtualized=true`（M7-Q10 / D-73） |
| 标签笔记列表 | 可达数千 | 固定 32px | 固定高度虚拟滚动 |

**文件树扁平化的关键**（AC-FILE-06 要求 10 万节点 50 FPS）：

```typescript
interface FlatNode {
  key: string;          // rel_path，作为虚拟滚动的稳定 key
  depth: number;
  name: string;
  kind: 'folder' | 'note' | 'attachment' | 'other';
  expanded: boolean;    // 仅 folder 有意义
  visible: boolean;     // 父链全部展开时为 true
  childCount?: number;
}

// 折叠/展开 = 更新 expanded + 重算后续节点的 visible（O(子树大小)）
// 过滤 = 重算 visible（匹配节点及其祖先链可见）
// 虚拟滚动只消费 visible === true 的项构成的数组
```

不采用递归组件（`<TreeNode>` 自嵌套）的原因：10 万节点下 Vue 的组件实例开销（每实例约 1–2KB）会直接吃掉数百 MB 内存，且 diff 成本随树深增长。扁平数组 + 虚拟滚动的内存占用与节点总数无关，只与可视行数有关。

### 7.4 编辑器内核适配层

见 §2.2 的 `KpEditorAdapter` 接口。补充实现约束：

| 约束 | 内容 |
| --- | --- |
| `ED-01` | 适配器**必须**在 `destroy()` 中释放全部资源（DOM 监听器、定时器、编辑器实例）。标签页关闭与视图卸载时调用 |
| `ED-02` | `on('change')` 回调必须节流（≤ 60Hz），避免每次按键触发 store 更新与脏标记计算 |
| `ED-03` | 链接/标签补全的触发逻辑在适配器**外部**实现（`composables/useSuggest.ts`），通过 `triggerSuggest` 与 `insertLink` 与内核交互。理由：补全数据来自 IPC，与内核无关，复用可避免 M8 换内核时重写 |
| `ED-04` | 快捷键注册走 `core/shortcut`（平台映射，NFR-PLAT-07），适配器不自行绑定 `keydown` |
| `ED-05` | MVP 的 `md-editor-v3` 与正式版 CodeMirror 6 **不共存于同一构建**：通过构建时环境变量 `VITE_EDITOR_ENGINE` 选择，避免包体膨胀与行为分歧 |
| `ED-06` | **代码高亮不引入任何第三方独立高亮库**（`shiki`/`highlight.js`/`prismjs` 等）。MVP 阶段用 `md-editor-v3` 内置高亮；M8 起编辑态用 `@codemirror/language` 的 `syntaxHighlighting()`、阅读态用 `@lezer/highlight` 的 `highlightCode()`，二者共用 `core/theme/` 的同一套 CSS 变量（`HL-05`）。切换内核时必须同步移除前一阶段的高亮实现与样式（`HL-06`），避免遗留死代码 |

### 7.5 前端性能预算

> ⚠️ **与「暂不考虑打包体积」的关系**（2026-09-20 决策）：下表中**首屏 JS / 懒加载 chunk 两项预算予以保留**。
> 理由：这两项度量的是**加载与解析耗时**，是达成 G1（冷启动 ≤3s）、G6（1 万条列表 ≥55fps）的手段，
> 而非「分发体积」约束。已解除约束的是**安装包分发体积**（jieba 词典 5MB 全量内置、
> `[profile.release]` 的 `opt-level` 由 `"s"` 改为 `3`，见 §3.5.1、`DEBT-03`）。
> **维护者不得以「不考虑体积」为由删除本节**——删除会使 G1 失去可度量的守护手段。

| 指标 | 预算 | 守护手段 |
| --- | --- | --- |
| 首屏 JS 体积（gzip） | < 400KB | `codeSplitting` 拆分；vendor 分离；CI 记录体积趋势，超预算 10% 告警 |
| 懒加载 chunk 单个体积（gzip） | < 200KB（D-67 改按 gzip 口径；vendor-graph 实测 gzip 170.25KB，原 556.76KB） | 图谱（cytoscape）单独 chunk，仅打开时加载 |
| 组件重渲染 | 输入时 < 3 个组件 | Vue DevTools Profiler 抽查；用 `shallowRef` 存大对象 |
| 内存（标准库，5 标签） | < 300MB（NFR-PERF-13） | 笔记 LRU 20、图谱实例 destroy、事件监听注销（EVT-05） |
| 长任务 | 无 > 200ms 的主线程任务 | 大计算（如 10 万节点扁平化）分片 + `requestIdleCallback` |

---

## 8. IPC 实现

Command 与事件清单见 PRD §5.3/§5.4（不重复）。本章定义**实现方式与契约同步机制**。

### 8.1 Rust 侧 Command 实现范式

```rust
// commands/note.rs —— 薄壳层，严格遵循 RS-01（≤30 行、无业务逻辑）

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteWriteArgs {
    pub rel_path: String,
    pub content: String,
    pub base_mtime: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub rel_path: String,
    pub new_mtime: i64,
    pub bytes_written: usize,
}

#[tauri::command]
pub async fn note_write(
    state: tauri::State<'_, AppState>,
    args: NoteWriteArgs,
) -> Result<WriteResult, AppError> {
    let vault = state.vault.read().await.clone().ok_or(AppError::VaultNotOpen)?;
    // 全部业务逻辑在 domain 层（RS-01/02）
    domain::note_io::write(&vault, &args.rel_path, args.content.as_bytes(), args.base_mtime).await
}
```

**范式约束**

| 约束 | 内容 |
| --- | --- |
| `CMD-01` | Command 函数体只做：取 `AppState` → 参数校验（类型层面已由 serde 完成）→ 调 `domain` → 返回。禁止出现 `if` 业务分支、SQL、`fs::` 调用 |
| `CMD-02` | 入参统一包裹为单一 `Args` 结构体（而非多个位置参数），便于向后兼容地新增可选字段 |
| `CMD-03` | serde 属性统一：Rust 侧 `#[serde(rename_all = "camelCase")]`，前端 TS 用 camelCase。与 PRD §5.1 `IPC-02`（v2.1 已修正为 camelCase）一致——理由见 §8.4 |
| `CMD-04` | 全部 Command 为 `async fn`（即使内部无 await），统一由 tokio 调度，避免同步 Command 阻塞 IPC 线程（AC-04） |
| `CMD-05` | 错误返回 `Result<T, AppError>`，`AppError` 实现 `serde::Serialize`，序列化为 PRD §5.2 的 `KpError` 结构 |
| `CMD-06` | 写操作 Command（PRD §5.3 标注 ⚠️ 的 **24** 个）必须在入口处记录 INFO 级审计日志（操作类型 + 相对路径 + 结果，**不含内容**，SEC-09） |

### 8.2 AppError 与错误码映射

```rust
// error.rs
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("当前没有打开的知识库")]
    VaultNotOpen,

    #[error("知识库路径不存在或不可访问：{0}")]
    VaultPathInvalid(String),

    #[error("操作路径超出知识库范围")]
    PathOutsideVault(String),

    #[error("路径包含非法内容")]
    PathEscapeDeny(String),

    #[error("文件不存在：{0}")]
    FileNotFound(String),

    #[error("目标已存在：{0}")]
    FileExists(String),

    #[error("文件已被外部修改，请选择处理方式：{rel_path}")]
    WriteConflict { rel_path: String, external_mtime: i64 },

    #[error("文件被其他程序占用：{0}")]
    FileLocked(String),

    #[error("文件超过大小上限（{limit} MB）：{path}")]
    FileTooLarge { path: String, limit: u64 },

    #[error("没有访问该文件的权限：{0}")]
    PermissionDenied(String),

    #[error("文件名不合法：{0}")]
    InvalidFilename(String),

    #[error("读写失败：{0}")]
    IoFailure(String),

    #[error("批量改写失败，已回滚 {rolled_back} 个文件：{failed_path}")]
    RewriteFailed { failed_path: String, rolled_back: usize, #[source] source: io::Error },

    #[error("备份创建失败，操作已中止：{path}")]
    BackupFailed { path: String, #[source] source: io::Error },

    #[error("回滚失败，备份保留于 {backup_dir}")]
    RollbackFailed { failures: Vec<(PathBuf, io::Error)>, backup_dir: PathBuf },

    #[error("预览已过期，请重新执行操作")]
    PreviewExpired,

    #[error("搜索语法错误：{0}")]
    SearchSyntax(String),

    #[error("数据库操作失败：{0}")]
    DbError(String),

    #[error("链接目标存在歧义，请指定具体笔记")]
    LinkAmbiguous,

    #[error("笔记元数据格式有误，已按普通正文处理")]
    ParseFrontmatter(String),

    #[error("恢复失败，原位置已被占用：{0}")]
    TrashRestoreConflict(String),

    #[error("索引签名不匹配，需要重建索引")]
    IndexSignatureMismatch,

    #[error("索引正在进行中，请稍后重试")]
    IndexBusy,

    #[error("更新包签名验证失败，已阻止安装")]
    UpdateSignature,

    #[error("更新包校验和不匹配，已阻止安装")]
    UpdateChecksum,

    #[error("网络不可用，更新检查已跳过")]
    UpdateNetwork(String),

    #[error("操作已取消")]
    Cancelled,

    #[error("内部错误：{0}")]
    Internal(String),

    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),

    #[error(transparent)]
    Tauri(#[from] tauri::Error),
}

impl AppError {
    /// 结构化上下文（写入 KpError.context，供前端做分支处理，见 PRD §5.2）
    pub fn context(&self) -> Option<serde_json::Value> {
        match self {
            Self::RewriteFailed { failed_path, rolled_back, .. } => Some(serde_json::json!({
                "failedPath": failed_path, "rolledBack": rolled_back,
            })),
            Self::RollbackFailed { failures, backup_dir } => Some(serde_json::json!({
                "failedCount": failures.len(),
                "backupDir": backup_dir.to_string_lossy(),
            })),
            Self::BackupFailed { path, .. } => Some(serde_json::json!({ "path": path })),
            Self::FileTooLarge { path, limit } => Some(serde_json::json!({ "path": path, "limit": limit })),
            Self::WriteConflict { rel_path, external_mtime } => Some(serde_json::json!({
                "relPath": rel_path, "externalMtime": external_mtime,
            })),
            _ => None,
        }
    }

    /// 映射为 PRD §5.2 的错误码（前端契约）
    pub fn code(&self) -> &'static str {
        match self {
            Self::VaultNotOpen => "E_VAULT_NOT_OPEN",
            Self::VaultPathInvalid(_) => "E_VAULT_PATH_INVALID",
            Self::PathOutsideVault(_) => "E_PATH_OUTSIDE_VAULT",
            Self::PathEscapeDeny(_) => "E_PATH_ESCAPE_DENY",
            Self::FileNotFound(_) => "E_FILE_NOT_FOUND",
            Self::FileExists(_) => "E_FILE_EXISTS",
            Self::WriteConflict { .. } => "E_WRITE_CONFLICT",
            Self::FileLocked(_) => "E_FILE_LOCKED",
            Self::FileTooLarge { .. } => "E_FILE_TOO_LARGE",
            Self::PermissionDenied(_) => "E_PERMISSION_DENIED",
            Self::InvalidFilename(_) => "E_INVALID_FILENAME",
            Self::IoFailure(_) => "E_IO_FAILURE",
            Self::RewriteFailed { .. } => "E_REWRITE_FAILED",
            Self::BackupFailed { .. } => "E_BACKUP_FAILED",
            Self::RollbackFailed { .. } => "E_REWRITE_FAILED",   // 复用码，context 区分
            Self::PreviewExpired => "E_PREVIEW_EXPIRED",
            Self::SearchSyntax(_) => "E_SEARCH_SYNTAX",
            Self::SearchTooBroad(_) => "E_SEARCH_TOO_BROAD",   // 2026-10-15 裁定①：范围太大不再复用语法码
            Self::DbError(_) | Self::Sqlite(_) => "E_DB_ERROR",
            Self::LinkAmbiguous => "E_LINK_AMBIGUOUS",
            Self::ParseFrontmatter(_) => "E_PARSE_FRONTMATTER",
            Self::TrashRestoreConflict(_) => "E_TRASH_RESTORE_CONFLICT",
            Self::IndexSignatureMismatch => "E_INDEX_SIGNATURE_MISMATCH",
            Self::IndexBusy => "E_INDEX_BUSY",
            Self::UpdateSignature => "E_UPDATE_SIGNATURE",
            Self::UpdateChecksum => "E_UPDATE_CHECKSUM",
            Self::UpdateNetwork(_) => "E_UPDATE_NETWORK",
            Self::Cancelled => "E_CANCELLED",
            Self::Internal(_) | Self::Tauri(_) => "E_INTERNAL",
        }
    }
}

/// 序列化为前端 KpError
impl serde::Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("KpError", 4)?;
        st.serialize_field("code", &self.code())?;
        st.serialize_field("message", &self.to_string())?;          // 中文用户提示（ERR-02）
        st.serialize_field("detail", &format!("{self:?}"))?;        // 技术细节，仅入日志
        st.serialize_field("context", &self.context())?;            // 结构化上下文
        st.end()
    }
}
```

> **`message` 与 `detail` 的分离**（对应 PRD ERR-02）：`message` 由 `thiserror` 的 `#[error("...")]` 提供，必须是**中文、非技术、含可操作建议**；`detail` 是 `Debug` 输出，仅写日志与开发者工具，UI 不展示。这条分离纪律保证了用户看到的提示可读，同时开发者能拿到完整堆栈信息。

### 8.3 前后端契约同步（防止类型漂移）

74 个 Command × 各自的入参/返回类型与 15 个事件，手工维护 TS 与 Rust 两份定义**必然**产生漂移。采用**手写 + CI 契约校验（2026-12-30 增强，D-75）**：

```
Rust command 签名 / Args 结构体 / 返回结构体 / `kp://` emit
   │
   │  【M0 决策】手写维护（不引入 codegen，见下方决策）
   ▼
src/core/ipc/*.ts（手写，经 core/ipc 类型安全封装）
   │
   │  CI 门禁 17：IPC 契约一致性校验（命令名 + 参数 + 返回结构 + 事件双向 + FE-04 直接 invoke）
   ▼
解析 Rust 签名/serde 结构体与 TS call/callVoid/类型声明/监听名 → 任一漂移即 CI 失败
```

```javascript
// scripts/verify-ipc-contract.mjs + scripts/lib/ipc-contract-*.mjs（CI 门禁 17）
// 1. 命令名：TS 调用的命令必须对应 Rust #[tauri::command]；也不允许 src/**/*.ts 绕过封装直接 invoke（FE-04）
// 2. 参数：按 Rust 签名区分扁平参数（snake_case→camelCase）与单 Args 结构体；校验 TS invoke 顶层键、必填/可选、{ args } 包装错位、重复键、动态非字面量参数
// 3. 返回：按 TS call<T>/callVoid 类型递归比对 Rust 返回结构（camelCase）、嵌套字段、标量类型、untagged 联合；callVoid 必须对应 Rust ()
// 4. 事件：Rust 非测试源码 kp:// 字面量（当前 10）⊆ PRD §5.4（15）；未 emit 走白名单并说明；TS EMITTED_EVENT_NAMES=Rust；TS 监听名合法（当前 9 名）
// 5. 自检：--self-test 15/15（解析 + 参数漂移/Args 字段漂移/扁平被 args 包装/返回顶层与嵌套字段漂移/标量类型漂移/callVoid 错配/未知事件/监听拼错/白名单缺失与陈旧/EMITTED 漂移反例）
```

> **边界（如实登记，不夸大）**：TS 实际消费字段的正确性由门禁 1 typecheck 保障（门禁 17 只比对 TS 声明的返回类型与监听事件名）；嵌套入参对象键不递归校验（TS 多以变量传参，如 filters/options/rename）；动态事件名无法静态抽取；事件载荷字段不校验（只做事件名双向）；**4 处** TS 可选性宽松（`vault_list[].pinned`、`index_status.warnings`、`system_info.globalDbRebuilt/globalDbDegraded`）仅告警不阻断（2026-12-30 复评 I-5：`link_outgoing[].anchorMissing` 已改必填，提示由 5 条降为 4 条）。2026-12-30 本地运行：`--self-test` 15/15；正常检查 Rust 命令 74 / TS 调用 74 / Rust 事件 10 / PRD 事件 15 / TS 监听 9，0 error，4 条可选性提示；5 项未 emit 事件白名单及说明见 PRD D-76。
>
> **M0 决策（2026-09-25）：不引入 codegen 工具，采用「手写 `commands.ts` + CI 契约校验」。**
> 依据：`tauri-specta` 稳定版 `1.0.2` 依赖 `tauri ^1.2.4`（Tauri 1.x，与本项目 Tauri 2.11.6 不兼容）；支持 Tauri 2 的 `2.0.0-rc.25` 仍是**预发布**，违反本项目「禁用预发布依赖」纪律（§3.5 纪律 1）。故按备选思路行事，但不实现自研宏 codegen，而以**命令名 + 参数 + 返回结构 + 事件双向契约**（门禁 17）防止漂移；待 `tauri-specta 2.x` 正式发布后再评估替换。风险项 `TR-01` 据此关闭。

### 8.4 命名风格的统一决策

PRD §5.1 的 `IPC-02` 原写「字段名统一 `snake_case`（serde 默认）」，而 Tauri 生态与 Vue/TS 惯例是 camelCase。二者必须择一，本文档做出**明确决策，PRD 已于 v2.1 同步修正**：

| 层面 | 规范 | 理由 |
| --- | --- | --- |
| Rust 结构体字段 | `snake_case`（Rust 语言惯例） | 符合 `cargo clippy` 与 Rust 社区规范 |
| **IPC 传输的 JSON 键** | **`camelCase`**（通过 `#[serde(rename_all = "camelCase")]`） | 前端 TS 直接消费，符合 JS 惯例；避免前端到处写 `rel_path` |
| TS interface 字段 | `camelCase` | 与传输格式一致，无需转换层 |
| Command 名 | `snake_case`（如 `note_write`） | Tauri 惯例，且 Command 名不是数据字段 |
| Event 名 | `kp://<域>/<事件>` kebab-case | PRD §0.2 已定 |

> **PRD 修正留痕**：PRD §5.1 `IPC-02` **已于 v2.1 修正**为「字段名在 IPC 传输中使用 camelCase（Rust 侧通过 `serde(rename_all = "camelCase")` 映射），Rust 结构体内部字段名保持 snake_case」。此修正记入 §12 勘误表 D-16。

---

## 9. 安全实现

威胁模型与安全需求见 PRD §6.3（15 项威胁、16 条 SEC 需求）。本章定义**四层防护的具体实现**。

### 9.1 第 1 层：进程与权限边界

#### 9.1.1 Capabilities 最小权限白名单

```json
// src-tauri/capabilities/default.json（2027-01-01，M8-A1/T3；D-81/D-86：收窄为 3 项）
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Knowl Pad 主窗口最小权限集（SEC-05 / AC-SEC-02）",
  "windows": ["main"],
  "permissions": [
    "core:event:default",
    "core:window:allow-destroy",
    "dialog:allow-open"
  ]
}
```

**明确不授予**（对应 SEC-05、AC-SEC-02）：

| 权限 | 拒绝理由 |
| --- | --- |
| `fs:*`（全部） | 违反 PRD AC-01。全部文件操作走自定义 Command，统一施加 §6.2 路径校验与 §6.3 原子写入。若授予 `fs` 插件权限，一旦前端出现 XSS，攻击者可直接读写任意文件 |
| `shell:*`（含 `shell:allow-open`、`allow-execute`、`allow-spawn`） | M8-A1/T3 已移除 `shell:allow-open`（前端无直调，外链由 Rust `open_external` 承接）；无执行外部程序需求，等同 RCE 面；caps-audit 禁止 shell:* 回归 |
| `process:*`（含 `process:allow-restart`、`allow-exit`） | M8-A1/T3 已移除 `process:allow-restart`（更新后重启归 M9，届时按 SEC-05 复审加回）；无强制退出需求；caps-audit 禁止 process:* 回归 |
| `http:*` / `fetch` | 应用无任意网络请求需求；唯一的对外请求（更新检查）由 updater 插件在其自身权限内完成 |
| `core:webview:allow-create-webview-window` | 无多窗口需求（分栏在同一 Webview 内实现） |
| `notification:*` | V1.0 不使用系统通知 |
| `core:default` / `core:path:default` / `core:window:default` / `core:webview:default` | 会夹带 devtools toggle、window/path/webview 的默认能力；前端实际只需 `core:event:default` 与 `core:window:allow-destroy`（关窗刷盘，P1-06）。D-73 已移除 |
| `opener:*` | AC-SEC-02 / P0-07：本地文件 `file_reveal`、附件 `attachment_open`、外部 URL `open_external` 与远程图片占位点击都由 Rust 侧自定义 Command 调 opener 插件实现，**不向前端授予 opener 能力**；caps-audit 捕获任何 opener 回归 |
| `dialog:allow-message` / `dialog:allow-ask` / `dialog:allow-confirm` | 当前只用 `dialog:allow-open` 选择文件/目录；确认类交互由应用自绘 UI 完成，不授予更多 dialog 能力 |
| `updater:default` | 自动更新实现归 M9；当前 capabilities 不授予，启用时需按 SEC-05/AC-SEC-02 复审 |

> **外部链接协议白名单在 Rust 侧**：M8-A1/T3 后前端不再拥有 `shell:allow-open`；笔记中的外部链接由 Rust 侧 `open_external`（白名单 `http`/`https`/`mailto`）交系统浏览器打开，不限定协议时 `file://`、`smb://`、自定义协议 URL 可能被用于本地资源探测或协议处理器攻击，故该白名单仍是安全关键。
>
> **2026-12-30 P0-07 收窄与审计（D-73 / D-77）**：`capabilities/default.json` 已从旧白名单（含 `core:default`/`core:path:default`/`core:window:default`/`core:webview:default`/`dialog:allow-message|ask|confirm`/`updater:default`/`opener:default` 等）先收窄为 5 项；**2027-01-01 M8-A1/T3 再收窄为 3 项**（见下）；`tests/security/caps-audit.mjs` 做**精确白名单**校验 + 30 项反向自检（缺/多权限、`opener` 回归即使被误加白名单也失败、CSP 逐指令、WebView2 四 flags、前端 `@tauri-apps` 导入白名单、生成产物校验）。2026-12-30 本地实测自检 **30/30**、生成产物 **4 份（含 release 1 份）全部无 opener** 已校验。
>
> **措辞边界（2026-12-30 复评 I-4；2027-01-01 更新）**：2026-12-30 当时实际生效 5 项（含 `shell:allow-open` 仅 https/mailto 与 `process:allow-restart` 两项预留能力）；**2027-01-01 M8-A1/T3（D-81/D-86）已按业主裁定移除这两项，当前实际生效 3 项**（`core:event:default`、`core:window:allow-destroy`、`dialog:allow-open`），且不允许对象权限声明；caps-audit 白名单与反向自检已同步（自检 30/30）。
>
> **2026-12-31 业主确认（PRD D-81）**：**M8 首批收窄为 3 项**（保留 `core:event:default`、`core:window:allow-destroy`、`dialog:allow-open`；移除 `shell:allow-open`、`process:allow-restart`）；M9 更新链路需要重启时再按 SEC-05 加回并复审。**2027-01-01 已在 M8-A1 实施（D-86）**：当前 3 项；已同步 `caps-audit` 白名单/反向自检、AC-SEC-02 证据与 §6.3 权限措辞。

#### 9.1.2 CSP 配置

```json
// src-tauri/tauri.conf.json（节选）
{
  "app": {
    "security": {
      "csp": {
        "default-src": "'self'",
        "script-src": "'self'",
        "style-src": "'self' 'unsafe-inline'",
        "img-src": "'self' asset: http://asset.localhost https://asset.localhost",
        "font-src": "'self'",
        "media-src": "'self' asset: http://asset.localhost https://asset.localhost",
        "connect-src": "'self' ipc: http://ipc.localhost",
        "object-src": "'none'",
        "base-uri": "'self'",
        "form-action": "'none'",
        "frame-ancestors": "'none'"
      },
      "dangerousDisableAssetCspModification": false,
      "freezePrototype": false
    },
    "withGlobalTauri": false
  }
}
```

| 指令 | 说明 |
| --- | --- |
| `script-src 'self'` | **无 `unsafe-inline`、无 `unsafe-eval`**（SEC-13）。这是对抗 XSS 的最后一道防线：即使 DOMPurify 被绕过，内联脚本也无法执行 |
| `style-src` 含 `unsafe-inline` | Vue 与 Tailwind 运行时需要注入 style；这是**已知妥协**，风险低于 script 内联（CSS 注入的主要危害是 UI 欺骗与数据外泄，后者已被 `img-src`/`connect-src` 限制）。记录于 §13.3 技术债 |
| `img-src` / `media-src` 只含本地与 asset | 直接对应 SEC-08/D-56：远程图片/媒体应用内**始终不加载**，远程 URL 在渲染前替换为占位符；不保留无必要的 data:/blob:（D-68）。本地附件经 asset 双源加载 |
| `connect-src` 只留 IPC | `self`/`ipc:`/`http://ipc.localhost` 是 Tauri IPC 必需；M7 删除 `gitee.com`（更新实现/源在 M9 另按需登记，D-68） |
| `font-src 'self'` | 不保留未使用的 `data:`；若确有内嵌字体必须另证并登记（D-68） |
| `object-src 'none'` / `frame-ancestors 'none'` / `form-action 'none'` | 关闭插件对象、禁止被 iframe 嵌套、禁止表单提交到外部 |
| `withGlobalTauri: false` | 不注入全局 `window.__TAURI__`，前端只能通过打包进来的 `@tauri-apps/api` 模块访问，缩小暴露面 |

> **`dangerousDisableAssetCspModification: false`**：保持 Tauri 自动为 `asset:` 协议追加 CSP 白名单的行为。若设为 `true`，需手工维护 asset 协议白名单，易漏配导致图片无法显示。
>
> **M7 实施状态（D-68，2026-12-23）**：上面是已裁定的 CSP 目标值；当前 `tauri.conf.json` 仍含 `gitee.com` 与 data:/blob:，要在 M7-4 收紧并跑正向回归、AC-SEC-02/03 实测后才算达标。
>
> **2026-12-25 更新**：CSP 已按上表收紧。AC-SEC-03 两轮探针发现 WebView2 进程约 5 分钟一次 `substrate.office.com` 背景 sign-in HTTPS 外连（绕过 CDP/代理，仅进程级 TCP 可见）；生产 `additionalBrowserArgs` 增加未公开的 `msOneAuthWAM` 后，第 3 轮 10 分钟探针 CDP/代理/TCP 均 0 外连并通过。证据与 flag 风险见 [M7安全验收证据-2026-12-24.md](./history/M7安全验收证据-2026-12-24.md)。
>
> **2026-12-30 更新（P0-07 / D-73）**：CSP 维持上表；`additionalBrowserArgs` 保留 `msOneAuthWAM` 并追加 `msLazyLoadOneAuthInWebView,msLoadOneAuthInBackground,msForceOneAuthWAM`（AC-SEC-03 最终 exe 探针所需，caps-audit 锁定这四个 flag），另保留 M5 基线 `--in-process-gpu --enable-low-end-device-mode`。
>
> **2026-12-31 更新（AC-SEC-03 复测新发现 → 生产配置修复）**：以 release 测量构建把 WebView2 流量真实导入本地代理后，600s 探针捕获 3 条**后台** CONNECT：`config.edge.skype.com:443`（×2，启动后 1–2s，Edge 实验/配置）与 `edge.microsoft.com:443`（×1，t+60s，组件更新）；均被本地代理 502 拒绝，**无实际外连**（CDP external 0、TCP external 0），但“零外部请求”判定不通过（`perf/m7-sec03-zero-network-2026-12-31-attempt1-proxy-background.json`）。此前 12-25/27 探针的 WebView2 环境变量代理参数实际被 wry 忽略、TCP 采样又漏掉短连接，故未暴露。已给生产 `additionalBrowserArgs` 追加 Chromium 开关 `--disable-background-networking --disable-component-update`（与 `rawtonic` PR #926 同口径），`tests/security/caps-audit.mjs` 同步锁定这两个开关（自检 30→**32/32**）；重建产品 exe `506B9BD5…`/14863360B 与测量构建后，2 分钟烟测 proxy=0，10 分钟正式复测结果见 §12.9 / M7 报告 §9.2。`capabilities/default.json` 已收窄为 §9.1.1 的 5 项白名单（`core:window:allow-destroy` 支撑关窗刷盘；`shell:allow-open`/`process:allow-restart` 为 SEC-05 允许的预留能力、前端无直调，M8/M9 复评是否移除）；`tests/security/caps-audit.mjs` 精确白名单 + 30 项反向自检通过（2026-12-30 本地实测 30/30，生成产物 **4 份（含 release 1 份）全部无 opener** 已校验）；本地全量 20/20 门禁通过（最终干净提交复跑见 perf 门禁报告），**CI/Platform Smoke 已通过（PR #193，5/5 checks success）**。

### 9.2 第 2 层：路径与文件系统边界

实现见 §6.2 `PathGuard`。补充**调用点强制约束**：

| 约束 | 内容 |
| --- | --- |
| `PATH-01` | `PathGuard` 实例**只能**由 `VaultHandle` 构造，且构造时 `canonical_root` 已由 `vault_open` 校验。**禁止**任何 domain 函数接收裸 `&Path` 后自行拼接 |
| `PATH-02` | `domain/` 与 `storage/` 中**禁止**出现 `fs::read` / `fs::write` / `File::open` 的直接调用，必须经 `note_io.rs` 或 `fs_ops.rs` 的封装函数（这些函数内部调用 PathGuard）。通过 `clippy` 自定义 lint 或 grep 门禁在 CI 中检查 |
| `PATH-03` | 全部路径参数在 IPC 边界即为 `String` 类型的相对路径，进入 domain 后第一步就转为经校验的 `PathBuf`。**禁止**在业务逻辑中途传递未校验的字符串路径 |
| `PATH-04` | 回收站、备份目录的路径由 `vault.rs` 统一生成（`.knowlpad/trash/`、`.knowlpad/backup/`），不接受外部输入拼接 |

**CI 门禁**（对应 PATH-02）：

```bash
# 检查 domain/storage 中是否存在裸文件 IO（排除 note_io.rs / fs_ops.rs / platform/）
grep -rn --include='*.rs' -E 'std::fs::(read|write|remove_file|rename|copy|create_dir)' \
     src-tauri/src/domain src-tauri/src/storage \
  | grep -v -E 'note_io\.rs|fs_ops\.rs|path_guard\.rs' \
  && echo "❌ 发现绕过封装的文件 IO" && exit 1 || echo "✅ 路径封装检查通过"
```

### 9.3 第 3 层：内容渲染边界

实现见 §7.2 渲染管线。补充净化配置的**集中管理**：

```typescript
// core/markdown/sanitize.ts —— 全项目唯一的净化入口
import DOMPurify, { type Config } from 'dompurify';

const SANITIZE_CONFIG: Config = Object.freeze({
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input',
                'button', 'textarea', 'select', 'style', 'link', 'meta', 'base'],
  FORBID_ATTR: ['onerror', 'onclick', 'onload', 'onmouseover', 'onfocus',
                'onblur', 'onsubmit', 'onchange', 'oninput', 'srcdoc', 'formaction'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|asset|tauri|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  ADD_ATTR: ['data-kp-link', 'data-kp-tag', 'data-kp-anchor', 'data-kp-remote-src',
             'target', 'rel', 'referrerPolicy', 'loading'],
  ADD_TAGS: ['img'],           // 允许 img（但 src 受 ALLOWED_URI_REGEXP 与远程处理约束）
  KEEP_CONTENT: true,          // 移除标签但保留其文本内容（避免内容凭空消失）
  RETURN_DOM: false,
  RETURN_TRUSTED_TYPE: false,
  // 明确不使用 setConfig（SEC-01 / FR-EDITOR-42）
});

/** 全项目唯一的 HTML 净化入口。禁止在任何其他位置直接调用 DOMPurify。 */
export function sanitizeHtml(dirty: string): string {
  // 配置逐次传参，不使用持久化 API
  return DOMPurify.sanitize(dirty, SANITIZE_CONFIG);
}

// 启动时的一次性自检：验证净化器确实生效（防止依赖被替换或配置失效）
export function selfTest(): void {
  const probes = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(2)>',
    '<iframe src="https://evil.example"></iframe>',
    '<a href="javascript:alert(3)">x</a>',
    '<svg onload=alert(4)>',
    '<div onclick=alert(5)>x</div>',
  ];
  for (const p of probes) {
    const out = sanitizeHtml(p);
    if (/script|iframe|onerror|onclick|onload|javascript:/i.test(out)) {
      // 净化失效是安全关键故障：阻断应用启动而非静默继续
      throw new Error(`DOMPurify 自检失败，输入 ${p} 净化后仍含危险内容：${out}`);
    }
  }
}
```

**启动自检的设计意图**：依赖升级、配置误改、甚至供应链投毒都可能导致 DOMPurify 静默失效。`selfTest()` 在应用启动时执行，**失败即抛错阻断启动**（而非记录警告后继续）——因为此时继续运行等于把全部用户暴露于 XSS。对应 AC-SEC-01 的自动化验证。

### 9.4 第 4 层：更新与供应链边界

#### 9.4.1 更新签名验证

```rust
// domain/update.rs（基于 tauri-plugin-updater）
pub async fn check_and_install(app: &AppHandle, force: bool) -> Result<UpdateOutcome> {
    // 1. 拉取 update.json（强制 HTTPS，由 endpoint 配置保证）
    let updater = app.updater_builder()
        .on_download(|event| { emit_download_progress(app, event) })
        .build()?;

    match updater.check().await {
        Ok(Some(update)) => {
            // 2. SemVer 比对由插件内部完成
            if !force && is_skipped_version(&update.version)? {
                return Ok(UpdateOutcome::Skipped);
            }
            // 3. 用户确认（UI 层处理，此处假定已确认）
            // 4. 下载 + 签名验证 + SHA-256 校验
            //    ⚠️ 签名验证由 tauri-plugin-updater 内部强制执行：
            //       它用 tauri.conf.json 中的 pubkey 验证 minisign 签名，
            //       验签失败会返回错误，绝不会返回可安装的 payload。
            //       这是插件的核心安全设计，不可绕过、不可关闭。
            let downloaded = update.download_and_install(|_, _| {}, || {}).await
                .map_err(|e| match classify_update_error(&e) {
                    UpdateErrorKind::Signature => AppError::UpdateSignature,      // AC-UPDATE-02
                    UpdateErrorKind::Checksum  => AppError::UpdateChecksum,       // AC-UPDATE-03
                    UpdateErrorKind::Network   => AppError::UpdateNetwork(e.to_string()),
                    UpdateErrorKind::Other     => AppError::Internal(e.to_string()),
                })?;
            // 5. 清理下载缓存（FR-UPDATE-14）
            cleanup_update_cache(app)?;
            let _ = downloaded;
            Ok(UpdateOutcome::Installed)
        }
        Ok(None) => Ok(UpdateOutcome::UpToDate),
        Err(e) => {
            // FR-UPDATE-11：网络失败静默降级，不弹窗不阻塞启动
            if is_network_error(&e) {
                tracing::debug!(error = %e, "更新检查失败（网络），静默跳过");
                return Ok(UpdateOutcome::NetworkUnavailable);
            }
            Err(e.into())
        }
    }
}
```

**关于 v5 表述的修正**（对应 PRD FR-UPDATE-14 说明、§12 D-01/D-02）：

| v5 §11.7 的表述 | 实际情况 | 本方案的处理 |
| --- | --- | --- |
| 「更新元数据文件使用 **RSA 2048** 数字签名」 | `tauri-plugin-updater` 使用 **minisign/ed25519**，不是 RSA。`update.json` 中各平台的 `signature` 字段是 minisign 签名的 base64 编码 | 修正为 ed25519/minisign；密钥对由 `tauri signer generate` 生成，公钥入 `tauri.conf.json`，**私钥必须离线保管**（CI 中以 secret 注入） |
| 「使用 bsdiff 等二进制差异算法生成 patch」实现增量更新 | Tauri updater **不支持**二进制差分。它下载的是完整安装包（`.msi`/`.dmg`/`.deb`/`.AppImage`/`.tar.gz`） | V1.0 限定**全量更新**。若未来需要增量，需自研差分下载 + 本地重组，成本高，不列入路线图 |
| 「更新失败时**自动回滚到上一版本**，保留最近 1-2 个历史版本快照」 | 安装包替换由操作系统安装器完成。失败时旧版本**未被移除**，因此实际语义是「保持当前版本不变」，不存在"回滚"动作，也没有历史版本快照机制 | 修正为 FR-UPDATE-08「更新失败时保留当前版本可继续使用」。删除"历史版本快照"表述 |
| 「传输层强制 **TLS 1.3**」 | Tauri updater 基于 `reqwest`，TLS 版本由系统/`rustls` 决定，通常支持 1.2 与 1.3，**无法在应用层强制仅 1.3** | 修正为「强制 HTTPS（TLS 1.2+）」，见 SEC-04 |

#### 9.4.2 供应链防护

| 措施 | 实现 | 对应 |
| --- | --- | --- |
| 兼容范围声明 + lockfile 锁定 | `package.json` 声明向后兼容范围（`^`/`~`），**实际版本由 `pnpm-lock.yaml` 锁定**；`Cargo.toml` 声明 caret 范围，`Cargo.lock` 锁定。CI 用 `--frozen-lockfile` 严格按 lockfile 安装，不自行解析新版本。完整策略见 §3.6.1 | SEC-06 |
| Lockfile 入库 | `pnpm-lock.yaml`、`Cargo.lock` **均提交入库**（`.gitignore` 不得排除，§11.7.2）；门禁 8 用 `pnpm install --frozen-lockfile --dry-run` 校验与 manifest 一致 | SEC-06 |
| 升级受控 | 依赖升级是**显式动作**：`pnpm update <pkg>` / `cargo update -p <crate>` → 跑通全部门禁 → lockfile 变更**单独成 commit**。**禁止** CI 用非 frozen 安装，禁止把 lockfile 变更混入功能提交（§3.6.1） | SEC-06 / T-09 |
| 依赖审计门禁 | CI 执行 `pnpm audit --audit-level=high` + `cargo audit`，高危即失败 | SEC-06 / AC-SEC-04 |
| 停更包排除 | `vuedraggable` → `vue-draggable-next`（v5 已确立）；`serde_yaml`（已归档）→ `yaml-rust2`（§3.5.2） | R-16 |
| CI 权限最小化 | `GITEE_TOKEN` 仅授予 `projects` + `releases` 权限（v5 §11.6）；私钥仅在 release job 中以 secret 注入，PR 构建**不注入** | SEC-06 |
| 构建可复现性 | 固定 Node 版本（`.nvmrc`）、固定 Rust toolchain（**仓库根** `rust-toolchain.toml`，使全工作区一致）、`pnpm` 版本由 `packageManager` 字段锁定 | SEC-06 |

```toml
# rust-toolchain.toml（仓库根）—— 固定 Rust 版本，防止 CI 与本地构建差异
# ⚠️ 必须放在仓库根：rustup 按当前目录向上查找，放在 src-tauri/ 会导致
#    在工作区根或 crates/ 下执行 cargo 时使用开发者默认 toolchain（2026-09-30 修正）
# ⚠️ 注意：TOML 注释符是 #，不是 //（本节原稿误用 //，已修正）
[toolchain]
channel = "1.90.0"        # 实际有效 MSRV，由 tauri 2.12 家族决定（2026-09-30 核实）
                          # 注意：Tauri 自身声明的 MSRV 历来低于其实际传递依赖，
                          # 但 2026-09-30 起由 tauri 2.12 家族抬到 1.90（time/image 的 1.88 已不再是约束）。见 DEBT-08
components = ["rustfmt", "clippy", "llvm-tools-preview"]   # llvm-tools 供 cargo-llvm-cov 使用（DEBT-10）
profile = "minimal"
```

### 9.5 日志与隐私

对应 SEC-09、SEC-16、威胁 T-12。

```rust
// 日志初始化（main.rs）
fn init_logging(config_dir: &Path) -> Result<()> {
    let log_dir = config_dir.join("logs");
    fs::create_dir_all(&log_dir)?;

    // 按日滚动，保留 14 天（PRD §2.4.2）
    let file_appender = tracing_appender::rolling::RollingFileAppender::new(
        tracing_appender::rolling::Rotation::DAILY,
        &log_dir,
        "knowl-pad.log",
    );

    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env()
              .unwrap_or_else(|_| "info,tower_http=warn".into()))
        .with(tracing_subscriber::fmt::layer()
              .writer(file_appender)
              .with_ansi(false)
              // 关键：不记录 span 的 Debug 输出，防止意外泄露内容
              .fmt_fields(tracing_subscriber::fmt::format::DefaultFields::new()))
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))  // 仅 debug 构建
        .init();

    // 启动清理：删除 14 天前的日志
    cleanup_old_logs(&log_dir, 14)?;
    // 启动清理：删除 Vault 内残留的 .kp-tmp-* 临时文件（§6.3）
    Ok(())
}
```

**日志内容红线**（`core/logger` 与 Rust 侧共同遵守）：

| 允许记录 | 禁止记录 |
| --- | --- |
| 错误码、错误分类 | 笔记正文（任何片段） |
| 相对路径（**不含** Vault 绝对路径前缀） | frontmatter 内容 |
| 操作类型（read/write/rename/delete/rebuild） | 搜索查询词 |
| 耗时、文件大小、文件数量 | 标签名（可能含敏感信息，如 `#医疗/某疾病`） |
| 版本号、平台、CPU 核数、vault id（或不可逆短哈希） | Vault 绝对路径（任何级别、任何次数都不记录；D-68 删除旧一次例外） |
| 索引统计（各类实体计数） | 偏好设置的具体值 |

**CI 门禁**：grep 检查代码中是否存在将内容写入日志的模式（如 `tracing::*!(?content`、`tracing::*!(%text`），命中即告警。

**零遥测的验证方式**（AC-SEC-03）：在隔离网络环境（如 mitmproxy 透明代理 + 全量流量记录）运行完整功能遍历，断言除更新检查外零对外请求。此测试为**发布门禁**。

---

## 10. 跨平台实现

需求见 PRD §6.4。本章定义实现方式。

### 10.1 平台抽象层

```rust
// platform/mod.rs
pub trait PlatformAdapter {
    /// 原子替换（rename 语义差异，§6.3）
    fn atomic_replace(&self, tmp: &Path, target: &Path) -> Result<()>;
    /// 设置目录权限为仅当前用户可读写（SEC-15）
    fn restrict_dir_perms(&self, path: &Path) -> Result<()>;
    /// 路径显示规范化（Windows 长路径前缀处理）
    fn display_path(&self, path: &Path) -> String;
    /// 在系统文件管理器中显示
    fn reveal_in_file_manager(&self, path: &Path) -> Result<()>;
    /// 换行符默认风格
    fn default_line_ending(&self) -> &'static str;
    /// 原生菜单构建（macOS 需要）
    fn build_menu(&self, app: &AppHandle) -> Option<Menu>;
    /// 文件名非法字符集
    fn invalid_filename_chars(&self) -> &'static [char];
    /// 保留设备名（Windows 特有）
    fn reserved_names(&self) -> &'static [&'static str];
}

#[cfg(target_os = "windows")] pub use windows::WindowsAdapter as Adapter;
#[cfg(target_os = "macos")]   pub use macos::MacosAdapter as Adapter;
#[cfg(target_os = "linux")]   pub use linux::LinuxAdapter as Adapter;
```

**满足 PRD NFR-PLAT-15**：全部平台差异收敛于此，`domain/` 通过 trait 调用，不出现 `#[cfg(target_os)]`。

### 10.2 文件名校验（NFR-PLAT-04：最严格并集）

```rust
/// 三平台非法字符的并集 —— 保证 Vault 可跨平台拷贝
const INVALID_CHARS: &[char] = &[
    '\\', '/', ':', '*', '?', '"', '<', '>', '|',   // Windows 非法
    '\0',                                             // 全平台
    // 控制字符 0x00-0x1F 单独检查
];

/// Windows 保留名（即使 Vault 在 Linux 上也拒绝，保证可迁移性）
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1","COM2","COM3","COM4","COM5","COM6","COM7","COM8","COM9",
    "LPT1","LPT2","LPT3","LPT4","LPT5","LPT6","LPT7","LPT8","LPT9",
];

pub fn validate_filename(name: &str) -> Result<()> {
    // 1. 非空
    if name.is_empty() { return Err(AppError::InvalidFilename("文件名不能为空".into())); }
    // 2. 长度（保留余量给 Vault 路径前缀，NFR-PLAT-10）
    if name.chars().count() > 200 { return Err(AppError::InvalidFilename("文件名过长（上限 200 字符）".into())); }
    // 3. 控制字符
    if name.chars().any(|c| c.is_control()) { return Err(AppError::InvalidFilename("文件名含控制字符".into())); }
    // 4. 非法字符
    if let Some(c) = name.chars().find(|c| INVALID_CHARS.contains(c)) {
        return Err(AppError::InvalidFilename(format!("文件名不得包含字符 '{c}'")));
    }
    // 5. 首尾空格与点号（Windows 会静默去除，导致名称不一致）
    if name.starts_with(' ') || name.ends_with(' ') || name.ends_with('.') {
        return Err(AppError::InvalidFilename("文件名不得以空格开头或以空格/点号结尾".into()));
    }
    // 6. 保留名（含 "CON.md" 这类带扩展名的形式）
    let stem = name.split('.').next().unwrap_or(name);
    if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        return Err(AppError::InvalidFilename(format!("'{stem}' 是 Windows 保留设备名".into())));
    }
    // 7. 全为点号（"." ".." "..."）
    if name.chars().all(|c| c == '.') { return Err(AppError::InvalidFilename("文件名不得仅由点号组成".into())); }
    Ok(())
}
```

> **为什么 Linux 上也执行 Windows 规则**：PRD NFR-PLAT-04 要求 Vault 可在三平台间自由拷贝。若在 Linux 上允许 `CON.md` 或 `a:b.md`，用户拷贝到 Windows 时文件会创建失败或行为异常，且这种损坏发生在软件之外，无法给出提示。**统一取最严格并集**是唯一能保证可迁移性的做法。对应 AC-FILE-03。

### 10.3 文件监听的平台差异

| 平台 | 底层机制 | 已知限制 | 处理 |
| --- | --- | --- | --- |
| Windows | `ReadDirectoryChangesW` | 网络驱动器上事件可能丢失；事件缓冲区溢出时 `notify` 报 `Rescan` | 收到 `Rescan` 时触发全量 mtime 扫描对账 |
| macOS | `FSEvents` | 事件有 ~1s 延迟；同一事件可能重复投递 | 200ms 去抖动窗口 + `pending` HashMap 去重（§5.4）已覆盖 |
| Linux | `inotify` | `max_user_watches` 默认 8192，大 Vault 耗尽；不监听挂载点变化 | 捕获 `MaxFilesWatch` → 上报含 `sysctl` 建议的错误 → 降级轮询模式（§5.4） |

**统一对账机制**：无论平台，每次 Vault 打开时都执行一次 **mtime 对账扫描**（比对索引库记录的 `mtime_ms` 与磁盘实际值），修复监听遗漏导致的索引漂移。这是 NFR-PERF-11 之外的一致性兜底。

### 10.4 打包配置

```json
// src-tauri/tauri.conf.json（bundle 节选）
{
  "bundle": {
    "active": true,
    "targets": "all",
    "identifier": "com.knowlpad.desktop",
    "icon": ["icons/32x32.png", "icons/64x64.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.png", "icons/icon.icns", "icons/icon.ico"],
    "shortDescription": "本地优先的笔记与知识管理软件",
    "longDescription": "Knowl Pad 是一款跨平台本地优先的笔记与知识管理软件，数据完全保存在你的电脑上，以纯 Markdown 文件存储。",
    "category": "Productivity",
    "windows": {
      "wix": { "language": ["zh-CN", "en-US"] },
      "nsis": { "languages": ["SimpChinese", "English"], "installMode": "currentUser" }
    },
    "macOS": {
      "minimumSystemVersion": "12.0",
      "category": "public.app-category.productivity",
      "signingIdentity": null,
      "providerShortName": null,
      "entitlements": null
    },
    "linux": {
      "deb": { "depends": ["libwebkit2gtk-4.1-0", "libgtk-3-0", "libayatana-appindicator3-1"] },
      "appimage": { "bundleMediaFramework": false }
    },
    "createUpdaterArtifacts": true
  }
}
```

| 平台 | 产物 | 说明 |
| --- | --- | --- |
| Windows | `.msi`（WiX）+ `.exe`（NSIS） | NSIS 用 `currentUser` 安装模式，避免要求管理员权限 |
| macOS | `.dmg` + `.app` | `signingIdentity: null` 表示未签名——对应 NFR-PLAT-13，**必须在 README 中明确告知用户 Gatekeeper 绕过方式及风险** |
| Linux | `.deb` + `.AppImage` | ✅ M0 核实：**Ubuntu 22.04 jammy** 与 **Debian 12 bookworm** 均存在 `libwebkit2gtk-4.1-0`、`libgtk-3-0`、`libayatana-appindicator3-1`（`deb.depends` 可直接使用）；**Fedora** 构建期包名按官方 prerequisites：`webkit2gtk4.1-devel`、`libappindicator-gtk3-devel`、`librsvg2-devel`、`openssl-devel`。RPM 运行时依赖由打包器自动推导 |
| 全平台 | updater artifacts | `createUpdaterArtifacts: true` 生成 `.sig` 签名文件与 `latest.json`，供 §9.4 更新流程使用 |

> **macOS 未签名的诚实披露**（NFR-PLAT-13）：无 Apple 开发者账号时，用户下载后首次打开会被 Gatekeeper 拦截。文档中**必须**说明「右键 → 打开」或 `xattr -d com.apple.quarantine` 的操作方式，并**明确告知这会绕过系统安全检查、仅在信任来源时使用**。禁止隐瞒此限制或暗示软件已签名。

**应用图标资源（2026-10-28 落位）**

| 路径 | 作用 |
| --- | --- |
| `assets/brand/knowl-pad-icon.svg` | 1024 viewBox 的可编辑设计源；修改后需重新导出 1024 透明 PNG |
| `assets/brand/knowl-pad-icon-1024.png` | 图标生成输入（1024×1024，透明圆角背景） |
| `assets/brand/knowl-pad-icon-preview.png` | 尺寸、色板与设计语义预览（非运行时资源） |
| `src-tauri/icons/` | 桌面端产物：`.ico`（16–256）、`.icns`（16–1024）、多尺寸 PNG，以及 Windows Store 的 `StoreLogo.png`/`Square*Logo.png` 辅助图标；**不含移动端资源**（本项目不支持移动端） |

> **图标语义**：摊开的象牙色手账 = Markdown 本地笔记 / Pad；青绿晶簇 = 宝石/矿物元素与“笔记结晶为知识”；晶面节点连线 = 双向链接与知识图谱（金色节点代表当前笔记）。

修改图标后运行 `node scripts/gen-icons.mjs`：脚本调用 `tauri icon` 生成各平台资源，只把桌面端文件复制到 `src-tauri/icons/`；复制结果包含 `bundle.icon` 所列的全部尺寸。该脚本是资产生成工具，**不参与 17 项质量门禁**。

> **预览图来源**：`assets/brand/knowl-pad-icon-preview.png` 由一次性 PIL 脚本合成，该脚本**不入库**（内含本机绝对路径，不可移植）；设计原语以本节表格与图标语义为准。

---

## 11. 质量保障与发布

### 11.1 测试分层实现

测试策略见 PRD §8.3。本节定义各层的**技术实现方式**。

| 层级 | 实现要点 |
| --- | --- |
| **Rust 单元测试** | `domain/` 每个模块内嵌 `#[cfg(test)] mod tests`。解析器（`md_parse/`）用 PRD 附录 B 的 25 个用例做数据驱动测试：`#[test] fn b01_simple_wikilink()` ... 每个规则至少一正例一反例（TEST-01）。测试用 `tempfile` 创建临时 Vault，禁止依赖固定路径 |
| **Rust 集成测试** | `src-tauri/tests/` 目录。构造真实临时 Vault → 调用 domain 函数 → 断言数据库状态。覆盖全部 62 个 Command 的正向 + 错误路径（PRD §8.3） |
| **前端单元测试** | `vitest` + `@vue/test-utils` + `jsdom`。`core/utils` 纯函数覆盖率 ≥ 90%；核心组件（编辑器、文件树、搜索、反链面板）必测交互 |
| **契约测试** | `scripts/verify-ipc-contract.mjs` + `scripts/lib/ipc-contract-*.mjs`（§8.3）：命令名、参数键/结构体字段、返回字段递归、事件双向、FE-04 直接 invoke；`--self-test` 15/15 反例自检。CI 门禁 17，防止 TS/Rust 类型/事件/命令数量漂移 |
| **E2E** | `tauri-driver` + `WebDriverIO`。覆盖 PRD §1.3 的 10 个核心场景。**注意**：`tauri-driver` 在 macOS 上支持受限（WebDriver 对 WKWebView 支持不完整），macOS E2E 可能需降级为关键路径人工验证，此限制须在 M0 确认并记录 |
| **安全测试** | `tests/security/`。① 路径穿越：对 §6.2 的六类恶意载荷逐一断言被拦截（AC-SEC-01）② XSS：用 §9.3 的 probe 集断言净化生效（AC-EDITOR-01）③ 零网络请求：mitmproxy 透明代理 + 流量断言（AC-SEC-03）④ Capabilities 审计：解析 `default.json` 断言不含宽权限（AC-SEC-02） |
| **可靠性测试** | `tests/reliability/`。故障注入：用脚本在写入过程中随机 `kill -9`，重启后断言文件完整性（AC-REL-01，1000 次循环）；索引中断恢复（AC-REL-02）；索引重建一致性（AC-REL-03） |
| **性能基准** | `tests/perf/`。用 `scripts/gen-fixture-vault.mjs` 生成标准/大/压力三档数据集，对 PRD §6.1.2 的 16 项指标逐项测量，结果写入 JSON 供 CI 趋势比对（超绝对预算或回退 > 2× 阻断，PERF-08 与勘误 D-15） |
| **扩展语法解析测试** | `tests/fixtures/syntax-compat/`。夹具为**依据 PRD §3.1 规则条款预先固化的结构化断言**（推导流程见 PRD 附录 B），比对「解析器输出 vs 夹具」，断言解析准确率 ≥ 99%（SJ-04）。**不依赖任何外部软件**，同时满足 PRD TEST-05 |

**基准数据集生成**（保证可复现，不入库大文件）：

```javascript
// scripts/gen-fixture-vault.mjs
// 参数：--tier standard|large|stress --out <dir>
// standard: 3000 篇 × 2KB + 15% 附件
// large:    20000 篇 × 4KB
// stress:   100000 篇
// 内容用确定性伪随机（固定 seed）生成，含可控比例的 wikilink、嵌套标签、
// frontmatter、代码块、标题、block id，以覆盖解析器全部分支
```

### 11.2 版本号管理

对应 PRD 无（属技术实现）。继承 v5 §11.1/11.2 的 SemVer 规范，补充**自动同步实现**。

版本号需在**四处**严格一致（v5 §11.2）：

| 位置 | 字段 |
| --- | --- |
| `src-tauri/tauri.conf.json` | `version` |
| `package.json` | `version` |
| `src-tauri/Cargo.toml` | `version` |
| Git Tag | `v<version>` |

```javascript
// scripts/bump-version.mjs —— 由 semantic-release 调用，保证四处同步
// 1. 读取新版本号（来自 semantic-release 的 nextRelease.version）
// 2. 写入 tauri.conf.json（JSON 解析→改 version→序列化，保留格式）
// 3. 写入 package.json（同上）
// 4. 写入 Cargo.toml（用 toml 解析器，仅改 [package].version，不动其他）
// 5. 校验四处一致，不一致则退出码 1
// 禁止手工修改任何一处版本号（v5 §11.2 的要求，用 CI 门禁守护）
```

**CI 门禁**：每次构建校验四处版本号一致，不一致即失败。

### 11.3 Git 提交规范（修正 v5）

v5 §11.3 的表格存在**损坏行与重复段落**（`feat!` 行的表格结构错乱，且整段 Conventional Commits 说明重复出现两次）。修正后的完整规范：

| Commit Type | 版本影响 | 示例 |
| --- | --- | --- |
| `fix:` | PATCH | `fix(editor): 修复代码块高亮异常` |
| `feat:` | MINOR | `feat(graph): 新增知识图谱力导向布局` |
| `perf:` | PATCH | `perf(index): 批量事务提交，索引提速 3×` |
| `refactor:` | 无 | `refactor(file-tree): 重构递归组件为扁平虚拟滚动` |
| `docs:` | 无 | `docs: 更新 PRD §4.5 搜索需求` |
| `chore:` | 无 | `chore(deps): 锁定 Rust 新增依赖版本` |
| `test:` | 无 | `test(md_parse): 补充附录 B 兼容性用例` |
| `build:` / `ci:` | 无 | `ci: 增加构建产物完整性校验` |
| `feat!:` 或含 `BREAKING CHANGE:` 脚注 | MAJOR | `feat!: 重构索引库 schema` / `fix(security)!: 收紧 Capabilities\n\nBREAKING CHANGE: 移除 fs 插件权限` |
| `revert:` | 视被回滚提交 | `revert: feat(graph): ...` |

**scope 约定**（对应 §2.2/§2.3 的模块划分）：`vault` `file` `editor` `link` `search` `graph` `tag` `attach` `palette` `trash` `settings` `update` `index` `parse` `security` `deps` `ci`。

### 11.4 CI/CD 流水线（历史设计：Gitee Go；实际已迁移 GitHub Actions）

v5 §11.5 的 YAML 存在**多处错误**：使用 `github.repository_owner`、`github.event.repository.name`、`github.ref_name` 等 GitHub Actions 变量（在 Gitee Go 中不存在）；`actions-rs/toolchain` 已停更；把 `pnpm ci` 当**依赖安装命令**用（pnpm 无内置 `ci` 子命令，安装应为 `pnpm install --frozen-lockfile`；注意 `pnpm ci` 会回落到运行本项目的门禁聚合脚本，详见 §11.4 修正表）；缺少本文档定义的全部质量门禁。修正版：

> ⚠️ **现状（2026-09-25，附录 D.3）**：Gitee Go 的变量语法（`GITEE_*`/`{GITEE_xxx}`）与流水线模型均与下方 YAML 不兼容，**实际 CI 已迁移至 `.github/workflows/`**（`ci.yml` + `release.yml` + `platform-smoke.yml`，经 `actionlint` 校验），门禁执行 `scripts/run-gates.mjs`。下方 YAML 仅作「门禁与结构设计」的历史留档，不再可直接运行；`DEBT-06` 已关闭。

```yaml
# .gitee/workflows/knowlpad.yml
name: Knowl Pad CI/CD

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

env:
  NODE_VERSION: '24.19.0'
RUST_TOOLCHAIN: '1.90.0'   # 实际 MSRV，由 tauri 2.12 家族决定（2026-09-30 核实，见 DEBT-08）

jobs:
  # ── 阶段 1：静态检查与测试（PR 与 push 均执行）──────────
  quality:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: 安装 pnpm
        uses: pnpm/action-setup@v4
        with: { version: 12.4.1 }

      - name: 安装 Node
        uses: actions/setup-node@v4
        with:
          node-version: ${{ env.NODE_VERSION }}
          cache: pnpm

      - name: 安装 Rust（dtolnay 替代已停更的 actions-rs）
        uses: dtolnay/rust-toolchain@stable
        with:
          toolchain: ${{ env.RUST_TOOLCHAIN }}
          components: rustfmt, clippy, llvm-tools-preview

      - uses: Swatinem/rust-cache@v2
        with: { workspaces: src-tauri }

      - name: 安装 cargo-audit 与 cargo-llvm-cov（门禁 7 与覆盖率门禁所需，均不在 rustup components 中）
        run: |
          cargo install cargo-audit --locked
          cargo install cargo-llvm-cov --locked

      - name: 安装系统依赖（Tauri Linux 构建所需 + 门禁脚本依赖）
        run: |
          sudo apt-get update
          sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
                                  librsvg2-dev patchelf libssl-dev \
                                  ripgrep
          # ripgrep 为门禁 13（命名检查）与路径封装检查脚本的必需依赖。
          # ⚠️ ubuntu-latest runner 不预装 rg；两个脚本已内置依赖守卫，
          #    缺失时会以退出码 2 硬性失败（而非静默通过）。
          rg --version | head -1

      - run: pnpm install --frozen-lockfile          # 修正：不是 pnpm ci

      # ── 17 项质量门禁（PRD §8.4）─────────
      # 单一真相源：本地与 CI 执行同一脚本；下面的分步写法仅供理解门禁构成。
      # 实际 ci.yml 用一行：
      #   - run: node scripts/run-gates.mjs
      - run: pnpm typecheck                            # 门禁 1
      - run: pnpm lint                                 # 门禁 2
      - run: pnpm gate:clippy                          # 门禁 3
      - run: pnpm gate:fmt                             # 门禁 4
      - run: pnpm test:coverage                        # 门禁 5
      - run: pnpm gate:rust-test                       # 门禁 6
      - name: Rust domain 覆盖率门禁（≥ 85%，DEBT-10）
        run: pnpm gate:coverage
      - run: pnpm audit --audit-level=high             # 门禁 7
      - run: cargo audit --file Cargo.lock             # 门禁 7（工作区锁在仓库根）
      - run: pnpm gate:lockfile                        # 门禁 8
      # 门禁 8b（DEBT-28 遗留）：Cargo 解析后的 jieba-rs feature 集合必须与 workspace 声明一致 ——
      # 词典指纹清单里的 features=… 由 build.rs 读 Cargo.toml 得来；两边不一致时指纹会「声称覆盖」一个假集合。
      - run: node scripts/check-jieba-features.mjs --self-test
      - run: node scripts/check-jieba-features.mjs
      - run: pnpm contract:verify                      # 门禁 17：IPC 契约
      - name: 路径封装检查（SEC PATH-02）
        run: bash scripts/check-path-encapsulation.sh
      - name: 命名一致性检查（门禁 13，PRD §0.2）
        run: bash scripts/check-naming.sh              # 扫描禁止写法，命中即失败

      # ── 门禁 9：生产构建 + Vite 8 chunk 完整性校验（§3.4.2 规避手段）──
      - name: 生产构建（重复 3 次比对产物一致性）
        run: |
          for i in 1 2 3; do
            pnpm build
            node scripts/verify-build-integrity.mjs --out dist-$i
            mv dist dist-$i
          done
          node scripts/compare-build-manifests.mjs dist-1 dist-2 dist-3

      # ── 门禁 10/11/12：性能、安全、可靠性 ─────────────
      - run: pnpm fixture:gen -- --tier standard --out /tmp/std-vault
      # 门禁 10（**DEBT-31 后口径**）：测量宿主是 `tests/perf/render-pipeline.perf.spec.ts`（vitest + jsdom），
      # 走的是**生产渲染管线** `src/core/markdown/renderer.ts`（html:true + DOMPurify + 图片策略 + kp-inline + fence 高亮）；
      # 由 `scripts/run-perf.mjs` 拉起并解析 `PERF_METRIC` 行。容差固定在脚本内（2×），不再传 `--max-regression`。
      - run: pnpm test:perf -- --baseline .perf-baseline.json  # CI 仅做相对回退比对；绝对值达标在发布前于专用机器判定（附录 B.5）
      - run: pnpm test:security
      - run: pnpm test:reliability

  # ── 阶段 2：多平台构建与发布（仅 main 分支 push）────────
  release:
    needs: quality
    # ⛔ 已废弃（2026-09-25）：gitee.* 命名空间不存在（Gitee Go 用 GITEE_*）。
    #    本 YAML 已由 .github/workflows/ 取代，此行仅作历史留档（DEBT-06 已关闭）。
    if: gitee.ref == 'refs/heads/main' && gitee.event_name == 'push'
    strategy:
      matrix:
        include:
          - { platform: ubuntu-22.04,  target: x86_64-unknown-linux-gnu }
          - { platform: windows-latest, target: x86_64-pc-windows-msvc }
          - { platform: macos-latest,  target: aarch64-apple-darwin }
          - { platform: macos-13,      target: x86_64-apple-darwin }
    runs-on: ${{ matrix.platform }}
    steps:
      - uses: actions/checkout@v4
      # ...（pnpm/node/rust 安装同上，略）
      - run: pnpm install --frozen-lockfile

      - name: 语义化发版（生成版本号、CHANGELOG、同步四处版本）
        run: pnpm exec semantic-release   # 必须用 exec（本地已锁定的版本）；dlx 会绕过 lockfile
        env:
          GITEE_TOKEN: ${{ secrets.GITEE_TOKEN }}
          # ⚠️ 更新签名私钥仅在此 job 注入，PR 构建不注入（§9.4.2）
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_KEY_PASSWORD }}

      - name: 构建平台安装包
        run: pnpm tauri build --target ${{ matrix.target }}

      - name: 上传至 Gitee Release
        uses: release-files-to-gitee@v1        # 修正：v5 用的 yanglbme/gitee-release-action 需核实可用性
        with:
          gitee_token: ${{ secrets.GITEE_TOKEN }}
          # ⛔ 已废弃（2026-09-25）：Gitee Go 的系统变量是 GITEE_* 形式，引用语法为 {GITEE_xxx}，
          #    不存在 ${{ gitee.* }}；且其流水线不是 GitHub Actions 的 on/jobs/uses 模型。
          #    实际 CI 已迁移至 .github/workflows/（DEBT-06 已关闭，见附录 D.3）。
          #    以下 gitee.* 占位仅作历史留档，不再使用。
          owner: ${{ gitee.repository_owner }}   # ← 待替换为 {GITEE_xxx} 形式
          repo: ${{ gitee.repository_name }}     # ← 待替换为 {GITEE_xxx} 形式
          tag: ${{ gitee.ref_name }}             # ← 待替换为 {GITEE_xxx} 形式
          files: |
            src-tauri/target/${{ matrix.target }}/release/bundle/**/*
            src-tauri/target/${{ matrix.target }}/release/bundle/**/*.sig
```

| 修正项 | v5 的问题 | 本方案 |
| --- | --- | --- |
| 变量命名空间 | 用 `github.repository_owner` / `github.event.repository.name` / `github.ref_name` | 改用 `gitee.*`（**实际变量名需在 M0 按 Gitee Go 官方文档核实**，此处为占位；v5 §11.5 的注意事项本身就承认了这一点但未修正） |
| Rust 安装 | `actions-rs/toolchain@v1`（已停更多年） | `dtolnay/rust-toolchain@stable` |
| 依赖安装 | 把 `pnpm ci` 当**安装命令**用 | `pnpm install --frozen-lockfile`。⚠️ 澄清：pnpm **无内置 `ci` 子命令**（与 npm 的 `npm ci` 不同），故拿它当安装命令是错的；但 `pnpm ci` 本身会回落到运行 `package.json` 的 `ci` **脚本**（本项目的门禁聚合脚本，§3.6），二者用途不同，勿混淆（红线 R-17） |
| 系统依赖 | 完全缺失 → Linux 构建必然失败 | 补齐 `libwebkit2gtk-4.1-dev` 等 |
| 质量门禁 | 仅 `cargo build` + `pnpm build`，无任何测试/审计/lint | 补齐全部 17 项（PRD §8.4 的 13 项 + 4 项扩展） |
| 多平台 | 单 `ubuntu-latest`，却期望产出 `.msi`/`.dmg` → 不可能 | matrix 策略四平台 |
| 构建缓存 | 无 | `Swatinem/rust-cache` + pnpm store 缓存 |
| Release action | `yanglbme/gitee-release-action@main` 可用性未验证 | 标注需 M0 核实；给出 `semantic-release-gitee` 作为备选路径 |

> **诚实声明**：Gitee Go 的具体内置变量名、可用的 action 生态与 GitHub Actions 存在差异，本 YAML 的 `gitee.*` 变量与 `release-files-to-gitee` action **均需在 M0 按 Gitee Go 官方文档核实后替换为准确值**。本方案给出的是结构与门禁的完整设计，而非可直接运行的最终配置。**2026-09-25 更新**：该核实已完成并据此迁移 GitHub Actions（附录 D.3），本段保留为历史决策记录。

### 11.5 发布链路（GitHub Actions + Gitee Release 同步）

发布链路不使用 semantic-release（原因见下方作废说明），现状如下：

| 阶段 | 实现 |
| --- | --- |
| 版本号同步 | `scripts/bump-version.mjs <semver>`：同步 `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml`，并校验三处一致 |
| 触发 | 打 tag（`v*`）或 `workflow_dispatch` |
| 构建 | `.github/workflows/release.yml` 四平台矩阵（Windows / Ubuntu / macOS arm64 / macOS intel），`pnpm tauri build` 产出安装包与 `.sig` |
| updater 元数据 | `scripts/gen-latest-json.mjs` 分平台生成 → `scripts/merge-latest-json.mjs` 合并为 `latest.json` |
| GitHub Release | `gh release create <tag> --notes-file CHANGELOG.md artifacts/*` |
| Gitee Release 同步 | `scripts/publish-gitee-release.mjs` + `scripts/lib/{release-args,release-glob,release-http,gitee-release}.mjs`（Gitee OpenAPI v5；`--verify` 只读联调、`--dry-run` 预演、`--self-test` 自检、按 tag 幂等复用 Release 与跳过已存在附件）。**发布口径（2026-10-13 明确）**：**GitHub Release 是关键路径；Gitee 同步降级为 best-effort** ——① [release.yml](../../.github/workflows/release.yml) 先做凭据前置检查，未配置 `GITEE_TOKEN`/`GITEE_OWNER`/`GITEE_REPO` 时**跳过**，并写 job summary + `::warning` 注解（不再让发布作业整体失败）；② 同步步骤 `continue-on-error: true`、最多重试 **3** 次，**失败不阻断发布**，但必须**显式留痕**（job summary + `::error` 注解）；③ **补偿入口**：`workflow_dispatch` 的 `gitee_only_tag` —— 只走 Gitee（先用 `gh release download` 取回该 tag 的资产，再幂等重跑同步），可安全重复执行；④ **脚本已有自检**：拆分后 `--self-test` 覆盖 CLI 解析 / glob / 资产展开（21 条），拆分本身以 `--dry-run` 输出的逐字节 diff 证明行为等价；⑤ `scripts/**` 已纳入 ESLint 的 `max-lines-per-function`（80）—— 此前被全局 ignores 排除，正是 `main()` 长到 117 SLOC 而无人报警的原因。 |

#### 11.5.1 版本与变更日志自动化（DEBT-11 已关闭）

不引入 semantic-release：改用**零依赖自研脚本**，直接读 `git log` 解析 Conventional Commits（PRD CODE-09）。

| 脚本 | 职责 |
| --- | --- |
| `scripts/changelog.mjs` | 解析 `git log` → 过滤发布提交与 `[skip ci]` → 按「✨ 新功能 / 🐛 问题修复 / ⚡ 性能优化 / ⏪ 回滚」分组，破坏性变更单列；默认打印（dry-run），`--write` 写入 `CHANGELOG.md` 顶部 |
| `scripts/prepare-release.mjs` | 推断递增类型（破坏性→major、feat→minor、其余→patch）→ 调 `bump-version.mjs` 同步 `package.json`/`tauri.conf.json`/`Cargo.toml` 并校验一致 → 写 CHANGELOG → 打印 `git commit/tag/push` 后续命令。**工作区不干净即拒绝**，默认 dry-run |
| `scripts/bump-version.mjs` | 唯一的版本号写入点（四处同步 + 一致性校验） |

人工发布流程：

```bash
pnpm release:prepare            # 预演：看版本推断与 CHANGELOG 预览
pnpm release:prepare -- --write # 落盘：同步版本 + 写 CHANGELOG
git add -A && git commit -m "chore(release): x.y.z"
git tag vx.y.z && git push --follow-tags   # 触发 release.yml
```

> 回归测试：`tests/unit/changelog.spec.mjs`（18 项，覆盖解析/过滤/分组/推断/渲染/插入）；`node scripts/changelog.mjs --self-test` 可在无 git 环境下自检。

> **分发端点约束（2026-09-30）**：GitHub 与 Gitee 两个仓库均为**公开**仓库，因此 updater 可匿名拉取 `latest.json` 与安装包。
> **若任一仓库改为私有，自动更新会静默失效**（私有资产需认证）——改私有前必须先落地公开的替代分发端点，见 PRD §4.12 的硬约束说明。
> endpoint 形如 `https://github.com/<owner>/<repo>/releases/latest/download/latest.json`（M9 联调时用匿名 `curl` 验证 200 + JSON 合法）。

> **配置文件说明**：原设计的 `.releaserc.json` **已删除**——它引用的 6 个 semantic-release 插件在 `devDependencies` 中一个都未安装，属不可执行配置；且其中的 `semantic-release-gitee` 已违反 R-16。发布说明与版本号自动化暂缺，登记为 `DEBT-11`。
```

> ⛔ **M0 核实结论（2026-09-25，已升级为阻断项）**：`semantic-release-gitee@0.0.1-dev` 在 npm registry 上的时间为 **created 2022-02-10 / modified 2022-05-17**，即**已停更逾 4 年**，且仅发布过一个 `-dev` 版本。这**直接违反红线 R-16（禁止使用已停更的依赖）**，因此**不得进入 V1.0**。处置：改用 GitHub Actions（或自研脚本）调用 Gitee OpenAPI 上传 Release 资产，并同步维护 `latest.json` 与 `.sig`；`DEBT-06` 由「核实」升级为「必须替换」。

**历史沿革**：v5 §11.6 与本文档早期版本采用 `semantic-release` + `semantic-release-gitee` 编排发布；M0 核实确认后者已停更逾 4 年（R-16），遂改为「GitHub Actions 构建 + `gh release` + 自研 Gitee 同步脚本」。原文的 `releaseRules`、中文 CHANGELOG 分类、四处版本同步、`.sig`/`latest.json` 资产清单等设计要点，已由现方案中的 `bump-version.mjs` 与 `release.yml` 承接。

**updater 元数据文件名说明**：v5 §11.7 使用 `update.json`，而 Tauri 2 updater 的约定文件名是 `latest.json`（`createUpdaterArtifacts: true` 自动生成）。本方案统一采用 **`latest.json`**，`tauri.conf.json` 的 endpoint 相应配置为：

```json
"plugins": {
  "updater": {
    "pubkey": "<base64 编码的 minisign 公钥，由 tauri signer generate 产出>",
    "endpoints": [
      "https://gitee.com/<owner>/knowl-pad/releases/download/latest/latest.json"
    ],
    "windows": { "installMode": "passive" }
  }
}
```

### 11.6 发布前检查清单

每次发布（含 alpha/beta/rc）前**必须**逐项确认：

| # | 检查项 | 依据 |
| --- | --- | --- |
| 1 | CI 全部门禁通过（17 项） | PRD §8.4 |
| 2 | 三平台 × 20 项跨平台验收清单逐项通过 | PRD §6.4.1 |
| 3 | 安全测试集全通过（AC-SEC-01~05） | 发布门禁 |
| 4 | 可靠性测试集全通过（AC-REL-01~04） | 发布门禁 |
| 5 | 性能基准在绝对预算内且无 > 2× 回退 | PERF-08、勘误 D-15 |
| 6 | 扩展语法解析准确率 ≥ 99% | SJ-04 |
| 7 | 四处版本号一致 | §11.2 |
| 8 | CHANGELOG 已生成且内容准确 | §11.5 |
| 9 | 更新签名密钥为正式密钥（非测试密钥），私钥离线保管 | §9.4.2 |
| 10 | `latest.json` 中各平台 URL 可访问、签名与哈希正确 | §9.4.1 |
| 11 | 安装包在**干净虚拟机**上验证安装→启动→核心功能→更新全链路 | 防止开发环境污染导致的假通过 |
| 12 | macOS 未签名情况已在 README 明确披露绕过方式与风险 | NFR-PLAT-13 |
| 13 | 无遥测、无崩溃上报代码（grep 审计） | SEC-16 |
| 14 | 生产构建不含 sourcemap、devtools 已禁用；`devUrl` 不出现在生产包中（M7 已做构建级核验：sourcemap:false、dist 无 .map、release strip/debug=false、无 devtools feature、withGlobalTauri:false；**完整生产发布包核对归 M9**：已如实发现 release exe 的嵌入 Tauri 配置仍含 `localhost:1420`，未闭合，不伪造通过） | SEC-14 |
| 15 | 依赖审计无高危 CVE | SEC-06 |

### 11.7 工程配置文件（补全）

v5 与本文档前序版本提到以下文件但**未给出内容**，导致 M0 无法直接初始化工程。本节补齐全部 7 个文件的可落地内容。

#### 11.7.1 `.nvmrc`

```
24.19.0
```

> 与 `package.json` 的 `engines.node`、CI 的 `node-version` 三处必须一致（§11.2 版本号同步纪律）。

#### 11.7.2 `.gitignore`

```gitignore
# ⚠️ lockfile 必须入库（红线 R-17 / SEC-06）：pnpm-lock.yaml 与 Cargo.lock
#    是「安装层面锁定」的载体，不得出现在本文件任何忽略规则中，也不得被
#    node_modules/ 等规则间接排除。依赖管理策略见 §3.6.1。

# ── Node / 前端 ─────────────────────────────
node_modules/
dist/
dist-ssr/
.vite/
*.local
.pnpm-store/

# ── Rust / Tauri ────────────────────────────
src-tauri/target/
target/
**/*.rs.bk
*.pdb

# ── 测试与覆盖率 ────────────────────────────
coverage/
*.lcov
test-results/
playwright-report/

# ── 密钥与凭据（严禁入库，SEC-06 / SEC-08）──
*.pem
*.key
tauri.*.key
tauri.*.pub
.env
.env.*
!.env.example

# ── 编辑器与系统 ────────────────────────────
.idea/
*.iml
.DS_Store
Thumbs.db
desktop.ini

# ── 本项目特有：测试用 Vault 夹具产物 ────────
tests/fixtures/**/.knowlpad/
!tests/fixtures/**/.keep
```

> **`!.env.example` 的作用**：忽略全部 `.env*` 但保留示例文件，确保新人能知道需要哪些变量而不会误提交真实密钥。

#### 11.7.3 `.npmrc`

```ini
# ⚠️ 不设置 save-exact：本项目依赖策略为「声明层面兼容范围、安装层面 lockfile 锁定」
# （§3.6.1）。save-exact=true 会让 `pnpm add` 写入精确版本（无 ^/~），与该策略冲突，
# 故显式不启用。精确版本由 pnpm-lock.yaml 锁定，CI 用 --frozen-lockfile 安装。

# pnpm 严格模式：未在 package.json 声明的依赖不可被 import（防幽灵依赖）
strict-peer-dependencies=false
auto-install-peers=true

# 隔离式 node_modules，与 pnpm 默认行为一致
node-linker=isolated

# 国内构建加速（CI 中可用环境变量覆盖）
# 仓库默认使用官方 registry；国内镜像属于**可选加速**，由开发者/CI 通过环境变量覆盖，
# 不写入仓库——避免第三方镜像影响 lockfile 完整性与 CI 复现性：
#   npm_config_registry=https://registry.npmmirror.com/ pnpm install --frozen-lockfile

# 安装脚本：false 表示【不忽略】postinstall 等脚本，即允许执行。
# rusqlite（bundled SQLite）等依赖需要构建脚本，故必须为 false。
ignore-scripts=false

# ⚠️ M0 实测：pnpm 12 不再读取 package.json 的 "pnpm" 字段（设置项已迁移到 pnpm-workspace.yaml），
#    且默认**不执行**依赖的构建脚本，遇到被忽略的构建脚本会直接以 ERR_PNPM_IGNORED_BUILDS 失败。
#    正确做法见 pnpm-workspace.yaml（§11.7.3b）。
```

生成 pnpm-workspace.yaml（pnpm 12 起设置项的归属地；缺失会导致 `pnpm install` 失败）：

```yaml
packages:
  - '.'

# 显式允许需要构建脚本的依赖（当前仅 esbuild）。
# 这是把 T-09 的攻击面从「全量放开」收敛为「白名单」的落点之一。
allowBuilds:
  esbuild: true

# 未被允许的依赖若带有构建脚本，此处降级为警告而非 install 失败。
strictDepBuilds: false
```

> **M0 实测（2026-09-25）**：不提供该文件时 `pnpm install` 报 `ERR_PNPM_IGNORED_BUILDS`；`allowBuilds` 必须是 **map** 形式（`包名: true`），写成列表会报 YAML 解析错误。

#### 11.7.3b pnpm-workspace.yaml（pnpm 12 新增必需项）

见上方代码块。CI 与本地均依赖该文件；`.github/workflows/ci.yml` 中的 `pnpm install --frozen-lockfile` 会在缺失时失败。

> **`ignore-scripts=false` 的含义与权衡**：`false` = 不忽略安装脚本（即**允许** postinstall 执行），这是 `rusqlite`（bundled SQLite）等需要构建脚本的依赖能正常工作的前提。它确实保留了一定的 postinstall 投毒面（威胁 T-09），但本策略的防护来自 **lockfile 锁定 + `pnpm audit` / `cargo audit` 审计门禁 + frozen 安装**（§3.6.1、门禁 7/8），而非靠全局禁用脚本。若未来引入不可信依赖，应改用 pnpm 的 `onlyBuiltDependencies` **白名单**精确控制哪些包可运行构建脚本，而非把 `ignore-scripts` 全局改为 `true`（那会直接破坏 rusqlite 构建）。

#### 11.7.4 `.prettierrc.json`

```json
{
  "semi": false,
  "singleQuote": true,
  "trailingComma": "all",
  "printWidth": 100,
  "tabWidth": 2,
  "arrowParens": "always",
  "endOfLine": "lf",
  "vueIndentScriptAndStyle": false,
  "plugins": ["prettier-plugin-tailwindcss"],
  "overrides": [
    {
      "files": ["*.md"],
      "options": { "proseWrap": "preserve", "printWidth": 120 }
    }
  ]
}
```

> `endOfLine: "lf"` 是**跨平台必需**项：防止 Windows 开发者提交 CRLF 导致 CI 的 `prettier --check` 与 `git diff` 噪声（对应 PRD NFR-PLAT 系列）。

#### 11.7.5 `eslint.config.js`（flat config，ESLint 9）

```js
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import vueParser from 'vue-eslint-parser'

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'src-tauri/target/**', 'coverage/**'] },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  // Vue SFC：script 块交给 TS parser，模板交给 vue parser
  ...pluginVue.configs['flat/recommended'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint.parser,
        project: './tsconfig.json',
        extraFileExtensions: ['.vue'],
      },
    },
  },

  {
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json', './tsconfig.node.json'] },
    },
    rules: {
      // ── 安全相关：本项目为本地文件应用，必须从严 ──
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      // 禁止直接触碰 Tauri 原始 API，必须走 src/core/ipc/client.ts 封装（技术方案 §8.3）；
      // 例外：src/core/ipc/** 自身，见文件末尾的例外配置块
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@tauri-apps/api/core',
              message: '禁止直接调用 invoke()，请改用 src/core/ipc/client.ts 的类型安全封装',
            },
          ],
        },
      ],
      // 禁止前端出现文件路径拼接逻辑（路径校验是 Rust 侧职责，SEC-12）
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='join']",
          message: '路径拼接必须在 Rust 侧完成（§6.2 路径安全），前端只传递 Vault 相对路径',
        },
        // Vite 8 回归 #1（§3.4.2）：对带别名成员的字符串 const enum 会生成
        // 错误的反转映射代码。因已决策不回退 Vite（§3.4.3），此项升级为硬性门禁：
        // 跨边界枚举一律用 `as const` 对象字面量 + 联合类型替代。
        // 这同时更符合 isolatedModules / verbatimModuleSyntax 的单文件转译约束。
        {
          selector: 'TSEnumDeclaration[const=true]',
          message:
            'Vite 8 生产回归（§3.4.2 #1）：禁止使用 const enum，请改用 `as const` 对象字面量 + 联合类型',
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      'vue/multi-word-component-names': 'off',

      // ── 红线自动化（PRD §8.2）────────────────────────────
      // R-04：禁止用 v-html 渲染未净化 HTML。本项目渲染用户 Markdown，
      // 必须走 core/markdown 的净化管线，不得在模板里直接 v-html。
      'vue/no-v-html': 'error',
      // R-05：禁止修改 DOMPurify 全局配置（一旦被改，全站净化策略失效）。
      // 需要定制净化行为时，必须在 core/markdown 内用独立实例的 sanitize 选项。
      'no-restricted-properties': [
        'error',
        {
          object: 'DOMPurify',
          property: 'setConfig',
          message:
            'R-05 红线：禁止使用 DOMPurify.setConfig()，请在 core/markdown 中通过 sanitize() 的第三参传入局部配置',
        },
        {
          object: 'DOMPurify',
          property: 'clearConfig',
          message: 'R-05 红线：禁止清除 DOMPurify 全局配置',
        },
      ],
    },
  },

  // 例外 1：core/ipc 是唯一允许直接触碰 @tauri-apps/api 的目录（FE-04）
  {
    files: ['src/core/ipc/**/*.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },

  // 例外 2：唯一允许使用 v-html 的位置——净化后的安全渲染组件（§7.2 步骤 ④）。
  //         该组件内部必须先调用 sanitizeHtml()，禁止拼接未经净化的 HTML。
  {
    files: ['src/core/markdown/**/*.vue', 'src/shared/components/KpSafeHtml.vue'],
    rules: { 'vue/no-v-html': 'off' },
  },

  // 不属于任何 tsconfig project 的文件：关闭类型化规则，避免 parserOptions.project 报错
  {
    files: ['eslint.config.js', 'scripts/**/*.mjs', 'vitest.config.ts', '*.config.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
)
```

> 两条 `no-restricted-*` 规则是**架构纪律的自动化执行**：把「IPC 必须走封装」「路径校验只在 Rust 侧」这两条红线（PRD R 系列）从文档约定变成 lint 门禁，避免开发过程中被无意破坏。

#### 11.7.5b `husky/` + `lint-staged` 配置（Git pre-commit hook）

```json
// package.json 中的 lint-staged 配置（husky 9 不再需要 husky.config.js）
{
  "lint-staged": {
    "*.{ts,vue}": ["eslint --fix", "prettier --write"],
    "*.{json,md,css,yml,yaml}": ["prettier --write"],
    "*.rs": ["rustfmt --edition 2024"]
  }
}
```

```bash
# husky 9 初始化（一次性，M0 执行）
pnpm dlx husky init
# 生成 .husky/pre-commit，内容如下：
```

```sh
# .husky/pre-commit
pnpm lint-staged
```

> husky 9 简化为 `.husky/` 目录下的 shell 脚本，不再需要 `husky.config.js`。`lint-staged` 在提交时自动对暂存文件执行 ESLint + Prettier + rustfmt，对应 PRD CODE-03。`pnpm install` 时 husky 自动安装 Git hook（通过 `package.json` 的 `"prepare": "husky"` 脚本）。

#### 11.7.6 `vitest.config.ts`

```ts
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: { '@': resolve(fileURLToPath(new URL('./src', import.meta.url))) },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/unit/**/*.spec.ts', 'src/**/*.{test,spec}.ts'],
    exclude: ['tests/e2e/**', 'tests/perf/**', 'node_modules/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      // 阈值对应 PRD §8.3 的覆盖率门禁（CI 门禁 6）
      // 全局底线 + 目录级阈值（对应 PRD §8.3：core/utils ≥ 90%）
      thresholds: {
        'src/core/utils/**': { lines: 90, functions: 90, branches: 85, statements: 90 },
        // 2026-12-31（DEBT-21）：目录级阈值防“被全局平均掩盖”；按实测 −3 锁定，只许升不许降
        'src/core/**': { lines: 89, functions: 79, branches: 87, statements: 89 },
        'src/core/ipc/**': { lines: 84, functions: 63, branches: 94, statements: 84 },
        'src/app/**': { lines: 86, functions: 58, branches: 85, statements: 86 },
        'src/shared/**': { lines: 93, functions: 87, branches: 68, statements: 93 },
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
      // DEBT-21 收口：src/core/ipc/** 已纳入覆盖率（不再排除）
      exclude: ['**/*.d.ts', 'src/main.ts', 'tests/**'],
    },
    // 所有 IPC 调用在单测中被 mock，禁止真实触达 Rust
    setupFiles: ['tests/unit/setup.ts'],
  },
})
```

> `tests/unit/setup.ts` 的职责：mock `window.__TAURI_INTERNALS__`，使组件单测不依赖 Rust 进程。这是前端可独立测试的前提。
>
> **2026-12-31 更新（DEBT-21 收口）**：`src/core/ipc/**` 已纳入覆盖率并接受目录级阈值约束；与仓库当前 `vitest.config.ts` 一致（含 `features`/`router` 等既有阈值；此处只摘录与 DEBT-21 相关部分）。

#### 11.7.7 CI secrets 注入方式（补齐 `DEBT-06` 的操作细节）

更新签名私钥（`TAURI_SIGNING_PRIVATE_KEY`）**严禁**写入仓库。CI 中的注入方式：

| 平台 | 注入语法 | 说明 |
| --- | --- | --- |
| Gitee Go | `${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}` | 在仓库「设置 → 凭据管理」中创建，⚠️ **变量名语法待 M0 核实**（Gitee Go 与 GitHub Actions 不完全一致） |
| GitHub Actions（备选） | `${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}` | 语法已确认 |

**四条硬性要求**：

1. 私钥仅在 release job 中注入，**lint/test job 不得持有**（缩小暴露面）。
2. 私钥口令 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 同样走 secrets，不得为空字符串（空口令等于无保护）。
3. CI 日志中必须确认私钥**未被回显**——Gitee Go 默认遮蔽 secrets，但若通过 `echo` 拼接进其他变量则会泄露，需在 M0 实测验证。
4. 本地开发使用**独立的测试密钥对**，正式私钥离线保管（对应 §11.6 检查项 9）。

> 生成命令：`pnpm tauri signer generate -w ~/.knowlpad-signing/knowl-pad.key`（✅ M0 实测可用，@tauri-apps/cli 2.11.5 生成成功），产出的公钥填入 `tauri.conf.json` 的 `updater.pubkey`（必须是**公钥内容**，不能是文件路径）。签名环境变量：`TAURI_SIGNING_PRIVATE_KEY`（或 `TAURI_SIGNING_PRIVATE_KEY_PATH`）与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

#### 11.7.8 CI 辅助脚本（补齐 CI 引用但缺内容的两个脚本）

§11.4 的 CI 配置引用了 `check-path-encapsulation.sh` 与 `check-naming.sh`，此前**只被引用未给出内容**。二者均为纯文本扫描脚本，无需 Node 依赖，可在三平台 CI runner（bash 环境）下运行。

**`scripts/check-naming.sh`**（门禁 13，对应 PRD §0.2）

> **2026-12-24 DEBT-39 更新**：门禁 13 现已换为 `scripts/check-naming.mjs` 的 TS/Rust/Vue 注释感知扫描（`pnpm gate:naming` 直调 Node；`check-naming.sh` 仅保留为兼容入口）。下方嵌入的是 M0 的旧 shell 实现，保留作历史记录，**不要再照抄/恢复裸文本匹配**。

```bash
#!/usr/bin/env bash
# 命名一致性检查：扫描 PRD §0.2 定义的禁止写法。
# 退出码非 0 即阻断 CI。
set -euo pipefail

# ── 依赖守卫（必须放在最前面）──────────────────────
# ⚠️ ripgrep 并非 runner 预装：GitHub Actions 的 ubuntu-latest 不含 rg，
#    Windows/macOS 开发机通常也不含。若缺失时不显式报错，下方的
#    `if hits=$(rg ...)` 会因退出码 127 被判定为「无命中」，
#    导致门禁静默通过、形同虚设。故此处硬性失败。
if ! command -v rg >/dev/null 2>&1; then
  echo "❌ 缺少依赖：ripgrep (rg)。请先安装（CI 见 §11.4 的安装步骤）："
  echo "   Ubuntu/Debian: sudo apt-get install -y ripgrep"
  echo "   macOS:         brew install ripgrep"
  echo "   Windows:       winget install BurntSushi.ripgrep.MSVC"
  exit 2
fi

# 扫描范围：源码与文档，排除产物目录、依赖、以及规范说明自身所在文件。
# ⚠️ 只纳入**实际存在**的目录：ripgrep 对不存在的路径会以退出码 2 失败，
#    而 `if hits=$(rg ...)` 会把任何非零退出码当成「无命中」，导致门禁静默通过。
SCAN_PATHS=()
for p in src src-tauri/src tests scripts docs; do
  [[ -d "$p" ]] && SCAN_PATHS+=("$p")
done
if [[ ${#SCAN_PATHS[@]} -eq 0 ]]; then
  echo "❌ 未找到任何待扫描目录，门禁不可判定"; exit 2
fi
EXCLUDES=(
  --glob '!**/target/**'
  --glob '!**/node_modules/**'
  --glob '!**/dist/**'
  --glob '!**/dist-*/**'
  # ⚠️ 以下三个文件必须排除：它们为定义/执行规范而必须列举禁止写法，
  #    否则脚本会扫描到自身内容并必然失败（自指悖论）
  #    用 `!**/<basename>` 而非 `!docs/<basename>`：rg 的 --glob 匹配语义
  #    依赖调用时的根路径，按 basename 排除更稳健。
  --glob '!**/Knowl-Pad-PRD.md'              # §0.2 命名规范定义处
  --glob '!**/Knowl-Pad-完整技术方案.md'      # §11.7.8 内嵌了本脚本源码
  --glob '!**/AGENTS.md'                     # 红线摘要同样列举了禁止写法（自指）
  --glob '!**/check-naming.sh'               # 本脚本自身
)

violations=0

# rg 封装：退出码 0=命中，1=无命中，≥2=执行错误。
# ⚠️ 执行错误**必须**显式失败，绝不能当成"无命中"（否则门禁静默通过、形同虚设）。
rg_scan() {
  local out status
  out=$(rg -n "${EXCLUDES[@]}" "$@" "${SCAN_PATHS[@]}" 2>&1) && status=0 || status=$?
  if [[ $status -ge 2 ]]; then
    echo "❌ ripgrep 执行失败（exit $status），门禁不可判定："
    echo "$out" | head -5 | sed 's/^/   /'
    exit 2
  fi
  printf '%s' "$out"
}

check() {
  local pattern="$1" reason="$2"
  local hits
  # -n 输出行号便于定位；--fixed-strings 避免正则元字符误判
  hits=$(rg_scan --fixed-strings "$pattern")
  if [[ -n "$hits" ]]; then
    echo "❌ 命名违规：发现 '$pattern'（$reason）"
    echo "$hits" | sed 's/^/   /'
    violations=$((violations + 1))
  fi
}

# ── 产品名禁止写法 ────────────────────────────────
check 'KnowlPad'   '驼峰无空格；仅允许出现在安装包产物文件名中'
check 'knowlPad'   '小驼峰'
check 'Knowl-pad'  '产品名语境下的错误大小写'

# ── 标识符禁止写法 ────────────────────────────────
# 注意：Rust 模块名 knowl_pad:: 是语言强制约定，属合法例外，故此处
# 仅检查「作为包名/crate 名字符串」出现的下划线写法
hits=$(rg_scan --regexp '"name"\s*[:=]\s*"knowl_pad"' --regexp '^name\s*=\s*"knowl_pad"')
if [[ -n "$hits" ]]; then
  echo "❌ 命名违规：包名/crate 名应为 'knowl-pad' 而非 'knowl_pad'"
  echo "$hits" | sed 's/^/   /'
  violations=$((violations + 1))
fi

# ── 数据目录禁止写法（应为 .knowlpad，无分隔符）──────
check '.knowl-pad'  '数据目录应为 .knowlpad（无分隔符）'
check '.knowl_pad'  '数据目录应为 .knowlpad（无分隔符）'

if [[ $violations -gt 0 ]]; then
  echo ""
  echo "命名一致性检查失败，共 $violations 类违规。规范见 PRD §0.2。"
  exit 1
fi

echo "✅ 命名一致性检查通过"
```

> **已知局限（如实登记）**：
> 1. **自指排除**：脚本必须排除三个文件——PRD（§0.2 定义规范）、技术方案（§11.7.8 内嵌本脚本源码）、以及脚本自身。否则它会扫描到自己列举的禁止写法而**必然失败**。这已在上方的 `EXCLUDES` 中处理，但代价是这三个文件的正文命名违规无法被自动捕获，需评审时人工把关。
> 2. **文档名豁免**：交付文档前缀 `Knowl-Pad-`（PRD §0.2 明确规定）与禁止写法 `Knowl-pad` 仅大小写不同。脚本扫描的是小写 `Knowl-pad`，故合法文档名不会误报；但这也意味着大小写错误的文档名（`Knowl-pad-PRD.md`）**会被正确捕获**。
> 3. **自然语言歧义**：正文散文中把产品名写成 `Knowl-Pad` 的情况，与合法的文件名前缀难以自动区分，故该模式**未纳入扫描**（PRD §0.2 已用文字规范约束）。
>
> 这三项局限使门禁 13 是**辅助手段而非完备保证**，不可将其视为命名合规的唯一防线。

**`scripts/check-path-encapsulation.sh`**（SEC PATH-02，补充 ESLint 规则覆盖不到的场景）

> **2026-12-31 更新（DEBT-21 收口）**：当前门禁 16 已升级为 TypeScript AST 扫描实现 `scripts/check-path-encapsulation.mjs`（不再用 rg 文本匹配）；扫描纳入 `src/core/ipc/**`（160 个前端源码文件），仅 `src/core/ipc/client.ts` 放行 `invoke`；`--self-test` 17/17。**下方代码块为历史 shell 示意**，其 `EXCLUDES` 已按 2026-12-31 修正为不再排除 `src/core/ipc/**`；R-01 的实际兜底以 `.mjs` 脚本为准。

```bash
#!/usr/bin/env bash
# 前端路径封装检查：确保「路径校验只在 Rust 侧」这条红线未被破坏。
# ESLint 的 no-restricted-syntax 只能覆盖 AST 可识别的调用形式，
# 本脚本补充扫描字符串字面量中的危险模式。
set -euo pipefail

# ── 依赖守卫（必须放在最前面）──────────────────────
# ⚠️ ripgrep 并非 runner 预装。若缺失时不显式报错，下方
#    `if hits=$(rg ...)` 会因退出码 127 被判定为「无命中」，
#    导致门禁静默通过、形同虚设。故此处硬性失败。
if ! command -v rg >/dev/null 2>&1; then
  echo "❌ 缺少依赖：ripgrep (rg)。请先安装（CI 见 §11.4 的安装步骤）："
  echo "   Ubuntu/Debian: sudo apt-get install -y ripgrep"
  echo "   macOS:         brew install ripgrep"
  echo "   Windows:       winget install BurntSushi.ripgrep.MSVC"
  exit 2
fi

violations=0

# 只扫描前端源码，Rust 侧路径操作是合法的
SCAN_PATHS=(src)
EXCLUDES=(--glob '!**/*.d.ts')  # DEBT-21（2026-12-31）：不再排除 src/core/ipc/**；invoke 仅允许 client.ts（以 .mjs AST 门禁为准）

# rg 封装：退出码 0=命中，1=无命中，≥2=执行错误（必须显式失败，不得视为"通过"）
rg_scan() {
  local out status
  out=$(rg -n "${EXCLUDES[@]}" "$@" "${SCAN_PATHS[@]}" 2>&1) && status=0 || status=$?
  if [[ $status -ge 2 ]]; then
    echo "❌ ripgrep 执行失败（exit $status），门禁不可判定："
    echo "$out" | head -5 | sed 's/^/   /'
    exit 2
  fi
  printf '%s' "$out"
}

check() {
  local pattern="$1" reason="$2"
  local hits
  hits=$(rg_scan --regexp "$pattern")
  if [[ -n "$hits" ]]; then
    echo "❌ 路径封装违规：$reason"
    echo "$hits" | sed 's/^/   /'
    violations=$((violations + 1))
  fi
}

# 1. 绝对路径字面量：前端不应出现盘符或根路径开头的字符串
check "\"[A-Za-z]:[\\\\/]"            '前端出现 Windows 绝对路径字面量（应由 Rust 侧解析）'
check "'[A-Za-z]:[\\\\/]"             '前端出现 Windows 绝对路径字面量（应由 Rust 侧解析）'
check '"/(Users|home|root)/'          '前端出现 Unix 绝对路径字面量（应由 Rust 侧解析）'

# 2. 路径回溯片段：前端不得自行拼接 ../ 或 ..\
#    ⚠️ 必须排除模块导入语句——TS/ESM 的相对导入（from '../lib/ipc'）
#    是合法且普遍写法，若不排除会导致门禁全量误报。
#    实现方式：先用 rg 粗筛出含 ../ 的行，再用 grep -v 剔除导入语句。
#    不用 `rg -P`（PCRE2）：部分发行版打包的 ripgrep 未启用该特性，会直接报错。
traversal_hits=$(rg_scan --regexp '\.\.[\\/]' \
  | grep -Ev '^[^:]+:[0-9]+:\s*(import|export)\b' \
  | grep -Ev '\bfrom\s+['"'"'"]' \
  | grep -Ev '\brequire\s*\(' \
  || true)
if [[ -n "$traversal_hits" ]]; then
  echo "❌ 路径封装违规：前端出现路径回溯片段（路径穿越风险，SEC-02）"
  echo "   （模块导入语句已排除，以下均为可疑的运行时路径拼接）"
  echo "$traversal_hits" | sed 's/^/   /'
  violations=$((violations + 1))
fi

# 3. 直接触碰 Tauri fs 插件（本项目明确不引入 tauri-plugin-fs，PRD AC-01）
check '@tauri-apps/plugin-fs'         '禁止引入 tauri-plugin-fs，文件操作必须走自定义 Command'

# 4. 绕过 IPC 封装直接调用 invoke
hits=$(rg_scan --regexp 'invoke\s*[<(]')
if [[ -n "$hits" ]]; then
  echo "❌ IPC 封装违规：禁止在 src/core/ipc/ 之外直接调用 invoke()"
  echo "$hits" | sed 's/^/   /'
  violations=$((violations + 1))
fi

if [[ $violations -gt 0 ]]; then
  echo ""
  echo "路径封装检查失败，共 $violations 类违规。详见技术方案 §6.2 与 §7.3。"
  exit 1
fi

echo "✅ 路径封装检查通过"
```

> **与 ESLint 的分工**：`eslint.config.js`（§11.7.5）的 `no-restricted-imports` / `no-restricted-syntax` 在 **AST 层**拦截 `import` 与函数调用；本脚本在**文本层**补充拦截字符串字面量中的绝对路径与 `../` 片段——后者 ESLint 难以可靠识别。两层共同保证「前端永不构造文件路径」这条架构红线（PRD R 系列、SEC-02、SEC-12）。
>
> **误报处理**：若前端确需在 UI 上**展示**路径字符串（如显示当前 Vault 位置），该字符串应来自 Rust 侧 Command 的返回值而非字面量，故正常代码不会触发误报。如出现误报，用 `// kp-naming-allow` 注释豁免并在评审中说明，**不得**直接放宽脚本规则。

---

## 12. 对源文档（v5）的勘误与修正留痕

本节完整记录 v5 中**技术性错误**与本文档的修正。继承关系：v5 的依赖锁定矩阵与安全审计结论**全部有效并被继承**；以下条目为需要修正或补充的部分。

| # | v5 位置 | v5 的表述 | 问题 | 本文档的修正 |
| --- | --- | --- | --- | --- |
| **D-01** | §11.7 | 「增量更新（Delta）：使用 bsdiff 等二进制差异算法生成 patch」 | Tauri updater 插件**不支持**二进制差分更新，下载的是完整安装包 | V1.0 限定全量更新（PRD FR-UPDATE-14、本文档 §9.4.1） |
| **D-02** | §11.7 | 「更新失败时自动回滚到上一版本，保留最近 1-2 个历史版本快照」 | 应用二进制替换由 OS 安装器完成，失败时旧版本未被移除；不存在"回滚"动作，也无历史快照机制 | 修正为「更新失败时保持当前版本不变」（PRD FR-UPDATE-08） |
| **D-03** | §11.7 | 「更新元数据文件使用 RSA 2048 数字签名」 | Tauri updater 使用 **minisign/ed25519**，非 RSA | 修正为 ed25519/minisign（§9.4.1） |
| **D-04** | §11.7 | 「传输层强制 TLS 1.3 加密」 | TLS 版本由 `reqwest`/系统栈决定，应用层无法强制仅 1.3 | 修正为「强制 HTTPS（TLS 1.2+）」（PRD SEC-04） |
| **D-05** | §11.7 | `update.json` 文件名与其格式示例 | Tauri 2 updater 约定文件名为 `latest.json`；且示例中缺少 `.sig` 与 updater 所需的 `version`/`notes`/`pub_date`/`platforms` 之外的字段说明 | 统一采用 `latest.json`，由 `createUpdaterArtifacts: true` 自动生成（§11.5） |
| **D-06** | §11.5 CI YAML | 使用 `github.repository_owner`、`github.event.repository.name`、`github.ref_name`；`actions-rs/toolchain@v1`；把 `pnpm ci` 当依赖安装命令；单 `ubuntu-latest` 却期望产出 `.msi`/`.dmg`；无系统依赖安装；无测试门禁 | GitHub Actions 变量在 Gitee Go 中不存在；`actions-rs` 已停更；pnpm 无内置 `ci` 子命令、不能当安装命令用；Linux 无法产出 Windows/macOS 安装包；缺 WebKitGTK 依赖则构建必失败 | 完整重写 CI 配置（§11.4），matrix 四平台、`dtolnay/rust-toolchain`、`pnpm install --frozen-lockfile`、补齐系统依赖与 17 项门禁 |
| **D-07** | §11.3 | Conventional Commits 表格中 `` `feat! `` 行结构损坏（三列错位），且整段说明与表格**重复出现两次** | 文档质量问题，直接复制会导致规范不清 | 修正为完整的 10 类 commit type 表格（§11.3） |
| **D-08** | §5 `package.json` | 缺少 `@tailwindcss/vite`（Tailwind 4 的 Vite 集成方式）、测试工具链、Lint 工具链、CI 脚本；`shadcn-vue` 误置于 `dependencies` | 无法支撑 PRD §8.3/§8.4 的测试与门禁要求；shadcn-vue 是 CLI 工具而非运行时依赖 | 补齐并修正（§3.6） |
| **D-09** | §6 `Cargo.toml` | 仅锁 `tauri`/`tauri-build`/`rusqlite`/`serde`/`serde_json` 五个 crate | **不足以实现任何功能**：缺文件监听、目录遍历、中文分词、哈希、异步运行时、错误处理、日志、YAML 解析、正则等全部必需依赖 | 补充 19 个新增 crate 的选型与理由；版本号已于 **2026-09-19** 经 crates.io 官方 API 核实并锁定（§3.5.2、§3.5.4）。**始终未编造任何版本号** |
| **D-09b** | §6 `tauri-build` | 锁定 `2.1.0` | 版本过期，与 `tauri` 不配套 | 修正为 `2.7.0`（随 tauri 2.12.0 配套，crates.io 核实） |
| **D-09c** | 隐含 MSRV | 未明确项目 MSRV，前序草稿写 `1.82` | **会导致构建失败**：MSRV 由依赖的实际 `rust-version` 决定。2026-09-19 为 `1.88`（`time`/`image`），2026-09-30 随 tauri 2.12 家族升至 **`1.90`** | 修正 `rust-version` 与 `rust-toolchain.toml` 为 `1.90`；权衡登记为 `DEBT-08` |
| **D-09d** | §9.4.2 `rust-toolchain.toml` | 代码块使用 `//` 作为注释符 | **TOML 不支持 `//`**，仅支持 `#`，该文件原样落地会解析失败 | 改用 `#` |
| **D-09e** | 前端依赖 | 虚拟滚动、日期库未选型；`cytoscape-fcose` 版本「待核实」 | 无法实现 PRD 的万级列表性能指标与图谱布局 | 选型 `@tanstack/vue-virtual 3.13.39`、`dayjs 1.11.23`；核实 `cytoscape-fcose 2.2.0`（peerDep `cytoscape ^3.2.0`，与 `3.34.3` 兼容） |
| **D-10** | §5 注意 | 「Vite 8 要求 `@vitejs/plugin-vue` 升级至 6.0.0+」 | 表述正确，但 v5 的 `package.json` 中写的是 `"@vitejs/plugin-vue": "^6.0.0"` 而 dependencies 里未列 `@tailwindcss/vite` | 已在 §3.6 补齐 |
| **D-11** | §9 建议 | 「如果对构建稳定性有极高要求，建议保持 Vite 6.4.3」与「Vite 强制锁定 >= 8.x，自动覆盖 6.4.3 中的安全修复」 | 两处建议**互相矛盾**：前者建议回退 6.4.3，后者称 8.x 覆盖了 6.4.3 的安全修复（暗示 6.4.3 仍有漏洞） | **2026-09-21 已决策：采用 Vite 8、不回退**（§3.4.3、`OPEN-01` 关闭）。三项生产回归的规避手段升级为硬性门禁。矛盾消解——不再保留 6.4.3 这条可能不安全的退路 |
| **D-12** | §10.1 | XSS 防护示例代码仅 `DOMPurify.sanitize(md.render(...))` | 未说明**禁止 `setConfig()`**——而这正是 v5 §10.4 自己记录的 3.4.11 前漏洞成因。防护方案与安全审计结论未打通 | 显式列为 P0 需求（PRD FR-EDITOR-42 / SEC-01）+ 代码实现约束（§9.3）+ 启动自检 |
| **D-13** | §4.2 | pinia 4.0.3「仅支持 ESM，Store 编写方式不变」 | 正确，但未提示 `"type": "module"` 是前置条件 | 已在 §3.2.2 标注项目本身即 ESM |
| **D-14** | 全文 | 未涉及中文全文搜索的分词方案 | SQLite FTS5 的 `unicode61` **不对中文分词**，直接实现会导致中文搜索几乎不可用——对一款以中文知识库为主要场景的产品而言是致命缺陷 | 设计 jieba-rs 预分词方案（PRD §3.4、本文档 §5.2） |
| **D-15** | 全文 | 未定义任何功能需求、数据模型、IPC 契约、验收标准 | v5 实质是「依赖清单 + 安全审计 + 发布流程」，不含软件设计 | 由 PRD v2.1 完整补齐；本文档补齐架构与实现设计 |
| **D-17** | §6.3（**本文档内部不一致**） | 平台差异表写「先尝试 fs::rename；失败且为 AlreadyExists/PermissionDenied 时，走『备份旧文件 → rename → 失败则还原备份』的三段式」，而同节代码示例对 PermissionDenied 直接返回 `E_FILE_LOCKED` | 同一节内表格与代码自相矛盾；且三段式在目标被占用时同样会失败，**无收益却增加失败面** | 以代码示例为准：目标被占用 ⇒ `E_FILE_LOCKED`，旧内容保持完整；已抽出 `crates/kp-domain/src/fs_atomic.rs` 承载平台差异（M1 PR-5） |
| **D-16** | PRD §5.1 `IPC-02` | 原文写「字段名统一 `snake_case`（serde 默认）」 | 与技术方案 §8.4 的 camelCase 决策冲突；前端 TS 惯例为 camelCase，snake_case 传输键会导致前端到处写 `rel_path` 等不符合 JS 惯例的字段名 | **PRD 已于 v2.1 修正**：IPC 传输的 JSON 键统一 camelCase（Rust 侧通过 `#[serde(rename_all = "camelCase")]` 映射），Rust 结构体内部字段名保持 snake_case。§8.1 `CMD-03` 中的冲突声明已同步移除 |

---

## 12.1 开发可用性修订记录（v6.2，2026-09-25）

本版在 v6.1 基础上做了一次**面向"能否直接开工"**的系统修订。与 §12 的「v5 勘误」不同，本节记录的是**三份文档之间**以及**文档与可执行配置之间**的不一致与错误。完整逐条清单见 `docs/history/评审修订说明.md`。

| 类别 | 问题数 | 典型修正 |
| --- | --- | --- |
| S1 阻塞（不修则 CI 必红/代码必错） | 8 | IPC 封装路径统一为 `src/core/ipc/`；tsconfig 去掉与 `rootDir` 互斥的测试 include；CI 补 `cargo-audit`/`cargo-llvm-cov`；门禁 8 弃用 pnpm 不支持的 `--dry-run`；发布链路改用 `pnpm exec`、补 `@semantic-release/exec`、assets 纳入 `Cargo.lock`；命名门禁排除 `AGENTS.md`；`vue/no-v-html` 与类型化 lint 的范围修正 |
| S2 契约与数量不一致 | 10 | Command 总数 58→**59**、写操作 21→**24**；事件名 `kp://file/changed`→`kp://fs/modified`；Capabilities 与 SEC-05/AC-SEC-02 对齐（`process:allow-restart`、去掉 `http://`/`file://`、删除 notification 插件）；覆盖率阈值口径；夹具与 setup 路径；CodeMirror 依赖引入时机；`.npmrc` 严格模式表述；备份保留与回滚的矛盾 |
| S2 算法与实现正确性 | 15 | FTS5 改用普通表以支持 DELETE；`NOT` 改二元链式；embed 可裁决到附件；**重命名与链接改写合并为一次可回滚操作**；回收站 manifest 与 `.knowlpad/` 可删除性；重建期间旧索引可用；`AppError::context()` 与错误码映射；watcher 忽略规则与遍历对齐；远程图片加载机制；`file_reveal` 归属 Rust 侧；拼音映射表；文件树分页；TS/TSX 高亮降级；原子写入权限位；词典指纹 |
| S3 安全/供应链/度量/治理 | 13 | `semantic-release-gitee` 风险标注；registry 改回官方；`file_tag` 主键冲突；TOCTOU 登记 `TR-10`；函数索引回写 PRD；SJ-04 判定口径；`pnpm ci` 聚合门禁；性能门禁口径；架构图版本号同步；"已核实版本"降级为 M0 复核 |

**M0 核实后的事项状态**（2026-09-25；完整结果见附录 D）：

| # | 事项 | 状态 |
| --- | --- | --- |
| 1 | Gitee Go 变量语法与流水线模型 | ⛔ **已确认不兼容**（应为 `GITEE_*`/`{GITEE_xxx}`），YAML 必须整体重写（`DEBT-06`） |
| 2 | `deb.depends` 包名 | ✅ Ubuntu 22.04 三个包名已核实存在；⚠️ Debian 12 / Fedora 待核 |
| 3 | Vite 8 `minify` 与 `advancedChunks` 键名 | ✅ 已实测：`minify` 取 `oxc` 合法（默认值）；`advancedChunks` 废弃 → `codeSplitting` |
| 4 | updater `pubkey` 生成 | ✅ 命令与签名环境变量已实测；⚠️ 正式公钥仍需 `tauri signer generate` 产出后填入 |
| 5 | 依赖版本与 `0.x` 适配关系 | ✅ 已用真实 lockfile 与编译验证回写（含 `r2d2_sqlite 0.35.0` + `rusqlite 0.40.2`）；⚠️ 工具链大版本落后需决策（附录 D.3） |
| 6 | `semantic-release-gitee` 维护状态 | ⛔ **已确认于 2022-02 停更逾 4 年**，违反 R-16，必须替换 |

---

## 12.2 M0 收尾修订记录（v6.3，2026-09-29）

在 v6.2 基础上，把 M0 阶段遗留的契约缺口与文档分叉收口：

| # | 类别 | 修订 |
| --- | --- | --- |
| 1 | IPC 契约缺口 | 前端 `commands.ts` 声明的 `vault_close` 在 Rust 侧缺失；补实现并注册（`src-tauri/src/commands/vault.rs`、`main.rs`），并补 `system_info` 的 TS 封装 |
| 2 | 契约校验缺陷 | `scripts/verify-ipc-contract.mjs` 的正则要求泛型，漏检 `callVoid('...')`；已修正并新增「Rust 已实现但 TS 未封装」告警 |
| 3 | 门禁扩充 | `scripts/run-gates.mjs` 新增**门禁 17：IPC 契约一致性（TS↔Rust）**；PRD §8.4 与 AGENTS.md 同步为 17 项（13 基准 + 4 扩展） |
| 4 | 契约生成决策 | 评估 `tauri-specta`：稳定版 `1.0.2` 仅面向 Tauri 1.x，支持 Tauri 2 的 `2.0.0-rc.25` 仍为预发布；正式决定「手写 `commands.ts` + CI 契约校验」，关闭 `TR-01`（§8.3） |
| 5 | Gitee 遗留 | §11.4 标注为历史设计（实际已迁移 `.github/workflows/`）；`DEBT-06` 关闭；附录 A 同步 |
| 6 | M0 核实回写 | §3.3 `vue-tsc`/TS 6、§3.5 `Cargo.lock` 逐项复核、§3.5.4 测试依赖、`DEBT-08` MSRV 1.90 均回写为「M0 已验证」 |
| 7 | 架构图 | 页脚移除过时的「待 M0 核实」四项，改为 M0 核实完成结论与后续 M9/人工项 |

> 完整逐条记录见 `docs/history/M0收尾修订说明.md`。门禁现状：**17 项 + 子项 8b/10b/15b**（见附录 D；报告是**生成物** `gate-report.json` —— CI 用 `actions/upload-artifact` 上传为 artifact `gate-report`，**不入库**）。

## 12.3 应用图标资源补注（2026-10-28）

本次只补应用图标资产与打包配置的事实，不改变 v6.3 的其余口径：

- §2.1 仓库布局增加 `assets/brand/`，§2.3 标注 `src-tauri/icons/`；
- §10.4 的 `bundle.icon` 同步为实际 7 项，并补设计源、桌面端产物、再生成命令与图标语义；
- `scripts/gen-icons.mjs` 为资产生成脚本，不参与 17 项质量门禁；图标尺寸/格式由 `tauri icon` 维护。

> 设计源与预览见 `assets/brand/`；本次未改 PRD（PRD 无应用图标需求条目），未改历史记录。

## 12.4 M5 性能修复与 D-25 证据补强（2026-12-16）

2026-12-15 同档环境证据显示 NFR-PERF-03/04 超标（debug 测试构建：标准档 10.1–11.7s、大库 204s、大库搜索 321ms）；
本地分项定位后完成以下实现变更（不改变索引语义与数据模型）：

| 主题 | 位置 | 变更 |
| --- | --- | --- |
| 并行解析 + 流水线 | `index_bulk.rs` / `index_bulk_prepare.rs` | Force 全量索引按 CPU-1（上限 8）并行准备 chunk，并与单写线程重叠；SkipUnchanged 串行 |
| 延迟 WAL checkpoint | `pragma.rs` / `index_engine.rs` / `index_bulk.rs` | 批量期间 `wal_autocheckpoint=0`，收尾一次 `wal_checkpoint(TRUNCATE)` 并计入耗时；所有退出路径恢复 1000 |
| 批量写入 | `index_write.rs` / `index_tag_batch.rs` / `index_resolve.rs` | link / file_tag 多行 INSERT；resolve 用 `CASE/IN` 批量 UPDATE + 无 clone 候选判定 |
| 延后二级索引 | `index_sql.rs` / `index_bulk.rs` | 空库 + Force 延后 link×3 与 file_tag(file) 索引，收尾 `CREATE INDEX IF NOT EXISTS`；崩溃重建自愈 |
| 搜索并发 | `storage/search_query.rs` | `fulltext_page` 的分页与 count 并发（延迟取 max） |
| 证据口径 | `scripts/perf-d25.mjs` / `.github/workflows/perf-evidence.yml` | `profile=release`（默认，D-49 判据）/ `debug`（趋势）；workflow_dispatch 可选 profile，artifact 名带 profile |

**实测（2026-12-16，同档 runner：Windows 2C/4T、16GB、虚拟盘）**：
- debug（既有 D-25 判据）：标准档 3,627ms（快 runner；重复 3,014–3,658ms；预算 10,000）；大库/搜索随 runner CPU 波动：快 runner 46,454ms / 196ms（通过），慢 runner 67,751ms / 358ms（超预算）；
- release（产品口径，d761852）：标准档 2,072ms（预热口径；D-54 冷测 +60–116ms，见证据 §13.4）、大库 27,607ms（慢 runner）、大库搜索 62ms；其余自动判据全过；
- 本地 release：标准档 1.65s、大库 21.9s、大库搜索 42ms（AMD Ryzen 7 8845HS / NVMe）。

**说明（勘误 D-49，2026-12-16 所有者确认）**：NFR 的既有判据（D-25 脚本）未定义构建类型，历史记录全部是 `cargo test`（debug）。**产品构建（release）在慢同档 runner 上全部达标且余量 2×+**；debug 在慢 runner 的大库仍超预算（对 runner CPU 约 2× 差异敏感）。裁定：**NFR 性能判定以 release（产品构建）为准**，`scripts/perf-d25.mjs` 与证据工作流默认 `profile=release`，debug 仅作趋势（`--debug` / `KP_D25_PROFILE=debug`）；预算阈值未改；正式基准机判定与真机项见完成报告与 D-49。**例外（D-52）**：NFR-13/14 的隔离采样因 D-25 安全约束（release 不读 `KP_CONFIG_DIR`）使用 debug 壳 + 嵌入生产前端，另用**临时 release 测量构建**（仅临时允许读取 `KP_CONFIG_DIR`，不入库、不改产品源码）复核，两者一并记录；产品 release 仍忽略该变量。

**收尾补测（2026-12-16/17，详见证据 §11/§12 与完成报告）**：`stress` 100k 本地 release 5 项通过（NFR-02/03/04/10/11）；NFR-PERF-13/14 真机补测（空闲 420.2–421.6MB；**编辑 5 篇 CDP 驱动 release 5 次 481.6–485.8 / 峰值 491.4–496.2MB（含独立审查/守卫复核），平台档 500 达标；debug 稳态 488.8–492.3、峰值 498.7–502.2MB（趋势边界）；PRD 300 保留红（D-45/D-53）**；CPU <1%）；AC-REL-02 隔离与 main CI 覆盖；仍挂账：NFR-13/14 stress、AC-VAULT-05 UI<50ms、基准机判定、完整 89 项冒烟重跑（D-52）。
## 12.5 M5 收尾与 P0 补齐（2026-12-16）

在 §12.4 的性能修复之后，M5 收尾完成以下登记与补齐（详见 `docs/history/M5完成报告-2026-12-16.md`）：

- **P0 补齐**：命令面板新增「重新索引」（复用 `index_rebuild(force=true)` 通路，不新增写路径；真实内置命令 15 → **16** 条）；设置面板新增「关于」分类（版本/平台/许可/更新，运行时值来自 `system_info`，不伪装成可调设置）；
- **真机项**：`scripts/perf-d25-edit5.mjs` + `scripts/lib/perf-d25-edit5-cdp.mjs`（**WebView2 CDP 驱动，非 UIA**：隔离标准档 Vault 3000 篇/50 目录/**≥2KB**/15% 附件 + 5 标签页真实编辑 + 逐文件落盘校验 + 进程树采样）；真机（debug 壳与 release 测量构建）空闲 420.2–421.6MB、**编辑 5 篇 release 5 次 481.6–485.8MB / 峰值 491.4–496.2MB ⇒ 平台档 500MB 达标（余量 3.8–8.6MB）；debug 稳态 488.8–492.3MB、峰值 498.7–502.2MB（趋势边界）**；UIA 驱动 504.4/512.0MB 含无障碍树 ~19–20MB 夹具开销（D-53）；PRD 原 300MB 仍不达标（D-45）；`FR-EDITOR-03/44` 真机目测通过；编辑态不再挂载 MarkdownView；
- **stress**：本地 release 实测 10 万篇 / 115,516 文件：NFR-PERF-03 56,306ms（预算 480,000）、NFR-PERF-04 108ms（500）、NFR-PERF-02 107ms（4,000）、NFR-PERF-10 2ms（50）、NFR-PERF-11 203ms（5,000）；NFR-13/14 stress 未测（挂账）；AC-VAULT-05 20000 档专用用例 2026-12-16 重跑通过（events=116 total=23143 cancelled=true cancel_indexed=400 full_ms=26,562）；
- **顺延/挂账**：PRD 新增 **D-50**（`FR-PALETTE`/`FR-LAYOUT`/`FR-SET` 剩余子项与 AC-PALETTE-01 前提、去向 M6/M7）、**D-51**（`FR-EDITOR-20~24` → M8；`AC-VAULT-05` UI 与 `FR-EDITOR-03` 真机口径）、**D-52**（FR-EDITOR-02/FR-SEARCH-07 余项、AC-SEARCH-02/03/06、FR-SET-04/AC-SET-02、AC-VAULT-05 图谱、NFR-13 薄余量/诊断夹具、冒烟时效、重建互斥）；`DEBT-47` 关闭、新增 `DEBT-48`（补全 → M8）/`DEBT-49`（顺延/挂账清单）/`DEBT-50`（重建互斥 → M6）；
- **2026-12-17 依赖安全补丁（门禁 7）**：`pnpm audit --audit-level=high` 新披露 `vite` critical（**GHSA-p4f5-76q4-ffq7**，dev server RCE）：7.x `<7.3.8`、8.x `<8.3.7` 受影响。根依赖 `vite` 8.3.4→**8.3.7**（`package.json` `^8.3.7`）；vitest 子树（vitest/vite-node/@vitest/mocker 声明 `^7.3.7`）由 `pnpm-workspace.yaml` 三条父包 override 提到 **^7.3.8**（仍 7.x，不跨代；测试期依赖）；锁文件单独 commit；本地 `pnpm audit --audit-level=high` 通过（余 9 moderate，低于门禁阈值）、`pnpm install --frozen-lockfile`/typecheck/test 708/build:verify/lockfile 均通过；`pnpm-lock.yaml` 更新；原 tinypool/source-map-js/postcss-selector-parser/markdown-it 安全覆盖保留。
- **2026-12-17 基线内存优化（D-54；PR #186 + B1 修正 PR #187）**：① **Vault 列表不预热 jieba；打开/恢复 Vault 时后台预热**（`main.rs` 去掉启动预热；`commands/vault.rs::reconcile_after_open` 打开/恢复 Vault 时 `warm_up`；停在 Vault 列表主进程 84–88→约 47–58MB，打开 Vault 后约 76–88MB；首次搜索在打开 Vault 后已预热，NFR-PERF-04/AC-SEARCH-01 不变）；② WebView2 `additionalBrowserArgs` 保留默认 + `--in-process-gpu --enable-low-end-device-mode`（7→6 进程）。最终真机（标准档、CDP）：空闲 **release 360.8–360.9 / debug 368.8–368.9MB**（CPU 0.016–0.052%）、workspace 空闲 438.3/438.9MB、编辑 5 篇 **release 3 次 477.2/487.9、479.4/489.7、482.4/491.9MB**（稳态 477.2–482.4 / 峰值 487.9–491.9；稳态余量 17.6–22.8MB、峰值余量 8.1–12.1MB）、**debug 3 次 484.3/495.0、484.7/493.5、486.2/496.6MB（3/3 <500）**；CPU 0.223–0.325%；首次索引冷测（隔离子进程）1517–1573 vs 预热 1457–1484ms（+60–116ms）；PRD 300 仍红（D-45）；DEBT-51 余量/峰值波动继续（M6/M8）；证据 §13、`perf_d25` 冷测说明与 `KP_D25_FORCE_WARM` A/B。
- **状态**：PRD §9/§9.1.1、`docs/AGENTS.md` §10、M5 计划 §1/§3/§7 已按「**M5 完成**（2026-12-17 内存复测：NFR-13 编辑 5 篇 release+CDP 平台档达标；PRD 300 红 D-45；DEBT-51 余量 → M6/M8）」更新；独立审查记录见完成报告。
## 12.6 M1–M7 复核整改回写（2026-12-30）

在 2026-12-29 独立复核后，2026-12-30 整改（代码提交 1c31078；本地全量 20/20 门禁通过，最终干净提交复跑见 perf 门禁报告；CI/Platform Smoke 已通过（PR #193，5/5 checks success））按 PRD 勘误 D-71~D-74 与 `docs/history/M1-M7整改记录-2026-12-30.md` 回写技术方案。要点：

- **能力白名单**：§9.1.1/§9.1.2 更新为实际生效 5 项白名单（`core:event:default`、`core:window:allow-destroy`、`dialog:allow-open`、`process:allow-restart`、`shell:allow-open` 仅 `https://**`/`mailto:**`），移除 `opener:default`/`core:default`/`core:path:default`/`core:window:default`/`core:webview:default`、`dialog:allow-message|ask|confirm`、`updater:default`；其中 `shell:allow-open` 与 `process:allow-restart` 为 SEC-05 允许的**预留能力**、当前前端无直接调用，M8/M9 复评是否移除（2026-12-30 复评 I-4 口径，不写“严格最小/仅需 3 项”）；`tests/security/caps-audit.mjs` 精确白名单 + 30 项反向自检 + WebView2 四 flags + 生成产物校验（2026-12-30 本地实测 30/30，生成产物 **4 份（含 release 1 份）全部无 opener**；见 D-73/D-77）。
- **DEBT**：`DEBT-39` 更正为 self-test 11/11、`gate:naming` 464 文件（2026-12-30 实测；`3754c28`/`06d0a69` 树）；`DEBT-47` 关闭（`FR-SEARCH-10` 已由 M6 交付）；`DEBT-51` 按 D-67 关闭、图谱后 RSS→M8 观察项；`DEBT-52` 已由 `internal_data_preview`/`internal_data_reset` + 设置「本地数据（危险操作）」区关闭；新增 `DEBT-53`（`conflict-*` 备份保留策略待定）、`DEBT-54`（附件超限仍用 `E_IO_FAILURE` 未改 `E_FILE_TOO_LARGE`）；第三轮：`DEBT-16` 关闭（写解析层统一拒绝受保护目录，含 8.3 短名）、新增 `DEBT-55`（改名/移动冲突三选项可用性回退）、`DEBT-56`（release 真机 E2E 环境限制 + `m7-closure-review` 归档缺口）、`DEBT-57`（`internal_data_reset_impl` 全链路无单测）；`DEBT-14` 未关闭、`DEBT-21` 其余子项待复核。
- **契约/口径**：PRD §5.3 命令 72→74（写 27→28）、§5.3.9 `InternalDataPreview` 与 `SystemInfo.lastVaultUnavailable`、§5.3.2 `note_write.backupExisting` / 附件 20MB / `targetDir` 受保护目录、§5.3.3 改名冻结与一致性、§6.1.3/§5.3.8.1 回收站 50/页窗口化、§7.3 虚拟滚动、§4.11.3 设置 39 项/wired 15/9 类；FR-ATTACH-09 标准 Markdown inline 引用、AC-ATTACH-01 文本、AC-PALETTE-02 口径、FR-ATTACH-06 破图占位登记等。
- **未完成/待回填**：第一轮列出的质量/证据项（AC-REL-03、AC-FILE-07、NFR-PERF-04、AC-GRAPH-04、NFR-12、DEBT-14/21）已由第二轮 P1-05/P2-04 回写（见 §12.7）；第三轮复评收口见 §12.8。**已完成/已回填**：本地全量 20/20 门禁（干净提交 `66613a5`，见 perf 门禁报告）、CI/Platform Smoke（PR #193，5/5 checks success）；**仍待回填/未闭环**：release 真机 E2E（正常桌面/CI）、`m7-closure-review` 原始清单、DEBT-14/21 余项；版本状态以复核报告 §12 与 `docs/history/M1-M7整改记录-2026-12-30.md` 为准。

## 12.7 P1-05 证据线与 P2-04 质量线回写（2026-12-30 第二轮）

第二轮只改文档，事实依据 `perf/p1-05-evidence-summary-2026-12-30.json`、`perf/ac-rel-03-evidence-2026-12-30.json`、`perf/ac-file-07-timing-2026-12-30.json`、`perf/nfr-perf-04-search-e2e-debug-2026-12-30.json`、`perf/m6-graph-rss-audit-2026-12-30.json`、`perf/nfr-perf-12-provenance-audit-2026-12-30.json`、`perf/p2-04-command-matrix-2026-12-30.json`、`perf/p2-04-verification-2026-12-30.json` 与 `perf/p2-04-doc-gaps-2026-12-30.md`。

- **P1-05 证据线**：AC-REL-03 5 条 `ac_rel_03_*`（100 查询完整 `SearchResultPage`：84/100 命中、182 条目、184 片段；快照含 `link.ambiguous_candidates`、`file_tag.source/explicit`、`file.mtime_ms`、`note_fts`、meta；删除 `.knowlpad` 的回收站空/非空两前提）、AC-FILE-07 3 条显式 `elapsed_ms <= 3000`（Windows debug 9 轮：删除 224–226ms、改名 225–226ms、合并 231–279ms）、NFR-PERF-04 debug CDP 端到端诊断（wide P50 58.3ms/P95 64.9ms/max 111.3ms，n=30；narrow P50 14.8/P95 16.6ms；正式 release 判定→M9）、AC-GRAPH-04 D-67 主判据 JS heap 20→40 **+0.0745MB ≤1MB 通过**（原文 −0.07MB 符号更正；RSS 运行内 WS +60.00/+62.01MB、Private +104.94/+103.52MB、JS heap +3.42/+3.48MB；跨运行 −11.45MB 不成立；同进程 debug WS −7.03MB/Private +4.19MB/JS heap +0.063MB，非判定（提示增长主要发生在前 20 轮/首开）；release 同进程逐轮→M8）、NFR-PERF-12 provenance 审计（16 份历史 M6 graph 证据无 exe/commit；cold30 935.1ms 保留为历史同机测量；脚本已补 provenance，debug 实测 `EFAE2928…`/`06d0a69`/dirty；正式判定→M9，RSS 观察→M8）。
- **P2-04 质量线**：DEBT-14 74 命令矩阵（37 covered / 36 partial / 1 gap `file_reveal`；197 条测试引用校验；新增 10 条 `quality_matrix_tests.rs`；**未关闭**，命令包装层测试床缺口仍在）；DEBT-21 门禁 17 增强（命令名+参数键/Args 字段+返回结构递归+事件双向+FE-04 直接 invoke；`--self-test` 15/15，正常 74 命令 0 error、4 条可选性提示；边界：TS 实际消费字段由 typecheck、嵌套入参对象键不递归、事件载荷字段不校验、4 处 TS 可选性宽松仅告警（I-5 后 `link_outgoing[].anchorMissing` 已改必填）；本行不标整行关闭）；文档修正：DEBT-17/20 拆独立行、DEBT-18/30 列修正、DEBT-24① 已处置、D-08 指针改 D-25/M5、DOMPurify 统一 3.5.1（安全下限仍 ≥3.4.12）、M2 报告 29✅/4⚠️ 与计划 §4 校正、M2 DoD 按 D-17/D-71 修正。
- **第三轮复评 I-6（M7 E2E provenance）**：默认**强制校验 exe sha256/bytes + 构建提交**；构建提交到 HEAD 仅**非运行时文件差异**按“构建等价”放行（warning 记录；任何 src/crates 运行时代码、Cargo.lock、package.json 等改动仍失败）；`--record-only` 仅开发调试；7 个 M7 脚本适用；`tests/unit/e2e-provenance.spec.mjs` **26 passed**（435e3e1 后实测）；详见 §12.8。
- **第三轮收口与待回填**：本地全量 20/20 门禁通过（最终干净提交复跑见 `perf/m1-m7-remediation-gates-2026-12-30.json`）；**CI/Platform Smoke 已通过（PR #193，5/5 checks success）**；release 真机 E2E 受本机 harness 环境限制未完成（同脚本 debug 通过，DEBT-56）；DEBT-14 未关闭、DEBT-21 其余子项待复核、`m7-closure-review` 原始清单归档缺口保留；详见 §12.8。

## 12.8 第三轮独立复评收口（2026-12-30）

> 依据：第三轮独立复评发现 B-1 与 I-1~I-8；代码修复 `340831f`，证据归档与 E2E provenance 构建等价校验 `435e3e1`；本地全量 20/20 门禁通过（最终干净提交复跑见 `perf/m1-m7-remediation-gates-2026-12-30.json`）；**CI/Platform Smoke 已通过（PR #193，5/5 checks success）**；详见 [M1-M7 独立复核](history/M1-M7独立复核-2026-12-29.md) §12 与 [M1-M7 整改记录](history/M1-M7整改记录-2026-12-30.md)。

- **B-1 已修（写路径护栏）**：`PathGuard::resolve_write` 在 canonicalize 后按真实路径拒绝 `.knowlpad`/`.obsidian`/`.git`（覆盖 Windows 8.3 短名 `KNOWLP~1`/`OBSIDI~1`/`GIT~1`、符号链接/junction、大小写）；所有写入口改用（`file_ops` 的 create_note/create_folder/rename_path/delete_path、`link_rewrite_rename` 预览+执行、`link_rewrite_apply` 全部写目标、`trash_restore`/targetDir、`trash_batch`/rollback、attach targetDir 与写入、`link_rewrite_store` 回滚、`commands/paths.rs::resolve_write_in`、`note_write_impl`、`replace_in_file`）；读路径保持 `resolve`（AC-FILE-09 隐藏目录仍可见）。测试：`path_guard_tests::{resolve_write_rejects_protected_dirs_but_read_still_resolves, resolve_write_rejects_8_3_short_name_aliases}`、`file_ops_tests::{all_write_entry_points_reject_protected_dirs, protected_dir_guard_blocks_8_3_short_name_aliases}`、`link_rewrite_safety::validate_rename_rejects_8_3_short_name_alias`、`note_tests::{note_write_rejects_protected_dirs_and_never_touches_existing_files, note_write_rejects_8_3_short_name_aliases}`（本机 8.3 启用，均实测通过）。
- **I-1 已修（解析/改写同口径）**：`md_parse::code_fence::CodeRanges::scan` 改为直接复用 `link_rewrite_protect::protected_ranges`（合并重叠区间；覆盖 frontmatter/BOM、围栏/缩进代码、行内代码、跨行 HTML 注释）；新增共享回归 `four_space_indented_fence_is_indented_code_not_a_fence`、`html_comment_links_are_skipped_by_parser_and_rewriter`；`cargo test -p kp-domain` 全过。
- **I-2 已修（字面规模）**：新增 `link_rewrite_tests.rs::ac_file_01_literal_300_notes_298_refs_and_2_code_block_refs`：300 篇其他笔记、298 处 `[[A]]`/`[[A|别名]]`/`[[folder/A#标题]]` 混合 + 2 处代码块引用；改名 `folder/A.md→folder/B.md` 后 298 处改写、2 处保持 A、B 反链 298、旧名无反链、无死链；P0-03 不再写“等价夹具待确认”。
- **I-3 已修（UI 明示）**：`UnreferencedAttachments.vue` 可见边界说明（引用式链接/HTML img/a/autolink 暂不识别；删除前确认；移入回收站可恢复），`attachments-unreferenced.spec.ts` 断言；PRD D-73 已更新“UI 已明示”。
- **I-4 已更正口径**：5 项白名单实际生效，`opener`/`core:default` 等已移除；其中 `shell:allow-open` 与 `process:allow-restart` 为 SEC-05 允许的预留能力、当前前端无直调，M8/M9 复评是否移除；不写“严格最小/仅需 3 项”。
- **I-5 已修**：TS `OutgoingLink.anchorMissing` 改必填；PRD §5.3.5 补 `OutgoingLink` 字段表；契约可选性提示 **5→4 条**（剩 `vault_list[].pinned`、`index_status.warnings`、`system_info.globalDbRebuilt/globalDbDegraded`）；`--self-test` 仍 15/15。
- **I-6 已修（E2E provenance）**：默认**强制校验** exe sha256/bytes + 构建提交；无参数时按 `DEFAULT_PROVENANCE_REL = perf/m1-m7-remediation-exe-provenance-2026-12-30.json` 校验，**构建提交到 HEAD 仅非运行时文件差异（tests/**、任何 /tests/ 路径、*_tests.rs、docs/**、perf/**、scripts/**、.github/**、*.md、*.spec.* 等）按“构建等价”放行（warning 记录）**；任何 src/crates 运行时代码、Cargo.lock、package.json 等改动仍失败。`--record-only` 仅开发调试（与 `--provenance`/`--expect-*` 互斥）；`--provenance`/`--expect-*` 行为保留。7 个 M7 E2E 脚本适用；`tests/unit/e2e-provenance.spec.mjs` **26 passed**（435e3e1 后实测；含默认强制失败与构建等价反例）。
- **I-7 已登记（PRD D-76）**：5 个 PRD 事件仍不 emit——`kp://note/updated`/`kp://link/changed`/`kp://vault/changed`（implemented-not-emitted）、`kp://update/available`/`kp://update/progress`（planned-m9）；替代刷新路径与后续补发/勘误去向（M8/M9）见 PRD §5.4 与 §1.3.2/§1.3.3/§5.3/§7.1 注。
- **I-8 状态收口**：PRD 头部/§9、`docs/AGENTS.md` §10、本文件头部、M1/M4/M7 报告/清单、复核报告 §1/§4/§9/§12 与整改总账已按最终判定更新——**M1–M4、M6 整改后复验通过（附正式顺延/挂账；M0 历史完成）；M5 维持有条件通过；M7 维持有条件通过**（源码与生产产物复验通过，release 真机 E2E 复跑受本机 harness 环境限制未完成，同脚本 debug 通过，待正常桌面/CI 用新 exe 复跑）。
- **构建产物与审计**：整改后 release 构建（`pnpm tauri build --no-bundle`，先 `cargo clean -p knowl-pad --release`）exe sha256 `74EB41EBEEC5D2D7898402570BF538293785FE7C929C313228421B0601751D0D`、bytes **14863360**、构建提交 `cff26fc`（其后仅 12e7483 rustfmt 测试文件等非运行时提交）；当前 release 生成产物 `target/release/build/knowl-pad-bfde757f7e50a32b/out/capabilities.json` 为 5 项权限、opener=false；`node tests/security/caps-audit.mjs` 通过、自检 **30/30**、生成产物 **4 份（含 release 1 份）全部无 opener**。证据：`perf/m1-m7-remediation-exe-provenance-2026-12-30.json`、`perf/m1-m7-release-e2e-environment-2026-12-30.json`。
- **release 真机 E2E 环境限制**：本 harness 下 app 进程无法在 `%APPDATA%\com.knowlpad.desktop` 创建日志/配置（PermissionDenied；PowerShell/Node 同路径可写；debug app 以 `KP_CONFIG_DIR` 指向 workspace target 正常），故 `m7-debt41-lock-e2e` 与 `m7-trash-e2e` 的 release 尝试失败（`perf/m7-debt41-lock-e2e-2026-12-30-release-blocked.json`、`perf/m7-trash-e2e-2026-12-30-release-blocked.json`，两者 `provenanceCheck` 均 `enforced=true, matched=true`）。同提交代码的 debug 构建 + workspace 隔离配置运行：`m7-trash-e2e` 15 步 passed（`perf/m7-trash-e2e-2026-12-30-debug.json`）、`m7-link-format-e2e` passed（`perf/m7-link-format-e2e-2026-12-30-debug.json`）；**debug 结果仅作真机流程诊断，不替代 release 判定**。待正常 Windows 桌面会话或 CI/Platform Smoke 环境用当前 release exe 复跑 7 个 M7 E2E（DEBT-56）。
- **P0-08 追加（2026-12-30）**：CI 最新 RustSec DB 的 RUSTSEC-2026-0740（zbus 5.19.1→^5.19.2）与 RUSTSEC-2026-0741（zvariant 5.15.0→>=5.15.2）由锁文件提交 `66613a5` 修复（zbus/zbus_macros 5.19.2、zvariant 5.15.2、zvariant_utils 4.2.1；最小 8 行 diff）；PR #193 CI 5/5 checks success；本地 advisory DB `48840953`（1698 条）陈旧，仅离线回归。
- **DEBT 登记**：`DEBT-16` 关闭（写解析层规范化拒绝，含 8.3 短名；读路径有意放行）；新增 `DEBT-55`（改名/移动目标已存在只拒绝并提示 `E_FILE_EXISTS`，旧三选项可用性回退，后续恢复 RenameNew 策略；附件仍三选项）、`DEBT-56`（release 真机 E2E 环境限制与 `m7-closure-review` 原始清单归档缺口）、`DEBT-57`（`internal_data_reset_impl` 全链路含 AppHandle/reconcile 无单测，已测 `reset_current_vault` 删库/重开/计数/两前提；完整命令链待测试床）；`DEBT-14` 未关闭、`DEBT-21` 其余子项待复核。
- **PR #194（2026-12-31）**：清理 CI 待验证残留；AC-VAULT-03 计时改为 3 次切换取中位数 <2s（CI 并发单次抖动 2.065s；本机中位数 470/231ms），真实性能回归仍失败。
- **仍待回填/未闭环**：① release 真机 E2E 正常桌面/CI 环境复跑；② `m7-closure-review` 原始清单归档；③ DEBT-14 命令包装层测试床、DEBT-21 其余子项。本地全量 20/20 门禁已在 `66613a5`（锁文件提交）上复跑通过（`gitDirty=false`，`perf/m1-m7-remediation-gates-2026-12-30.json`），其后仅 docs/perf 回填。

## 12.9 第 1 步复验与 M7 收口（2026-12-31）

> 分支 `fix/m7-closure-e2e-debt-20261231`（从 `main` `ebf73c3` 切出）；除 AC-SEC-03 复测发现的 WebView2 背景网络配置修复（`dfb04dd`）外未改产品功能代码。最终 E2E 证据提交 `7b7ddb6`（clean）。

- **release 产品 exe 重建**：`pnpm tauri build --no-bundle`（runtime 提交 `dfb04dd`）→ `target/release/knowl-pad.exe` sha256 `506B9BD54342A81F3882A8C8A4CA2366DAFCDDAB10169391A65461C60908F12F`、14863360 字节；`perf/m1-m7-product-exe-provenance-2026-12-31.json`；生成产物 `target/release/build/knowl-pad-bfde757f7e50a32b/out/capabilities.json` 5 项权限、无 opener；`caps-audit --generated` 通过（1 份、自检 32/32）。
- **E2E 测量构建口径（D-49）**：wry 0.57.2 配置了 `additionalBrowserArgs` 时经 `CoreWebView2EnvironmentOptions.set_additional_browser_arguments` 显式传参，WebView2 忽略 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`（实测无 `--remote-debugging-port`、端口不监听），产品 exe 不启用远程调试。故按 D-49 同代码提交的 release 测量构建：通用 `F4B220…`/14863360B（仅追加 CDP 参数，6 份 E2E，`perf/m1-m7-e2e-exe-provenance-2026-12-31.json`）；AC-SEC-03 专用 `22B489…`/14863360B（再加 `--proxy-server=http://127.0.0.1:9223 --proxy-bypass-list=<-loopback>`，`perf/m1-m7-e2e-sec03-exe-provenance-2026-12-31.json`）。脚本 `--cdp-port`/`--proxy-port`（`1f54c51`/`17123b6`，非运行时）。
- **7 份 M7 E2E 全部 passed:true**（`perf/m7-*-2026-12-31.json`；`codeCommit=7b7ddb6`、`codeDirty=false`、provenance 强制校验 matched）：`m7-debt41-lock-e2e`（2 步）、`m7-trash-e2e`（15 步）、`m7-trash-expire-e2e`（3 步）、`m7-trash-kill-e2e`（3 步）、`m7-perf02-virtual-e2e`（1 步）、`m7-link-format-e2e`（3 步）、`m7-sec03-zero-network`（600s、cycles 487、failures 0；CDP external 0/internal 2576、proxy 0、TCP external 0/98 samples/errors 0）。
- **AC-SEC-03 复测发现与修复**：第 1 版测量构建（`120898…`，`ebf73c3`）600s：CDP/TCP external 0、failures 0，但 proxy 捕获 3 条 WebView2 后台 CONNECT（`config.edge.skype.com:443` ×2、`edge.microsoft.com:443` ×1；本地代理 502 拒绝、无实际外连）→ 判定不通过，报告 `perf/m7-sec03-zero-network-2026-12-31-attempt1-proxy-background.json`、v1 provenance `perf/m1-m7-e2e-sec03-exe-provenance-2026-12-31-v1.json`。根因：WebView2 后台服务（Edge 实验配置/组件更新）；此前 12-25/27 探针的 WebView2 代理参数被 wry 忽略、TCP 采样漏短连接，故未暴露。**修复**：生产 `tauri.conf.json` 的 `additionalBrowserArgs` 追加 `--disable-background-networking --disable-component-update`（`dfb04dd`）；`tests/security/caps-audit.mjs` 锁定这两个开关（自检 30→32/32）；重建产品/测量构建后 2 分钟烟测 proxy=0（非正式证据），10 分钟正式复测通过。**运维注意**：Chromium 开关非 WebView2 官方公开列表，Runtime 大版本更新后须复测 AC-SEC-03。
- **closure 原始清单补档**：`m7-closure-review` 两轮原文自 DSH 会话缓存恢复，原样归档为 [M7收尾独立审查-m7-closure-review-2026-12-27.md](./history/M7收尾独立审查-m7-closure-review-2026-12-27.md)（仅补来源说明、未改写）；DEBT-56 归档缺口关闭。
- **DEBT 收口**：**DEBT-21 关闭**（见 §13.2 本行 2026-12-31 条）；**DEBT-14 分派**（`perf/p2-04-command-matrix-2026-12-31.json`：74 命令 covered 38/partial 35/gap 1；新增 9 条用例；剩余包装层测试床 → M8 34 条、M9 2 条）；**DEBT-57 分派 M8**；**DEBT-56 关闭**。
- **门禁与 CI**：本地全量 **20/20 门禁通过**（`perf/m1-m7-closure-gates-2026-12-31.json`：`gitSha=5aaa64f…`、`gitDirty=false`；其后提交仅 perf/docs）；**CI/Platform Smoke：PR #195（5/5 checks success）**。CI 首轮暴露门禁 7 新 high（js-yaml `GHSA-2xrw-5p2q-h55j`，eslint 传递依赖），已按 R-17 以独立锁文件提交 `5aaa64f` 升至 js-yaml 4.3.3（`pnpm audit` 0 high / 11 moderate+low；`cargo audit` 0 vulnerability）后复跑。

- **最终判定**：**M7 复验通过（附 D-49 release 测量构建口径说明）**——产品 release exe 重建并单独审计；7 个 M7 E2E 在同代码提交的 release 测量构建上全部通过；closure 补档；DEBT-21 关闭、DEBT-14/57 分派 M8/M9、DEBT-56 关闭。**M5 维持有条件通过**；M8–M10 未开始。

## 12.10 第 2 步口径决定（2026-12-31 业主确认，按推荐）

> 依据：PRD **D-81**。以下 4 项产品/安全口径 + 1 项 M7 口径确认，作为 M8 首批实施与文档落账基准；①③④ 为**运行时改动**，统一放进 M8 首批（随 M8 release 重建刷新 provenance），不单独改动当前 M7 证据对应的运行时输入。

- **① capabilities 收窄为 3 项**（M8 首批）：移除前端无直调的 `shell:allow-open`、`process:allow-restart`，保留 `core:event:default`、`core:window:allow-destroy`、`dialog:allow-open`；同步 `tests/security/caps-audit.mjs` 精确白名单/反向自检、§9.1.1/§9.1.2、AC-SEC-02 证据与 §6.3 权限措辞；M9 更新链路需要重启时再按 SEC-05 加回并复审（不得预写为已移除）。
- **② DEBT-53 关闭（口径：V1.0 不自动淘汰）**：`conflict-*` 冲突备份保持可恢复副本，不自动删除；经「删除本地数据」显式清理（`internal_data_preview` 已计入备份数）。M8 在本地数据面板增加冲突备份计数/手动清理（保留最近一次）；NFR-REL-05 的“可配置 N / 淘汰前 UI 告知”缺口登记 **DEBT-58** 归 M8。
- **③ DEBT-54 → `E_FILE_TOO_LARGE`**（M8 首批，保留至实施后关闭）：`src-tauri/src/error.rs` 与 `crates/kp-domain/src/error.rs` 新增 `FileTooLarge` 变体 + `E_FILE_TOO_LARGE` 映射；`attach_support::too_large` 改返回该变体（文案保留文件名与 20MB）；更新 `attach_tests`/错误映射测试；前端按错误码/文案展示保持一致；同步 PRD §5.2 备注与 DEBT-54。
- **④ DEBT-55 → 恢复完整三选项**（M8 首个功能批，保留至实施后关闭）：链接改写确认流遇到目标已存在时提供「重命名新建 / 覆盖（二次确认 + 先备份）/ 取消」；`renameNew` 先生成未占用名 `<stem> N.<ext>` 再按新目标生成预览；`overwrite` 先备份现有目标到 `conflict-*`，且备份、改名/移动、链接改写与回滚属同一次可回滚操作；补冲突矩阵/E2E。未实施前当前行为（拒绝并提示 `E_FILE_EXISTS`）保留，不提前写成已恢复。
- **⑤ 接受 D-49 release 测量构建口径**：7 个 M7 E2E 运行于与产品 exe 同代码提交的 release 测量构建（仅追加 CDP/代理参数），产品 exe 的 ACL/caps 由 caps-audit 单独验证；报告/README/真源不称“产品 exe 跑过 CDP E2E”。**M7“复验通过（附 D-49 release 测量构建口径说明）”结论生效**。
- **M8 首批范围（业主确认）**：capabilities 收窄；DEBT-14/57 命令包装层测试床（`tauri::test`/`*_impl`，会改 Cargo/运行时并刷新 provenance）；DEBT-54；DEBT-55；DEBT-53/58 备份清理与 NFR-REL-05 缺口；FR-FILE-27；AC-EDITOR-02/NFR-PERF-07；9 项设置（files 3 + search 4）；FR-LINK-12；FR-EDITOR-20~24；图谱 RSS 同进程观察。


## 12.11 2027-01-01 M5 真机冒烟 89 项复测与新发现

> 依据：M5 复测报告 [M5真机冒烟复测-2027-01-01](../docs/history/M5真机冒烟复测-2027-01-01.md)；证据 [perf/m5-smoke-2027-01-01.json](../perf/m5-smoke-2027-01-01.json)；PRD D-82。

- **结果**：89 项 85 通过 / 3 失败（P2 间歇、B2、G2）/ 1 未完整核验（11.2）；增补 5.4b=known（DEBT-55）；另 2 项观察（builtAt、G3 保留文件被残留 WAL 尝试改写）与测试环境说明。M5 **维持有条件通过**。
- **新登记**：DEBT-59（B2 is_leaf 覆盖，AC-TAG-01）、DEBT-60（G2 重建横幅在欢迎页不可达）、DEBT-61（IndexBadge 漏 completed 事件卡「索引中」）、DEBT-62（标签起始边界缺全角标点/夹具）、DEBT-63（builtAt 被每次开库重写）、DEBT-64（11.2 安装包/快捷方式未核验+旧安装器图标默认）。建议 B2/G2/P2 纳入 **M8 首批或独立 bugfix**，F4 口径与 11.2 复验待业主确认；修复后重建 release（刷新 provenance）并复测 P2/B2/G2/F4/11.2。
- **测试环境修正（非产品缺陷）**：配置 seed 用 Windows 原生反斜杠（否则启动恢复新增重复 vault 行）；Node 调 Windows PowerShell 5.1 显式设 PSModulePath；webview 剪贴板哨兵由页面写（PowerShell Set-Clipboard 后 WebView2 writeText 会弹权限提示）；后台任务用 CDP Page.bringToFront 恢复焦点；虚拟化时钟 pin 4 核+重试。
- **M8 开工前待办/裁定项**：[M8启动前任务清单-2027-01-01](../docs/history/M8启动前任务清单-2027-01-01.md)（2027-01-01 记录）——含 D1–D5 待业主裁定（M5 缺陷处置路径、F4 口径、11.2 时点、首批范围/顺序、低优先观察）、P1–P4 计划/测试资产、T1–T5 技术前置与 DoR；本表为执行台账，裁定结果回写 D-82/真源。
- **2027-01-01 裁定（PRD D-83）**：**D3** 11.2 延后至 M8-A 首个 release candidate（M8-A 配置 installerIcon + 安装/快捷方式验收脚本；D1=A 时并入 M5 hotfix release）；**D4** D-81 范围不变，按 **M8-A（A1 基础与收口 + A2 DEBT-55 首个功能批）→ M8-B（编辑器内核）→ M8-C（可靠性与收口）** 推进，DEBT-09/25/37 与 capabilities 预检在对应批前完成；**D5** DEBT-63 仅文档澄清、G3 记为已知限制（不新增运行时改动）、测试包 2027-01-01 勘误 + A4 夹具修正 + 5.6 焦点确认在 M8-A 前完成；**D1/D2 仍待业主裁定**；**按业主指示不单独起草《M8 任务拆解与验收清单》**；新会话立即任务见任务清单 §8。
- **2027-01-01 D1/D2 更新（PRD D-84）**：**D1=A、D2=A 均按推荐裁定**——D1：先完成 M5 收口 hotfix（B2/G2/P2 + F4〔D2=A〕；补回归 → 重建 release/刷新 provenance → 复测 P2/B2/G2/5.3/11.2；11.2 按 D3 并入 hotfix release）→ 更新 D-82/AGENTS → 再正式开 M8；DEBT-55 仍归 M8-A2。D2：扩展 `tag.rs` `is_start_boundary` 接受中文全角标点并补回归测试/B5/测试包 5.3/F4 预期，作为 F4 修复随 hotfix 优先执行。D3–D5 仍按 D-83。


### 12.11.1 2027-01-01 M5 收口 hotfix 实施与复测（D1=A / D2=A / D3 / D5）

> 完整报告：[M5 收口 hotfix 复测-2027-01-01](M5收口hotfix复测-2027-01-01.md)；PRD **D-85**（并见 D-82/D-83/D-84）；证据 `perf/m5-hotfix-*`；代码 PR #201。

- **代码修复（PR #201；代码 `70d3ab7` + R-17 锁文件 `b06a0f4` 修复 RUSTSEC-2026-0752 zbus/zbus_macros 5.19.3；rebase 合并后 main `b06a0f4`）**：
  - **B2 / DEBT-59**：`TAG_UPSERT_SQL` / `index_tag_batch` 多行 upsert 改 `MIN(tag.is_leaf, excluded.is_leaf)`（AND，0 胜）；同 chunk `collect` 按 AND 合并；写路径只降不升。全量 finalize 与增量 `apply_changes` 在孤儿清理之后调用 `index_resolve::recount_tag_is_leaf` 按 tag 表层级重算（`substr/length` 精确前缀，避免 LIKE `_` 通配），子标签删除/改写后父标签恢复叶子。`display` 首次胜、`depth` 语义不变；`recount_tags` 仍只重算 `ref_count`。
  - **G2 / DEBT-60**：恢复/降级状态与一次性检查移入 `useVaultStore`（会话内 `system_info` 只成功取一次、失败不缓存可重试、缓存后的 `lastVaultUnavailable` 只交首个调用方）；`VaultList` 渲染同口径 `global-recovered`（`role=status`、含保留文件名、dismiss）；`workspace` store `storeToRefs` 复用并保留公开接口；`clearGlobalRecovery` 只清恢复、不误清未决降级。
  - **P2 / DEBT-61**：`IndexBadge` 先注册 completed/cancelled/failed（终态）+ progress 监听，再首次 refresh；`refreshSeq` 丢弃旧响应/统计；未就绪时 500ms × 最多 60 次有界 `setTimeout` 轮询（progress/completed/cancelled/手动重建重置预算；ready/failed/Vault 置空/卸载清理）；订阅失败不阻断 refresh 且错误可见（R-15）。
  - **F4 / DEBT-62（D2=A）**：`crates/kp-domain/src/md_parse/tag.rs::is_start_boundary` 接受中文全角标点 `：，。；！？（）【】「」『』《》〈〉、…—～·“”’`；ASCII 边界/字符集/`#123` 拒绝/`abc#def` 不误判不变。属解析规则语义变化 ⇒ `PARSER_VERSION` **1→2**、同步 `PARSER_SOURCE_HASH` 与配对版本（旧索引下次打开全量重建；`parser_source_guard`/`index_built_by_older_parser_version_is_rebuilt` 通过）。`SCHEMA_VERSION` 当前值 `3`（2026-12-18 M6，DEBT-26；本轮同步更正 §4.6 文档旧值 2）。
  - **DEBT-63（仅文档澄清）**：`commands.ts`、`storage/index.rs::write_meta` 注释 + PRD §3.2/§5.3.7 + §13.2：`builtAt` 实为最近开库/元信息写入时间，不是上次全量构建时间；无运行时改动。
  - **11.2 验收脚本**：`scripts/verify-installer-shortcut.mjs` + `scripts/lib/installer-verify-{runtime,phases,cleanup,report,bundle-type}.mjs` + `installer-verify-windows.ps1`；`tauri.conf.json` 配置 `bundle.windows.nsis.installerIcon` / `uninstallerIcon` = `icons/icon.ico`。
- **回归与门禁**：Rust `kp-domain` 360 passed、`knowl-pad` 434 passed；前端 70 files / 932 tests；clippy/fmt/typecheck/lint 通过；本地 **20/20 门禁**（`perf/m5-hotfix-gates-2027-01-01.json`，`gitSha=65de061`、`gitDirty=false`；tree `b9a308d9…` = 合并后 main `b06a0f4` tree）。首次门禁暴露环境 PATH 的 nvm-desktop pnpm shim 与一次 Rust 测试进程异常退出（单跑通过），修正 PATH/无并发后 20/20；门禁脚本未改。**PR #201 CI/Platform Smoke 5/5 success**。
- **构建与 provenance（D-49）**：从 main `b06a0f4` 干净树构建（`gitDirty=false`）——产品 exe `target/release/knowl-pad.exe` sha256 `550B00C3D7F2930B5E799666D6E754F87A3B3971DC14A7422A77E5DBC2138DD0`/14,866,432B（`pnpm tauri build`，201,098 ms）；D-49 测量 exe `target/e2e/knowl-pad-e2e.exe` `889973F7A49F3E6F85C84966F5C9DC471B80A225C8BFF3F625B813C51206F4E6`/14,866,944B（`--no-bundle --config target/e2e/tauri.e2e.conf.json`，178,513 ms；仅追加 CDP 两参数）；NSIS `AD6CAFA3…`/6,969,891B；MSI `9161AE87…`/8,458,240B；caps-audit `--generated target/release/build/knowl-pad-bfde757f7e50a32b/out/capabilities.json` 通过（生成产物 1 份、自检 **32/32**、5 项 ACL 无 opener；Cargo 复用构建脚本缓存 mtime 为 2026-12-30，内容与源一致）。provenance：`perf/m5-hotfix-product-exe-provenance-2027-01-01.json`、`perf/m5-hotfix-e2e-exe-provenance-2027-01-01.json`、`perf/m5-hotfix-caps-audit-2027-01-01.json`。旧 exe 不用于新证据；测量 exe 与产品 exe 职责不混称。
- **真机复测（D1=A/D-84）**：release-e2e 测量 exe `889973F7…` + 2027-01-01 夹具（主库 git `0912085`）；真实配置快照/隔离/恢复并逐文件校验（结束 4 文件/101,644B）。**12/12 必需项 + 18/18 检查通过**：P2 12/12（冷 8/8 + 暖 4/4，STUCK=0、ERR=0，后端就绪最大 1642ms、UI 最大时延 2ms；P2-source 核对 IndexBadge.vue `e9af6646…`）；B2（项目/alpha/beta isLeaf=false/false/true，SQLite 0/0/1，分支徽标可见）；B5=「共 13 个标签；未分类 392 篇」（旧 10/397）；B5b 超时库 `正常` 入库（1 标签/2 未分类）；B4 项目/alpha 5 篇；G1–G5 通过（G2 欢迎页 `global-recovered` 恰好 1 个可见、dismiss/进工作区/切回均 0；G3 19B→36,864B KNOWN 限制；G4 无横幅；G5 还原一致）；5.3 移动成功、未保存标记保留、官方夹具 `标签：#移动用例` 入库且 tag_notes 跟随 `笔记/待移动.md`→`归档/待移动.md`（4ms）；5.7 refs=3、红字、「仍然删除」、取消保留；A4 仅命中 `短语连续.md`；A9=371/上限 300；5.6 3/3 默认名/初始焦点/创建打开；**5.6-focus 前台 `focusInEditor=true` 3/3**（历史 false 很可能是后台/失焦采样，旧 exe 前台也 3/3 true，非回归）。证据 `perf/m5-hotfix-retest-2027-01-01.json`（175,139B，sha256 `CD8C14F4…`）+ 7 张截图。
  - **未在本次聚焦复测中重跑**：5.4b（known/DEBT-55）、10.6、T1、T2、8.1、9.1、9.3；沿用 2027-01-01 记录，不冒充本次通过。旧 exe 本轮 P2 未自然复现旧间歇（12/12；历史 probe24 2/6、probe23 3/8）已如实说明，未用旧结果替代新 exe。
- **11.2（D3 / DEBT-64）**：attempt1 `acceptance11_2=fail`（仅 4 项安装版 exe sha 判定；setup 图标/快捷方式/卸载清理已通过）→ 根因：Tauri v2.11.5 给 NSIS/MSI 安装版 exe 写入 bundle-type 标记，与产品 exe 仅差 3 字节（`UNK`→`NSS`/`MSI`，偏移 `14072200..14072202`）；非产品缺陷。失败证据归档 `perf/m5-hotfix-11-2-installer-2027-01-01-attempt1-bundle-type-patch.json`（sha256 `63133EA0…`）+ `-attempt1-bundle-type-patch-icons/`。脚本判据修正为「产品 exe 恰好一个 `__TAURI_BUNDLE_TYPE_VAR_UNK__` → 构造期望 NSS/MSI 载荷；安装版 exe 与快捷方式目标 raw sha/bytes/全字节必须等于对应期望载荷，且与产品 exe 仅该 3 字节不同」；不放宽、不忽略差异。最终重跑 **`acceptance11_2=pass`、`pass=true`、exit 0、failed/blocked/skipped=[]、23 步全 pass**：setup 图标=产品图标且非旧 NSIS 默认（像素哈希 `a9ea738a…`）；NSIS 安装版/快捷方式目标=期望 NSS 载荷 `BCD35B3E…`/14,866,432B；开始菜单快捷方式 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Knowl Pad.lnk`；uninstaller 图标生效；启动窗口 pass（pid 16588/标题 Knowl Pad/responding=true/610ms）；卸载清理 pass；MSI 安装版=期望 MSI 载荷 `007CA1D6…`、快捷方式 `%ProgramData%\Microsoft\Windows\Start Menu\Programs\Knowl Pad\Knowl Pad.lnk`、ProductIcon 与产品一致、卸载注册项 HKLM `{0D3F4557-…}`、清理 pass；MSI 文件本身为 Windows Installer 默认文件图标（Tauri WiX 无该文件图标配置，已知说明，不伪造通过）。证据 `perf/m5-hotfix-11-2-installer-2027-01-01.json`（65,118B，sha256 `91DCC4FA…`）+ `-icons/`（9 PNG）。**DEBT-64 关闭**；真实配置已恢复原样。
- **测试包 2027-01-01 勘误 + A4 夹具修正（D5）**：外部测试包 `C:\DSHpro\KP-真机测试包-2026-11-15` 新增 2027-01-01 勘误与 `verify-zero-change.ps1`；`短语不连续.md` 去掉连续「完整短语」并重建四套夹具（主库 git `0912085`，421 文件/411 md，超时库 4、大库 30001、第二库 5；`.obsidian` 与旧基线一致）；勘误回填 B5=13/392、B3/B4、B5b、P2/B2/G2/G1–G5、5.3/F4、5.7=3、A4、A9=371、5.6 前台焦点；未重跑项如实标注；installers 替换为本次构建（NSIS `AD6CAFA3…`、MSI `9161AE87…`、便携 `550B00C3…`）并重算 SHA256SUMS（21 项，bad=0）；G 节记录 G2 预期与 G3 已知限制。
- **状态**：**M5 由有条件通过改判通过**（2027-01-01）；DEBT-59/60/61/62/64 关闭、DEBT-63 文档澄清关闭、DEBT-55 仍归 M8-A2；G3 已知限制写入 §13.3；NFR-PERF-04 端到端仍→M9。**下一步：按 D4 启动 M8-A1**；不单独起草《M8 任务拆解与验收清单》。


### 12.11.2 2027-01-01 M8-A1 启动（D4 之后；D-81 首批基础项）

> 启动记录：[M8-A1 启动记录-2027-01-01](../docs/history/M8-A1启动记录-2027-01-01.md)；PRD **D-86**；**不单独起草《M8 任务拆解与验收清单》**。

- **启动条件**：M5 收口 hotfix 已完成并验证（PR #201/#202 合并；main `e91573f`）；按 D4 顺序启动 M8-A1。
- **T3 capabilities 收窄为 3 项（已完成）**：`src-tauri/capabilities/default.json` 移除 `process:allow-restart` 与 `shell:allow-open`（对象权限），保留 `core:event:default`、`core:window:allow-destroy`、`dialog:allow-open`；不允许任何对象权限声明。预检确认前端无 `@tauri-apps/plugin-shell` / `@tauri-apps/plugin-process` 直接引用；外链仍由 Rust `open_external` 承接；M9 更新后重启需要时按 SEC-05 复审加回。`tests/security/caps-audit.mjs` 白名单改为 3 项、禁止 `shell:*`/`process:*` 与所有对象权限、自检由 32 项改为 30 项（删除 5 项 shell URL 正/反例，新增 3 项「不得加回」回归）；`node tests/security/caps-audit.mjs` **通过（自检 30/30；生成产物 1 份校验通过）**（本地 debug 构建已按新 capability 重新生成）。
- **DEBT-54 `E_FILE_TOO_LARGE`（已完成，DEBT-54 关闭）**：`kp_domain::error::AppError` 新增 `FileTooLarge(String)`（`#[error("{0}")]`，`code() = E_FILE_TOO_LARGE`，`kind() = FileTooLarge`）；`attach_support::too_large` 改返回 `AppError::FileTooLarge`（文案保留文件名 + 20MB 上限，超限仍不落盘/不建目录/不覆盖/不消耗编号）；`attach_tests` 4 处超限断言改用 `E_FILE_TOO_LARGE`（其余 `E_IO_FAILURE` 断言不变）；TS `src/core/ipc/errors.ts` 增 `E_FILE_TOO_LARGE` 常量；`src-tauri/src/error.rs`（未编译的旧副本）同步变体以保持一致。PRD §5.3.2 备注更新。
- **A1 剩余（进行中/待续）**：DEBT-14/57 命令包装层测试床、DEBT-53/58 备份清理与 NFR-REL-05 缺口、9 项设置（files 3 + search 4 + 其余）、FR-FILE-27 进度/取消、FR-LINK-12 片段高亮、AC-EDITOR-02/NFR-PERF-07 输入延迟、图谱 RSS 同进程观察；T1（DEBT-09 spike）/T2（DEBT-25/37）/T4（核心设计）在 M8 对应批（M8-B/C）前完成。
- **证据边界（如实）**：M8-A1 改动（capabilities / 错误码）属运行时改动；**M5 hotfix 的 release exe `550B00C3…` 与测量 exe `889973F7…` 仅覆盖至 main `e91573f`（不含 M8-A1 改动），不得用于 M8-A1 结论**。M8-A1 收口或下一 release candidate 须重新构建 release 并刷新 provenance/caps-audit（门禁 11 已覆盖新 capability；本地 debug 生成产物已校验）。

## 13. 实施路线与技术债

### 13.1 里程碑与本文档章节的对应

里程碑规划见 PRD §9.1。本节补充**每个里程碑的技术交付物与验证方式**：

| 里程碑 | 本文档相关章节 | 关键技术验证 |
| --- | --- | --- |
| **M0 工程初始化** | §2 工程结构、§3.3 TS 配置、§3.4 Vite 8 验证、§3.5.4 Cargo.toml、§11.4 CI、§11.7 配置文件 | ① Vite 8 三项回归的规避验证（§3.4.3 的 4 项）② **Rust 1.88 toolchain 下全依赖 `cargo check` 通过**（版本号已于 2026-09-19 核实锁定，此步验证 features 与 major bump 后的 API 签名）③ 三平台空窗口启动 ④ CI 门禁跑通（当时 16 项，门禁 17 契约校验随后补入）⑤ `DEBT-08` 决策：确认 MSRV 1.88 在目标构建环境可用 |
| **M1 存储与 Vault** | §4 数据架构、§6.2 路径安全、§6.3 原子写入、§9.1 Capabilities | ① AC-REL-01 强杀一致性 1000 次 ② AC-SEC-01 路径穿越全拦截 ③ 全局库迁移测试 |
| **M2 文件树与基础编辑** | §7.3 虚拟滚动、§7.4 编辑器适配层 | ① AC-FILE-06 十万节点 50 FPS ② AC-EDITOR-02/05/06 |
| **M3 解析与索引引擎** | §5.1 解析器、§5.2 分词、§5.3 索引、§5.4 监听 | ① 附录 B 兼容性 ≥ 99% ② AC-REL-03 索引重建一致 ③ 监听死循环防护测试 ④ inotify 降级测试 |
| **M4 链接与反链** | §6.1 批量改写器 | ① AC-FILE-01/02 ② AC-LINK-01~05 ③ 回滚失败路径的 UI 提示验证 |
| **M5 搜索与标签** | §5.2 分词查询侧、§7.2 渲染管线 | ① AC-SEARCH-01~06 ② AC-TAG-01~04 |
| **M6 图谱与附件** | §7.5 前端性能预算 | ① AC-GRAPH-01~04 ② AC-ATTACH-03 零网络请求 |
| **M7 安全加固与回收站** | §9（按 PRD §9.1 与 D-68 的 M7 范围） | ① AC-SEC-02~04 全通过 + AC-SEC-01 回归 ② DOMPurify 启动自检 ③ AC-TRASH-01~04（AC-SEC-05 归 M9，D-68） |
| **M8 编辑器正式版** | §7.4 ED-01~06、§3.2.4 代码高亮方案 | ① **先行 spike**：`legacy-modes` 的 StreamParser 能否经包装供 `highlightCode()` 使用（决定语言覆盖是约 14 种还是约 100 种，`DEBT-09`/`TR-09`）② AC-EDITOR-01/03/04/07 ③ NFR-PERF-07 ④ **高亮切换验证**：编辑态与阅读态代码块配色一致（`HL-05`）；`md-editor-v3` 及其内置 highlight.js 样式已完全移除、无死代码（`HL-06`）；阅读态高亮输出仍经 DOMPurify 净化（`HL-01`，用 AC-EDITOR-01 的 XSS 用例复验）⑤ `HL-07` 行数阈值实测标定 |
| **M9 更新与发布** | §9.4、§11.2~11.6 | ① AC-UPDATE-01~05 ② **AC-SEC-05（D-68）** ③ 干净虚拟机全链路 ④ §11.6 发布清单 |
| **M10 V1.0** | 全部 | PRD SJ-01~06 |

### 13.2 关键技术债登记

| 债项 | 描述 | 影响 | 偿还计划 |
| --- | --- | --- | --- |
| `DEBT-01` | MVP 阶段用 `md-editor-v3`，仅支持工具栏 + 分屏预览，**缺少 Live Preview（所见即所得）能力** | 早期版本编辑体验平庸：源码与渲染结果分栏显示，不如单栏即时渲染流畅 | M8 替换为 CodeMirror 6 并实现 Live Preview（适配层已隔离，§7.4） |
| `DEBT-02` | `style-src` 含 `unsafe-inline`（§9.1.2） | CSS 注入的理论风险（UI 欺骗） | 评估 Tailwind 4 与 Vue 是否能改为 nonce 方案；V1.1 |
| ~~`DEBT-03`~~ ✅ **已关闭**（2026-09-20） | jieba 词典全量内置，安装包增大约 5MB | ~~分发体积~~ 不再构成约束 | **决策**：`OPEN-02` 定为全量内置，且当前阶段不以打包体积为约束（`[profile.release]` 的 `opt-level` 已由 `"s"` 改为 `3`，见 §3.5.1）。故本项不再作为债务。**保留编号不重排**，避免其他章节引用失配 |
| `DEBT-04` | 索引库 `link_candidates` 用 TEMP TABLE 做全局裁决，10 万文件规模下可能慢 | 大库首次索引时间 | **✅ 已由 M3 解决并实测**（2026-10-07 复核回写）：十万文件/一万链接的裁决 **1,597–2,066 ms**（原 750,890 ms，约 300–470×），远低于 NFR-PERF-03 的 8min 预算；回归用例 `debt_04_link_candidates_scale_to_100k_files` 常驻 |
| `DEBT-05` | macOS E2E 受 `tauri-driver` 限制，可能降级为人工验证 | 回归风险 | M0 确认限制范围；评估 `WebDriverAgent` 或其他方案 |
| `DEBT-06` | ~~Gitee Go 的 action 生态弱于 GitHub Actions，CI 配置可能需多轮调试~~ ✅ **已关闭（2026-09-25）**：CI 已迁移至 `.github/workflows/`（`ci.yml` + `release.yml` + `platform-smoke.yml`，`actionlint` 通过），发布由 `scripts/publish-gitee-release.mjs` 同步 Gitee Release | M0 工期 | 见附录 D.3 第 1/2 项 |
| `DEBT-07` | ✅ **已关闭（2026-09-19）**：`file_alias` 表原在 PRD §3.2.1 的 DDL 中未定义，但 §5.3.3 的链接裁决依赖它 | Schema 不完整 | 已补入 PRD §3.2.1：`file_alias(file_id, alias)` + `idx_alias_lower`，并同步更新 PRD §3.2.2 的查询模式表。本文档 §5.3.3 的裁决 SQL 现已有对应 schema 支撑 |
| `DEBT-08` | **MSRV 两次抬升**：2026-09-19 由 `time 0.3.55` / `image 0.25.10` 抬到 `1.88`；2026-09-30 因 tauri 2.12 家族（`tauri-utils 2.10.0`、`muda 0.20.0` 等）再次抬到 **`1.90`** | ① CI 与所有开发者 toolchain 必须 ≥ 1.90；② 部分企业内网离线镜像可能未同步；③ 依赖升级会继续抬高 MSRV，需靠 MSRV 感知解析守住 | ✅ **已处置**：`.cargo/config.toml` 启用 `resolver.incompatible-rust-versions = "fallback"` + 工作区 `resolver = "3"`，解析不再越界；每次抬高 MSRV 需同步更新 `rust-toolchain.toml`、3 个 workflow 与本文档矩阵 |
| `DEBT-09` | **阅读态代码高亮的语言覆盖不确定**（2026-09-21 评估发现）。Lezer 原生 grammar（`@lezer/*`）仅约 **14 种**语言；`@codemirror/legacy-modes` 虽含约 **100 种**，但它导出的是 **StreamParser**（旧式流式接口），能否经 `StreamLanguage.define()` 包装后供 `highlightCode()` 使用**未经验证** | 若 legacy-modes 链路不可行，阅读态仅 14 种语言可高亮，SQL/Bash/Ruby/TOML/PowerShell 等常见语言（`@lezer/sql`、`@lezer/bash` 已确认**不存在**，npm 404）只能纯文本降级——对技术笔记用户是明显体验缺口 | **M8 启动时先做最小 spike**：取 `legacy-modes/mode/shell` 走通一次 `highlightCode()`。① 可行 → 按需注册约 100 种语言，本债项关闭；② 不可行 → 在「接受 14 种上限」与「阅读态改用 highlight.js/shiki（需正式变更 `ED-06`）」之间做产品决策。详见 §3.2.4「语言覆盖」 |
| `DEBT-10` | PRD §8.3 要求 Rust `domain/` 覆盖率 ≥ 85%，而门禁 6 原先只跑 `cargo test`，**无覆盖率度量与阈值强制** | 覆盖率承诺不可验证，domain 层质量无法随迭代守护 | **本版已落地**：`rust-toolchain.toml` 与 CI 增加 `llvm-tools-preview`，CI 安装 `cargo-llvm-cov` 并执行 `cargo llvm-cov --fail-under-lines 85`；本地由 `pnpm gate:rust` 覆盖 |
| ~~`DEBT-11`~~ ✅ **已关闭（2026-09-30）** | ~~发布说明与版本号自动化暂缺~~：已落地**零依赖自研方案**——`scripts/changelog.mjs`（解析 Conventional Commits → 按类型分组渲染）+ `scripts/prepare-release.mjs`（推断递增类型 → 调 `bump-version.mjs` 同步四处版本 → 写入 `CHANGELOG.md`；默认 dry-run，`--write` 才落盘，工作区不干净时拒绝执行） | ~~CHANGELOG 需人工维护、版本号需手工同步~~ | 已由 `pnpm release:prepare` 覆盖；回归测试见 `tests/unit/changelog.spec.mjs`（18 项）。人工 review 仍作为最后一道确认（发布是显式动作） |
| `DEBT-12` | **Tauri 插件锁定版本落后于 §3.2 矩阵**（2026-10-04 M2 复核发现）。矩阵标注的是各插件当前稳定版，而 `src-tauri/Cargo.toml` 锁的是 M0 时期版本：`tauri-plugin-shell` 2.3.6（矩阵 2.4.0）、`tauri-plugin-opener` 2.5.5（矩阵 2.7.0，已核对 crates.io 当前稳定版确为 2.7.0）、`tauri-plugin-dialog` 2.7.3（矩阵 2.8.0）、`tauri-plugin-process` 2.3.1（矩阵 2.4.0）；`tauri` 本体一致（2.12.0） | 「按文档核对依赖」会得出错误结论；插件侧安全修复可能未纳入 | **M9 依赖冻结前**统一升级到矩阵版本并跑三平台冒烟（单独 PR，lockfile 变更独立成 commit，R-17）；若届时决定不升级，则把矩阵改为实际锁定版本并注明理由 |
| `DEBT-13` | **AC-EDITOR-05 的内核侧指标尚未在真机验证**（2026-10-05 M2 PR-7 登记）：`md-editor-v3` 的 2MB 打开耗时、输入延迟（<50ms）、滚动帧率（≥50FPS）、内存（<500MB）依赖真实 WebView，Node/jsdom 测不到 | 大文件编辑体验未经验证；M2 只覆盖了**我们这一侧**（§7.2 解析+渲染：**2.4MB ≈ 165ms**，见门禁 10 的 `markdownRenderLarge` 指标） | **M8 换 CodeMirror 6 时做正式验证**（真机 + NFR-PERF-07 口径）；若届时输入延迟不达标，按 M2 计划 §5③ 的口径继续顺延并在 M8 报告实测值（相关需求：AC-EDITOR-05 / NFR-PERF-07）。**2026-12-30 对齐 D-71/D-74**：AC-EDITOR-02 输入延迟另正式顺延 M8/NFR-PERF-07；本 DEBT-13 的 AC-EDITOR-05 内核侧仍归 M8 真机验证（同批） |
| `DEBT-14` | **Rust 命令层没有运行时测试床**（2026-10-05 M2 独立审查登记）：28 个命令（M2 净增 15）只有结构序列化断言，无 `tokio::test` / `tauri::test` 测试床；门禁 15 的 85% 只覆盖 `kp-domain` | PRD §8.3 要求「每个 Command 至少 1 正向 + 1 错误用例」；**B1（跟随重命名假冲突）正是长在这条缝里**——跨 TS/Rust 的契约错误三轮自检都没发现 | **M3 建立命令层测试床**（`tauri::test::mock_app` 或把命令体抽成可注入状态的服务函数），并把它接入门禁 15 的覆盖面（相关需求：PRD §8.3 / AC-EDITOR-05） **部分偿还（2026-10-05，M3 PR-1）**：`commands/index.rs` 已按此模式落地——命令体抽成 `parse_stored_signature`（纯函数）与 `read_stats(&DbPool)`，配 3 条真实临时索引库用例；**剩余**：按同一模式逐个抽出并补「1 正向 + 1 错误」用例（建议顺序：note_read/note_write → file_* → vault_* → settings_*） **部分偿还（2026-12-30，P2-04）**：74 命令覆盖矩阵 `perf/p2-04-command-matrix-2026-12-30.json`（与 Rust `#[tauri::command]` 逐条相等；197 条测试引用经 `tests/unit/p2-04-command-matrix.spec.mjs` 校验存在；covered 37 / partial 36 / gap 1 `file_reveal`）；新增 10 条真实命令/命令体用例于 `src-tauri/src/commands/quality_matrix_tests.rs`（`cargo test -p knowl-pad --locked quality_matrix_tests` 10 passed）。36 partial 主因是需 `tauri::State`/`AppHandle` 的命令包装层无 `tauri::test` 测试床与外部程序副作用（`attachment_open`/`file_reveal`/`open_external` 成功路径）。**DEBT-14 未关闭**：命令包装层测试床缺口仍在，建议后续指派 M8/M9 或独立测试床任务。 **续补（2026-12-31，仅测试文件，未改运行时/Cargo）**：新增 9 条用例（`index_tests.rs`/`state_tests.rs`/`file_tests.rs`/`trash_tests.rs`/`attach_tests.rs`/`vault_tests.rs`/`quality_matrix_tests.rs`）；新矩阵 `perf/p2-04-command-matrix-2026-12-31.json`：74 命令、**covered 38 / partial 35 / gap 1（file_reveal）**、withNegative 60、证据引用 211 条、unresolved 0、byDestination M8 34 / M9 2；`tests/unit/p2-04-command-matrix.spec.mjs` 4/4 通过，门禁 17 自检 15/15。`index_status` 因补 meta 损坏错误分支升为 covered。**DEBT-14 仍未关闭并按“分派”处理**：剩余 35 partial + 1 gap 的根因仍是命令包装层无 `tauri::test` 运行时测试床；2026-12-31 受 E2E 构建 provenance 约束（不得改 `Cargo.toml`/`Cargo.lock` 或抽 `*_impl`/泛型 `AppHandle`）未启用 `tauri::test`。去向：**M8**（34 条：启用 `tauri::test` feature 或抽命令体 impl，需改运行时/Cargo 并刷新构建 provenance）；**M9**（2 条：`attachment_open`/`open_external` 成功路径的外部程序副作用，注入 opener 替身或真机/E2E）；`file_reveal` 需 M8 先抽 `_impl`+注入点、M9 真机 E2E。 |
| `DEBT-15` | **「显示隐藏文件」的作用域与 PRD 不一致**（2026-10-05 M2 独立审查登记）：PRD 定为 **Vault 作用域**（FR-SET-04、§4.11.3），实现写进**全局** preference，切换 Vault 会串设置 | 跨 Vault 体验不一致；不涉及数据安全 | 改存 `vault_state`（已是每 Vault 作用域）或按 vault 分键；随 **M3/M5** 的设置面一起做（相关需求：FR-SET-04 / PRD §4.11.3） **已定口径（2026-10-05，M3 PR-6）**：文件树**默认视图走索引库**（`include_hidden = false`），**`include_hidden = true` 仍走直读** —— 索引按 `IGNORED_DIRS` 跳过 `.obsidian`/`.git`/`.knowledge`，若一律走索引就会出现"打开显示隐藏项却看不到隐藏目录"的名实不符；两处判定写在 `commands/file.rs` 与 `storage/index_query.rs` 的注释里  **2026-10-07 复核补充**：M3 的计划把该项列为 WP9 交付行但**未交付也未对账**，`fileTree.ts` 仍写全局 preference；另：索引数据源与直读在目录可见性上的差异已按同一忽略集收敛（M2 复核 blocker 修复），本项仍待**按 FR-SET-04 收敛为 Vault 作用域**。 **去向更新（2026-10-11）**：M4 已收尾但未做，改指 **M5**。✅ **已处置（2026-10-17，M5 批次 3）**：前端 `fileTree.ts` 把「显示隐藏文件」的读写改到**全局库的 `vault_state`**（按 `vault_id` 隔离，键 `STATE_KEY_SHOW_HIDDEN`），`restoreState` 以 vault_state 为**唯一权威**（不再读全局 preference）。**一次性兼容**：vault_state 没有该键时读旧版写在全局 `preference` 里的同名键，读到就**写回本 Vault**（老用户的选择不会无声丢失，此后不再跨 Vault 串；全局那一行不删 —— 属用户数据，删它没有收益）。**库归属：全局库**（`vault_state` 表已存在）⇒**无 schema 变更、不需要迁移**；索引库不受影响。判据：`tests/unit/file-tree-store.spec.ts` 的「从 vault_state 恢复且不读全局」「切换只写 vault_state」「一次性兼容写回」「两个来源都没有时保持默认」。 |
| `DEBT-16` | **写路径未拒 `.knowlpad/**`**（2026-10-05 M2 独立审查登记）：`is_internal_path` 在生产代码曾**零调用**，用户可构造 `.knowlpad/...` 的相对路径进入写命令 | 可能破坏内部目录（索引/回收站/备份） | ✅ **已关闭（2026-12-30 复评 B-1）**：写解析层统一拒绝——`PathGuard::resolve_write` 在 canonicalize 后按**真实路径**拒绝 `.knowlpad`/`.obsidian`/`.git`（覆盖 Windows 8.3 短名 `KNOWLP~1`/`OBSIDI~1`/`GIT~1`、符号链接/junction、大小写）；全部写入口改用（`file_ops` 的 create_note/create_folder/rename_path/delete_path、`link_rewrite_rename` 预览+执行、`link_rewrite_apply` 全部写目标、`trash_restore`/targetDir、`trash_batch`/rollback、attach targetDir 与写入、`link_rewrite_store` 回滚、`commands/paths.rs::resolve_write_in`、`note_write_impl`、`replace_in_file`）；**读路径保持 `resolve`**（AC-FILE-09 隐藏目录仍可见）。测试：`path_guard_tests::{resolve_write_rejects_protected_dirs_but_read_still_resolves, resolve_write_rejects_8_3_short_name_aliases}`、`file_ops_tests::{all_write_entry_points_reject_protected_dirs, protected_dir_guard_blocks_8_3_short_name_aliases}`、`link_rewrite_safety::validate_rename_rejects_8_3_short_name_alias`、`note_tests::{note_write_rejects_protected_dirs_and_never_touches_existing_files, note_write_rejects_8_3_short_name_aliases}`（本机 8.3 启用，均实测通过）。 |
| `DEBT-17` | **本地附件渲染未接线**（2026-10-05 M2 复核登记）：`EditorView` 未传 `resolveAsset`，全仓无 `convertFileSrc`，`tauri.conf.json` 无 `security.assetProtocol`，CSP 只放行 `https://asset.localhost`（Windows 实际用 `http://asset.localhost`）；阅读态本地图片破图（FR-EDITOR-43 未达成） | 阅读态本地附件图片不可见（FR-EDITOR-43 / SEC-08） | M6（附件域）三处联动：assetProtocol 作用域 + CSP 双源 + resolveAsset。✅ **已关闭（2026-12-18 M6）**：`resolveAsset` 全链路、`assetUrlFor` 相对解析、assetProtocol 范围与 CSP 双源已在树，并由 asset-path / kp-inline / markdown-view / editor-view 单测覆盖；不再作为未偿 DEBT 保留 |
| `DEBT-18` | **渲染态代码块高亮未实现**（FR-EDITOR-44 P0 / FR-EDITOR-03）：技术方案 §2.2 规划的 `core/markdown/highlight.ts` 不存在，渲染管线零高亮（ED-06：不得引入独立高亮库，须纯文本 → 带 class 的 span） | 阅读态代码块无高亮 |  ✅ **已处置（2026-10-21，M5 批次 5 第一件）**：新增 `core/markdown/highlight.ts`（公共 API / 语言判定 / 降级）+ `highlightLangs.ts`（五类语言配置）+ `highlightCode.ts`（线性词法扫描，`nextToken` + 每种词法一个助手；**无正则、单遍无回溯**）+ `highlightMarkdown.ts`（```markdown 的轻量着色）+ `escapeHtml.ts`（HL-02 的全字符转义）；`renderer.ts` **覆盖 `md.renderer.rules.fence`** 按 §2.2 的方式集成 —— 只换 fence（缩进式 `code_block` 与 inline 代码都不高亮，后者是 §2.2 明确不做的）。语言：**js/ts、rust、json、bash、markdown**（最小集，理由写在 `highlightLangs.ts`：本产品实际出现的五类；其余按 HL-03 降级）。class 用仓库既有 `kp-` 前缀的 **`kp-hl-*`**（技术方案 §2.2 已补注记：M8 换 Lezer 时映射 `tok-*` 或整体替换 CSS）。约束落点：HL-01（输出仍经 `sanitizeHtml`；`KpSafeHtml` 落地前还会二次净化）、HL-02（先转义再包裹；class 全部来自常量，无输入插值）、HL-03（未知/空 info ⇒ 纯文本）、HL-07（> 2000 行 ⇒ 降级，**尾换行不算多一行**）。判据：`tests/unit/highlight.spec.ts`（16 条：分词/转义/降级/行数上限/**DOMParser 断言代码里的 `<script>`、`onerror`、引号只是文本**/2000 行 < 200ms）、`tests/unit/renderer.spec.ts`（+6 条 fence 集成：`kp-hl--js` class、别名归一、未知语言只有基类、inline 不高亮、fence 内 `<script>` 只是文本）；`tests/security/xss.spec.ts`（17 条）保持全绿；关联/证据：FR-EDITOR-44、FR-EDITOR-03、ED-06、HL-01~07、DEBT-09（M8 语言覆盖） |
| `DEBT-19` | **命令齐但用户不可达 / P0 文件交互缺口**（2026-10-05 复核）：`file_move` 无 UI 入口（UI 无法移动文件），`file_list_dir`/`file_stat`/`system_info`/`ping` 等亦无消费方；FR-FILE-02 的时间/类型排序选项、FR-FILE-07 的「复制 Wikilink」、FR-FILE-10 的「聚焦标题行」未实现 | 已封装能力用户触达不到；P0 文件交互有缺口 | ✅ **已处置（2026-10-21，M5 批次 5 第二件）**：① **`file_move` 的 UI 入口** = 右键「移动到…」（`FileOpsDialog` 的 `move` 模式：输入**目标路径**、复用重命名同一条命令与 AC-FILE-04 冲突三选项、编辑器跟随走 `followRenameUnder`）；② **FR-FILE-02 排序** = 文件树工具栏下拉（名称默认 / 修改时间 / 类型，**文件夹永远优先**；切换是**纯前端重排**、不重新请求；**未持久化** —— PRD §4.11.3 的设置项清单里没有这一项，要持久化应另行登记为设置项）；③ **FR-FILE-07「复制 Wikilink」** = 右键菜单项（`[[a/b]]`：笔记去 `.md`、附件保留扩展名；目录不提供该入口）；④ **FR-FILE-10「聚焦标题行」** = 新建后走既有 `reveal(relPath, 1)`通路（不新造定位机制）。**未做**：FR-FILE-26 拖拽（**P1**，按要求顺延，去向=本行与批次 5 报告）；**`file_list_dir` / `file_stat` / `system_info` / `ping` 有意保持 API-only** —— `file_tree` 已覆盖树读取（`file_list_dir` 是它的底层形态）、`file_stat` 供单文件元信息、`system_info`/`ping` 供诊断与冒烟，为它们造按钮没有用户价值。判据：`tests/unit/{file-tree-logic,file-tree-store,file-tree,file-ops,file-ops-dialog}.spec.ts`（排序三模式 / Wikilink 文本 / 菜单入口 / 移动提交与同路径拒绝 / 新建后第 1 行定位）；FR-FILE-02/07/10/26 |
| `DEBT-20` | **FR-GLOBAL-01（P0）只有部分容错**（2026-10-05 复核）：`global.rs` 仅声明「调用方失败时以默认配置继续启动」的前提，storage 层**无**「全局库损坏/丢失后仍可启动并引导重选」的测试与编排；全局库损坏时用户体验未定义 | 全局库损坏/丢失时用户体验未定义（PRD FR-GLOBAL-01） | ✅ **已处置（2026-10-21，M5 批次 5 第二件，独立提交）**：新增 `storage::global::open_with_recovery`（启动路径）——打不开就把 `global.db` **重命名保留**为 `global.db.corrupt-<unix 秒>`、`-wal`/`-shm` 一并挪走（挪不动就删；两者都失败则改用同目录 `global.db.recovered-<秒>` 作**降级库**），**绝不删用户数据**；连降级库都建不出来 ⇒ 返回 `Err`，`main.rs` 按既有兜底继续启动（无全局库，但应用可用、笔记不受影响）。恢复信息经 `system_info` 的`globalDbRebuilt`/`globalDbBackup`/`globalDbReason` 暴露（PRD §5.3.9 已登记该形状），前端 `WorkspaceLayout` 挂载时取一次、显示**可关闭**的横幅（正常启动不出现，满足"恰好一次"）。判据：`storage::global::recovery_tests` 6 条（损坏保留后重建且原字节不变 / 侧车随主库挪走 / 缺失按新库 / 正常零打扰且数据在 / 提示恰好一次 / 主库+侧车留档直测）+`tests/unit/workspace-layout.spec.ts` 的横幅用例（正常不出现 / 重建出现且带保留文件名 / 可关闭）。**未做**：完整的"引导重选 Vault"向导（弹窗/欢迎页改造）——去向：另立需求（M6 或后续里程碑），本轮只做最小可用提示；FR-GLOBAL-01 |
| `DEBT-21` | **门禁面的窄化**（2026-10-05 两轮复核汇总）：门禁 5 是全局平均阈值（`src/core/ipc/**` 被 exclude，单模块可被平均值掩盖）；门禁 15 只覆盖 `kp-domain`（28 个命令零覆盖）；门禁 16 显式排除 `src/core/ipc/**` 且只做字符串匹配；门禁 17 只校验命令名（不校验参数/返回形状，也不覆盖 13 个事件）；门禁 13 的 200–350 警告永不阻断；`check-file-length.mjs` 的 `catch { return [] }` 静默跳过且无文件数下限；`run-security.mjs` 用 `npx vitest`（缺依赖会联网自解析） | 多处「有门禁之名、无门禁之实」 | **M3**：逐项收窄（形状校验、按目录阈值、文件数下限、本地 vitest 直调），并把 13 个 `kp://` 事件的里程碑映射写进计划；AGENTS §6、PRD §8.4 **2026-10-13 更新**：CODE-11 按 PRD §8.1 的新条文重写（SLOC 主口径 + 物理 600 副指标 + 函数级 100/80 + 豁免规则收紧与内容特征 + 行内豁免 + 豁免可见性 + 扫描范围含 `scripts`），预警预算按 ⌈15 × 1.2⌉ = **18**，并约定 **M7 完成后再实测一次**。 **M7 收尾（2026-12-27）**：CODE-11 复核实测 15/18 预警、硬上限 0、行内 0/5；WARN_BUDGET 18 沿用 ⌈15×1.2⌉ 未上调；PRD CODE-11 已回写 200/15。 **部分偿还（2026-12-30，P2-04）**：门禁 17 已增强——`scripts/verify-ipc-contract.mjs` + `scripts/lib/ipc-contract-*.mjs` 校验命令名（含 FE-04 直接 invoke）、74 条 TS 调用的参数键/形状（扁平参数 vs `{ args }` 结构体，camelCase 对齐）、返回结构字段递归（含嵌套/untagged 联合/`callVoid`）、事件双向（Rust 源码 `kp://` 字面量 10 ⊆ PRD §5.4 15；5 条未 emit 白名单并说明；TS 监听 9 名合法；TS `EMITTED_EVENT_NAMES`=Rust）；`--self-test` 15/15 反例自检（参数漂移/Args 字段漂移/扁平被 args 包装/返回顶层与嵌套字段漂移/标量类型漂移/callVoid 错配/未知事件/监听拼错/白名单缺失与陈旧/EMITTED 漂移）；正常检查 74 命令 0 error、4 条可选性提示（I-5 后 `link_outgoing[].anchorMissing` 已改必填，提示由 5 条降为 4 条）。边界：TS 实际消费字段由 gate 1 typecheck 保障；嵌套入参对象键不递归；事件载荷字段不校验；4 处 TS 可选性宽松（`vault_list[].pinned`、`index_status.warnings`、`system_info.globalDbRebuilt/globalDbDegraded`）仅告警。**2026-12-31 复核收口：本行关闭**。逐子项：① **门禁 5** — `vitest.config.ts` 已把 `src/core/ipc/**` 移出 exclude 并纳入覆盖率，同时新增目录级阈值（`src/core/**` 89/79/87/89、`src/core/ipc/**` 84/63/94/84、`src/app/**` 86/58/85/86、`src/shared/**` 93/87/68/93、既有 `features`/`router` 阈值保留；全局 80/80/75/80 不变、只许升不许降），按 2026-12-31 实测 −3 锁定；`pnpm test:coverage` 70 files / 914 tests 通过；② **门禁 15** — 15b 命令层覆盖率 ≥56% 已落地（2026-12-30）；③ **门禁 16** — `scripts/check-path-encapsulation.mjs` 已由 rg 文本匹配升级为 TypeScript AST 扫描并纳入 `src/core/ipc/**`（2026-12-31 扫描 160 个前端源码文件；仅 `src/core/ipc/client.ts` 放行 `invoke`；`--self-test` 17/17，含真实路径拼接/直接 invoke 反例）；④ **门禁 17** — 形状/事件双向已收口（2026-12-30：`--self-test` 15/15、74 命令 0 error、4 条可选性提示）；⑤ **门禁 13** — `check-file-length.mjs` 的 `WARN_BUDGET=18` 在预警数 19 时阻断（当前扫描 437 文件、豁免 84、预警 15/18、硬上限 0），`MIN_SCAN_FILES=50` 防“空扫描通过”，根 catch 仅忽略 ENOENT（EACCES 等抛出），`--self-test` 47/47；⑥ **`run-security.mjs`** 直调本地 `node_modules/vitest/vitest.mjs`（不再 `npx vitest` 联网自解）。残留边界（不阻断关闭）：TS 实际消费字段由门禁 1 typecheck 保障；嵌套入参对象键不递归、事件载荷字段不校验；4 处 TS 可选性仅告警；目录阈值按本地实测 −3 锁定，以 CI 门禁 5 结果为准。 |
| `DEBT-22` | **FR-TRASH-02 的实现与需求不一致**（2026-10-05 复核）：需求要求清单「追加写 + fsync、损坏时逐条降级解析」，实现是**整表原子重写**且读失败/格式异常即**永久中止**（文案还把内容损坏说成权限问题） | 单条损坏会阻塞后续删除；与需求语义不符 | **M7**：改追加写 + 逐条降级解析并补 AC-TRASH 用例；FR-TRASH-02 **已关闭（2026-12-27）**：按 D-68/Q2 的 JSONL 追加+fsync、intent→move→commit、逐条降级、跨进程锁已落地并有 OS 强杀测试；见 M7 清单 §18.3/§18.4。 |
| `DEBT-23` | **`.kp-tmp-*` 清理范围过宽**（2026-10-05 M1 复核）：实现按前缀**递归删除 Vault 内任意同名文件**，而计划只允许 `.knowlpad/` 内的残留；根目录用户文件被误删的分支无测试 | 极小概率误删用户文件 | **M3**：收敛为精确文件名模式（或仅清理 `.knowlpad/`）并补回归；计划 WP5、AC-VAULT-01 **✅ 已关闭（2026-10-11 M1~M4 陷阱核查）**：`8d50872` 已把清理收敛为 `is_our_temp_file`（三段全数字校验，见 `crates/kp-domain/src/note_io.rs:21-39`），并有回归用例。 |
| `DEBT-24` | **M1 遗留三处未登记项**（2026-10-05 M1 复核）：① 迁移前自动备份 `global.db` 曾未实现（后已补，见处置；V1→V2 用测试专用迁移表）；② **SEC-15** 的 Windows ACL 未实现（仅 unix 0700）；③ FR-GLOBAL-02 偏好防抖批量提交未实现（逐键写） | 迁移安全性与平台权限口径未达标 | ① ✅ **已处置（M3）**：`pool.rs` 真升级（`from_version > 0 && from_version < latest`）前调用 `backup_before_migrate`，用 `VACUUM INTO` 做一致快照、同名备份追加时间戳不覆盖；回归 `migrate.rs::debt_24_backup_creates_consistent_copy`；② **M9**（发布前补 Windows ACL 或登记 PRD 口径）；③ ✅ **已处置（2026-10-17，M5 批次 3）**：前端 `core/ipc/preferences.ts` 做 **500ms 防抖队列**（同一窗口内的多个键合并成一次 `preference_set`，窗口按最后一次调用重置；失败把条目放回队列重试并留 `preferenceFlushError()`，不静默吞错），后端 `storage/global.rs::set_preferences` 把整批放进**一个事务**（`commands/settings.rs::preference_set` 不再逐键调 `set_preference`）。**库归属：全局库（`preference` 键值表），无 schema 变更 ⇒ 不需要迁移**；索引库不受影响。判据：`tests/unit/preferences-debounce.spec.ts`（合并 / 后写覆盖 / 显式 flush / 失败重试 四条）与 `storage/global::preference_tests::set_preferences_writes_the_whole_batch`；`tests/unit/status-bar.spec.ts` 的「知道了」改为"进队列 → flush 后一次写入"。**未做（如实登记）**：`vault_state_set` 仍是逐键写 —— 它不在 FR-GLOBAL-02 的口径内（那条只讲**偏好**），且当前调用点一次只写一个键，留作后续如必要时再收；计划 §6、SEC-15、FR-GLOBAL-02 |
| `DEBT-25` | **vitest 依赖链的两条 moderate 公告**（2026-10-05 门禁 7 实测触发）：`GHSA-82fw-gwwq-j7x9`（`@vitest/mocker` 的 Redirect Mock 路径穿越 / 任意文件读，受影响 `>=2.1.0 <4.1.11`）影响 `vitest@3.2.7` 及其 `@vitest/mocker` | 仅影响开发/测试环境（**不随应用分发**）；门禁 7 按 `--audit-level=high` 不阻断，但公告仍在 | **M8/M9 前升级 vitest 到 `>=4.1.11`**（跨大版本，需同步技术方案 §3.5.2 矩阵并回归前端全部用例）；`tinypool`(→2.2.0) / `source-map-js`(→1.2.2) / `postcss-selector-parser`(→7.1.6) 三条已用 `pnpm-workspace.yaml` 的 `overrides` 提升，**升级 vitest 后应移除** |
| `DEBT-26` | **歧义链接未记录候选**（2026-10-06 M3 独立审查发现）：附录 B 的 **B-19** 期望「ambiguous，**记录全部候选**」，但 `link` 表只有 `status`，没有候选列/候选表 | 歧义只能"看见"、不能"展开"；M4 的歧义面板需要它 | **M4**（歧义/悬空面板落地时一并补 schema 与查询），M3 已在用例注释与台账登记 **复核（2026-10-11）**：面板已落地（#92/#93），候选由**查询期计算**满足功能（`link_query.rs` 的 `ambiguous_rows`）；schema 未扩 —— 保留为 schema 债，改指 **M5**（M5 未兑现）。**2026-10-22 改指 M6**：候选列是 schema 变更，与 M6 的图谱/关系数据面同批做，避免为一条查询再开一次迁移。**2026-12-18 M6 已关闭**：索引 schema 2→3，`link.ambiguous_candidates` 存候选 file.id JSON，裁决时写回、`ambiguous_rows` 优先读；重建一致性回归通过。 |
| `DEBT-27` | **MD-WL-04 的歧义消解未实现**（2026-10-07 M3 复核发现）：§3.1/技术方案 §5.2 要求"**同目录优先 → 最短路径优先**"，`index_resolve.rs` 的 judge 只做 1/0/≥2 三档 | `[[note]]` 在有同名文件时一律 `ambiguous`，用户必须手工指定（FR-LINK-22） | **M4**（与歧义面板同批实现并加用例） **✅ 已关闭（2026-10-11 M1~M4 陷阱核查）**：`f49f5d4` 已实现 `disambiguate`（同目录 → 更浅 → 并列不猜）+ 矩阵用例（`index_resolve.rs:197-224`、`index_engine_tests.rs:227-260`）。本行写于修复前 11 分钟、之后从未关闭 —— 一并记此教训。 |
| `DEBT-28` | **`tokenizer_dict_hash` 未按约定口径**（2026-10-07 M3 复核发现）：约定是 `build.rs` + `include_bytes!` 的 **SHA-256 前 16 位**，实现是**硬编码 FNV-1a64 常量**，且无 `crates/kp-domain/build.rs` | 词典变更不会自动改变签名 → 可能复用过期分词索引 | M3 收尾 / M5（二者取一：补 build.rs 真算，或把实现与理由写进 §4.6 并同步签名矩阵）✅ **已处置（2026-10-21，M5 批次 5 最后一件）**：**按"因果清单"口径**补了 build.rs 真算 —— 新增 `crates/kp-domain/build.rs`（读 `Cargo.lock` 解析 jieba-rs 版本 + 解析本仓 Cargo.toml 的 feature 集合/`default-features` + `TOKENIZER_VERSION` + 包版本+ 自定义词典钩子，算 SHA-256 前 16 位，经 `cargo:rustc-env` 注入）与 `src/tokenizer_meta.rs`（**单一实现**：`hash_prefix`/`manifest`同时被 build.rs 与库使用，避免两处口径漂移）；`kp_domain::tokenize::dict_hash()` 返回构建期常量，`src-tauri/src/storage/index.rs`的 `TOKENIZER_DICT_HASH` **删掉硬编码 FNV 常量**改为引用它；`cargo:rerun-if-changed=../../Cargo.lock` ⇒ **升级 jieba-rs 会自动改指纹**。**为什么不是"对词典字节算"**：词典在 jieba-rs 内是私有 static（zstd 压过）、仓库无文件、无公开访问器 ⇒ 没有观测对象；而词典唯一会变的现实途径就是升级 jieba-rs（crates.io 不允许同版本重发），所以指纹算在因果链上。**自定义词典钩子**：存在`crates/kp-domain/assets/tokenizer_dict.txt` 时 build.rs 会把它的字节哈希并入清单（`custom-dict=sha256:<16>`）并 `rerun-if-changed`—— 那时才是"对词典内容算"。**指纹值**：旧 `5d5182e208a4a8a0` → 新 **`3f2bb1ed2a0b2595`**（清单`kp-tokenizer-dict-v1;jieba-rs=0.11.0;features=-;default=true;tokenizer=0.11.0;package=0.1.0;custom-dict=none`）。**后果**：签名 digest 变 ⇒ **现有用户下次启动会把索引判废重建一次**（之后不再重建）；`PARSER_VERSION` 保持 1（指纹变化本身已触发重建，不必再动版本号）。**判据**：`kp-domain` 的 `tokenizer_meta::tests` 9 条（已知向量`SHA-256("abc")` 前 16 位 / 同字节同值 / 不同字节不同值 / 16 位小写十六进制 / **任一清单输入变化必改指纹** / 清单字段齐全 /真实清单含 jieba 版本 / 构建期值与清单重算一致 / 形状）+ `knowl-pad` 的 `tokenizer_dict_hash_change_invalidates_signature`（指纹变 ⇒ digest 变 + 重建原因点名 `tokenizer_dict_hash`）。 |
| `DEBT-29` | **`FR-FILE-32` / AC-FILE-11 无里程碑归属**（2026-10-07 M2 复核发现）："删除被引用笔记时提示 N 处引用"在任何计划/DEBT/勘误里都查不到 | 用户删掉被大量引用的笔记时没有提示，事后只能靠悬空链接面板发现 | **M4**（反链面板同期：删除前用同一查询给出 N 处引用提示） **复核（2026-10-11）**：M4 未做（`FR-FILE-32` 仍零实现），改指 **M5**（删除前用反链查询给出 N 处引用提示）。✅ **已处置（2026-10-21，M5 批次 5 第三件）**：删除确认里用**既有反链查询**（`link_backlinks`，与反链面板同一条命令，**未新增命令**）在真正软删除前给出 N 处引用 —— 新增 `features/file-tree/deleteReferences.ts`（`countReferences`：N = 引用**处数**（普通链接 + 嵌入，`includeEmbeds=true`），只统计 `.md`）→ `fileOps.openDelete` 打开确认时异步取数写回对话框→ `FileOpsDialog` 在 N>0 时显示「该笔记被 N 处引用，删除后这些链接将变为悬空链接」（**逐字对齐 AC-FILE-11**）并把确认按钮改成「仍然删除」（多一次明确确认），N=0 **不提示**（不制造噪声）；查询失败按 R-15 如实显示「无法统计引用（原因）」且**不阻断**删除（不用 0 冒充失败）。**未做**：附件与"目录递归删除内含被引用笔记"的引用统计（原文只要求"删除被引用笔记"，目录删除的引用面需另立需求）。判据：`tests/unit/delete-references.spec.ts`（5 条口径）+ `file-ops.spec.ts`（+4：N>0 取数后确认才删、N=0、取消不删、失败仍可删）+ `file-ops-dialog.spec.ts`（+3：文案与按钮 / N=0 无提示 / 失败提示）。 |
| `DEBT-30` | **FR-EDITOR-30 的防抖时长不持久化**（2026-10-07 M2 复核发现）：PRD §4.x 把它列为全局设置，实现只在内存 ref；"已登记（随 M5 设置面）"只写在审查文档自身 | 重启后回到默认值 | ✅ **已处置（2026-10-17，M5 批次 3）**：新增 `features/editor/stores/editor_settings.ts`（设置 I/O 与编辑状态机分开；也是为避免 `editor.ts` 的 setup 撞 `max-lines-per-function`），键 **`editor.autosaveDelayMs`** 落**全局库 `preference`**（与 PRD §4.11.3「自动保存防抖时长 \| 1000ms \| 全局」一致），写入走 500ms 防抖批量提交（FR-SET-03）。**`EditorView.onMounted` 读一次**恢复；范围按 FR-EDITOR-30 夹取 0.5–5s，**三种情况分开**：有值⇒夹取后使用；没有键⇒`null`（保持默认）；键存在但值非法⇒回默认；读取失败⇒`null` + 控制台提示（一次 IPC 抖动不改用户刚设的值）。**库归属：全局库（`preference` 键值表）⇒ 无 schema 变更、不需要迁移**。判据：`tests/unit/editor-store.spec.ts`「夹取 + 持久化：三次修改同一窗口只提交一次、值为最后一次夹取结果」「loadAutosaveDelay：2000 恢复 / 99→500 / 非数字→1000」。 |
| `DEBT-31` | **门禁 10 的性能指标不经生产管线**（2026-10-07 M2 复核发现）：`markdownRenderLarge` 自建 `new MarkdownIt({html:false})`，不含 `renderer.ts` 的 `html:true` + DOMPurify + 图片策略；实测探针显示生产合计约为该指标的 **9.8×**（0.52MB 文档：门禁 65ms vs 生产 634ms，其中 DOMPurify 577ms） | 门禁 10 给出的"预算内"结论**不代表用户实际路径** | **M5**（让门禁调用生产渲染入口，或把指标改名为"markdown-it 解析"并同步 DEBT-13 口径）✅ **已处置（2026-10-21，M5 批次 5 第四件）**：门禁 10 改为**走生产渲染管线** —— 测量宿主 `tests/perf/render-pipeline.perf.spec.ts`（vitest + jsdom）直接 `import { renderMarkdown } from '@core/markdown/renderer'`（html:true + DOMPurify + 图片策略 + kp-inline +fence 高亮），并**每条测量前 `clearRenderCache()`**（否则命中 LRU 会量到 0.05ms 的假快）；`scripts/run-perf.mjs` 退化为"跑宿主 → 解析 `PERF_METRIC` → 判预算/回退"，不再 `import markdown-it`。**同一台机器、同一份夹具的新旧对照**（各两轮，min(批次中位数)，jsdom）：小文档（67KB）旧 **5.010 / 4.535ms** → 新 **123.088 / 127.595ms**；门禁夹具（0.52MB）旧**36.707 / 34.284ms** → 新 **803.471 / 728.309ms**；2.5MB 全量（`KP_PERF_FULL=1`，需 8GB 堆）旧 **202.793ms** → 新**4324.164ms**。即旧口径系统性低估 **21–24×**（DEBT-31 原先的 9.8× 是浏览器探针口径，量级方向一致）。**预算按新口径重设**：`markdownRenderSmall` 400ms（≈3× 基线 116.44）、`markdownRenderLarge` 2600ms（≈3× 基线 779.541），回退容差**仍是 2×**（更紧，负对照即由它触发）；基线文件新增 `pipeline: "production"` 标记，口径不一致时脚本 exit 2 拒绝比较。**夹具规模取舍**：2.5MB 在 jsdom 里单次约 4s 且需 ~8GB 堆（作为每次 CI 的门禁既慢又可能撑爆 runner），故门禁夹具取 **0.52MB**（与 DEBT-31 探针同规模，覆盖整条链路），2.5MB 作可复现证据（`KP_PERF_FULL=1`），AC-EDITOR-05 的 2MB「<2s」仍按既有口径在**发布前真机**判定。**负对照（必做项）**：注入`150ms` ⇒ 小文档 282.7ms（**+142.8%**，2× 规则红，exit 1）、夹具 972.0ms（+24.7% 绿）；注入 `900ms` ⇒ 夹具 1716.8ms（**+120.2%** 红）+ 小文档 1034.0ms（**超预算 400** 红）；移除后 ⇒ 124.9 / 801.5ms **全绿（exit 0）**，且 `renderer.ts` 与 HEAD **无差异**。**2026-10-21 CI 事故（#160）与加固**：CI 上门禁 10 红，现象是"large 通过、small 那条既无 ✅ 也无 ❌、退出码非零、无任何说明"。根因 = **靠 stdout 行解析指标**：`--reporter=dot` 的进度点**不带换行**，指标行被粘成 `·PERF_METRIC …`，行首锚点 `^PERF_METRIC`于是静默漏掉一条；而"缺指标"的诊断打在 **stderr**，门禁汇总只回显 stdout ⇒ 无解释。修复：探针把指标写成 **JSON 文件**（`KP_PERF_OUT`，脚本读文件判定；行解析降级为兜底且不再锚定行首），所有非零分支统一走 `fail()` 把可定位原因（缺哪个指标、探针退出码/signal/耗时、指标文件状态、输出尾部 20–30 行）打**到 stdout**；退出码语义保持 2=配置/口径、1=测量/判定。验证：本地复现点号粘行 ⇒ 修复后**绿且两条指标都在**；人为丢 small ⇒ exit 1 且打印「缺失指标 / 收到指标 / 指标文件 / 兜底命中数 / 尾部」；缺基线 ⇒ exit 2 + 指引；探针启动失败 ⇒ exit 1 + 退出码与错误尾部。**阈值与覆盖面一行未动**（`MAX_REGRESSION = 1.0`、预算 400/2600、指标仍 2 条）。**环境维度（2026-10-21 第一步已实施；按批准的三步顺序推进）**：基线升级为 **v3** —— `envs.<环境名>.metrics`，每环境一份；环境名按 `KP_PERF_ENV` → `CI`（固定 `ci-ubuntu-2vcpu`）→ `local-<os>-<os.cpus().length>c` 解析（本机实测 **`local-win-16c`**，此前报告里写的 `local-win-24c` 是误记，环境名一律以门禁每轮打印的那行为准）。**当前环境没有基线 ⇒ 硬失败 exit 2** 并打印「当前环境 / 已有环境 / 建立方式（`pnpm test:perf -- --update-baseline`）」，**绝不回退到别的环境的数字**；v2 旧格式不自动迁移，直接拒绝并给迁移指引（自动猜环境会把别的机器的数字写进本环境，正是要防的事）。`--update-baseline` **只写当前环境**、保留其它环境；门禁 10 增加 `--self-test`（12 条纯函数断言：环境名解析 / v3 解析 / 缺环境返回 null / 写回保留其它环境）。**第二步（2026-10-21 已实施）**：`run-perf.mjs` 新增 **`--emit-baseline <path>`（只读）** —— 跑完把当前环境这一块写成`{ env, pipeline, generatedAt, baseline: { version: 3, envs: { <env>: {…} } } }`，**绝不**写 `.perf-baseline.json`；门禁 10 的基准步骤固定带该参数（产物 `artifacts/perf-baseline.json`），CI 用 `if: always()` 上传为 artifact **`perf-baseline`**；缺环境基线时**仍然 exit 2**（只是先把数字量出来放进 artifact），与 `--update-baseline` 互斥（exit 2）。**第三步（待办）**：CI 复跑，应变成 `✅ 预算内且无显著回退（…%，基线 … ms，预算 …）`。**预期**：下一次 CI（尚无 ci 基线）会**红**，但输出是「基线里没有当前环境的数值 / 当前环境：ci-ubuntu-2vcpu / 已有环境：local-win-16c / 建立方式…」，即"预期红、原因明确"。注：批准前使用的"同一份基线"已不再被引用（v2 数字已迁入 `local-win-16c`）。 |
| `DEBT-32` | **SEC-03 的 10s 解析超时未实现**（2026-10-11 M1~M4 陷阱核查）：PRD SEC-03（P0）与技术方案要求单文件解析设超时（默认 10s），而 `index_engine.rs` 全文无超时、只有 5MB 大小上限；`md_parse/mod.rs:11` 把超时推给"调用方"而调用方没有 | 特制 Markdown 可长期占住索引线程，T-05 的缓解措施名存实亡 | ✅ **已处置（2026-10-17 M5 批次 4）**：解析器改为**协作式中止** —— `md_parse::parse_with_guard(bytes, abort)`在"进入扫描前 / 每个扫描阶段之间 / 纯文本清洗每 64 KiB"检查一次判据（零新依赖；不用"另起线程 + join 超时"，因为线程无法被安全中断，超时后它仍会吃 CPU，等于"看着有超时、其实没有"）。索引侧 `PARSE_TIMEOUT = 10s`（`index_engine.rs`）把判据做成截止时间，超时 ⇒ **跳过该文件 + `skip-timeout:{rel}` 警告**（与扫描侧 `skip-oversize:` 同口径，满足 SEC-03 的"超限跳过并记录警告"），**且一行都不写**：解析发生在删旧行/写新行之前，旧行原样保留（不留半成品）。判据：`md_parse::tests::guard_aborts_without_partial_result`、`oversized_input_aborts_when_budget_is_already_spent`（域层）＋`index_engine_tests::timed_out_file_is_skipped_without_partial_rows`（端到端：正常路径零警告 / 零超时⇒四篇笔记各一条警告且计数不变 /空库零超时⇒除附件那条 file 行外零派生行）。⚠️ **P0 回归与二次修复（2026-10-17，同日）**：第一阶段的中止检查只在**"阶段之间"**，而 O(n²) 爆炸（`line_col`）发生在 **wikilink 阶段内部** ⇒ 真机上打开含"0.75 MB / 5 万条 wikilink"笔记的 Vault（夹具 `KP-冒烟Vault-超时`）时，**索引永远停在「索引中」**。取证实测：预算 100 ms、输入 100 KB / 4000 条链接时，`parse_with_guard` 虽然最终返回`Err`，但要 **2844 ms** 才轮到一个检查点（同一轮里 wikilink 阶段 2836 ms、其余阶段 0–2 ms）；按平方外推0.75 MB / 5 万条 **≈ 7 分钟**。**二次修复**：① 中止检查放进 `wikilink` 主循环（每 64 次迭代，任何分支都覆盖）；② 同时修掉放大器（见 `DEBT-42`）。新判据：`guard_aborts_inside_the_wikilink_hot_loop`（"第 1000 次询问必停"的**确定性**用例 —— 纯阶段级检查在整篇解析里只有约 26 次询问，永远到不了 1000）＋端到端`index_engine_tests::pathological_note_is_indexed_within_budget`（**生产入口**、真实临时 Vault：1.69 s 完成、5 万条链接落库、无 `skip-timeout` 警告）。<br>**未做（如实登记）**：`index_cancel` 仍是**批间**语义（与既有 AC-VAULT-05 一致），没有下推到"单文件解析中" —— 要下推得先把取消谓词改成 `Send + Sync + 'static` 才能带进写线程。 |
| `DEBT-33` | **AC-REL-04（磁盘满）无里程碑归属**（2026-10-11 M1~M4 陷阱核查）：PRD 要求在磁盘满时"必须失败并明确报错、不得产生截断文件"，而 §9.1 里程碑表、D-25 接收清单、技术方案 §13.1 均无归属 | 发布门禁"AC-REL-01~04 全通过"无法达成 | **M7**：纳入可靠性批次并为门禁 12 明确覆盖范围。**已关闭（2026-12-27）**：`note_io_fault` debug-only 注入 Write/Sync/Rename，`ac_rel_04_enospc_keeps_old_file_and_cleans_temp` 入 reliability 门禁；见 M7 计划 §20.1 |
| `DEBT-34` | **阅读态完全不支持本项目的扩展语法**（2026-10-11 M1~M4 陷阱核查，一手核实）：全仓 `src/` 里与 wikilink 渲染/点击相关的命中**只有 2 处** —— 一处是无关的 `app.use(...)`，另一处就是 `renderer.ts:30` 那句**与实现不符**的注释（"M3/M4 的 wikilink / tag / block-id 插件挂载于此"，而全文没有任何 `md.use`）。受影响的 P0：`FR-EDITOR-02`（支持 wikilink/嵌套标签/Block ID/frontmatter）、`FR-EDITOR-25`（Ctrl/Cmd+点击跳转）、`FR-EDITOR-27`（悬空链接视觉区分 + 点击创建）、`FR-TAG-05`（标签可点击）；`FR-EDITOR-29`（嵌入渲染）为 P1 | 阅读态把 `[[x]]`、`#tag`、`^block` 原样当正文显示，P0 的"可点击跳转/创建"全部落空；而这四条 P0 在**任何里程碑计划、DEBT 表、勘误里都没有归属**（本次核查已逐一确认） | **M5**（与标签域同批：wikilink/tag 渲染与点击路由、悬空样式与创建入口）；注释已在本轮 PR 中改为如实描述。✅ **完成度（2026-10-22 复核，纠正早先对账）**：`FR-EDITOR-02` **部分**（渲染/点击已交付，编辑态补全等随 M8）、`FR-EDITOR-25/27` **完成**、`FR-TAG-05` **完成**（`tags.ts:146-149` + 3 条用例）、`FR-EDITOR-29`（嵌入渲染，P1）**未做 → M8**。早先对账把 `FR-TAG-05` 写成「顺延 M8」是**错的**：顺延的是 `FR-TAG-06`（D-39①）。**2026-10-22 收尾（审查 M1）**：阅读态 **frontmatter 未剥离**已修（`renderer.ts` 的 `stripFrontmatter`，4 条用例，含逐字节「不改文件」断言）；**Block ID（`^block`）渲染留待 M8**（与勘误 D-44 同口径：阅读态不显示原文的渲染规则随编辑器正式版重做）。`FR-EDITOR-02` 完成度因此记为 **部分（frontmatter 已修 / Block ID 登记）**。 |
| `DEBT-35` | **增量索引的"未变"判定只看 mtime + size**（2026-10-11 M1~M4 陷阱核查，一手核实）：`index_engine.rs` 的跳过条件是 `mtime_ms = ?2 AND size_bytes = ?3`，因此"**改了内容但大小与 mtime 都没变**"的文件不会被重新索引（典型场景：脚本按固定时间戳批量改写、内容等长的替换）。源码注释此前把这个缺口指向"待 **PR-5** 补"，而 M3 的 PR-5 只交付了增量索引本身、从未承诺内容指纹跳过 —— **指向已过期**，读者会以为还在做 | 极小概率下索引内容与磁盘不一致（搜索/反链命中旧文本），且无任何提示 | ✅ **已处置（2026-10-17 M5 批次 4）**：跳过判定改为 `mtime` + 大小 + **`content_hash`** 三者都相同（`index_engine.rs` 的 `is_unchanged`）。代价与边界都写清楚了：**未变的笔记也要读一遍盘**才能算指纹（省下的是解析 / 分词 / 写库，不是读盘）；**附件仍只比 `mtime + 大小`**（刻意）—— 只有笔记的内容会进索引，让附件也比指纹等于每次增量把整个 Vault 的二进制读一遍却换不来正确性（用例 `attachment_skip_still_uses_mtime_and_size_only` 钉住）。判据：`content_change_with_same_mtime_and_size_is_reindexed`（反例：等长改写 + `File::set_modified` 把 mtime 改回原值⇒ 必须重索引）与 `second_pass_skips_everything_unchanged`（正例：三者都没变 ⇒ 仍跳过）。**未测量**：SkipUnchanged 路径新增的读盘开销（本轮没有可用的冷启动夹具，未编造数字）。 |
| `DEBT-36` | **5 个 Pinia setup store 偏长，尚未拆分**（2026-10-13 实测）：`editor.ts` 208、`fileOps.ts` 169、`fileTree.ts` 152、`vault.ts` 128、`links.ts` 87 行 | 这些是「容器」而非巨型函数，故 CODE-11 C11.3 给 `src/**/stores/*.ts` 单独上限 **220**（写进 `eslint.config.js` 并注明理由，而不是关掉规则）。但 208 已逼近该上限，且 store 是状态与动作的堆叠处，长期仍是退化热点 | **M7**：按「一个 store 一件事」逐步拆出 composable（如 `editor` 的文件 IO / 冲突 / 自动保存），每次拆分后下调 220 这个例外值。**已关闭（2026-12-27）**：editor_tabs 等拆分后 `editor.ts` 192 SLOC；阈值 220→200（实测当前 store 函数最大 181，workspace.ts），见 M7 计划 §20.4 |
| `DEBT-37` | **FR-EDITOR-09 的「正则」选项未提供**（2026-10-15 登记）：该选项需要 `regex` crate，而它不在依赖里 —— 技术方案 §3.5.2 把 `regex` 列为 **M3 引入项**，M3 实际未引入。当前实现**不提供该开关**：`FindOptionsArg` 只有 `caseSensitive` / `wholeWord`（PRD §5.3.4.2）；宁可少一个选项，也不做会**静默降级**的假实现（开关在、行为却不对，比没有更糟） | **口径收窄（2026-10-22 审查 m2）**：缺的**不是整条能力**，而是「IPC 命令不含 `regex` 选项」这一层 —— 编辑器适配器与 UI 侧已有查找/替换（`FindReplacePanel.vue:68`、`mdEditorV3.ts:117`），只是命令层没有正则开关；把它记成「编辑器没有正则」会低估现状。M8 重写时收口 | **M8（编辑器正式版）**：届时整体重写查找/替换，一并决定「引入 `regex`」还是「降级并在真源明确登记」。依据：FR-EDITOR-09、技术方案 §3.5.2、PRD §5.3.4.2 的 `FindOptionsArg` 行；在此之前不动 |
| `DEBT-38` | **`FR-SEARCH-07` 的持久高亮标记与预览态定位未实现**（2026-10-15 M5 批次 1 登记）：点击搜索结果已能**列级精确选中**命中处（复用 `revealLineIn` 的可选列区间；见 PRD 勘误 **D-36**），但 ①"高亮"仍是**文本选区**，用户下一次按键即消失，不是持久标记；②编辑器处于**预览态**（`MarkdownView`，无 `textarea`）时 `revealLine` 返回 false，按既有约定降级为"仅打开笔记 + 控制台提示" | 命中处看得见但留不住；预览态下点了结果只打开不定位。根因是当前内核（md-editor-v3）的适配层只暴露 `revealLine` 这一行级原语、且预览态与编辑态是两套渲染 —— **不宜在适配层外自造第二套定位机制**（会形成两条真相） | **M8**（换 CodeMirror 6，技术方案 §7.4）一并处理：以 decoration/annotation 给持久高亮，并让预览态支持定位 |
| `DEBT-39` | **门禁 16（SEC-02 路径封装扫描）未排除注释 ⇒ 存在误报**（2026-10-16 M5 批次 2 的 PR-D 实测）：`scripts/check-path-encapsulation.sh` 的第 2 项用 rg 粗筛 `\.\.[\\/]`，再用 `grep -Ev '\b(from|import|require)\s*\(?\s*[\x27"][^\x27"]*\.\.[\\/]'` 剔除**模块导入语句**（该剔除是必需的，否则 `from '../stores/x'` 会全量误报），但**没有剔除注释与字符串字面量之外的解释性文本**。<br>**本次实例**：`src/features/editor/composables/useClickRouting.ts:4` 的一句 JSDoc —— 写的是"判定在 `../logic/linkRouting.ts` 的纯函数里"，为的是让读者一眼知道判定在哪一层，结果被门禁判成"前端自行拼接父目录路径（路径穿越风险）"，**CI 门禁 16 红**（PR #150）。`git diff` 里那行是注释、对运行期零影响 | ① **会拦住正常提交**：一句解释性注释就能让安全门禁变红，修复成本却落在"改注释"上；② **可能诱导他人为过门禁而删掉有用的注释**（把"路径在哪一层"这类信息丢掉），长期会让代码更难读；③ 门禁的**信噪比下降**：真阳性（真实的运行时路径拼接）会被"注释误报"稀释，久而久之大家对它麻木 —— 这比误报本身更危险<br>**同一根因的未爆雷面（2026-10-16 同批登记，尚未触发）**：本条修的是「扫描器不排除注释」这个**根因**，而它不是第 2 项独有 —— ① 门禁 16 的第 1 项（绝对路径字面量）、第 3 项（`@tauri-apps/plugin-fs` 字面量）与第 4 项（裸 `invoke` 调用）都是同一套 `check()` 裸行匹配，注释里写出这些写法**同样会红**；② 门禁 13 扫描 `src`/`src-tauri/src`/`tests`/`scripts`/`docs`，且用 `--fixed-strings` 裸行匹配（同样不剥注释）⇒ 在注释里写出被禁写法照样红；③ 若门禁 16 将来扩到 `tests`，`tests/unit/ipc-events.spec.ts:26` 的 `path.resolve(__dirname, '../..')` 是**合法**用法（测试要从 `tests/unit` 上溯到仓库根）——扩域前必须先裁定「测试域是否豁免路径回溯」，否则又是一次误报阻塞 | **先解阻塞、再修判据**（本次已按前者处置）。偿还计划（二选一，M6 之前定）：<br>**(a) 剔除注释与字符串**：扫描前先剥掉行注释/块注释（与 `check-file-length.mjs` 的 `isCommentLine`、门禁 16 现有实现口径保持一致），并对"仅在字符串字面量里出现"的 `../` 单独判定；<br>**(b) 换更精确的判据**：只在**真实路径拼接表达式**上告警（如 `join`/`resolve`/`concat`/`\+` 的右操作数里出现父目录片段），而不是"任意一行含该片段"。<br>**验收方式**：改动后必须同时证明 ① 本次实例（注释写法）不再告警、② 构造的**真阳性**样本（`const p = base + '../x'`，见脚本第 59~60 行的历史防漏注记）**仍然告警** —— 否则就是把安全门禁改松了。<br>**纪律：误报不等于可以放宽安全门禁** —— 本条要修的是**判据的精度**，不是 SEC-02 本身；绝不允许用"加白名单/关掉检查"的方式让它变绿。<br>**双向验收（不可只做单向）**：改扫描器必须同时满足「注释写法不再告警」与「构造的真阳性样本（基址加父目录片段）仍然告警」—— 只做前者等于把安全门禁改松 **去向（2026-10-22）：M6 前**（门禁硬化随 M6 前置做，不再写「后续批次」）。 **2026-12-18 M6 处置**：门禁 16 的 AST 硬化已完成（de3113f，双向 self-test）；门禁 13 同根因裸文本匹配 **本批不修、明确挂账保留在 DEBT-39 余项**，不宣称本条全关闭。<br>**已关闭（2026-12-27）**：M7 `3e72a5f` 已将门禁 13 改为 TS scanner + Rust/Vue 词法注释屏蔽（`check-naming.mjs`）；`--self-test` 9/9，`gate:naming` 463 文件通过，真阳性仍红；见 M7 计划 §16.1/§20.4。**2026-12-30 复核实测更正**：self-test **11/11**、`gate:naming` **464 文件**通过（`3754c28`/`06d0a69` 树；工作树并行新增文件后计数会变化，以 `pnpm gate:naming` 实测为准）；M7 报告原记 462 已更正，技术方案原 9/9/463 已按此回写 |
| `DEBT-40` | **首次建库时读池并发建连互抢 WAL 转换锁**（2026-10-16 真机日志排查 + 独立探针复现）：`DbPool::open_with` 在建池前没有把库切成 WAL，而 r2d2 0.8.10 的 `build()` 会阻塞到 `min_idle`（默认 = `max_size` = 4）条连接建立、建连任务由 3 线程池并发派发 ⇒ 3 条连接**同时**执行 `PRAGMA journal_mode = WAL`（`storage/pragma.rs`）。该语句需要**排他锁**且**不咨询 busy handler**（锁被占时实测约 1.7 ms 返回 `SQLITE_BUSY`，`busy_timeout = 5000` 对它无效）⇒ 1 条赢、2 条失败，r2d2 默认的 `LoggingErrorHandler` 把失败打成 `ERROR r2d2: database is locked`（经 `tracing-log` 桥接后与项目日志同流、target 是陌生 crate r2d2），并以 400 ms 起步退避重试后才建池成功。**同一份日志内的天然对照组**：索引库首次创建走的是同一个 `open_with` 却零 r2d2 行 —— 因为 `index_rebuild` 先用**单条**连接建好文件再原子改名。 | ① **首次冷启动被拉长约 400 ms**（真机「启动 → 全局库已就绪」423 ms；探针同型复现：ERROR×2 → 池就绪 411 ms → 迁移 13 ms）；② 两条 ERROR 出现在迁移日志**之前**、target 是陌生 crate、文案是底层英文 SQLite 文案 ⇒ 极易被误判为「数据库锁 → 迁移失败 → 数据损坏」；③ 门禁与冒烟都抓不到（测试进程不初始化日志订阅端，`KP_SMOKE` 只看窗口是否出现）。 | ✅ **已处置（同批 PR）**：`storage/pool.rs` 在建池前先由单条连接完成 PRAGMA/WAL 转换（私有 `fn prepare_wal`，照抄 `index_rebuild.rs` 已验证的模式），并加**确定性不变量**用例（空库 → `prepare_wal` → 4 线程 Barrier 并发建连 + 与生产**逐字相同**的 `init_connection` ⇒ 断言无一失败；它赌的是「WAL 库上该 PRAGMA 不取排他锁」这一 SQLite 语义，不是调度，故不 flaky）。**遗留口径**：该用例钉的是**机制**（准备之后并发建连不再失败），不钉「`open_with` 确实调用了它」；要钉调用点需时序断言（受负载影响）或给池注入 error handler（动生产结构），本轮均不做 —— 留给下一次复核裁定。 |
| `DEBT-41` | **外部进程长期占用 `global.db` ⇒ 启动阻塞最多 30 s 后静默降级为「无全局库」**（2026-10-16 排查发现）：r2d2 默认 `connection_timeout = 30 s`，池建立失败后 `main.rs` 只打一条 WARN「全局库不可用，以默认配置继续」。 | 该次会话的偏好与注册表按默认值走、`FR-VAULT-06`（恢复上次 Vault）不生效；最长 30 s 的启动卡顿发生在 `setup` 主线程，窗口出现与整机观感都被拖住；用户侧**没有任何可见提示**，只有日志里一条 WARN —— 与其他「必须明确报错、不得静默降级」的可靠性要求相比，这里的降级没有出口。 | **待裁**（本轮不收紧 `connection_timeout`：收紧会把慢盘/杀毒扫描的短暂占用误判为失败，属行为变化，需项目所有者裁定）。决策点：① 降级时是否给用户可见提示（状态栏/对话框）；② 是否把该 WARN 升为 ERROR 并带底层细节（ERR-04）；③ 是否给池建立加「有限次重试 + 可见倒计时」。与 `DEBT-20`（`FR-GLOBAL-01` 的编排缺口）一并做。 **去向（2026-10-22）：M7 前**（在 M7 的可靠性批次前裁定并落地）。 **M7-Q8 裁定（2026-12-23，D-68）**：采用最小闭合——有上限的后台等待/有限重试，经 `system_info` 给非模态可见提示，WARN 升 ERROR 带底层细节；不做完整「重选 Vault 向导」（DEBT-20 边界保留）。按 M7 可靠性批次落地。**已关闭（2026-12-27）**：`storage/global_startup.rs` 3×700ms 有界重试 + Error 日志 + `system_info` 降级字段与横幅；见 M7 计划 §20.2 |
| `DEBT-42` | **`wikilink::line_col` 是「每个链接从文件头扫一遍」的 O(位置) 实现 ⇒ 单文件解析退化到 O(n²)**（2026-10-17 M5 批次 4 写 DEBT-32 的规模用例时**实测暴露**）：`crates/kp-domain/src/md_parse/wikilink.rs` 的 `line_col`为算一个链接的行号/列号，从文件头 `char_indices` 扫到该链接的字节位置；链接数 × 文件长度 = 平方级。实测：**1MB / 5 万条 `[[链接]]` 的解析烧掉约 529 s CPU**（同尺寸、无链接的输入 < 1 s；两者相差三个数量级）。 | ① 每行写一个 wikilink 的 Markdown 就能让**单篇**解析占用 CPU 数分钟 —— 这正是 PRD **T-05**「特制 Markdown 导致 CPU 飙升」的一个真实放大器；② 症状与"死循环"难以区分（本轮第一次撞见它，就是以"测试进程挂住 + CPU 持续增长"的形式）；③ 现在已被 `DEBT-32` 的 10 s 超时**兜住**（超时 ⇒ 跳过该文件 + `skip-timeout:` 警告，不会拖垮整次索引），但每个病态文件仍会实打实烧掉 10 s CPU，且 5MB 上限下的最坏情况远超 10 s。 | ✅ **已一并处置（2026-10-17，P0 回归修复同一提交；原计划"下一批"，因 DEBT-32 的 P0 回归证明它是同一根因的放大器而提前）**：① **行列号改为扫描时增量维护** —— `wikilink::extract_skipping_guarded` 里 `(line, col)` 只随单调前进的 `cursor` 累加（字符数按 UTF-8 首字节计、换行清零），O(1)/链接；`line_col` 已删除。**结果逐字段不变**：`wikilink_positions_match_pre_refactor_baseline`（修复前采样的行列号基准）＋ `parse_corpus_fingerprint_matches_pre_refactor_baseline`（修复前采样的整体指纹 `4ad225ed1dad0570`，10 条语料覆盖 frontmatter/CRLF/BOM/代码围栏/转义/嵌套/非法 UTF-8）。② **第二个放大器一并修掉**：`find_close` 返回 None 时**直接收工** —— 后续每个 `[[` 的搜索区间都是它的后缀、必然同样失败，所以"直接结束"与"继续扫"语义相同，而未闭合 `[[` 的代价从 O(n²) 变成 O(1)（用例 `unclosed_wikilinks_do_not_scan_quadratically`）。③ **实测**：wikilink 阶段 100 KB / 1000→4000 条链接：**177 → 712 → 2836 ms** ⇒ 修复后 **0 → 1 → 2 ms**；规模用例 `pathological_wikilink_input_parses_under_one_second`（≈1.25 MB / 5 万链接）通过；端到端 `pathological_note_is_indexed_within_budget`（生产入口、真实临时 Vault）**1.69 s** 完成且无跳过。④ `PARSER_SOURCE_HASH` 已更新为 `5c5a2634399291db`（语义未变 ⇒ **不动** `PARSER_VERSION`）。依据：`wikilink.rs` 的 `extract_skipping_guarded` / `advance`、P0 报告里的取证实测。 |
| `DEBT-43` | **重命名事件"未能配对"分支的两面缺陷**（2026-10-21 现场冒烟 A 信号的取证）：`index_watch_paths.rs` 的 rename 分支只在**恰好 2 条可用路径**时配对，否则把可用路径按删除处理。① **`count = 0` 的假文案**：事件路径全被忽略规则滤掉时（`.knowlpad/` 里的重建原子切换、`.obsidian/`、`.git/`、`.kp-tmp-*`、Vault 根外）`for` 循环**一次都不执行**、一条 `Change` 都不产生，日志却说"按删除处理"；② **`count >= 1` 时可能误删存活文件**：应用自己的原子写（`note_io::atomic_write`：先写 `.kp-tmp-<pid>-<nanos>-<seq>` 再 rename）若被 debouncer 拆成单路径事件，可用路径只剩**目标**（它仍然存在），被当成删除后 `file` / `note_fts` / `file_tag` / `link` 派生行会真的消失；而链接/标签改写命令**自己不做重索引**（只靠监听器把它捡回来）⇒ 该笔记会从搜索 / 反链 / 标签面板消失，直到下一次变更或全量重建 | ① 日志噪声 + 误导（"按删除处理"名不副实）；② 单篇笔记从索引消失（用户可见，且不会自愈） | ✅ **已处置（2026-10-21，`fix/watcher-unpaired-rename-and-badge-guard`）**：未配对时对每条可用路径**同时**入队 `Removed` + `Created`（固定"先删后建"）—— `Removed` 保住审计 I3 的"幽灵条目"结论；`Created` 对**不存在**的文件是**安全空操作**（`apply_changes` 走 `scan_entry` → `None` → 不写）、对**存在**的文件重索引 ⇒ 这条路径无论是 rename 的 From 还是 To 侧都收敛。`count = 0` 降为 `debug!` 并改文案（不再谎称"按删除处理"）；`warn!` 补 `paths` 便于下次归因。判据：`index_watch_tests::{paired_rename_produces_only_renamed, unpaired_rename_enqueues_removed_and_created, multi_path_rename_enqueues_removed_and_created_for_each, rename_event_with_only_ignored_paths_produces_nothing, unpaired_rename_event_keeps_the_file_indexed, atomic_write_keeps_the_file_indexed}`；**去掉自愈时前两条与 `unpaired_rename_event_…` 实测变红**（`[Removed("a.md")]` vs `[Removed, Created]`）。**已知局限（如实登记）**：真 watcher 的端到端用例在本机把原子写报成"两路径"（走配对路径），**去掉自愈也绿** ⇒ 回归钉子是单测 + apply 级用例，不是它 | `审计 I3`、`note_io::atomic_write`、`link_rewrite_store.rs`、AC-FILE-07、2026-10-21 冒烟 A 信号 |
| `DEBT-44` | **`IndexBadge` 的常驻生命周期与 Vault 状态耦合 ⇒ 每次关闭/切换 Vault 都产生一条稳定的假失败日志**（2026-10-21 现场冒烟 B 信号的只读取证）：`IndexBadge` 挂在 `StatusBar` 里，而 `StatusBar` 在 `v-if="vaultStore.current"` **之外**（`WorkspaceLayout.vue` 的 `:219` vs `:181`），关闭 Vault 后它**不卸载**；它的 `watch(() => props.vault?.root)` 在 `current = null` 之后触发 `refresh()`，先 `indexStatus()`（不需要 Vault，返回 `ready:false`，无错），再 `indexStats()` ⇒ `index_stats_impl` 的守卫返回 `VaultNotOpen` ⇒ `error_wrapper` 的序列化出口打一条 **WARN**（不是 ERROR：`log_detail()` 只有 `DbErrorDetail` 才返回 Some），随后被 `catch { stats.value = null }` 静默吞掉。另有一面是**用户可见的假状态**：无 Vault 时徽标走 `ready:false` 分支显示"索引中"，而实际什么都没在索引 | ① 每次切换/关闭一条 WARN（真失败会被淹没）；② 无 Vault 时显示"索引中"（假状态） | ✅ **已处置（2026-10-21，`fix/watcher-unpaired-rename-and-badge-guard`）**：`refresh()` 开头加 `if (!props.vault) { index/stats/failed/error 复位; return; }` —— 不再发任何需要 Vault 的命令，也不再走到那个空 catch；`label` 增加**「未打开」**状态（无 Vault 时不再显示"索引中"）。**不做**的事：没有让 `index_stats` 在无 Vault 时也返回 —— 那会推翻 `commands/index.rs` 的显式守卫与审计 **T-03** 为它补的用例，并改动契约形状。判据：`tests/unit/index-badge.spec.ts` 的「没有 Vault 时不发任何需要 Vault 的命令，并显示「未打开」」（含"上一个 Vault 的统计不得残留"）；**去掉守卫时该用例实测变红**（`index_stats` 被调用 1 次） | `IndexBadge.vue`、`WorkspaceLayout.vue`、`index_stats_impl`、审计 T-03、2026-10-21 冒烟 B 信号 |
| `DEBT-45` | **取消索引后仍宣称就绪、半索引也不会被判废**（2026-10-21 D-25 第 2 条实测发现）：`full_index_cancellable` **按批提交**（`BATCH_SIZE=200`，`COMMIT` 在批末），取消发生在批间 ⇒ 已提交的批次**留在库里**；`commands::index::index_rebuild` 在`Ok(cancelled=true)` 时仍**无条件** `set_index_ready(true)` 并发 `kp://index/completed`；签名 meta 由打开路径写入、取消不会让它失效 ⇒下次打开会把半索引判为可用。AC-VAULT-05 原文只要求"可取消"，但"取消后不留半成品 / 半索引不被信任"从未实现，且与 FR-SIG-03（"中断可重新开始、绝不把半索引当有效索引"）的精神不符 | 手动重建被取消后，UI 显示就绪但索引不全；重启也不重建 |**M5 收尾后单独一件**：二选一 —— ① 取消时置 `rebuild_in_progress` 并把 `index_ready` 置 false（下次打开必重建）；② 取消后**丢弃**已写入的索引（回到空库 + 置待重建标记）。判据：把 `d25_ac_vault_05_large_20000` 的取消段扩成"取消 ⇒ 下次打开判 `Rebuilt`"，并断言 `kp://index/completed` 的 `cancelled=true` 时 `index_ready=false`。AC-VAULT-05 / FR-SIG-03 ✅ **已处置（2026-10-21，D-25 收尾）**：`commands::index::settle_rebuild` 在 `cancelled` 时 ① `set_index_ready(false)`、② 写 `meta.rebuild_in_progress`（`ensure_index_db` 见到即判 `Rebuilt`）、③ 命令只发 **`kp://index/cancelled`**（PRD §5.4 新增该事件）、**不**发 `completed`、**不**启动监听（避免往半索引上叠增量）；成功路径清掉标记再宣称就绪。判据：`index_cancel_tests` 三条（取消后 ready=false + 标记在；成功 ready=true + 标记清；`ending_event(Cancelled) != kp://index/completed`）+ `tests/unit/ipc-events.spec.ts` 的事件名集合相等（门禁 17）。**何时必须手动跑 20000 档**：改动索引引擎的批量提交/取消检查、签名或重建判定、`index_rebuild` 的收尾逻辑时 —— `KP_D25_NOTES=20000 cargo test -p knowl-pad --locked d25_ac_vault_05_large_20000 -- --ignored --nocapture --test-threads=1`（约 82 s）。**2026-10-22 补充（AC-REL-02）**：标记的「**开始前写 / 成功收尾清**」统一移到索引引擎持有（`full_index_with_timeout`），`settle_rebuild` 只负责就绪与事件 —— **取消与崩溃共用同一套标记**，AC-REL-02 就直接建在它上面（没有第二套机制）。 |
| `DEBT-46` | **NFR-PERF-13 的 300 MB 标准档预算在 Windows/WebView2 上实测即超**（2026-10-21 D-25 ④⑤ 首次真采样）：按 PRD §6.1.4（勘误 D-27）的**进程树合计**口径，应用停在 Vault 列表、未打开任何 Vault、未编辑时，7 个进程合计 **416.7 MB**（峰值 417.1）；其中 WebView2 的 renderer/GPU/utility 子进程是主要占用。口径本身没错（只测主进程会漏掉大头），**是预算与平台不匹配** | 标准档判定必红；若为了让数字好看改回单进程口径，会重新引入勘误 D-27 已否定的错误 | **需裁定（三选一）**：① 按平台分档（Windows 单列预算）；② 改口径为"主进程 + 可归因于本应用的子进程"，并给出归因方法；③ 接受 Windows 不达标、登记为已知妥协。**禁止**为了让判定变绿而改回单进程口径或放宽阈值。判据：`node scripts/perf-d25-lifecycle.mjs --seconds 30`（416.7 MB / 0.020 % ✅ **已处置（2026-10-21，按裁定选①）**：作为**勘误 PRD D-45** 落地（不是悄悄换口径）—— Windows/WebView2 平台按 PRD 既有的 `< 500MB`（参考档）判定，**不新造数字**；判定输出**必须两个都给**（`Windows 平台档（500MB）：416.7 ≤ 500 ⇒ 达标` 且 `PRD 原标准档（300MB）：416.7 > 300 ⇒ 不达标`）；**禁止**为让判定变绿改回单进程口径（D-27 已否定）。「编辑 5 篇后的常驻内存」仍是真机项。判据：`node scripts/perf-d25-lifecycle.mjs --seconds 30` + `perf/d25-budgets.json` 的 `budget_windows`。 |
| `DEBT-47` | **`FR-SEARCH-30/31/10` 既无实现也无登记**（2026-10-22 独立审查发现）：`FR-SEARCH-30`（编辑器内 `Ctrl/Cmd+F`、第 X/共 Y 处、上下跳转，**P0**）、`FR-SEARCH-31`（`Ctrl/Cmd+H` 替换、逐条确认/全部替换，**P0**）、`FR-SEARCH-10`（最近 20 条搜索历史，P1）—— 全仓零命中；PRD §4.5 有需求行、§5.3.4 有 `InFileMatch`/`ReplaceResult`/`FindOptionsArg` 形状，但**无实现、无里程碑、无 DEBT** | 用户按 `Ctrl+F`/`Ctrl+H` 无反应；搜索历史缺失 | **落位（2026-10-22）**：`FR-SEARCH-30/31`（P0）→ **M5 批次 10**（属编辑器内核，与 M8 的 CodeMirror 6 替换合批最省）；`FR-SEARCH-10`（P1）→ **M6**（全局库读写与关系面板同批）。判据：M5 收尾记录 §7；**✅ 2026-12-16：`FR-SEARCH-30/31` 已实现（M5 批次 10；Ctrl/Cmd+F/H、逐条/全部替换、无匹配不调用；2026-11-29 运行/11-15 测试包的历史冒烟 10.1–10.7 通过）；✅ 2026-12-30：`FR-SEARCH-10` 已由 M6 交付（`search_history_get`/`search_history_clear` 命令、`storage/search_history.rs` 保留最近 20 条、`SearchPanel.vue` 历史复用/清空确认；测试 `src-tauri/src/commands/search_tests.rs`、`tests/unit/search-panel.spec.ts`、`search-store.spec.ts`）；DEBT-47 关闭** |
| `DEBT-48` | **`FR-EDITOR-20~24`（wikilink/标签自动补全，P0/P1）无里程碑归属且未实现**（2026-12-16 M5 收尾对账发现）：`FR-EDITOR-20~22`（`[[` 补全、名称/路径/创建样式、键盘鼠标）、`FR-EDITOR-24`（`#` 标签补全，P0）、`FR-EDITOR-23`（`[[笔记#` 标题补全，P1）在 M5 计划中从未落位，`triggerSuggest` 仍抛 `EditorFeaturePendingError` | 用户在编辑器键入 `[[` / `#` 无补全；P0 需求悬空 | **M8**（CodeMirror 6 编辑器内核 + 补全基础设施；2026-12-16 归属，PRD 勘误 **D-51**） |
| `DEBT-49` | **M5 收尾的 P0 部分完成与顺延/挂账清单**（2026-12-16）：`FR-PALETTE` 16 条真实命令但缺图谱命令（M6）；`FR-LAYOUT-02` 缺图谱/回收站入口（M6/M7）；`FR-LAYOUT-03` 缺出链/标签/属性（M6）；`FR-LAYOUT-05` 缺标签页/滚动恢复（M6）；`FR-SET` 未接入项只展示默认值（M6）；`AC-PALETTE-01` 的「40 命令」前提不成立；`AC-PALETTE-02` 依赖图谱（M6）；`AC-VAULT-05` UI<50ms 与 `NFR-PERF-13` stress 等真机/压力项挂账；`FR-LINK-16`（P2）→ M6（D-26） | M5 交付行对账不能只写「已完成」；遗漏会让 M10「全部 P0」失真 | **已登记**：PRD **D-50/D-51/D-52/D-53** + M5 完成报告顺延表/挂账表；去向 M6/M7/M8 与真机验收；新增 `DEBT-50`（重建互斥）/`DEBT-51`（NFR-13 编辑5篇余量，M6/M8） |
| `DEBT-50` | **命令面板「重新索引」与后台对账/手动重建缺少后端互斥**（2026-12-16 M5 收尾独立审查）：`commands/index.rs::index_rebuild` 无 in-progress 互斥；`IndexBadge` 只在自身 `rebuilding` 时隐藏按钮，对启动自动对账不生效；新入口扩大并发触发面，可能交错共用 `rebuild_in_progress` 标记与批量 WAL 策略。前端已加缓解：`paletteActions.reindex` 先查 `index_status.ready`，未就绪（启动对账/取消后）拒绝并可见提示（`tests/unit/palette-actions.spec.ts`）；**手动重建窗口**：`index_rebuild` 入口未清 `index_ready`，守卫不覆盖，仍可并发触发 → 本 DEBT | 极端时序下可能交错/提前清标记；属既有后端缺口，新入口扩大暴露面 | **M6**（与索引并发/取消语义同批）：后端加互斥（拒绝或排队），补并发用例；缓解已上线。**2026-12-18 已处置（M6）**：`AppState.index_run` 串行锁（排队语义）由 `index_rebuild` 与 `spawn_reconcile_and_watch` 共用，整个工作期间持 guard；`state_tests::index_run_gate_serializes_concurrent_workers` 四线程证明 max active=1。选排队而非 `E_INDEX_BUSY` |
| `DEBT-51` | **`NFR-PERF-13` 余量/峰值波动（基线优化后仍待收尾）**：2026-12-17 基线优化（D-54；PR #186 + B1 修正 PR #187：Vault 列表不预热、打开 Vault 预热 + WebView2 `--in-process-gpu --enable-low-end-device-mode`）后：空闲 **360.8–368.9MB**（较 420–427 降 51–66MB；6 进程）、workspace 空闲 438.3/438.9MB（CDP）、**编辑 5 篇 release 稳态 477.2–482.4MB / 峰值 487.9–491.9MB（3 次；稳态余量 17.6–22.8MB、峰值余量 8.1–12.1MB）**、**debug 稳态 484.3–486.2 / 峰值 493.5–496.6MB（3/3 <500，余量 3.4–6.5MB）**；首次索引冷测 +60–116ms（release；打开 Vault 后搜索已预热）；PRD 300 仍红（D-45）。基线/空闲大头已解决；**release 峰值余量仍偏薄（最差 8.1MB，目标稳定 ≥10–15MB）**；PRD 300 需在 M8/M10 前决定优化或改口径（D-45） | 剩余：峰值尖峰/余量（settle12 release 487.9–491.9；debug 493.5–496.6）；PRD 300 差距 | **已关闭（2026-12-23 D-67；2026-12-30 回写）**：M6 以 edit5 release 468.1/478.2MB<500、CPU 0.242%<1% 证据关闭；**图谱后 RSS 继续作为 M8 观察项**；不再阻塞 M5/M6 |
| `DEBT-52` | **FR-SIG-04 删除 `.knowlpad` 前的警示入口未实现/未排期**（2026-12-27 漏项复核）：FR-SIG-04 属 M3 域 P0，要求 UI 警示含待删除条目数（回收站实体与备份）。当时无「删除 .knowlpad」入口；M7 只提供 `trash_list.total` 准确计数可复用。M7 计划要求 M7-0 登记去向而未落实。 | 不属 M7 承诺、M7 未实现；不伪造去向 | **✅ 已关闭（2026-12-30 整改，D-73）**：新增 `internal_data_preview`（返回 `{ trashItems, backupEntries, totalEntries }`；`trashItems` 与 `trash_list.total` 同口径，`backupEntries` 为 `.knowlpad/backup` 下普通文件递归计数）与 `internal_data_reset`（⚠️写，无参，返回 `VaultInfo`；关闭当前 Vault → 删除 `.knowlpad` → 重建/重新打开 → 后台对账）；设置面板新增「本地数据（危险操作）」区（非 catalog 分类；打开预览计数、警示含回收站/备份、二次确认、取消不删、成功刷新并通知布局层）；命令 72→74。测试：`commands::internal_data` 单元测试、`tests/unit/settings.spec.ts`（FR-SIG-04 段）、`workspace-layout.spec.ts`。保留历史未排期记录，不属 M7 承诺的定性不变 |
| `DEBT-53` | **冲突覆盖备份（`conflict-*`）未纳入自动淘汰策略**（2026-12-30，P1-06 整改发现）：`note_write(backupExisting=true)` 将当前磁盘原文件备份到 `.knowlpad/backup/conflict-<timestamp>[-N]/<相对路径>`，不覆盖已有备份、失败拒绝覆盖；但创建后不自动淘汰（既有 `prune_backups` 只在 file_ops 的覆盖/重名新建路径调用，且按目录名排序，未定义 `conflict-*` 的保留次数/期限）。`internal_data_preview` 会将全部备份文件计入待删条目。 | 备份数量会持续增长，且与 NFR-REL-05「保留最近 N 次操作（默认 10）」的关系未定义；当前不自动删除以避免误删可恢复副本 | **2026-12-31 业主确认（PRD D-81）：V1.0 不自动淘汰**——`conflict-*` 保持可恢复副本，不自动删除；经「删除本地数据」显式清理（`internal_data_preview` 已计数）；M8 增加本地数据面板的冲突备份计数/手动清理（保留最近一次）；NFR-REL-05 的“可配置 N / 淘汰前 UI 告知”缺口登记 **DEBT-58** 归 M8。**本行关闭**（不再要求自动淘汰；后续增强见 DEBT-58）。 |
| `DEBT-54` | **附件大小上限错误码仍为 `E_IO_FAILURE`（未改用 `E_FILE_TOO_LARGE`）**（2026-12-30，P1-06 整改）：`attachment_import`/`attachment_paste_image` 超过 20MB 时由 `attach_support::too_large` 返回 `AppError::IoFailure`（文案含文件名与上限、无副作用）；PRD §5.2 已定义 `E_FILE_TOO_LARGE` 但未接入。 | 调用方与 UI 当前按 `E_IO_FAILURE` 显示可读文案；错误码语义与既有错误表不完全一致 | **待统一错误码映射时处理**：不改变现有调用方行为前保持 `E_IO_FAILURE`；如改 `E_FILE_TOO_LARGE` 需同步 PRD/契约/前端处理与测试。**2026-12-31 业主确认（PRD D-81）：改为 `E_FILE_TOO_LARGE`，排入 M8 首批**（`src-tauri/src/error.rs` 与 `crates/kp-domain/src/error.rs` 新增变体与 code 映射、`too_large` 改返回、测试/前端/PRD 备注同步）；**✅ 已关闭（2027-01-01，M8-A1，D-81/D-86）**：`kp_domain::error::AppError::FileTooLarge` 变体 + `E_FILE_TOO_LARGE` 映射；`attach_support::too_large` 改返回新变体（文案含文件名/20MB 与无副作用保证不变）；`attach_tests` 4 处超限断言改用新码、其余 IO 失败断言不变；TS `E_FILE_TOO_LARGE` 常量与 PRD §5.3.2 备注同步；`src-tauri/src/error.rs` 旧副本同步。 |
| `DEBT-55` | **改名/移动遇到目标已存在时不再提供三选项（可用性回退）**（2026-12-30 复评发现）：经 `RenameRewriteDialog` 的链接改写流程中，`link_rewrite_rename::validate_rename` 对已存在目标返回 `E_FILE_EXISTS`，对话框只显示预览失败，不再提供旧「覆盖/重命名新建/取消」三选项（附件仍保留三选项）。 | 普通改名/移动冲突时只能取消或换名重试，较旧行为少“重命名新建/覆盖”快捷路径（无数据安全回退）。 | **后续恢复 RenameNew 策略**：在保留写护栏（`PathGuard::resolve_write`）与链接改写一致性的前提下，为已存在目标增加“重命名新建/覆盖（备份）”选项，并补冲突矩阵与 E2E；附件三选项不受影响。**2026-12-31 业主确认（PRD D-81）：恢复完整三选项，排入 M8 首个功能批**——`renameNew` 先生成未占用名（`<stem> N.<ext>`）再按新目标生成预览；`overwrite` 需二次确认且先备份现有目标到 `conflict-*`，与改名/移动、链接改写、回滚属同一次可回滚操作；补冲突矩阵/E2E；**本行保留至 M8 实施后关闭**（实施前当前“拒绝并提示 `E_FILE_EXISTS`”行为保留，不预写为已恢复）。 |
| `DEBT-56` | **整改后 release 真机 E2E 复跑受本机 harness 环境限制 + `m7-closure-review` 原始清单归档缺口**（2026-12-30 复评）：本 harness 下 app 进程无法在 `%APPDATA%\com.knowlpad.desktop` 创建日志/配置（PermissionDenied；PowerShell/Node 同路径可写；debug app 以 `KP_CONFIG_DIR` 指向 workspace target 正常），`m7-debt41-lock-e2e`/`m7-trash-e2e` 的 release 尝试失败（provenanceCheck 均 enforced=true/matched=true）；`m7-closure-review` 原始清单仍未入库。 | release 产物的 7 个 M7 E2E 未在正常桌面环境复跑；第一轮独立审查原始清单无法追溯（仅报告/计划摘要）。 | **✅ 已关闭（2026-12-31）**。① 新会话已恢复 `%APPDATA%` 写权限：release 产品 exe 可正常启动并生成 `logs/`、`global.db`；② 本机实测 wry 0.57.2 在配置 `additionalBrowserArgs` 时经 `CoreWebView2EnvironmentOptions.set_additional_browser_arguments` 显式传参，WebView2 **忽略** `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量（浏览器命令行有 `--disable-features=…` 但无 `--remote-debugging-port`，端口不监听）——产品 exe 不启用远程调试；③ 按 D-49 release 测量构建先例，从与产品 exe 相同代码提交 `ebf73c3` 构建 2 个 release 测量构建：`A7ADE…`/14863360B（仅追加 `--remote-debugging-port=9222 --remote-allow-origins=*`，6 份 E2E）与 `120898…`/14863360B（再加 `--proxy-server=http://127.0.0.1:9223 --proxy-bypass-list=<-loopback>`，AC-SEC-03），脚本增加 `--cdp-port`/`--proxy-port`；产品 exe `BAA41…`/14863360B 的 ACL/caps-audit 单独验证（5 项权限、无 opener、30/30）；④ 7 份 2026-12-31 E2E 全部 passed:true（provenance 强制校验、`codeDirty=false`）：`perf/m7-trash-e2e-2026-12-31.json`、`perf/m7-trash-expire-e2e-2026-12-31.json`、`perf/m7-trash-kill-e2e-2026-12-31.json`、`perf/m7-perf02-virtual-e2e-2026-12-31.json`、`perf/m7-link-format-e2e-2026-12-31.json`、`perf/m7-debt41-lock-e2e-2026-12-31.json`、`perf/m7-sec03-zero-network-2026-12-31.json`，provenance 见 `perf/m1-m7-e2e-exe-provenance-2026-12-31.json`、`perf/m1-m7-e2e-sec03-exe-provenance-2026-12-31.json`、`perf/m1-m7-product-exe-provenance-2026-12-31.json`；⑤ `m7-closure-review` 两轮原文已从 DSH 会话缓存恢复并原样归档为 [M7收尾独立审查-m7-closure-review-2026-12-27](history/M7收尾独立审查-m7-closure-review-2026-12-27.md)（正文未改写、仅补来源说明）。**口径边界如实保留**：E2E 运行于同代码提交的 release 测量构建而非产品 exe（产品 exe 不启用远程调试），不写成“产品 exe 跑过 CDP E2E”。 |
| `DEBT-57` | **`internal_data_reset_impl` 全链路（含 `AppHandle`/`reconcile`）无单测**（2026-12-30 复评）：已测 `reset_current_vault` 的删库/重开/计数/回收站空与非空两前提，但命令包装层的 AppHandle 事件与后台 reconcile 未走测试床。 | 完整命令链的异常路径（重置后对账/事件/窗口状态）缺自动化覆盖；与 DEBT-14 命令包装层测试床缺口相关。 | **随命令包装层测试床（DEBT-14）一并补**：在 `tauri::test`/可注入状态下覆盖 `internal_data_reset_impl` 的关库→删 `.knowlpad`→重开→后台对账与事件；不因此关闭 DEBT-14。 **续补（2026-12-31）**：仍**未关闭**——`internal_data_reset_impl` 的 `AppHandle → reconcile_after_open` 全链路（事件/索引同步/监听）与未打开 Vault 负例仍无单测；2026-12-31 禁止改 `internal_data.rs` 运行时文件，无法新增 `reset_current_vault` 之外的测试入口（既有 helper 用例覆盖关库→删 `.knowlpad`→重开→计数/空与非空两前提）。去向 **M8**：启用 `tauri::test` 后以 mock_app 提供 State/AppHandle 调 `internal_data_reset_impl`，或剥离 AppHandle/事件端口；需改 `Cargo.toml`（tauri 2.12.0 `test = []`，可能不改 `Cargo.lock`）并刷新构建 provenance。 |
| `DEBT-58` | **NFR-REL-05 备份保留策略未完全落地**（2026-12-31 复核，随 DEBT-53 口径确认登记）：`prune_backups` 固定 `BACKUP_KEEP_DEFAULT=10`（不可配置），只在 file_ops 覆盖/重命名路径调用；淘汰旧链接改写备份前无 UI 告知；`conflict-*` 冲突备份无计数/清理入口（按 D-81 不自动淘汰）。 | 与 NFR-REL-05“保留最近 N 次（默认 10，可配置）…淘汰前须在 UI 中告知用户”存在口径/实现差距；冲突备份会持续占用磁盘。 | **M8**（随 DEBT-53 手动清理一起）：本地数据面板显示备份计数/大小并提供「清理旧备份（保留最近一次）」；评估新增备份保留设置项（N 可配置）与淘汰前提示；任何清理不得删除 rollback 所需的最新一次批量改写备份。 |
| `DEBT-59` | **父标签被直接使用时 is_leaf 被覆盖为 1（AC-TAG-01 违约）**（2027-01-01 M5 冒烟复测 B2）：`src-tauri/src/index_sql.rs:47-48` 与 `index_tag_batch.rs:150-163` 的 tag upsert 使用 `ON CONFLICT(norm) DO UPDATE SET is_leaf = excluded.is_leaf`；当子标签先索引、父标签随后被直接使用时，祖先行的 is_leaf 被覆盖为 1，`tag_tree` 直接取行值 ⇒ `项目` 有 alpha/beta 子孙却 `projectIsLeaf=true`、无「分支」徽标；同一篇写 `#项目` 会触发。 | AC-TAG-01「is_leaf 仅末级为真」在真机可复现破坏；B2 失败。 | **✅ 已关闭（2027-01-01，M5 收口 hotfix，D1=A / D-84；代码提交 `70d3ab7`，PR #201，main `b06a0f4`）**：`TAG_UPSERT_SQL` / `index_tag_batch` 多行 upsert 改为 `MIN(tag.is_leaf, excluded.is_leaf)`（AND，0 胜），同 chunk `collect` 按 AND 合并，写路径只降不升；全量 finalize 与增量 `apply_changes` 在孤儿标签清理之后调用 `index_resolve::recount_tag_is_leaf` 按 tag 层级重算（`substr/length` 精确前缀，避免 LIKE `_` 通配），子标签删除/改写后父标签恢复叶子。回归：全量 5 项（先子后父/先父后子/同文件同 chunk/深层子孙/下划线非通配）+ 增量 3 项（改写/删除/1→0→保持 0），既有 AC-TAG/AC-REL-03 通过。真机 hotfix 复测 B2 通过：`项目` isLeaf=false、分支徽标可见，`项目/alpha` false、`项目/beta` true，SQLite tag.is_leaf=0/0/1（`perf/m5-hotfix-retest-2027-01-01.json`，测量 exe `889973F7…`）。 |
| `DEBT-60` | **全局库损坏重建后在欢迎页不显示重建横幅**（2027-01-01 M5 复测 G2）：恢复发生时 vault 注册表为空 → 路由 /welcome；`checkGlobalRecovery` 只在 WorkspaceLayout.onMounted 调用，VaultList 只消费 globalDbDegraded，不消费 globalDbRebuilt/globalDbBackup/globalDbReason。实测 system_info 已返回 rebuilt=true、backup=global.db.corrupt-<stamp>、reason，页面仅有「还没有知识库」。 | G2 失败；用户得不到「全局库已重建…原文件已保留为…」的一次性告知；属 FR-GLOBAL-01/DEBT-20 可见性缺口。 | **✅ 已关闭（2027-01-01，M5 收口 hotfix，D1=A / D-84；`70d3ab7`，PR #201）**：全局库恢复/降级状态与一次性检查移入 `useVaultStore`（会话内 `system_info` 只成功取一次、失败不缓存可重试、缓存后的启动失效信息只交给首个调用方）；`VaultList` 渲染与工作区同口径 `global-recovered`（`role=status`、含保留文件名、可 dismiss），`workspace` store 用 `storeToRefs` 复用并保留原公开接口/清理语义（`clearGlobalRecovery` 只清恢复、不误清未决降级）。回归：vault-list 3 项 + vault-store 5 项 + workspace-layout 2 项 + 既有 DEBT-41 测试通过。真机 hotfix 复测 G2 通过：欢迎页 `global-recovered` 恰好 1 个且可见（含 `global.db.corrupt-1798812607`），dismiss/进工作区/切回欢迎页均 0，G4 第二次启动无横幅（`perf/m5-hotfix-retest-2027-01-01.json`）。 |
| `DEBT-61` | **索引完成后状态栏可永久卡在「索引：索引中」**（2027-01-01 M5 复测 P2 间歇）：`IndexBadge.vue` onMounted 先 `await refresh()` 再注册 `kp://index/completed` 监听；完成事件若在 refresh 与订阅之间（或更早）触发则丢失，此后无轮询兜底，label 按 ready:false 恒显示「索引中」，而后端 index_status.ready=true、builtAt 已有值。独立复现：6 次启动 2 次 STUCK；另 8 次启动 3 次 STUCK。 | P2 通过标准不稳定；用户误以为仍在索引；P3/T1/T2 的状态观察受干扰（自动化应改等 index_status.ready 并单独断言 UI）。 | **✅ 已关闭（2027-01-01，M5 收口 hotfix，D1=A / D-84；`70d3ab7`，PR #201）**：`IndexBadge` 先注册 completed/cancelled/failed（终态）与 progress 监听再首次 refresh；`refreshSeq` 丢弃旧响应/旧统计；未就绪时 500ms × 最多 60 次有界 `setTimeout` 轮询（progress/completed/cancelled/手动重建重置预算；ready/failed/Vault 置空/卸载清理）；事件订阅失败不阻断 refresh 且错误可见（R-15）。回归 8 项：完成事件早于首次 refresh 返回、轮询兜底、有界 60 次、progress 重置预算、陈旧进度清理、Vault 置空/卸载清理、轮询失败转「索引失败」、订阅失败仍刷新。真机 hotfix 复测 P2 **12/12**（冷 8/8 + 暖 4/4；STUCK=0、ERR=0；后端就绪最大 1642ms，UI「就绪」最大时延 2ms）；P2-source 源码核对通过（IndexBadge.vue `e9af6646…`）。说明：旧 exe 本轮 12/12 未自然复现旧间歇（历史 probe24 2/6、probe23 3/8），故以新 exe 行为 + 源码核对为准，未用旧结果替代。 |
| `DEBT-62` | **标签起始边界不含中文全角标点，夹具中「标签：#…」标签未入库**（2027-01-01 M5 复测 F4）：`crates/kp-domain/src/md_parse/tag.rs:62` is_start_boundary 仅空白与 ASCII `( , ; : ! ? ' " [ {`，全角 `：` 不在集合内；夹具待移动.md（标签：#移动用例）、Work-1/2/3（#Work/#work/#WORK）、.隐藏笔记.md（#隐藏）、超时库正常笔记.md（#正常）、tagged.md 正文首个 #项目/alpha/前端 均未入库（新索引 tag_notes(移动用例)=[]、file_tag 空）；用合法行首 #移动用例 的探针，移动前后 tag_notes 路径跟随成功。 | 官方夹具 5.3 的「标签路径跟随」在官方笔记上不可观测（本轮以移动/未保存 + 合法语法探针验证 5.3 通过并单列本发现）；B5「共 10 个标签」正是缺少这些标签；夹具作者期望全角冒号生效。 | **✅ 已关闭（2027-01-01，M5 收口 hotfix，D2=A / D-84；`70d3ab7`，PR #201）**：`is_start_boundary` 扩展接受中文全角标点 `：，。；！？（）【】「」『』《》〈〉、…—～·“”‘’`；ASCII 边界、标签字符集、`#123` 拒绝、`abc#def` 不误判保持不变；回归 4 项（全角冒号 `标签：#移动用例`/`#Work`、逐标点边界、非标点不误判、ASCII/行首不变）。因属解析规则语义变化，按 `parser_source_guard` 纪律将 `PARSER_VERSION` 1→2、`PARSER_SOURCE_HASH` 与配对版本同步（旧索引下次打开全量重建；`index_built_by_older_parser_version_is_rebuilt`/`parser_source_guard` 通过）。测试包 2027-01-01 勘误 + A4 夹具修正 + 四套夹具重建（主库 `0912085`）；真机 hotfix 复测：B5=13 标签/392 未分类，B5b 超时库 `正常` 入库；5.3 官方夹具 `标签：#移动用例` 入库且移动后 tag_notes `["笔记/待移动.md"]→["归档/待移动.md"]`（4ms，IPC+SQLite 一致）；A4 仅命中 `短语连续.md`。 |
| `DEBT-63` | **IndexStatus.builtAt 每次开库被重写，不能当「上次全量构建时间」**（2027-01-01 M5 复测 P3b 发现）：`storage/index.rs:200-204` 每次 open 的 bootstrap 无条件 `write_meta`，其中 built_at=now；index.db mtime 也随之变化。P3b 首版按 mtime/builtAt 判「重启重建」误报；改用「启动日志无首次创建/丢弃重建/原子切换 + 签名 matched + stats 相同」后通过（主库与 T1/T2 后返回主库均无重建）。 | 仅诊断字段语义误导（IndexStatus.builtAt 实为最近打开时间）；不影响重建正确性；P3 已改用日志/签名/统计判定。 | **✅ 已处置（2027-01-01，D5 / D-83 / D-85；仅文档澄清、不新增运行时改动）**：PRD §3.2 / §5.3.7、TS 契约注释（`src/core/ipc/commands.ts`）与 `storage/index.rs::write_meta` 注释已说明 `builtAt` 实为「最近开库/元信息写入时间」，不是上次全量构建时间；字段名/运行时行为保持不变，重建判定以启动日志 + 签名 matched + 实体统计为准。已关闭。 |
| `DEBT-64` | **11.2 安装包与开始菜单快捷方式未完整核验；旧安装包安装器图标为 NSIS 默认**（2027-01-01 M5 复测）：本机无开始菜单快捷方式、C:\Program Files\Knowl Pad 为空；target/release/bundle 下 NSIS/MSI 为 2026-11-29 旧构建；ExtractAssociatedIcon(setup.exe) 为 NSIS 默认图标而非产品图标；当前产品 exe 嵌入图标为新图标，ICO 含 16/24/32/48/64/256。 | 11.1 通过（exe/窗口图标）；11.2 记未完整核验；不能以旧安装包替代当前构建。 | **✅ 已关闭（2027-01-01，M5 收口 hotfix，D3 / D-83 / D-85；PR #201，main `b06a0f4`）**：用当前代码重建 NSIS `AD6CAFA3…`/6,969,891B、MSI `9161AE87…`/8,458,240B；配置 `bundle.windows.nsis.installerIcon`/`uninstallerIcon`=`icons/icon.ico` 并新增 `scripts/verify-installer-shortcut.mjs`（+ `scripts/lib/installer-verify-*`）验收脚本。真机安装验收（`perf/m5-hotfix-11-2-installer-2027-01-01.json`，`acceptance11_2=pass`、23 步全 pass）：setup.exe 图标=产品图标（像素 `a9ea738a…`，非旧 NSIS 默认 `ff7116…`）；NSIS 安装版 exe 与开始菜单快捷方式目标=期望 NSS 载荷 `BCD35B3E…`、快捷方式 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Knowl Pad.lnk`、图标与产品一致；uninstaller 图标生效；启动窗口 pass；卸载清理无残留；MSI 安装/快捷方式 ProductIcon/卸载注册项/清理通过（安装版=期望 MSI 载荷 `007CA1D6…`；MSI 文件本身为 Windows Installer 默认文件图标=已知说明）。Tauri v2.11.5 对安装版 exe 写入 bundle-type 标记（与产品 exe 仅 3 字节 `UNK→NSS/MSI`）；attempt1 验收脚本未识别该打标而失败（归档 `…-attempt1-bundle-type-patch.json`），判据已修正为期望载荷全字节校验（不放宽）。真实配置已恢复原样。 |

> `DEBT-07` 是本文档编写过程中发现的 **PRD 缺项**，已在此显式登记。它必须在 M3 开始前补入 PRD，否则别名匹配（MD-WL-02、AC-EDITOR-04）无法实现。

### 13.3 已知妥协清单

| 妥协 | 内容 | 理由 |
| --- | --- | --- |
| `synchronous = NORMAL` | 系统断电时可能丢失最后一批未 checkpoint 的**索引**事务 | 索引可重建，性能收益远大于风险。**笔记内容**的安全性由 §6.3 的 fsync 独立保证，不依赖此设置 |
| `style-src 'unsafe-inline'` | CSS 注入的理论风险 | Vue/Tailwind 运行时必需；`script-src` 无 inline 已阻断主要 XSS 路径（DEBT-02） |
| `linkify: false` | 纯 URL 文本不自动转为链接 | 减少 DoS 面（SEC-03）；用户可显式写 `[[...]]` 或 `[](url)` |
| `typographer: false` | 不自动转换引号为排版引号 | 减少 DoS 面；且自动改写用户输入的字符违背"所见即所存" |
| 非 HMM 分词 | 无法识别词典外的新词 | 确定性优先——索引必须可重建且逐次一致（AC-REL-03） |
| 文件名统一取三平台最严格并集 | Linux 用户无法创建 `a:b.md` | 保证 Vault 跨平台可迁移（NFR-PLAT-04），这是本地优先产品的核心价值 |
| 无增量更新 | PATCH 版本也需下载完整安装包 | Tauri updater 不支持差分（D-01）；自研成本高，收益有限 |
| 无崩溃自动上报 | 用户遇到崩溃需手动反馈日志 | 零遥测承诺（SEC-16）优先于问题排查便利 |
| 全局库保留文件可能被 WAL/打开尝试扩写（G3 已知限制） | 全局库损坏重建时保留的 `global.db.corrupt-*` 在存在有效 WAL 侧车时，SQLite 打开尝试可能把文件扩写（实例：19B 垃圾 → 36,864B），**文件头仍为垃圾**、`global.db` 已新建为 `SQLite format 3`、Vault 列表为空；不保证「原文件逐字节原样保留」 | **D5 / D-83 裁定：记为已知限制，不做打开前校验大改**；G1/G3 判据不受影响（保留文件头为垃圾 + 新库正确 + 空列表）；2027-01-01 hotfix 复测已按 KNOWN 记录（`perf/m5-hotfix-retest-2027-01-01.json` G3 观察） |

### 13.4 AGENTS.md 的定位

为避免历史文档中出现的「技术栈信息在三处维护导致分叉」问题，明确三层文档的职责边界：

| 文档 | 职责 | 禁止内容 |
| --- | --- | --- |
| **PRD** | 需求真相源：功能、数据模型、接口契约、验收标准、非功能指标 | 实现细节（具体代码、库的内部用法） |
| **本文档（技术方案）** | 实现真相源：架构、算法、配置、CI/CD、勘误 | 需求定义（若与 PRD 冲突以 PRD 为准） |
| **AGENTS.md** | AI 编程工具的**索引与红线**：指向 PRD 与技术方案的具体章节；列出红线（R-01~R-17）、关键命令、禁止事项 | **禁止**复制粘贴技术栈版本号、模块清单、接口清单——只做指针引用，避免第二处维护点 |

---

## 附录 A：配置清单汇总

| 文件 | 章节 | 状态 |
| --- | --- | --- |
| `package.json` | §3.6 | ✅ 可直接使用（测试/lint 工具版本以 `^` 约束，M0 锁定） |
| `tsconfig.json` | §3.3.2 | ✅ 可直接使用 |
| `vite.config.ts` | §3.4.4 | ✅ **M0 已校准**：`minify: 'oxc'` 合法（且是默认值）；`advancedChunks` 已废弃 → 改用 `codeSplitting`；实测构建通过 |
| `Cargo.toml` | §3.5.4 | ✅ **M0 实测可编译**：`cargo check` 在 rustc 1.98.1 与 **1.90.0** 下均通过（含 `rusqlite` bundled、`jieba-rs`、`image`、`r2d2_sqlite`） |
| `rust-toolchain.toml` | §9.4.2 | ✅ 位于**仓库根**，`1.90.0`（由 tauri 2.12 家族的实际 MSRV 决定，见 `DEBT-08`） |
| `.nvmrc` | §11.7.1 | ✅ `24.19.0` |
| `.gitignore` | §11.7.2 | ✅ 可直接使用 |
| `.npmrc` | §11.7.3 | ✅ 可直接使用（锁定 pnpm 严格模式与 registry） |
| `.prettierrc.json` | §11.7.4 | ✅ 可直接使用 |
| `eslint.config.js` | §11.7.5 | ✅ 可直接使用（flat config，ESLint 9） |
| `vitest.config.ts` | §11.7.6 | ✅ 可直接使用 |
| `scripts/check-naming.sh` | §11.7.8 | ✅ **M0 实测通过**（正例/反例/缺失扫描路径三种情况）。已修复「扫描路径缺失时静默通过」缺陷；**需预装 ripgrep**（guard 会以退出码 2 硬失败） |
| `scripts/check-path-encapsulation.sh` | §11.7.8 | ✅ **M0 实测通过**（正确放行 `src/core/ipc/**`，正确拦截绝对路径/`../`/裸 `invoke`） |
| `tauri.conf.json`（security 节） | §9.1.2 | ✅ 可直接使用 |
| `tauri.conf.json`（bundle 节） | §10.4 | ⚠️ Ubuntu 22.04 三个包名已核实存在；**Debian 12 / Fedora 仍需核实** |
| `tauri.conf.json`（updater 节） | §11.5 | ⚠️ 生成命令已实测可用（`pnpm tauri signer generate`）；`pubkey` 仍需正式密钥产出后填入 |
| `capabilities/default.json` | §9.1.1 | ✅ 可直接使用 |
| ~~`.releaserc.json`~~ | §11.5 | ⛔ **已删除**：插件依赖未安装（不可执行）+ 含 R-16 违规包；发布改由 `.github/workflows/release.yml` 与 `scripts/publish-gitee-release.mjs` 承担 |
| `.gitee/workflows/knowlpad.yml` | §11.4 | ⛔ **已废弃（2026-09-25）**：M0 确认 Gitee Go 变量/模型不兼容；实际 CI 为 `.github/workflows/`（经 `actionlint` 校验），本文件不再存在（`DEBT-06` 已关闭） |

**图例**：✅ 可直接使用 ｜ ⚠️ 需核实局部项 ｜ ⛔ 含占位，核实前不可用

## 附录 B：性能基准实现

PRD §6.1.2 定义 16 项指标（`NFR-PERF-01`~`16`），基准数据集见 PRD §6.1.1（标准库 3000 篇 / 大库 20000 篇 / 压力库 100000 篇）。本节给出**全部 16 项**的测量方法——每项指标都必须可自动化测量，否则无法纳入 CI 门禁。

| 指标 | 测量方式 | 工具 / 埋点位置 |
| --- | --- | --- |
| `NFR-PERF-01` 冷启动 | 进程 spawn → 首帧可交互的时间戳差 | `tauri-driver` + 前端埋点 |
| `NFR-PERF-02` 打开 Vault | `vault_open` 调用 → 文件树首次渲染完成 | 前端埋点（`onMounted` 后 `requestAnimationFrame`） |
| `NFR-PERF-03` 全量索引 | `kp://index/completed` 事件的 `duration_ms` | Rust 侧计时（`Instant`） |
| `NFR-PERF-04` 搜索响应 | 输入停顿（debounce 结束）→ 结果 DOM 呈现 | 后端下界：`perf_d25_tests::d25_nfr_perf_04_search`（release；scope=backend）；端到端：`scripts/perf-nfr04-search-e2e.mjs`（CDP 真机 UI，debug 诊断已实测；release 正式判定 M9，D-75） |
| `NFR-PERF-05` 快速打开 | 按下 `Ctrl+O` → 候选列表首屏渲染完成；**= 后端 `search_quick_open` 耗时 + 前端首屏渲染** | **分两段记录**：① Rust 侧 `Instant` 计后端 `search_quick_open`（索引查询 + 模糊打分）② 前端 `performance.mark` 计候选列表首屏渲染；判定取两段**合计**（PRD FR-SEARCH-40：匹配归后端，fuse.js 仅用于命令面板） |
| `NFR-PERF-06` 打开笔记 | 点击文件树节点 → CodeMirror 可接受输入 | 前端埋点（编辑器 `focus` 事件） |
| `NFR-PERF-07` 输入延迟 | 按键 `keydown` → 对应字符渲染的 `requestAnimationFrame` 回调 | 前端埋点（连续 100 次取 **P95**） |
| `NFR-PERF-08` 反向链接面板 | 切换笔记 → 反链面板列表渲染完成（500 条夹具） | 前端埋点；SQL 侧另记 `idx_link_dst` 查询耗时 |
| `NFR-PERF-09` 单文件保存 | `note_write` 调用 → fsync 返回（Rust 侧） | Rust `Instant` 包裹 `write + sync_all` |
| `NFR-PERF-10` 增量索引 | 单文件变更入队 → 索引写入完成 | Rust 侧队列打点（取 P95） |
| `NFR-PERF-11` 外部变更反映 | 外部写入/新增文件（测试脚本）→ 前端收到 `kp://fs/modified` / `kp://fs/created` 并刷新 | 端到端：脚本写文件 + 前端埋点 |
| `NFR-PERF-12` 图谱渲染 | 打开全局图谱 → cytoscape `layoutstop` 事件 | 前端埋点；大库/压力库下改为验证**默认降级提示已触发**（FR-GRAPH-09；D-67/D-73） |
| `NFR-PERF-13` 内存 | 常驻内存（打开 5 篇笔记后的稳态值） | Windows `GetProcessMemoryInfo` / macOS `task_info` / Linux `/proc/self/status`，Rust 侧采样 |
| `NFR-PERF-14` 空闲 CPU | 无操作 30s 后的进程 CPU 时间增量 ÷ 墙钟时间 | 同上（取两次采样的 `utime+stime` 差值） |
| `NFR-PERF-15` 滚动帧率 | 文件树 10 万节点匀速滚动时的帧计数 ÷ 时间窗口 | 前端 `requestAnimationFrame` 计数 |
| `NFR-PERF-16` 重命名+改写 | `file_rename` 调用 → 改写事务提交完成（300 处引用夹具） | Rust `Instant`；另记预览阶段与执行阶段各自耗时 |

> **2026-12-30 P1-05 回写（D-75）**：`NFR-PERF-04` 后端下界（release 同档 standard 6ms / large 62ms / stress 108ms；scope=backend，不含 IPC/前端）仍成立；2026-12-30 新增 CDP 端到端脚本并 debug 诊断：standard 3000 篇 wide P50 58.3ms / P95 64.9ms / max 111.3ms（n=30），narrow P50 14.8ms / P95 16.6ms；按 D-49 debug 不作判定，**正式 release 端到端判定→M9**（standard P95<100ms / large<200ms / stress<500ms，记录 exe/commit/dirty/时间/机器 provenance）。
>
> **2026-12-30 P1-05 回写（NFR-PERF-12，D-75）**：现有 cold30（P95=935.1ms，2026-12-18）及同批 16 份 M6 graph 证据无 exe/hash/commit/dirty/machine provenance，无法追溯至最终构建；作为历史同机测量保留，不回溯补写，M6 结论不改写。测量脚本已补 provenance（`scripts/lib/measurement-provenance.mjs` 等；debug 实测 exe sha256 `EFAE2928…`、commit `06d0a69`、dirty）；**正式判定→M9**（基准/同档机 release 测量构建 + provenance），图谱后 RSS 同进程观察可 **M8** 先做。

**测量纪律**：

1. **统计口径**：延迟类指标（04/05/06/07/08/09/10）取 **P95** 而非平均值——平均值会掩盖卡顿长尾，而用户感知的是最差体验。每项**连续采样 ≥ 30 次**（07 项 ≥ 100 次）。
2. **预热**：所有测量前需完成一次预热运行并丢弃其结果，避免 JIT/缓存冷启动污染数据。
3. **基准数据集生成器**：三档夹具由 `scripts/gen-fixture-vault.mjs` 确定性生成（固定随机种子），保证每次运行的库结构完全一致，否则指标不可比。
4. **回归判定**：结果写入 `.perf-result.json`，与仓库中的 `.perf-baseline.json` 比对；**任一指标超出绝对预算、或相对基线回退 > 2× 则 CI 失败**（PERF-08、门禁 10、勘误 D-15）。基线文件在每次有意优化后由维护者更新并提交。
   **基线带 `pipeline` 口径标记与「环境维度」**（2026-10-21 / DEBT-31：格式 v3，`envs` 下每环境一份；`pipeline` 为 `production`）：
   当前环境按 `KP_PERF_ENV` → `CI`（固定 `ci-ubuntu-2vcpu`）→ `local-<os>-<os.cpus().length>c`（本机实测 **`local-win-16c`**）解析；
   **当前环境没有基线就硬失败（exit 2）并打印建立方式，绝不回退到别的环境的数字** —— 绝对耗时跨机器不可比。
   口径不一致时 `scripts/run-perf.mjs` 也直接拒绝比较（exit 2），
   必须用 `pnpm test:perf -- --update-baseline` 重建 —— 旧口径（自建 `new MarkdownIt({html:false})`，不含 DOMPurify 等）与生产管线不可比
   （实测差 **21–24×**，见 §13.2 DEBT-31）。**负对照**（每次改门禁都必须做一次）：往渲染路径注入可控延时后门禁必须变红（`+150ms` ⇒ 小文档
   `+142.8%` 触发 2× 规则；`+900ms` ⇒ 门禁夹具 `+120.2%`、小文档超预算），移除后必须恢复绿 —— 本次两次真实输出记录在 DEBT-31 行。
5. **环境隔离**：CI 中运行性能测试的机器负载不可控，故 CI **只做回退比对**，绝对值达标判定（PRD §6.1.1 的基准环境）在发布前于专用机器上人工执行（§11.6 检查项 5）。
6. **如何建立某个环境的基线（人工，三步；DEBT-31 / #160 后续）**：
   ① 在该环境上跑门禁 —— CI 会把本次测量作为 artifact **`perf-baseline`** 上传（`artifacts/perf-baseline.json`，
   内容是 `baseline.envs[<环境名>]` 这一块；`if: always()`，门禁红也拿得到）；
   ② 下载 artifact，把 `baseline.envs` 下的这一块贴进仓库 `.perf-baseline.json` 的 `envs`；
   ③ 作为**提交**入库，之后该环境复跑即按它判定（缺环境基线时门禁 exit 2，不会拿别的环境顶替）。
   **门禁里没有任何自动更新基线的路径**：`--emit-baseline` 是**只读**产出（绝不写 `.perf-baseline.json`），
   CI 也**不**调用 `--update-baseline`（该开关只在本地手动跑）；两个开关同时给会 exit 2。

## 附录 C：风险登记册（技术视角）

PRD §10.1 已列 10 项产品/技术风险。此处补充**纯实现层面**的风险：

| ID | 风险 | 缓解 |
| --- | --- | --- |
| `TR-01` | ~~`tauri-specta` 与 Tauri 2.11 / TS 6 不兼容，契约自动生成方案落空~~ ✅ **已关闭（2026-09-25）**：稳定版 `1.0.2` 依赖 `tauri ^1.2.4`（Tauri 1.x）；支持 Tauri 2 的 `2.0.0-rc.25` 为预发布，违反禁用预发布纪律。M0 决策采用「手写 `commands.ts` + CI 契约校验（门禁 17）」，待 2.x 正式版再评估 | — |
| `TR-02` | ~~`serde_yaml` 已归档，替代方案的维护状态未知~~ ✅ **已解决（2026-09-19）**：核实确认 `serde_yaml` 与社区接续版 `serde_yml` **均已废弃**，`yaml-rust2 0.13.0` 为当前唯一活跃维护的纯 Rust YAML 解析器 | 选型已锁定 `yaml-rust2`（§3.5.2）。若后续需要 serde `Deserialize` 派生能力，改评估 `noyalib`；自研 frontmatter 子集解析器（约 300 行）保留为最终备选 |
| `TR-03` | SQLite FTS5 在 `rusqlite` 的 `bundled` feature 下是否默认启用需确认 | M1 验证 `PRAGMA compile_options` 含 `ENABLE_FTS5`；若未启用需在 `bundled` 基础上加编译特性 |
| `TR-04` | Windows 上 `mmap_size` PRAGMA 的实际效果与稳定性未知 | M1 在 Windows 上实测；异常则 Windows 平台单独设 `mmap_size = 0` |
| `TR-05` | `walkdir` 遍历 10 万文件时若遇到深层嵌套或符号链接循环可能卡死 | 设置 `max_depth`（默认 64）、`follow_links(false)`、`skip_cycles` |
| `TR-06` | CodeMirror 6 的 Markdown 语法定义与本项目扩展语法（wikilink/tag/block-id）的集成复杂度被低估 | M8 前做技术预研 spike；若不可行则 Live Preview 降级为「分屏预览」发布（对应 PRD OPEN-03） |
| `TR-09` | **阅读态高亮的语言覆盖不足**：`@lezer/*` 仅约 14 种语言，`@lezer/sql`、`@lezer/bash` 确认不存在；`legacy-modes` 的约 100 种语言能否接入 `highlightCode()` **未验证**（StreamParser 与 LRParser 接口不同） | M8 最小 spike 验证；不可行则按 `DEBT-09` 的两个选项做产品决策。**同时**：`highlightCode()` 为同步函数，超大代码块需 `HL-07` 的行数守卫，阈值经实测标定 |
| `TR-07` | `notify` 的 `RecommendedWatcher` 在 Linux 上默认用 inotify，但某些文件系统（如 NFS、部分 FUSE）不支持 | 检测失败后降级轮询模式（§5.4） |
| `TR-08` | 索引期间用户同时编辑文件，导致解析结果与磁盘内容不一致 | 索引写入前用 `mtime` 二次校验，不一致则重新入队（§5.3.4 的增量机制天然覆盖） |
| `TR-10` | 路径校验的 TOCTOU 竞态：`canonicalize` 通过后、实际读写前符号链接可能被替换 | 以已打开句柄 / canonical 父目录 + 末段操作；POSIX 用 `O_NOFOLLOW`、Windows 用 reparse-point 语义；残留风险登记在册（§6.2） |

---

## 附录 D：M0 核实结果（2026-09-25）

本节记录 M0 阶段**在真实环境中执行**的核实项与结论。执行环境：Windows + Node v24.19.0 + pnpm 12.4.2 + rustc 1.98.1（x86_64-pc-windows-msvc，VS 18 Community / MSVC 14.51 / Windows SDK 10.0.26100）+ ripgrep 15.2.0。

### D.1 结论总览

| 核实项 | 方法 | 结论 |
| --- | --- | --- |
| 前端依赖可安装 | pnpm install（官方 registry） | ✅ 全部解析成功；vite→8.3.1、typescript→6.0.3、vue-tsc→3.3.11、@types/node→24.13.6 |
| Vite 8 配置键 | 生成最小 Vue 工程并 vite build | ✅ minify 取值 oxc 合法（且是默认值）；build.rolldownOptions.output.advancedChunks **已废弃并告警** → 应改 codeSplitting（结构相同，实测均正确产出 vendor chunk） |
| TS 6 + vue-tsc 类型检查 | vue-tsc --noEmit（§3.3.2 的 tsconfig） | ✅ 通过 |
| const enum 回归（RISK-01 #1） | 构造带别名成员的字符串 const enum 并构建 | ✅ **未复现**：成员被正确内联（var c=s("ok")），无反转映射。仍保留 ESLint 禁用规则作为廉价护栏 |
| writeBundle 产物遗漏（RISK-01 #2） | 连续 3 次生产构建 + 产物清单比对 + 引用完整性校验 | ✅ 三次产物清单完全一致；index.html 引用的 chunk 全部存在 |
| Rust 依赖可编译 | cargo check（rustc 1.98.1） | ✅ 33 个 crate 全部通过（含 rusqlite bundled、jieba-rs、image、r2d2_sqlite） |
| MSRV 1.90（DEBT-08） | rustup toolchain install 1.90.0 + cargo +1.90.0 check | ✅ **通过**，1.90 足以编译当前依赖集 |
| Tauri 及插件可编译 | cargo check（tauri 2.12.0 + updater/dialog/shell/opener/process） | ✅ 通过 |
| 依赖安全审计（门禁 7） | cargo install cargo-audit + cargo audit --json | ✅ **0 vulnerabilities / 0 warnings**（182 个依赖） |
| Lockfile 门禁（门禁 8） | pnpm install --frozen-lockfile / --dry-run / --lockfile-only | ✅ 三者均可用；**--dry-run 受 pnpm 12.4.2 支持**，故恢复为最初写法 |
| updater 密钥生成 | pnpm tauri signer generate | ✅ 成功生成密钥对；签名环境变量为 TAURI_SIGNING_PRIVATE_KEY(_PATH) + _PASSWORD |
| Linux 包名 | packages.ubuntu.com（jammy） | ✅ libwebkit2gtk-4.1-0、libgtk-3-0、libayatana-appindicator3-1 均存在；Debian/Fedora 待核 |
| 门禁脚本 | 构造正例/反例/缺目录三种树运行 | ✅ 修正后可正确拦截违规、正确豁免 AGENTS.md 与 src/core/ipc/**；**发现并修复**缺目录时静默通过的缺陷 |
| 完整脚手架与门禁 | 搭建 Vue3+TS6+Vite8+Pinia+Router 前端、Tauri 2 薄壳、独立 `kp-domain` crate，跑本地门禁（当时 16 项，门禁 17 契约校验随后补入） | ✅ **16/16 全部通过**；`kp-domain` 行覆盖率 **94.70%**（阈值 85%）；IPC 契约一致（详见 D.4） |
| 脚手架迁移与 CI 落地 | 把 `m0-verify/` 迁移到仓库根，并用 `actionlint` 校验工作流 | ✅ 迁移后根目录 **16/16 再次全通过**；`actionlint` 通过（并据此修掉失效的 `macos-13` 标签） |
| Gitee 发布联调 | 对公开仓库实测读路径，并给脚本加 `--verify` | ✅ 端点可达（`releases` / `tags/{tag}` / `attach_files` 均 200）；`--verify` 实测退出码 0（已存在）与 2（尚无） |
| 三平台窗口冒烟 | 新增 `KP_SMOKE=1` 模式 + GitHub Actions 三平台矩阵 | ✅ Windows 本机实测通过；Linux（Xvfb）/ macOS 由 `platform-smoke.yml` 在 runner 上执行，工作流已过 `actionlint` |

### D.2 M0 发现并已修正的问题

| # | 问题 | 证据 | 处置 |
| --- | --- | --- | --- |
| M0-1 | Vite 8.3 中 advancedChunks 已废弃 | 构建输出 WARN advancedChunks option is deprecated, please use codeSplitting instead | 全文改用 codeSplitting（§3.4.4、§7.5） |
| M0-2 | crate 名写成 r2d2-sqlite，Cargo 解析失败；且版本 0.25.0 依赖的是 rusqlite ^0.32 | cargo 报 no matching package named r2d2-sqlite found；crates.io 依赖元数据 | 改为 r2d2_sqlite = "0.35.0"（依赖 rusqlite ^0.40），并实测编译通过 |
| M0-3 | sha2 0.11 的 finalize() 不再实现 LowerHex | 编译错误 E0277 | 在 major bump 复核条目中补充手动 hex 编码说明 |
| M0-4 | 门禁脚本在任一扫描目录缺失时静默通过 | 移除 tests/ 后 rg 退出码为 2，脚本仍输出通过并 exit 0 | 两个脚本改为「只扫描存在的目录 + rg 退出码 ≥2 立即失败」 |
| M0-5 | Gitee Go 变量语法与流水线模型不兼容 | 官方帮助中心：系统变量为 GITEE_*，引用 {GITEE_xxx} | CI 章节标注阻断，DEBT-06 保持打开 |
| M0-6 | semantic-release-gitee 自 2022-02 起停更 | npm registry 的 time 字段（created 2022-02-10 / modified 2022-05-17） | 升级为红线 R-16 阻断项，必须替换 |
| M0-7 | 版本号小幅漂移 | crates.io / npm registry | thiserror 2.0.20→2.0.21、tokio-util 0.7.15→0.7.19、tempfile 3.14.0→3.27.0、pnpm 12.4.1→12.4.2 |
| M0-8 | jieba-rs 0.11.0 没有 hmm cargo feature | crates.io features 列表（default/default-dict/textrank/tfidf） | HMM 只能通过 cut(text, false) 关闭；修正 PRD 表述 |
| M0-9 | §9.2 的内联路径封装检查片段用 &&/|| 串联，grep 报错时也输出「通过」 | 在缺目录的树上实测输出通过 | 该片段仅作示意；真正的门禁以 §11.7.8 的脚本为准（CI 已如此调用） |
| M0-10 | **pnpm 12 不再读 package.json 的 `pnpm` 字段，且默认忽略依赖构建脚本** | `pnpm install` 报 `ERR_PNPM_IGNORED_BUILDS`；提示 "The pnpm field in package.json is no longer read" | 新增 `pnpm-workspace.yaml`，用 `allowBuilds: { esbuild: true }` + `strictDepBuilds: false`；已写入 §11.7.3/§11.7.3b |
| M0-11 | **Windows Smart App Control 阻断 cargo 产物执行**（首次执行时） | `cargo check/test` 报 `os error 4551 应用程序控制策略已阻止此文件`；`VerifiedAndReputablePolicyState=1`；同一二进制复制到别处仍被阻断（按文件信誉判定） | **重试后自行解除**：同机再次执行时 clippy/test/build/覆盖率全部正常，判定为 SAC 的瞬时按文件信誉阻断，非代码缺陷。CI 侧不受影响 |
| M0-12 | **性能基准用单次 P50，在繁忙机器上抖动达 35%** | 同机连续 3 次 P50 = 6.29 / 8.23 / 8.49 ms，产生假回退 | 改为 **min(批次中位数)**（7 批 × 20 次渲染取最小中位数）并重设基线：机器噪声只会抬高测量值，最小值最接近真实开销。已更新 §11.4/附录 B 的判定口径 |
| M0-13 | **发布矩阵里的 `macos-13` runner 标签已不可用** | `actionlint` 报 `label "macos-13" is unknown`（可用 Intel 标签为 `macos-15-intel`、`macos-26-intel` 等） | 改为 `macos-15-intel`；并把 `actionlint` 纳入 CI 步骤，防止再次引入失效标签 |
| M0-14 | **Gitee 对不存在的 tag 返回 `HTTP 200 + body "null"` 而非 404** | 实测 `GET /releases/tags/<不存在的 tag>` → 200、body 长度 4（`null`） | 发布脚本按「尚未创建」处理（`--verify` 退出码 2）；已写入联调手册 |
| M0-15 | **三平台窗口启动此前只能在 Windows 人工验证** | CI 里跑 GUI 需要窗口服务器：Linux 无 X11、Windows/macOS runner 会话可用性不确定 | 给应用加 `KP_SMOKE=1` 冒烟模式（窗口出现即断言并退出），新增 `platform-smoke.yml` 三平台矩阵（Linux 用 `xvfb-run` + `WEBKIT_DISABLE_COMPOSITING_MODE`）。本机实测：`KP_SMOKE_OK window=main visible=true`，exit 0 |

### D.2.1 测试/验收用的环境变量（与生产行为的关系）

| 变量 | 读取位置 | 生效条件 | 用途 | release 行为 |
| --- | --- | --- | --- | --- |
| `KP_SMOKE` | `src-tauri/src/main.rs` | 任意构建 | 窗口冒烟：窗口出现即打印 `KP_SMOKE_OK` 并退出（§11.4 的 platform-smoke 用） | 同样生效（CI 冒烟依赖它） |
| `KP_CONFIG_DIR` | `src-tauri/src/app_paths.rs`（`resolve_config_dir`） | **仅调试构建**（`cfg!(debug_assertions)`） | 把配置目录（`global.db` / 日志）指到 `%TEMP%` 下的隔离目录，供 `scripts/perf-d25-lifecycle.mjs` 做 NFR-PERF-13/14 的进程级采样（D-25 ④⑤） | **被忽略**：`cfg!(debug_assertions)` 在 release 下为 false，分支被编译期折叠，变量设置也不读；一律用系统默认配置目录 |

> 为什么必须 debug-only：这个开关会把 `global.db` 指到任意目录。让它只活在调试构建里，是为了**不可能**把用户的生产数据指丢、也不可能被用来绕过真实配置目录的迁移逻辑；它的唯一正当用途是测试隔离。

### D.3 M0 未完成 / 待决策项（不得带占位进入 M1）

| # | 事项 | 状态 |
| --- | --- | --- |
| 1 | Gitee Go 流水线重写（或迁移 GitHub Actions） | ✅ **已完成迁移**：CI 落在 `.github/workflows/`，经 `actionlint` 校验通过；`.gitee/README.md` 说明缘由与回退路径（`DEBT-06` 关闭） |
| 2 | semantic-release-gitee 替代方案落地 | ✅ **已完成**：`scripts/publish-gitee-release.mjs`（Gitee OpenAPI v5），支持 `--verify` / `--dry-run` / 幂等复用；读路径端点已实测 |
| 3 | Debian 12 / Fedora 的包名 | ✅ **已核实**：Debian 12 bookworm 三个运行库均存在；Fedora 构建期包名见 §10.4 |
| 4 | macOS / Linux 上的空窗口启动（三平台验收） | ✅ **已可自动化**：新增 `.github/workflows/platform-smoke.yml`，三平台矩阵构建后以 `KP_SMOKE=1` 启动并断言输出 `KP_SMOKE_OK`（Linux 走 Xvfb，macOS/Windows 用 runner 自带会话）。Windows 本机已实测通过。⚠️ §6.4.1 中依赖人工观察的条目（高 DPI、Gatekeeper 提示、系统文件管理器行为、安装/卸载）仍需人工执行 |
| 5 | 开发工具链大版本落后 | ✅ **决策已出**：M0 保持已测通的声明范围，升级收拢为 M1 的独立分组任务，逐项清单与执行约定见 `docs/history/依赖升级决策.md` |
| 6 | 完整脚手架与门禁端到端跑通 | ✅ **已完成并迁移到仓库根**：16/16 门禁在根目录再次全通过，IPC 契约一致 |

### D.4 完整脚手架与门禁落地结果（仓库根目录）

脚手架结构（已可运行）：

```
knowl-pad/（仓库根）
├── src/                      Vue3 + TS6 前端（app / core / features / shared 分层）
│   ├── core/ipc/             invoke 类型安全封装（FE-04、ESLint 例外点）
│   ├── core/markdown/        DOMPurify 净化管线 + 启动自检
│   ├── core/utils/           toHex / clamp / formatBytes（覆盖 ≥90%）
│   └── features/vault/       Pinia store + 组件
├── crates/kp-domain/         Rust 领域层（无 Tauri 依赖，可独立单测与覆盖率）
│   ├── src/path_guard.rs     七步路径校验（SEC-02）
│   ├── src/note_io.rs        原子写入 / 冲突检测 / 临时文件清理（NFR-REL-01）
│   └── tests/reliability.rs  并发读取一致性（AC-REL-01 本地等价物）
├── src-tauri/                Tauri 2 薄壳：commands / state / error_wrapper / capabilities
├── scripts/                  门禁与发布脚本（run-gates / verify-* / publish-gitee-release / bump-version）
├── tests/                    unit / security / perf 测试集
├── .github/workflows/        ci.yml（13 门禁）+ release.yml（构建+GitHub Release+Gitee 同步）
└── pnpm-workspace.yaml       pnpm 12 设置（allowBuilds 白名单）
```

本地门禁执行结果（`node scripts/run-gates.mjs`）：

| 门禁 | 结果 | 说明 |
| --- | --- | --- |
| 1 类型检查 | ✅ | `vue-tsc --noEmit` + 测试工程 |
| 2 前端 Lint | ✅ | `eslint . --max-warnings 0`（0 error / 0 warning） |
| 3 前端构建 + 完整性 | ✅ | Vite 8.3 `codeSplitting` + chunk 引用校验 |
| 4 Rust clippy | ✅ | `cargo clippy --workspace --all-targets -- -D warnings`，0 warning |
| 5 Rust fmt | ✅ | `cargo fmt --all --check` |
| 6 Rust 测试 | ✅ | 30 个用例通过（kp-domain 单测 25 + 可靠性 2 + bin 3） |
| 7 Rust 覆盖率 | ✅ | `kp-domain` 行覆盖 **94.70%** / 函数 98.04%（阈值 85%） |
| 8 vitest 覆盖率 | ✅ | 全局 ≥80%，`core/utils` ≥90% |
| 9 依赖审计 | ✅ | `pnpm audit --audit-level=high` + `cargo audit`（0 漏洞） |
| 10 Lockfile | ✅ | `pnpm install --frozen-lockfile --dry-run` |
| 11 Rust 应用构建 | ✅ | `cargo build` 成功（tauri 2.12.0 + shell/opener/dialog/process） |
| 12 性能基准 | ✅ | 渲染 min(批次中位数) 在预算内且无 > 2× 回退 |
| 13 安全测试集 | ✅ | 10 条 XSS 探针 + 启动自检 + Capabilities/CSP 审计 |
| 14 可靠性测试集 | ✅ | 并发读取一致性 + 临时文件清理（2 用例），通过 |
| 15 命名一致性 | ✅ | 通过（含 AGENTS.md 豁免） |
| 16 路径封装检查 | ✅ | 通过 |

**结论（重试后）**：**16/16 全部通过**，报告为门禁生成物 `gate-report.json`（CI artifact，不入库；本地跑门禁会重新生成）。首次执行时 5 项 Rust 门禁被 Smart App Control 瞬时阻断（M0-11），重试后自行解除；期间一并修正了 clippy 死代码、crate 路径解析、Tauri 宏的 never-type-fallback 以及性能基准噪声（M0-12）等问题。
---

**文档结束**

> 本技术方案与《Knowl-Pad-PRD》v2.3 配套使用。PRD 定义「做什么」，本文档定义「怎么做」。
>
> **依赖版本核实状态（2026-09-19 核实 / 2026-09-20 更新管理策略）**：Rust 侧 19 个 crate + 7 个 Tauri 插件 + 5 个继承项、前端侧 4 个新增库，**已全部经 crates.io / npm 官方 API 核实，`TBD` 占位已清零**。`Cargo.toml`（§3.5.4）现可用于构建。
>
> **依赖管理策略（§3.6.1）**：声明层面用向后兼容范围（`package.json` 的 `^`/`~`、`Cargo.toml` 的 caret），安装层面由 `pnpm-lock.yaml` 与 `Cargo.lock` 锁定精确版本；两个 lockfile 均提交入库，CI 与生产一律用 `pnpm install --frozen-lockfile` 安装，升级依赖为显式动作且 lockfile 变更单独成 commit。
>
> **同期决策（2026-09-20）**：① `OPEN-02` 已决——jieba 词典全量内置，`DEBT-03` 关闭；② 暂不考虑打包体积，`[profile.release]` 的 `opt-level` 由 `"s"` 改为 `3`、`lto` 改为 `"fat"`（§3.5.4）；③ MVP 阶段代码高亮**无需单独配置**，`md-editor-v3` 已内置 highlight.js 集成（§3.2.4）。
>
> **同期决策（2026-09-21）**：① **Vite 确定采用 8.x、取消回退路径**（§3.4.3、PRD `OPEN-01` 关闭）——三项生产回归的规避手段升级为硬性门禁，其中「禁用 `const enum`」已落地为 ESLint 规则 `TSEnumDeclaration[const=true]`（§11.7.5，选择器写法已核实）；② **跟进上游更新**：vue 3.5.43、vue-router 5.3.1、dompurify 3.4.17、@tauri-apps/cli 2.11.5、@vue/devtools-api 8.2.1、@vitejs/plugin-vue 6.0.9、vue-tsc 3.3.11、tauri 2.11.6、tauri-plugin-updater 2.12.0（逐项见 §3.2、§3.5、§3.6.1）；③ **TypeScript 刻意停留 6.0.3**，不升 7.0.2（§3.2.1）；④ **`md-editor-v3` 刻意停留 `^6.5.6`**，不升 7.0.0（M8 即被替换，§3.2.4）；⑤ **M8 起代码高亮统一用 CodeMirror 6 / Lezer 原生方案**，不引入任何第三方高亮库——编辑态用 `syntaxHighlighting()`、阅读态用 `@lezer/highlight` 的 `highlightCode()`（已核实该 API 真实存在），详见 §3.2.4「代码高亮方案」与约束 `ED-06`、`HL-01`~`HL-06`。
>
> **CodeMirror 6 子包版本已锁定**（2026-09-21，§3.2.4）：`@codemirror/state` 6.7.5、`view` 6.43.12、`language` 6.12.4、`commands` 6.11.1、`search` 6.7.2、`autocomplete` 6.20.3、`lang-markdown` 6.5.2、`lang-javascript` 6.2.5；`@lezer/highlight` 1.2.3、`markdown` 1.7.2、`javascript` 1.5.5。**注意易错点**：`HighlightStyle` / `syntaxHighlighting` 属于 `@codemirror/language`，不在 `@lezer/highlight` 中。其余 `@lezer/<语言>` parser（python/css/html/json/xml 等）按实际支持的语言清单在 M8 前逐个核实后引入。
>
> **M0 核实结果（2026-09-25，完整记录见附录 D）**：④ updater 密钥生成命令与签名变量已实测通过；③ Vite 8 键名已实测校准（`minify` 的 `oxc` 取值合法、`advancedChunks` 废弃 → `codeSplitting`）；② Ubuntu 22.04 的三个 `deb.depends` 包名均已核实存在（Debian/Fedora 待核）；① **Gitee Go 变量语法已确认不兼容**（应为 `GITEE_*`/`{GITEE_xxx}`），流水线 YAML 必须重写（`DEBT-06`）。另新增两项阻断结论：**`semantic-release-gitee` 已停更逾 4 年，R-16 违规，必须替换**；**门禁脚本存在「扫描路径缺失即静默通过」缺陷，已修复**。
>
> **开发可用性修订（2026-09-25，v6.2）**：本版针对跨文档一致性、门禁可执行性与算法正确性做了系统修订，共 60+ 处，逐条留痕见 `docs/history/评审修订说明.md` 与本节 §12.1。要点：① 统一前端 IPC 封装路径为 `src/core/ipc/`（并修正 ESLint/脚本的排除项与 v-html 例外）；② `tsconfig` 去掉与 `rootDir` 互斥的测试 include 并新增 `tsconfig.test.json`；③ CI 补齐 `cargo-audit`/`cargo-llvm-cov`、修正门禁 8 命令、`pnpm dlx` 改为 `pnpm exec`、发布 assets 纳入 `Cargo.lock`；④ 修正 FTS5 contentless 表、`NOT` 运算符语法、附件 embed 裁决、重命名与链接改写的原子性、回收站与 `.knowlpad/` 可删除性的矛盾、重建期间旧索引可用性；⑤ 统一 Command 计数为 59、写操作 24，并同步架构图版本号。
>
> **M0 收尾修订（2026-09-29，v6.3）**：① 补实现并注册 Rust 命令 `vault_close`（修复 IPC 契约缺口），修正 `verify-ipc-contract.mjs` 对无泛型 `callVoid('...')` 的漏检；② 新增 **门禁 17：IPC 契约一致性（TS↔Rust）**，门禁总数 16→17（PRD §8.4 与 AGENTS.md 同步）；③ 评估 `tauri-specta` 后决定「手写 `commands.ts` + CI 契约校验」，关闭 `TR-01`（§8.3）；④ 关闭 `DEBT-06`（Gitee Go 已迁移 `.github/workflows/`）并回写 §11.4；⑤ 回写 §3.3/§3.5/§3.5.4 的 M0 核实结论与 `DEBT-08`（保持 MSRV 1.88）。完整记录见 §12.2 与 `docs/history/M0收尾修订说明.md`。
>
> 本文档相对 v5 的 16 项修正（D-01~D-16）已在 §12 完整留痕。v5 的依赖锁定矩阵与安全审计结论全部有效并被继承。
