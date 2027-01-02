export type WorkerAdapterId = string;

export type SandboxMode = 'workspace-write' | 'read-only' | 'danger-full-access';

export type LlmProviderId =
  | 'deepseek'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'custom-gateway';

export type CommanderEngineType = 'commercial-llm' | 'worker-cli-readonly';

export type LlmApiProtocol = 'openai-compatible' | 'gemini-native' | 'anthropic-native';

export interface LlmProviderConfig {
  id: LlmProviderId;
  label: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  defaultModel: string;
  presetModels: string[];
  hasApiKey: boolean;
  maskedApiKey?: string;
  enabled: boolean;
}

export interface LlmProviderUpdateInput {
  id: LlmProviderId;
  protocol?: LlmApiProtocol;
  baseUrl?: string;
  defaultModel?: string;
  presetModels?: string[];
  apiKey?: string;
  clearApiKey?: boolean;
  enabled?: boolean;
}

export interface TokenUsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  callCount: number;
}

export interface TokenCallRecord {
  id: string;
  timestamp: string;
  missionId?: string;
  stepId?: string;
  actor: 'commander' | 'worker';
  phase: 'planning' | 'acceptance' | 'execution' | 'probe' | 'dialogue';
  providerId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs: number;
  estimatedOnly?: boolean;
}

export interface MissionTokenSummary {
  commander: TokenUsageBreakdown;
  worker: TokenUsageBreakdown;
  total: TokenUsageBreakdown;
  calls: TokenCallRecord[];
}

export interface ProviderTokenBucket extends TokenUsageBreakdown {
  providerId: string;
  models: Record<string, TokenUsageBreakdown>;
}

export interface GlobalTokenLedger {
  updatedAt: string;
  grandTotal: TokenUsageBreakdown;
  byProvider: Record<string, ProviderTokenBucket>;
  recentCalls: TokenCallRecord[];
}

export type WorkerPromptMode = 'stdin' | 'arg' | 'file';

export type WorkerOutputMode =
  | 'text-ansi'
  | 'jsonl-auto'
  | 'agy-stream-json'
  | 'codex-jsonl'
  | 'claude-stream-json';

export interface WorkerProfile {
  id: WorkerAdapterId;
  label: string;
  description: string;
  executable: string;
  argsTemplate: string;
  resumeArgsTemplate?: string;
  promptMode: WorkerPromptMode;
  outputMode: WorkerOutputMode;
  versionArgs: string;
  envVars: Record<string, string>;
  webConsoleUrl?: string;
  isPreset?: boolean;
}

export interface AdapterHealth {
  id: WorkerAdapterId;
  label: string;
  available: boolean;
  binaryPath?: string;
  version?: string;
  description: string;
  webConsoleUrl?: string;
  outputMode: WorkerOutputMode;
  promptMode: WorkerPromptMode;
  isPreset?: boolean;
}

export type SkillCategory =
  | 'architecture'
  | 'testing'
  | 'debugging'
  | 'security'
  | 'refactoring'
  | 'standards'
  | 'frontend'
  | 'custom';

export type SkillPhase = 'planning' | 'execution' | 'acceptance';

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  category: SkillCategory;
  tags: string[];
  phases: SkillPhase[];
  content: string;
  source: 'builtin' | 'local-file' | 'user-created';
  sourcePath?: string;
  enabled: boolean;
  updatedAt: string;
}

export interface SkillScanReport {
  scannedDir: string;
  discoveredCount: number;
  importedSkills: SkillItem[];
}

/* ==================== Agent Harness Engineering Types ==================== */

export interface HarnessConfig {
  useGitWorktree: boolean;
  enableCheckpoints: boolean;
  writeProgressLedger: boolean;
  freshContextPerStep: boolean;
  injectAgentsMd: boolean;
  enableBackpressureSensors: boolean;
  fastTrackGreenSteps?: boolean;
  customSensorCommands: string[];
  protectedPaths: string[];
  enableDoomLoopBreaker: boolean;
  maxTokenBudget: number;
}

