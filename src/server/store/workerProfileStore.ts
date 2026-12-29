import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkerProfile } from '../../shared/types.js';

const DEFAULT_WORKER_PROFILES: WorkerProfile[] = [
  {
    id: 'company-cli',
    label: '企业自研 Coding CLI',
    description:
      '接入公司内部自研的类 Codex 命令行研发工具（支持 stdin / 参数 / 临时文件注入 Prompt，自动清理 ANSI 终端控制符并实时回传执行流）',
    executable: process.env.COMPANY_CLI_BIN || 'my-company-coder',
    argsTemplate: process.env.COMPANY_CLI_ARGS || 'run --cwd {cwd}',
    resumeArgsTemplate: '',
    promptMode: 'stdin',
    outputMode: 'text-ansi',
    versionArgs: '--version',
    envVars: {},
    webConsoleUrl: process.env.COMPANY_CLI_WEB_URL || '',
    isPreset: false,
  },
  {
    id: 'agy',
    label: 'Antigravity CLI (agy)',
    description:
      '本机安装的 Google Antigravity CLI (agy stream-json) 原生无头流式执行器，支持 Gemini Neon / Carbon / Hydrogen / Orchestrator 模型、工具流监控、会话续接与精确 Token 计量',
    executable: 'agy',
    argsTemplate:
      '--input-format stream-json --output-format stream-json --disable-slash-commands --no-server --mode accept-edits --sandbox',
    resumeArgsTemplate:
      '--input-format stream-json --output-format stream-json --disable-slash-commands --no-server --mode accept-edits --sandbox --conversation {sessionId}',
    promptMode: 'stdin',
    outputMode: 'agy-stream-json',
    versionArgs: '--version',
    envVars: {},
    isPreset: true,
  },
  {
    id: 'codex',
    label: 'Codex CLI (参考预设)',
    description: '本机安装的 OpenAI Codex CLI 非交互式 JSONL 流执行器',
    executable: 'codex',
    argsTemplate:
      'exec --skip-git-repo-check -C {cwd} -s {sandbox} -c approval_policy="never" --json -',
    resumeArgsTemplate:
      'exec resume --skip-git-repo-check -c sandbox_mode="{sandbox}" -c approval_policy="never" --json {sessionId} -',
    promptMode: 'stdin',
    outputMode: 'codex-jsonl',
    versionArgs: '--version',
    envVars: {},
    isPreset: true,
  },
  {
    id: 'claude',
    label: 'Claude Code CLI (参考预设)',
    description: '本机安装的 Claude Code CLI 非交互式 stream-json 执行器',
    executable: 'claude',
    argsTemplate: '-p --verbose --output-format stream-json --permission-prompts none',
    resumeArgsTemplate:
      '-p --verbose --output-format stream-json --permission-prompts none --resume {sessionId}',
    promptMode: 'stdin',
    outputMode: 'claude-stream-json',
    versionArgs: '--version',
    envVars: {},
    isPreset: true,
  },
];

export class WorkerProfileStore {
  private readonly filePath: string;
  private cached: WorkerProfile[] | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'worker-profiles.json');
  }

  private async ensureLoaded(): Promise<WorkerProfile[]> {
    if (this.cached) return this.cached;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as WorkerProfile[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Ensure preset profiles exist if upgrading from older data
        const byId = new Map(parsed.map((p) => [p.id, p]));
        let addedMissingPreset = false;
        for (const def of DEFAULT_WORKER_PROFILES) {
          if (!byId.has(def.id)) {
            const insertAt = def.id === 'agy' && parsed.length >= 1 ? 1 : parsed.length;
            parsed.splice(insertAt, 0, { ...def, envVars: { ...def.envVars } });
            addedMissingPreset = true;
          }
        }
        this.cached = parsed;
        if (addedMissingPreset) {
          await this.persist(parsed).catch(() => undefined);
        }
        return this.cached;
      }
    } catch {
      // Seed defaults
    }
    this.cached = DEFAULT_WORKER_PROFILES.map((p) => ({ ...p, envVars: { ...p.envVars } }));
    return this.cached;
  }

  async listProfiles(): Promise<WorkerProfile[]> {
    const list = await this.ensureLoaded();
    return list;
  }

  async getProfile(id: string): Promise<WorkerProfile | undefined> {
    const list = await this.ensureLoaded();
    return list.find((p) => p.id === id);
  }

  async upsertProfile(input: WorkerProfile): Promise<WorkerProfile> {
    const list = await this.ensureLoaded();
    const cleanId =
      input.id
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-') || `cli-${Date.now()}`;
    const normalized: WorkerProfile = {
      id: cleanId,
      label: input.label.trim() || cleanId,
      description: input.description?.trim() || '自定义 CLI 执行器',
      executable: input.executable.trim(),
      argsTemplate: input.argsTemplate?.trim() ?? '',
      resumeArgsTemplate: input.resumeArgsTemplate?.trim() || undefined,
      promptMode: input.promptMode || 'stdin',
      outputMode: input.outputMode || 'text-ansi',
      versionArgs: input.versionArgs?.trim() || '--version',
      envVars: input.envVars ?? {},
      webConsoleUrl: input.webConsoleUrl?.trim() || undefined,
      isPreset: Boolean(input.isPreset),
    };

    const idx = list.findIndex((p) => p.id === cleanId);
    if (idx >= 0) {
      list[idx] = { ...normalized, isPreset: list[idx].isPreset };
    } else {
      list.unshift(normalized);
    }

    await this.persist(list);
    return list.find((p) => p.id === cleanId)!;
  }

  async deleteProfile(id: string): Promise<boolean> {
    const list = await this.ensureLoaded();
    const target = list.find((p) => p.id === id);
    if (!target || target.isPreset) {
      throw new Error('内置参考预设不可删除，可直接编辑其参数或新建其他自研 CLI 配置');
    }
    if (list.length <= 1) {
      throw new Error('至少需要保留一个执行器配置');
    }
    this.cached = list.filter((p) => p.id !== id);
    await this.persist(this.cached);
    return true;
  }

  private async persist(list: WorkerProfile[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fs.rename(tmp, this.filePath);
  }
}
