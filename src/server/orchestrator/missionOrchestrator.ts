import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ApplyReflectionResult,
  ChatMessage,
  DialogueMode,
  ExecutionPlan,
  HarnessConfig,
  HillclimbConfig,
  Mission,
  MissionConfig,
  MissionReflectionReport,
  PlanStep,
  StepAttempt,
  TokenCallRecord,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import { CheckpointManager } from '../harness/checkpointManager.js';
import {
  appendDecisionLog,
  exportDocumentationSuiteToRepo,
  syncMissionDocumentationSuite,
} from '../harness/docSuiteGenerator.js';
import { buildMissionForensicsReport } from '../harness/forensicsAnalyzer.js';
import { syncExternalizedProgressLedger } from '../harness/progressLedger.js';
import { applyApprovedReflections } from '../harness/reflectEngine.js';
import { scanRepositoryGuides } from '../harness/repoGuideScanner.js';
import {
  computeErrorFingerprint,
  detectDoomLoopThrashing,
  runBackpressureSensorPipeline,
} from '../harness/sensorAndGuardrail.js';
import { WorktreeManager } from '../harness/worktreeManager.js';
import type { CommercialLlmClient } from '../llm/commercialLlmClient.js';
import type { SkillStore } from '../skills/skillStore.js';
import type { MissionStore } from '../store/missionStore.js';
import type { SettingsStore } from '../store/settingsStore.js';
import {
  accumulateMissionTokenCall,
  createEmptyMissionTokenSummary,
  type TokenStore,
} from '../store/tokenStore.js';
import {
  buildWorkspaceContextSummary,
  captureGitCommitDiff,
  captureWorkspaceBaseline,
  captureWorkspaceDiff,
  readReferencedWorkspaceFiles,
  resolveWorkspacePath,
  runVerificationCommand,
  validateOrCreateWorkspace,
  type WorkspaceBaseline,
} from '../workspace/workspaceInspector.js';
import { CommanderBrain } from './commanderBrain.js';
import {
  executeHillclimbLoop,
  normalizeHillclimbConfig,
} from './hillclimbExecutor.js';
import { WorkerSlotSemaphore } from './workerSemaphore.js';
import {
  findUpstreamWorkstreamBlockers,
  spawnWorkstreamChildMissions,
} from './workstreamScheduler.js';

export interface CreateMissionInput {
  goal: string;
  workspacePath: string;
  createWorkspaceIfMissing?: boolean;
  skipClarification?: boolean;
  dialogueMode?: DialogueMode;
  attachedFiles?: string[];
  config?: Partial<Omit<MissionConfig, 'harness'>> & {
    harness?: Partial<HarnessConfig>;
  };
}

const MAX_CACHED_BASELINES = 16;

export class MissionOrchestrator {
  private readonly brain: CommanderBrain;
  private readonly worktreeManager: WorktreeManager;
  private readonly checkpointManager: CheckpointManager;
  private readonly workerSemaphore: WorkerSlotSemaphore;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly baselines = new Map<string, WorkspaceBaseline>();
  private readonly pendingGuidance = new Map<string, string>();

  constructor(
    private readonly missionStore: MissionStore,
    private readonly settingsStore: SettingsStore,
    private readonly adapters: AdapterRegistry,
    llmClient: CommercialLlmClient,
    private readonly skillStore: SkillStore,
    private readonly tokenStore: TokenStore,
    dataDir: string
  ) {
    this.brain = new CommanderBrain(adapters, llmClient, skillStore, tokenStore);
    this.worktreeManager = new WorktreeManager(dataDir);
    this.checkpointManager = new CheckpointManager(dataDir);
    this.workerSemaphore = new WorkerSlotSemaphore(async () => {
      const s = await this.settingsStore.getPublicSettings();
      return s.maxConcurrentWorkers;
    });
  }

  getWorkerPoolStatus(): { activeWorkers: number; queuedWorkers: number } {
    return {
      activeWorkers: this.workerSemaphore.activeCount,
      queuedWorkers: this.workerSemaphore.queuedCount,
    };
  }

  private async ensureMissionBaseline(
    missionId: string,
    executionPath: string
  ): Promise<WorkspaceBaseline> {
    const existing = this.baselines.get(missionId);
    if (existing) {
      // Refresh LRU insertion order
      this.baselines.delete(missionId);
      this.baselines.set(missionId, existing);
      return existing;
    }
    const captured = await captureWorkspaceBaseline(executionPath);
    if (this.baselines.size >= MAX_CACHED_BASELINES) {
      const oldestKey = this.baselines.keys().next().value;
      if (oldestKey !== undefined && !this.isMissionRunning(oldestKey)) {
        this.baselines.delete(oldestKey);
      }
    }
    this.baselines.set(missionId, captured);
    return captured;
  }

  private evictMissionMemory(missionId: string): void {
    this.baselines.delete(missionId);
    this.workerSemaphore.cancelQueuedMission(missionId);
    const prefix = `${missionId}:`;
    for (const key of this.pendingGuidance.keys()) {
      if (key.startsWith(prefix)) {
        this.pendingGuidance.delete(key);
      }
    }
  }

  isMissionRunning(missionId: string): boolean {
    return this.activeControllers.has(missionId);
  }

  private releaseController(missionId: string, controller: AbortController): void {
    if (this.activeControllers.get(missionId) === controller) {
      this.activeControllers.delete(missionId);
    }
  }

  async createMission(input: CreateMissionInput): Promise<Mission> {
    const goal = input.goal.trim();
    if (!goal) {
      throw new Error('请输入你的研发想法或第一轮指令');
    }

    const wsInfo = await validateOrCreateWorkspace(
      input.workspacePath,
      Boolean(input.createWorkspaceIfMissing)
    );
    if (!wsInfo.exists) {
      throw new Error(`目标工作目录不存在: ${wsInfo.resolvedPath}（可勾选自动创建目录）`);
    }

    const defaults = await this.settingsStore.getPublicSettings();
    const { info: repoGuide } = await scanRepositoryGuides(wsInfo.resolvedPath);

    const mergedHarness: HarnessConfig = {
      ...defaults.defaultHarness,
      ...(input.config?.harness ?? {}),
    };

    if (
      mergedHarness.enableBackpressureSensors &&
      mergedHarness.customSensorCommands.length === 0 &&
      repoGuide.detectedSensors.length > 0
    ) {
      mergedHarness.customSensorCommands = [...repoGuide.detectedSensors];
    }

    const mode: DialogueMode = input.skipClarification
      ? 'plan_now'
      : input.dialogueMode ?? 'co_design';

    const now = new Date().toISOString();
    const firstUserMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: goal,
      createdAt: now,
      dialogueMode: mode,
      attachedFiles: input.attachedFiles,
    };

    const mission: Mission = {
      id: crypto.randomUUID(),
      title: cleanInitialSessionTitle(goal),
      goal,
      workspacePath: wsInfo.resolvedPath,
      executionPath: wsInfo.resolvedPath,
      status: 'drafting_plan',
      createdAt: now,
      updatedAt: now,
      config: {
        workerAdapter: input.config?.workerAdapter ?? defaults.defaultWorkerAdapter,
        sandboxMode: input.config?.sandboxMode ?? defaults.defaultSandboxMode,
        commanderEngine: input.config?.commanderEngine ?? defaults.commanderEngine,
        commanderProviderId: input.config?.commanderProviderId ?? defaults.activeProviderId,
        commanderModel: input.config?.commanderModel ?? defaults.activeCommanderModel,
        skillMode: input.config?.skillMode ?? defaults.defaultSkillMode,
        selectedSkillIds: input.config?.selectedSkillIds ?? [],
        executionPace: input.config?.executionPace ?? defaults.defaultExecutionPace,
        maxRetriesPerStep: input.config?.maxRetriesPerStep ?? defaults.defaultMaxRetriesPerStep,
        reuseWorkerSessionOnRetry:
          input.config?.reuseWorkerSessionOnRetry ?? defaults.reuseWorkerSessionOnRetry,
        workerModel: input.config?.workerModel ?? (defaults.workerModel || undefined),
        harness: mergedHarness,
      },
      messages: [firstUserMsg],
      planVersion: 0,
      currentStepIndex: 0,
      events: [],
      tokenUsage: createEmptyMissionTokenSummary(),
      checkpoints: [],
      decisionTrail: [],
      repoGuide,
    };

    appendDecisionLog(mission, {
      phase: 'start',
      decision: `启动新研发会话: ${mission.title}`,
      why: `目标工作区 ${wsInfo.resolvedPath}，对话姿态 ${mode}`,
      evidence: repoGuide.hasAgentsMd ? 'AGENTS.md detected' : wsInfo.resolvedPath,
      result: 'session initialized',
    });

    await this.missionStore.save(mission);
    const engineDesc =
      mission.config.commanderEngine === 'commercial-llm'
        ? `${mission.config.commanderProviderId.toUpperCase()} · ${mission.config.commanderModel}`
        : '本地 CLI 只读引擎';

