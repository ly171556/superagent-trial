---
description: "多 change 编排器：把需求拆成可独立验证的 change，按依赖波次并行派发 propose-worker 出提案 (Experimental)"
subagent: false
---

把用户需求**拆分**成多个大小合适、可独立验证的 OpenSpec change，按**依赖波次**并行派发
`propose-worker` 子代理，各自执行 openspec-propose 工作流，产出 proposal/specs/design/tasks。

**执行前提**：须在**交互式顶级会话**运行（`subagent: false` 已强制当前会话）；运行 agent 需 `subagent`、
`question`、`edit`/`write`、`shell`、`skill` 权限。

**规划边界**：只做「分析 + 拆解 + 编排」，只产出规划工件。**禁止**实现代码、**禁止**启动 apply、
**禁止**编辑 `openspec/` 之外的工程代码。工件产出后停止，等用户另起请求运行 `/opsx-apply`（单 change）
或 `/opsx-apply-multi`（多 change）。

**输入**：`$ARGUMENTS`＝需求描述或文件/目录路径；为空则先问用户要处理什么需求。若为路径，先解析为绝对路径，
在 worker prompt 中写明「先 `read` 该路径」或直接内联其内容。
**参数**：`--max-parallel=<N>` 设定波内并行上限 `MAX_PARALLEL`（默认 **5**）：精确匹配
`\s*--max-parallel=(\d+)\b`，连前导空白整段移除，多次出现取最后一个，`<N>` 须为正整数。**非法形态一律报错停下、
无静默回退**：空格形 `--max-parallel 5`、裸 `--max-parallel`、`--max-parallel=abc`、`--max-parallel=0`。其余以 `--`
开头的 token 视为需求文本的一部分保留；只把移除合法 flag 后的文本当 `$ARGUMENTS`。

## Step 0. 环境自检（先做，再写任何东西）
> 生成本轮 `BATCH_ID`（`<YYYYMMDD-HHMM>-<短hash>`）并固定，后续 decisions.md 与报告统一使用。

1. `openspec list --json` 读 `root`：有 `root` → 继续，并把 `ROOT` 固定为其 `root.path`，后续读写一律用绝对路径
   `$ROOT/openspec/...`；`"root": null` → 未初始化，**不要**自动 `openspec init`、不要手建 `openspec/`，停下询问
   用户是否 `openspec init`。若 `openspec` 报 `Declared in` 或 `Invalid store declaration in`（无法解析的 store）
   → 停下报错，不派生。
2. 用**你的环境的 agent/权限自检方式**核对**解析后**的 agent 与权限（别只看配置文件）：确认 `propose-worker`、
   `advisor-A`、`advisor-B`、`reviewer` 均存在，`propose-worker` 有 `subagent` 权限，且
   **当前编排 agent 自身**有 `question`、`subagent`、`edit`/`write`、`shell`、`skill` 权限（否则 Step 4 写 decisions、
   运行 openspec 命令或加载技能会失败，提示切换到具备权限的 agent）。核对当前环境的**子代理嵌套深度上限 ≥ 2**（本命令链路：编排者 → worker → advisor/reviewer
   至少两层）。注意：只读/禁写权限在部分环境**可能不生效**；若 reviewer/advisor 实际仍具写权限，其只读仅靠 prompt
   约束，须在评审 prompt 中强调。
3. 读 `openspec/config.yaml` 的 `context` 作为项目约束；读默认 schema（`openspec/schemas/<schema>/schema.yaml`）。

## Step 1. 需求分析 + 澄清（可跳过）
列出**实质影响范围 / 用户可见行为 / 验收标准**的歧义（如交付形态、数据来源、依赖、拆分粒度、对外契约），
每项给**推荐默认值**，用一次 `question` 以「问题 + 推荐默认」征询。用户可一键采纳、自行裁决，或表示
「直接开始 / 按默认来」→ 跳过澄清、采用全部默认并记录。枝节细节直接采用合理默认并记录，不提问。

## Step 2. 拆解 + 依赖图 + 冻结契约 + 确认
1. **change 清单**：每个写清 `name`（kebab-case）、新建/修改的 `capability`、范围 in/out（明确什么**不属于**
   本 change）、**预计新建/修改的文件与模块清单**、验证方式（哪些可单测、哪些需 E2E）。**capability 是否已存在须同时查 `openspec/specs/` 与
   `openspec/changes/*/specs/`**；对在途 capability 标注「由既有 change 提供，禁止重复创建」。原则：**大小合适、
   可独立验证、尽量低耦合**。
