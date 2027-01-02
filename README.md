# CodeAgent · 企业级指挥官与 Agent Harness 编排工作台

CodeAgent 是一个遵循 **`Agent = Model + Skills + Harness`** 工程范式的多会话研发指挥官系统 (Commander Agent)。用户指定目标仓库与研发目标后，指挥官只读勘察代码库与 `AGENTS.md` 前馈规约、挂载实战 Skills、与开发者多轮对齐规格并生成可验证执行计划；**经用户确认授权后**，在确定性 Harness 沙箱与并发护栏内按班次调度 **Google Antigravity CLI (`agy`)、企业自研类 Codex CLI、Codex CLI 或 Claude Code CLI** 完成编码、传感器门禁校验、量化爬山实验与全套工程交付文档沉淀。

## 核心能力矩阵

### 1. 深度融合 Cursor `pstack` 全链路工程体系
- **大任务四维吞吐量评估与 DAG 子任务波次调度**（[workstreamScheduler.ts](src/server/orchestrator/workstreamScheduler.ts)）：遵循 `poteto-mode` / `architect` / `multi-phase-plan` / `sequence-verifiable-units`，先冻结核心数据契约，通过四维吞吐量检查点将复杂需求拆分为带依赖拓扑 (`dependsOnIds`) 的独立子任务 (`workstreams`)，支持一键派生子会话、上游依赖完成与分支合入前置守卫，以及**一键并发启动全部就绪波次子任务**。
- **`pstack Hillclimb` 科学爬山基准实验闭环**（[hillclimbRunner.ts](src/server/harness/hillclimbRunner.ts)、[hillclimbExecutor.ts](src/server/orchestrator/hillclimbExecutor.ts)）：支持配置量化指标命令、分组提取正则、冻结只读跑分脚本防篡改反作弊 (`frozenBenchmarkPaths`)、`Median of N` 多次采样中位数抗噪、回归测试门禁与自动 Keep-or-Revert 检查点回滚，实时绘制 SVG 演进曲线（支持 Log10 跨数量级自适应）并持久化 9 列 `.codeagent/hillclimb.tsv` 实验账本。
- **`pstack /reflect` 结构化防呆经验固化**（[reflectEngine.ts](src/server/harness/reflectEngine.ts)）：自动从不可信会话轨迹、传感器拦截与重试记录中挖掘符合 **6 个月耐久性过滤标准** 的工程教训，经人工审阅勾选后一键编码进目标仓库 `AGENTS.md`、Harness 确定性传感器命令或派生团队可编辑 `Skills`。
- **全生命周期 5 份结构化工程与技术交付文档 + `decisions.tsv`**（[docSuiteGenerator.ts](src/server/harness/docSuiteGenerator.ts)）：
  1. `01-requirement-and-decomposition.md`：需求目标、数据契约、四维吞吐量评估与 Mermaid 子任务依赖图
  2. `02-implementation-and-decisions.md`：分步实现落点、自愈经过、技术取舍与 `decisions.tsv` 可审计决策表
  3. `03-verification-and-blast-radius.md`：实跑校验命令与退出码证据矩阵、单一核心安全不变量证明 (`/blast-radius`)
  4. `04-delivery-briefing.md`：`opening-a-pr` 标准一分钟 PR 交付简报与待人工拍板事项
  5. `05-technical-reference.md`：遵循 Diátaxis 规范的技术架构参考与运维手册（支持 AI 深度提炼与一键落盘至项目 `docs/deliverables/`）

### 2. Antigravity CLI (`agy`) 与企业自研 CLI 执行器接入中心（免 HTTP 接口）
- **原生适配 Google Antigravity CLI (`agy`)**（[agyAdapter.ts](src/server/adapters/agyAdapter.ts)）：采用 `agy --input-format stream-json --output-format stream-json` 无头双向 NDJSON 协议，支持本机登录态探测 (`agy login --status`)、模型与推理强度选择、`--conversation` 会话续接、三档 OS 终端沙箱隔离（`read-only` / `workspace-write` / `danger-full-access`）、macOS `JAVA_HOME` 沙箱自动透传与精确的 `thinking_tokens` / `cache_read_tokens` 计量。
- **通用企业自研 CLI 适配**（[universalCliAdapter.ts](src/server/adapters/universalCliAdapter.ts)）：专为「有 CLI 与 Web、无开放 API 接口」的企业内部类 Codex 工具设计，同时内置 OpenAI Codex CLI 与 Claude Code CLI 适配器。支持自定义参数模板、三种指令投递模式（`stdin` / `arg` / `file`）、ANSI 控制符剥离与 `SIGTERM → SIGKILL` 进程树级联清理（[processUtils.ts](src/server/adapters/processUtils.ts)）。