export interface WorktreeRuntimeInfo {
  enabled: boolean;
  baseWorkspacePath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  status: 'active' | 'merged' | 'discarded';
  createdAt: string;
  mergedAt?: string;
  mergedCommitSha?: string;
}

export interface MissionCheckpoint {
  id: string;
  label: string;
  createdAt: string;
  stepIndex: number;
  stepId?: string;
  kind: 'git-commit' | 'file-snapshot';
  gitCommitSha?: string;
  snapshotDir?: string;
  changedFilesCount: number;
}

export interface SensorCheckItem {
  name: string;
  passed: boolean;
  detail: string;
  durationMs?: number;
}

export interface SensorReport {
  passed: boolean;
  checks: SensorCheckItem[];
  revertedProtectedFiles: string[];
}

export interface RepoGuideInfo {
  foundFiles: Array<{ relativePath: string; lineCount: number; preview: string }>;
  hasAgentsMd: boolean;
  detectedSensors: string[];
}

/* ==================== Multi-Turn Dialogue & Living Spec Types ==================== */

export type DialogueMode = 'grill' | 'co_design' | 'plan_now';

export type ExecutionPace = 'auto_all' | 'step_by_step';

export type PlaybookKind =
  | 'feature'
  | 'bug_fix'
  | 'refactoring'
  | 'multi_phase_epic'
  | 'investigation'
  | 'perf'
  | 'hillclimb';

export type TaskComplexityTier = 'single_unit' | 'multi_step' | 'multi_task_epic';

export interface ThroughputCheckpoint {
  blockingFirstSteps: string;
  independentWorkstreams: string;
  sharedStateStrategy: string;
  decompositionRationale: string;
}

export interface DecomposedWorkstream {
  id: string;
  order: number;
  title: string;
  dependsOnIds: string[];
  canParallelize: boolean;
  targetFiles: string[];
  goalAndScope: string;
  verificationPlan: string;
  spawnedMissionId?: string;
}

export interface DecisionLogEntry {
  ts: string;
  phase: string;
  decision: string;
  why: string;
  evidence: string;
  result: string;
}

export interface AiDocPolishSnapshot {
  prTitle?: string;
  safetyInvariantProof?: string;
  blastRadiusNotes?: string;
  technicalReferenceBody?: string;
  humanActionItems?: string[];
}

export interface MissionDocumentationSuite {
  generatedAt: string;
  version: number;
  internalDocsDir: string;
  exportedDir?: string;
  aiPolished?: boolean;
  aiPolish?: AiDocPolishSnapshot;
  decisionsTsv: string;
  requirementAndDecompositionDoc: string;
  implementationAndDecisionsDoc: string;
  verificationAndBlastRadiusDoc: string;
  deliveryBriefingDoc: string;
  technicalReferenceDoc: string;
}

