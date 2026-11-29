---
description: "多 change 实现编排器：按依赖与文件冲突分波，波内并行实现（worktree 隔离）、波外串行收尾（合并→规则→归档）(Experimental)"
subagent: false
---

# opsx-apply-multi

批量实现**已规划好**的多个 OpenSpec change：波内并行派发 `apply-worker` 在独立 worktree 实现（C1），由编排器**串行**收尾——C2 合并 → 规则提取 → C3 归档。波间串行、子批间串行。

## §0 摘要锚

**本文件是编排器唯一指令。** worker 看不到本文件；其 prompt 由编排器**整段复制** §9 + §6 + §10 对应节生成。

**主干**：Step 0 自检 → 1 依赖/触碰分析 → 2 划波 + 一次确认 → 3 逐波（C1 并行 → 串行收尾）→ 4 收口校验 → 5 报告。
**状态机**：每个 change 先判 S1–S4（§2），之后只按状态名执行，不再回头判断。

**五次自问（每步结束）**：① 静默期调了 `question` 吗（硬停与闸门除外）？② 用了 §1 表外、且不属派生量的新变量吗？③ 这步在 §2 有格子吗？④ 改动落盘提交了吗？⑤ 引用的 ID 在本文存在吗？

**最易违反的 5 条**：跳过优先于豁免（§2）；收尾必须串行（B2）；未确认不得派发（Step 2.6）；H 优先于一切 A（§6）；只有 S1 可并行（B1）。

**路由**：能不能并行 → §2+B1｜该不该提问 → B4+3.3｜撞 H → §3 `STOP`｜自决是否合法 → §6｜变量从哪来 → §1｜怎么拼 worker prompt → §9+§6+§10｜提交带哪些路径 → §5｜回滚 → Step 5。

## §1 常量与状态变量

**常量**：`MAX_PARALLEL`=5（波内上限）｜`BASE_PORT`=3000、`PORT_STEP`=1（`PORT[ch] = BASE_PORT + 本波 0-based 序号 × PORT_STEP`）｜`FIX_LIMIT`=3（reviewer NEEDS_FIX 连续上限）｜`GATE_LIMIT`=2（波内校验连续不过上限）｜`BATCH_SHASH_LEN`=8｜`MIN_DEPTH`=2（子代理嵌套深度）。

**状态变量**（只能读写下表变量；未确定即未就绪，不得推进）

| 变量 | 何时定 | 消费方 |
|---|---|---|
| `ROOT` / `DECISIONS` | Step 0.1 | 全文（`DECISIONS` = `openspec/decisions.md`） |
| `BASE_BRANCH` | Step 0.3 | Step 1.4 / 3.3 / C2 |
| `BATCH_ID`（`<YYYYMMDD-HHMM>-<8位>`） | Step 0.2 | tag / decisions 键 / 报告 |
| `TASKS_PATH[ch]` | Step 0.2 | 3.1 / 3.3 / C1 / C2 |
| `WORKTREE_EXEMPT` | Step 0.4 | §2 判定 |
| `STATE[ch]`（S1–S4） | Step 0.5 | 全流程 |
| `MAX_PARALLEL` / `SILENT` / `GATE_ARCHIVE` | Step 0 前（flag）/ 2.6 | 3.2 / 3.3 / 3.4 |
| `PORT[ch]`（正整数） | Step 2.2 | C1 |
| `TAG_CONFLICT`（0/1） | Step 2.5 | 2.6 / 2.7 |
| `SESSION_ID[ch]` | Step 3.2 | 3.3 失败出口 |
| `AUTO_RULINGS[wave]` / `BLOCKED[wave]` | 3.3 起 | 4.3 / 4.4 / Step 5 |
| `FIX_ROUNDS[task]` / `GATE_ROUNDS[ch]` | 3.3（见 3.3「收敛上限」的维护规则） | 收敛上限 |

**派生量**（由命令输出或 worker 报告提供，只读、不参与状态判定）：`ALL_DONE`、`EXEMPT`、`HEAD_SHA`、`FILES_CHANGED`、`WHITELIST_OUT`、`PROCESS_EVENTS`、`REVIEW_ROUNDS`、`ARCHIVE_TARGET`、`BLOCKING_QUESTIONS`、`USER_RULING_CANDIDATES`、`DISPATCH(...)`、`STOP(...)`、`STOP_CONDITIONS`、`<旧BATCH_ID>`。

**硬约束**：后续提交/校验/记录一律使用 `TASKS_PATH` 与 `BATCH_ID`，**不得硬编码**。

## §2 状态判定（唯一的「情形 → 阶段」判定；Step 3/4 只引用状态名）

```
ALL_DONE = TASKS_PATH 全 [x] ；EXEMPT = change ∈ WORKTREE_EXEMPT
判定顺序（互斥，自上而下，先命中者胜）：
  ALL_DONE ∧ EXEMPT → S4 ｜ ALL_DONE → S2 ｜ EXEMPT → S3 ｜ 其余 → S1
```

| 状态 | 含义 | worktree | C1 | C2 | 规则提取 | C3 |
|---|---|---|---|---|---|---|
| `S1` | 常规有实施 | 编排器串行建 | 并行派发 | `merge --no-ff` | 执行 | 执行 |
| `S2` | 跳过实施 | 不建 | 不派发 | 有未合并分支才合并，否则 no-op | 跳过 | 执行 |
| `S3` | 豁免（共享主工作区） | 无 | 串行派发，主工作区提交 | no-op | 执行 | 执行 |
| `S4` | 跳过 + 豁免 | 不建 | 不派发 | 同 S2 | 跳过 | 执行 |

`S4` 的全部校验与复核一律按 `S2` 执行。

## §3 四条硬边界 + `STOP(Hx)`

**B1 只有 C1 可并行**，且仅限 `S1`；`S3`/`S4` 不得与其它 change 同波，同波内含多个时并行数按 1 计。

**B2 收尾必须串行**（C2 / 规则提取 / C3）。三者都写同一主工作区分支与共享资源（`openspec/specs/**`、`archive/**`、`AGENTS.md`、`docs/rules/**`、`DECISIONS`）。（理由：`index.lock` 是「立即失败」而非「排队」，子代理不跨响应持锁、无回收者、部分完成不可回滚。）

