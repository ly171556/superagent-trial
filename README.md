# superagent-trial

## 项目简介

superagent-trial 是一个用于试验 Superagent 智能体协作开发流程的示例仓库，用来演练「需求 → 提案 → 实现 → 评审 → 合并」的完整闭环。仓库将 OpenSpec 规格驱动开发与 opencode 多子代理编排结合在一起。

主要组成：

- **规格驱动工作流**：`openspec/schemas/super-spec-driven/` 定义了 `super-spec-driven` schema。每个变更先产出 proposal、specs、design、tasks 等规划工件，再进入实现与归档。
- **多子代理编排**：`.opencode/opencode.json` 配置了 `propose-worker`、`apply-worker`、`reviewer`、`advisor-A`、`advisor-B` 等子代理；`.opencode/commands/` 提供 `/opsx-propose-multi` 和 `/opsx-apply-multi` 两个编排命令。
- **隔离实现**：变更默认在独立的 git worktree 中完成，通过评审后再合并，并归档到 `openspec/changes/archive/`。
- **约定沉淀**：`.opencode/skills/extract-rules-from-session/` 可从会话记录中提炼可复用的操作约定。

该仓库用于试验与演示，本身不包含可部署的业务应用。

## 快速开始

### 环境要求

- Git
- Node.js 22.20 或更高版本
- OpenSpec CLI：

  ```bash
  npm install -g @fission-ai/openspec
  ```

- [opencode](https://opencode.ai)：用于执行仓库内置的编排命令，按官方文档安装

### 1. 克隆仓库

```bash
git clone https://github.com/ly171556/superagent-trial.git
cd superagent-trial
```

### 2. 验证 OpenSpec 环境

```bash
openspec list
```

命令会解析仓库的 OpenSpec 配置并列出变更；暂无变更时输出 `No active changes found.` 属于正常现象。

### 3. 规划变更

在 opencode 中打开仓库，执行：

```text
/opsx-propose-multi <需求描述>
```

命令会分析需求、拆分 change，并派发子代理产出 proposal/specs/design/tasks。确认提案内容后再进入实现。

### 4. 实现与校验

```text
/opsx-apply-multi <change1>, <change2>
```

实现完成后运行校验：

```bash
openspec validate --all
```

### 目录结构

| 路径 | 说明 |
| --- | --- |
| `.opencode/` | opencode 子代理、命令与 skill 配置 |
| `openspec/config.yaml` | OpenSpec 项目配置 |
| `openspec/schemas/` | `super-spec-driven` schema 与模板 |
| `openspec/changes/` | 进行中的变更提案 |
| `openspec/specs/` | 已沉淀的能力规格 |
