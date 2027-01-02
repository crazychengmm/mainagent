import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { AdapterHealth, WorkerProfile } from '../../shared/types.js';
import { resolveMacJavaHomeEnv } from './agyAdapter.js';
import { safeWriteStdin, terminateProcessTree } from './processUtils.js';
import type {
  WorkerAdapter,
  WorkerCallbacks,
  WorkerCommandEventPayload,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerTokenReport,
} from './types.js';

export interface ParsedCodexEvent {
  threadId?: string;
  command?: WorkerCommandEventPayload;
  agentMessage?: string;
  reasoningMessage?: string;
  warningMessage?: string;
  fatalError?: string;
  tokenUsage?: WorkerTokenReport;
}

export function stripShellWrapper(rawCommand: string): string {
  const match = rawCommand.match(/^\/bin\/(?:z|ba)?sh\s+-lc\s+([\s\S]+)$/);
  if (!match) return rawCommand;
  const inner = match[1].trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    return inner.slice(1, -1).replace(/\\"/g, '"');
  }
  return inner;
}

export function parseCodexJsonlLine(line: string): ParsedCodexEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let evt: Record<string, unknown>;
  try {
    evt = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = evt.type;
  if (type === 'thread.started' && typeof evt.thread_id === 'string') {
    return { threadId: evt.thread_id };
  }

  if (type === 'turn.completed' && typeof evt.usage === 'object' && evt.usage !== null) {
    const u = evt.usage as Record<string, unknown>;
    const inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
    const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    const cachedTokens = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : 0;
    const reasoningTokens =
      typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : 0;
    return {
      tokenUsage: {
        inputTokens,
        outputTokens,
        cachedTokens,
        reasoningTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };
  }

  if (type === 'turn.failed') {
    const errObj = evt.error as Record<string, unknown> | undefined;
    const msg =
      (typeof errObj?.message === 'string' && errObj.message) ||
      (typeof evt.message === 'string' && evt.message) ||
      'Codex 执行轮次失败';
    return { fatalError: msg };
  }

  if (type === 'error' && typeof evt.message === 'string') {
    return { fatalError: evt.message };
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = evt.item as Record<string, unknown> | undefined;
    if (!item || typeof item.type !== 'string') return null;

    if (item.type === 'command_execution') {
      const rawCmd = typeof item.command === 'string' ? item.command : '';
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
      const rawStatus = typeof item.status === 'string' ? item.status : '';
      let status: WorkerCommandEventPayload['status'] = 'in_progress';
      if (type === 'item.completed' || rawStatus === 'completed' || rawStatus === 'failed') {
        status = exitCode !== null && exitCode !== 0 ? 'failed' : 'completed';
      }
      return {
        command: {
          itemId: typeof item.id === 'string' ? item.id : 'cmd',
          command: stripShellWrapper(rawCmd),
          output: typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
          exitCode,
          status,
        },
      };
    }

    if (item.type === 'file_change' && type === 'item.completed') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) => {
          const rec = c as Record<string, unknown>;
          return typeof rec.path === 'string' ? `${rec.kind ?? 'edit'}: ${rec.path}` : '';
        })
        .filter(Boolean);
      if (paths.length > 0) {
        return {
          command: {
            itemId: typeof item.id === 'string' ? item.id : 'patch',
            command: `apply_patch (${paths.length} files)`,
            output: paths.join('\n'),
            exitCode: 0,
            status: 'completed',
          },
        };
      }
    }

    if (item.type === 'agent_message' && type === 'item.completed') {
      if (typeof item.text === 'string' && item.text.trim()) {
        return { agentMessage: item.text };
      }
    }

    if (item.type === 'reasoning' && type === 'item.completed') {
      if (typeof item.text === 'string' && item.text.trim()) {
        return { reasoningMessage: item.text };
      }
    }

    if (item.type === 'error' && typeof item.message === 'string') {
      return { warningMessage: item.message };
    }
  }

  return null;
}

export class CodexWorkerAdapter implements WorkerAdapter {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  private readonly executable: string;
  private readonly envVars: Record<string, string>;
  private readonly profile?: WorkerProfile;