### 3. 确定性 Agent Harness 护栏、直通验收与五层黑匣子排障
- **确定性工程外壳**（`src/server/harness/`）：
  - **Git Worktree 分支沙箱隔离**（[worktreeManager.ts](src/server/harness/worktreeManager.ts)）：同目录多会话并发执行时自动升级为独立 Worktree 分支隔离，验收后一键无冲突合入主分支或丢弃。
  - **步骤级时间旅行检查点**（[checkpointManager.ts](src/server/harness/checkpointManager.ts)）：执行前自动封存 `#0` 基线快照，每步验收后自动存档，随时无损还原文件并清理新增空目录。
  - **确定性绿灯步骤直通验收 (Fast-Pass)**（[commanderBrain.ts](src/server/orchestrator/commanderBrain.ts)）：当执行器成功退出、前置传感器全绿、实跑校验命令 `exitCode === 0` 且变更文件严格收敛于声明目标范围时，免除冗余的大模型二次验收调用，显著降低 TDD 步骤延迟与 Token 消耗；一旦无校验命令或改动越出目标文件范围则自动升级为完整大模型 Diff 审查。
  - **有界全局 CLI 并发槽位信号量**（[workerSemaphore.ts](src/server/orchestrator/workerSemaphore.ts)）：支持配置全局最大并发 CLI 槽位（默认 `3` 路并发），波次批量启动子任务时自动 FIFO 排队调度，防止多子进程压垮本机 CPU/内存。
  - **受保护路径自动还原、密钥/冲突扫描传感器与死循环熔断器**（[sensorAndGuardrail.ts](src/server/harness/sensorAndGuardrail.ts)）。
- **五层因果归因与班次黑匣子追溯中心**（[forensicsAnalyzer.ts](src/server/harness/forensicsAnalyzer.ts)、[TraceForensicsView.tsx](src/client/components/TraceForensicsView.tsx)）：自动将异常定界至「需求与指令层 / CLI 执行层 / 传感器护栏层 / 实跑测试层 / 指挥官验收与熔断层」，完整留存每班次原始下发 Prompt、重试纠偏差异、一键复制 `agy --conversation` 终端现场接管命令与一键回滚故障前快照。

### 4. 内置 12 大实战研发 Skills + 本地 `SKILL.md` 软链递归扫描
- 内置 `pstack` 全流程工程拆解、爆炸半径安全不变量证明、Diátaxis 技术文档写作、Hillclimb 科学基准爬山、OpenSpec 契约先行、TDD 红绿重构、系统化根因排障、OWASP 安全加固、最小爆炸半径重构、多语言大厂工程规约、高可靠接口与数据演进、现代前端工艺 12 大实战规程（[builtinSkills.ts](src/server/skills/builtinSkills.ts)）。
- 支持递归扫描（含软链接）导入 `~/.agents/skills`、`~/.claude/skills`、`~/work/devskill` 等本地 `SKILL.md` 目录（[skillStore.ts](src/server/skills/skillStore.ts)）。

### 5. 多商业大模型接入、FinOps 成本估算与多会话全局快捷键
- 原生接入 **DeepSeek**、**Google Gemini**、**OpenAI (GPT)**、**Anthropic (Claude)** 及**企业兼容网关**（[commercialLlmClient.ts](src/server/llm/commercialLlmClient.ts)），内置指数退避重试与全链路输入/输出/缓存命中/推理 Token 账本与成本估算（[ModelsAndTokensModal.tsx](src/client/components/ModelsAndTokensModal.tsx)）。
- **全局工作台快捷键**：
  - `Cmd / Ctrl + K`：打开/关闭全局多会话并发与健康调度矩阵
  - `Cmd / Ctrl + B`：折叠/展开左侧多会话管理树
  - `Cmd / Ctrl + \`：切换右侧工作台宽屏专注阅读模式
  - `Esc`：关闭当前弹窗

## 快速启动

```bash
git clone git@github.com:crazychengmm/mainagent.git
cd mainagent
npm install

# 构建全栈产物并启动单端口服务 (http://127.0.0.1:3456)
npm run build && npm start

# 开发热更新模式 (前端 http://127.0.0.1:5173 + 后端 3456)
npm run dev

# 运行全套自动化单元与集成测试
npm test
```