2. **依赖图（DAG）**：标注每对 change 的依赖方向与类型——
   - **硬依赖**（B 依赖 A 的内部决策/数据模型，冻结契约覆盖不到）：B 排在 A **之后的波**；
   - **前置产物依赖**（B 的构建/测试/运行需要 A **新建的路径存在**——即使只读，如 `package.json`、
     `src/logic/*.js`；或 B 的 E2E/集成任务 import A 的实际实现，除非任务显式 mock）：B 必须排 A **之后的波**；
   - **软依赖**（B 只需 A 的对外接口/契约签名，且无前置产物依赖）：冻结契约后**可同波并行**；
   - 判定问法：「冻结的契约是否已完全确定 B 所需的一切，且 B 不依赖 A 新建的任何路径/实现？」是 → 软；
     否 → 硬/前置产物；
   - **环路（A↔B）**：**不可并行**，停下报用户（建议合并为一个 change 或拆环），**不得硬跑**。
3. **冻结跨 change 契约**（接口签名 / 文件归属 / 调用时序），把软依赖固化为可同波并行；契约原文写进各
   worker prompt 作硬约束，**并在 Step 4.6 落盘到 `decisions.md` 的「冻结契约」节**。契约未冻结前不得派发，
   否则并行提案会互相漂移。「文件归属」仅表达接口/调用约定；若两 change 触碰同一文件，仍以 apply 的
   「文件重叠必分波」为准。
4. **拓扑划波**：第 1 波为无未满足依赖者，后续波所依赖的前置项须在**更早的波**；同波内无未满足硬依赖，
   且**两两文件触碰集合不相交**（读各 change 的预计文件清单；无法判定时保守分波）。
   **波内并行数 ≤ `MAX_PARALLEL`**；若某拓扑层超过上限，按 `MAX_PARALLEL` 切**子批**，子批间串行、全部子批
   完成后再进下一层；**波间串行**（本波完成并校验后再放下波）。本步划波为**规划参考**，apply 会按文件触碰/
   前置产物/运行时资源重新划波。
5. 若只拆出 1 个 change → 不走本命令，改执行 openspec-propose（等价 `/opsx-propose`）；若其实是
   **多个独立项目** → 停止本命令，与用户商定顺序后逐个项目分别运行。
6. 把 change 清单 + 依赖图 + 划波方案 + 冻结契约回放给用户，**获确认后**再进入 Step 3；未确认不得派发。
   **同名处理**：派发前同时用 `openspec list --json` 与 `openspec list --json --archived` 查同名 change
   （比较前剥离归档名的 `YYYY-MM-DD-` 日期前缀）。
   活动列表命中时只给两个选项——「**继续既有**」（worker 跳过 `openspec new change`，直接 `openspec status`，
   只补缺失工件、**不覆盖**已有，除非用户明确要求重写）或「**改名新建**」（用未占用的新 name）。**仅归档列表命中**
   时，只能「**改名新建**」（归档条目保留、不得复活同名），并提示用户。
   将策略以 `SAME_NAME_POLICY`（`continue` / `new-name`）写入 worker prompt 并记入 `decisions.md`。

## Step 3. 按波并行派发 propose-worker
**逐波处理**。对第 k 波：
1. 在**同一个响应内**为本波每个 change 发起一个 `propose-worker` 调用（**前台/同步、非后台**），使本波内**并发**
   执行；本波数不超过该子批上限。若 harness 将多个前台调用**串行**执行，本波退化为
   串行、仍为合法执行（仅不省时）。
2. **不要结束响应**，直到本波（含其所有子批）全部返回；每完成一个子批即执行一次 Step 4 的校验与汇总，再放下一个
   子批；全部完成后再进第 k+1 波。**波间串行、子批间串行**，不要跨波/跨子批并行派发。

> 注：**规划层**并行以「冻结契约」为前提，可把多数依赖软化为同波；**实现层**（apply）则按「依赖边 + 文件触碰」
> 重新划波——**硬依赖与前置产物依赖的先后必须串行**，但无上述依赖且文件/产物不相交的 change 仍可**同波并行**。
> 依赖边与拓扑序记入 Step 4，供 apply 复用。

每个 worker 的 prompt **必须**包含（缺一不可）：
1. **需求原文**（若输入为路径：写明绝对路径并指示先 `read`，或直接内联内容，不得只给路径字符串）。
2. **USER RULINGS**：Step 1 用户裁决 + Step 2 冻结契约，标为硬约束、不得推翻。
3. **本 change**：`name`、新建/修改的 `capability`、范围 in/out（含**新建/修改文件清单，至少到文件/模块/接口
   签名级**，写入 proposal 的 `Impact`），以及**完整的同名策略语义**（不要只给 token，
   并写明「勿就同名问题询问用户」）：`continue` = 已存在，跳过 `openspec new change`、直接 `openspec status`，只补
   缺失工件、不覆盖已有（除非用户明确要求重写）；`new-name` = 用给定新 name 执行 `openspec new change`。交叉依赖
   只在 proposal 的 `Impact` 提及，**不要**创建对方 capability 的 spec。
