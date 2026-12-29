# CodeAgent · 企业级指挥官与 Agent Harness 编排工作台

CodeAgent 是一个遵循 **`Agent = Model + Skills + Harness`** 现代工程范式的研发指挥官系统 (Commander Agent)。用户指定目标目录与研发目标后，指挥官调用商业大模型勘察代码库与 `AGENTS.md` 前馈规约、自动挂载实战 Skills 并生成分步计划；**经用户审阅确认后**，在确定性 Harness 护栏内按班次调度**企业自研类 Codex CLI 工具**完成编码、传感器门禁校验与质量验收闭环。

## 五大核心模块

1. **融合 Cursor `pstack` 的大任务多阶段拆解与全套结构化工程文档体系**
   - **大任务四维吞吐量评估与子任务派生**：吸收 `pstack` (`poteto-mode` / `architect` / `multi-phase-plan` / `sequence-verifiable-units`) 方法论，先定义核心数据形态与模块契约，通过四维吞吐量检查点将大型复杂任务拆分为带依赖拓扑 (DAG) 的多个独立可验证单元 (`workstreams`)，支持**一键派生为多个独立子任务会话**（可并行子任务自动开启独立 Git Worktree 分支互不冲突）。
   - **全生命周期 5 份结构化工程与技术交付文档**（[docSuiteGenerator.ts](src/server/harness/docSuiteGenerator.ts)）：
     1. `01-requirement-and-decomposition.md`：需求是什么、核心数据契约、四维吞吐量评估与多子任务拆解依赖图
     2. `02-implementation-and-decisions.md`：完成是怎么完成的、分步自愈修复经过、技术取舍 (`Tradeoffs`) 与 `show-me-your-work` 可审计决策表 (`decisions.tsv`)
     3. `03-verification-and-blast-radius.md`：最终交付怎么测试怎么样、真实运行面校验命令与退出码矩阵、单一核心安全不变量证明 (`/blast-radius` Level 1-5)
     4. `04-delivery-briefing.md`：`opening-a-pr` 标准一分钟 PR 交付简报与待人工拍板事项 (`/ketchup`)
     5. `05-technical-reference.md`：遵循 Diátaxis 规范的技术架构参考与运维维护手册（支持 AI 深度提炼与一键落盘至项目 `docs/deliverables/` 目录）

2. **Google Antigravity CLI (`agy`) 与通用企业自研 CLI 执行器中心（无须 HTTP 接口）**
   - **原生深度适配 Antigravity CLI (`agy`)**：内置 [agyAdapter.ts](src/server/adapters/agyAdapter.ts)，采用 `agy --input-format stream-json --output-format stream-json` 无头双向 NDJSON 协议，支持本机登录态自动探测 (`agy login --status`)、Gemini Neon / Carbon / Hydrogen / Orchestrator 模型选择、实时工具调用与子代理事件流展示、`--conversation` 会话续接、三档权限与 OS 终端沙箱隔离（`read-only` / `workspace-write` / `full-access`）以及精确的 `thinking_tokens` / `cache_read_tokens` Token 台账计量。
   - **通用企业自研 CLI 适配**：专为「有 CLI 与 Web、无开放 API 接口」的自研类 Codex 工具设计（[universalCliAdapter.ts](src/server/adapters/universalCliAdapter.ts)），同时兼容 Codex CLI 与 Claude Code CLI。
   - 支持配置任意可执行路径、参数模板（`{cwd}`、`{prompt}`、`{promptFile}`、`{model}`、`{sessionId}`）、三种指令投递模式（`stdin` / `arg` / `file`）、ANSI 终端纯文本控制符剥离或 JSONL 事件解析、自定义环境变量与配套 Web 端链接。

3. **现代开源 Agent Harness 6 大确定性工程能力（`src/server/harness/`）**
   - **前馈导航地图 (`AGENTS.md` / `CLAUDE.md`)**：自动发现并按 ~100 行渐进披露原则注入每次规划与执行，支持为存量仓库一键生成 `AGENTS.md`（[repoGuideScanner.ts](src/server/harness/repoGuideScanner.ts)）。
   - **Git Worktree 独立分支沙箱隔离**：开启后自动开辟 `codeagent/task-*` 独立工作树并共享依赖软链，主工作区保持零改动，验收后一键合并回主分支或丢弃（[worktreeManager.ts](src/server/harness/worktreeManager.ts)）。
   - **步骤级时间旅行检查点与一键回滚**：启动前建立 `#0` 基线快照、每步通过后自动封存检查点，随时一键无损还原工作区文件与任务进度（[checkpointManager.ts](src/server/harness/checkpointManager.ts)）。
   - **班次制外部化记忆与上下文压缩**：自动维护 `.codeagent/PROGRESS.md` 与 `feature-list.json`（先过校验再置 `passes: true`），跨步骤使用高信噪比压缩摘要替代冗长历史日志（[progressLedger.ts](src/server/harness/progressLedger.ts)）。
   - **确定性负反馈传感器与受保护路径护栏**：内置禁止修改路径越权写自动还原、Diff 冲突标记与私钥/密钥泄漏扫描，以及项目静态编译传感器（如 `npx tsc --noEmit`、`go vet`）（[sensorAndGuardrail.ts](src/server/harness/sensorAndGuardrail.ts)）。
   - **死循环空转熔断器与 Token 预算上限**：连续重试命中相同报错指纹或零 Diff 空转时立即熔断止损，配合单任务 Token 预算上限防止失控消耗。

4. **内置 11 大实战研发 Skills（含 `pstack` 核心规程）+ 本地 `SKILL.md` 一键扫描导入**
   - 内置契约先行 (OpenSpec)、TDD 红绿重构、系统化根因排障、OWASP 安全加固、最小爆炸半径重构、多语言大厂工程规约、高可靠接口与数据演进、现代前端工艺 8 大实战规程（[builtinSkills.ts](src/server/skills/builtinSkills.ts)）。
   - 支持递归扫描（含软链接）导入 `~/.agents/skills`、`~/.claude/skills`、`~/work/devskill` 等本地 `SKILL.md` 技能目录（[skillStore.ts](src/server/skills/skillStore.ts)）。

5. **多商业大模型原生 API 接入与全链路 Token 计量**
   - 原生内置 **DeepSeek**、**Google Gemini**、**OpenAI (GPT)**、**Anthropic (Claude)** 及**企业兼容网关**驱动（[commercialLlmClient.ts](src/server/llm/commercialLlmClient.ts)），配置 API Key 即可使用并全程统计输入/输出/缓存/推理 Token 台账（[tokenStore.ts](src/server/store/tokenStore.ts)）。

## 快速启动

```bash
git clone git@github.com:crazychengmm/mainagent.git
cd mainagent
npm install

# 构建前端并启动生产单端口服务 (http://127.0.0.1:3456)
npm run build && npm start

# 开发热更新模式 (前端 http://127.0.0.1:5173 + 后端 3456)
npm run dev

# 运行自动化测试套件
npm test
```