  constructor(profile?: WorkerProfile) {
    this.profile = profile;
    this.id = profile?.id ?? 'codex';
    this.label = profile?.label ?? 'Codex CLI';
    this.description =
      profile?.description ??
      '调度本机安装的 OpenAI Codex CLI (codex exec --json) 进行非交互式自主编码与验证';
    this.executable = profile?.executable || 'codex';
    this.envVars = profile?.envVars ?? {};
  }

  async detect(): Promise<AdapterHealth> {
    const resolvedBin = await resolveBinaryPath(this.executable);
    if (!resolvedBin) {
      return {
        id: this.id,
        label: this.label,
        available: false,
        description: this.description,
        outputMode: 'codex-jsonl',
        promptMode: 'stdin',
        webConsoleUrl: this.profile?.webConsoleUrl,
        isPreset: this.profile?.isPreset ?? true,
      };
    }
    const verRes = await probeCommand(resolvedBin, ['--version'], this.envVars);
    return {
      id: this.id,
      label: this.label,
      available: verRes.exitCode === 0,
      binaryPath: resolvedBin,
      version: verRes.stdout.trim() || undefined,
      description: this.description,
      outputMode: 'codex-jsonl',
      promptMode: 'stdin',
      webConsoleUrl: this.profile?.webConsoleUrl,
      isPreset: this.profile?.isPreset ?? true,
    };
  }

  async run(options: WorkerRunOptions, callbacks?: WorkerCallbacks): Promise<WorkerRunResult> {
    const binaryPath = await resolveBinaryPath(this.executable);
    if (!binaryPath) {
      return {
        success: false,
        exitCode: 127,
        finalMessage: `找不到 Codex CLI 可执行文件 "${this.executable}"，请在「执行器中心」配置完整路径或确认其已加入 PATH`,
        commandsRun: 0,
        stderr: `Executable not found: ${this.executable}`,
      };
    }

    const tempId = crypto.randomUUID();
    const lastMsgFile = path.join(os.tmpdir(), `codeagent-codex-msg-${tempId}.txt`);
    const schemaFile = options.outputSchema
      ? path.join(os.tmpdir(), `codeagent-codex-schema-${tempId}.json`)
      : undefined;

    if (schemaFile && options.outputSchema) {
      await fs.writeFile(schemaFile, JSON.stringify(options.outputSchema, null, 2), 'utf8');
    }

    const args = this.buildCliArgs(options, lastMsgFile, schemaFile);
    const timeoutMs = options.timeoutMs ?? 600_000;
    const javaEnv = await resolveMacJavaHomeEnv();

    try {
      return await new Promise<WorkerRunResult>((resolve) => {
        const child = spawn(binaryPath, args, {
          cwd: options.workspacePath,
          env: { ...process.env, ...javaEnv, TERM: 'xterm-256color', ...this.envVars },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });

        let threadId: string | undefined = options.resumeThreadId;
        let lastAgentMessage = '';
        let fatalError = '';
        let stderr = '';
        let stdoutBuffer = '';
        let tokenUsage: WorkerTokenReport | undefined;
        const seenCommands = new Set<string>();
        let settled = false;

        const killProcessGroup = () => {
          terminateProcessTree(child);
        };

        const timer = setTimeout(() => {
          fatalError = `${this.label} 执行超时 (${Math.round(timeoutMs / 1000)}s)`;
          killProcessGroup();
        }, timeoutMs);

        const onAbort = () => {
          fatalError = '执行已被用户中止';
          killProcessGroup();
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        safeWriteStdin(child, options.prompt);

        const handleLine = (line: string) => {
          const parsed = parseCodexJsonlLine(line);
          if (!parsed) return;
          if (parsed.threadId) {
            threadId = parsed.threadId;
            callbacks?.onThreadStarted?.(parsed.threadId);
          }
          if (parsed.tokenUsage) {
            tokenUsage = parsed.tokenUsage;
          }
          if (parsed.command) {
            seenCommands.add(parsed.command.itemId);
            callbacks?.onCommandEvent?.(parsed.command);
          }
          if (parsed.reasoningMessage) {
            callbacks?.onMessage?.(parsed.reasoningMessage, true);
          }
          if (parsed.agentMessage) {
            lastAgentMessage = parsed.agentMessage;
            callbacks?.onMessage?.(parsed.agentMessage, false);
          }
          if (parsed.warningMessage) {
            if (!parsed.warningMessage.includes('unrecognized configuration setting')) {
              callbacks?.onWarning?.(parsed.warningMessage);
            }
          }
          if (parsed.fatalError) {
            fatalError = parsed.fatalError;
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuffer += chunk.toString('utf8');
          let newlineIdx = stdoutBuffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = stdoutBuffer.slice(0, newlineIdx);
            stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
            handleLine(line);
            newlineIdx = stdoutBuffer.indexOf('\n');
          }
          if (stdoutBuffer.length > 512_000) {
            stdoutBuffer = stdoutBuffer.slice(-64_000);
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 32_000) stderr += chunk.toString('utf8');
        });

        const finish = async (exitCode: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          if (stdoutBuffer.trim()) {
            handleLine(stdoutBuffer);
          }
          if (!lastAgentMessage) {
            const fileMsg = await fs.readFile(lastMsgFile, 'utf8').catch(() => '');
            if (fileMsg.trim()) lastAgentMessage = fileMsg.trim();
          }
          resolve({
            success: exitCode === 0 && !fatalError,
            exitCode,
            threadId,
            finalMessage: lastAgentMessage || fatalError || stderr.trim(),
            commandsRun: seenCommands.size,
            stderr: fatalError ? `${fatalError}\n${stderr}`.trim() : stderr.trim(),
            tokenUsage,
          });
        };

        child.on('error', (err) => {
          stderr += `\n${err.message}`;
          void finish(1);
        });

        child.on('close', (code) => {
          void finish(code ?? 1);
        });
      });
    } finally {
      await fs.unlink(lastMsgFile).catch(() => undefined);
      if (schemaFile) {
        await fs.unlink(schemaFile).catch(() => undefined);
      }
    }
  }