**B3 并发是优化、非前提**。harness 若把同一响应内的前台调用串行执行，本波退化为串行、仍合法。（理由：正确性不得押在未验证的「前台真并发」上。）

**B4 静默是默认**。Step 2.6 确认后不再调用 `question`（`--gate=archive` 闸门除外），按 A1–A9 自决并登记，仅命中 H1–H9 时停一次。

**`STOP(Hx)`（命名过程，全文唯一定义；3.3 / 3.4 / 4.3 只写 `→ STOP(H1)`）**

```
1 保留现场：不清理 worktree / 分支 / 暂存区
2 一次 question：`继续`（按答复处理） / `停止并保留现场`
3 选停止或关闭 → 停在收尾前，禁止发下一波，结束本轮
4 选继续 → 答复原文 upsert：change 级 → `## <change>` 节；波级 → `wave <k>.blocked`
    非 H1 → commit_if_changed "chore(decisions): record <change> ruling" -- <DECISIONS> 后继续
    H1    → 先处理冲突（解决并完成 merge commit，或 `git merge --abort`），再补提交；禁止 partial commit
```

## §4 输入、flag 与优先级

**输入**：`$ARGUMENTS` ＝ 一个或多个 change 名（kebab-case，逗号或空白分隔）。为空则 `openspec list --json` 列出活动 change，并用一次 `question` 确认集合。

**解析时机**：在 Step 0 之前，与 `$ARGUMENTS` 一并解析，落 `MAX_PARALLEL` / `SILENT` / `GATE_ARCHIVE`；Step 2.6 可被当场选择覆盖。

**flag 解析**：连前导空白整段移除；重复取最后一个；**只认精确形式，非法即报错停下，无静默回退**。

| flag | 语义 | 非法形态（报错停下） |
|---|---|---|
| `--max-parallel=<N>` | 波内上限，默认 5；`<N>` 为正整数 | `--max-parallel 5`、裸 `--max-parallel`、`=abc`、`=0` |
| `--interactive` | `SILENT=0`：恢复 3.3 / 4.3 的逐波确认 | — |
| `--gate=archive` | `GATE_ARCHIVE=1`（仅 `SILENT=1` 生效，默认 0）：每波第一个 C2 前确认一次 | `--gate archive`、`--gate=foo`、裸 `--gate` |

**优先级**（自上而下，命中即定）：① 移除已识别 flag 后仍残留 `--` 开头 token → 报错停下（避免误当 change 名）。② `--interactive` 与 `--gate=archive` 同时出现 → **前者优先**，强制 `GATE_ARCHIVE=0` 并记录。③ Step 2.6 的当场选择**覆盖**传入 flag：`SILENT` 以当场为准；`GATE_ARCHIVE` 仅在最终为静默且未被 `--interactive` 清零时保留；选逐波确认则 `GATE_ARCHIVE=0`。

## §5 统一提交约定（`commit_if_changed`）

```
commit_if_changed "<msg>" -- <path...>
  ≡ git -C <ROOT> add -- <path...>
  → git -C <ROOT> diff --cached --quiet -- <path...> 成立 → 记 skipped，不提交
  → 否则 git -C <ROOT> commit -m "<msg>" -- <path...>
