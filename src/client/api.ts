import type {
  AdapterHealth,
  ApplyReflectionResult,
  AppSettings,
  AppSettingsUpdate,
  DialogueMode,
  ExecutionPlan,
  GlobalTokenLedger,
  HarnessConfig,
  HillclimbConfig,
  LlmProviderId,
  Mission,
  MissionConfig,
  MissionEvent,
  MissionForensicsReport,
  MissionReflectionReport,
  MissionSummary,
  RepoGuideInfo,
  SkillCategory,
  SkillItem,
  SkillPhase,
  SkillScanReport,
  TokenCallRecord,
  WorkerProfile,
} from '../shared/types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      typeof (data as { error?: string })?.error === 'string'
        ? (data as { error: string }).error
        : `请求失败 (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export const api = {
  getHealth: () =>
    requestJson<{
      ok: boolean;
      adapters: AdapterHealth[];
      workerProfiles: WorkerProfile[];
      settings: AppSettings;
      skills: SkillItem[];
      suggestedSkillDirs: Array<{ label: string; path: string; exists: boolean }>;
      tokenLedger: GlobalTokenLedger;
      defaultWorkspace: string;
    }>('/api/health'),

  updateSettings: (patch: AppSettingsUpdate) =>
    requestJson<AppSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  probeLlmConnection: (providerId: LlmProviderId, model?: string) =>
    requestJson<{
      ok: boolean;
      providerLabel: string;
      model: string;
      latencyMs: number;
      usage: TokenCallRecord;
      replyPreview: string;
    }>('/api/llm/probe', {
      method: 'POST',
      body: JSON.stringify({ providerId, model }),
    }),

  getTokenLedger: () => requestJson<GlobalTokenLedger>('/api/tokens/ledger'),

  resetTokenLedger: () =>
    requestJson<GlobalTokenLedger>('/api/tokens/ledger', {
      method: 'DELETE',
    }),

  // Worker CLI Profiles
  listWorkers: () =>
    requestJson<{ profiles: WorkerProfile[]; health: AdapterHealth[] }>('/api/workers'),

  saveWorkerProfile: (profile: WorkerProfile) =>
    requestJson<{
      profile: WorkerProfile;
      profiles: WorkerProfile[];
      health: AdapterHealth[];
    }>('/api/workers', {
      method: 'POST',
      body: JSON.stringify(profile),
    }),

  testWorkerProfile: (profile: WorkerProfile) =>
    requestJson<{ health: AdapterHealth }>('/api/workers/test', {
      method: 'POST',
      body: JSON.stringify(profile),
    }),

  deleteWorkerProfile: (id: string) =>
    requestJson<{ profiles: WorkerProfile[]; health: AdapterHealth[] }>(`/api/workers/${id}`, {
      method: 'DELETE',
    }),

  // Skills Center
  listSkills: () =>
    requestJson<{
      skills: SkillItem[];
      suggestedDirs: Array<{ label: string; path: string; exists: boolean }>;
    }>('/api/skills'),

  saveSkill: (payload: {
    id?: string;
    name: string;
    description: string;
    category?: SkillCategory;
    tags?: string[];
    phases?: SkillPhase[];
    content: string;
    enabled?: boolean;
  }) =>
    requestJson<{ skill: SkillItem; skills: SkillItem[] }>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  toggleSkill: (id: string, enabled: boolean) =>
    requestJson<{ skill: SkillItem; skills: SkillItem[] }>(`/api/skills/${id}/toggle`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),

  deleteSkill: (id: string) =>
    requestJson<{ skills: SkillItem[] }>(`/api/skills/${id}`, {
      method: 'DELETE',
    }),

  scanLocalSkills: (dirPath: string) =>
    requestJson<{ report: SkillScanReport; skills: SkillItem[] }>('/api/skills/scan', {
      method: 'POST',
      body: JSON.stringify({ dirPath }),
    }),

  // Workspaces, @file search, and AGENTS.md
  inspectWorkspace: (workspacePath: string, createIfMissing = false) =>
    requestJson<{
      resolvedPath: string;
      exists: boolean;
      isGitRepo: boolean;
      fileCountEstimate: number;
    }>('/api/workspaces/inspect', {
      method: 'POST',
      body: JSON.stringify({ workspacePath, createIfMissing }),
    }),

  searchWorkspaceFiles: (workspacePath: string, q = '') =>
    requestJson<{ workspacePath: string; files: string[] }>(
      `/api/workspaces/files?workspacePath=${encodeURIComponent(workspacePath)}&q=${encodeURIComponent(q)}`
    ),

  inspectAgentsMd: (workspacePath: string) =>
    requestJson<{
      resolvedPath: string;
      guideInfo: RepoGuideInfo;
      existingAgentsMd: string;
    }>('/api/workspaces/agents-md/inspect', {
      method: 'POST',
      body: JSON.stringify({ workspacePath }),
    }),

  generateAgentsMd: (workspacePath: string) =>
    requestJson<{ resolvedPath: string; markdown: string }>(
      '/api/workspaces/agents-md/generate',
      {
        method: 'POST',
        body: JSON.stringify({ workspacePath }),
      }
    ),

  saveAgentsMd: (workspacePath: string, content: string) =>
    requestJson<{
      resolvedPath: string;
      guideInfo: RepoGuideInfo;
      existingAgentsMd: string;
    }>('/api/workspaces/agents-md', {
      method: 'PUT',
      body: JSON.stringify({ workspacePath, content }),
    }),

  browseDirectories: (dir?: string) =>
    requestJson<{
      currentDir: string;
      parentDir: string | null;
      directories: Array<{ name: string; path: string }>;
    }>(`/api/workspaces/browse${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`),

  // Missions & Multi-Turn Dialogue
  listMissions: () => requestJson<{ missions: MissionSummary[] }>('/api/missions'),

  getMission: (id: string) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}`),

  createMission: (payload: {
    goal: string;
    workspacePath: string;
    createWorkspaceIfMissing?: boolean;
    skipClarification?: boolean;
    dialogueMode?: DialogueMode;
    attachedFiles?: string[];
    config?: Partial<Omit<MissionConfig, 'harness'>> & { harness?: Partial<HarnessConfig> };
  }) =>
    requestJson<{ mission: Mission; isRunning: boolean }>('/api/missions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sendChatMessage: (
    id: string,
    payload: {
      message: string;
      dialogueMode?: DialogueMode;
      attachedFiles?: string[];
      interruptIfRunning?: boolean;
    }
  ) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/chat`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteMission: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/missions/${id}`, {
      method: 'DELETE',
    }),

  updateMissionMeta: (
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; tags?: string[] }
  ) =>
    requestJson<{ mission: Mission }>(`/api/missions/${id}/meta`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  forkMission: (id: string, title?: string) =>
    requestJson<{ mission: Mission }>(`/api/missions/${id}/fork`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),

  batchManageSessions: (
    action:
      | 'archive_completed'
      | 'delete_archived'
      | 'pause_all'
      | 'archive_selected'
      | 'unarchive_selected'
      | 'delete_selected'
      | 'pause_selected',
    missionIds?: string[]
  ) =>
    requestJson<{ affectedCount: number; missions: MissionSummary[] }>('/api/missions/batch', {
      method: 'POST',
      body: JSON.stringify({ action, missionIds }),
    }),

  getMissionForensics: (id: string) =>
    requestJson<{ report: MissionForensicsReport }>(`/api/missions/${id}/forensics`),

  analyzeReflection: (id: string) =>
    requestJson<{ report: MissionReflectionReport; mission: Mission }>(
      `/api/missions/${id}/reflect/analyze`,
      {
        method: 'POST',
      }
    ),

  applyReflection: (
    id: string,
    selectedIds: string[],
    contentOverrides?: Record<string, string>
  ) =>
    requestJson<ApplyReflectionResult>(`/api/missions/${id}/reflect/apply`, {
      method: 'POST',
      body: JSON.stringify({ selectedIds, contentOverrides }),
    }),

  startHillclimb: (
    id: string,
    config: Partial<HillclimbConfig> & { benchmarkCommand: string }
  ) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(
      `/api/missions/${id}/hillclimb/start`,
      {
        method: 'POST',
        body: JSON.stringify(config),
      }
    ),

  submitClarifications: (
    id: string,
    answers: Record<string, string>,
    skipWithDefaults = false
  ) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/clarify`, {
      method: 'POST',
      body: JSON.stringify({ answers, skipWithDefaults }),
    }),

  updatePlanAndConfig: (
    id: string,
    payload: {
      plan?: ExecutionPlan;
      config?: Partial<Omit<MissionConfig, 'harness'>> & { harness?: Partial<HarnessConfig> };
    }
  ) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/plan`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  revisePlan: (id: string, feedback: string) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/revise`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    }),

  approveMission: (id: string, ignoreDependencies?: boolean) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ ignoreDependencies }),
    }),

  pauseMission: (id: string) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/pause`, {
      method: 'POST',
    }),

  interveneStep: (id: string, action: 'retry' | 'skip', guidance?: string) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/intervene`, {
      method: 'POST',
      body: JSON.stringify({ action, guidance }),
    }),

  followUpMission: (id: string, instruction: string) =>
    requestJson<{ mission: Mission; isRunning: boolean }>(`/api/missions/${id}/followup`, {
      method: 'POST',
      body: JSON.stringify({ instruction }),
    }),

  refreshDiff: (id: string) =>
    requestJson<{ mission: Mission }>(`/api/missions/${id}/diff`, {
      method: 'POST',
    }),

  rollbackCheckpoint: (missionId: string, checkpointId: string) =>
    requestJson<{ mission: Mission }>(
      `/api/missions/${missionId}/checkpoints/${checkpointId}/rollback`,
      {
        method: 'POST',
      }
    ),

  mergeWorktree: (missionId: string) =>
    requestJson<{ mission: Mission }>(`/api/missions/${missionId}/worktree/merge`, {
      method: 'POST',
    }),

  discardWorktree: (missionId: string) =>
    requestJson<{ mission: Mission }>(`/api/missions/${missionId}/worktree/discard`, {
      method: 'POST',
    }),

  spawnWorkstreams: (missionId: string, workstreamIds?: string[]) =>
    requestJson<{ parentMission: Mission; spawnedMissions: Mission[] }>(
      `/api/missions/${missionId}/workstreams/spawn`,
      {
        method: 'POST',
        body: JSON.stringify({ workstreamIds }),
      }
    ),

  launchReadyWorkstreams: (missionId: string) =>
    requestJson<{
      parentMission: Mission;
      launchedMissionIds: string[];
      blockedReasons: string[];
    }>(`/api/missions/${missionId}/workstreams/launch-ready`, {
      method: 'POST',
    }),

  regenerateDocs: (missionId: string, useAiPolish = false) =>
    requestJson<{ mission: Mission }>(`/api/missions/${missionId}/docs/regenerate`, {
      method: 'POST',
      body: JSON.stringify({ useAiPolish }),
    }),

  exportDocsToRepo: (missionId: string, targetRelDir?: string) =>
    requestJson<{
      mission: Mission;
      exportedRelDir: string;
      exportedAbsDir: string;
      writtenFiles: string[];
    }>(`/api/missions/${missionId}/docs/export`, {
      method: 'POST',
      body: JSON.stringify({ targetRelDir }),
    }),
};

export function subscribeMissionStream(
  missionId: string,
  handlers: {
    onSnapshot: (mission: Mission) => void;
    onEvent: (event: MissionEvent, status: Mission['status']) => void;
  }
): () => void {
  const source = new EventSource(`/api/missions/${missionId}/events`);
  source.onmessage = (msg) => {
    try {
      const payload = JSON.parse(msg.data) as
        | { type: 'mission_snapshot'; mission: Mission }
        | { type: 'mission_event'; missionId: string; event: MissionEvent; status: Mission['status'] };
      if (payload.type === 'mission_snapshot') {
        handlers.onSnapshot(payload.mission);
      } else if (payload.type === 'mission_event') {
        handlers.onEvent(payload.event, payload.status);
      }
    } catch {
      // Ignore malformed SSE frame
    }
  };
  return () => {
    source.close();
  };
}

export function subscribeGlobalSessionsStream(
  onList: (missions: MissionSummary[]) => void
): () => void {
  const source = new EventSource('/api/sessions/stream');
  source.onmessage = (msg) => {
    try {
      const payload = JSON.parse(msg.data) as {
        type: 'sessions_list';
        missions: MissionSummary[];
      };
      if (payload.type === 'sessions_list' && Array.isArray(payload.missions)) {
        onList(payload.missions);
      }
    } catch {
      // Ignore malformed SSE frame
    }
  };
  return () => {
    source.close();
  };
}
