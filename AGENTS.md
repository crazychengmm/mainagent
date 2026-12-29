# AGENTS.md

CodeAgent 是一个面向企业自研类 Codex CLI 工具的 **指挥官与 Agent Harness 编排工作台** (`Agent = Model + Skills + Harness`)。

## 核心目录地图 (Repository Map)

- `src/shared/types.ts`：前后端共享的任务、多模型 Token 计量、通用 CLI 执行器、Skills 与 Harness 类型定义。
- `src/server/llm/`：DeepSeek、Google Gemini、OpenAI (GPT)、Anthropic (Claude) 及兼容网关原生 API 驱动。
- `src/server/adapters/`：通用自研 CLI 执行器适配层（支持 `stdin` / `arg` / `file` 投递与 ANSI / JSONL 流解析）。
- `src/server/skills/`：8 大内置实战工程 Skills 库及本地 `SKILL.md` 软链递归扫描导入器。
- `src/server/harness/`：确定性 Harness 运行外壳：
  - `worktreeManager.ts`：Git Worktree 独立分支沙箱隔离与一键合并/丢弃
  - `checkpointManager.ts`：步骤级时间旅行文件快照与一键无损回滚
  - `repoGuideScanner.ts`：`AGENTS.md` / `CLAUDE.md` 前馈地图发现与静态传感器探测
  - `progressLedger.ts`：`.codeagent/PROGRESS.md` 与 `feature-list.json` 班次制外部化记忆压缩
  - `sensorAndGuardrail.ts`：受保护路径自动还原、密钥/冲突扫描传感器与死循环熔断器
- `src/server/orchestrator/`：指挥官规划推理 (`commanderBrain.ts`) 与班次调度验收状态机 (`missionOrchestrator.ts`)。
- `src/client/`：React + TypeScript 可视化指挥台 Web 界面。
- `tests/codeagent.test.ts`：Vitest 单元与端到端集成测试套件。

## 构建、类型检查与测试命令 (Commands & Sensors)

```bash
# 全栈 TypeScript 严格类型检查与前端生产构建
npm run build

# 非交互运行全部自动化单元与集成测试
npm test

# 仅运行 TypeScript 编译门禁传感器
npm run typecheck
```

## 架构边界与不变量 (Architectural Boundaries)

1. **确认前零改动铁律**：在任务状态未进入用户确认 (`approveAndExecute`) 前，严禁对目标工作区执行任何写操作。
2. **外部命令零 Shell 注入**：调用子进程优先通过 `spawn(binary, argsArray)` 传参并通过 `stdin` 投递长 Prompt，避免拼接未转义用户输入。
3. **凭据脱敏**：持久化于 `.data/` 的商业模型 API Key 返回前端时必须保持脱敏状态 (`maskedApiKey`)。
