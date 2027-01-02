import { spawn } from 'node:child_process';
import type { AdapterHealth, WorkerProfile } from '../../shared/types.js';
import { resolveMacJavaHomeEnv } from './agyAdapter.js';
import { probeCommand, resolveBinaryPath } from './codexAdapter.js';
import { safeWriteStdin, terminateProcessTree } from './processUtils.js';
import type {
  WorkerAdapter,
  WorkerCallbacks,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerTokenReport,
} from './types.js';

export class ClaudeWorkerAdapter implements WorkerAdapter {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  private readonly executable: string;
  private readonly envVars: Record<string, string>;
  private readonly profile?: WorkerProfile;

  constructor(profile?: WorkerProfile) {
    this.profile = profile;
    this.id = profile?.id ?? 'claude';
    this.label = profile?.label ?? 'Claude Code CLI';
    this.description =
      profile?.description ??
      '调度本机安装的 Claude Code CLI (claude -p --output-format stream-json) 执行任务';
    this.executable = profile?.executable || 'claude';
    this.envVars = profile?.envVars ?? {};
  }

  async detect(): Promise<AdapterHealth> {
    const binaryPath = await resolveBinaryPath(this.executable);
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        available: false,
        description: this.description,
        outputMode: 'claude-stream-json',
        promptMode: 'stdin',
        webConsoleUrl: this.profile?.webConsoleUrl,
        isPreset: this.profile?.isPreset ?? true,
      };
    }
    const verRes = await probeCommand(binaryPath, ['--version'], this.envVars);
    return {
      id: this.id,
      label: this.label,
      available: verRes.exitCode === 0,
      binaryPath,
      version: verRes.stdout.trim() || undefined,
      description: this.description,
      outputMode: 'claude-stream-json',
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
        finalMessage: `找不到 Claude Code CLI 可执行文件 "${this.executable}"，请在「执行器中心」配置完整路径或确认其已加入 PATH`,
        commandsRun: 0,
        stderr: `Executable not found: ${this.executable}`,
      };
    }

    const args: string[] = ['-p', '--permission-prompts', 'none'];

    if (options.outputSchema) {
      args.push('--output-format', 'json', '--json-schema', JSON.stringify(options.outputSchema));
    } else {
      args.push('--verbose', '--output-format', 'stream-json');
    }

    if (options.sandboxMode === 'read-only') {
      args.push('--disallowedTools', 'Write Edit MultiEdit NotebookEdit');
      args.push('--permission-mode', 'plan');
    } else if (options.sandboxMode === 'danger-full-access') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }

    if (options.model) {
      args.push('--model', options.model);
    }

    if (options.resumeThreadId && !options.outputSchema) {
      args.push('--resume', options.resumeThreadId);
    }

    const timeoutMs = options.timeoutMs ?? 600_000;
    const javaEnv = await resolveMacJavaHomeEnv();

    return new Promise<WorkerRunResult>((resolve) => {
      const child = spawn(binaryPath, args, {
        cwd: options.workspacePath,
        env: { ...process.env, ...javaEnv, TERM: 'xterm-256color', ...this.envVars },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });

      let threadId: string | undefined = options.resumeThreadId;
      let finalMessage = '';
      let stderr = '';
      let stdoutBuffer = '';
      let rawStdout = '';
      let commandsRun = 0;
      let tokenUsage: WorkerTokenReport | undefined;
      let settled = false;

      const killProcessGroup = () => {
        terminateProcessTree(child);
      };

      const timer = setTimeout(() => {
        stderr += `\n${this.label} 执行超时 (${Math.round(timeoutMs / 1000)}s)`;
        killProcessGroup();
      }, timeoutMs);

      const onAbort = () => {
        stderr += '\n执行已被用户中止';
        killProcessGroup();
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      safeWriteStdin(child, options.prompt);

      const extractUsage = (u: Record<string, unknown> | undefined) => {
        if (!u) return;
        const inTok = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
        const outTok = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
        const cacheRead =
          typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
        if (inTok > 0 || outTok > 0) {
          tokenUsage = {
            inputTokens: inTok + cacheRead,
            outputTokens: outTok,
            cachedTokens: cacheRead,
            reasoningTokens: 0,
            totalTokens: inTok + cacheRead + outTok,
          };
        }
      };

      const handleStreamLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const evt = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof evt.session_id === 'string' && evt.session_id !== threadId) {
            threadId = evt.session_id;
            callbacks?.onThreadStarted?.(evt.session_id);
          }

          if (evt.type === 'assistant') {
            const msg = evt.message as Record<string, unknown> | undefined;
            const content = Array.isArray(msg?.content) ? msg.content : [];
            for (const block of content) {
              const b = block as Record<string, unknown>;
              if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                finalMessage = b.text;
                callbacks?.onMessage?.(b.text, false);
              } else if (b.type === 'tool_use' && typeof b.name === 'string') {
                commandsRun += 1;
                const toolId = typeof b.id === 'string' ? b.id : `tool_${commandsRun}`;
                const inputStr = b.input ? JSON.stringify(b.input).slice(0, 300) : '';
                callbacks?.onCommandEvent?.({
                  itemId: toolId,
                  command: `${b.name} ${inputStr}`.trim(),
                  output: '',
                  exitCode: 0,
                  status: 'completed',
                });
              }
            }
          } else if (evt.type === 'result') {
            extractUsage(evt.usage as Record<string, unknown> | undefined);
            if (typeof evt.structured_output === 'object' && evt.structured_output !== null) {
              finalMessage = JSON.stringify(evt.structured_output);
            } else if (typeof evt.result === 'string' && evt.result.trim()) {
              finalMessage = evt.result;
            }
          }
        } catch {
          // Ignore non-JSON line
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const str = chunk.toString('utf8');
        if (options.outputSchema) {
          if (rawStdout.length < 512_000) {
            rawStdout += str;
          }
          return;
        }
        stdoutBuffer += str;
        let idx = stdoutBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = stdoutBuffer.slice(0, idx);
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          handleStreamLine(line);
          idx = stdoutBuffer.indexOf('\n');
        }
        if (stdoutBuffer.length > 512_000) {
          stdoutBuffer = stdoutBuffer.slice(-64_000);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 32_000) stderr += chunk.toString('utf8');
      });

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);

        if (options.outputSchema && rawStdout.trim()) {
          try {
            const parsed = JSON.parse(rawStdout.trim()) as Record<string, unknown>;
            extractUsage(parsed.usage as Record<string, unknown> | undefined);
            if (parsed.structured_output) {
              finalMessage = JSON.stringify(parsed.structured_output);
            } else if (typeof parsed.result === 'string') {
              finalMessage = parsed.result;
            } else {
              finalMessage = rawStdout.trim();
            }
          } catch {
            finalMessage = rawStdout.trim();
          }
        } else if (stdoutBuffer.trim()) {
          handleStreamLine(stdoutBuffer);
        }

        resolve({
          success: exitCode === 0,
          exitCode,
          threadId,
          finalMessage: finalMessage || stderr.trim(),
          commandsRun,
          stderr: stderr.trim(),
          tokenUsage,
        });
      };

      child.on('error', (err) => {
        stderr += `\n${err.message}`;
        finish(1);
      });
      child.on('close', (code) => finish(code ?? 1));
    });
  }
}
