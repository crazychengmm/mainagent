import type { AdapterHealth, SandboxMode, WorkerAdapterId } from '../../shared/types.js';

export interface WorkerCommandEventPayload {
  itemId: string;
  command: string;
  output: string;
  exitCode: number | null;
  status: 'in_progress' | 'completed' | 'failed';
}

export interface WorkerTokenReport {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface WorkerCallbacks {
  onThreadStarted?: (threadId: string) => void;
  onCommandEvent?: (payload: WorkerCommandEventPayload) => void;
  onMessage?: (text: string, isReasoning?: boolean) => void;
  onWarning?: (text: string) => void;
}

export interface WorkerRunOptions {
  prompt: string;
  workspacePath: string;
  sandboxMode: SandboxMode;
  model?: string;
  resumeThreadId?: string;
  outputSchema?: Record<string, unknown>;
  disableTools?: boolean;
  ephemeral?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface WorkerRunResult {
  success: boolean;
  exitCode: number;
  threadId?: string;
  finalMessage: string;
  commandsRun: number;
  stderr: string;
  tokenUsage?: WorkerTokenReport;
}

export interface WorkerAdapter {
  readonly id: WorkerAdapterId;
  readonly label: string;
  readonly description: string;
  detect(): Promise<AdapterHealth>;
  run(options: WorkerRunOptions, callbacks?: WorkerCallbacks): Promise<WorkerRunResult>;
}