```

- **禁不带 pathspec 的 `git add -A`**。例外仅三处：Step 0 的 baseline、C1 豁免者**无法枚举文件**时、**C1 在独立 worktree 内**（隔离，不会扫入他人改动）。限定路径的 `add -A -- <path>`（如 C3 归档目标）不属禁止形态。
- 对**不存在或空**的目录不得 `git add`（pathspec 报错，且可能静默丢内容）。
- `DECISIONS` 不存在则先创建，再走本约定。

## §6 授权清单（A1–A9 / H1–H9；本文唯一真源）

> **派发 worker 时，把本节全文原样附在 prompt 末尾**，并注明「不得另读文件」。

**纪律**：① **硬停优先**——H1–H9 优先于任何 A 规则，命中即停下、保留现场、不发下一波。② **必须登记**——每条 A 类自决写入该波 `AUTO_RULINGS`（规则 ID / 决定 / 理由 / 落点；落点 = 文件路径 / 提交 sha / 节名），不得静默通过；同一文件同时命中 A3/A4 → 按 **A3** 登记。③ **自决 ≠ 扩范围**——不得新增 capability、改交付形态、改冻结契约。④ **兜底**——无法归入 A1–A9 且不阻塞交付 → 取最保守的 agent 建议值，规则 ID 记 `FALLBACK`（备注「兜底」），适用于 no-op 判定、worktree/分支清理、已同步确认等无对应 A 项的操作；会改变交付形态或造成阻塞 → 按 H9。

| ID | 情形（可自决） | 默认动作 |
|---|---|---|
| A1 | P 级 / provisional 细节（文案、装饰参数、可选拆分粒度） | 采用 agent 建议值 |
| A2 | reviewer 的 Minor 发现 | 登记，不修 |
| A3 | 冻结命令在当前 runtime 失效（如 `node --test <目录>`） | 允许加独立垫片；禁止改 `scripts.test`/`type`/`engines`；登记白名单外文件 |
| A4 | 白名单外文件，或对既有共享基线文件（`.gitignore` / `package.json`）的只追加修改；且不改公开签名/契约 | 允许，单列登记 |
| A5 | 评审按 `tasks.md` 小节成批派发，每任务独立 verdict | 允许 |
| A6 | E2E 证据用 `Running N tests` + `N passed` + 退出码 0 | 接受 |
| A7 | 不改版本/产物的环境适配（镜像源、端口） | 允许并登记 |
| A8 | 本 change 自己的 spec sync（仅 C3；ADDED→新建；MODIFIED→标题命中、scenario 不丢、`validate --specs` 通过） | 允许（C1 禁止写 `openspec/specs/**`） |
| A9 | 端口：spec 固定端口优先（同波不得重复）；spec 未固定且分配端口被占用 | 按 spec 固定端口，或换 `BASE_PORT + 序号 × PORT_STEP` 的空闲端口并登记 |

**预授权写入**（不属 A/H 判定对象；`AUTO_RULINGS` 记规则 ID `CMD`）：`tasks.md` 复选框提交、`DECISIONS` 记录提交、规则提取（覆盖技能 Phase 5，写 `AGENTS.md` / `docs/rules/**`）。

| ID | 硬停情形（禁止自决） |
|---|---|
| H1 | 合并冲突；或合并后受影响测试失败 |
| H2 | tasks 未全 `[x]`；或 `openspec validate --strict` 失败 |
| H3 | 发现计划未覆盖的依赖环 / 文件重叠冲突 |
| H4 | E2E 无法真实执行或失败（任务保持 `[ ]`） |
| H5 | spec sync-blocked；MODIFIED 标题对不上；会丢 scenario；要改本 change 之外的 capability |
| H6 | 白名单外文件改变冻结接口/签名，或单个 change 出现 >1 个此类文件 |
| H7 | 归档暂存集合 ≠ 期望集合（`--no-renames` 硬门） |
| H8 | 需要删除/回滚用户已有改动，或工作区出现无关的 tracked/untracked 改动 |
| H9 | 真实阻塞（网络、磁盘、权限），或会改变交付形态/阻塞交付且无 A 类规则覆盖 |

**记录格式（字段不可增删）**

```md
### prerequisites

- [batch=<BATCH_ID>][2026-11-10] changes: <change-a>, <change-b> | 日期: 2026-11-10 | 记录人: <name> | 豁免理由: <原因>
```

```md
### <BATCH_ID> / policy

- 模式: SILENT=1 / GATE_ARCHIVE=0
- 允自决: A1–A9 + 预授权写入 + FALLBACK
- 硬停: H1–H9
- 时间戳: 2026-11-10T09:00:00+08:00
```

## §7 执行步骤

每步三段：**前置** / **动作** / **出口**（落盘 + 断言）。断言不成立 → 按标注出口处理，不得带病推进。文中 `x.y` 表示「Step x 第 y 条」，`x.y-N` 表示 Step x.y 内第 N 条。

### Step 0. 环境自检（先做，再写任何东西）

**前置**：交互式顶级会话（`subagent: false`）；`apply-worker`（具 `subagent`）与 `reviewer` 存在；编排 agent 具 `question`/`subagent`/`edit`/`write`/`shell`/`skill`；嵌套深度 ≥ `MIN_DEPTH`（判据：本环境 agent 配置或文档**明示**支持二级派发；未声明 → 停下告知不支持，不得试跑探测）。

**动作（顺序固定，不得并行）**
1. **openspec root**：`openspec list --json` 读到 `root` → `ROOT=root.path`，后续一律绝对路径。`"root": null` → 停下询问，**不**自动 `openspec init`、不手建 `openspec/`；报 `Declared in` / `Invalid store declaration in` → 停下报错。**store 限制**：`ROOT` 须同时是规划根与实现根，不同 → 停下告知不支持。
2. **change 名单 + `BATCH_ID` + `TASKS_PATH`**：对照 `--archived` 校验名字存在、在活动列表、无重复、拼写正确。`TASKS_PATH` 默认 `openspec/changes/<change>/tasks.md`；自定义 schema 用 `openspec instructions apply --change "<change>" --json` 的 `tasks[].sourcePath`（去重），备选 `openspec status --change "<change>" --json` 的 `artifactPaths.tasks.resolvedOutputPath`；**解析到 0 个或多个 → 停下告知用户**（只支持单一任务文件）。`BATCH_ID` 短 hash = 需求文本与 change 列表的 `BATCH_SHASH_LEN` 位摘要。失败出口：已归档/不存在/重复/拼错 → 停下询问（跳过继续 / 整体取消）；剔除后为 0 → 停；**只剩 1 个 → 停下改用 `/opsx-apply`**（零副作用）。
3. **git 前置**（按序判定，命中即执行）：① **非 git** → `git init` + baseline 或豁免；**无 git 时不得选豁免**。② **已 git 但 `rev-parse --verify HEAD` 失败** → 先读 `DECISIONS` 的 `### prerequisites`（按 change 列表匹配，**不按 `BATCH_ID`**），命中则直接采用；否则 baseline 或豁免；**无 commit 时不得选豁免**。③ **正常** → `BASE_BRANCH = git -C <ROOT> branch --show-current` 且非空，`rev-parse --verify HEAD` 成功。**baseline 要求（①② 通用）**：先确保 `.gitignore` 忽略 `.worktrees/`/依赖/构建产物，再 `git add -A`，**须把本批规划输入一并提交**；完成后**重跑 ①②③ 判定并记 `BASE_BRANCH`**。detached HEAD → 停下要求先切分支；用户取消 → 停止。**伪 baseline**：`HEAD` 存在但 `ls-tree -r --name-only HEAD` 除 `openspec/` 外无项目文件（而工作区有源码）→ 必须完整 baseline。
4. **解析 `WORKTREE_EXEMPT`**：读 `DECISIONS` 的 `## apply 执行记录` 下 `### prerequisites`，按本批 change 列表命中者为豁免集合，默认空集。用户临时要求豁免 → 写入该节并立即 `commit_if_changed "chore(decisions): record prerequisites" -- <DECISIONS>`（字段：`BATCH_ID` / change 列表 / 日期 / 记录人 / 豁免理由）。Step 2.6 必须显式列出（空集写「无」）。
5. **计算 `STATE[]`**：读 `TASKS_PATH[]` 求 `ALL_DONE`，按 §2 判定顺序落 `STATE[]`。此后本轮的 `STATE` 视为已定，**3.1.4 只复核、不重判**。
6. **agent/权限/深度**：按**解析后**结果核对；缺失 → 提示切换 agent。只读/禁写权限在部分环境**可能不生效**，reviewer 只读须在评审 prompt 强调。
7. **worktree/分支残留**（仅 `STATE` 为 `S1`/`S2` 时执行；`S3`/`S4` 跳过）：`.worktrees/<change>` 与 `feature/<change>` 均不存在。有残留 → 停下报用户二选一：**复用**（不加 `-b`；目录存在则跳过 `add`）或 `worktree remove` + 删分支重建；**删分支前须确认已合并**（`merge-base --is-ancestor feature/<change> <BASE_BRANCH>`）或用户明确放弃。
8. **读配置**：`openspec/config.yaml` 的 `context`，与默认 schema（`openspec/schemas/<schema>/schema.yaml`）的 `apply:` 段。

**出口**：落盘 `ROOT` / `DECISIONS` / `BASE_BRANCH` / `BATCH_ID` / `TASKS_PATH[]` / `WORKTREE_EXEMPT` / `STATE[]`；断言前 7 个变量已定 ∧ 除 baseline 与 `prerequisites` 记录外零提交 ∧ 未在 change 集合终定前写豁免记录 ∧ 单 change 已退化退出。

### Step 1. 依赖 + 文件触碰分析

**前置**：Step 0 出口成立。

**动作**
1. **依赖边优先复用**：读 `DECISIONS` 的 `## 跨 change 依赖`（无序号 slug），**只采信依赖边**作约束；实现/收尾顺序以本命令按「依赖边 + 文件触碰 + 前置产物 + 运行时资源」**重划结果为准**（该节「建议波次」仅参考）。该节缺失或无法判定属于本轮 → 从零建图并在 2.6 说明；重划理由先在内存保留，4.4 一次性 upsert。**不得改写依赖边节。**
2. **文件触碰图**：读每个 change 的 `proposal.md` / `specs/**` / `design.md` / `TASKS_PATH`（尤其 `Impact`），列出将新建/修改的文件、模块、接口签名。**`AGENTS.md`、`docs/rules/**`、`DECISIONS` 由编排器串行写，不进 C1 触碰集。**
3. **逐对判定**：

   | 类型 | 判据 | 结论 |
   |---|---|---|
   | 硬依赖 | B 依赖 A 的内部决策/数据模型（冻结契约覆盖不到） | B 排 A 之后 |
   | 前置产物 | B 的构建/测试/运行需要 A **新建的路径存在**（即使只读，如 `package.json`、`src/logic/*.js`），或 B 的 E2E/集成任务 import A 的实际实现（除非显式 mock） | B 排 A 之后 |
   | 软依赖 | 仅经**已冻结接口**耦合，且触碰集不相交、无前置产物依赖 | **可同波** |
   | 文件重叠 | 两 change 触碰同一文件 | **必须分波**（各自合并必冲突，解决者无全局视图） |
   | 运行时资源 | 共享固定端口/外部服务（如 Playwright 静态服务器端口） | 错开端口，或分波 |
   | 环路 | A↔B | **停下报用户**（建议合并或拆环），不得硬跑 |

4. **波前前置检查**：`TASKS_PATH` 中「前置确认/校验上游」类任务要求的上游路径须在 `BASE_BRANCH` 上已存在；不满足 → 降波。
5. **冻结跨 change 契约**（接口签名 / 文件归属 / 调用时序）：优先读 `## 冻结契约`，按 **`changes+key`** 匹配（`changes` 字母序、去空白；`batch` 仅溯源）；缺失或不匹配才重新冻结，把新条目**追加**进该节并填 `reason`。条目头只放元数据，`contract` 原文用固定围栏块（```` ```contract ```` … ```` ``` ````），`key` 不得含 `|`；同键以 `frozen_at`（ISO-8601）最新者为准。**先不提交**（避免否决后留下旧方案历史）——2.6 确认后才提交 `chore(decisions): record contract`。契约原文写进 worker prompt 作硬约束。「文件归属」只表达接口/调用约定；两 change 触碰同一文件仍按 Step 1.3 分波。

**出口**：内存态依赖图、触碰表、契约候选；断言无未处理环路 ∧ 每个 change 触碰集已列出 ∧ 契约候选已生成（或确认沿用）。

### Step 2. 划波与确认

**前置**：Step 1 出口成立。

**动作**
1. **拓扑划波**：第 1 波 = 无未满足依赖、同波内两两触碰集不相交、无前置产物/运行时资源冲突者；后续波的前置项须在更早的波。`S3`/`S4` 的 change **不得与其它 change 同波**；若本波含多个 `S3`/`S4`，其 C1 与收尾一律严格串行（并行数按 1 计）。
2. **并行数与端口**：波内 ≤ `MAX_PARALLEL`，超出切**子批**（子批间串行，全部完成后进下一子批）。每个 change 分配 `PORT[ch]`：spec/配置已固定端口（如 E2E `webServer`）→ 取固定值；否则 `BASE_PORT + 本波 0-based 序号 × PORT_STEP` 或探测空闲端口。同波不得重复，冲突按 Step 1.3「运行时资源」处理。写入报告与 C1 prompt。
3. **给出收尾拓扑序**（供 3.4）与每波 change 清单。
4. **退化**：剔除后只剩 1 个 → 停下提示改用 `/opsx-apply <change>`（不自动切换）；实为**多个独立项目** → 停本命令，商定顺序后分别运行。退化后本命令的静默授权与批次 tag 不生效，按 `/opsx-apply` 的交互节奏推进。
5. **tag 预检（先于确认页）**：`rev-parse -q --verify refs/tags/batch/<BATCH_ID>-start` 与 `rev-parse <BASE_BRANCH>`；存在且指向不同提交 → 记 `TAG_CONFLICT=1` 与两个 sha，把「覆盖（`-f`）/换 ID（`-r2`）」并入确认页第 ⑤ 项。**不得在确认页之后单独就 tag 提问。**
6. **一次确认**：回放 ① change 清单（名称 + 一句话范围）② 文件触碰摘要 ③ 依赖图 + 划波方案（依赖类型 / 每波成员 / 并行数 / `PORT`）④ 冻结契约（新增或沿用的 key）⑤ tag 冲突（仅 `TAG_CONFLICT=1`）⑥ `WORKTREE_EXEMPT`（空集写「无」）⑦ 静默预授权与硬停（A1–A9 / H1–H9 摘要）。
   - 主决策选项固定 `接受并静默` / `接受并逐波确认` / `不接受`；仅 `TAG_CONFLICT=1` 时追加 tag 子问（`覆盖` / `换 ID`），两问在**同一次** `question` 内呈现且**均必答**。默认项按解析后的 `SILENT` 显示（传了 `--interactive` 则默认「逐波确认」）。
   - 答复缺项 → **允许重放同一确认页**（仍在 2.6，不属静默期提问），不得带缺项进 Step 3。
   - 选 `不接受` → `git -C <ROOT> restore -- <DECISIONS>`（撤销 1.5 未提交的契约追加）后停在 Step 2；若 `DECISIONS` 为本轮新建且未跟踪（`restore` 报错）→ 直接删除该文件后停下。**任何未进入 Step 3 的退出路径都必须回滚契约追加。**
   - 确认后依次：提交契约追加（若有）→ 打 tag → 写 policy 快照 → 进 Step 3。
7. **批次 tag**（静默 / 逐波都打）：`git -C <ROOT> tag [-f] batch/<BATCH_ID>-start <BASE_BRANCH>`（冲突按第 ⑤ 项：覆盖用 `-f`；**换 ID 时立即把 `BATCH_ID` 改写为 `<旧BATCH_ID>-r2`**，并复检该新 ID 的 `start` tag 是否已存在——仍冲突则再次换名或停下报用户；本步及其后所有记录、`policy` 键、`-end` tag 一律用最终值）；全部完成后 `tag batch/<BATCH_ID>-end`。**不 push**；此处不得再就 tag 提问；创建失败按 H9。若 2.6 答复**未**就第 ⑤ 项明确选择 → 按 2.6 缺项规则处理（不提交契约追加、不打 tag、停在 Step 2），**不得先提交再 restore**。
8. **policy 快照**（静默必做）：把 `SILENT`/`GATE_ARCHIVE`/A 与 H 摘要 upsert 到 `### <BATCH_ID> / policy`（字段见 §6），并 `commit_if_changed "chore(decisions): record <BATCH_ID> policy" -- <DECISIONS>`。

**出口**：落盘契约追加（已提交）、`batch/<BATCH_ID>-start` tag、policy 快照（已提交）、`PORT[]`；断言用户确认无缺项 ∧ 契约已提交 ∧ tag 已建 ∧ policy 已提交 ∧ `DECISIONS` 无未提交残留。

### Step 3. 逐波执行（C1 并行 → 串行收尾）

> 对第 k 波（含全部子批）执行 3.1 → 3.2 → 3.3 → 3.4。worker prompt 一律由 §9 + §6 + §10 对应节合成，记作 `DISPATCH(worker, <change>)`。

#### 3.1 波前收口
1. **干净检查**：`status --porcelain` 只允许 `TASKS_PATH`、`.gitignore`、`DECISIONS`；其他未提交改动 → **H8**（`→ STOP(H8)`），不得带无关改动合并/归档。
2. **忽略 `.worktrees/`**：未忽略则追加（按 A4 登记）→ `commit_if_changed "chore: ignore .worktrees" -- .gitignore`。
3. **提交任务文件**：每个 change `commit_if_changed "chore: track <change> tasks" -- <TASKS_PATH>`。**`S3` 波额外要求**：派发前 `status --porcelain` 必须为空（或仅含本 change 的 `TASKS_PATH`/`DECISIONS`），避免 `S3` 的 C1 `add -A` 扫入他人改动；`S3` 的 C1 无论是否枚举得全，**都不得把 `DECISIONS` 卷进 `feat(<change>)` 提交**。
4. **复核跳过状态（先于建 worktree）**：按 §2 复核 `STATE`（Step 0.5 已定，此处只复核不重判）；`S2`/`S4` 不派发 C1。
5. **串行建 worktree**（仅 `S1`）：逐个 `git -C <ROOT> worktree add <ROOT>/.worktrees/<change> -b feature/<change>`（分支已存在则不加 `-b`；目录已存在且归属正确则跳过，"归属正确" = `worktree list --porcelain` 中该路径对应 `feature/<change>`）。失败即停（H9）。此后 **C1 只校验存在，不得自行创建**。

#### 3.2 派发 C1
- `S1`：同一响应内为本波（子批）每个 change 发起一个 `apply-worker`（**前台/同步、非后台**），波内并发、不超子批上限；**记录返回的 `SESSION_ID[ch]`**。
- `S3` 波：**串行派发（一次一个）**（不得与其它 change 同波；同波含多个 `S3` 时逐个串行），同样记录 `SESSION_ID[ch]`。
- `S2`/`S4`：**不派发**。**不要结束响应**，直到本波全部返回。

#### 3.3 波内校验（在 `<ROOT>` 运行）

逐 change 核对：`TASKS_PATH` 全 `[x]`，且 `openspec validate --type change --no-interactive "<change>" --strict` valid。另按状态追加：

| 状态 | 追加判据 |
|---|---|
| `S1` | worktree 与分支存在；`log --oneline <BASE_BRANCH>..feature/<change>` 非空 |
| `S2` / `S4` | 存在未合并的 `feature/<change>` → 交 C2 合并；否则（无 `feature/<change>` 且无未合并提交）直接进 3.4 的 C3，并在波次记录注明「纯规划，无实施」 |
| `S3` | C1 报告的 `HEAD` sha 满足 `merge-base --is-ancestor <HEAD_SHA> <BASE_BRANCH>`；`status --porcelain` 为空（或仅含本 change 的 `TASKS_PATH`） |

- **失败出口**：命中 H1–H9 任一 → `STOP(Hx)`（波内最常见为 H2 任务/校验未过、H3 新发现的依赖环或文件重叠、H4 E2E 失败、H6 契约性白名单外文件，但**不得据此排除其它 H**）；未命中任何 H → 优先用 `SESSION_ID[ch]` 复用原 worker 会话修正（无 `SESSION_ID` 或环境不支持 → 新建 worker 并附工件路径）。
- **收敛上限**：`FIX_ROUNDS[task] ≥ FIX_LIMIT` 或 `GATE_ROUNDS[ch] ≥ GATE_LIMIT` → `STOP(H9)`。**计数器维护**：按 C1 报告的 `REVIEW_ROUNDS`，每轮 reviewer 返回 NEEDS_FIX → `FIX_ROUNDS[task] += 1`，该任务 PASS → 清零；每轮 3.3 对同一 change 校验不过 → `GATE_ROUNDS[ch] += 1`，该 change 校验通过 → 清零。计数随 `AUTO_RULINGS` 一并落盘。
- **白名单机械核对（静默必备）**：用 C1 的 `FILES_CHANGED` 与 `git diff --name-only <BASE_BRANCH>..feature/<change>`（`S3` 改用 `<BASE_BRANCH>..<HEAD_SHA>`）对照 `Impact` 求差集，逐项定性 A4 / H6，差集写入本波记录。
- **收尾前提交任务文件**：`commit_if_changed "chore: track <change> tasks" -- <TASKS_PATH>`，确保收尾时主工作区只剩归档动作。
- **按模式分流**（不得等归档后才提问/记录）：
  - **静默（`SILENT=1`）**：汇总 `BLOCKING_QUESTIONS` / `USER_RULING_CANDIDATES` / 偏离项。`BLOCKING_QUESTIONS` **不等于 H9**——逐条先试 A1–A9 / 预授权写入归类，仅命中 H1–H9 才 `STOP(Hx)`。**立即落盘（先于 C2）**：upsert 到 `### <BATCH_ID> / wave <k>`（状态 `in-progress`）并 `commit_if_changed "chore(decisions): record <BATCH_ID> wave <k> rulings" -- <DECISIONS>`。无 H → **禁止调用 `question`**，进 3.4。
  - **逐波确认（`SILENT=0`）**：用**一次** `question` 呈现 `BLOCKING_QUESTIONS` 与需裁决项（答复后于同一响应内继续）；取消/关闭 → 停在收尾前、不发下一波。

#### 3.4 串行收尾（拓扑序，逐个 change，一次一个、前台同步）

前一个 change **全部完成并校验**后才开始下一个；本波全部完成后再进第 k+1 波。**失败即停**：任一步失败按 H 定性（通常 H1/H7/H9），`→ STOP(Hx)`，**不在破损主干上继续**。收尾 worker 上报的 `AUTO_RULINGS` 并入 Step 4 记录。

**RA 闸门（每波一次，不进 change 循环）**：仅 `GATE_ARCHIVE=1` 且 `SILENT=1` 时，在第一个 C2 前用**一次** `question` 确认本波归档与 spec 同步范围；取消 → 停在收尾前并结束本轮（保留现场）。未开启则跳过。

1. **C2 合并**：`DISPATCH(C2, <change>)`。
2. **规则提取（编排器亲跑，自动写）**：输入 = C1 的 `PROCESS_EVENTS:` + 工件 + 主会话该 change 片段；**凑不出真实事件不臆造**（降级为仅代码约定类并标注来源）；`S2`/`S4` 无实现会话 → **跳过并记 `skipped`（原因：无实现会话）**。运行 `extract-rules-from-session`，**覆盖其 Phase 5「等用户确认后写入」**（自动/自决，理由：串行收尾 + 用户已在 Step 2 确认整批，记入 `DECISIONS`）；**只追加本 change 新提炼的规则，不删改他源规则**。提交（幂等，依次判定）：① `AGENTS.md` 与 `docs/rules` 都不存在或无可提交文件 → 记 `skipped` 返回（不执行空 pathspec 守卫/提交）；② `git log --grep "^docs: extract rules from <change>$"` 已存在 → 先 `git restore --staged -- <paths>` 清暂存，记 `skipped`（避免残留卡住 C3 硬门）；③ 否则对**实际存在且含文件**的路径 `commit_if_changed "docs: extract rules from <change>" -- <paths>`。
3. **C3 归档**：`DISPATCH(C3, <change>)`。

**出口**：落盘本波 C2/规则/C3 结果；断言每 change 按拓扑序完成并逐个校验 ∧ 主工作区只剩归档动作。

### Step 4. 收口与校验（每波结束执行一次）

1. **归档核对**：`openspec list --json` 与 `--archived` 对照——本波各 change 已离开活动列表、进入归档列表。
2. **按状态复核**：

   | 状态 | 复核判据 |
   |---|---|
   | `S1` | worktree 已清理（`worktree list` 无残留）、分支已删、主干含合并提交 |
   | `S2` / `S4` | `TASKS_PATH` 全 `[x]`、归档提交存在、**无未合并的 `feature/<change>` 残留**，不要求新的合并提交 |
   | `S3` | 主工作区提交历史含 C1 报告的 `HEAD` sha、归档提交存在；**不要求** worktree/分支/合并提交 |

   所有 change：`status --porcelain` 干净（允许仅 `DECISIONS` 未提交，若 4.4 尚未执行）；主干 `git log` 含 `docs: extract rules from <change>`（若有）与 `chore: archive change <change>`。
3. **裁决合并（先于最终提交）**：`SILENT=1` 时 3.3 已落盘 C1 的 `AUTO_RULINGS`；`SILENT=0` 时本步为首次落盘。并入 C2/C3 上报项与 4.2 新增事项，逐条按 A1–A9 / 预授权写入自决（无法归入且不阻塞 → 最保守值 + `FALLBACK`；会改变交付形态或阻塞 → H9；命中 H → `STOP(Hx)`）。`SILENT=0` 时若有新增事项照旧用一次 `question`。得到本波最终 `AUTO_RULINGS` 与 `BLOCKED`。
4. **写波次记录**：upsert（覆盖 3.3 的 `in-progress`）到 `## apply 执行记录` 的 `### <BATCH_ID> / wave <k>`，字段固定：波次 / change / C1 / C2 / 规则提取（含 skipped）/ C3 / AUTO_RULINGS（含「兜底」标注）/ FIX_ROUNDS·GATE_ROUNDS / BLOCKED / 失败点 / 划波覆盖理由 / 时间戳。按 `(BATCH_ID, wave k)` upsert（存在则替换，不存在则追加）；`## 跨 change 依赖` 不得改写；`## 冻结契约` 已在 2.6 后提交，此处不重复。由编排者单独收口：`commit_if_changed "chore(decisions): record <BATCH_ID> wave <k>" -- <DECISIONS>`。

**出口**：落盘波次记录（已提交）、最终 `AUTO_RULINGS`/`BLOCKED`；断言归档核对通过 ∧ 复核表对应行判据全真 ∧ `status --porcelain` 干净（末波无例外）。

### Step 5. 报告

全部波次完成后简明汇报：

- 执行结果表（change / 波次 / C1 / 合并 / 规则（含 skipped）/ 归档 / 归档路径）；
- **静默执行摘要**（`SILENT=1`）：逐条列静默期自动裁决（波次 / change / A 规则 ID / 决定 / 理由 / 落点），无则写「无」；
- **回滚点**：`batch/<BATCH_ID>-start`（必有）；`batch/<BATCH_ID>-end` 仅在全部完成时存在。发生硬停或用户要求回退时给出完整恢复指令（**不自动执行**）：① 先备份 `DECISIONS`（reset 会抹掉本轮记录）；② `git worktree list` → 逐个 `git worktree remove --force <path>`（`git clean -fd` 不清理被 ignore 的 `.worktrees/`）；③ `git worktree prune`；④ 逐个 `git branch -D feature/<change>`；⑤ `git reset --hard batch/<BATCH_ID>-start`；⑥ `git clean -fd`；⑦ 按需从备份恢复 `DECISIONS`（保留审计）；
- 最终 `git log --oneline` 概要（合并提交 + `docs: extract rules from <change>`（若有）+ `chore: archive change <change>`）；
- 校验结论与呈现过的裁决；需留意事项（豁免 worktree、E2E 环境限制等）；
- 下一步：全部 change 已实现、收尾、归档；`WORKTREE_EXEMPT` 无合并，跳过实施者仅在存在未合并实现分支时才合并；可进入下一轮需求（`/opsx-propose-multi` 或 `openspec explore`）。

## §8 Guardrails（只留不复述的 3 条）

- 规则提取**自动写**，但只写有据规则、限定路径、幂等、可单独回滚；无新规则记 `skipped`，不空提交。
- 只实现本批 change，不越界改动既有规划工件（`proposal` / `specs` / `design`，归档时的 spec sync 除外）。
- 执行中按 §0「五次自问」逐项核对，不另立清单。

<!-- ===== ORCHESTRATOR ONLY 结束 ===== -->
<!-- ===== WORKER PROMPT：以下由编排器逐字复制进 subagent prompt，不得改写；复制范围 = §9 + §6 全文 + §10 对应节 ===== -->

## §9 所有 worker 的共同约束（C1/C2/C3 通用，§10 只写差异）

**W1 无人交互**：无 `question` 权限，不得提问，不等答复。
**W2 自决边界**：无论 `SILENT` 取值，均按随 prompt 附上的 §6 中 A1–A7、A9 自决（A8 仅 C3）；无法归入 → `FALLBACK`（备注「兜底」）；命中 H1–H9 → 立即停止、保留现场。
**W3 预授权写入**：C1 仅 `tasks.md` 复选框；C2 为 `tasks.md` 与 `DECISIONS` 提交；C3 无（`DECISIONS` 由编排器统一写）。
**W4 硬停**：命中 H → 立即停止、保留现场，不清理、不发下一步，报告 `STOP_CONDITIONS`。
**W5 报告格式**：分列 `AUTO_RULINGS:`（规则 ID / 决定 / 理由）、`STOP_CONDITIONS:`、`USER_RULING_CANDIDATES:`、`BLOCKING_QUESTIONS:`；简体中文；末尾附「已收到并遵循本 prompt 附带的授权清单全文」回执。

## §10 Worker 模板（每个 change 单独派发）

> 填充 `<change>`、`<BASE_BRANCH>`、`<ROOT>`、`<TASKS_PATH>`、`<PORT>`、`<用户裁决原文>`、`<冻结契约原文>`、`<豁免>`、`<跳过>`。`<PORT>` 取自 Step 2；`<豁免>` 取自 `WORKTREE_EXEMPT`；`<跳过>` = `TASKS_PATH` 全 `[x]`。**规则提取不在模板内**——由编排器在 3.4 执行。

### C1 实施 worker（`S1` 并行 / `S3` 串行）

1. **身份与提交**：只实现 change `<change>`。`<跳过=是>` → 不实现、不建 worktree/分支，直接返回报告（注明「跳过实施」）。**`S1`**：worktree `<ROOT>/.worktrees/<change>`（编排器 3.1 已建）、分支 `feature/<change>`，在 worktree 内 `git -C <ROOT>/.worktrees/<change> add -A && … commit -m "feat(<change>): …"`，**不 push**。**`S3`**：无 worktree/分支，派发前主工作区须干净；直接在 `<ROOT>` 按 `Impact` 清单 `add -- <paths>` 并 `commit -m "feat(<change>): …" -- <paths>`（**无法枚举时才** `add -A`），**不 push**。**未提交 = 未完成**；完成时报告 `HEAD` sha。
2. **硬约束**：`<用户裁决原文>`（取自 `DECISIONS` 本 change 决策节）、`<冻结契约原文>`；用户裁决**优先于 W2**。
3. **工作流**：执行本环境 apply 工作流（命令 `opsx-apply`、技能 `openspec-apply-change`、schema `apply:` 段）的 HARD GATES：**WORKTREE SETUP**——`<跳过=是>`/`<豁免=是>` → 跳过，`S1` → 校验 worktree 存在且属于 `feature/<change>`，不符 → **停下报错，不得自行 `worktree add`**；**元数据命令**（`openspec status`/`instructions`/`list`）在 `<ROOT>` 主工作区运行（只读参考 `proposal.md`/`specs/**`/`design.md`/`<TASKS_PATH>` 与 `DECISIONS` 本 change 节），**代码改动在 worktree 内**（`S3` 例外：主工作区）；循环实现 `[TDD]` 任务，每任务后**前台**派 `reviewer` 至 PASS（重审用全新实例），按 `instructions` 的 `sourcePath`/`line` 把 `TASKS_PATH` 上的 `- [ ]` 切 `- [x]` 并重跑确认进度，集成评审，E2E 实跑并附 PASS 证据（`<PORT>` 仅在 spec 未固定端口时使用），按各 artifact 的 instruction 执行，别一刀切。
4. **规则提取交接（不写规则）**：**不要**运行 `extract-rules-from-session`、**不要**写 `AGENTS.md`/`docs/rules/**`；须在报告附 `PROCESS_EVENTS:` 表（技能 Phase 1 四字段：位置 / 信号类型（显性-隐性）/ 发生了什么 / 为什么会发生）。
5. **禁止**：`S1` 在主工作区做 git 写（唯一例外：切 `TASKS_PATH` 复选框）；自建 worktree；执行 C2/C3；写 `AGENTS.md`/`docs/rules/**`/`openspec/specs/**`（spec sync 只在 C3）；改其他 change 工件与共享 `DECISIONS`。（`S3` 例外：在主工作区实现并提交。）
6. **完成报告**：change、`HEAD` sha、`TASKS_PATH` 计数、`PROCESS_EVENTS:`、`FILES_CHANGED`、`WHITELIST_OUT`（不在 `Impact` 内的文件及理由）、`REVIEW_ROUNDS`（每个任务的评审轮次与最近一次 verdict，供编排器维护 `FIX_ROUNDS`）、关键假设、裁决候选与阻塞项；`S1` 另报 worktree 路径与分支，`S3`/跳过报「无 worktree/分支」。格式见 W5。

### C2 合并 worker（每个 change 单独派发，拓扑序串行）

1. **分支判定（先于硬门）**：`<跳过=是>` → 确认 `TASKS_PATH` 全 `[x]`；`feature/<change>` 存在且未合并（`merge-base --is-ancestor` 失败）→ 继续 `C2-GATE`…`C2-REPORT`；否则（不存在或已合并）→ 若 worktree/分支存在且已合并，先 `C2-CLEAN` 再跳 `C2-REPORT`。`<豁免=是>` → worktree/分支**存在且已合并**则先 `C2-CLEAN` 再跳 `C2-REPORT`；**存在但未合并**（不应出现：豁免者应直接在主干提交）→ **停下报错（H9）**。其余（`S1`）→ `rev-parse --verify feature/<change>` 失败 → **停下报错**（实现分支丢失，不得当 no-op）。
2. **`C2-GATE` 前置硬门**：`log --oneline <BASE_BRANCH>..feature/<change>` **必须非空**（否则实现未提交，禁止合并）；`<ROOT>/.worktrees/<change>` 若存在，其 `status --porcelain` **必须为空**。
3. **提交任务文件（幂等）**：`commit_if_changed "chore: track <change> tasks" -- <TASKS_PATH>`；3.3 已提交时预期 `skipped`（幂等安全网，不是异常）。若编排器已在本 change 节写入裁决正文且尚未提交 → 追加 `commit_if_changed "chore(decisions): record <change> ruling" -- <DECISIONS>`；**worker 不得改写裁决正文**。
4. **`C2-MERGE` 合并**（在主工作区根执行，勿在 worktree 内 checkout/merge）：`checkout <BASE_BRANCH>`（已在则跳过）→ `merge --no-ff --no-edit feature/<change>`。
5. **`C2-VERIFY` 合并后验证**：在 `<ROOT>` 对合并结果**重跑受影响测试**（`finishing-a-development-branch` 要求；本命令为合并后验证设定的**显式例外**）。**冲突 / 测试失败 → 立即停止、保留 worktree/分支与现场并报告**（H1；静默下由编排器弹一次 `question`），不清理、不继续。
6. **`C2-CLEAN` 清理（绿了才清理）**：`worktree remove <ROOT>/.worktrees/<change>`（存在则做）→ `branch -d feature/<change>`（**先移除 worktree 再删分支**，否则 `branch -d` 因被检出而失败）。
7. **`C2-REPORT` 完成报告**：change、结果（`S1`：合并结果与 `<BASE_BRANCH>` 头 sha；no-op：注明豁免/跳过原因）、worktree/分支状态（或失败现场）。格式见 W5。

### C3 归档 worker（每个 change 单独派发，拓扑序串行）

1. **归档**（git 命令一律 `git -C <ROOT>`）：**加载 `openspec-archive-change` 技能，或读 `.opencode/commands/opsx-archive.md` 按其步骤执行；不得调用 slash command**。**检测到 delta spec → 先把变更并入 `openspec/specs/**`**（内联 `openspec-sync-specs` 智能合并，读 `openspec instructions specs` 的 rules，完成后按 sync 契约校验），**再归档**。
   - **覆盖确认点（按状态选，不盲选）**：artifact 有警告 → 继续；**tasks 警告以 `archive#3` 为准**；已手动同步 → 「Archive now」；仍需同步 → 「Sync now」；**任一 capability sync-blocked → 停止并报告（H5），禁止「Archive without syncing」**；Cancel 仅用于终止本 change 的归档。
   - **`archive#3`**：归档流程自带的「任务未完成确认」项；存在未完成任务 → **停止并报告**（3.3 已要求全 `[x]`，不应出现），不得自行确认继续。
2. **归档提交（精确路径 + 硬门）**：记归档目标 `<ARCHIVE_TARGET>`（实际 `openspec/changes/archive/<…>`）。**`C3-GATE` 期望集合**（①② 均不依赖暂存区状态，任意时点可求值）：① **旧路径** = `git ls-tree -r --name-only HEAD -- openspec/changes/<change>/`；② **新增路径** = `git ls-files --cached --others --exclude-standard -- <ARCHIVE_TARGET>/`（`--cached` 覆盖已暂存、`--others` 覆盖未暂存，二者并集保证 `add` 前后同值）；③ **本次 spec 文件**（若有）。随后执行 `add -u -- openspec/changes/<change>/`（暂存旧目录已跟踪文件的删除；旧条目已不在 index 时报 pathspec → 跳过本步，以硬门核对实际暂存集合）→ `add -A -- <ARCHIVE_TARGET>/` → `openspec/specs/` 有本次 capability 改动则按裁决只 `add -- <仅这些 spec 文件>`（静默默认 A8；`GATE_ARCHIVE=1` 按闸门确认结果）。**硬门**：`git diff --cached --name-only --no-renames -- openspec/changes/ openspec/specs/` 集合必须**恰好等于** ①∪②∪③；**必须加 `--no-renames`**，否则整目录移动被折叠为 rename、只输出新路径；不等 → `restore --staged .` 并停止报告（H7），须说明「归档目录已移动、index 已重置」，供人工恢复。最后 `commit -m "chore: archive change <change>" -- openspec/changes/<change>/ <ARCHIVE_TARGET>/ <仅这些 spec 文件>`；**不 push**；提交后 `status --porcelain` 须干净。
3. **边界**：禁止无谓派发子代理；禁止改本 change 之外的功能代码。
4. **完成报告**：change、归档路径、spec 同步结果、`git status` 是否干净。格式见 W5。
