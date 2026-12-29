import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AdapterHealth, WorkerProfile } from '../../shared/types.js';
import { probeCommand, resolveBinaryPath } from './codexAdapter.js';
import type {
  WorkerAdapter,
  WorkerCallbacks,
  WorkerCommandEventPayload,
  WorkerRunOptions,
  WorkerRunResult,
  WorkerTokenReport,
} from './types.js';

export interface ParsedAgyStreamEvent {
  threadId?: string;
  command?: WorkerCommandEventPayload;
  textDelta?: {
    stepIndex: number;
    delta: string;
    done: boolean;
  };
  finalResult?: {
    status: string;
    response: string;
    fatalError?: string;
    tokenUsage?: WorkerTokenReport;
  };
}

function safeRealpath(targetPath: string): string {
  try {
    return fsSync.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

let cachedMacJavaHome: string | null = null;

export async function resolveMacJavaHomeEnv(): Promise<Record<string, string>> {
  if (process.env.JAVA_HOME || process.platform !== 'darwin') {
    return {};
  }
  if (cachedMacJavaHome === null) {
    const probe = await probeCommand('/usr/libexec/java_home', [], {});
    cachedMacJavaHome =
      probe.exitCode === 0 && probe.stdout.trim() && fsSync.existsSync(probe.stdout.trim())
        ? probe.stdout.trim()
        : '';
  }
  if (!cachedMacJavaHome) {
    return {};
  }
  const javaBin = path.join(cachedMacJavaHome, 'bin');
  const curPath = process.env.PATH || '';
  return {
    JAVA_HOME: cachedMacJavaHome,
    PATH: curPath.includes(javaBin) ? curPath : `${javaBin}:${curPath}`,
  };
}

function relativizeToWorkspace(rawPath: unknown, workspacePath?: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  if (!workspacePath) return rawPath.trim();
  const absWs = safeRealpath(workspacePath);
  const absTarget = safeRealpath(rawPath.trim());
  if (absTarget === absWs) return '.';
  if (absTarget.startsWith(`${absWs}${path.sep}`)) {
    return path.relative(absWs, absTarget);
  }
  const plainWs = path.resolve(workspacePath);
  const plainTarget = path.resolve(rawPath.trim());
  if (plainTarget.startsWith(`${plainWs}${path.sep}`)) {
    return path.relative(plainWs, plainTarget);
  }
  return rawPath.trim();
}

export function formatAgyToolInvocation(
  toolName: string,
  params: Record<string, unknown>,
  workspacePath?: string
): string {
  if (toolName === 'run_command') {
    const cmd =
      (typeof params.CommandLine === 'string' && params.CommandLine.trim()) ||
      (typeof params.command === 'string' && params.command.trim());
    if (cmd) return cmd;
  }

  const fileParam =
    params.Path ?? params.TargetFile ?? params.DirectoryPath ?? params.AbsolutePath;
  if (typeof fileParam === 'string' && fileParam.trim()) {
    return `${toolName} ${relativizeToWorkspace(fileParam, workspacePath)}`;
  }

  if (toolName === 'grep_search' && typeof params.Query === 'string') {
    const relSearch = params.SearchPath
      ? ` (${relativizeToWorkspace(params.SearchPath, workspacePath)})`
      : '';
    return `grep_search "${params.Query}"${relSearch}`;
  }

  if (toolName === 'find_by_name' && typeof params.Pattern === 'string') {
    return `find_by_name "${params.Pattern}"`;
  }

  const keys = Object.keys(params);
  if (keys.length === 0) return toolName;
  const compact = JSON.stringify(params);
  return `${toolName} ${compact.length > 180 ? `${compact.slice(0, 177)}...` : compact}`;
}

function stripAgyInternalMetadata(output: string): string {
  return output
    .replace(/ANTIGRAVITY_SOURCE_METADATA=\{[^\n]*\}\n?/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractEmbeddedCommandExitCode(output: string): number | undefined {
  const match = output.match(/^Command exited with code (\d+)\./);
  if (!match) return undefined;
  return Number(match[1]);
}

function extractAgyTokenUsage(rawUsage: unknown): WorkerTokenReport | undefined {
  if (typeof rawUsage !== 'object' || rawUsage === null) return undefined;
  const u = rawUsage as Record<string, unknown>;
  const inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const cachedTokens = typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : 0;
  const reasoningTokens = typeof u.thinking_tokens === 'number' ? u.thinking_tokens : 0;
  const totalTokens =
    typeof u.total_tokens === 'number' && u.total_tokens > 0
      ? u.total_tokens
      : inputTokens + outputTokens;

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    reasoningTokens,
    totalTokens,
  };
}

export function parseAgyStreamJsonLine(
  line: string,
  workspacePath?: string
): ParsedAgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let evt: Record<string, unknown>;
  try {
    evt = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const eventKind = evt.event;

  if (eventKind === 'init') {
    const initObj = (evt.init ?? {}) as Record<string, unknown>;
    const cid =
      (typeof evt.conversation_id === 'string' && evt.conversation_id) ||
      (typeof initObj.conversation_id === 'string' && initObj.conversation_id) ||
      undefined;
    return cid ? { threadId: cid } : null;
  }

  if (eventKind === 'step_update' && typeof evt.step_update === 'object' && evt.step_update) {
    const su = evt.step_update as Record<string, unknown>;
    const threadId = typeof su.conversation_id === 'string' ? su.conversation_id : undefined;
    const stepIndex = typeof su.step_index === 'number' ? su.step_index : 0;
    const state = typeof su.state === 'string' ? su.state : 'ACTIVE';
    const isDone = state === 'DONE';
    const stepType = typeof su.step_type === 'string' ? su.step_type : '';

    if (stepType === 'tool') {
      const toolInfo =
        typeof su.tool_info === 'object' && su.tool_info !== null
          ? (su.tool_info as Record<string, unknown>)
          : {};
      const toolName =
        (typeof toolInfo.name === 'string' && toolInfo.name) ||
        (typeof su.tool_name === 'string' && su.tool_name) ||
        'agy_tool';
      const params =
        typeof toolInfo.parameters === 'object' && toolInfo.parameters !== null
          ? (toolInfo.parameters as Record<string, unknown>)
          : {};
      const rawOutput =
        typeof toolInfo.output === 'string' ? stripAgyInternalMetadata(toolInfo.output) : '';
      const errObj =
        typeof toolInfo.error === 'object' && toolInfo.error !== null
          ? (toolInfo.error as Record<string, unknown>)
          : undefined;

      const embeddedExit = extractEmbeddedCommandExitCode(rawOutput);
      let exitCode: number | null = null;
      let status: WorkerCommandEventPayload['status'] = 'in_progress';
      let output = rawOutput;

      if (errObj) {
        const errMsg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
        exitCode = embeddedExit && embeddedExit !== 0 ? embeddedExit : 1;
        status = 'failed';
        output = [errMsg, rawOutput].filter(Boolean).join('\n');
      } else if (isDone) {
        exitCode = embeddedExit ?? 0;
        status = exitCode === 0 ? 'completed' : 'failed';
      }

      return {
        threadId,
        command: {
          itemId: `agy_step_${stepIndex}`,
          command: formatAgyToolInvocation(toolName, params, workspacePath),
          output,
          exitCode,
          status,
        },
      };
    }

    if (typeof su.subagent_info === 'object' && su.subagent_info !== null) {
      const subInfo = su.subagent_info as Record<string, unknown>;
      const subs = Array.isArray(subInfo.subagents) ? subInfo.subagents : [];
      const labels = subs
        .map((s) => {
          const rec = s as Record<string, unknown>;
          const role = typeof rec.role === 'string' ? rec.role : '';
          const tName = typeof rec.type_name === 'string' ? rec.type_name : 'subagent';
          return role ? `${tName} (${role})` : tName;
        })
        .filter(Boolean);
      return {
        threadId,
        command: {
          itemId: `agy_subagent_${stepIndex}`,
          command: `invoke_subagent ${labels.join(', ') || ''}`.trim(),
          output: '',
          exitCode: isDone ? 0 : null,
          status: isDone ? 'completed' : 'in_progress',
        },
      };
    }

    if (stepType === 'agent_response') {
      const delta = typeof su.text_delta === 'string' ? su.text_delta : '';
      return {
        threadId,
        textDelta: {
          stepIndex,
          delta,
          done: isDone,
        },
      };
    }

    return threadId ? { threadId } : null;
  }

  if (eventKind === 'result' && typeof evt.result === 'object' && evt.result !== null) {
    const res = evt.result as Record<string, unknown>;
    const threadId = typeof res.conversation_id === 'string' ? res.conversation_id : undefined;
    const status = typeof res.status === 'string' ? res.status : 'UNKNOWN';
    const tokenUsage = extractAgyTokenUsage(res.usage);

    let response = '';
    if (res.structured_output !== undefined && res.structured_output !== null) {
      response =
        typeof res.structured_output === 'string'
          ? res.structured_output
          : JSON.stringify(res.structured_output);
    } else if (typeof res.response === 'string') {
      response = res.response;
    }

    const fatalError =
      status !== 'SUCCESS'
        ? (typeof res.error === 'string' && res.error.trim()) ||
          `Antigravity CLI (agy) 返回非成功状态: ${status}`
        : undefined;

    return {
      threadId,
      finalResult: {
        status,
        response,
        fatalError,
        tokenUsage,
      },
    };
  }

  return null;
}

export class AgyWorkerAdapter implements WorkerAdapter {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  private readonly executable: string;
  private readonly envVars: Record<string, string>;
  private readonly profile?: WorkerProfile;

  constructor(profile?: WorkerProfile) {
    this.profile = profile;
    this.id = profile?.id ?? 'agy';
    this.label = profile?.label ?? 'Antigravity CLI (agy)';
    this.description =
      profile?.description ??
      '调度本机安装的 Google Antigravity CLI (agy --input-format stream-json --output-format stream-json) 进行无头流式自主编码与验证';
    this.executable = profile?.executable || 'agy';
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
        outputMode: 'agy-stream-json',
        promptMode: 'stdin',
        webConsoleUrl: this.profile?.webConsoleUrl,
        isPreset: this.profile?.isPreset ?? true,
      };
    }

    const [verRes, authRes] = await Promise.all([
      probeCommand(binaryPath, ['--version'], this.envVars),
      probeCommand(binaryPath, ['login', '--status'], this.envVars),
    ]);

    const rawVer = (verRes.stdout || verRes.stderr).trim().split('\n')[0] || '';
    const authText = `${authRes.stdout}\n${authRes.stderr}`;
    const isSignedIn = authRes.exitCode === 0;
    const looksLikeRealAgyAuthCheck =
      isSignedIn || /sign in|login|not authenticated|logged out/i.test(authText);

    const authSuffix = isSignedIn
      ? ' · 已登录'
      : looksLikeRealAgyAuthCheck
        ? ' · 待登录 (agy login)'
        : '';

    return {
      id: this.id,
      label: this.label,
      available: verRes.exitCode === 0,
      binaryPath,
      version: rawVer ? `agy ${rawVer.replace(/^agy\s+/i, '')}${authSuffix}` : undefined,
      description: this.description,
      outputMode: 'agy-stream-json',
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
        finalMessage: `找不到 Antigravity CLI 可执行文件 "${this.executable}"，请确认已安装 agy (通常位于 ~/.local/bin/agy) 或在「执行器中心」指定完整路径。`,
        commandsRun: 0,
        stderr: `Executable not found: ${this.executable}`,
      };
    }

    const tempId = crypto.randomUUID();
    const schemaFile = options.outputSchema
      ? path.join(os.tmpdir(), `codeagent-agy-schema-${tempId}.json`)
      : undefined;

    if (schemaFile && options.outputSchema) {
      await fs.writeFile(schemaFile, JSON.stringify(options.outputSchema, null, 2), 'utf8');
    }

    const args = this.buildCliArgs(options, schemaFile);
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
            ...this.envVars,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });

        let threadId: string | undefined = options.resumeThreadId;
        let finalMessage = '';
        let fatalError = '';
        let stderr = '';
        let stdoutBuffer = '';
        let tokenUsage: WorkerTokenReport | undefined;
        const stepTextBuffers = new Map<number, string>();
        const seenCommands = new Set<string>();
        let settled = false;

        const killProcessGroup = () => {
          if (child.pid) {
            try {
              process.kill(-child.pid, 'SIGTERM');
            } catch {
              child.kill('SIGTERM');
            }
          }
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

        // Send prompt as an official stream-json user message and close stdin so agy exits cleanly after the turn
        const stdinEnvelope = JSON.stringify({
          event: 'user',
          message: {
            content: options.prompt,
          },
        });
        child.stdin.on('error', () => {
          // Ignore EPIPE if process exits early with argument/auth error
        });
        child.stdin.write(`${stdinEnvelope}\n`);
        child.stdin.end();

        const handleLine = (line: string) => {
          const parsed = parseAgyStreamJsonLine(line, options.workspacePath);
          if (!parsed) return;

          if (parsed.threadId && parsed.threadId !== threadId) {
            threadId = parsed.threadId;
            callbacks?.onThreadStarted?.(parsed.threadId);
          }

          if (parsed.command) {
            seenCommands.add(parsed.command.itemId);
            callbacks?.onCommandEvent?.(parsed.command);
          }

          if (parsed.textDelta) {
            const { stepIndex, delta, done } = parsed.textDelta;
            const prev = stepTextBuffers.get(stepIndex) ?? '';
            const next = prev + delta;
            if (next) {
              stepTextBuffers.set(stepIndex, next);
            }
            if (done && next.trim()) {
              finalMessage = next.trim();
              if (!options.outputSchema) {
                callbacks?.onMessage?.(next.trim(), false);
              }
            }
          }

          if (parsed.finalResult) {
            if (parsed.finalResult.tokenUsage) {
              tokenUsage = parsed.finalResult.tokenUsage;
            }
            if (parsed.finalResult.response && parsed.finalResult.response.trim()) {
              finalMessage = parsed.finalResult.response.trim();
            }
            if (parsed.finalResult.fatalError) {
              fatalError = parsed.finalResult.fatalError;
            }
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuffer += chunk.toString('utf8');
          let nl = stdoutBuffer.indexOf('\n');
          while (nl !== -1) {
            const line = stdoutBuffer.slice(0, nl);
            stdoutBuffer = stdoutBuffer.slice(nl + 1);
            handleLine(line);
            nl = stdoutBuffer.indexOf('\n');
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (stderr.length < 32_000) {
            stderr += text;
          }
          if (/soft-denied|denied by permission|authentication required/i.test(text)) {
            callbacks?.onWarning?.(text.trim());
          }
        });

        const finish = (exitCode: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);

          if (stdoutBuffer.trim()) {
            handleLine(stdoutBuffer);
          }

          if (!finalMessage && stepTextBuffers.size > 0) {
            const allText = Array.from(stepTextBuffers.values()).join('\n').trim();
            if (allText) finalMessage = allText;
          }

          if (
            !fatalError &&
            exitCode !== 0 &&
            /authentication required|not signed in/i.test(stderr)
          ) {
            fatalError =
              'Antigravity CLI (agy) 尚未登录认证，请先在本机终端运行 `agy login` 完成账号授权。';
          }

          resolve({
            success: exitCode === 0 && !fatalError,
            exitCode,
            threadId,
            finalMessage: finalMessage || fatalError || stderr.trim(),
            commandsRun: seenCommands.size,
            stderr: fatalError ? `${fatalError}\n${stderr}`.trim() : stderr.trim(),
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
      if (schemaFile) {
        await fs.unlink(schemaFile).catch(() => undefined);
      }
    }
  }

  private buildCliArgs(options: WorkerRunOptions, schemaFile?: string): string[] {
    const args: string[] = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--no-server',
    ];

    if (options.sandboxMode === 'read-only') {
      const roSettings = {
        artifactReviewPolicy: 'always-proceed',
        toolPermission: 'request-review',
        permissions: options.disableTools
          ? {
              allow: [],
              deny: ['read_file(*)', 'write_file(*)', 'command(*)'],
            }
          : {
              allow: ['read_file(*)'],
              deny: ['write_file(*)', 'command(*)'],
            },
      };
      args.push('--settings', JSON.stringify(roSettings));
    } else if (options.sandboxMode === 'danger-full-access') {
      args.push(
        '--dangerously-skip-permissions',
        '--settings',
        JSON.stringify({ artifactReviewPolicy: 'always-proceed' })
      );
    } else {
      const allowWriteDirs = Array.from(
        new Set(
          [
            path.resolve(options.workspacePath),
            safeRealpath(options.workspacePath),
            os.tmpdir(),
            safeRealpath(os.tmpdir()),
            '/tmp',
            '/private/tmp',
          ].filter(Boolean)
        )
      );
      const rwSettings = {
        agentMode: 'accept-edits',
        enableTerminalSandbox: true,
        artifactReviewPolicy: 'always-proceed',
        toolPermission: 'proceed-in-sandbox',
        permissions: {
          allow: [
            'read_file(*)',
            ...allowWriteDirs.map((dir) => `write_file(${dir})`),
            'command(*)',
          ],
        },
      };
      args.push('--mode', 'accept-edits', '--sandbox', '--settings', JSON.stringify(rwSettings));
    }

    if (options.model && options.model.trim()) {
      const rawModel = options.model.trim();
      const colonIdx = rawModel.indexOf(':');
      if (colonIdx > 0) {
        const modelSlug = rawModel.slice(0, colonIdx).trim();
        const effort = rawModel.slice(colonIdx + 1).trim();
        if (modelSlug) args.push('--model', modelSlug);
        if (effort) args.push('--effort', effort);
      } else {
        args.push('--model', rawModel);
      }
    }

    if (options.resumeThreadId && !schemaFile) {
      args.push('--conversation', options.resumeThreadId);
    }

    if (schemaFile) {
      args.push('--json-schema', schemaFile);
    }

    return args;
  }
}
