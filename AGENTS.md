# AGENTS.md

CodeAgent 是一个面向企业自研类 Codex CLI 与 Google Antigravity CLI (`agy`) 的 **研发指挥官与 Agent Harness 编排工作台** (`Agent = Model + Skills + Harness`)。

## 核心目录地图 (Repository Map)

- `src/shared/types.ts`：前后端共享的多轮会话、Living Spec、工程文档集、Token 台账、CLI 执行器、Skills、五层故障归因、`/reflect` 与 `Hillclimb` 类型契约。
- `src/server/llm/commercialLlmClient.ts`：DeepSeek、Google Gemini、OpenAI (GPT)、Anthropic (Claude) 及企业兼容网关原生驱动（含超时控制与 429/5xx 指数退避重试）。
- `src/server/adapters/`：CLI 执行器适配层与子进程生命周期管理：
  - `agyAdapter.ts`：Antigravity CLI (`stream-json` NDJSON、`--conversation` 续接、沙箱权限与 macOS `JAVA_HOME` 自动透传)
  - `universalCliAdapter.ts`：通用企业自研 CLI 适配（`stdin` / `arg` / `file` 投递与 ANSI / JSONL 流解析）
  - `codexAdapter.ts` / `claudeAdapter.ts`：Codex CLI 与 Claude Code CLI 专用适配
  - `processUtils.ts`：`stdin` `EPIPE` 安全写入与 `SIGTERM → SIGKILL` 进程组级联清理
- `src/server/skills/`：12 大内置实战研发 Skills（含 4 项 `pstack` 核心规程）及本地 `SKILL.md` 软链递归扫描导入器。
- `src/server/harness/`：确定性 Harness 工程外壳：
  - `worktreeManager.ts`：Git Worktree 独立分支隔离与一键防冲突合并/丢弃
  - `checkpointManager.ts`：步骤级时间旅行文件快照、回滚与新增空目录清理
  - `repoGuideScanner.ts`：`AGENTS.md` / `CLAUDE.md` 前馈发现与静态传感器探测
  - `progressLedger.ts`：`.codeagent/PROGRESS.md` 与 `feature-list.json` 班次制记忆压缩
  - `sensorAndGuardrail.ts`：受保护路径越权写自动还原、密钥/冲突标记扫描与死循环熔断器
  - `docSuiteGenerator.ts`：5 份全生命周期工程与技术交付文档集及 `decisions.tsv` 生成与落盘
  - `forensicsAnalyzer.ts`：五层因果归因、班次黑匣子追踪与复盘报告生成
  - `reflectEngine.ts`：`pstack /reflect` 6 个月耐久性经验提炼与结构化写入（`AGENTS.md` / 传感器 / 派生 Skill）
  - `hillclimbRunner.ts`：`pstack Hillclimb` 多次采样中位数跑分、Keep-or-Revert 裁决与 `hillclimb.tsv` 账本
- `src/server/orchestrator/`：指挥官核心编排引擎：
  - `commanderBrain.ts`：多轮访谈规划、Prompt 组装、绿灯步骤确定性直通验收 (Fast-Pass) 与大模型 Diff 验收
  - `missionOrchestrator.ts`：会话生命周期、班次执行重试、内存 LRU 基线管理与回滚编排
  - `workstreamScheduler.ts`：Epic 多子任务派生、上游依赖守卫与波次并发启动
  - `hillclimbExecutor.ts`：科学爬山单假设循环状态机
  - `workerSemaphore.ts`：有界全局 CLI 并发槽位队列信号量 (`maxConcurrentWorkers`)
- `src/client/`：React 19 + TypeScript 三栏响应式工作台（无外部 CDN 字体依赖，支持离线内网运行）。
- `tests/codeagent.test.ts`：Vitest 单元与端到端集成测试套件。

## 构建、类型检查与测试命令 (Commands & Sensors)

```bash
# 全栈 TypeScript 严格编译与前端生产构建
npm run build

# 非交互运行全部 Vitest 单元与端到端集成测试
npm test

# 仅运行 TypeScript 编译门禁传感器
npm run typecheck
```

## 架构边界与安全不变量 (Architectural Boundaries)

1. **确认前零改动铁律**：在任务状态未进入用户确认 (`approveAndExecute` / `startHillclimbRun` / `applyMissionReflection` / `exportMissionDocsToWorkspace`) 前，严禁对目标工作区执行任何写操作。
2. **本地受信源防护**：`/api/*` 默认仅允许本机回环源 (`127.0.0.1` / `localhost` / `::1`) 或 `CODEAGENT_ALLOWED_ORIGINS` 显式白名单访问，阻断外部网页跨站请求调用本地 CLI。
3. **外部命令零 Shell 注入与无孤儿进程**：CLI 执行器统一通过 `spawn(binary, argsArray)` 传参并通过 `safeWriteStdin` 投递指令；超时或暂停时通过 `terminateProcessTree` 执行进程组 `SIGTERM → SIGKILL` 升级回收。
4. **凭据脱敏与离线自包含**：持久化于 `.data/` 的商业模型 API Key 返回前端时必须保持脱敏状态 (`maskedApiKey`)；前端页面不引用任何外部在线字体或统计脚本。
