import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppSettings,
  AppSettingsUpdate,
  CommanderEngineType,
  HarnessConfig,
  LlmApiProtocol,
  LlmProviderConfig,
  LlmProviderId,
  SandboxMode,
  WorkerAdapterId,
} from '../../shared/types.js';

export interface StoredLlmProvider {
  id: LlmProviderId;
  label: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  defaultModel: string;
  presetModels: string[];
  apiKey: string;
  enabled: boolean;
}

export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  useGitWorktree: false,
  enableCheckpoints: true,
  writeProgressLedger: true,
  freshContextPerStep: true,
  injectAgentsMd: true,
  enableBackpressureSensors: true,
  fastTrackGreenSteps: true,
  customSensorCommands: [],
  protectedPaths: ['.env', '.env.local', '.env.production'],
  enableDoomLoopBreaker: true,
  maxTokenBudget: 0,
};

interface StoredSettings {
  defaultWorkerAdapter: WorkerAdapterId;
  defaultSandboxMode: SandboxMode;
  commanderEngine: CommanderEngineType;
  activeProviderId: LlmProviderId;
  activeCommanderModel: string;
  defaultSkillMode: 'auto' | 'manual';
  defaultExecutionPace: 'auto_all' | 'step_by_step';
  defaultMaxRetriesPerStep: number;
  maxConcurrentWorkers: number;
  reuseWorkerSessionOnRetry: boolean;
  workerModel: string;
  defaultHarness: HarnessConfig;
  providers: Record<LlmProviderId, StoredLlmProvider>;
}