4. **工作流**：执行 openspec-propose 工作流（读**本环境**的 propose 工作流定义——命令 `opsx-propose` 与技能
   `openspec-propose` 的定义文件），schema 用项目默认，严格遵循各 artifact 的 instruction /
   HARD GATES（按各 artifact 的 instruction 执行，别一刀切：proposal=pre-check+pre-generation 双派、design=
   pre-generation 双派、specs/tasks=review；advisor-A/B 相同 prompt、双派发、前台等待、同一响应内返回；写作后
   **前台**派发 reviewer、修复至 PASS、重审须用全新子代理实例）；含 UI 交互场景时 tasks 末尾追加 E2E 段。
5. **问题处理（无人交互）**：**以下两条明确「覆盖 schema 对应条款」**，其余一切仍以 schema 为准：
   - **(a) 覆盖「用户裁决」条款**：schema（proposal/design）要求「写工件前必须就所有 A/B/C 取得用户裁决」；
     本处**覆盖**之——worker 无交互能力，A/B/C 类不停下等用户，按「建议默认」自决。
   - **(b) 覆盖「decisions.md 归属」条款**：schema 要求「writer 将 D/E/P 同步写入 `openspec/decisions.md`」；
     本处**覆盖**之——worker **不要写共享的 `openspec/decisions.md`**（并发写会丢），本 change 决策只写自己的
     proposal.md / design.md，由编排者在 Step 4 汇总。
   除 (a)(b) 外的 HARD GATES（双派发、前台等待、评审循环、E2E 段等）**不被覆盖，仍须严格遵守**。
   D/E/P 同样自决留痕。完成时单列 `USER_RULING_CANDIDATES:`（所有 A/B/C 自决项及默认值）与
   `BLOCKING_QUESTIONS:`（真正无法自决的阻塞项；仍须产出最佳工件）。
   **并在给 reviewer 的评审 prompt 中声明该覆盖口径**：上述 (a)(b) 已覆盖 schema 的「用户裁决 / decisions.md 写入」要求——
   decisions.md 由编排者统一写、A/B/C 已按建议默认自决并列入 `USER_RULING_CANDIDATES`，reviewer 不得因「缺用户裁决 /
   缺 decisions.md 条目」判 NEEDS_FIX。
6. **完成报告**：运行 `openspec status --change "<name>"` 确认，并报告 change 名、工件清单与路径、status 结果、
   `BLOCKING_QUESTIONS`、关键假设、本 change 的 D/E/P/USER 决策清单，以及 `USER_RULING_CANDIDATES`。用简体中文。

## Step 4. 收口与校验（每波结束执行一次）
本波 worker 返回后：
1. `openspec list --json` 核对本波 change 齐全。
2. 对本波每个 change 运行 `openspec validate --type change --no-interactive "<name>" --strict`，必须全部 valid。
3. 交叉核对冻结契约在各 change 的 proposal/spec 中是否一致（接口签名、字段、时序）；发现漂移先修正再放下一波
   （优先复用原 worker 会话续跑；若环境不支持，则新建 worker 并附工件路径。修正后重新 validate）
4. 把本波各 change 的 D/E/P/USER 决策**按 change 名合并**写入 `openspec/decisions.md`（**合并而非整体替换**，
   保留旧批次子节；不存在则追加；change 节标题使用**无序号 slug** `## <change>`，避免与保留节撞号）。全局 USER
   RULINGS 写入独立节 `## 全局 USER RULINGS`、不重复。每条标注本轮日期/`BATCH_ID`，避免旧需求裁决污染新需求；
   由编排者单独收口，避免并发写。
5. 把**依赖边 + 建议波次（标注「参考，apply 可重划」）** 写入 `openspec/decisions.md` 的 `## 跨 change 依赖`
   一节（无序号 slug；不存在则新建），列出每条依赖（`硬` / `前置产物` / `软`）与拓扑序，**供 apply 阶段按依赖边
   重新划波**；同一批次多次写入时按依赖边去重合并、不删除其他批次条目，每条标注 `BATCH_ID`/日期。本节只写依赖
   关系，**不写「实现层必须串行」这类强制性措辞**。
