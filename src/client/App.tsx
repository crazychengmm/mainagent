import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AdapterHealth,
  AppSettings,
  GlobalTokenLedger,
  Mission,
  MissionSummary,
  RepoGuideInfo,
  SkillItem,
  WorkerProfile,
} from '../shared/types';
import { api, subscribeGlobalSessionsStream, subscribeMissionStream } from './api';
import { CommanderConversationPane } from './components/CommanderConversationPane';
import { DiffInspectorView } from './components/DiffInspectorView';
import { DirectoryPickerModal } from './components/DirectoryPickerModal';
import { EngineeringDocsView } from './components/EngineeringDocsView';
import { ExecutionStreamView } from './components/ExecutionStreamView';
import { HarnessControlView } from './components/HarnessControlView';
import { ModelsAndTokensModal } from './components/ModelsAndTokensModal';
import { PlanBlueprintView } from './components/PlanBlueprintView';
import { SessionFleetModal } from './components/SessionFleetModal';
import { SessionRail } from './components/SessionRail';
import { SkillsModal } from './components/SkillsModal';
import { TraceForensicsView } from './components/TraceForensicsView';
import { WorkersModal } from './components/WorkersModal';

type RightTab = 'spec' | 'plan' | 'stream' | 'diff' | 'trace' | 'harness';
type ActiveModal = 'workers' | 'skills' | 'models' | 'dir-picker' | 'fleet' | null;
type MobileView = 'chat' | 'workbench' | 'history';

