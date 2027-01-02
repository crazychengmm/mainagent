import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { AdapterRegistry } from './adapters/registry.js';
import { CommercialLlmClient } from './llm/commercialLlmClient.js';
import { MissionOrchestrator } from './orchestrator/missionOrchestrator.js';
import { SkillStore } from './skills/skillStore.js';
import { MissionStore } from './store/missionStore.js';
import { SettingsStore } from './store/settingsStore.js';
import { TokenStore } from './store/tokenStore.js';
import { WorkerProfileStore } from './store/workerProfileStore.js';
import {
  resolveWorkspacePath,
  searchWorkspaceFiles,
  validateOrCreateWorkspace,
} from './workspace/workspaceInspector.js';

const SandboxModeSchema = z.enum(['workspace-write', 'read-only', 'danger-full-access']);

export function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const extraAllowed = (process.env.CODEAGENT_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraAllowed.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}
const LlmProviderIdSchema = z.enum([
  'deepseek',
  'gemini',
  'openai',
  'anthropic',
  'custom-gateway',
]);
const CommanderEngineSchema = z.enum(['commercial-llm', 'worker-cli-readonly']);
const LlmProtocolSchema = z.enum(['openai-compatible', 'gemini-native', 'anthropic-native']);

const HarnessPatchSchema = z
  .object({
    useGitWorktree: z.boolean().optional(),
    enableCheckpoints: z.boolean().optional(),
    writeProgressLedger: z.boolean().optional(),
    freshContextPerStep: z.boolean().optional(),
    injectAgentsMd: z.boolean().optional(),
    enableBackpressureSensors: z.boolean().optional(),
    fastTrackGreenSteps: z.boolean().optional(),
    customSensorCommands: z.array(z.string()).optional(),
    protectedPaths: z.array(z.string()).optional(),
    enableDoomLoopBreaker: z.boolean().optional(),
    maxTokenBudget: z.number().int().min(0).optional(),
  })
  .optional();

const CreateMissionBodySchema = z.object({
  goal: z.string().min(1, '请输入任务目标'),
  workspacePath: z.string().min(1, '请输入目标工作目录'),
  createWorkspaceIfMissing: z.boolean().optional(),
  skipClarification: z.boolean().optional(),
  dialogueMode: z.enum(['grill', 'co_design', 'plan_now']).optional(),
  attachedFiles: z.array(z.string()).optional(),
  config: z
    .object({
      workerAdapter: z.string().min(1).optional(),
      sandboxMode: SandboxModeSchema.optional(),
      commanderEngine: CommanderEngineSchema.optional(),
      commanderProviderId: LlmProviderIdSchema.optional(),
      commanderModel: z.string().optional(),
      skillMode: z.enum(['auto', 'manual']).optional(),
      selectedSkillIds: z.array(z.string()).optional(),
      executionPace: z.enum(['auto_all', 'step_by_step']).optional(),
      maxRetriesPerStep: z.number().int().min(0).max(5).optional(),
      reuseWorkerSessionOnRetry: z.boolean().optional(),
      workerModel: z.string().optional(),
      harness: HarnessPatchSchema,
    })
    .optional(),
});