6. 把**冻结契约**写入 `openspec/decisions.md` 的 `## 冻结契约` 一节（无序号 slug；不存在则新建），每条使用：
   `- [batch=<BATCH_ID>] changes: <a>,<b>（按字母序） | key: <接口/字段/时序> | frozen_at: <含时间> | reason?: <重建原因>`
   下一行起用固定围栏块（```` ```contract ```` … ```` ``` ````）写 `contract` 原文；`key` 不得含 `|`（必要时用引号）。
   `batch` 仅作溯源，**匹配键为 `changes+key`**；同键多次写入时以最新 `frozen_at`（ISO-8601 含时区）为准、不删除
   其他批次条目。apply 阶段**优先消费本节**，按 `changes+key` 匹配，仅在缺失或不匹配时才重新冻结并填写 `reason`。
7. 汇总本波 `BLOCKING_QUESTIONS` + `USER_RULING_CANDIDATES`，用一次 `question` 向用户呈现（`question` 会
   **暂停本轮**，答复后于同一响应内继续，不视为结束响应）。答复映射到受影响 change：回炉修正并重新 validate；
   **若裁决影响 D/E/P 决策或冻结契约，重新合并写入 `decisions.md`（含契约提交）**；用户取消/关闭则停止、不发下一波。

## Step 5. 报告
全部波次完成后，**若当前是 git 仓库**（`git -C <ROOT> rev-parse --is-inside-work-tree` 为真）：
- 先确认 `git -C <ROOT> branch --show-current` 非空（detached HEAD → 停下，要求先切到分支）。
- 若 `git -C <ROOT> rev-parse --verify HEAD` **失败**（只有 `git init`、无 commit）→ **不要提交**，保留全部未跟踪
  文件，交由 apply Step 0 做完整 baseline（`git add -A`），避免制造只含 `openspec/` 的伪 baseline。
- 否则对**存在**的路径逐个 `git -C <ROOT> add -- <路径>`（本批各 change 目录、`openspec/decisions.md`；不存在则跳过；
  **不要** `git add openspec/`），若 `git -C <ROOT> diff --cached --quiet -- <上述路径>` 则记 `skipped`，否则
  `git -C <ROOT> commit -m "chore(propose): plan <BATCH_ID>" -- <上述路径>`。

非 git 仓库则跳过，交由 apply Step 0 先做 baseline commit（**无 git 时不得选豁免；baseline 后可选豁免**）。
然后简明汇报：
- 拆分结果表（change / capability / 范围 / 验证方式 / 工件）；
- **依赖图与建议的 apply 顺序**（依赖边 + 拓扑序，注明「apply 可重划」）；
- 校验结论与向用户呈现过的 A/B/C 裁决；
- 需用户留意事项：apply 的 C1 模板要求 `git worktree`（`WORKTREE_EXEMPT` 除外）。**非 git 仓库必须先** ① `git init`
  + **初始 commit**（须先确保 `.gitignore` 忽略 `.worktrees/`/依赖/构建产物，再 `git add -A && git commit -m
  "chore: baseline"`，并提交本批规划输入）；完成 baseline 后（此时已是 git）② 用户可确认豁免并记入 `## apply 执行记录`
  的 `### prerequisites`（`BATCH_ID` / change 列表 / 日期 / 记录人），apply 时跳过 worktree、在主工作区开发；
- 下一步：**≥2 个** → `/opsx-apply-multi <change1>, <change2>, ...`（批内并行上限可与 propose 不同）；若在
  澄清/确认阶段最终只剩 1 个 change（本应改走 `/opsx-propose`），则用 `/opsx-apply <change>`。

## Guardrails
- 只规划、不实现：不写工程代码、不跑构建/测试（校验类只读命令除外）、不启动 apply。
- 依赖图与冻结契约是并行（同波）的前提；有硬依赖或前置产物依赖不得同波；环路必须停下报用户，不得硬跑。
- 派发按波进行：波内并行（≤ `MAX_PARALLEL`）于同一响应内**前台/同步（非后台）**发出，波间串行、每波先校验再放下波。
- worker 不写共享的 `decisions.md`；由编排者在每波后统一 upsert 汇总。
- 每个 change 必须通过 `openspec validate --type change --no-interactive "<name>" --strict` 才算完成。
- 同名 change 只能用「继续既有（不覆盖）」或「改名新建」，不得对同名直接新建。
- 未获用户对拆解/划波方案的确认，不得派发。
- 规划并行 ≠ 实现并行：apply 按「依赖边 + 文件触碰」重新划波——硬依赖与前置产物依赖的先后串行，无上述依赖且
  文件/产物不相交者可同波并行；本命令须在报告中给出依赖边与拓扑序，供 apply 复用。
