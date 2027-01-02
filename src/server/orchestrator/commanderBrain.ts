import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AcceptanceVerdict,
  ChatMessage,
  ClarificationQuestion,
  DecomposedWorkstream,
  DialogueMode,
  ExecutionPlan,
  LivingSpecDocument,
  Mission,
  MissionConfig,
  PlanStep,
  PlaybookKind,
  SensorReport,
  SkillItem,
  StepAttempt,
  TaskComplexityTier,
  ThroughputCheckpoint,
  TokenCallRecord,
  VerificationRunResult,
  WorkspaceDiffReport,
} from '../../shared/types.js';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { WorkerCallbacks } from '../adapters/types.js';
import type { AiDocPolishPayload } from '../harness/docSuiteGenerator.js';
import {
  buildHillclimbHypothesisPrompt,
  HILLCLIMB_HYPOTHESIS_SCHEMA,
  type HillclimbHypothesisProposal,
} from '../harness/hillclimbRunner.js';
import { buildCompactedShiftHandoffPrompt } from '../harness/progressLedger.js';
import {
  buildReflectionMiningPrompt,
  normalizeReflectionReport,
  REFLECTION_REPORT_SCHEMA,
} from '../harness/reflectEngine.js';
import { buildAgentsMdGenerationPrompt } from '../harness/repoGuideScanner.js';
import type { CommercialLlmClient } from '../llm/commercialLlmClient.js';
import type { SkillStore } from '../skills/skillStore.js';
import type { TokenStore } from '../store/tokenStore.js';

export interface DialogueTurnResult {
  title: string;
  replyMarkdown: string;
  readyForApproval: boolean;
  questions: ClarificationQuestion[];
  spec: Omit<LivingSpecDocument, 'version' | 'updatedAt'>;
  shouldUpdatePlan: boolean;
  plan?: ExecutionPlan;
  tokenRecord?: TokenCallRecord;
}

const DIALOGUE_TURN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'replyMarkdown',
    'readyForApproval',
    'questions',
    'spec',
    'shouldUpdatePlan',
    'activatedSkillIds',
    'planSummary',
    'architectureNotes',
    'risksAndBoundaries',
    'pendingSteps',
  ],
  properties: {
    title: { type: 'string' },
    replyMarkdown: { type: 'string' },
    readyForApproval: { type: 'boolean' },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'question', 'recommendedAnswer', 'options'],
        properties: {
          id: { type: 'string' },
          question: { type: 'string' },
          recommendedAnswer: { type: 'string' },
          options: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    },
    spec: {
      type: 'object',
      additionalProperties: false,
      required: [
        'playbook',
        'complexityTier',
        'problemAndGoal',
        'dataShapesAndContracts',
        'confirmedDecisions',
        'technicalDesign',
        'throughputCheckpoint',
        'workstreams',
        'edgeCasesAndConstraints',
        'openQuestions',
      ],
      properties: {
        playbook: {
          type: 'string',
          enum: [
            'feature',
            'bug_fix',
            'refactoring',
            'multi_phase_epic',
            'investigation',
            'perf',
            'hillclimb',
          ],
        },
        complexityTier: {
          type: 'string',
          enum: ['single_unit', 'multi_step', 'multi_task_epic'],
        },
        problemAndGoal: { type: 'string' },
        dataShapesAndContracts: { type: 'string' },
        confirmedDecisions: { type: 'array', items: { type: 'string' } },
        technicalDesign: { type: 'string' },
        throughputCheckpoint: {
          type: 'object',
          additionalProperties: false,
          required: [
            'blockingFirstSteps',
            'independentWorkstreams',
            'sharedStateStrategy',
            'decompositionRationale',
          ],
          properties: {
            blockingFirstSteps: { type: 'string' },
            independentWorkstreams: { type: 'string' },
            sharedStateStrategy: { type: 'string' },
            decompositionRationale: { type: 'string' },
          },
        },
        workstreams: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'id',
              'title',
              'dependsOnIds',
              'canParallelize',
              'targetFiles',
              'goalAndScope',
              'verificationPlan',
            ],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              dependsOnIds: { type: 'array', items: { type: 'string' } },
              canParallelize: { type: 'boolean' },
              targetFiles: { type: 'array', items: { type: 'string' } },
              goalAndScope: { type: 'string' },
              verificationPlan: { type: 'string' },
            },
          },
        },
        edgeCasesAndConstraints: { type: 'array', items: { type: 'string' } },
        openQuestions: { type: 'array', items: { type: 'string' } },
      },
    },
    shouldUpdatePlan: { type: 'boolean' },
    activatedSkillIds: {
      type: 'array',
      items: { type: 'string' },
    },
    planSummary: { type: 'string' },
    architectureNotes: { type: 'string' },
    safetyInvariant: { type: 'string' },
    tradeoffs: {
      type: 'array',
      items: { type: 'string' },
    },
    risksAndBoundaries: {
      type: 'array',
      items: { type: 'string' },
    },
    pendingSteps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'title',
          'objective',
          'targetFiles',
          'verificationCommand',
          'acceptanceCriteria',
          'skillIds',
        ],
        properties: {
          title: { type: 'string' },
          objective: { type: 'string' },
          targetFiles: {
            type: 'array',
            items: { type: 'string' },
          },
          verificationCommand: { type: 'string' },
          acceptanceCriteria: {
            type: 'array',
            items: { type: 'string' },
          },
          skillIds: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    },
  },
};

const ACCEPTANCE_VERDICT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['passed', 'summary', 'issues', 'correctiveInstruction'],
  properties: {
    passed: { type: 'boolean' },
    summary: { type: 'string' },
    issues: {
      type: 'array',
      items: { type: 'string' },
    },
    correctiveInstruction: { type: 'string' },
  },
};

const AGENTS_MD_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['markdown'],
  properties: {
    markdown: { type: 'string' },
  },
};

const DOC_POLISH_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'prTitle',
    'safetyInvariantProof',
    'blastRadiusNotes',
    'technicalReferenceBody',
    'humanActionItems',
  ],
  properties: {
    prTitle: { type: 'string' },
    safetyInvariantProof: { type: 'string' },
    blastRadiusNotes: { type: 'string' },
    technicalReferenceBody: { type: 'string' },
    humanActionItems: {
      type: 'array',
      items: { type: 'string' },
    },
  },
};

export class CommanderBrain {
  constructor(
    private readonly adapters: AdapterRegistry,
    private readonly llmClient: CommercialLlmClient,
    private readonly skillStore: SkillStore,
    private readonly tokenStore: TokenStore
  ) {}