const SettingsUpdateSchema = z.object({
  defaultWorkerAdapter: z.string().min(1).optional(),
  defaultSandboxMode: SandboxModeSchema.optional(),
  commanderEngine: CommanderEngineSchema.optional(),
  activeProviderId: LlmProviderIdSchema.optional(),
  activeCommanderModel: z.string().optional(),
  defaultSkillMode: z.enum(['auto', 'manual']).optional(),
  defaultExecutionPace: z.enum(['auto_all', 'step_by_step']).optional(),
  defaultMaxRetriesPerStep: z.number().int().min(0).max(5).optional(),
  maxConcurrentWorkers: z.number().int().min(1).max(8).optional(),
  reuseWorkerSessionOnRetry: z.boolean().optional(),
  workerModel: z.string().optional(),
  defaultHarness: HarnessPatchSchema,
  providerUpdates: z
    .array(
      z.object({
        id: LlmProviderIdSchema,
        protocol: LlmProtocolSchema.optional(),
        baseUrl: z.string().optional(),
        defaultModel: z.string().optional(),
        presetModels: z.array(z.string()).optional(),
        apiKey: z.string().optional(),
        clearApiKey: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
    )
    .optional(),
});

const WorkerProfileSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().default(''),
  executable: z.string().min(1, '请填写可执行程序名称或绝对路径'),
  argsTemplate: z.string().default(''),
  resumeArgsTemplate: z.string().optional(),
  promptMode: z.enum(['stdin', 'arg', 'file']).default('stdin'),
  outputMode: z
    .enum([
      'text-ansi',
      'jsonl-auto',
      'agy-stream-json',
      'codex-jsonl',
      'claude-stream-json',
    ])
    .default('text-ansi'),
  versionArgs: z.string().default('--version'),
  envVars: z.record(z.string(), z.string()).default({}),
  webConsoleUrl: z.string().optional(),
  isPreset: z.boolean().optional(),
});

const SkillUpsertSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, '请填写 Skill 名称'),
  description: z.string().min(1, '请填写 Skill 适用场景描述'),
  category: z
    .enum([
      'architecture',
      'testing',
      'debugging',
      'security',
      'refactoring',
      'standards',
      'frontend',
      'custom',
    ])
    .optional(),
  tags: z.array(z.string()).optional(),
  phases: z.array(z.enum(['planning', 'execution', 'acceptance'])).optional(),
  content: z.string().min(1, '请填写 Skill 规程内容'),
  enabled: z.boolean().optional(),
});

export interface CodeAgentServerContext {
  app: express.Express;
  missionStore: MissionStore;
  settingsStore: SettingsStore;
  tokenStore: TokenStore;
  workerProfileStore: WorkerProfileStore;
  skillStore: SkillStore;
  llmClient: CommercialLlmClient;
  adapters: AdapterRegistry;
  orchestrator: MissionOrchestrator;
}

