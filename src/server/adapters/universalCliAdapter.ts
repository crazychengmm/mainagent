import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AdapterHealth, WorkerProfile } from '../../shared/types.js';
import { probeCommand, resolveBinaryPath } from './codexAdapter.js';
import { resolveMacJavaHomeEnv } from './agyAdapter.js';
import { safeWriteStdin, terminateProcessTree } from './processUtils.js';
import type {
  WorkerAdapter,
  WorkerCallbacks,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerTokenReport,
} from './types.js';

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

export function stripAnsiCodes(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function tokenizeArgsTemplate(
  template: string,
  vars: Record<string, string>
): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }

  const expanded: string[] = [];
  for (const tok of tokens) {
    const replaced = tok.replace(/\{([a-zA-Z0-9_]+)\}/g, (_full, key: string) => {
      return vars[key] ?? '';
    });
    if (replaced.length > 0 || tok === '""' || tok === "''") {
      expanded.push(replaced);
    }
  }
  return expanded;
}

export class UniversalCliWorkerAdapter implements WorkerAdapter {
  readonly id: string;
  readonly label: string;
  readonly description: string;

  constructor(private readonly profile: WorkerProfile) {
    this.id = profile.id;
    this.label = profile.label;
    this.description = profile.description;
  }

  async detect(): Promise<AdapterHealth> {
    const binaryPath = await resolveBinaryPath(this.profile.executable);
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        available: false,
        description: this.description,
        outputMode: this.profile.outputMode,
        promptMode: this.profile.promptMode,
        webConsoleUrl: this.profile.webConsoleUrl,
        isPreset: this.profile.isPreset,
      };
    }

    const verArgs = tokenizeArgsTemplate(this.profile.versionArgs || '--version', {});
    const verRes = await probeCommand(binaryPath, verArgs, this.profile.envVars);
    const verText = stripAnsiCodes(verRes.stdout || verRes.stderr).trim().split('\n')[0];

    return {
      id: this.id,
      label: this.label,
      available: true,
      binaryPath,
      version: verText ? verText.slice(0, 64) : '已检测到可执行文件',
      description: this.description,
      outputMode: this.profile.outputMode,
      promptMode: this.profile.promptMode,
      webConsoleUrl: this.profile.webConsoleUrl,
      isPreset: this.profile.isPreset,
    };
  }

  async run(options: WorkerRunOptions, callbacks?: WorkerCallbacks): Promise<WorkerRunResult> {
    const binaryPath = await resolveBinaryPath(this.profile.executable);
    if (!binaryPath) {
      return {
        success: false,
        exitCode: 127,
        finalMessage: `找不到执行器程序 "${this.profile.executable}"，请在「执行器中心」配置正确的 CLI 路径或将其加入 PATH`,
        commandsRun: 0,
        stderr: `Executable not found: ${this.profile.executable}`,
      };
    }

    const tempPromptFile =
      this.profile.promptMode === 'file'
        ? path.join(os.tmpdir(), `codeagent-prompt-${crypto.randomUUID()}.md`)
        : undefined;

    if (tempPromptFile) {
      await fs.writeFile(tempPromptFile, options.prompt, 'utf8');
    }

    const useResume = Boolean(
      options.resumeThreadId &&
        this.profile.resumeArgsTemplate &&
        this.profile.resumeArgsTemplate.trim()
    );

    const activeTemplate = useResume
      ? this.profile.resumeArgsTemplate!
      : this.profile.argsTemplate;

    const templateHasPromptPlaceholder = activeTemplate.includes('{prompt}');
    const templateHasFilePlaceholder = activeTemplate.includes('{promptFile}');

    const args = tokenizeArgsTemplate(activeTemplate, {
      cwd: options.workspacePath,
      sandbox: options.sandboxMode,
      model: options.model ?? '',
      sessionId: options.resumeThreadId ?? '',
      prompt: this.profile.promptMode === 'arg' ? options.prompt : '',
      promptFile: tempPromptFile ?? '',
    });

    if (this.profile.promptMode === 'arg' && !templateHasPromptPlaceholder) {
      args.push(options.prompt);
    } else if (
      this.profile.promptMode === 'file' &&
      tempPromptFile &&
      !templateHasFilePlaceholder
    ) {
      args.push(tempPromptFile);
    }

    const invocationPreview = `${path.basename(binaryPath)} ${args
      .map((a) => (a.length > 80 ? `${a.slice(0, 77)}...` : a))
      .join(' ')}`.trim();

    const streamItemId = `cli_exec_${crypto.randomUUID().slice(0, 6)}`;
    if (this.profile.outputMode === 'text-ansi') {
      callbacks?.onCommandEvent?.({
        itemId: streamItemId,
        command: invocationPreview,
        output: '',
        exitCode: null,
        status: 'in_progress',
      });
    }

    const timeoutMs = options.timeoutMs ?? 600_000;
    const javaEnv = await resolveMacJavaHomeEnv();

    try {
      return await new Promise<WorkerRunResult>((resolve) => {
        const child = spawn(binaryPath, args, {
          cwd: options.workspacePath,
          env: {
            ...process.env,
            ...javaEnv,
            TERM: 'xterm-256color',
            NO_COLOR: '1',
            ...this.profile.envVars,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });

        let threadId: string | undefined = options.resumeThreadId;
        let cleanStdout = '';
        let stderr = '';
        let lineBuffer = '';
        let finalJsonMessage = '';
        let commandsRun = this.profile.outputMode === 'text-ansi' ? 1 : 0;
        let tokenUsage: WorkerTokenReport | undefined;
        let settled = false;

        const killGroup = () => {
          terminateProcessTree(child);
        };

        const timer = setTimeout(() => {
          stderr += `\n${this.label} 执行超时 (${Math.round(timeoutMs / 1000)}s)`;
          killGroup();
        }, timeoutMs);

        const onAbort = () => {
          stderr += '\n执行已被用户中止';
          killGroup();
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        safeWriteStdin(
          child,
          this.profile.promptMode === 'stdin' ? options.prompt : undefined
        );

        const handleGenericJsonlLine = (rawLine: string) => {
          const clean = stripAnsiCodes(rawLine).trim();
          if (!clean) return;
          if (!clean.startsWith('{')) {
            if (cleanStdout.length < 96_000) {
              cleanStdout += `${clean}\n`;
            }
            return;
          }
          try {
            const obj = JSON.parse(clean) as Record<string, unknown>;
            const sid =
              (typeof obj.session_id === 'string' && obj.session_id) ||
              (typeof obj.thread_id === 'string' && obj.thread_id) ||
              (typeof obj.sessionId === 'string' && obj.sessionId);
            if (sid && sid !== threadId) {
              threadId = sid;
              callbacks?.onThreadStarted?.(sid);
            }

            if (typeof obj.usage === 'object' && obj.usage !== null) {
              const u = obj.usage as Record<string, unknown>;
              const inTok = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
              const outTok = Number(u.output_tokens ?? u.completion_tokens ?? 0);
              if (inTok > 0 || outTok > 0) {
                tokenUsage = {
                  inputTokens: inTok,
                  outputTokens: outTok,
                  cachedTokens: Number(u.cached_tokens ?? u.cached_input_tokens ?? 0),
                  reasoningTokens: Number(u.reasoning_tokens ?? 0),
                  totalTokens: Number(u.total_tokens ?? inTok + outTok),
                };
              }
            }

            const cmdText =
              (typeof obj.command === 'string' && obj.command) ||
              (typeof obj.tool === 'string' && obj.tool) ||
              (typeof obj.tool_name === 'string' && obj.tool_name);
            if (cmdText) {
              commandsRun += 1;
              callbacks?.onCommandEvent?.({
                itemId: typeof obj.id === 'string' ? obj.id : `cmd_${commandsRun}`,
                command: cmdText,
                output: typeof obj.output === 'string' ? stripAnsiCodes(obj.output) : '',
                exitCode: typeof obj.exit_code === 'number' ? obj.exit_code : 0,
                status: 'completed',
              });
            }

            const msgText =
              (typeof obj.result === 'string' && obj.result) ||
              (typeof obj.text === 'string' && obj.text) ||
              (typeof obj.message === 'string' && obj.message) ||
              (typeof obj.content === 'string' && obj.content);
            if (msgText) {
              finalJsonMessage = msgText;
              callbacks?.onMessage?.(msgText, false);
            }
          } catch {
            cleanStdout += `${clean}\n`;
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (this.profile.outputMode === 'jsonl-auto') {
            lineBuffer += text;
            let nl = lineBuffer.indexOf('\n');
            while (nl !== -1) {
              const line = lineBuffer.slice(0, nl);
              lineBuffer = lineBuffer.slice(nl + 1);
              handleGenericJsonlLine(line);
              nl = lineBuffer.indexOf('\n');
            }
            if (lineBuffer.length > 512_000) {
              lineBuffer = lineBuffer.slice(-64_000);
            }
            return;
          }

          // Default 'text-ansi' streaming mode for proprietary company CLIs
          if (cleanStdout.length < 96_000) {
            cleanStdout += stripAnsiCodes(text);
            callbacks?.onCommandEvent?.({
              itemId: streamItemId,
              command: invocationPreview,
              output: cleanStdout.slice(-16_000),
              exitCode: null,
              status: 'in_progress',
            });
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 32_000) {
            stderr += stripAnsiCodes(chunk.toString('utf8'));
          }
        });

        const finish = (exitCode: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);

          if (this.profile.outputMode === 'jsonl-auto' && lineBuffer.trim()) {
            handleGenericJsonlLine(lineBuffer);
          }

          const combinedOut = (finalJsonMessage || cleanStdout || stderr).trim();

          if (this.profile.outputMode === 'text-ansi') {
            callbacks?.onCommandEvent?.({
              itemId: streamItemId,
              command: invocationPreview,
              output: (cleanStdout || stderr).trim().slice(-24_000),
              exitCode,
              status: exitCode === 0 ? 'completed' : 'failed',
            });
            if (cleanStdout.trim()) {
              callbacks?.onMessage?.(cleanStdout.trim().slice(-4000), false);
            }
          }

          resolve({
            success: exitCode === 0,
            exitCode,
            threadId,
            finalMessage: combinedOut,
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
    } finally {
      if (tempPromptFile) {
        await fs.unlink(tempPromptFile).catch(() => undefined);
      }
    }
  }
}