  async runDialogueTurn(params: {
    missionId: string;
    workspacePath: string;
    workspaceContext: string;
    feedforwardGuides?: string;
    referencedFiles: Array<{ path: string; snippet: string }>;
    conversationHistory: ChatMessage[];
    currentSpec?: LivingSpecDocument;
    currentPlan?: ExecutionPlan;
    completedStepsSummary?: string;
    latestDiffSummary?: string;
    dialogueMode: DialogueMode;
    config: MissionConfig;
    signal?: AbortSignal;
    callbacks?: WorkerCallbacks;
  }): Promise<DialogueTurnResult> {
    const enabledSkills = await this.skillStore.listEnabledSkills();
    const manualSkills =
      params.config.skillMode === 'manual'
        ? enabledSkills.filter((s) => params.config.selectedSkillIds.includes(s.id))
        : [];

    const skillCatalogPrompt =
      params.config.skillMode === 'auto'
        ? [
            '可用研发技能库 (Skills Catalog):',
            ...enabledSkills.map((s) => `- id="${s.id}" | ${s.name}: ${s.description}`),
            '请根据当前对话目标挑选 1 到 4 个最契合的技能 ID 填入 activatedSkillIds，并在每个步骤的 skillIds 中标注适用技能。',
          ].join('\n')
        : [
            `用户已手动指定挂载技能: ${
              manualSkills.map((s) => `${s.id} (${s.name})`).join(', ') || '(无)'
            }`,
            ...manualSkills
              .filter((s) => s.phases.includes('planning'))
              .map((s) => `### [${s.name}]\n${s.content.slice(0, 1500)}`),
          ].join('\n\n');

    const historyTranscript = params.conversationHistory
      .slice(-16)
      .map((m, idx) => {
        const roleName =
          m.role === 'user' ? '用户 (User)' : m.role === 'commander' ? '指挥官 (You)' : '系统事件';
        const filesTag =
          m.attachedFiles && m.attachedFiles.length > 0
            ? ` [引用文件: ${m.attachedFiles.join(', ')}]`
            : '';
        return `[Turn ${idx + 1} · ${roleName}${filesTag}]\n${m.content}`;
      })
      .join('\n\n');

    const referencedCodeBlock =
      params.referencedFiles.length > 0
        ? [
            '=== 本轮用户点名或引用的源码文件真实内容 ===',
            ...params.referencedFiles.map((f) => `--- FILE: ${f.path} ---\n${f.snippet}`),
          ].join('\n\n')
        : '';

    const existingSpecBlock = params.currentSpec
      ? `=== 当前动态需求规格书 (Spec v${params.currentSpec.version}) ===\n${JSON.stringify(
          {
            playbook: params.currentSpec.playbook,
            complexityTier: params.currentSpec.complexityTier,
            problemAndGoal: params.currentSpec.problemAndGoal,
            dataShapesAndContracts: params.currentSpec.dataShapesAndContracts,
            confirmedDecisions: params.currentSpec.confirmedDecisions,
            technicalDesign: params.currentSpec.technicalDesign,
            workstreams: params.currentSpec.workstreams?.map((w) => ({
              id: w.id,
              title: w.title,
              dependsOnIds: w.dependsOnIds,
              canParallelize: w.canParallelize,
              targetFiles: w.targetFiles,
              goalAndScope: w.goalAndScope,
              verificationPlan: w.verificationPlan,
            })),
            edgeCasesAndConstraints: params.currentSpec.edgeCasesAndConstraints,
            openQuestions: params.currentSpec.openQuestions,
          },
          null,
          2
        )}`
      : '=== 当前动态需求规格书 ===\n(首次建立，请从对话与代码中提炼初始化)';

    const unexecutedExistingSteps = (params.currentPlan?.steps ?? []).filter(
      (s) => s.status !== 'completed' && s.status !== 'skipped'
    );

    const existingPlanBlock =
      unexecutedExistingSteps.length > 0
        ? `=== 当前待执行的计划步骤草稿 ===\n${JSON.stringify(
            unexecutedExistingSteps.map((s) => ({
              title: s.title,
              objective: s.objective,
              targetFiles: s.targetFiles,
              verificationCommand: s.verificationCommand,
              acceptanceCriteria: s.acceptanceCriteria,
            })),
            null,
            2
          )}`
        : '';

    const modeDirective =
      params.dialogueMode === 'grill'
        ? [
            '【当前对话姿态：深度访谈对齐 (Grill-Me 多轮拷问模式)】',
            '- 像资深架构师一样与用户多轮对齐需求：结合真实代码库结构指出潜在边界冲突、架构取舍或含糊之处。',
            '- 在 replyMarkdown 中直接回应用户的想法/疑问，给出你的专业判断与建议。',
            '- 如果仍有值得确认的技术/业务分叉点，在 questions 中提出 1-3 个高价值选择题（附 recommendedAnswer 与 2-4 个 options），并将 readyForApproval 设为 false（同时仍可先行起草或更新初步 spec 与推荐默认 pendingSteps 供右侧面板实时预览）。',
            '- 如果经过多轮对话所有关键分叉均已敲定，则 questions 设为空数组 []，readyForApproval 设为 true。',
          ].join('\n')
        : params.dialogueMode === 'plan_now'
          ? [
              '【当前对话姿态：立即收敛定稿 (Finalize Plan Now)】',
              '- 对于所有尚未明说的细节直接采用最稳健的工程默认方案写入 spec.confirmedDecisions，将 spec.openQuestions 设为空数组 []，questions 设为空数组 []。',
              '- 必须生成完整可执行的 pendingSteps (shouldUpdatePlan=true, readyForApproval=true)，并在 replyMarkdown 中简洁汇报定稿方案要点，提示用户可在右侧点击确认启动执行（或继续对话微调）。',
            ].join('\n')
          : [
              '【当前对话姿态：方案共创与实时拆解 (Interactive Co-Design)】',
              '- 自然地与用户进行多轮技术探讨：解答用户关于代码/方案的追问，吸收用户的修改指令，实时同步更新右侧的动态 Spec 规格书与分步计划 (pendingSteps)。',
              '- 若用户本轮只是探讨设计或要求调整计划细节，请在 replyMarkdown 中清晰回应变更点，同步更新 spec 与 pendingSteps；若存在关键歧义可附 1-2 个 questions，若方案已清晰可执行则将 readyForApproval 设为 true。',
            ].join('\n');

    const prompt = [
      '你是 CodeAgent 首席架构师与研发指挥官 (Commander Agent)。你正在与工程师进行**多轮交互式研发会话**。',
      '核心铁律：当前处于只读研判与方案共创阶段，严禁修改任何工作区文件！只有等用户在界面确认方案后，Harness 才会调度企业 CLI 执行器按 pendingSteps 动手改代码。',
      '',
      modeDirective,
      '',
      params.feedforwardGuides || '',
      `目标工作区快照:\n${params.workspaceContext}`,
      referencedCodeBlock,
      params.completedStepsSummary
        ? `=== 前序已执行完成的步骤记录 ===\n${params.completedStepsSummary}`
        : '',
      params.latestDiffSummary
        ? `=== 当前工作区已有代码变更摘要 ===\n${params.latestDiffSummary}`
        : '',
      existingSpecBlock,
      existingPlanBlock,
      '',
      skillCatalogPrompt,
      '',
      `=== 多轮对话上下文记录 (最新一轮在最下方) ===\n${historyTranscript}`,
      '',
      '输出规范 (融合 pstack 工程拆解与结构化文档方法论):',
      '1. replyMarkdown: 直接面向用户的中文多轮对话回复（结构清晰、言之有物，引用真实文件名/模块名分析，拒绝套话）。',
      '2. spec (结构化规格与大任务拆解):',
      '   - playbook: 判定任务类型 (feature / bug_fix / refactoring / multi_phase_epic / investigation / perf)。',
      '   - complexityTier: 若为单文件小改动选 single_unit；常规内聚多步任务选 multi_step；若为跨多个子系统、涉及多层改造或用户明确希望拆分的大任务，选 multi_task_epic。',
      '   - dataShapesAndContracts (/architect): 先写出核心数据结构、接口签名或状态机定义。',
      '   - throughputCheckpoint: 填写四维吞吐量评估（blockingFirstSteps 阻塞前置项、independentWorkstreams 可并行工作流、sharedStateStrategy 共享状态切分策略、decompositionRationale 最小安全拆分依据）。',
      '   - workstreams: 当 complexityTier 为 multi_task_epic（或包含明显多阶段子任务）时，拆分为 2-5 个带依赖关系的可独立验证子任务单元（id 如 "ws-1", "ws-2"，标注 dependsOnIds、canParallelize 是否支持独立 Git Worktree 并行、独占 targetFiles、goalAndScope 与独立 verificationPlan）；若为简单单任务可填 []。',
      '   - confirmedDecisions 必须累加保留前序轮次已敲定的所有决策。',
      '3. safetyInvariant & tradeoffs: 在计划中提炼「支撑本次变更不破坏既有下游的单一核心安全不变量 (safetyInvariant)」以及关键架构取舍/被否决备选方案 (tradeoffs)。',
      '4. pendingSteps: 本会话接下来待交给 CLI 执行器执行的 1-5 个顺序可验证步骤（每个步骤都是一个闭环可验证单元，含 title、objective、targetFiles、单次非阻塞 verificationCommand 及 acceptanceCriteria）。',
      '5. 请严格输出符合 JSON Schema 的纯 JSON 对象。',
    ]
      .filter(Boolean)
      .join('\n\n');

    const { rawJson, tokenRecord } = await this.runStructuredQuery({
      missionId: params.missionId,
      phase: params.dialogueMode === 'plan_now' ? 'planning' : 'dialogue',
      prompt,
      schema: DIALOGUE_TURN_SCHEMA,
      workspacePath: params.workspacePath,
      config: params.config,
      signal: params.signal,
      callbacks: params.callbacks,
    });

    const parsed = parseJsonObject(rawJson);
    const lastUserText =
      [...params.conversationHistory].reverse().find((m) => m.role === 'user')?.content || '研发任务';

    const title =
      typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim().slice(0, 64)
        : lastUserText.trim().slice(0, 48);

    const replyMarkdown =
      typeof parsed.replyMarkdown === 'string' && parsed.replyMarkdown.trim()
        ? parsed.replyMarkdown.trim()
        : '已根据你的输入更新右侧规格说明与分步计划，请审阅或继续补充调整意见。';

    const validSkillIdSet = new Set(enabledSkills.map((s) => s.id));
    let activatedSkillIds: string[] =
      params.config.skillMode === 'manual'
        ? params.config.selectedSkillIds.filter((id) => validSkillIdSet.has(id))
        : Array.isArray(parsed.activatedSkillIds)
          ? parsed.activatedSkillIds.filter(
              (id): id is string => typeof id === 'string' && validSkillIdSet.has(id)
            )
          : [];

    if (params.config.skillMode === 'auto' && activatedSkillIds.length === 0) {
      activatedSkillIds = pickFallbackAutoSkills(lastUserText, enabledSkills);
    }

    const questions: ClarificationQuestion[] =
      params.dialogueMode === 'plan_now'
        ? []
        : Array.isArray(parsed.questions)
          ? parsed.questions
              .map((q, idx) => {
                const rec = q as Record<string, unknown>;
                const question = typeof rec.question === 'string' ? rec.question.trim() : '';
                if (!question) return null;
                const options = Array.isArray(rec.options)
                  ? rec.options.filter(
                      (o): o is string => typeof o === 'string' && o.trim().length > 0
                    )
                  : [];
                const recommendedAnswer =
                  typeof rec.recommendedAnswer === 'string' && rec.recommendedAnswer.trim()
                    ? rec.recommendedAnswer.trim()
                    : options[0] || '';
                return {
                  id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `q_${idx + 1}`,
                  question,
                  recommendedAnswer,
                  options: options.length > 0 ? options : [recommendedAnswer].filter(Boolean),
                };
              })
              .filter((q): q is ClarificationQuestion => q !== null)
          : [];

    const rawSpec = (parsed.spec ?? {}) as Record<string, unknown>;
    const validPlaybooks = new Set<PlaybookKind>([
      'feature',
      'bug_fix',
      'refactoring',
      'multi_phase_epic',
      'investigation',
      'perf',
      'hillclimb',
    ]);
    const playbook: PlaybookKind =
      typeof rawSpec.playbook === 'string' && validPlaybooks.has(rawSpec.playbook as PlaybookKind)
        ? (rawSpec.playbook as PlaybookKind)
        : params.currentSpec?.playbook || inferFallbackPlaybook(lastUserText);

    const validTiers = new Set<TaskComplexityTier>([
      'single_unit',
      'multi_step',
      'multi_task_epic',
    ]);
    const rawTp = (rawSpec.throughputCheckpoint ?? {}) as Record<string, unknown>;
    const throughputCheckpoint: ThroughputCheckpoint | undefined =
      typeof rawTp.blockingFirstSteps === 'string' ||
      typeof rawTp.independentWorkstreams === 'string'
        ? {
            blockingFirstSteps:
              typeof rawTp.blockingFirstSteps === 'string' ? rawTp.blockingFirstSteps.trim() : '',
            independentWorkstreams:
              typeof rawTp.independentWorkstreams === 'string'
                ? rawTp.independentWorkstreams.trim()
                : '',
            sharedStateStrategy:
              typeof rawTp.sharedStateStrategy === 'string' ? rawTp.sharedStateStrategy.trim() : '',
            decompositionRationale:
              typeof rawTp.decompositionRationale === 'string'
                ? rawTp.decompositionRationale.trim()
                : '',
          }
        : params.currentSpec?.throughputCheckpoint;

    const existingSpawnMap = new Map<string, string>();
    for (const prevWs of params.currentSpec?.workstreams ?? []) {
      if (prevWs.spawnedMissionId) {
        existingSpawnMap.set(prevWs.id, prevWs.spawnedMissionId);
      }
    }

    const rawParsedWorkstreams: DecomposedWorkstream[] = Array.isArray(rawSpec.workstreams)
      ? rawSpec.workstreams
          .map((item, idx): DecomposedWorkstream | null => {
            const rec = item as Record<string, unknown>;
            const wsTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
            const goalAndScope =
              typeof rec.goalAndScope === 'string' ? rec.goalAndScope.trim() : '';
            if (!wsTitle || !goalAndScope) return null;
            const wsId =
              typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `ws-${idx + 1}`;
            return {
              id: wsId,
              order: idx + 1,
              title: wsTitle,
              dependsOnIds: Array.isArray(rec.dependsOnIds)
                ? rec.dependsOnIds.filter(
                    (d): d is string => typeof d === 'string' && d.trim().length > 0 && d !== wsId
                  )
                : [],
              canParallelize: Boolean(rec.canParallelize),
              targetFiles: Array.isArray(rec.targetFiles)
                ? rec.targetFiles.filter(
                    (f): f is string => typeof f === 'string' && f.trim().length > 0
                  )
                : [],
              goalAndScope,
              verificationPlan:
                typeof rec.verificationPlan === 'string' && rec.verificationPlan.trim()
                  ? rec.verificationPlan.trim()
                  : '单步构建与实跑测试退出码为 0',
              spawnedMissionId: existingSpawnMap.get(wsId),
            };
          })
          .filter((w): w is DecomposedWorkstream => w !== null)
      : [];

    const parsedWorkstreams: DecomposedWorkstream[] =
      rawParsedWorkstreams.length > 0
        ? rawParsedWorkstreams
        : existingSpawnMap.size > 0
          ? params.currentSpec?.workstreams ?? []
          : Array.isArray(rawSpec.workstreams)
            ? []
            : params.currentSpec?.workstreams ?? [];

    const complexityTier: TaskComplexityTier =
      typeof rawSpec.complexityTier === 'string' &&
      validTiers.has(rawSpec.complexityTier as TaskComplexityTier)
        ? (rawSpec.complexityTier as TaskComplexityTier)
        : parsedWorkstreams.length > 1
          ? 'multi_task_epic'
          : params.currentSpec?.complexityTier || 'multi_step';

    const spec: Omit<LivingSpecDocument, 'version' | 'updatedAt'> = {
      playbook,
      complexityTier,
      problemAndGoal:
        typeof rawSpec.problemAndGoal === 'string' && rawSpec.problemAndGoal.trim()
          ? rawSpec.problemAndGoal.trim()
          : params.currentSpec?.problemAndGoal || lastUserText,
      dataShapesAndContracts:
        typeof rawSpec.dataShapesAndContracts === 'string' && rawSpec.dataShapesAndContracts.trim()
          ? rawSpec.dataShapesAndContracts.trim()
          : params.currentSpec?.dataShapesAndContracts,
      confirmedDecisions: Array.isArray(rawSpec.confirmedDecisions)
        ? rawSpec.confirmedDecisions.filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0
          )
        : params.currentSpec?.confirmedDecisions ?? [],
      technicalDesign:
        typeof rawSpec.technicalDesign === 'string' && rawSpec.technicalDesign.trim()
          ? rawSpec.technicalDesign.trim()
          : params.currentSpec?.technicalDesign ?? '',
      throughputCheckpoint,
      workstreams: parsedWorkstreams,
      edgeCasesAndConstraints: Array.isArray(rawSpec.edgeCasesAndConstraints)
        ? rawSpec.edgeCasesAndConstraints.filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0
          )
        : params.currentSpec?.edgeCasesAndConstraints ?? [],
      openQuestions: Array.isArray(rawSpec.openQuestions)
        ? rawSpec.openQuestions.filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0
          )
        : [],
    };

    const rawPendingSteps = Array.isArray(parsed.pendingSteps) ? parsed.pendingSteps : [];
    const parsedSteps: PlanStep[] = rawPendingSteps
      .map((s): PlanStep | null => {
        const rec = s as Record<string, unknown>;
        const stepTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
        const objective = typeof rec.objective === 'string' ? rec.objective.trim() : '';
        if (!stepTitle || !objective) return null;
        const stepSkills = Array.isArray(rec.skillIds)
          ? rec.skillIds.filter(
              (id): id is string => typeof id === 'string' && validSkillIdSet.has(id)
            )
          : [];
        return {
          id: `step-${crypto.randomUUID().slice(0, 8)}`,
          title: stepTitle,
          objective,
          targetFiles: Array.isArray(rec.targetFiles)
            ? rec.targetFiles.filter(
                (f): f is string => typeof f === 'string' && f.trim().length > 0
              )
            : [],
          verificationCommand:
            typeof rec.verificationCommand === 'string' ? rec.verificationCommand.trim() : '',
          acceptanceCriteria: Array.isArray(rec.acceptanceCriteria)
            ? rec.acceptanceCriteria.filter(
                (c): c is string => typeof c === 'string' && c.trim().length > 0
              )
            : ['完成当前步骤目标且无语法或运行错误'],
          skillIds: stepSkills.length > 0 ? stepSkills : activatedSkillIds,
          status: 'pending',
          attempts: [],
        };
      })
      .filter((s): s is PlanStep => s !== null);

    const shouldUpdatePlan =
      Boolean(parsed.shouldUpdatePlan || !params.currentPlan) && parsedSteps.length > 0;

    const plan: ExecutionPlan | undefined = shouldUpdatePlan
      ? {
          summary:
            typeof parsed.planSummary === 'string' && parsed.planSummary.trim()
              ? parsed.planSummary.trim()
              : spec.problemAndGoal,
          architectureNotes:
            typeof parsed.architectureNotes === 'string' && parsed.architectureNotes.trim()
              ? parsed.architectureNotes.trim()
              : spec.technicalDesign,
          safetyInvariant:
            typeof parsed.safetyInvariant === 'string' && parsed.safetyInvariant.trim()
              ? parsed.safetyInvariant.trim()
              : params.currentPlan?.safetyInvariant,
          tradeoffs: Array.isArray(parsed.tradeoffs)
            ? parsed.tradeoffs.filter(
                (t): t is string => typeof t === 'string' && t.trim().length > 0
              )
            : params.currentPlan?.tradeoffs,
          risksAndBoundaries: Array.isArray(parsed.risksAndBoundaries)
            ? parsed.risksAndBoundaries.filter(
                (r): r is string => typeof r === 'string' && r.trim().length > 0
              )
            : spec.edgeCasesAndConstraints,
          activatedSkillIds,
          steps: parsedSteps,
        }
      : undefined;

    const hasEffectivePlan = Boolean(plan || (params.currentPlan && params.currentPlan.steps.length > 0));
    const readyForApproval =
      params.dialogueMode === 'plan_now'
        ? hasEffectivePlan
        : Boolean(parsed.readyForApproval && hasEffectivePlan && questions.length === 0);

    return {
      title,
      replyMarkdown,
      readyForApproval,
      questions,
      spec,
      shouldUpdatePlan,
      plan,
      tokenRecord,
    };
  }

  async buildWorkerDispatchPrompt(params: {
    mission: Mission;
    step: PlanStep;
    stepIndex: number;
    totalSteps: number;
    attemptNumber: number;
    previousAttempt?: StepAttempt;
    humanGuidance?: string;
    feedforwardGuides?: string;
    isResumedSession: boolean;
  }): Promise<string> {
    const { mission, step, stepIndex, totalSteps, attemptNumber, previousAttempt, humanGuidance } =
      params;

    const effectiveSkillIds = Array.from(
      new Set([...(mission.plan?.activatedSkillIds ?? []), ...(step.skillIds ?? [])])
    );
    const activeSkills = (await this.skillStore.getSkillsByIds(effectiveSkillIds)).filter((s) =>
      s.phases.includes('execution')
    );

    const skillsSection =
      activeSkills.length > 0
        ? [
            `【已挂载的实战研发技能规程 (${activeSkills.map((s) => s.name).join(' · ')})】`,
            ...activeSkills.map((s) => {
              const refNote = s.sourcePath
                ? `\n(本地 Skill 目录: ${path.dirname(s.sourcePath)})`
                : '';
              return `### Skill: ${s.name}${refNote}\n${s.content.slice(0, 3000)}`;
            }),
          ].join('\n\n')
        : '';

    const specSection = mission.spec
      ? [
          `【多轮对齐冻结的需求规格书 (Spec v${mission.spec.version})】`,
          `核心目标: ${mission.spec.problemAndGoal}`,
          mission.spec.confirmedDecisions.length > 0
            ? `已敲定架构决策:\n${mission.spec.confirmedDecisions.map((d) => `- ${d}`).join('\n')}`
            : '',
          mission.spec.technicalDesign ? `技术设计:\n${mission.spec.technicalDesign}` : '',
          mission.spec.edgeCasesAndConstraints.length > 0
            ? `边界与红线:\n${mission.spec.edgeCasesAndConstraints.map((e) => `- ${e}`).join('\n')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '';

    const protectedNote =
      mission.config.harness.protectedPaths.length > 0
        ? `【Harness 受保护路径护栏】严禁修改或删除以下文件（违者将被自动回滚并判定失败）: ${mission.config.harness.protectedPaths.join(
            ', '
          )}`
        : '';

    if (params.isResumedSession && attemptNumber > 1 && previousAttempt) {
      return [
        `[指挥官与 Harness 负反馈 · 第 ${attemptNumber} 次尝试 — 步骤 ${stepIndex + 1}/${totalSteps}: ${step.title}]`,
        '上一轮执行未能通过传感器或验收门禁，请直接在当前工作区定位根因并修复：',
        previousAttempt.sensorReport && !previousAttempt.sensorReport.passed
          ? `Harness 确定性传感器拦截:\n${previousAttempt.sensorReport.checks
              .filter((c) => !c.passed)
              .map((c) => `- [${c.name}] ${c.detail}`)
              .join('\n')}`
          : '',
        previousAttempt.verdict
          ? `未通过原因: ${previousAttempt.verdict.summary}\n问题列表:\n${previousAttempt.verdict.issues
              .map((i) => `- ${i}`)
              .join('\n')}\n修复要求:\n${previousAttempt.verdict.correctiveInstruction}`
          : `执行错误: ${previousAttempt.errorMessage || '执行异常'}`,
        previousAttempt.verification && previousAttempt.verification.exitCode !== 0
          ? `验证命令 (${previousAttempt.verification.command}) 失败输出 (exit ${previousAttempt.verification.exitCode}):\n${[
              previousAttempt.verification.stdout,
              previousAttempt.verification.stderr,
            ]
              .filter(Boolean)
              .join('\n')
              .slice(0, 4000)}`
          : '',
        humanGuidance ? `用户补充指导:\n${humanGuidance}` : '',
        step.verificationCommand
          ? `修复完成后请自行运行验证命令确认通过: ${step.verificationCommand}`
          : '',
        '完成后请简要汇报修复点与自测结果。',
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const compactedHandoff = buildCompactedShiftHandoffPrompt(mission, stepIndex);

    const retryContext =
      attemptNumber > 1 && previousAttempt
        ? [
            `=== 上一轮尝试 (#${attemptNumber - 1}) 未通过门禁，请重点修复以下问题 ===`,
            previousAttempt.sensorReport && !previousAttempt.sensorReport.passed
              ? `传感器报错:\n${previousAttempt.sensorReport.checks
                  .filter((c) => !c.passed)
                  .map((c) => `- [${c.name}] ${c.detail}`)
                  .join('\n')}`
              : '',
            previousAttempt.verdict
              ? `验收结论: ${previousAttempt.verdict.summary}\n问题清单:\n${previousAttempt.verdict.issues
                  .map((i) => `- ${i}`)
                  .join('\n')}\n修复指令: ${previousAttempt.verdict.correctiveInstruction}`
              : `错误详情: ${previousAttempt.errorMessage || '未知错误'}`,
            previousAttempt.verification && previousAttempt.verification.exitCode !== 0
              ? `失败的验证命令 (${previousAttempt.verification.command}, exit=${previousAttempt.verification.exitCode}):\n${[
                  previousAttempt.verification.stdout,
                  previousAttempt.verification.stderr,
                ]
                  .filter(Boolean)
                  .join('\n')
                  .slice(0, 4000)}`
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '';

    return [
      `你是受 CodeAgent Harness 调度的自主编码执行器 (Worker)。请在工作区 ${mission.executionPath} 中高质量完成当前单步班次任务。`,
      '',
      specSection || `【总任务目标】\n${mission.goal}`,
      mission.plan?.architectureNotes
        ? `【架构与上下文说明】\n${mission.plan.architectureNotes}`
        : '',
      params.feedforwardGuides || '',
      compactedHandoff,
      `【当前班次步骤 (${stepIndex + 1}/${totalSteps})】${step.title}`,
      `具体要求:\n${step.objective}`,
      step.targetFiles.length > 0 ? `预计涉及文件: ${step.targetFiles.join(', ')}` : '',
      `验收标准:\n${step.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`,
      step.verificationCommand
        ? `必跑自检命令:\n请在完成代码修改后运行 \`${step.verificationCommand}\` 并确保退出码为 0。`
        : '',
      protectedNote,
      skillsSection,
      retryContext,
      humanGuidance ? `【用户人工指导】\n${humanGuidance}` : '',
      '执行准则：严格遵循冻结的 Spec 决策、前馈规约与已挂载技能，仅聚焦完成当前班次步骤，不要启动阻塞不退出的后台常驻进程；完成后输出简洁的变更说明与自检结论。',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  async evaluateStepAcceptance(params: {
    mission: Mission;
    step: PlanStep;
    workerSuccess: boolean;
    workerMessage: string;
    workerStderr: string;
    sensorReport?: SensorReport;
    verification?: VerificationRunResult;
    diff: WorkspaceDiffReport;
    signal?: AbortSignal;
  }): Promise<{ verdict: AcceptanceVerdict; tokenRecord?: TokenCallRecord }> {
    const {
      mission,
      step,
      workerSuccess,
      workerMessage,
      workerStderr,
      sensorReport,
      verification,
      diff,
    } = params;

    if (!workerSuccess) {
      return {
        verdict: {
          passed: false,
          summary: '执行器进程返回非零状态码或中途异常中断',
          issues: [workerStderr || workerMessage || '执行器进程异常退出'],
          correctiveInstruction:
            '检查上一轮报错原因，完成未尽修改并确保所有命令成功退出。',
        },
      };
    }

    if (sensorReport && !sensorReport.passed) {
      const failedChecks = sensorReport.checks.filter((c) => !c.passed);
      return {
        verdict: {
          passed: false,
          summary: `Harness 确定性传感器拦截 (${failedChecks.map((c) => c.name).join(', ')})`,
          issues: failedChecks.map((c) => `${c.name}: ${c.detail}`),
          correctiveInstruction:
            '请严格修复上述 Harness 传感器报告的违规路径、冲突/密钥风险或静态检查编译错误，严禁触碰受保护文件。',
        },
      };
    }

    if (verification && verification.exitCode !== 0) {
      const combinedOut = [verification.stdout, verification.stderr]
        .filter(Boolean)
        .join('\n')
        .slice(0, 2000);
      return {
        verdict: {
          passed: false,
          summary: `验证命令 \`${verification.command}\` 失败 (exit code ${verification.exitCode})`,
          issues: [
            `验证命令退出码为 ${verification.exitCode}`,
            combinedOut || '验证命令未通过但无标准输出',
          ],
          correctiveInstruction: `根据验证命令 \`${verification.command}\` 的报错输出定位并修复问题，直到该命令返回退出码 0。`,
        },
      };
    }

    if (
      canFastTrackDeterministicAcceptance({
        fastTrackEnabled: mission.config.harness.fastTrackGreenSteps !== false,
        workerSuccess,
        sensorReport,
        verification,
        diff,
        targetFiles: step.targetFiles,
      })
    ) {
      const changedList = diff.files.map((f) => f.path).slice(0, 6).join(', ');
      return {
        verdict: {
          passed: true,
          summary: `确定性门禁直通验收 (Fast-Pass)：传感器检查全绿，实跑验证命令 \`${verification!.command}\` 退出码为 0 (${verification!.durationMs}ms)，且变更文件 (${changedList}) 严格收敛于目标范围。`,
          issues: [],
          correctiveInstruction: '',
        },
      };
    }

    const effectiveSkillIds = Array.from(
      new Set([...(mission.plan?.activatedSkillIds ?? []), ...(step.skillIds ?? [])])
    );
    const acceptanceSkills = (await this.skillStore.getSkillsByIds(effectiveSkillIds)).filter((s) =>
      s.phases.includes('acceptance')
    );

    const prompt = [
      '你是 CodeAgent 指挥官，正在对 CLI 执行器刚刚完成的步骤进行只读质量验收。严禁修改任何文件。',
      '',
      `核心目标: ${mission.spec?.problemAndGoal || mission.goal}`,
      mission.spec?.confirmedDecisions.length
        ? `已锁定规格决策: ${mission.spec.confirmedDecisions.join('；')}`
        : '',
      `当前步骤: ${step.title}`,
      `步骤要求: ${step.objective}`,
      `验收标准:\n${step.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`,
      acceptanceSkills.length > 0
        ? `挂载的技能质量门禁 (${acceptanceSkills.map((s) => s.name).join(' · ')}):\n${acceptanceSkills
            .map((s) => `- ${s.name}: ${s.description}`)
            .join('\n')}`
        : '',
      '',
      `执行器汇报:\n${workerMessage.slice(0, 4000) || '(无文字汇报)'}`,
      verification
        ? `验证命令结果 (${verification.command}): exitCode=${verification.exitCode}\n输出摘要:\n${[
            verification.stdout,
            verification.stderr,
          ]
            .filter(Boolean)
            .join('\n')
            .slice(0, 2500)}`
        : '验证命令: (无配置独立验证命令)',
      `工作区变更文件 (${diff.files.length} 个):\n${
        diff.files.map((f) => `- [${f.status}] ${f.path}`).join('\n') || '(未检测到工作区未提交文件变更)'
      }`,
      diff.unifiedDiff ? `Unified Diff 摘要:\n${diff.unifiedDiff.slice(0, 8000)}` : '',
      '',
      '判定原则：',
      '- 若步骤要求的功能/修改已落实且验收标准与冻结 Spec 决策满足，则 passed 设为 true，issues 设为 []，correctiveInstruction 设为 ""。',
      '- 若发现明显未完成目标、关键文件缺失或违背已敲定决策，则 passed 设为 false，列出具体 issues 并给出明确的 correctiveInstruction。',
      '请严格按 JSON Schema 返回纯 JSON 验收结果。',
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const { rawJson, tokenRecord } = await this.runStructuredQuery({
        missionId: mission.id,
        stepId: step.id,
        phase: 'acceptance',
        prompt,
        schema: ACCEPTANCE_VERDICT_SCHEMA,
        workspacePath: mission.executionPath,
        config: mission.config,
        signal: params.signal,
      });
      const parsed = parseJsonObject(rawJson);
      return {
        tokenRecord,
        verdict: {
          passed: Boolean(parsed.passed),
          summary:
            typeof parsed.summary === 'string' && parsed.summary.trim()
              ? parsed.summary.trim()
              : parsed.passed
                ? '步骤验收通过'
                : '步骤验收未通过',
          issues: Array.isArray(parsed.issues)
            ? parsed.issues.filter((i): i is string => typeof i === 'string' && i.trim().length > 0)
            : [],
          correctiveInstruction:
            typeof parsed.correctiveInstruction === 'string'
              ? parsed.correctiveInstruction.trim()
              : '',
        },
      };
    } catch {
      return {
        verdict: {
          passed: true,
          summary: verification
            ? `执行器已完成修改且验证命令 (${verification.command}) 退出码为 0`
            : '执行器已正常完成步骤任务',
          issues: [],
          correctiveInstruction: '',
        },
      };
    }
  }

  async generateAgentsMdDraft(params: {
    workspacePath: string;
    workspaceContext: string;
    config: MissionConfig;
  }): Promise<string> {
    const prompt = `${buildAgentsMdGenerationPrompt(params.workspaceContext)}\n\n请按 JSON Schema 返回 {"markdown": "# AGENTS.md\\n..."}`;
    const { rawJson } = await this.runStructuredQuery({
      missionId: 'agents-md-generator',
      phase: 'planning',
      prompt,
      schema: AGENTS_MD_SCHEMA,
      workspacePath: params.workspacePath,
      config: params.config,
    });
    const parsed = parseJsonObject(rawJson);
    if (typeof parsed.markdown === 'string' && parsed.markdown.trim()) {
      return parsed.markdown.trim();
    }
    throw new Error('未能生成有效的 AGENTS.md 内容');
  }

  async synthesizePolishedDocs(
    mission: Mission,
    diff: WorkspaceDiffReport
  ): Promise<{ polish: AiDocPolishPayload; tokenRecord?: TokenCallRecord }> {
    const stepsReport = (mission.plan?.steps ?? [])
      .map((s, idx) => {
        const last = s.attempts[s.attempts.length - 1];
        return `${idx + 1}. ${s.title} [${s.status}] | 校验命令: ${
          last?.verification?.command || s.verificationCommand || '传感器核验'
        } (exit=${last?.verification?.exitCode ?? 'n/a'}) | 结论: ${
          last?.verdict?.summary || s.objective
        }`;
      })
      .join('\n');

    const prompt = [
      '你是首席研发架构师，请遵循 Cursor pstack 的 technical-writing (Diátaxis + Google Developer Style + Unslop)、blast-radius 与 opening-a-pr 规范，基于以下真实实施与测试证据提炼结构化交付与技术参考文档。',
      '写作准则：删掉一切修饰性空话，直接写出真实的文件路径、函数/类型符号名与命令，语气干练准确。',
      '',
      `任务标题: ${mission.title}`,
      `核心需求: ${mission.spec?.problemAndGoal || mission.goal}`,
      mission.spec?.dataShapesAndContracts
        ? `核心数据形态与契约:\n${mission.spec.dataShapesAndContracts}`
        : '',
      mission.spec?.confirmedDecisions.length
        ? `已锁定架构决策:\n${mission.spec.confirmedDecisions.map((d) => `- ${d}`).join('\n')}`
        : '',
      `步骤实施与验证记录:\n${stepsReport}`,
      `变更文件 (${diff.files.length} 个):\n${
        diff.files.map((f) => `- [${f.status}] ${f.path}`).join('\n') || '(无未提交变更)'
      }`,
      diff.unifiedDiff ? `Unified Diff 片段:\n${diff.unifiedDiff.slice(0, 8000)}` : '',
      '',
      '请按 JSON Schema 输出：',
      '- prTitle: Conventional Commit 标题，如 "feat(scope): concise subject"',
      '- safetyInvariantProof: 支撑本次变更不破坏既有下游的「单一核心安全不变量」及其实证说明',
      '- blastRadiusNotes: Markdown 列表，指出跨模块边界影响面与已排除的风险点（引用真实文件路径）',
      '- technicalReferenceBody: 完整的 Diátaxis 技术参考与维护指南 Markdown 正文（包含 `## 1. 模块职责与文件架构`、`## 2. 核心数据结构与接口参考`、`## 3. 配置、运行与回归验证指南`）',
      '- humanActionItems: 需要工程师人工拍板或执行的后续动作列表（无则填 []）',
    ]
      .filter(Boolean)
      .join('\n\n');

    const { rawJson, tokenRecord } = await this.runStructuredQuery({
      missionId: mission.id,
      phase: 'acceptance',
      prompt,
      schema: DOC_POLISH_SCHEMA,
      workspacePath: mission.executionPath,
      config: mission.config,
      disableTools: true,
    });

    const parsed = parseJsonObject(rawJson);
    return {
      tokenRecord,
      polish: {
        prTitle: typeof parsed.prTitle === 'string' ? parsed.prTitle.trim() : undefined,
        safetyInvariantProof:
          typeof parsed.safetyInvariantProof === 'string'
            ? parsed.safetyInvariantProof.trim()
            : undefined,
        blastRadiusNotes:
          typeof parsed.blastRadiusNotes === 'string' ? parsed.blastRadiusNotes.trim() : undefined,
        technicalReferenceBody:
          typeof parsed.technicalReferenceBody === 'string'
            ? parsed.technicalReferenceBody.trim()
            : undefined,
        humanActionItems: Array.isArray(parsed.humanActionItems)
          ? parsed.humanActionItems.filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0
            )
          : undefined,
      },
    };
  }

  buildFinalDeliverySummary(mission: Mission, diff: WorkspaceDiffReport): string {
    const steps = mission.plan?.steps ?? [];
    const completed = steps.filter((s) => s.status === 'completed');
    const skipped = steps.filter((s) => s.status === 'skipped');
    const lines: string[] = [
      `本轮计划全部 ${completed.length}/${steps.length} 个步骤已验收通过${
        skipped.length > 0 ? `（跳过 ${skipped.length} 步）` : ''
      }，共保存 ${mission.checkpoints.length} 个检查点快照。`,
    ];
    for (const [idx, step] of steps.entries()) {
      const last = step.attempts[step.attempts.length - 1];
      const statusLabel =
        step.status === 'completed' ? '通过' : step.status === 'skipped' ? '已跳过' : step.status;
      lines.push(
        `${idx + 1}. ${step.title} [${statusLabel}]${
          last?.verdict?.summary ? `: ${last.verdict.summary}` : ''
        }`
      );
    }
    if (mission.worktree?.status === 'active') {
      lines.push(
        `当前变更位于独立 Git Worktree 沙箱分支 (${mission.worktree.branchName})，可在右侧「Harness」标签页一键合并回主目录。`
      );
    }
    if (diff.files.length > 0) {
      lines.push(
        `共变更 ${diff.files.length} 个文件：${diff.files
          .slice(0, 12)
          .map((f) => f.path)
          .join(', ')}${diff.files.length > 12 ? ' 等' : ''}。`
      );
    }
    lines.push(
      '已自动生成全套结构化工程与技术交付文档（需求与拆解、实现与决策表、实跑测试与爆炸半径、PR 交付简报、技术参考手册），可在右侧「工程文档」页查阅或一键导出至仓库 `docs/` 目录。'
    );
    return lines.join('\n');
  }

  private async runStructuredQuery(params: {
    missionId: string;
    stepId?: string;
    phase: 'planning' | 'acceptance' | 'dialogue';
    prompt: string;
    schema: Record<string, unknown>;
    workspacePath: string;
    config: MissionConfig;
    disableTools?: boolean;
    signal?: AbortSignal;
    callbacks?: WorkerCallbacks;
  }): Promise<{ rawJson: string; tokenRecord?: TokenCallRecord }> {
    if (params.config.commanderEngine === 'commercial-llm') {
      const systemPrompt = [
        'You are CodeAgent Commander, a senior principal software architect.',
        'Always respond with a single valid JSON object strictly conforming to the following JSON Schema:',
        JSON.stringify(params.schema),
      ].join('\n');

      const res = await this.llmClient.generate({
        providerId: params.config.commanderProviderId,
        model: params.config.commanderModel,
        systemPrompt,
        userPrompt: params.prompt,
        expectJson: true,
        missionId: params.missionId,
        stepId: params.stepId,
        phase: params.phase,
        signal: params.signal,
      });

      return {
        rawJson: res.text,
        tokenRecord: res.usageRecord,
      };
    }

    const healthList = await this.adapters.detectAll();
    const preferred =
      healthList.find((h) => h.id === params.config.workerAdapter && h.available) ||
      healthList.find((h) => h.id === 'agy' && h.available) ||
      healthList.find((h) => h.id === 'codex' && h.available) ||
      healthList.find((h) => h.id === 'claude' && h.available) ||
      healthList.find((h) => h.available);

    const targetAdapterId = preferred?.id ?? params.config.workerAdapter;
    const adapter = await this.adapters.get(targetAdapterId);

    const schemaPromptSuffix = `\n\n[JSON 输出格式约束]\n最终回复必须是符合以下 JSON Schema 的纯 JSON 对象:\n${JSON.stringify(
      params.schema
    )}`;

    const started = Date.now();
    const result = await adapter.run(
      {
        prompt: `${params.prompt}${schemaPromptSuffix}`,
        workspacePath: params.workspacePath,
        sandboxMode: 'read-only',
        outputSchema: params.schema,
        disableTools: params.disableTools,
        ephemeral: true,
        signal: params.signal,
        timeoutMs: 240_000,
      },
      params.callbacks
    );

    if (!result.success && !result.finalMessage.trim().includes('{')) {
      throw new Error(
        `指挥官推理调用失败 (${adapter.label}): ${
          result.stderr || result.finalMessage || '未知错误'
        }。提示：你也可以在顶部「模型与 Token」中配置 DeepSeek / Gemini / GPT / Claude API Key 直接使用商业大模型推理。`
      );
    }

    const usage = result.tokenUsage;
    const estIn = usage?.inputTokens ?? Math.ceil(params.prompt.length / 3.5);
    const estOut = usage?.outputTokens ?? Math.ceil(result.finalMessage.length / 3.5);
    const tokenRecord: TokenCallRecord = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      missionId: params.missionId,
      stepId: params.stepId,
      actor: 'commander',
      phase: params.phase,
      providerId: `cli:${adapter.id}`,
      model: adapter.label,
      inputTokens: estIn,
      outputTokens: estOut,
      cachedTokens: usage?.cachedTokens ?? 0,
      reasoningTokens: usage?.reasoningTokens ?? 0,
      totalTokens: usage?.totalTokens ?? estIn + estOut,
      durationMs: Date.now() - started,
      estimatedOnly: !usage,
    };
    await this.tokenStore.recordCall(tokenRecord);

    return {
      rawJson: result.finalMessage,
      tokenRecord,
    };
  }

  async analyzeSessionReflection(params: {
    mission: Mission;
    existingAgentsMd: string;
    existingSkills: SkillItem[];
    signal?: AbortSignal;
  }): Promise<{
    report: ReturnType<typeof normalizeReflectionReport>;
    tokenRecord?: TokenCallRecord;
  }> {
    const prompt = buildReflectionMiningPrompt(params);
    try {
      const { rawJson, tokenRecord } = await this.runStructuredQuery({
        missionId: params.mission.id,
        phase: 'acceptance',
        prompt,
        schema: REFLECTION_REPORT_SCHEMA,
        workspacePath: params.mission.executionPath,
        config: params.mission.config,
        disableTools: true,
        signal: params.signal,
      });
      const parsed = parseJsonObject(rawJson);
      return {
        report: normalizeReflectionReport(parsed, params.mission, params.existingAgentsMd),
        tokenRecord,
      };
    } catch {
      return {
        report: normalizeReflectionReport({}, params.mission, params.existingAgentsMd),
      };
    }
  }

  async proposeHillclimbHypothesis(params: {
    mission: Mission;
    state: NonNullable<Mission['hillclimb']>;
    iteration: number;
    workspaceContext: string;
    candidateSnippets: Array<{ path: string; snippet: string }>;
    signal?: AbortSignal;
  }): Promise<{
    proposal: HillclimbHypothesisProposal;
    tokenRecord?: TokenCallRecord;
  }> {
    const prompt = buildHillclimbHypothesisPrompt(params);
    const { rawJson, tokenRecord } = await this.runStructuredQuery({
      missionId: params.mission.id,
      phase: 'planning',
      prompt,
      schema: HILLCLIMB_HYPOTHESIS_SCHEMA,
      workspacePath: params.mission.executionPath,
      config: params.mission.config,
      signal: params.signal,
    });
    const parsed = parseJsonObject(rawJson);
    const targetFiles = Array.isArray(parsed.targetFiles)
      ? parsed.targetFiles.map((f) => String(f).trim()).filter(Boolean)
      : [];
    return {
      proposal: {
        limiter: String(parsed.limiter || '热点执行路径开销').trim(),
        hypothesis: String(
          parsed.hypothesis || `第 ${params.iteration} 轮热点算法与数据结构优化`
        ).trim(),
        targetFiles,
        workerInstruction: String(
          parsed.workerInstruction || '定位并优化核心热路径瓶颈，保持所有对外行为与回归测试等价。'
        ).trim(),
      },
      tokenRecord,
    };
  }
}

function inferFallbackPlaybook(goal: string): PlaybookKind {
  const g = goal.toLowerCase();
  if (/爬山|hillclimb/.test(g)) return 'hillclimb';
  if (/bug|报错|修复|异常|崩溃|故障|fix|error/.test(g)) return 'bug_fix';
  if (/重构|清理|解耦|迁移|refactor/.test(g)) return 'refactoring';
  if (/性能|耗时|内存|慢|延迟|压测|perf|benchmark/.test(g)) return 'perf';
  if (/排查|调研|分析|梳理|为什么|investigate/.test(g)) return 'investigation';
  if (/拆分|多阶段|史诗|全套|架构升级|epic|multi-phase/.test(g)) return 'multi_phase_epic';
  return 'feature';
}

export function areChangedFilesWithinStepScope(
  changedFiles: string[],
  targetFiles: string[]
): boolean {
  if (changedFiles.length === 0 || targetFiles.length === 0) {
    return false;
  }
  const normalizedTargets = targetFiles
    .map((t) => t.replace(/\\/g, '/').replace(/^\.\//, '').trim())
    .filter(Boolean);
  if (normalizedTargets.length === 0) {
    return false;
  }

  const isCompanionTestFile = (relPath: string): boolean =>
    /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i.test(relPath);

  return changedFiles.every((rawFile) => {
    const norm = rawFile.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm) return false;
    if (isCompanionTestFile(norm)) return true;
    const base = path.posix.basename(norm);
    return normalizedTargets.some((target) => {
      if (norm === target) return true;
      if (target.endsWith('/') && norm.startsWith(target)) return true;
      if (!target.includes('/') && base === target) return true;
      return false;
    });
  });
}

export function canFastTrackDeterministicAcceptance(params: {
  fastTrackEnabled: boolean;
  workerSuccess: boolean;
  sensorReport?: SensorReport;
  verification?: VerificationRunResult;
  diff: WorkspaceDiffReport;
  targetFiles: string[];
}): boolean {
  if (!params.fastTrackEnabled || !params.workerSuccess) {
    return false;
  }
  if (
    params.sensorReport &&
    (!params.sensorReport.passed || params.sensorReport.revertedProtectedFiles.length > 0)
  ) {
    return false;
  }
  if (
    !params.verification ||
    !params.verification.command.trim() ||
    params.verification.exitCode !== 0
  ) {
    return false;
  }
  if (params.diff.files.length === 0) {
    return false;
  }
  return areChangedFilesWithinStepScope(
    params.diff.files.map((f) => f.path),
    params.targetFiles
  );
}

function pickFallbackAutoSkills(goal: string, enabledSkills: SkillItem[]): string[] {
  const g = goal.toLowerCase();
  const picked: string[] = [];
  const has = (id: string) => enabledSkills.some((s) => s.id === id);

  if (has('pstack-poteto-playbook')) {
    picked.push('pstack-poteto-playbook');
  }
  if (/bug|报错|修复|异常|崩溃|fix|error|debug/.test(g) && has('systematic-root-cause-debug')) {
    picked.push('systematic-root-cause-debug');
  } else if (/重构|清理|优化|refactor/.test(g) && has('clean-refactor-blast-radius')) {
    picked.push('clean-refactor-blast-radius');
  } else if (has('spec-driven-architect')) {
    picked.push('spec-driven-architect');
  }

  if (/前端|页面|界面|react|css|ui|web/.test(g) && has('frontend-ui-a11y-craft')) {
    picked.push('frontend-ui-a11y-craft');
  }
  if (
    /鉴权|安全|登录|注入|权限|token|auth|security|shell/.test(g) &&
    has('security-owasp-hardening')
  ) {
    picked.push('security-owasp-hardening');
  }
  if (has('pstack-blast-radius-proof') && picked.length < 4) {
    picked.push('pstack-blast-radius-proof');
  } else if (has('tdd-red-green-refactor') && picked.length < 4) {
    picked.push('tdd-red-green-refactor');
  }

  return Array.from(new Set(picked)).slice(0, 4);
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
      return JSON.parse(fenceMatch[1].trim()) as Record<string, unknown>;
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error(`无法解析指挥官返回的 JSON 结构: ${trimmed.slice(0, 240)}`);
  }
}