export function createCodeAgentApp(options?: {
  dataDir?: string;
  staticClientDir?: string;
  customOrchestrator?: MissionOrchestrator;
  customAdapters?: AdapterRegistry;
}): CodeAgentServerContext {
  const dataDir = options?.dataDir ?? path.resolve(process.cwd(), '.data');
  const settingsStore = new SettingsStore(dataDir);
  const tokenStore = new TokenStore(dataDir);
  const workerProfileStore = new WorkerProfileStore(dataDir);
  const skillStore = new SkillStore(dataDir);
  const missionStore = new MissionStore(dataDir);
  const llmClient = new CommercialLlmClient(settingsStore, tokenStore);
  const adapters = options?.customAdapters ?? new AdapterRegistry(workerProfileStore);
  const orchestrator =
    options?.customOrchestrator ??
    new MissionOrchestrator(
      missionStore,
      settingsStore,
      adapters,
      llmClient,
      skillStore,
      tokenStore,
      dataDir
    );

  const app = express();
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (!isAllowedLocalOrigin(origin)) {
      res.status(403).json({
        error: `安全护栏拦截: 拒绝外部非受信源 (${origin}) 跨域调用本地 CodeAgent 服务`,
      });
      return;
    }
    next();
  });
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedLocalOrigin(origin));
      },
    })
  );
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', async (_req, res, next) => {
    try {
      const [adapterList, profiles, settings, skills, tokenLedger] = await Promise.all([
        adapters.detectAll(),
        workerProfileStore.listProfiles(),
        settingsStore.getPublicSettings(),
        skillStore.listSkills(),
        tokenStore.getLedger(),
      ]);
      const defaultWorkRoot = path.join(os.homedir(), 'work');
      res.json({
        ok: true,
        adapters: adapterList,
        workerProfiles: profiles,
        settings,
        skills,
        suggestedSkillDirs: skillStore.getSuggestedLocalDirs(),
        tokenLedger,
        defaultWorkspace: fsSync.existsSync(defaultWorkRoot) ? defaultWorkRoot : os.homedir(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/settings', async (_req, res, next) => {
    try {
      res.json(await settingsStore.getPublicSettings());
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/settings', async (req, res, next) => {
    try {
      const parsed = SettingsUpdateSchema.parse(req.body);
      const updated = await settingsStore.updateSettings(parsed);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/llm/probe', async (req, res, next) => {
    try {
      const body = z
        .object({
          providerId: LlmProviderIdSchema,
          model: z.string().optional(),
        })
        .parse(req.body);
      const result = await llmClient.probeConnection(body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/tokens/ledger', async (_req, res, next) => {
    try {
      res.json(await tokenStore.getLedger());
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/tokens/ledger', async (_req, res, next) => {
    try {
      res.json(await tokenStore.resetLedger());
    } catch (err) {
      next(err);
    }
  });

  // Worker CLI Profile Management
  app.get('/api/workers', async (_req, res, next) => {
    try {
      const [profiles, health] = await Promise.all([
        workerProfileStore.listProfiles(),
        adapters.detectAll(),
      ]);
      res.json({ profiles, health });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workers', async (req, res, next) => {
    try {
      const parsed = WorkerProfileSchema.parse(req.body);
      const saved = await workerProfileStore.upsertProfile(parsed);
      const [profiles, health] = await Promise.all([
        workerProfileStore.listProfiles(),
        adapters.detectAll(),
      ]);
      res.json({ profile: saved, profiles, health });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workers/test', async (req, res, next) => {
    try {
      const parsed = WorkerProfileSchema.parse(req.body);
      const health = await adapters.testProfile(parsed);
      res.json({ health });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/workers/:id', async (req, res, next) => {
    try {
      await workerProfileStore.deleteProfile(req.params.id);
      const [profiles, health] = await Promise.all([
        workerProfileStore.listProfiles(),
        adapters.detectAll(),
      ]);
      res.json({ profiles, health });
    } catch (err) {
      next(err);
    }
  });

  // Skills Management & Local SKILL.md Scanner
  app.get('/api/skills', async (_req, res, next) => {
    try {
      const skills = await skillStore.listSkills();
      res.json({
        skills,
        suggestedDirs: skillStore.getSuggestedLocalDirs(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/skills', async (req, res, next) => {
    try {
      const parsed = SkillUpsertSchema.parse(req.body);
      const skill = await skillStore.upsertSkill(parsed);
      res.json({ skill, skills: await skillStore.listSkills() });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/skills/:id/toggle', async (req, res, next) => {
    try {
      const body = z.object({ enabled: z.boolean() }).parse(req.body);
      const skill = await skillStore.toggleSkill(req.params.id, body.enabled);
      res.json({ skill, skills: await skillStore.listSkills() });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/skills/:id', async (req, res, next) => {
    try {
      await skillStore.deleteSkill(req.params.id);
      res.json({ skills: await skillStore.listSkills() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/skills/scan', async (req, res, next) => {
    try {
      const body = z.object({ dirPath: z.string().min(1) }).parse(req.body);
      const report = await skillStore.scanAndImportDirectory(body.dirPath);
      res.json({
        report,
        skills: await skillStore.listSkills(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Workspace inspection, directory browsing, and AGENTS.md Harness Guide tools
  app.post('/api/workspaces/inspect', async (req, res, next) => {
    try {
      const body = z
        .object({
          workspacePath: z.string().min(1),
          createIfMissing: z.boolean().optional(),
        })
        .parse(req.body);
      const info = await validateOrCreateWorkspace(
        body.workspacePath,
        Boolean(body.createIfMissing)
      );
      res.json(info);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workspaces/agents-md/inspect', async (req, res, next) => {
    try {
      const body = z.object({ workspacePath: z.string().min(1) }).parse(req.body);
      const result = await orchestrator.inspectWorkspaceGuides(body.workspacePath);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/workspaces/agents-md/generate', async (req, res, next) => {
    try {
      const body = z.object({ workspacePath: z.string().min(1) }).parse(req.body);
      const result = await orchestrator.generateWorkspaceAgentsMd(body.workspacePath);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/workspaces/agents-md', async (req, res, next) => {
    try {
      const body = z
        .object({
          workspacePath: z.string().min(1),
          content: z.string().min(1),
        })
        .parse(req.body);
      await orchestrator.saveWorkspaceAgentsMd(body.workspacePath, body.content);
      const refreshed = await orchestrator.inspectWorkspaceGuides(body.workspacePath);
      res.json(refreshed);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/workspaces/files', async (req, res, next) => {
    try {
      const rawWs =
        typeof req.query.workspacePath === 'string' && req.query.workspacePath.trim()
          ? req.query.workspacePath
          : path.join(os.homedir(), 'work');
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      const resolved = resolveWorkspacePath(rawWs);
      const files = await searchWorkspaceFiles(resolved, query, 24);
      res.json({ workspacePath: resolved, files });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/workspaces/browse', async (req, res, next) => {
    try {
      const rawDir =
        typeof req.query.dir === 'string' && req.query.dir.trim()
          ? req.query.dir
          : path.join(os.homedir(), 'work');
      const targetDir = resolveWorkspacePath(rawDir);
      const parentDir = path.dirname(targetDir);
      const entries = await fs.readdir(targetDir, { withFileTypes: true });
      const directories = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({
          name: e.name,
          path: path.join(targetDir, e.name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({
        currentDir: targetDir,
        parentDir: parentDir !== targetDir ? parentDir : null,
        directories,
      });
    } catch (err) {
      next(err);
    }
  });

  // Mission lifecycle & Multi-Session Fleet Management endpoints
  app.get('/api/missions', async (_req, res, next) => {
    try {
      const missions = await missionStore.listSummaries((id) => orchestrator.isMissionRunning(id));
      res.json({ missions });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sessions/stream', async (req, res, next) => {
    try {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const pushList = async () => {
        const missions = await missionStore.listSummaries((id) =>
          orchestrator.isMissionRunning(id)
        );
        res.write(`data: ${JSON.stringify({ type: 'sessions_list', missions })}\n\n`);
      };

      await pushList();

      const unsubscribe = missionStore.subscribeGlobalSessions(() => {
        void pushList();
      });

      const heartbeat = setInterval(() => {
        res.write(': ping\n\n');
      }, 15_000);

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/batch', async (req, res, next) => {
    try {
      const body = z
        .object({
          action: z.enum([
            'archive_completed',
            'delete_archived',
            'pause_all',
            'archive_selected',
            'unarchive_selected',
            'delete_selected',
            'pause_selected',
          ]),
          missionIds: z.array(z.string()).optional(),
        })
        .parse(req.body);
      const result = await orchestrator.batchManageSessions(body.action, body.missionIds);
      const missions = await missionStore.listSummaries((id) => orchestrator.isMissionRunning(id));
      res.json({ ...result, missions });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions', async (req, res, next) => {
    try {
      const body = CreateMissionBodySchema.parse(req.body);
      const mission = await orchestrator.createMission(body);
      res.status(201).json({
        mission,
        isRunning: orchestrator.isMissionRunning(mission.id),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/missions/:id', async (req, res, next) => {
    try {
      const mission = await missionStore.get(req.params.id);
      if (!mission) {
        res.status(404).json({ error: '找不到指定任务' });
        return;
      }
      res.json({
        mission,
        isRunning: orchestrator.isMissionRunning(mission.id),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/missions/:id/forensics', async (req, res, next) => {
    try {
      const report = await orchestrator.getMissionForensics(req.params.id);
      res.json({ report });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/reflect/analyze', async (req, res, next) => {
    try {
      const report = await orchestrator.analyzeMissionReflection(req.params.id);
      const mission = await missionStore.get(req.params.id);
      res.json({ report, mission });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/reflect/apply', async (req, res, next) => {
    try {
      const body = z
        .object({
          selectedIds: z.array(z.string()).min(1, '请至少选择 1 条待固化的经验'),
          contentOverrides: z.record(z.string(), z.string()).optional(),
        })
        .parse(req.body ?? {});
      const result = await orchestrator.applyMissionReflection(
        req.params.id,
        body.selectedIds,
        body.contentOverrides
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/hillclimb/start', async (req, res, next) => {
    try {
      const body = z
        .object({
          metricName: z.string().optional(),
          metricUnit: z.string().optional(),
          direction: z.enum(['lower_is_better', 'higher_is_better']).optional(),
          benchmarkCommand: z.string().min(1, '请输入基准测量命令'),
          metricPattern: z.string().optional(),
          regressionGateCommand: z.string().optional(),
          frozenBenchmarkPaths: z.array(z.string()).optional(),
          sampleRuns: z.number().int().min(1).max(9).optional(),
          minImprovementPct: z.number().min(0.1).max(90).optional(),
          maxIterations: z.number().int().min(1).max(12).optional(),
          minIterationsFloor: z.number().int().min(1).max(12).optional(),
          targetValue: z.number().optional(),
        })
        .parse(req.body);
      const mission = await orchestrator.startHillclimbRun(req.params.id, body);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/missions/:id/meta', async (req, res, next) => {
    try {
      const body = z
        .object({
          title: z.string().optional(),
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
          tags: z.array(z.string()).optional(),
        })
        .parse(req.body);
      const mission = await orchestrator.updateMissionMetadata(req.params.id, body);
      res.json({ mission });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/fork', async (req, res, next) => {
    try {
      const body = z
        .object({
          title: z.string().optional(),
        })
        .parse(req.body ?? {});
      const forked = await orchestrator.forkMission(req.params.id, body.title);
      res.status(201).json({ mission: forked });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/workstreams/spawn', async (req, res, next) => {
    try {
      const body = z
        .object({
          workstreamIds: z.array(z.string()).optional(),
        })
        .parse(req.body ?? {});
      const result = await orchestrator.spawnWorkstreamMissions(
        req.params.id,
        body.workstreamIds
      );
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/workstreams/launch-ready', async (req, res, next) => {
    try {
      const result = await orchestrator.launchReadyWorkstreamMissions(req.params.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/docs/regenerate', async (req, res, next) => {
    try {
      const body = z
        .object({
          useAiPolish: z.boolean().optional(),
        })
        .parse(req.body ?? {});
      const mission = await orchestrator.regenerateMissionDocs(
        req.params.id,
        Boolean(body.useAiPolish)
      );
      res.json({ mission });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/docs/export', async (req, res, next) => {
    try {
      const body = z
        .object({
          targetRelDir: z.string().optional(),
        })
        .parse(req.body ?? {});
      const result = await orchestrator.exportMissionDocsToWorkspace(
        req.params.id,
        body.targetRelDir
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/missions/:id', async (req, res, next) => {
    try {
      await orchestrator.pauseMission(req.params.id).catch(() => undefined);
      await orchestrator.deleteMissionResources(req.params.id).catch(() => undefined);
      const deleted = await missionStore.delete(req.params.id);
      res.json({ deleted });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/missions/:id/events', async (req, res, next) => {
    try {
      const mission = await missionStore.get(req.params.id);
      if (!mission) {
        res.status(404).json({ error: '找不到指定任务' });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const sendPayload = (payload: unknown) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      sendPayload({ type: 'mission_snapshot', mission });

      const unsubscribe = missionStore.subscribe(mission.id, (payload) => {
        sendPayload(payload);
      });

      const heartbeat = setInterval(() => {
        res.write(': ping\n\n');
      }, 15_000);

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/chat', async (req, res, next) => {
    try {
      const body = z
        .object({
          message: z.string().min(1, '请输入对话内容'),
          dialogueMode: z.enum(['grill', 'co_design', 'plan_now']).optional(),
          attachedFiles: z.array(z.string()).optional(),
          interruptIfRunning: z.boolean().optional(),
        })
        .parse(req.body);
      const mission = await orchestrator.sendConversationMessage(req.params.id, body);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/clarify', async (req, res, next) => {
    try {
      const body = z
        .object({
          answers: z.record(z.string(), z.string()).default({}),
          skipWithDefaults: z.boolean().optional(),
        })
        .parse(req.body);
      const mission = await orchestrator.submitClarificationAnswers(
        req.params.id,
        body.answers,
        Boolean(body.skipWithDefaults)
      );
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/missions/:id/plan', async (req, res, next) => {
    try {
      const mission = await orchestrator.updatePlanAndConfig(req.params.id, req.body);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/revise', async (req, res, next) => {
    try {
      const body = z.object({ feedback: z.string().min(1) }).parse(req.body);
      const mission = await orchestrator.revisePlan(req.params.id, body.feedback);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/approve', async (req, res, next) => {
    try {
      const body = z
        .object({
          ignoreDependencies: z.boolean().optional(),
        })
        .parse(req.body ?? {});
      const mission = await orchestrator.approveAndExecute(req.params.id, body);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/pause', async (req, res, next) => {
    try {
      const mission = await orchestrator.pauseMission(req.params.id);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/intervene', async (req, res, next) => {
    try {
      const body = z
        .object({
          action: z.enum(['retry', 'skip']),
          guidance: z.string().optional(),
        })
        .parse(req.body);
      const mission = await orchestrator.interveneOnStep(
        req.params.id,
        body.action,
        body.guidance
      );
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/followup', async (req, res, next) => {
    try {
      const body = z.object({ instruction: z.string().min(1) }).parse(req.body);
      const mission = await orchestrator.addFollowUpGoal(req.params.id, body.instruction);
      res.json({ mission, isRunning: orchestrator.isMissionRunning(mission.id) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/diff', async (req, res, next) => {
    try {
      const mission = await orchestrator.refreshDiff(req.params.id);
      res.json({ mission, diff: mission.latestDiff });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/checkpoints/:checkpointId/rollback', async (req, res, next) => {
    try {
      const mission = await orchestrator.rollbackMissionToCheckpoint(
        req.params.id,
        req.params.checkpointId
      );
      res.json({ mission, isRunning: false });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/worktree/merge', async (req, res, next) => {
    try {
      const mission = await orchestrator.mergeWorktree(req.params.id);
      res.json({ mission });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/missions/:id/worktree/discard', async (req, res, next) => {
    try {
      const mission = await orchestrator.discardWorktree(req.params.id);
      res.json({ mission });
    } catch (err) {
      next(err);
    }
  });

  const clientDir = options?.staticClientDir ?? path.resolve(process.cwd(), 'dist/client');
  if (fsSync.existsSync(clientDir)) {
    app.use(express.static(clientDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(clientDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({
        error: err.issues.map((i) => i.message).join('; '),
      });
      return;
    }
    const message = err instanceof Error ? err.message : '服务器内部错误';
    const status = message.startsWith('找不到') ? 404 : 400;
    res.status(status).json({ error: message });
  });

  return {
    app,
    missionStore,
    settingsStore,
    tokenStore,
    workerProfileStore,
    skillStore,
    llmClient,
    adapters,
    orchestrator,
  };
}