export interface ClarificationQuestion {
  id: string;
  question: string;
  recommendedAnswer: string;
  options: string[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'commander' | 'system';
  content: string;
  createdAt: string;
  dialogueMode?: DialogueMode;
  attachedFiles?: string[];
  questions?: ClarificationQuestion[];
  specVersion?: number;
  planVersion?: number;
  readyForApproval?: boolean;
  stepBadge?: string;
}

export interface LivingSpecDocument {
  version: number;
  updatedAt: string;
  playbook?: PlaybookKind;
  complexityTier?: TaskComplexityTier;
  problemAndGoal: string;
  dataShapesAndContracts?: string;
  confirmedDecisions: string[];
  technicalDesign: string;
  throughputCheckpoint?: ThroughputCheckpoint;
  workstreams?: DecomposedWorkstream[];
  edgeCasesAndConstraints: string[];
  openQuestions: string[];
}

/* ==================== Mission & Orchestration Types ==================== */

export type MissionStatus =
  | 'drafting_plan'
  | 'discussing'
  | 'awaiting_clarification'
  | 'awaiting_approval'
  | 'executing'
  | 'awaiting_step_confirmation'
  | 'paused'
  | 'needs_attention'
  | 'completed'
  | 'failed';

export type PlanStepStatus =
  | 'pending'
  | 'running'
  | 'verifying'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface VerificationRunResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface AcceptanceVerdict {
  passed: boolean;
  summary: string;
  issues: string[];
  correctiveInstruction: string;
}

export interface StepAttempt {
  attemptNumber: number;
  startedAt: string;
  finishedAt?: string;
  workerAdapter: WorkerAdapterId;
  threadId?: string;
  dispatchedPrompt: string;
  workerSummary: string;
  commandsRun: number;
  verification?: VerificationRunResult;
  sensorReport?: SensorReport;
  errorFingerprint?: string;
  changedFiles: string[];
  verdict?: AcceptanceVerdict;
  tokenUsage?: TokenUsageBreakdown;
  errorMessage?: string;
}

export interface PlanStep {
  id: string;
  title: string;
  objective: string;
  targetFiles: string[];
  verificationCommand: string;
  acceptanceCriteria: string[];
  skillIds?: string[];
  status: PlanStepStatus;
  attempts: StepAttempt[];
}

export interface ExecutionPlan {
  version?: number;
  summary: string;
  architectureNotes: string;
  safetyInvariant?: string;
  tradeoffs?: string[];
  risksAndBoundaries: string[];
  activatedSkillIds: string[];
  steps: PlanStep[];
}

export type MissionEventKind =
  | 'status_changed'
  | 'chat_updated'
  | 'commander_thought'
  | 'clarification_requested'
  | 'plan_ready'
  | 'docs_updated'
  | 'subtask_spawned'
  | 'step_started'
  | 'worker_thread'
  | 'worker_command'
  | 'worker_message'
  | 'worker_warning'
  | 'sensor_report'
  | 'checkpoint_saved'
  | 'circuit_breaker'
  | 'verification_result'
  | 'acceptance_verdict'
  | 'hillclimb_iteration'
  | 'reflection_applied'
  | 'token_usage'
  | 'mission_completed'
  | 'error';

export interface MissionEvent {
  id: string;
  timestamp: string;
  kind: MissionEventKind;
  stepId?: string;
  title: string;
  detail?: string;
  command?: string;
  commandItemId?: string;
  commandStatus?: 'in_progress' | 'completed' | 'failed';
  exitCode?: number | null;
  output?: string;
  passed?: boolean;
  meta?: Record<string, unknown>;
}

export interface WorkspaceChangeFile {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  additions?: number;
  deletions?: number;
}

export interface WorkspaceDiffReport {
  isGitRepo: boolean;
  branch?: string;
  files: WorkspaceChangeFile[];
  unifiedDiff: string;
  capturedAt: string;
}

export interface MissionConfig {
  workerAdapter: WorkerAdapterId;
  sandboxMode: SandboxMode;
  commanderEngine: CommanderEngineType;
  commanderProviderId: LlmProviderId;
  commanderModel: string;
  skillMode: 'auto' | 'manual';
  selectedSkillIds: string[];
  executionPace: ExecutionPace;
  maxRetriesPerStep: number;
  reuseWorkerSessionOnRetry: boolean;
  workerModel?: string;
  harness: HarnessConfig;
}

export interface Mission {
  id: string;
  title: string;
  goal: string;
  workspacePath: string;
  executionPath: string;
  status: MissionStatus;
  createdAt: string;
  updatedAt: string;
  pinned?: boolean;
  archived?: boolean;
  tags?: string[];
  parentMissionId?: string;
  sourceWorkstreamId?: string;
  childMissionIds?: string[];
  config: MissionConfig;
  messages: ChatMessage[];
  spec?: LivingSpecDocument;
  clarifications?: ClarificationQuestion[];
  clarificationAnswers?: Record<string, string>;
  plan?: ExecutionPlan;
  planVersion: number;
  currentStepIndex: number;
  events: MissionEvent[];
  decisionTrail?: DecisionLogEntry[];
  docsSuite?: MissionDocumentationSuite;
  tokenUsage: MissionTokenSummary;
  worktree?: WorktreeRuntimeInfo;
  checkpoints: MissionCheckpoint[];
  repoGuide?: RepoGuideInfo;
  progressMarkdown?: string;
  latestDiff?: WorkspaceDiffReport;
  reflection?: MissionReflectionReport;
  hillclimb?: HillclimbRunState;
  finalSummary?: string;
  errorMessage?: string;
}

export interface MissionSummary {
  id: string;
  title: string;
  goal: string;
  workspacePath: string;
  executionPath: string;
  status: MissionStatus;
  createdAt: string;
  updatedAt: string;
  pinned: boolean;
  archived: boolean;
  tags: string[];
  parentMissionId?: string;
  sourceWorkstreamId?: string;
  childCount?: number;
  playbook?: PlaybookKind;
  complexityTier?: TaskComplexityTier;
  workstreamCount?: number;
  hasDocsSuite?: boolean;
  isRunning?: boolean;
  needsAttention: boolean;
  retryCount: number;
  anomalyCount: number;
  unresolvedAnomalyCount: number;
  lastAnomalySummary?: string;
  workerAdapter: WorkerAdapterId;
  stepCount: number;
  completedStepCount: number;
  hillclimbSummary?: string;
  totalTokens: number;
  worktreeActive?: boolean;
  worktreeBranch?: string;
  checkpointCount: number;
  turnCount: number;
  currentStepTitle?: string;
}

/* ==================== Root-Cause Forensics & Issue Traceability Types ==================== */

export type FaultLayer =
  | 'spec_or_prompt'
  | 'worker_cli'
  | 'harness_sensor'
  | 'verification_test'
  | 'commander_acceptance'
  | 'system_runtime';

export type IncidentSeverity = 'critical' | 'warning' | 'recovered';

export interface ForensicIncident {
  id: string;
  timestamp: string;
  severity: IncidentSeverity;
  layer: FaultLayer;
  stepId?: string;
  stepIndex?: number;
  stepTitle?: string;
  attemptNumber?: number;
  title: string;
  evidence: string;
  outputExcerpt?: string;
  errorFingerprint?: string;
  threadId?: string;
  safeRollbackCheckpointId?: string;
  safeRollbackCheckpointLabel?: string;
  resolutionHint: string;
}

export interface StepForensicTrace {
  stepId: string;
  stepIndex: number;
  title: string;
  status: PlanStepStatus;
  verificationCommand: string;
  targetFiles: string[];
  preStepCheckpoint?: MissionCheckpoint;
  postStepCheckpoint?: MissionCheckpoint;
  attempts: Array<{
    attemptNumber: number;
    startedAt: string;
    finishedAt?: string;
    durationMs?: number;
    workerAdapter: WorkerAdapterId;
    threadId?: string;
    cliResumeCommand?: string;
    localReproTestCommand?: string;
    dispatchedPrompt: string;
    promptDiffFromPrevAttempt?: string;
    workerSummary: string;
    commandsRun: number;
    changedFiles: string[];
    sensorPassed: boolean;
    failedSensors: string[];
    revertedProtectedFiles: string[];
    verificationExitCode?: number;
    verificationOutput?: string;
    verdictPassed?: boolean;
    verdictSummary?: string;
    verdictIssues: string[];
    correctiveInstruction?: string;
    errorFingerprint?: string;
    errorMessage?: string;
  }>;
}

export interface MissionForensicsReport {
  missionId: string;
  generatedAt: string;
  healthStatus: 'healthy' | 'self_healed' | 'degraded' | 'blocked';
  totalAttempts: number;
  totalRetries: number;
  failedCommandCount: number;
  sensorInterceptCount: number;
  circuitBreakerTrips: number;
  incidents: ForensicIncident[];
  stepTraces: StepForensicTrace[];
  postmortemMarkdown: string;
}

/* ==================== pstack /reflect & Encode Lessons in Structure ==================== */

export type ReflectTargetKind = 'agents_md' | 'harness_sensor' | 'skill';

export interface ReflectAcceptedItem {
  id: string;
  problem: string;
  failureExample?: string;
  targetKind: ReflectTargetKind;
  targetLabel: string;
  proposedContent: string;
  skillId?: string;
  skillName?: string;
  skillCategory?: SkillCategory;
  applied?: boolean;
}

export interface ReflectRejectedItem {
  finding: string;
  reason: string;
}

export interface ReflectBacklogItem {
  checkIdea: string;
  rationale: string;
}

export interface MissionReflectionReport {
  generatedAt: string;
  accepted: ReflectAcceptedItem[];
  rejected: ReflectRejectedItem[];
  structuralBacklog: ReflectBacklogItem[];
  lastAppliedSummary?: string;
}

export interface ApplyReflectionResult {
  mission: Mission;
  updatedAgentsMdPath?: string;
  addedSensorCommands: string[];
  upsertedSkillIds: string[];
  skills: SkillItem[];
}

/* ==================== pstack Hillclimb & Benchmark Checklist ==================== */

export type HillclimbDirection = 'lower_is_better' | 'higher_is_better';

export interface HillclimbConfig {
  metricName: string;
  metricUnit: string;
  direction: HillclimbDirection;
  benchmarkCommand: string;
  metricPattern: string;
  regressionGateCommand: string;
  frozenBenchmarkPaths: string[];
  sampleRuns: number;
  minImprovementPct: number;
  maxIterations: number;
  minIterationsFloor: number;
  targetValue?: number;
}

export interface HillclimbSampleStats {
  runs: number[];
  median: number;
  min: number;
  max: number;
  spreadPct: number;
}

export interface HillclimbIterationRecord {
  iteration: number;
  timestamp: string;
  limiter: string;
  hypothesis: string;
  changeSummary: string;
  changedFiles: string[];
  beforeMedian: number;
  afterStats?: HillclimbSampleStats;
  deltaPct?: number;
  testsPassed: boolean;
  verdict: 'kept' | 'reverted';
  verdictReason: string;
  checkpointId?: string;
  durationMs: number;
}

export interface HillclimbRunState {
  status: 'running' | 'completed' | 'paused' | 'failed';
  startedAt: string;
  finishedAt?: string;
  config: HillclimbConfig;
  baseline?: HillclimbSampleStats;
  baselineCheckpointId?: string;
  bestStats?: HillclimbSampleStats;
  bestCheckpointId?: string;
  bestIteration: number;
  cumulativeImprovementPct: number;
  iterations: HillclimbIterationRecord[];
  tsvLedger: string;
  stopReason?: string;
}

export interface AppSettings {
  defaultWorkerAdapter: WorkerAdapterId;
  defaultSandboxMode: SandboxMode;
  commanderEngine: CommanderEngineType;
  activeProviderId: LlmProviderId;
  activeCommanderModel: string;
  defaultSkillMode: 'auto' | 'manual';
  defaultExecutionPace: ExecutionPace;
  defaultMaxRetriesPerStep: number;
  maxConcurrentWorkers: number;
  reuseWorkerSessionOnRetry: boolean;
  workerModel: string;
  defaultHarness: HarnessConfig;
  providers: LlmProviderConfig[];
}

export interface AppSettingsUpdate {
  defaultWorkerAdapter?: WorkerAdapterId;
  defaultSandboxMode?: SandboxMode;
  commanderEngine?: CommanderEngineType;
  activeProviderId?: LlmProviderId;
  activeCommanderModel?: string;
  defaultSkillMode?: 'auto' | 'manual';
  defaultExecutionPace?: ExecutionPace;
  defaultMaxRetriesPerStep?: number;
  maxConcurrentWorkers?: number;
  reuseWorkerSessionOnRetry?: boolean;
  workerModel?: string;
  defaultHarness?: Partial<HarnessConfig>;
  providerUpdates?: LlmProviderUpdateInput[];
}
