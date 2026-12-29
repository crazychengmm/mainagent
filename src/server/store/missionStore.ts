import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  Mission,
  MissionEvent,
  MissionSummary,
} from '../../shared/types.js';
import { computeMissionAnomalyCounters } from '../harness/forensicsAnalyzer.js';
import { DEFAULT_HARNESS_CONFIG } from './settingsStore.js';
import { createEmptyMissionTokenSummary } from './tokenStore.js';

export type MissionBroadcastPayload =
  | { type: 'mission_snapshot'; mission: Mission }
  | { type: 'mission_event'; missionId: string; event: MissionEvent; status: Mission['status'] };

export class MissionStore {
  private readonly missionsDir: string;
  private readonly cache = new Map<string, Mission>();
  private readonly emitter = new EventEmitter();
  private initialized = false;
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    this.missionsDir = path.join(dataDir, 'missions');
    this.emitter.setMaxListeners(200);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await fs.mkdir(this.missionsDir, { recursive: true });
    const entries = await fs.readdir(this.missionsDir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.missionsDir, entry), 'utf8');
        const mission = JSON.parse(raw) as Mission;
        if (!mission.tokenUsage) {
          mission.tokenUsage = createEmptyMissionTokenSummary();
        }
        if (!mission.executionPath) {
          mission.executionPath = mission.worktree?.worktreePath || mission.workspacePath;
        }
        if (!Array.isArray(mission.checkpoints)) {
          mission.checkpoints = [];
        }
        if (!Array.isArray(mission.messages)) {
          mission.messages = mission.goal
            ? [
                {
                  id: `msg-legacy-${mission.id}`,
                  role: 'user',
                  content: mission.goal,
                  createdAt: mission.createdAt,
                },
              ]
            : [];
        }
        if (typeof mission.planVersion !== 'number') {
          mission.planVersion = mission.plan ? 1 : 0;
        }
        if (!mission.config.executionPace) {
          mission.config.executionPace = 'auto_all';
        }
        if (!mission.config.harness) {
          mission.config.harness = { ...DEFAULT_HARNESS_CONFIG };
        }
        if (mission.plan && !Array.isArray(mission.plan.activatedSkillIds)) {
          mission.plan.activatedSkillIds = [];
        }
        if (mission.status === 'executing' || mission.status === 'drafting_plan') {
          mission.status = mission.plan ? 'paused' : 'failed';
          mission.errorMessage = mission.plan
            ? '服务重启导致执行暂停，可随时继续执行。'
            : '服务重启中断了规划流程，请重新发起规划。';
        }
        this.cache.set(mission.id, mission);
      } catch {
        // Ignore corrupted mission file
      }
    }
    this.initialized = true;
  }

  async listSummaries(runningChecker?: (id: string) => boolean): Promise<MissionSummary[]> {
    await this.init();
    const list = Array.from(this.cache.values()).map((m) => {
      const needsAttention =
        m.status === 'awaiting_clarification' ||
        m.status === 'awaiting_approval' ||
        m.status === 'awaiting_step_confirmation' ||
        m.status === 'needs_attention';
      const activeStep = m.plan?.steps[m.currentStepIndex];
      const anomalyStats = computeMissionAnomalyCounters(m);
      return {
        id: m.id,
        title: m.title,
        goal: m.goal,
        workspacePath: m.workspacePath,
        executionPath: m.executionPath || m.workspacePath,
        status: m.status,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        pinned: Boolean(m.pinned),
        archived: Boolean(m.archived),
        tags: Array.isArray(m.tags) ? m.tags : [],
        parentMissionId: m.parentMissionId,
        sourceWorkstreamId: m.sourceWorkstreamId,
        childCount: Array.isArray(m.childMissionIds) ? m.childMissionIds.length : 0,
        playbook: m.spec?.playbook,
        complexityTier: m.spec?.complexityTier,
        workstreamCount: m.spec?.workstreams?.length ?? 0,
        hasDocsSuite: Boolean(m.docsSuite),
        isRunning: runningChecker ? runningChecker(m.id) : false,
        needsAttention,
        retryCount: anomalyStats.retryCount,
        anomalyCount: anomalyStats.anomalyCount,
        unresolvedAnomalyCount: anomalyStats.unresolvedAnomalyCount,
        lastAnomalySummary: anomalyStats.lastAnomalySummary,
        workerAdapter: m.config.workerAdapter,
        stepCount: m.plan?.steps.length ?? 0,
        completedStepCount:
          m.plan?.steps.filter((s) => s.status === 'completed' || s.status === 'skipped').length ??
          0,
        hillclimbSummary:
          m.hillclimb && m.hillclimb.iterations.length > 0
            ? `爬山${m.hillclimb.iterations.length}轮${
                m.hillclimb.cumulativeImprovementPct > 0
                  ? ` +${m.hillclimb.cumulativeImprovementPct}%`
                  : ''
              }`
            : undefined,
        totalTokens: m.tokenUsage?.total?.totalTokens ?? 0,
        worktreeActive: m.worktree?.status === 'active',
        worktreeBranch: m.worktree?.status === 'active' ? m.worktree.branchName : undefined,
        checkpointCount: m.checkpoints?.length ?? 0,
        turnCount: m.messages?.filter((msg) => msg.role === 'user').length ?? 1,
        currentStepTitle: activeStep?.title,
      };
    });
    return list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  async get(id: string): Promise<Mission | undefined> {
    await this.init();
    return this.cache.get(id);
  }

  async save(mission: Mission, broadcastSnapshot = true): Promise<Mission> {
    await this.init();
    mission.updatedAt = new Date().toISOString();
    this.cache.set(mission.id, mission);
    await this.enqueuePersist(mission);
    if (broadcastSnapshot) {
      this.emitter.emit(`mission:${mission.id}`, {
        type: 'mission_snapshot',
        mission,
      } satisfies MissionBroadcastPayload);
      this.emitter.emit('global:sessions_changed', { missionId: mission.id });
    }
    return mission;
  }

  async delete(id: string): Promise<boolean> {
    await this.init();
    const existed = this.cache.delete(id);
    await fs.unlink(path.join(this.missionsDir, `${id}.json`)).catch(() => undefined);
    if (existed) {
      this.emitter.emit('global:sessions_changed', { missionId: id });
    }
    return existed;
  }

  async appendOrUpdateCommandEvent(
    missionId: string,
    eventInput: Omit<MissionEvent, 'id' | 'timestamp'>
  ): Promise<MissionEvent | undefined> {
    await this.init();
    const mission = this.cache.get(missionId);
    if (!mission) return undefined;

    let targetEvent: MissionEvent | undefined;
    if (eventInput.kind === 'worker_command' && eventInput.commandItemId) {
      targetEvent = [...mission.events]
        .reverse()
        .find(
          (e) =>
            e.kind === 'worker_command' &&
            e.commandItemId === eventInput.commandItemId &&
            e.stepId === eventInput.stepId
        );
    }

    if (targetEvent) {
      Object.assign(targetEvent, eventInput);
    } else {
      targetEvent = {
        ...eventInput,
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
      };
      mission.events.push(targetEvent);
      if (mission.events.length > 600) {
        mission.events.splice(0, mission.events.length - 600);
      }
    }

    mission.updatedAt = new Date().toISOString();
    await this.enqueuePersist(mission);
    this.emitter.emit(`mission:${missionId}`, {
      type: 'mission_event',
      missionId,
      event: targetEvent,
      status: mission.status,
    } satisfies MissionBroadcastPayload);
    if (
      eventInput.kind === 'status_changed' ||
      eventInput.kind === 'plan_ready' ||
      eventInput.kind === 'mission_completed' ||
      eventInput.kind === 'chat_updated' ||
      eventInput.kind === 'docs_updated' ||
      eventInput.kind === 'subtask_spawned'
    ) {
      this.emitter.emit('global:sessions_changed', { missionId });
    }
    return targetEvent;
  }

  subscribeGlobalSessions(listener: () => void): () => void {
    this.emitter.on('global:sessions_changed', listener);
    return () => {
      this.emitter.off('global:sessions_changed', listener);
    };
  }

  subscribe(missionId: string, listener: (payload: MissionBroadcastPayload) => void): () => void {
    const channel = `mission:${missionId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  private enqueuePersist(mission: Mission): Promise<void> {
    const snapshot = JSON.stringify(mission, null, 2);
    const filePath = path.join(this.missionsDir, `${mission.id}.json`);
    const prev = this.writeQueues.get(mission.id) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await fs.mkdir(this.missionsDir, { recursive: true });
        const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, filePath);
      })
      .catch(() => undefined);
    this.writeQueues.set(mission.id, next);
    return next;
  }
}