  private buildCliArgs(
    options: WorkerRunOptions,
    lastMsgFile: string,
    schemaFile?: string
  ): string[] {
    if (options.resumeThreadId && !schemaFile) {
      const resumeArgs = [
        'exec',
        'resume',
        '--skip-git-repo-check',
        '-c',
        `sandbox_mode="${options.sandboxMode}"`,
        '-c',
        'approval_policy="never"',
        '--json',
        '-o',
        lastMsgFile,
      ];
      if (options.model) {
        resumeArgs.push('-m', options.model);
      }
      resumeArgs.push(options.resumeThreadId, '-');
      return resumeArgs;
    }

    const args = [
      'exec',
      '--skip-git-repo-check',
      '-C',
      options.workspacePath,
      '-s',
      options.sandboxMode,
      '-c',
      'approval_policy="never"',
      '--json',
      '-o',
      lastMsgFile,
    ];
    if (options.ephemeral) {
      args.push('--ephemeral');
    }
    if (options.model) {
      args.push('-m', options.model);
    }
    if (schemaFile) {
      args.push('--output-schema', schemaFile);
    }
    args.push('-');
    return args;
  }
}

export async function resolveBinaryPath(executable: string): Promise<string | null> {
  const trimmed = executable.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/')) {
    try {
      await fs.access(trimmed);
      return trimmed;
    } catch {
      return null;
    }
  }
  const res = await probeCommand('which', [trimmed]);
  if (res.exitCode === 0 && res.stdout.trim()) {
    return res.stdout.trim().split('\n')[0];
  }
  const fallbackDirs = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of fallbackDirs) {
    const candidate = path.join(dir, trimmed);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next fallback directory
    }
  }
  return null;
}

export async function probeCommand(
  bin: string,
  args: string[],
  extraEnv?: Record<string, string>
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: { ...process.env, ...(extraEnv ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => terminateProcessTree(child, 1_000), 4_000);
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout: '', stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