export const App: React.FC = () => {
  const [adapters, setAdapters] = useState<AdapterHealth[]>([]);
  const [workerProfiles, setWorkerProfiles] = useState<WorkerProfile[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [suggestedSkillDirs, setSuggestedSkillDirs] = useState<
    Array<{ label: string; path: string; exists: boolean }>
  >([]);
  const [tokenLedger, setTokenLedger] = useState<GlobalTokenLedger | null>(null);
  const [workspacePath, setWorkspacePath] = useState('');
  const [wsGuide, setWsGuide] = useState<RepoGuideInfo | null>(null);

  const [missions, setMissions] = useState<MissionSummary[]>([]);
  const [activeMission, setActiveMission] = useState<Mission | null>(null);
  const [rightTab, setRightTab] = useState<RightTab>('spec');
  const [railCollapsed, setRailCollapsed] = useState<boolean>(false);
  const [workbenchExpanded, setWorkbenchExpanded] = useState<boolean>(false);
  const [mobileView, setMobileView] = useState<MobileView>('chat');
  const [prefillChat, setPrefillChat] = useState<string>('');
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [bootError, setBootError] = useState('');
  const workbenchScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (rightTab !== 'stream' && workbenchScrollRef.current) {
      workbenchScrollRef.current.scrollTop = 0;
    }
  }, [rightTab, activeMission?.id]);

  const refreshMissionListAndTokens = useCallback(async () => {
    try {
      const [listRes, ledger] = await Promise.all([api.listMissions(), api.getTokenLedger()]);
      setMissions(listRes.missions);
      setTokenLedger(ledger);
    } catch {
      // Ignore transient poll error
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [health, listRes] = await Promise.all([api.getHealth(), api.listMissions()]);
        setAdapters(health.adapters);
        setWorkerProfiles(health.workerProfiles);
        setSettings(health.settings);
        setSkills(health.skills);
        setSuggestedSkillDirs(health.suggestedSkillDirs);
        setTokenLedger(health.tokenLedger);
        setWorkspacePath(health.defaultWorkspace);
        setMissions(listRes.missions);
      } catch (err) {
        setBootError(err instanceof Error ? err.message : '无法连接后端服务');
      }
    })();
  }, []);

  // Global real-time multi-session status stream
  useEffect(() => {
    const unsub = subscribeGlobalSessionsStream((nextList) => {
      setMissions(nextList);
    });
    return unsub;
  }, []);

  // Enterprise workbench global keyboard shortcuts:
  // - Escape: close active modal
  // - Cmd/Ctrl + K: toggle Global Multi-Session Fleet Matrix
  // - Cmd/Ctrl + B: toggle left SessionRail
  // - Cmd/Ctrl + \: toggle Wide Workbench Reading Mode
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeModal) {
        e.preventDefault();
        setActiveModal(null);
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        const k = e.key.toLowerCase();
        if (k === 'k') {
          e.preventDefault();
          setActiveModal((prev) => (prev === 'fleet' ? null : 'fleet'));
        } else if (k === 'b') {
          e.preventDefault();
          setRailCollapsed((v) => !v);
        } else if (e.key === '\\') {
          e.preventDefault();
          setWorkbenchExpanded((v) => !v);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal]);

  useEffect(() => {
    const target = activeMission?.executionPath || workspacePath;
    if (!target.trim()) return;
    const timer = setTimeout(() => {
      void api
        .inspectAgentsMd(target)
        .then((res) => setWsGuide(res.guideInfo))
        .catch(() => setWsGuide(null));
    }, 260);
    return () => clearTimeout(timer);
  }, [workspacePath, activeMission?.executionPath]);

  const activeMissionId = activeMission?.id;

  useEffect(() => {
    if (!activeMissionId) return;
    const unsubscribe = subscribeMissionStream(activeMissionId, {
      onSnapshot: (mission) => {
        setActiveMission(mission);
        void refreshMissionListAndTokens();
      },
      onEvent: (event, status) => {
        setActiveMission((prev) => {
          if (!prev || prev.id !== activeMissionId) return prev;
          const existingIdx = prev.events.findIndex((e) => e.id === event.id);
          const nextEvents =
            existingIdx >= 0
              ? prev.events.map((e, i) => (i === existingIdx ? event : e))
              : [...prev.events, event];
          return { ...prev, status, events: nextEvents };
        });
        if (
          event.kind === 'status_changed' ||
          event.kind === 'chat_updated' ||
          event.kind === 'plan_ready' ||
          event.kind === 'docs_updated' ||
          event.kind === 'subtask_spawned' ||
          event.kind === 'mission_completed' ||
          event.kind === 'acceptance_verdict' ||
          event.kind === 'hillclimb_iteration' ||
          event.kind === 'reflection_applied' ||
          event.kind === 'checkpoint_saved' ||
          event.kind === 'circuit_breaker' ||
          event.kind === 'token_usage'
        ) {
          void api.getMission(activeMissionId).then((r) => {
            setActiveMission(r.mission);
            if (event.kind === 'plan_ready') {
              setRightTab('plan');
            } else if (event.kind === 'mission_completed') {
              // Preserve user's active view if they are watching Hillclimb inside Harness or Forensics inside Trace!
              setRightTab((cur) =>
                cur === 'harness' || cur === 'trace'
                  ? cur
                  : r.mission.hillclimb && r.mission.hillclimb.iterations.length > 0
                    ? 'harness'
                    : 'spec'
              );
            }
          });
          void refreshMissionListAndTokens();
        }
      },
    });
    return unsubscribe;
  }, [activeMissionId, refreshMissionListAndTokens]);

  const selectMission = async (id: string, forceTab?: RightTab) => {
    try {
      const res = await api.getMission(id);
      setActiveMission(res.mission);
      setWorkspacePath(res.mission.workspacePath);
      if (forceTab) {
        setRightTab(forceTab);
        setMobileView('workbench');
        return;
      }
      const completedSteps =
        res.mission.plan?.steps.filter((s) => s.status === 'completed' || s.status === 'skipped')
          .length ?? 0;
      const isPureHillclimb =
        Boolean(res.mission.hillclimb && res.mission.hillclimb.iterations.length > 0) &&
        completedSteps === 0;
      setRightTab(
        res.mission.status === 'executing'
          ? res.mission.hillclimb?.status === 'running'
            ? 'harness'
            : 'stream'
          : res.mission.status === 'failed' || res.mission.status === 'needs_attention'
            ? 'trace'
            : isPureHillclimb
              ? 'harness'
              : res.mission.status === 'completed'
                ? 'spec'
                : res.mission.plan
                  ? 'plan'
                  : 'spec'
      );
      setMobileView('chat');
    } catch (err) {
      setBootError(err instanceof Error ? err.message : '加载任务详情失败');
    }
  };

  const handleStartNewConversation = (overrideWs?: string) => {
    if (typeof overrideWs === 'string' && overrideWs.trim()) {
      setWorkspacePath(overrideWs);
    }
    setActiveMission(null);
    setRightTab('spec');
    setMobileView('chat');
  };

  const handleMissionCreated = (mission: Mission) => {
    setActiveMission(mission);
    setRightTab('spec');
    void refreshMissionListAndTokens();
  };

  const handleForkActiveMission = async () => {
    if (!activeMission) return;
    try {
      const res = await api.forkMission(activeMission.id);
      setActiveMission(res.mission);
      setRightTab(res.mission.plan ? 'plan' : 'spec');
      void refreshMissionListAndTokens();
    } catch (err) {
      setBootError(err instanceof Error ? err.message : '分叉会话失败');
    }
  };

  const handleApproveAndSwitchToStream = async () => {
    if (!activeMission) return;
    try {
      const res = await api.approveMission(activeMission.id);
      setActiveMission(res.mission);
      setRightTab('stream');
      setMobileView('workbench');
    } catch (err) {
      setBootError(err instanceof Error ? err.message : '启动执行失败');
    }
  };

  const handlePauseMission = async () => {
    if (!activeMission) return;
    const res = await api.pauseMission(activeMission.id);
    setActiveMission(res.mission);
    void refreshMissionListAndTokens();
  };

  const handleDeleteMission = async (id: string) => {
    await api.deleteMission(id);
    if (activeMission?.id === id) {
      setActiveMission(null);
    }
    void refreshMissionListAndTokens();
  };

  const activeWorkerInfo = activeMission
    ? adapters.find((a) => a.id === activeMission.config.workerAdapter)
    : undefined;

  const runningFleetCount = missions.filter(
    (m) => !m.archived && (m.isRunning || m.status === 'executing')
  ).length;
  const attentionFleetCount = missions.filter((m) => !m.archived && m.needsAttention).length;
  const activeSummary = activeMission
    ? missions.find((m) => m.id === activeMission.id)
    : undefined;
  const activeTraceSignalCount =
    (activeSummary?.unresolvedAnomalyCount ?? 0) || (activeSummary?.retryCount ?? 0);

  const gridLayoutClass = [
    'studio-grid',
    railCollapsed ? 'is-rail-collapsed' : '',
    workbenchExpanded ? 'is-workbench-wide' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: '5px 10px' }}
            aria-pressed={!railCollapsed}
            title={
              railCollapsed
                ? '展开左侧会话管理栏 (Cmd/Ctrl + B)'
                : '收起左侧会话管理栏以释放空间 (Cmd/Ctrl + B)'
            }
            onClick={() => setRailCollapsed((v) => !v)}
          >
            {railCollapsed ? '展开会话' : '收起侧栏'}
          </button>

          <button
            type="button"
            className="brand-wordmark"
            onClick={() => handleStartNewConversation()}
          >
            <span className="brand-mark-square" />
            <span>CodeAgent</span>
          </button>

          <div className="topbar-workspace-bar">
            <input
              id="workspace-path-input"
              aria-label="目标工作区路径"
              title={activeMission ? activeMission.executionPath : workspacePath}
              className="topbar-ws-input mono"
              disabled={Boolean(activeMission)}
              value={activeMission ? activeMission.executionPath : workspacePath}
              onChange={(e) => setWorkspacePath(e.target.value)}
              placeholder="~/work/your-repo"
            />
            {!activeMission && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setActiveModal('dir-picker')}
              >
                切换目录
              </button>
            )}
          </div>

          {wsGuide && (wsGuide.hasAgentsMd || wsGuide.detectedSensors.length > 0) && (
            <span className="adapter-readout">
              {wsGuide.hasAgentsMd ? 'AGENTS.md 已就绪' : ''}
              {wsGuide.hasAgentsMd && wsGuide.detectedSensors.length > 0 ? ' · ' : ''}
              {wsGuide.detectedSensors.length > 0
                ? `传感器: ${wsGuide.detectedSensors[0]}`
                : ''}
            </span>
          )}
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setWorkbenchExpanded(false);
              handleStartNewConversation();
            }}
          >
            + 新会话
          </button>
          <button
            type="button"
            className="btn-secondary"
            title="打开全局多会话并发与健康调度矩阵 (Cmd/Ctrl + K)"
            onClick={() => setActiveModal('fleet')}
          >
            全局调度
            {runningFleetCount > 0 || attentionFleetCount > 0
              ? ` (${runningFleetCount}运行/${attentionFleetCount}待决)`
              : ` (${missions.filter((m) => !m.archived).length})`}
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setActiveModal('workers')}
            disabled={!settings}
          >
            执行器
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setActiveModal('skills')}
            disabled={!settings}
          >
            {settings ? `Skills (${skills.filter((s) => s.enabled).length})` : 'Skills'}
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setActiveModal('models')}
            disabled={!settings}
          >
            模型{tokenLedger && tokenLedger.grandTotal.totalTokens > 0
              ? ` (${formatCompactTokens(tokenLedger.grandTotal.totalTokens)})`
              : ''}
          </button>
        </div>
      </header>

      <div className="mobile-pane-switcher">
        <button
          type="button"
          className={mobileView === 'chat' ? 'btn-primary' : 'btn-secondary'}
          style={{ padding: '5px 12px', fontSize: 'var(--text-sm)' }}
          onClick={() => setMobileView('chat')}
        >
          多轮对话室
        </button>
        <button
          type="button"
          className={mobileView === 'workbench' ? 'btn-primary' : 'btn-secondary'}
          style={{ padding: '5px 12px', fontSize: 'var(--text-sm)' }}
          onClick={() => setMobileView('workbench')}
        >
          工程文档 / 计划 / 终端
        </button>
        <button
          type="button"
          className={mobileView === 'history' ? 'btn-primary' : 'btn-secondary'}
          style={{ padding: '5px 12px', fontSize: 'var(--text-sm)' }}
          onClick={() => setMobileView('history')}
        >
          会话 ({missions.filter((m) => !m.archived).length})
        </button>
      </div>

      {bootError && (
        <div
          style={{
            padding: '10px 20px',
            backgroundColor: 'var(--state-fail-bg)',
            color: 'var(--state-fail)',
            fontSize: 'var(--text-sm)',
            borderBottom: '1px solid var(--border-line)',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <span>{bootError}</span>
          <button type="button" className="text-link-btn" onClick={() => setBootError('')}>
            关闭提示
          </button>
        </div>
      )}

      <div className={gridLayoutClass}>
        <SessionRail
          missions={missions}
          activeMissionId={activeMission?.id}
          mobileHidden={mobileView !== 'history'}
          collapsed={railCollapsed}
          onSelectMission={(id) => void selectMission(id)}
          onJumpToMissionTrace={(id) => void selectMission(id, 'trace')}
          onNewSessionInWorkspace={(ws) => {
            setWorkbenchExpanded(false);
            handleStartNewConversation(ws);
          }}
          onForkedMission={(forked) => {
            setActiveMission(forked);
            setWorkspacePath(forked.workspacePath);
            setRightTab(forked.plan ? 'plan' : 'spec');
          }}
          onDeletedMissions={(ids) => {
            if (activeMission && ids.includes(activeMission.id)) {
              setActiveMission(null);
            }
          }}
          onRefreshList={() => void refreshMissionListAndTokens()}
          onOpenFleetBoard={() => setActiveModal('fleet')}
        />

        {settings && !workbenchExpanded && (
          <div className={`chat-pane${mobileView !== 'chat' ? ' is-mobile-hidden' : ''}`}>
            <CommanderConversationPane
              workspacePath={workspacePath}
              mission={activeMission}
              settings={settings}
              adapters={adapters}
              skills={skills}
              prefillInput={prefillChat}
              onClearPrefill={() => setPrefillChat('')}
              onOpenWorkersModal={() => setActiveModal('workers')}
              onOpenModelsModal={() => setActiveModal('models')}
              onOpenSkillsModal={() => setActiveModal('skills')}
              onMissionCreated={handleMissionCreated}
              onMissionUpdated={setActiveMission}
              onApproveAndSwitchToStream={() => void handleApproveAndSwitchToStream()}
              onSwitchRightTab={(tab) => {
                setRightTab(tab);
                setMobileView('workbench');
              }}
            />
          </div>
        )}

        <main
          className={`workbench-pane${mobileView !== 'workbench' ? ' is-mobile-hidden' : ''}`}
        >
          <div className="workbench-header">
            <div className="segmented-tabs" role="tablist" aria-label="协同产物与执行视图">
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'spec'}
                className={`segmented-tab${rightTab === 'spec' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('spec')}
              >
                工程文档{activeMission?.spec ? ` v${activeMission.spec.version}` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'plan'}
                className={`segmented-tab${rightTab === 'plan' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('plan')}
              >
                计划 ({activeMission?.plan?.steps.length ?? 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'stream'}
                className={`segmented-tab${rightTab === 'stream' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('stream')}
              >
                终端 ({activeMission?.events.length ?? 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'diff'}
                className={`segmented-tab${rightTab === 'diff' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('diff')}
              >
                Diff ({activeMission?.latestDiff?.files.length ?? 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'trace'}
                className={`segmented-tab${rightTab === 'trace' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('trace')}
              >
                追溯诊断{activeTraceSignalCount > 0 ? ` (${activeTraceSignalCount})` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'harness'}
                className={`segmented-tab${rightTab === 'harness' ? ' is-selected' : ''}`}
                onClick={() => setRightTab('harness')}
              >
                Harness ({activeMission?.checkpoints?.length ?? 0})
              </button>
            </div>

            <div className="workbench-header-right">
              <button
                type="button"
                className="text-link-btn workbench-expand-btn"
                onClick={() => setWorkbenchExpanded((v) => !v)}
                title={
                  workbenchExpanded
                    ? '恢复中间对话室与右侧双栏视图 (Cmd/Ctrl + \\)'
                    : '临时折叠中间对话室以宽屏专注审阅文档、Diff 与排障追溯 (Cmd/Ctrl + \\)'
                }
              >
                {workbenchExpanded ? '恢复对话栏' : '宽屏阅读'}
              </button>

              {activeMission && (
                <>
                  <span
                    style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}
                    className="tabular"
                  >
                    {formatCompactTokens(activeMission.tokenUsage.total.totalTokens)}
                  </span>
                  <button
                    type="button"
                    className="text-link-btn"
                    onClick={() => void handleForkActiveMission()}
                    title="继承当前会话的对话与 Spec 分叉一个并行探索方案"
                  >
                    分叉
                  </button>
                  {activeWorkerInfo?.webConsoleUrl && (
                    <a
                      href={activeWorkerInfo.webConsoleUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link-btn"
                    >
                      CLI Web
                    </a>
                  )}
                  {(activeMission.status === 'executing' ||
                    activeMission.status === 'drafting_plan') && (
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ padding: '4px 10px' }}
                      onClick={() => void handlePauseMission()}
                    >
                      暂停
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-danger-text"
                    style={{ padding: '2px 4px' }}
                    onClick={() => void handleDeleteMission(activeMission.id)}
                  >
                    删除
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="workbench-scroll" ref={workbenchScrollRef}>
            {rightTab === 'spec' && (
              <EngineeringDocsView
                mission={activeMission}
                missions={missions}
                skills={skills}
                onQuickPrompt={(txt) => {
                  setPrefillChat(txt);
                  setMobileView('chat');
                }}
                onMissionUpdated={setActiveMission}
                onSelectMission={(id) => void selectMission(id)}
                onRefreshMissions={() => void refreshMissionListAndTokens()}
              />
            )}

            {rightTab === 'plan' && (
              <PlanBlueprintView
                mission={activeMission}
                adapters={adapters}
                skills={skills}
                onOpenWorkersModal={() => setActiveModal('workers')}
                onMissionUpdated={setActiveMission}
                onSwitchToStream={() => setRightTab('stream')}
              />
            )}

            {rightTab === 'stream' &&
              (activeMission ? (
                <ExecutionStreamView
                  mission={activeMission}
                  onMissionUpdated={setActiveMission}
                />
              ) : (
                <p style={{ color: 'var(--text-muted)' }}>
                  在左侧发起会话并确认计划后，此处将实时流式输出企业 CLI 执行命令与传感器验收报告。
                </p>
              ))}

            {rightTab === 'diff' &&
              (activeMission ? (
                <DiffInspectorView
                  mission={activeMission}
                  onMissionUpdated={setActiveMission}
                />
              ) : (
                <p style={{ color: 'var(--text-muted)' }}>尚无代码变更快照。</p>
              ))}

            {rightTab === 'trace' && (
              <TraceForensicsView
                mission={activeMission}
                onMissionUpdated={setActiveMission}
                onSkillsUpdated={setSkills}
                onJumpToDiff={() => setRightTab('diff')}
                onSwitchToStream={() => setRightTab('stream')}
                onPrefillChat={(txt) => {
                  setWorkbenchExpanded(false);
                  setPrefillChat(txt);
                  setMobileView('chat');
                }}
              />
            )}

            {rightTab === 'harness' &&
              (activeMission ? (
                <HarnessControlView
                  mission={activeMission}
                  onMissionUpdated={setActiveMission}
                />
              ) : (
                <p style={{ color: 'var(--text-muted)' }}>
                  发起会话后，此处可管理 Git Worktree 分支隔离、步骤级时间旅行检查点回滚、AGENTS.md
                  生成与确定性负反馈传感器。
                </p>
              ))}
          </div>
        </main>
      </div>

      {activeModal === 'fleet' && (
        <SessionFleetModal
          missions={missions}
          onSelectMission={(id) => void selectMission(id)}
          onJumpToMissionTrace={(id) => void selectMission(id, 'trace')}
          onForkedMission={(forked) => {
            setActiveMission(forked);
            setWorkspacePath(forked.workspacePath);
            setRightTab(forked.plan ? 'plan' : 'spec');
          }}
          onDeletedMissions={(ids) => {
            if (activeMission && ids.includes(activeMission.id)) {
              setActiveMission(null);
            }
          }}
          onRefresh={() => void refreshMissionListAndTokens()}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'dir-picker' && (
        <DirectoryPickerModal
          initialDir={workspacePath}
          onSelect={(selected) => {
            setWorkspacePath(selected);
            setActiveModal(null);
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'workers' && settings && (
        <WorkersModal
          profiles={workerProfiles}
          adapters={adapters}
          settings={settings}
          onUpdated={({ profiles, adapters: nextAdapters, settings: nextSettings }) => {
            setWorkerProfiles(profiles);
            setAdapters(nextAdapters);
            if (nextSettings) setSettings(nextSettings);
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'skills' && (
        <SkillsModal
          skills={skills}
          suggestedDirs={suggestedSkillDirs}
          onSkillsChange={setSkills}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === 'models' && settings && tokenLedger && (
        <ModelsAndTokensModal
          settings={settings}
          tokenLedger={tokenLedger}
          onSettingsSaved={setSettings}
          onLedgerUpdated={setTokenLedger}
          onClose={() => setActiveModal(null)}
        />
      )}
    </div>
  );
};

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M tok`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tok`;
  return `${n} tok`;
}