    await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
      kind: 'commander_thought',
      title: `指挥官 (${engineDesc}) 已进入会话，正在结合代码库分析第 1 轮消息`,
      detail: `工作区: ${wsInfo.resolvedPath} · 对话模式: ${formatDialogueMode(mode)}`,
    });

    void this.processConversationTurn(mission.id, {
      dialogueMode: mode,
      attachedFiles: input.attachedFiles ?? [],
      userText: goal,
    });

    return mission;
  }

  /**
   * Core Multi-Turn Conversation Endpoint:
   * Allows infinite back-and-forth turns during requirement interviewing, spec co-design,
   * mid-execution step gating / pausing, and post-completion Round 2/3 iterations!
   */
  async sendConversationMessage(
    missionId: string,
    params: {
      message: string;
      dialogueMode?: DialogueMode;
      attachedFiles?: string[];
      interruptIfRunning?: boolean;
    }
  ): Promise<Mission> {
    let mission = await this.requireMission(missionId);
    const text = params.message.trim();
    if (!text) {
      throw new Error('发送的消息不能为空');
    }

    if (this.isMissionRunning(missionId)) {
      if (params.interruptIfRunning) {
        mission = await this.pauseMission(missionId);
      } else {
        throw new Error('指挥官或执行器正在运行中，可点击「暂停并插话」中断当前操作');
      }
    }

    const mode: DialogueMode = params.dialogueMode ?? 'co_design';
    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
      dialogueMode: mode,
      attachedFiles: params.attachedFiles,
    };

    mission.messages.push(userMsg);
    mission.status = 'drafting_plan';
    mission.errorMessage = undefined;
    await this.missionStore.save(mission);

    const turnIdx = mission.messages.filter((m) => m.role === 'user').length;
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'chat_updated',
      title: `第 ${turnIdx} 轮对话：指挥官正在阅读相关代码并推演方案`,
      detail: text.slice(0, 200),
    });

    void this.processConversationTurn(missionId, {
      dialogueMode: mode,
      attachedFiles: params.attachedFiles ?? [],
      userText: text,
    });

    return mission;
  }

  async submitClarificationAnswers(
    missionId: string,
    answers: Record<string, string>,
    skipWithDefaults = false
  ): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    const lines: string[] = [];

    if (skipWithDefaults && mission.clarifications) {
      for (const q of mission.clarifications) {
        const val = answers[q.id] || q.recommendedAnswer || q.options[0] || '推荐方案';
        lines.push(`- ${q.question}：${val}`);
      }
    } else {
      for (const q of mission.clarifications ?? []) {
        if (answers[q.id]) {
          lines.push(`- ${q.question}：${answers[q.id]}`);
        }
      }
      if (lines.length === 0) {
        for (const [k, v] of Object.entries(answers)) {
          lines.push(`- ${k}：${v}`);
        }
      }
    }

    const formattedReply =
      lines.length > 0
        ? `我对上述问题的选择确认如下：\n${lines.join('\n')}`
        : '请全部按照推荐工程默认方案收敛定稿计划。';

    return this.sendConversationMessage(missionId, {
      message: formattedReply,
      dialogueMode: skipWithDefaults ? 'plan_now' : 'co_design',
    });
  }

  async revisePlan(missionId: string, feedback: string): Promise<Mission> {
    return this.sendConversationMessage(missionId, {
      message: feedback,
      dialogueMode: 'co_design',
    });
  }

  async addFollowUpGoal(missionId: string, followUpInstruction: string): Promise<Mission> {
    return this.sendConversationMessage(missionId, {
      message: followUpInstruction,
      dialogueMode: 'co_design',
    });
  }

  async updatePlanAndConfig(
    missionId: string,
    patch: {
      plan?: ExecutionPlan;
      config?: Partial<Omit<MissionConfig, 'harness'>> & { harness?: Partial<HarnessConfig> };
    }
  ): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      throw new Error('任务执行中无法直接覆盖计划，请先暂停任务');
    }

    if (patch.plan) {
      if (!Array.isArray(patch.plan.steps) || patch.plan.steps.length === 0) {
        throw new Error('执行计划至少需要包含 1 个步骤');
      }
      mission.plan = {
        ...patch.plan,
        activatedSkillIds: Array.isArray(patch.plan.activatedSkillIds)
          ? patch.plan.activatedSkillIds
          : mission.plan?.activatedSkillIds ?? [],
        steps: patch.plan.steps.map((s) => ({
          ...s,
          id: s.id || `step-${crypto.randomUUID().slice(0, 8)}`,
          status: s.status || 'pending',
          attempts: s.attempts || [],
        })),
      };
    }

    if (patch.config) {
      const { harness: harnessPatch, ...restCfg } = patch.config;
      mission.config = {
        ...mission.config,
        ...restCfg,
        harness: harnessPatch
          ? { ...mission.config.harness, ...harnessPatch }
          : mission.config.harness,
      };
    }

    await this.missionStore.save(mission);
    return mission;
  }

  async approveAndExecute(
    missionId: string,
    options?: { ignoreDependencies?: boolean }
  ): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      return mission;
    }
    if (!mission.plan || mission.plan.steps.length === 0) {
      throw new Error('当前会话尚未生成分步执行计划，请先在左侧对话中点击「生成可执行计划」');
    }

    if (!options?.ignoreDependencies) {
      const depBlockers = await this.checkUpstreamWorkstreamBlockers(mission);
      if (depBlockers.length > 0) {
        throw new Error(
          `前置依赖守卫拦截：当前子任务存在未就绪的上游依赖单元 — ${depBlockers.join(
            '；'
          )}。请先完成并合入上游依赖（若需强制并行可在计划页选择忽略依赖启动）。`
        );
      }
    }

    const nextIdx = mission.plan.steps.findIndex(
      (s) => s.status !== 'completed' && s.status !== 'skipped'
    );
    if (nextIdx === -1) {
      throw new Error('当前计划的所有步骤均已执行完成。可在左侧对话框提出新需求生成下一轮增量步骤。');
    }

    const workerAdapter = await this.adapters.get(mission.config.workerAdapter);
    const health = await workerAdapter.detect();
    if (!health.available) {
      throw new Error(
        `所选执行器「${health.label}」尚未就绪（未找到对应 CLI 可执行文件）。请点击顶部「执行器中心」配置你们自研 CLI 的程序路径，或切换至其他已就绪的执行器。`
      );
    }

    // Multi-session concurrent write-collision detection on same directory
    const conflictingSession = await this.findConcurrentExecutingSession(
      mission.id,
      mission.executionPath
    );

    if ((mission.config.harness.useGitWorktree || conflictingSession) && !mission.worktree) {
      const wtRes = await this.worktreeManager.createIsolatedWorktree(
        mission.workspacePath,
        mission.id
      );
      if (wtRes.info) {
        mission.worktree = wtRes.info;
        mission.executionPath = wtRes.info.worktreePath;
        const autoReason = conflictingSession
          ? `检测到同目录另一会话「${conflictingSession.title}」正在并发执行，已自动升级为独立 Git Worktree 分支并行隔离`
          : `Harness 已建立独立 Git Worktree 沙箱分支`;
        appendDecisionLog(mission, {
          phase: 'worktree',
          decision: `创建独立 Git Worktree 分支 ${wtRes.info.branchName}`,
          why: conflictingSession
            ? `消除与并发运行会话 ${conflictingSession.id.slice(0, 8)} 的共享目录写冲突`
            : '隔离任务变更，保障主工作区零污染',
          evidence: wtRes.info.worktreePath,
          result: 'worktree active',
        });
        mission.messages.push({
          id: crypto.randomUUID(),
          role: 'system',
          content: `${autoReason} (${wtRes.info.branchName})，多会话并行互不干扰。`,
          createdAt: new Date().toISOString(),
        });
        await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
          kind: 'status_changed',
          title: `${autoReason}: ${wtRes.info.branchName}`,
          detail: `隔离路径: ${wtRes.info.worktreePath}`,
        });
      } else if (conflictingSession) {
        throw new Error(
          `目录 ${mission.executionPath} 当前已有会话「${conflictingSession.title}」正在并发执行写入，且无法创建 Git Worktree (${wtRes.fallbackReason})。为防止多会话同时覆盖同一份代码，请先等待或暂停另一会话，或初始化 Git 仓库后并行执行。`
        );
      } else if (wtRes.fallbackReason) {
        await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
          kind: 'worker_warning',
          title: 'Git Worktree 隔离降级提示',
          detail: wtRes.fallbackReason,
        });
      }
    }

    mission.status = 'executing';
    mission.errorMessage = undefined;
    mission.currentStepIndex = nextIdx;

    mission.messages.push({
      id: crypto.randomUUID(),
      role: 'system',
      content:
        mission.config.executionPace === 'step_by_step'
          ? `已授权启动执行（逐步骤卡点确认模式：将先执行第 ${nextIdx + 1} 步「${mission.plan.steps[nextIdx].title}」，验收后暂停向你汇报）。`
          : `已确认方案 (Plan v${mission.planVersion || 1})，授权「${workerAdapter.label}」按步骤自动执行并验收。`,
      createdAt: new Date().toISOString(),
    });

    appendDecisionLog(mission, {
      phase: 'approve',
      decision: `授权执行器 ${workerAdapter.label} 从第 ${nextIdx + 1} 步启动执行`,
      why: `用户确认 Plan v${mission.planVersion || 1}（推进节奏: ${mission.config.executionPace}）`,
      evidence: `plan-v${mission.planVersion || 1}, step ${nextIdx + 1}/${mission.plan.steps.length}`,
      result: 'execution started',
    });
    await syncMissionDocumentationSuite(mission);

    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
      kind: 'status_changed',
      title: `已授权「${workerAdapter.label}」开始执行任务 (从第 ${nextIdx + 1} 步起)`,
    });

    void this.runExecutionLoop(mission.id);
    return mission;
  }

  async pauseMission(missionId: string): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    const controller = this.activeControllers.get(missionId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(missionId);
    }
    if (mission.status === 'executing' || mission.status === 'drafting_plan') {
      if (mission.hillclimb?.status === 'running') {
        mission.hillclimb.status = 'paused';
        mission.hillclimb.finishedAt = new Date().toISOString();
      }
      mission.status = mission.plan ? 'paused' : 'discussing';
      mission.messages.push({
        id: crypto.randomUUID(),
        role: 'system',
        content: '运行已暂停。你可以在下方对话框与指挥官沟通调整后续计划，或随时恢复执行。',
        createdAt: new Date().toISOString(),
      });
      await this.missionStore.save(mission);
      await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
        kind: 'status_changed',
        title: '任务已由用户暂停',
      });
    }
    return mission;
  }

  async rollbackMissionToCheckpoint(missionId: string, checkpointId: string): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      throw new Error('请先暂停运行中的任务后再执行检查点回滚');
    }

    const cp = mission.checkpoints.find((c) => c.id === checkpointId);
    if (!cp) {
      throw new Error('找不到指定的检查点');
    }

    const { restoredCount, deletedCount } = await this.checkpointManager.rollbackToCheckpoint(
      mission.executionPath,
      cp
    );

    if (mission.plan) {
      for (let i = 0; i < mission.plan.steps.length; i++) {
        if (i > cp.stepIndex) {
          mission.plan.steps[i].status = 'pending';
          mission.plan.steps[i].attempts = [];
        } else if (i === cp.stepIndex && cp.stepIndex >= 0) {
          mission.plan.steps[i].status = 'completed';
        }
      }
      const nextPending = mission.plan.steps.findIndex((s) => s.status === 'pending');
      mission.currentStepIndex = nextPending >= 0 ? nextPending : 0;
    }

    const cpPos = mission.checkpoints.findIndex((c) => c.id === checkpointId);
    if (cpPos >= 0) {
      mission.checkpoints = mission.checkpoints.slice(0, cpPos + 1);
    }

    mission.latestDiff = await captureWorkspaceDiff(
      mission.executionPath,
      this.baselines.get(missionId)
    );
    mission.progressMarkdown = await syncExternalizedProgressLedger(mission);
    mission.status = mission.plan?.steps.every((s) => s.status === 'completed')
      ? 'completed'
      : 'paused';
    mission.errorMessage = undefined;

    mission.messages.push({
      id: crypto.randomUUID(),
      role: 'system',
      content: `已将工作区无损回滚至检查点「${cp.label}」（还原 ${restoredCount} 个文件，清理新增文件 ${deletedCount} 个）。你可以在对话中与指挥官重新调整后续步骤。`,
      createdAt: new Date().toISOString(),
    });

    appendDecisionLog(mission, {
      phase: 'rollback',
      decision: `时间旅行回滚至检查点「${cp.label}」`,
      why: '撤销后续不理想变更并从已知健康快照点重新推演',
      evidence: `${cp.id} (restored=${restoredCount}, deleted=${deletedCount})`,
      result: 'reverted',
    });
    await syncMissionDocumentationSuite(mission);

    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'checkpoint_saved',
      title: `已时间旅行回滚至检查点: ${cp.label}`,
      detail: `精确还原 ${restoredCount} 个文件，清理后续新增文件 ${deletedCount} 个。`,
    });
    return mission;
  }

  async mergeWorktree(missionId: string): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      throw new Error('请等待执行结束或先暂停任务后再合并分支');
    }
    if (!mission.worktree || mission.worktree.status !== 'active') {
      throw new Error('当前任务没有处于活跃状态的 Git Worktree 隔离分支');
    }

    mission.worktree = await this.worktreeManager.mergeWorktreeToBase(
      mission.worktree,
      mission.title
    );
    mission.executionPath = mission.workspacePath;
    mission.latestDiff = await this.resolveEffectiveMissionDiff(mission);
    appendDecisionLog(mission, {
      phase: 'worktree',
      decision: `将隔离分支 ${mission.worktree.branchName} 合并回主分支 ${mission.worktree.baseBranch}`,
      why: '隔离沙箱验收完成，正式合入目标仓库主工作树',
      evidence: `${mission.worktree.branchName} -> ${mission.worktree.baseBranch}`,
      result: 'merged',
    });
    await syncMissionDocumentationSuite(mission);
    mission.messages.push({
      id: crypto.randomUUID(),
      role: 'system',
      content: `已将隔离工作树分支 ${mission.worktree.branchName} 合并回主工作目录 (${mission.worktree.baseBranch})。`,
      createdAt: new Date().toISOString(),
    });
    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'status_changed',
      title: `已将隔离分支 ${mission.worktree.branchName} 合并回主工作区`,
    });
    return mission;
  }

  async discardWorktree(missionId: string): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      await this.pauseMission(missionId);
    }
    if (!mission.worktree || mission.worktree.status !== 'active') {
      throw new Error('当前任务没有处于活跃状态的 Git Worktree 隔离分支');
    }

    mission.worktree = await this.worktreeManager.discardWorktree(mission.worktree);
    mission.executionPath = mission.workspacePath;
    appendDecisionLog(mission, {
      phase: 'worktree',
      decision: `丢弃隔离工作树分支 ${mission.worktree.branchName}`,
      why: '放弃沙箱实验改动，保持主工作树原状',
      evidence: mission.worktree.branchName,
      result: 'discarded',
    });
    await syncMissionDocumentationSuite(mission);
    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'status_changed',
      title: `已丢弃隔离工作树 ${mission.worktree.branchName}，主工作区保持原状`,
    });
    return mission;
  }

  async inspectWorkspaceGuides(rawWorkspacePath: string): Promise<{
    resolvedPath: string;
    guideInfo: Awaited<ReturnType<typeof scanRepositoryGuides>>['info'];
    existingAgentsMd: string;
  }> {
    const resolvedPath = resolveWorkspacePath(rawWorkspacePath);
    const { info } = await scanRepositoryGuides(resolvedPath);
    const existingAgentsMd = await fs
      .readFile(path.join(resolvedPath, 'AGENTS.md'), 'utf8')
      .catch(() => '');
    return { resolvedPath, guideInfo: info, existingAgentsMd };
  }

  async generateWorkspaceAgentsMd(rawWorkspacePath: string): Promise<{
    resolvedPath: string;
    markdown: string;
  }> {
    const resolvedPath = resolveWorkspacePath(rawWorkspacePath);
    const workspaceContext = await buildWorkspaceContextSummary(resolvedPath);
    const defaults = await this.settingsStore.getPublicSettings();
    const markdown = await this.brain.generateAgentsMdDraft({
      workspacePath: resolvedPath,
      workspaceContext,
      config: {
        workerAdapter: defaults.defaultWorkerAdapter,
        sandboxMode: 'read-only',
        commanderEngine: defaults.commanderEngine,
        commanderProviderId: defaults.activeProviderId,
        commanderModel: defaults.activeCommanderModel,
        skillMode: 'auto',
        selectedSkillIds: [],
        executionPace: 'auto_all',
        maxRetriesPerStep: 1,
        reuseWorkerSessionOnRetry: false,
        harness: defaults.defaultHarness,
      },
    });
    return { resolvedPath, markdown };
  }

  async saveWorkspaceAgentsMd(rawWorkspacePath: string, content: string): Promise<void> {
    const resolvedPath = resolveWorkspacePath(rawWorkspacePath);
    await fs.writeFile(path.join(resolvedPath, 'AGENTS.md'), `${content.trim()}\n`, 'utf8');
  }

  async deleteMissionResources(missionId: string): Promise<void> {
    this.evictMissionMemory(missionId);
    const mission = await this.missionStore.get(missionId);
    if (mission?.worktree?.status === 'active') {
      await this.worktreeManager.discardWorktree(mission.worktree).catch(() => undefined);
    }
    await this.checkpointManager.deleteMissionCheckpoints(missionId);
  }

  async interveneOnStep(
    missionId: string,
    action: 'retry' | 'skip',
    guidance?: string
  ): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      throw new Error('任务正在运行中');
    }
    if (!mission.plan) {
      throw new Error('任务没有执行计划');
    }

    const step = mission.plan.steps[mission.currentStepIndex];
    if (!step) {
      throw new Error('未找到当前待处理步骤');
    }

    if (action === 'skip') {
      step.status = 'skipped';
      mission.messages.push({
        id: crypto.randomUUID(),
        role: 'system',
        content: `已跳过步骤「${step.title}」，继续推进后续流程。`,
        createdAt: new Date().toISOString(),
      });
      await this.missionStore.save(mission);
      return this.approveAndExecute(missionId);
    }

    step.status = 'pending';
    if (guidance && guidance.trim()) {
      this.pendingGuidance.set(`${missionId}:${step.id}`, guidance.trim());
      mission.messages.push({
        id: crypto.randomUUID(),
        role: 'user',
        content: `[针对步骤「${step.title}」的修复指示]: ${guidance.trim()}`,
        createdAt: new Date().toISOString(),
      });
    }
    await this.missionStore.save(mission);
    return this.approveAndExecute(missionId);
  }

  async refreshDiff(missionId: string): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    mission.latestDiff = await this.resolveEffectiveMissionDiff(mission);
    await this.missionStore.save(mission);
    return mission;
  }

  async updateMissionMetadata(
    missionId: string,
    patch: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      tags?: string[];
    }
  ): Promise<Mission> {
    let mission = await this.requireMission(missionId);
    if (patch.archived === true && this.isMissionRunning(missionId)) {
      mission = await this.pauseMission(missionId);
    }
    if (patch.title !== undefined && patch.title.trim()) {
      mission.title = patch.title.trim().slice(0, 80);
    }
    if (patch.pinned !== undefined) {
      mission.pinned = patch.pinned;
    }
    if (patch.archived !== undefined) {
      mission.archived = patch.archived;
      if (patch.archived) {
        this.evictMissionMemory(missionId);
      }
    }
    if (patch.tags !== undefined) {
      mission.tags = patch.tags.map((t) => t.trim()).filter(Boolean).slice(0, 8);
    }
    await this.missionStore.save(mission);
    return mission;
  }

  async forkMission(missionId: string, customTitle?: string): Promise<Mission> {
    const source = await this.requireMission(missionId);
    const now = new Date().toISOString();
    const newId = crypto.randomUUID();

    const clonedPlan: ExecutionPlan | undefined = source.plan
      ? {
          ...source.plan,
          version: 1,
          activatedSkillIds: [...(source.plan.activatedSkillIds ?? [])],
          risksAndBoundaries: [...(source.plan.risksAndBoundaries ?? [])],
          steps: source.plan.steps.map((s) => ({
            ...s,
            id: `step-${crypto.randomUUID().slice(0, 8)}`,
            targetFiles: [...s.targetFiles],
            acceptanceCriteria: [...s.acceptanceCriteria],
            skillIds: s.skillIds ? [...s.skillIds] : undefined,
            status: 'pending' as const,
            attempts: [],
          })),
        }
      : undefined;

    const forked: Mission = {
      id: newId,
      parentMissionId: source.id,
      title: customTitle?.trim() || `${source.title} (分叉方案)`,
      goal: source.goal,
      workspacePath: source.workspacePath,
      executionPath: source.workspacePath,
      status: clonedPlan ? 'awaiting_approval' : 'discussing',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      tags: [...(source.tags ?? [])],
      config: {
        ...source.config,
        selectedSkillIds: [...source.config.selectedSkillIds],
        harness: {
          ...source.config.harness,
          // Default forked session to useGitWorktree=true so parallel explorations stay isolated!
          useGitWorktree: true,
          customSensorCommands: [...source.config.harness.customSensorCommands],
          protectedPaths: [...source.config.harness.protectedPaths],
        },
      },
      messages: [
        ...source.messages.map((m) => ({ ...m, id: crypto.randomUUID() })),
        {
          id: crypto.randomUUID(),
          role: 'system',
          content: `已从会话「${source.title}」分叉创建并行探索会话，已完整继承前序多轮对话与 Spec 规格书，并默认开启 Git Worktree 分支隔离以便安全对比不同实现路线。`,
          createdAt: now,
        },
      ],
      spec: source.spec
        ? {
            ...source.spec,
            confirmedDecisions: [...source.spec.confirmedDecisions],
            edgeCasesAndConstraints: [...source.spec.edgeCasesAndConstraints],
            openQuestions: [...source.spec.openQuestions],
            updatedAt: now,
          }
        : undefined,
      plan: clonedPlan,
      planVersion: clonedPlan ? 1 : 0,
      currentStepIndex: 0,
      events: [
        {
          id: crypto.randomUUID(),
          timestamp: now,
          kind: 'status_changed',
          title: `从会话「${source.title}」分叉建立新会话`,
        },
      ],
      tokenUsage: createEmptyMissionTokenSummary(),
      checkpoints: [],
      decisionTrail: [
        ...(source.decisionTrail ?? []),
        {
          ts: now,
          phase: 'fork',
          decision: `从母会话 ${source.id.slice(0, 8)} 分叉并行探索路线`,
          why: '开启独立 Git Worktree 沙箱对比不同架构或实现方案',
          evidence: `parent=${source.id.slice(0, 8)}`,
          result: 'forked',
        },
      ],
      repoGuide: source.repoGuide,
    };

    await syncMissionDocumentationSuite(forked);
    await this.missionStore.save(forked);
    return forked;
  }

  /**
   * Spawns decomposed pstack workstreams into linked child sessions in the Multi-Session Fleet.
   * Independent workstreams default to isolated Git Worktree branches so they can run in parallel.
   */
  async spawnWorkstreamMissions(
    parentMissionId: string,
    workstreamIds?: string[]
  ): Promise<{ parentMission: Mission; spawnedMissions: Mission[] }> {
    const parent = await this.requireMission(parentMissionId);
    return spawnWorkstreamChildMissions({
      parent,
      workstreamIds,
      missionStore: this.missionStore,
    });
  }

  /**
   * Checks whether a spawned child workstream session has any unfinished or unmerged upstream dependencies.
   */
  async checkUpstreamWorkstreamBlockers(mission: Mission): Promise<string[]> {
    return findUpstreamWorkstreamBlockers(mission, this.missionStore);
  }

  /**
   * Concurrently launches all spawned child workstream sessions whose upstream dependencies are satisfied.
   */
  async launchReadyWorkstreamMissions(parentMissionId: string): Promise<{
    parentMission: Mission;
    launchedMissionIds: string[];
    blockedReasons: string[];
  }> {
    const parent = await this.requireMission(parentMissionId);
    const workstreams = parent.spec?.workstreams ?? [];
    if (workstreams.length === 0) {
      throw new Error('当前任务尚未包含多子任务拆解单元 (Workstreams)');
    }

    const launchedMissionIds: string[] = [];
    const blockedReasons: string[] = [];

    for (const ws of workstreams) {
      if (!ws.spawnedMissionId) continue;
      const child = await this.missionStore.get(ws.spawnedMissionId);
      if (!child) continue;
      if (
        child.status === 'completed' ||
        child.status === 'executing' ||
        this.isMissionRunning(child.id)
      ) {
        continue;
      }

      const blockers = await this.checkUpstreamWorkstreamBlockers(child);
      if (blockers.length > 0) {
        blockedReasons.push(`${ws.id} (${ws.title}): ${blockers.join('；')}`);
        continue;
      }

      await this.approveAndExecute(child.id);
      launchedMissionIds.push(child.id);
    }

    const refreshedParent = await this.requireMission(parentMissionId);
    return {
      parentMission: refreshedParent,
      launchedMissionIds,
      blockedReasons,
    };
  }

  async regenerateMissionDocs(missionId: string, useAiPolish = false): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    const latestDiff = await this.resolveEffectiveMissionDiff(mission);
    mission.latestDiff = latestDiff;

    if (useAiPolish) {
      const { polish, tokenRecord } = await this.brain.synthesizePolishedDocs(mission, latestDiff);
      await this.appendTokenRecordToMission(mission, tokenRecord);
      appendDecisionLog(mission, {
        phase: 'docs-polish',
        decision: '使用指挥官大模型按 Diátaxis 与 pstack 规范深度提炼技术参考与交付文档',
        why: '基于真实代码 Diff 与测试输出补全安全不变量证明与技术维护手册',
        evidence: `${latestDiff.files.length} changed files`,
        result: 'docs polished',
      });
      await syncMissionDocumentationSuite(mission, polish);
    } else {
      await syncMissionDocumentationSuite(mission);
    }

    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'docs_updated',
      title: useAiPolish
        ? `已完成 AI 深度提炼并刷新全套工程与技术文档 (v${mission.docsSuite?.version ?? 1})`
        : `已同步刷新全套结构化工程与技术文档 (v${mission.docsSuite?.version ?? 1})`,
    });
    return mission;
  }

  async exportMissionDocsToWorkspace(
    missionId: string,
    targetRelDir?: string
  ): Promise<{
    mission: Mission;
    exportedRelDir: string;
    exportedAbsDir: string;
    writtenFiles: string[];
  }> {
    const mission = await this.requireMission(missionId);
    mission.latestDiff = await this.resolveEffectiveMissionDiff(mission);
    const exported = await exportDocumentationSuiteToRepo(mission, targetRelDir);
    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'docs_updated',
      title: `全套工程与技术文档已落盘至仓库目录: ${exported.exportedRelDir}`,
      detail: exported.writtenFiles.join('\n'),
    });
    return {
      mission,
      ...exported,
    };
  }

  async batchManageSessions(
    action:
      | 'archive_completed'
      | 'delete_archived'
      | 'pause_all'
      | 'archive_selected'
      | 'unarchive_selected'
      | 'delete_selected'
      | 'pause_selected',
    missionIds?: string[]
  ): Promise<{ affectedCount: number }> {
    const idSet =
      Array.isArray(missionIds) && missionIds.length > 0 ? new Set(missionIds) : null;

    if (idSet) {
      let affectedCount = 0;
      for (const id of idSet) {
        if (action === 'pause_selected') {
          if (this.isMissionRunning(id)) {
            await this.pauseMission(id);
            affectedCount += 1;
          }
        } else if (action === 'archive_selected' || action === 'unarchive_selected') {
          if (action === 'archive_selected' && this.isMissionRunning(id)) {
            await this.pauseMission(id);
          }
          const m = await this.missionStore.get(id);
          if (m) {
            m.archived = action === 'archive_selected';
            if (m.archived) {
              this.evictMissionMemory(id);
            }
            await this.missionStore.save(m);
            affectedCount += 1;
          }
        } else if (action === 'delete_selected') {
          await this.pauseMission(id).catch(() => undefined);
          await this.deleteMissionResources(id).catch(() => undefined);
          const del = await this.missionStore.delete(id);
          if (del) affectedCount += 1;
        }
      }
      return { affectedCount };
    }

    const summaries = await this.missionStore.listSummaries((id) => this.isMissionRunning(id));
    let affectedCount = 0;

    if (action === 'pause_all') {
      for (const s of summaries) {
        if (this.isMissionRunning(s.id)) {
          await this.pauseMission(s.id);
          affectedCount += 1;
        }
      }
      return { affectedCount };
    }

    if (action === 'archive_completed') {
      for (const s of summaries) {
        if (s.status === 'completed' && !s.archived && !s.pinned) {
          const m = await this.missionStore.get(s.id);
          if (m) {
            m.archived = true;
            this.evictMissionMemory(s.id);
            await this.missionStore.save(m);
            affectedCount += 1;
          }
        }
      }
      return { affectedCount };
    }

    if (action === 'delete_archived') {
      for (const s of summaries) {
        if (s.archived) {
          await this.deleteMissionResources(s.id).catch(() => undefined);
          await this.missionStore.delete(s.id);
          affectedCount += 1;
        }
      }
      return { affectedCount };
    }

    return { affectedCount };
  }

  private async findConcurrentExecutingSession(
    excludeMissionId: string,
    targetExecutionPath: string
  ): Promise<Mission | undefined> {
    const normTarget = path.resolve(targetExecutionPath);
    for (const runningId of this.activeControllers.keys()) {
      if (runningId === excludeMissionId) continue;
      const other = await this.missionStore.get(runningId);
      if (
        other &&
        other.status === 'executing' &&
        path.resolve(other.executionPath) === normTarget
      ) {
        return other;
      }
    }
    return undefined;
  }

  private async processConversationTurn(
    missionId: string,
    opts: {
      dialogueMode: DialogueMode;
      attachedFiles: string[];
      userText: string;
    }
  ): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(missionId, controller);

    try {
      const mission = await this.requireMission(missionId);
      const [workspaceContext, referencedFiles, guides] = await Promise.all([
        buildWorkspaceContextSummary(mission.executionPath),
        readReferencedWorkspaceFiles(mission.executionPath, opts.attachedFiles, opts.userText),
        mission.config.harness.injectAgentsMd
          ? scanRepositoryGuides(mission.executionPath)
          : Promise.resolve(undefined),
      ]);

      if (guides) {
        mission.repoGuide = guides.info;
      }

      const completedSteps = (mission.plan?.steps ?? []).filter(
        (s) => s.status === 'completed' || s.status === 'skipped'
      );

      const completedStepsSummary =
        completedSteps.length > 0
          ? completedSteps
              .map((s, idx) => {
                const last = s.attempts[s.attempts.length - 1];
                return `${idx + 1}. [${s.status}] ${s.title} (${
                  last?.changedFiles.join(', ') || '无变更记录'
                })`;
              })
              .join('\n')
          : undefined;

      const latestDiffSummary =
        mission.latestDiff && mission.latestDiff.files.length > 0
          ? mission.latestDiff.files.map((f) => `- [${f.status}] ${f.path}`).join('\n')
          : undefined;

      const turnRes = await this.brain.runDialogueTurn({
        missionId,
        workspacePath: mission.executionPath,
        workspaceContext,
        feedforwardGuides: guides?.feedforwardPromptBlock,
        referencedFiles,
        conversationHistory: mission.messages,
        currentSpec: mission.spec,
        currentPlan: mission.plan,
        completedStepsSummary,
        latestDiffSummary,
        dialogueMode: opts.dialogueMode,
        config: mission.config,
        signal: controller.signal,
        callbacks: {
          onCommandEvent: (cmd) => {
            void this.missionStore.appendOrUpdateCommandEvent(missionId, {
              kind: 'worker_command',
              title: `[只读勘察] ${cmd.command}`,
              command: cmd.command,
              commandItemId: `chat_${cmd.itemId}`,
              commandStatus: cmd.status,
              exitCode: cmd.exitCode,
              output: cmd.output.slice(0, 4000),
            });
          },
        },
      });

      if (controller.signal.aborted) return;

      const fresh = await this.requireMission(missionId);
      if (guides) fresh.repoGuide = guides.info;
      await this.appendTokenRecordToMission(fresh, turnRes.tokenRecord);

      if (fresh.messages.filter((m) => m.role === 'user').length <= 2) {
        fresh.title = turnRes.title;
      }

      const nextSpecVersion = (fresh.spec?.version ?? 0) + 1;
      fresh.spec = {
        version: nextSpecVersion,
        updatedAt: new Date().toISOString(),
        ...turnRes.spec,
      };
      fresh.goal = fresh.spec.problemAndGoal || fresh.goal;

      if (turnRes.shouldUpdatePlan && turnRes.plan) {
        const preservedDoneSteps = (fresh.plan?.steps ?? []).filter(
          (s) => s.status === 'completed' || s.status === 'skipped'
        );
        fresh.planVersion = (fresh.planVersion || 0) + 1;
        fresh.plan = {
          ...turnRes.plan,
          version: fresh.planVersion,
          steps: [...preservedDoneSteps, ...turnRes.plan.steps],
        };
        fresh.currentStepIndex = preservedDoneSteps.length;
      }

      fresh.clarifications = turnRes.questions.length > 0 ? turnRes.questions : undefined;

      const commanderMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'commander',
        content: turnRes.replyMarkdown,
        createdAt: new Date().toISOString(),
        questions: turnRes.questions.length > 0 ? turnRes.questions : undefined,
        specVersion: fresh.spec.version,
        planVersion: turnRes.shouldUpdatePlan ? fresh.planVersion : undefined,
        readyForApproval: turnRes.readyForApproval,
      };
      fresh.messages.push(commanderMsg);

      const hasPendingSteps = Boolean(
        fresh.plan?.steps.some((s) => s.status !== 'completed' && s.status !== 'skipped')
      );

      if (turnRes.questions.length > 0 && !turnRes.readyForApproval) {
        fresh.status = 'awaiting_clarification';
      } else if (hasPendingSteps) {
        fresh.status = 'awaiting_approval';
      } else {
        fresh.status = 'discussing';
      }

      appendDecisionLog(fresh, {
        phase: 'architect',
        decision: `收敛 Spec v${fresh.spec.version}${
          turnRes.shouldUpdatePlan ? ` 与 Plan v${fresh.planVersion}` : ''
        } (${fresh.spec.complexityTier || 'multi_step'})`,
        why:
          fresh.spec.confirmedDecisions[fresh.spec.confirmedDecisions.length - 1] ||
          `对齐核心需求与模块契约 (${fresh.spec.playbook || 'feature'})`,
        evidence:
          (fresh.spec.workstreams?.length ?? 0) > 0
            ? `${fresh.spec.workstreams!.length} workstreams, ${fresh.plan?.steps.length ?? 0} steps`
            : `spec-v${fresh.spec.version}, ${fresh.plan?.steps.length ?? 0} steps`,
        result: turnRes.readyForApproval ? 'ready for approval' : 'clarifying',
      });
      await syncMissionDocumentationSuite(fresh);

      this.releaseController(missionId, controller);
      await this.missionStore.save(fresh);
      await this.missionStore.appendOrUpdateCommandEvent(missionId, {
        kind: turnRes.readyForApproval ? 'plan_ready' : 'chat_updated',
        title: turnRes.readyForApproval
          ? `指挥官已更新 Spec v${fresh.spec.version} 与计划 v${fresh.planVersion}，可确认启动或继续多轮微调`
          : `指挥官已完成回复并同步更新 Spec v${fresh.spec.version}`,
      });
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      const fresh = await this.missionStore.get(missionId);
      if (fresh) {
        fresh.status = fresh.plan ? 'awaiting_approval' : 'failed';
        fresh.errorMessage = msg;
        fresh.messages.push({
          id: crypto.randomUUID(),
          role: 'system',
          content: `指挥官推理请求遇到错误：${msg}`,
          createdAt: new Date().toISOString(),
        });
        this.releaseController(missionId, controller);
        await this.missionStore.save(fresh);
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'error',
          title: '指挥官对话推演遇到错误',
          detail: msg,
        });
      }
    } finally {
      this.releaseController(missionId, controller);
    }
  }

  private async appendTokenRecordToMission(
    mission: Mission,
    record: TokenCallRecord | undefined
  ): Promise<void> {
    if (!record) return;
    accumulateMissionTokenCall(mission.tokenUsage, record);
    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(mission.id, {
      kind: 'token_usage',
      stepId: record.stepId,
      title: `Token 计量 (${record.providerId} · ${record.model})`,
      detail: `阶段: ${formatPhase(record.phase)} · 输入 ${record.inputTokens.toLocaleString()} / 输出 ${record.outputTokens.toLocaleString()}${
        record.cachedTokens > 0 ? ` / 缓存命中 ${record.cachedTokens.toLocaleString()}` : ''
      } / 合计 ${record.totalTokens.toLocaleString()} tokens (${record.durationMs}ms)${
        record.estimatedOnly ? ' [估算]' : ''
      }`,
    });
  }

  private isOverTokenBudget(mission: Mission): boolean {
    const budget = mission.config.harness.maxTokenBudget;
    return budget > 0 && mission.tokenUsage.total.totalTokens >= budget;
  }

  private async runExecutionLoop(missionId: string): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(missionId, controller);
    let releaseWorkerSlot: (() => void) | undefined;

    try {
      releaseWorkerSlot = await this.workerSemaphore.acquire(
        missionId,
        controller.signal,
        ({ position, activeCount, limit }) => {
          void this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'status_changed',
            title: `等待执行并发槽位 (队列第 ${position} 位 · 当前运行 ${activeCount}/${limit})，槽位释放后自动启动`,
          });
        }
      );

      if (controller.signal.aborted) return;

      let mission = await this.requireMission(missionId);
      await this.ensureMissionBaseline(missionId, mission.executionPath);

      if (mission.config.harness.enableCheckpoints && mission.checkpoints.length === 0) {
        const baseCp = await this.checkpointManager.createCheckpoint({
          missionId,
          executionPath: mission.executionPath,
          label: '基线快照 (执行启动前状态)',
          stepIndex: -1,
          changedFilesCount: 0,
        });
        mission.checkpoints.push(baseCp);
        await this.missionStore.save(mission);
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'checkpoint_saved',
          title: '已创建初始基线检查点 (#0)',
          detail: '执行过程中任意时刻均可一键无损回滚至启动前干净状态',
        });
      }

      mission.progressMarkdown = await syncExternalizedProgressLedger(mission);
      await this.missionStore.save(mission);

      const plan = mission.plan;
      if (!plan) return;

      for (let i = 0; i < plan.steps.length; i++) {
        if (controller.signal.aborted) return;
        mission = await this.requireMission(missionId);
        const step = mission.plan!.steps[i];
        if (step.status === 'completed' || step.status === 'skipped') {
          continue;
        }

        if (this.isOverTokenBudget(mission)) {
          mission.status = 'needs_attention';
          mission.messages.push({
            id: crypto.randomUUID(),
            role: 'commander',
            content: `已达到你设定的单任务 Token 预算上限 (${mission.config.harness.maxTokenBudget.toLocaleString()} tokens)，我已在第 ${
              i + 1
            } 步启动前安全暂停。你可以调高预算后点击继续。`,
            createdAt: new Date().toISOString(),
          });
          this.releaseController(missionId, controller);
          await this.missionStore.save(mission);
          await this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'circuit_breaker',
            stepId: step.id,
            title: `已达到任务 Token 预算上限 (${mission.config.harness.maxTokenBudget.toLocaleString()} tokens)`,
          });
          return;
        }

        mission.currentStepIndex = i;
        await this.missionStore.save(mission);

        const stepPassed = await this.executeSingleStepWithRetries(
          missionId,
          i,
          controller.signal
        );

        if (controller.signal.aborted) return;

        if (!stepPassed) {
          const halted = await this.requireMission(missionId);
          halted.status = 'needs_attention';
          halted.progressMarkdown = await syncExternalizedProgressLedger(halted);
          const failedStep = halted.plan!.steps[i];
          const lastAttempt = failedStep.attempts[failedStep.attempts.length - 1];
          halted.messages.push({
            id: crypto.randomUUID(),
            role: 'commander',
            stepBadge: `步骤 ${i + 1} 待介入`,
            content: `步骤 ${i + 1}「${failedStep.title}」未能通过自动验收：${
              lastAttempt?.verdict?.summary || lastAttempt?.errorMessage || '需要人工确认'
            }。\n\n你可以在下方直接告诉我调整思路（例如修改实现方案、调整测试环境或让我重排计划），也可以回滚检查点后重试。`,
            createdAt: new Date().toISOString(),
          });
          this.releaseController(missionId, controller);
          await this.missionStore.save(halted);
          await this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'status_changed',
            stepId: step.id,
            title: `步骤「${step.title}」已挂起等待多轮对话指示`,
          });
          return;
        }

        // Interactive Step-by-Step Confirmation Gate!
        const afterStep = await this.requireMission(missionId);
        const nextPendingIdx = afterStep.plan!.steps.findIndex(
          (s, idx) => idx > i && s.status !== 'completed' && s.status !== 'skipped'
        );

        if (
          afterStep.config.executionPace === 'step_by_step' &&
          nextPendingIdx !== -1
        ) {
          const doneStep = afterStep.plan!.steps[i];
          const nextStep = afterStep.plan!.steps[nextPendingIdx];
          const lastAttempt = doneStep.attempts[doneStep.attempts.length - 1];
          afterStep.currentStepIndex = nextPendingIdx;
          afterStep.status = 'awaiting_step_confirmation';
          afterStep.messages.push({
            id: crypto.randomUUID(),
            role: 'commander',
            stepBadge: `步骤 ${i + 1}/${afterStep.plan!.steps.length} 已验收`,
            content: `第 ${i + 1} 步「${doneStep.title}」已完成并通过验收（变更文件：${
              lastAttempt?.changedFiles.join(', ') || '无新增未跟踪文件'
            }）。\n\n下一步计划执行：**第 ${nextPendingIdx + 1} 步「${nextStep.title}」**。你可以先审查右侧 Diff，在对话框里对我提出修改意见调整后续步骤，或直接点击「继续执行下一步」。`,
            createdAt: new Date().toISOString(),
          });
          this.releaseController(missionId, controller);
          await this.missionStore.save(afterStep);
          await this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'status_changed',
            stepId: nextStep.id,
            title: `单步卡点暂停：第 ${i + 1} 步已通过，等待你确认推进第 ${nextPendingIdx + 1} 步`,
          });
          return;
        }
      }

      const completedMission = await this.requireMission(missionId);
      const finalDiff = await captureWorkspaceDiff(
        completedMission.executionPath,
        this.baselines.get(missionId)
      );
      completedMission.latestDiff = finalDiff;
      completedMission.progressMarkdown = await syncExternalizedProgressLedger(completedMission);
      completedMission.status = 'completed';
      appendDecisionLog(completedMission, {
        phase: 'delivery',
        decision: `全部 ${completedMission.plan?.steps.length ?? 0} 个步骤验收通过并生成交付文档集`,
        why: '所有确定性传感器门禁、实跑校验命令与指挥官 Diff 审查全部通过',
        evidence: `${finalDiff.files.length} changed files, ${completedMission.checkpoints.length} checkpoints`,
        result: 'ready to ship',
      });
      await syncMissionDocumentationSuite(completedMission);
      completedMission.finalSummary = this.brain.buildFinalDeliverySummary(
        completedMission,
        finalDiff
      );
      completedMission.messages.push({
        id: crypto.randomUUID(),
        role: 'commander',
        stepBadge: '本轮全部验收通过',
        content: completedMission.finalSummary,
        createdAt: new Date().toISOString(),
      });
      this.releaseController(missionId, controller);
      await this.missionStore.save(completedMission);
      await this.missionStore.appendOrUpdateCommandEvent(missionId, {
        kind: 'mission_completed',
        title: '本轮计划全部步骤验收通过，可在对话中继续开启下一轮迭代',
        detail: completedMission.finalSummary,
      });
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      const failed = await this.missionStore.get(missionId);
      if (failed) {
        failed.status = 'needs_attention';
        failed.errorMessage = msg;
        await this.missionStore.save(failed);
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'error',
          title: '任务执行过程中发生异常',
          detail: msg,
        });
      }
    } finally {
      releaseWorkerSlot?.();
      this.releaseController(missionId, controller);
    }
  }

  private async executeSingleStepWithRetries(
    missionId: string,
    stepIndex: number,
    signal: AbortSignal
  ): Promise<boolean> {
    let mission = await this.requireMission(missionId);
    const maxAttempts = 1 + Math.max(0, mission.config.maxRetriesPerStep);
    let activeThreadId: string | undefined;

    const guides = mission.config.harness.injectAgentsMd
      ? await scanRepositoryGuides(mission.executionPath)
      : undefined;

    for (let localTry = 1; localTry <= maxAttempts; localTry++) {
      if (signal.aborted) return false;
      mission = await this.requireMission(missionId);

      if (localTry > 1 && this.isOverTokenBudget(mission)) {
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'circuit_breaker',
          title: '重试前检测到 Token 预算耗尽，停止自动重试',
        });
        return false;
      }

      const step: PlanStep = mission.plan!.steps[stepIndex];
      const totalSteps = mission.plan!.steps.length;
      const attemptNumber = step.attempts.length + 1;
      const previousAttempt = step.attempts[step.attempts.length - 1];
      const guidanceKey = `${missionId}:${step.id}`;
      const humanGuidance = this.pendingGuidance.get(guidanceKey);
      this.pendingGuidance.delete(guidanceKey);

      const shouldResume = Boolean(
        localTry > 1 && mission.config.reuseWorkerSessionOnRetry && activeThreadId
      );

      step.status = localTry === 1 ? 'running' : 'retrying';
      await this.missionStore.save(mission);

      await this.missionStore.appendOrUpdateCommandEvent(missionId, {
        kind: 'step_started',
        stepId: step.id,
        title:
          localTry === 1
            ? `启动班次 ${stepIndex + 1}/${totalSteps}: ${step.title}`
            : `自动负反馈修复重试 (${localTry - 1}/${mission.config.maxRetriesPerStep}) — 步骤 ${
                stepIndex + 1
              }: ${step.title}`,
        detail: step.objective,
      });

      const dispatchPrompt = await this.brain.buildWorkerDispatchPrompt({
        mission,
        step,
        stepIndex,
        totalSteps,
        attemptNumber,
        previousAttempt,
        humanGuidance,
        feedforwardGuides: guides?.feedforwardPromptBlock,
        isResumedSession: shouldResume,
      });

      const attemptRecord: StepAttempt = {
        attemptNumber,
        startedAt: new Date().toISOString(),
        workerAdapter: mission.config.workerAdapter,
        threadId: activeThreadId,
        dispatchedPrompt: dispatchPrompt,
        workerSummary: '',
        commandsRun: 0,
        changedFiles: [],
      };
      step.attempts.push(attemptRecord);
      await this.missionStore.save(mission);

      const adapter = await this.adapters.get(mission.config.workerAdapter);
      const stepBaseline = await captureWorkspaceBaseline(mission.executionPath);
      const workerStartedAt = Date.now();

      const workerRes = await adapter.run(
        {
          prompt: dispatchPrompt,
          workspacePath: mission.executionPath,
          sandboxMode: mission.config.sandboxMode,
          model: mission.config.workerModel || undefined,
          resumeThreadId: shouldResume ? activeThreadId : undefined,
          signal,
        },
        {
          onThreadStarted: (tid) => {
            activeThreadId = tid;
            attemptRecord.threadId = tid;
            void this.missionStore.appendOrUpdateCommandEvent(missionId, {
              kind: 'worker_thread',
              stepId: step.id,
              title: `${adapter.label} 班次会话已启动`,
              detail: `Session ID: ${tid}`,
            });
          },
          onCommandEvent: (cmd) => {
            void this.missionStore.appendOrUpdateCommandEvent(missionId, {
              kind: 'worker_command',
              stepId: step.id,
              title: cmd.command,
              command: cmd.command,
              commandItemId: `${step.id}_try${attemptNumber}_${cmd.itemId}`,
              commandStatus: cmd.status,
              exitCode: cmd.exitCode,
              output: cmd.output.slice(0, 12_000),
            });
          },
          onMessage: (text, isReasoning) => {
            void this.missionStore.appendOrUpdateCommandEvent(missionId, {
              kind: 'worker_message',
              stepId: step.id,
              title: isReasoning ? `${adapter.label} 思考过程` : `${adapter.label} 执行汇报`,
              detail: text.slice(0, 8000),
            });
          },
          onWarning: (warnText) => {
            void this.missionStore.appendOrUpdateCommandEvent(missionId, {
              kind: 'worker_warning',
              stepId: step.id,
              title: `${adapter.label} 提示`,
              detail: warnText,
            });
          },
        }
      );

      if (signal.aborted) return false;

      mission = await this.requireMission(missionId);
      const currentStep = mission.plan!.steps[stepIndex];
      const currentAttempt = currentStep.attempts[currentStep.attempts.length - 1];
      currentStep.status = 'verifying';
      currentAttempt.workerSummary = workerRes.finalMessage;
      currentAttempt.commandsRun = workerRes.commandsRun;
      if (!workerRes.success) {
        currentAttempt.errorMessage = workerRes.stderr || workerRes.finalMessage;
      }

      if (workerRes.tokenUsage && workerRes.tokenUsage.totalTokens > 0) {
        const wRec: TokenCallRecord = {
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          missionId,
          stepId: currentStep.id,
          actor: 'worker',
          phase: 'execution',
          providerId: `worker:${adapter.id}`,
          model: mission.config.workerModel || adapter.label,
          inputTokens: workerRes.tokenUsage.inputTokens,
          outputTokens: workerRes.tokenUsage.outputTokens,
          cachedTokens: workerRes.tokenUsage.cachedTokens,
          reasoningTokens: workerRes.tokenUsage.reasoningTokens,
          totalTokens: workerRes.tokenUsage.totalTokens,
          durationMs: Date.now() - workerStartedAt,
        };
        await this.tokenStore.recordCall(wRec);
        await this.appendTokenRecordToMission(mission, wRec);
      }

      let stepDiff = await captureWorkspaceDiff(mission.executionPath, stepBaseline);
      const sensorReport = await runBackpressureSensorPipeline({
        executionPath: mission.executionPath,
        harness: mission.config.harness,
        stepBaseline,
        stepDiff,
        signal,
      });
      currentAttempt.sensorReport = sensorReport;

      if (sensorReport.revertedProtectedFiles.length > 0) {
        stepDiff = await captureWorkspaceDiff(mission.executionPath, stepBaseline);
      }

      const overallDiff = await captureWorkspaceDiff(
        mission.executionPath,
        this.baselines.get(missionId)
      );
      mission.latestDiff = overallDiff;
      currentAttempt.changedFiles = stepDiff.files.map((f) => f.path);
      await this.missionStore.save(mission);

      if (sensorReport.checks.length > 0) {
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'sensor_report',
          stepId: currentStep.id,
          title: sensorReport.passed
            ? `Harness 确定性传感器全部通过 (${sensorReport.checks.length} 项检查)`
            : 'Harness 确定性传感器捕获违规或编译错误',
          detail: sensorReport.checks
            .map((c) => `${c.passed ? '✓' : '✗'} ${c.name}: ${c.detail}`)
            .join('\n'),
          passed: sensorReport.passed,
        });
      }

      let verificationResult;
      if (
        sensorReport.passed &&
        currentStep.verificationCommand &&
        currentStep.verificationCommand.trim()
      ) {
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'commander_thought',
          stepId: currentStep.id,
          title: `正在运行步骤验证命令: ${currentStep.verificationCommand}`,
        });
        verificationResult = await runVerificationCommand(
          currentStep.verificationCommand,
          mission.executionPath,
          signal
        );
        currentAttempt.verification = verificationResult;
        await this.missionStore.save(mission);
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'verification_result',
          stepId: currentStep.id,
          title:
            verificationResult.exitCode === 0
              ? `验证命令通过 (${verificationResult.durationMs}ms)`
              : `验证命令失败 (exit ${verificationResult.exitCode})`,
          command: verificationResult.command,
          exitCode: verificationResult.exitCode,
          output: [verificationResult.stdout, verificationResult.stderr]
            .filter(Boolean)
            .join('\n')
            .slice(0, 10_000),
          passed: verificationResult.exitCode === 0,
        });
      }

      if (signal.aborted) return false;

      await this.missionStore.appendOrUpdateCommandEvent(missionId, {
        kind: 'commander_thought',
        stepId: currentStep.id,
        title: '指挥官正在汇总传感器结果、校验输出与代码 Diff 进行验收判定',
      });

      const stepScopedDiffForJudge =
        stepDiff.files.length > 0 ? stepDiff : overallDiff;

      const { verdict, tokenRecord } = await this.brain.evaluateStepAcceptance({
        mission,
        step: currentStep,
        workerSuccess: workerRes.success,
        workerMessage: workerRes.finalMessage,
        workerStderr: workerRes.stderr,
        sensorReport,
        verification: verificationResult,
        diff: stepScopedDiffForJudge,
        signal,
      });

      mission = await this.requireMission(missionId);
      await this.appendTokenRecordToMission(mission, tokenRecord);

      const updatedStep = mission.plan!.steps[stepIndex];
      const updatedAttempt = updatedStep.attempts[updatedStep.attempts.length - 1];
      updatedAttempt.verdict = verdict;
      updatedAttempt.finishedAt = new Date().toISOString();

      if (!verdict.passed) {
        updatedAttempt.errorFingerprint = computeErrorFingerprint({
          verification: verificationResult,
          sensorReport,
          errorMessage: updatedAttempt.errorMessage || verdict.summary,
        });
      }

      await this.missionStore.appendOrUpdateCommandEvent(missionId, {
        kind: 'acceptance_verdict',
        stepId: updatedStep.id,
        title: verdict.passed
          ? `步骤验收通过: ${updatedStep.title}`
          : `步骤验收未通过: ${verdict.summary}`,
        detail: verdict.passed
          ? verdict.summary
          : [
              ...verdict.issues.map((iss) => `• ${iss}`),
              verdict.correctiveInstruction ? `修复策略: ${verdict.correctiveInstruction}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
        passed: verdict.passed,
      });

      if (verdict.passed) {
        updatedStep.status = 'completed';
        appendDecisionLog(mission, {
          phase: `step-${stepIndex + 1}`,
          decision: `完成并验收步骤「${updatedStep.title}」`,
          why: verdict.summary,
          evidence: verificationResult
            ? `${verificationResult.command} (exit=${verificationResult.exitCode})`
            : updatedAttempt.changedFiles.join(', ') || 'sensor+diff verified',
          result: 'tests green',
        });
        mission.progressMarkdown = await syncExternalizedProgressLedger(mission);
        await syncMissionDocumentationSuite(mission);

        if (mission.config.harness.enableCheckpoints) {
          const cp = await this.checkpointManager.createCheckpoint({
            missionId,
            executionPath: mission.executionPath,
            label: `完成步骤 ${stepIndex + 1}: ${updatedStep.title}`,
            stepIndex,
            stepId: updatedStep.id,
            changedFilesCount: overallDiff.files.length,
          });
          mission.checkpoints.push(cp);
          await this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'checkpoint_saved',
            stepId: updatedStep.id,
            title: `已封存步骤检查点 (#${mission.checkpoints.length - 1}): ${updatedStep.title}`,
            detail: `当前累计变更文件 ${overallDiff.files.length} 个`,
          });
        }

        await this.missionStore.save(mission);
        return true;
      }

      updatedStep.status = 'failed';
      appendDecisionLog(mission, {
        phase: 'pivot',
        decision: `步骤 ${stepIndex + 1}「${updatedStep.title}」第 ${updatedAttempt.attemptNumber} 次尝试未通过`,
        why: verdict.summary,
        evidence: verificationResult
          ? `${verificationResult.command} (exit=${verificationResult.exitCode})`
          : updatedAttempt.errorFingerprint || 'sensor/verdict failed',
        result: localTry < maxAttempts ? 'retrying with feedback' : 'halted for review',
      });
      await syncMissionDocumentationSuite(mission);
      await this.missionStore.save(mission);

      if (mission.config.harness.enableDoomLoopBreaker && localTry < maxAttempts) {
        const thrash = detectDoomLoopThrashing(updatedStep.attempts);
        if (thrash.tripped) {
          await this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'circuit_breaker',
            stepId: updatedStep.id,
            title: 'Harness 死循环熔断器已触发 (Doom-Loop Breaker)',
            detail: thrash.reason,
          });
          return false;
        }
      }
    }

    return false;
  }

  async getMissionForensics(missionId: string) {
    const mission = await this.requireMission(missionId);
    return buildMissionForensicsReport(mission);
  }

  /* ==================== pstack /reflect & Encode Lessons in Structure ==================== */

  async analyzeMissionReflection(missionId: string): Promise<MissionReflectionReport> {
    const mission = await this.requireMission(missionId);
    const [existingAgentsMd, existingSkills] = await Promise.all([
      fs.readFile(path.join(mission.workspacePath, 'AGENTS.md'), 'utf8').catch(() => ''),
      this.skillStore.listSkills(),
    ]);

    const { report, tokenRecord } = await this.brain.analyzeSessionReflection({
      mission,
      existingAgentsMd,
      existingSkills,
    });

    const fresh = await this.requireMission(missionId);
    await this.appendTokenRecordToMission(fresh, tokenRecord);
    fresh.reflection = report;
    await this.missionStore.save(fresh);
    return report;
  }

  async applyMissionReflection(
    missionId: string,
    selectedIds: string[],
    contentOverrides?: Record<string, string>
  ): Promise<ApplyReflectionResult> {
    const mission = await this.requireMission(missionId);
    const applied = await applyApprovedReflections({
      mission,
      selectedIds,
      contentOverrides,
      skillStore: this.skillStore,
    });

    const { info: refreshedGuide } = await scanRepositoryGuides(mission.executionPath);
    mission.repoGuide = refreshedGuide;

    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'reflection_applied',
      title: `已执行 pstack /reflect 经验固化 (${selectedIds.length} 项)`,
      detail: mission.reflection?.lastAppliedSummary,
      passed: true,
    });

    return {
      mission,
      ...applied,
    };
  }

  /* ==================== pstack Hillclimb & Benchmark Checklist ==================== */

  async startHillclimbRun(
    missionId: string,
    rawConfig: Partial<HillclimbConfig> & { benchmarkCommand: string }
  ): Promise<Mission> {
    const mission = await this.requireMission(missionId);
    if (this.isMissionRunning(missionId)) {
      throw new Error('当前会话已有正在运行的任务或实验，请先暂停后再启动科学爬山循环');
    }

    const config = normalizeHillclimbConfig(rawConfig);

    const workerAdapter = await this.adapters.get(mission.config.workerAdapter);
    const health = await workerAdapter.detect();
    if (!health.available) {
      throw new Error(`所选执行器「${health.label}」未就绪，请先检查 CLI 配置`);
    }

    const now = new Date().toISOString();
    mission.hillclimb = {
      status: 'running',
      startedAt: now,
      config,
      bestIteration: 0,
      cumulativeImprovementPct: 0,
      iterations: [],
      tsvLedger: '',
    };
    mission.status = 'executing';
    mission.errorMessage = undefined;

    await this.missionStore.save(mission);
    await this.missionStore.appendOrUpdateCommandEvent(missionId, {
      kind: 'status_changed',
      title: `启动 pstack 科学爬山循环 (Hillclimb): ${config.metricName} · 最多 ${config.maxIterations} 轮`,
      detail: `基准命令: ${config.benchmarkCommand} (每轮采样 ${config.sampleRuns} 次取中位数)`,
    });

    void this.runHillclimbLoop(missionId);
    return mission;
  }

  private async runHillclimbLoop(missionId: string): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(missionId, controller);
    let releaseWorkerSlot: (() => void) | undefined;

    try {
      releaseWorkerSlot = await this.workerSemaphore.acquire(
        missionId,
        controller.signal,
        ({ position, activeCount, limit }) => {
          void this.missionStore.appendOrUpdateCommandEvent(missionId, {
            kind: 'status_changed',
            title: `Hillclimb 实验排队等待并发槽位 (队列第 ${position} 位 · 当前运行 ${activeCount}/${limit})`,
          });
        }
      );

      if (controller.signal.aborted) return;

      await executeHillclimbLoop({
        missionId,
        signal: controller.signal,
        missionStore: this.missionStore,
        adapters: this.adapters,
        brain: this.brain,
        checkpointManager: this.checkpointManager,
        tokenStore: this.tokenStore,
        ensureBaseline: (id, execPath) => this.ensureMissionBaseline(id, execPath),
        getBaseline: (id) => this.baselines.get(id),
        appendTokenRecord: (m, rec) => this.appendTokenRecordToMission(m, rec),
        requireMission: (id) => this.requireMission(id),
        onFinishBeforeSave: () => this.releaseController(missionId, controller),
      });
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      const failed = await this.missionStore.get(missionId);
      if (failed) {
        if (failed.hillclimb) {
          failed.hillclimb.status = 'failed';
          failed.hillclimb.finishedAt = new Date().toISOString();
          failed.hillclimb.stopReason = msg;
        }
        failed.status = 'needs_attention';
        failed.errorMessage = msg;
        this.releaseController(missionId, controller);
        await this.missionStore.save(failed);
        await this.missionStore.appendOrUpdateCommandEvent(missionId, {
          kind: 'error',
          title: '科学爬山实验 (Hillclimb) 中断',
          detail: msg,
        });
      }
    } finally {
      releaseWorkerSlot?.();
      this.releaseController(missionId, controller);
    }
  }

  private async resolveEffectiveMissionDiff(mission: Mission) {
    const baseline = this.baselines.get(mission.id);
    const liveDiff = await captureWorkspaceDiff(mission.executionPath, baseline);
    if (liveDiff.files.length > 0) {
      return liveDiff;
    }
    if (mission.worktree?.status === 'merged' && mission.worktree.mergedCommitSha) {
      const committedDiff = await captureGitCommitDiff(
        mission.workspacePath,
        mission.worktree.mergedCommitSha
      );
      if (committedDiff && committedDiff.files.length > 0) {
        return committedDiff;
      }
    }
    if (mission.latestDiff && mission.latestDiff.files.length > 0 && mission.status === 'completed') {
      return mission.latestDiff;
    }
    return liveDiff;
  }

  private async requireMission(id: string): Promise<Mission> {
    const mission = await this.missionStore.get(id);
    if (!mission) {
      throw new Error(`找不到任务 (ID: ${id})`);
    }
    return mission;
  }
}

function cleanInitialSessionTitle(goal: string): string {
  const firstLine = goal.split(/\r?\n/)[0] || goal;
  const stripped = firstLine
    .replace(/@[A-Za-z0-9_./-]+/g, '')
    .replace(/^(请)?(结合|阅读|查看|参考|检查|按照|按)\s*(与|和|及)?\s*[，,、:\s]*/u, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const candidate = stripped || firstLine.trim() || goal.trim();
  if (candidate.length <= 72) {
    return candidate;
  }
  return `${candidate.slice(0, 71).trimEnd()}…`;
}

function formatDialogueMode(m: DialogueMode): string {
  switch (m) {
    case 'grill':
      return '深度访谈对齐 (Grill-Me)';
    case 'co_design':
      return '多轮方案共创';
    case 'plan_now':
      return '直接收敛生成计划';
  }
}

function formatPhase(phase: TokenCallRecord['phase']): string {
  switch (phase) {
    case 'dialogue':
      return '多轮对话研判';
    case 'planning':
      return '指挥官定稿规划';
    case 'acceptance':
      return '指挥官验收';
    case 'execution':
      return '执行器运行';
    case 'probe':
      return '连通性测试';
  }
}