function buildDefaultProviders(): Record<LlmProviderId, StoredLlmProvider> {
  return {
    deepseek: {
      id: 'deepseek',
      label: 'DeepSeek',
      protocol: 'openai-compatible',
      baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      presetModels: ['deepseek-chat', 'deepseek-reasoner'],
      apiKey: process.env.DEEPSEEK_API_KEY || '',
      enabled: true,
    },
    gemini: {
      id: 'gemini',
      label: 'Google Gemini',
      protocol: 'gemini-native',
      baseUrl:
        process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      presetModels: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
      apiKey: process.env.GEMINI_API_KEY || '',
      enabled: true,
    },
    openai: {
      id: 'openai',
      label: 'OpenAI (GPT)',
      protocol: 'openai-compatible',
      baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o',
      presetModels: ['gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'o3-mini'],
      apiKey: process.env.OPENAI_API_KEY || '',
      enabled: true,
    },
    anthropic: {
      id: 'anthropic',
      label: 'Anthropic (Claude)',
      protocol: 'anthropic-native',
      baseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1',
      defaultModel: 'claude-sonnet-4-20250514',
      presetModels: [
        'claude-sonnet-4-20250514',
        'claude-3-7-sonnet-latest',
        'claude-3-5-haiku-latest',
      ],
      apiKey: process.env.ANTHROPIC_API_KEY || '',
      enabled: true,
    },
    'custom-gateway': {
      id: 'custom-gateway',
      label: '企业聚合网关 (OpenAI 兼容)',
      protocol: 'openai-compatible',
      baseUrl: process.env.CUSTOM_LLM_BASE_URL || 'https://openrouter.ai/api/v1',
      defaultModel: process.env.CUSTOM_LLM_MODEL || 'deepseek/deepseek-chat',
      presetModels: ['qwen-max', 'glm-4-plus', 'moonshot-v1-128k', 'deepseek/deepseek-chat'],
      apiKey: process.env.CUSTOM_LLM_API_KEY || '',
      enabled: true,
    },
  };
}

function buildDefaultSettings(): StoredSettings {
  const providers = buildDefaultProviders();
  const providerWithEnvKey = (Object.values(providers) as StoredLlmProvider[]).find((p) =>
    Boolean(p.apiKey)
  );
  const activeId: LlmProviderId = providerWithEnvKey?.id ?? 'deepseek';
  return {
    defaultWorkerAdapter: 'company-cli',
    defaultSandboxMode: 'workspace-write',
    commanderEngine: providerWithEnvKey ? 'commercial-llm' : 'worker-cli-readonly',
    activeProviderId: activeId,
    activeCommanderModel: providers[activeId].defaultModel,
    defaultSkillMode: 'auto',
    defaultExecutionPace: 'auto_all',
    defaultMaxRetriesPerStep: 2,
    maxConcurrentWorkers: 3,
    reuseWorkerSessionOnRetry: true,
    workerModel: '',
    defaultHarness: { ...DEFAULT_HARNESS_CONFIG },
    providers,
  };
}

function maskKey(key: string): string | undefined {
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

const PROVIDER_ORDER: LlmProviderId[] = [
  'deepseek',
  'gemini',
  'openai',
  'anthropic',
  'custom-gateway',
];

export class SettingsStore {
  private readonly filePath: string;
  private cached: StoredSettings | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'settings-v2.json');
  }

  private async ensureLoaded(): Promise<StoredSettings> {
    if (this.cached) return this.cached;
    const defaults = buildDefaultSettings();
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredSettings>;
      const mergedProviders = { ...defaults.providers };
      if (parsed.providers) {
        for (const id of PROVIDER_ORDER) {
          if (parsed.providers[id]) {
            mergedProviders[id] = {
              ...defaults.providers[id],
              ...parsed.providers[id],
            };
          }
        }
      }
      this.cached = {
        ...defaults,
        ...parsed,
        defaultHarness: {
          ...DEFAULT_HARNESS_CONFIG,
          ...(parsed.defaultHarness ?? {}),
        },
        providers: mergedProviders,
      };
    } catch {
      this.cached = defaults;
    }
    return this.cached;
  }

  async getPublicSettings(): Promise<AppSettings> {
    const s = await this.ensureLoaded();
    const providers: LlmProviderConfig[] = PROVIDER_ORDER.map((id) => {
      const p = s.providers[id];
      return {
        id: p.id,
        label: p.label,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        presetModels: p.presetModels,
        hasApiKey: Boolean(p.apiKey && p.apiKey.trim().length > 0),
        maskedApiKey: maskKey(p.apiKey),
        enabled: p.enabled,
      };
    });

    return {
      defaultWorkerAdapter: s.defaultWorkerAdapter,
      defaultSandboxMode: s.defaultSandboxMode,
      commanderEngine: s.commanderEngine,
      activeProviderId: s.activeProviderId,
      activeCommanderModel: s.activeCommanderModel,
      defaultSkillMode: s.defaultSkillMode,
      defaultExecutionPace: s.defaultExecutionPace ?? 'auto_all',
      defaultMaxRetriesPerStep: s.defaultMaxRetriesPerStep,
      maxConcurrentWorkers: Math.max(1, Math.min(8, s.maxConcurrentWorkers ?? 3)),
      reuseWorkerSessionOnRetry: s.reuseWorkerSessionOnRetry,
      workerModel: s.workerModel,
      defaultHarness: s.defaultHarness,
      providers,
    };
  }

  async getInternalProvider(id: LlmProviderId): Promise<StoredLlmProvider> {
    const s = await this.ensureLoaded();
    return s.providers[id];
  }

  async updateSettings(patch: AppSettingsUpdate): Promise<AppSettings> {
    const current = await this.ensureLoaded();
    const nextProviders = { ...current.providers };

    if (Array.isArray(patch.providerUpdates)) {
      for (const upd of patch.providerUpdates) {
        const existing = nextProviders[upd.id];
        if (!existing) continue;
        nextProviders[upd.id] = {
          ...existing,
          ...(upd.protocol !== undefined ? { protocol: upd.protocol } : {}),
          ...(upd.baseUrl !== undefined ? { baseUrl: upd.baseUrl.trim() } : {}),
          ...(upd.defaultModel !== undefined ? { defaultModel: upd.defaultModel.trim() } : {}),
          ...(upd.presetModels !== undefined ? { presetModels: upd.presetModels } : {}),
          ...(upd.enabled !== undefined ? { enabled: upd.enabled } : {}),
          ...(upd.clearApiKey
            ? { apiKey: '' }
            : upd.apiKey !== undefined && upd.apiKey.trim()
              ? { apiKey: upd.apiKey.trim() }
              : {}),
        };
      }
    }

    const nextActiveProvider = patch.activeProviderId ?? current.activeProviderId;
    const nextActiveModel =
      patch.activeCommanderModel !== undefined && patch.activeCommanderModel.trim()
        ? patch.activeCommanderModel.trim()
        : patch.activeProviderId && patch.activeProviderId !== current.activeProviderId
          ? nextProviders[nextActiveProvider].defaultModel
          : current.activeCommanderModel;

    const next: StoredSettings = {
      ...current,
      providers: nextProviders,
      ...(patch.defaultWorkerAdapter !== undefined
        ? { defaultWorkerAdapter: patch.defaultWorkerAdapter }
        : {}),
      ...(patch.defaultSandboxMode !== undefined
        ? { defaultSandboxMode: patch.defaultSandboxMode }
        : {}),
      ...(patch.commanderEngine !== undefined
        ? { commanderEngine: patch.commanderEngine }
        : {}),
      activeProviderId: nextActiveProvider,
      activeCommanderModel: nextActiveModel,
      ...(patch.defaultSkillMode !== undefined
        ? { defaultSkillMode: patch.defaultSkillMode }
        : {}),
      ...(patch.defaultExecutionPace !== undefined
        ? { defaultExecutionPace: patch.defaultExecutionPace }
        : {}),
      ...(patch.defaultMaxRetriesPerStep !== undefined
        ? { defaultMaxRetriesPerStep: Math.max(0, Math.min(5, patch.defaultMaxRetriesPerStep)) }
        : {}),
      ...(patch.maxConcurrentWorkers !== undefined
        ? { maxConcurrentWorkers: Math.max(1, Math.min(8, Math.round(patch.maxConcurrentWorkers))) }
        : {}),
      ...(patch.reuseWorkerSessionOnRetry !== undefined
        ? { reuseWorkerSessionOnRetry: patch.reuseWorkerSessionOnRetry }
        : {}),
      ...(patch.workerModel !== undefined ? { workerModel: patch.workerModel.trim() } : {}),
      defaultHarness: patch.defaultHarness
        ? { ...current.defaultHarness, ...patch.defaultHarness }
        : current.defaultHarness,
    };

    this.cached = next;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpFile = `${this.filePath}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmpFile, this.filePath);
    return this.getPublicSettings();
  }
}
