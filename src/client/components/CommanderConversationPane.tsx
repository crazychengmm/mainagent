import React, { useEffect, useRef, useState } from 'react';
import type {
  AdapterHealth,
  AppSettings,
  ChatMessage,
  ClarificationQuestion,
  CommanderEngineType,
  DialogueMode,
  ExecutionPace,
  LlmProviderId,
  Mission,
  SkillItem,
} from '../../shared/types';
import { api } from '../api';
import { MarkdownRenderer } from './MarkdownRenderer';

interface CommanderConversationPaneProps {
  workspacePath: string;
  mission: Mission | null;
  settings: AppSettings;
  adapters: AdapterHealth[];
  skills: SkillItem[];
  prefillInput?: string;
  onClearPrefill?: () => void;
  onOpenWorkersModal: () => void;
  onOpenModelsModal: () => void;
  onOpenSkillsModal: () => void;
  onMissionCreated: (mission: Mission) => void;
  onMissionUpdated: (mission: Mission) => void;
  onApproveAndSwitchToStream: () => void;
  onSwitchRightTab: (tab: 'spec' | 'plan' | 'stream' | 'diff' | 'trace' | 'harness') => void;
}

const CONVERSATION_STARTERS: Array<{
  title: string;
  mode: DialogueMode;
  prompt: string;
}> = [
  {
    title: '深度访谈：从模糊想法开始多轮对齐',
    mode: 'grill',
    prompt:
      '我想在这个项目里新增一套核心业务模块，但部分接口边界和存储细节还没完全定死。请先查看现有目录结构，向我提问对齐关键设计分叉点，先不要急着定终稿。',
  },
  {
    title: '架构摸底：先分析现有代码再共创重构方案',
    mode: 'co_design',
    prompt:
      '请先帮我梳理当前工作区的核心模块职责、依赖关系与潜在技术债，给我一份改造建议草稿，我们分几轮讨论敲定后再拆执行步骤。',
  },
  {
    title: '大任务多阶段拆分：按 pstack 拆解依赖拓扑与独立子任务',
    mode: 'co_design',
    prompt:
      '我要推进一项涉及多个模块的大型改造需求。请先阅读代码库定义核心数据形态与契约，评估四维吞吐量检查点，将任务拆解为 2 到 4 个带依赖关系、可独立验证的子任务单元 (workstreams)，方便我派生并行子会话推进。',
  },
  {
    title: '疑难排障：先定位根因与方案对比',
    mode: 'grill',
    prompt:
      '当前项目存在一处边界异常需要排查修复。请先只读检查相关模块并列出可能根因与 2 种修复思路的利弊供我选择。',
  },
  {
    title: '科学爬山调优：按 pstack Hillclimb 建立基准并迭代提速',
    mode: 'co_design',
    prompt:
      '我想对当前项目的核心热点逻辑做可量化的性能爬山优化 (pstack Hillclimb)。请先帮我设计一个可重复输出 METRIC=<耗时ms> 的基准测量脚本与回归测试门禁，确认基线后开启多轮单假设 Keep-or-Revert 爬山实验。',
  },
];

export const CommanderConversationPane: React.FC<CommanderConversationPaneProps> = ({
  workspacePath,
  mission,
  settings,
  adapters,
  skills,
  prefillInput,
  onClearPrefill,
  onOpenWorkersModal,
  onOpenModelsModal,
  onOpenSkillsModal,
  onMissionCreated,
  onMissionUpdated,
  onApproveAndSwitchToStream,
  onSwitchRightTab,
}) => {
  const [input, setInput] = useState('');
  const [dialogueMode, setDialogueMode] = useState<DialogueMode>('grill');
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);

  // @file picker state
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [fileSearchQuery, setFileSearchQuery] = useState('');
  const [fileCandidates, setFileCandidates] = useState<string[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);

  // New-session engine overrides before turn 1
  const [commanderSelection, setCommanderSelection] = useState<string>(() =>
    settings.commanderEngine === 'commercial-llm'
      ? `llm:${settings.activeProviderId}`
      : 'cli-readonly'
  );
  const pickBestWorkerDefault = (): string => {
    const def = adapters.find((a) => a.id === settings.defaultWorkerAdapter);
    if (def?.available) return def.id;
    const readyAgy = adapters.find((a) => a.id === 'agy' && a.available);
    if (readyAgy) return readyAgy.id;
    const anyReady = adapters.find((a) => a.available);
    return anyReady?.id ?? settings.defaultWorkerAdapter;
  };

  const [workerAdapter, setWorkerAdapter] = useState<string>(pickBestWorkerDefault);
  const [workerModel, setWorkerModel] = useState<string>(settings.workerModel || '');
  const [executionPace, setExecutionPace] = useState<ExecutionPace>(
    settings.defaultExecutionPace ?? 'auto_all'
  );
  const [useGitWorktree, setUseGitWorktree] = useState<boolean>(
    settings.defaultHarness.useGitWorktree
  );
  const [showEngineConfig, setShowEngineConfig] = useState<boolean>(false);

  // Inline question selections keyed by `${msgId}:${qId}`
  const [questionPicks, setQuestionPicks] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [busyElapsedSec, setBusyElapsedSec] = useState(0);
  const [error, setError] = useState('');

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const latestMessageRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setWorkerAdapter(pickBestWorkerDefault());
    setWorkerModel(settings.workerModel || '');
    setCommanderSelection(
      settings.commanderEngine === 'commercial-llm'
        ? `llm:${settings.activeProviderId}`
        : 'cli-readonly'
    );
  }, [settings, adapters]);

  useEffect(() => {
    if (mission) {
      // Once a mission already has a plan, default next chat stance to co_design for fluid iteration
      if (mission.plan && dialogueMode === 'grill' && (mission.clarifications?.length ?? 0) === 0) {
        setDialogueMode('co_design');
      }
    } else {
      // Reset per-session overrides back to global defaults when clicking "+ 新会话"
      setUseGitWorktree(settings.defaultHarness.useGitWorktree);
      setExecutionPace(settings.defaultExecutionPace ?? 'auto_all');
      setAttachedFiles([]);
      setShowFilePicker(false);
      setError('');
    }
  }, [
    mission?.id,
    Boolean(mission?.plan),
    settings.defaultHarness.useGitWorktree,
    settings.defaultExecutionPace,
  ]);

  useEffect(() => {
    if (prefillInput) {
      setInput(prefillInput);
      onClearPrefill?.();
      textareaRef.current?.focus();
    }
  }, [prefillInput, onClearPrefill]);

  useEffect(() => {
    const msgs = mission?.messages ?? [];
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg?.role === 'commander' && latestMessageRef.current) {
      // Scroll to the top of newly arrived Commander replies so interactive question cards are never clipped off the top!
      latestMessageRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [mission?.messages.length, mission?.status]);

  const effectiveWs = mission?.executionPath || workspacePath;

  useEffect(() => {
    if (!showFilePicker || !effectiveWs.trim()) return;
    setLoadingFiles(true);
    const timer = setTimeout(() => {
      void api
        .searchWorkspaceFiles(effectiveWs, fileSearchQuery)
        .then((res) => setFileCandidates(res.files))
        .catch(() => setFileCandidates([]))
        .finally(() => setLoadingFiles(false));
    }, fileSearchQuery ? 120 : 0);
    return () => clearTimeout(timer);
  }, [showFilePicker, fileSearchQuery, effectiveWs]);

  const isBusyThinking = mission?.status === 'drafting_plan';
  const isExecutingWorker = mission?.status === 'executing';

  useEffect(() => {
    if (!isBusyThinking && !sending) {
      setBusyElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setBusyElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isBusyThinking, sending]);

  const resolveCommanderConfig = (): {
    commanderEngine: CommanderEngineType;
    commanderProviderId: LlmProviderId;
    commanderModel: string;
  } => {
    if (commanderSelection.startsWith('llm:')) {
      const provId = commanderSelection.slice(4) as LlmProviderId;
      const prov = settings.providers.find((p) => p.id === provId);
      const model =
        provId === settings.activeProviderId
          ? settings.activeCommanderModel
          : prov?.defaultModel || '';
      return {
        commanderEngine: 'commercial-llm',
        commanderProviderId: provId,
        commanderModel: model,
      };
    }
    return {
      commanderEngine: 'worker-cli-readonly',
      commanderProviderId: settings.activeProviderId,
      commanderModel: settings.activeCommanderModel,
    };
  };

  const sendTurn = async (
    rawText: string,
    overrideMode?: DialogueMode,
    interruptIfRunning = false
  ) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    if (!mission) {
      if (!workspacePath.trim()) {
        setError('请先在顶部指定目标工作目录');
        return;
      }
      const cmdCfg = resolveCommanderConfig();
      if (cmdCfg.commanderEngine === 'commercial-llm') {
        const prov = settings.providers.find((p) => p.id === cmdCfg.commanderProviderId);
        if (prov && !prov.hasApiKey) {
          setError(`请先点击顶部「模型与 Token」填入 ${prov.label} 的 API Key`);
          return;
        }
      }

      setSending(true);
      setError('');
      try {
        const res = await api.createMission({
          goal: trimmed,
          workspacePath: workspacePath.trim(),
          createWorkspaceIfMissing: true,
          dialogueMode: overrideMode ?? dialogueMode,
          attachedFiles,
          config: {
            workerAdapter,
            workerModel: workerModel.trim() || undefined,
            sandboxMode: settings.defaultSandboxMode,
            ...cmdCfg,
            skillMode: settings.defaultSkillMode,
            executionPace,
            maxRetriesPerStep: settings.defaultMaxRetriesPerStep,
            reuseWorkerSessionOnRetry: settings.reuseWorkerSessionOnRetry,
            harness: {
              ...settings.defaultHarness,
              useGitWorktree,
            },
          },
        });
        setInput('');
        setAttachedFiles([]);
        onMissionCreated(res.mission);
      } catch (err) {
        setError(err instanceof Error ? err.message : '发起对话失败');
      } finally {
        setSending(false);
      }
      return;
    }

    setSending(true);
    setError('');
    try {
      const res = await api.sendChatMessage(mission.id, {
        message: trimmed,
        dialogueMode: overrideMode ?? dialogueMode,
        attachedFiles,
        interruptIfRunning,
      });
      setInput('');
      setAttachedFiles([]);
      onMissionUpdated(res.mission);
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送消息失败');
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!sending && !isBusyThinking && input.trim()) {
        void sendTurn(input, undefined, isExecutingWorker);
      }
    }
  };

  const handleInputChange = (val: string) => {
    setInput(val);
    const atMatch = val.match(/(?:^|\s)@([A-Za-z0-9_./-]*)$/);
    if (atMatch) {
      setFileSearchQuery(atMatch[1]);
      setShowFilePicker(true);
    }
  };

  const attachFile = (relPath: string) => {
    if (!attachedFiles.includes(relPath)) {
      setAttachedFiles((prev) => [...prev, relPath]);
    }
    // Strip trailing @query if user typed @...
    setInput((prev) => prev.replace(/(?:^|\s)@[A-Za-z0-9_./-]*$/, ' ').trimStart());
    setShowFilePicker(false);
    setTimeout(() => textareaRef.current?.focus(), 0);
  };

  const submitInlineQuestions = (msg: ChatMessage, questions: ClarificationQuestion[]) => {
    const lines = questions.map((q) => {
      const key = `${msg.id}:${q.id}`;
      const chosen = questionPicks[key] ?? q.recommendedAnswer ?? q.options[0] ?? '';
      return `- ${q.question}：${chosen}`;
    });
    const extra = input.trim() ? `\n\n补充说明：${input.trim()}` : '';
    void sendTurn(`针对上述问题的确认：\n${lines.join('\n')}${extra}`, 'co_design');
  };

  const latestLiveEvent = mission?.events[mission.events.length - 1];
  const latestCommanderMsgId = [...(mission?.messages ?? [])]
    .reverse()
    .find((m) => m.role === 'commander')?.id;

  return (
    <section className="chat-pane" aria-label="指挥官多轮对话室">
      <div className="chat-pane-header">
        <div style={{ minWidth: 0, flex: 1 }}>
          <h1 className="chat-pane-title" title={mission ? mission.title : undefined}>
            {mission ? mission.title : '与指挥官开启多轮研发研判'}
          </h1>
          <div className="chat-pane-subtitle">
            {mission
              ? `已进行 ${mission.messages.filter((m) => m.role === 'user').length} 轮对话 · 节奏: ${
                  mission.config.executionPace === 'step_by_step' ? '单步确认' : '自动连跑'
                }`
              : '多轮提问澄清 · 源码 @引用研读 · 动态 Spec 与计划实时共创 · 确认后再执行'}
          </div>
        </div>

        {!mission ? (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setShowEngineConfig((v) => !v)}
          >
            {showEngineConfig ? '收起参数' : '会话参数'}
          </button>
        ) : (
          <select
            aria-label="执行推进节奏"
            className="select-input"
            style={{ width: 'auto', flexShrink: 0, padding: '6px 10px', fontSize: 'var(--text-sm)' }}
            disabled={isExecutingWorker}
            value={mission.config.executionPace}
            onChange={(e) => {
              const pace = e.target.value as ExecutionPace;
              void api
                .updatePlanAndConfig(mission.id, { config: { executionPace: pace } })
                .then((r) => onMissionUpdated(r.mission));
            }}
          >
            <option value="auto_all">节奏: 自动连跑</option>
            <option value="step_by_step">节奏: 逐步骤确认</option>
          </select>
        )}
      </div>

      {!mission && showEngineConfig && (
        <div className="chat-preconfig-panel">
          <div className="two-col-fields">
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <label className="field-label" style={{ fontSize: 'var(--text-sm)' }}>
                  指挥官推理模型
                </label>
                <button type="button" className="text-link-btn" onClick={onOpenModelsModal}>
                  配 Key
                </button>
              </div>
              <select
                className="select-input"
                style={{ padding: '7px 10px', fontSize: 'var(--text-sm)' }}
                value={commanderSelection}
                onChange={(e) => setCommanderSelection(e.target.value)}
              >
                {settings.providers.map((p) => (
                  <option key={p.id} value={`llm:${p.id}`}>
                    {p.label} ({p.defaultModel}) {p.hasApiKey ? '✓' : '需Key'}
                  </option>
                ))}
                <option value="cli-readonly">本地 CLI 只读推理 (免额外 API Key)</option>
              </select>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <label className="field-label" style={{ fontSize: 'var(--text-sm)' }}>
                  被指挥的企业 CLI
                </label>
                <button type="button" className="text-link-btn" onClick={onOpenWorkersModal}>
                  配置 CLI
                </button>
              </div>
              <select
                className="select-input"
                style={{ padding: '7px 10px', fontSize: 'var(--text-sm)' }}
                value={workerAdapter}
                onChange={(e) => setWorkerAdapter(e.target.value)}
              >
                {adapters.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label} {a.available ? '(就绪)' : '(待配路径)'}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {workerAdapter === 'agy' && (
            <div style={{ marginTop: 10 }}>
              <label className="field-label" style={{ fontSize: 'var(--text-sm)' }}>
                Antigravity CLI (agy) 模型覆写 (可选)
              </label>
              <select
                className="select-input mono"
                style={{ padding: '7px 10px', fontSize: 'var(--text-sm)' }}
                value={workerModel}
                onChange={(e) => setWorkerModel(e.target.value)}
              >
                <option value="">默认跟随本机 agy 当前模型配置</option>
                <option value="gemini-4-neon-high">Gemini Neon (High) · gemini-4-neon-high</option>
                <option value="gemini-4-neon-xhigh">Gemini Neon (XHigh) · gemini-4-neon-xhigh</option>
                <option value="gemini-4-carbon-high">Gemini Carbon (High) · gemini-4-carbon-high</option>
                <option value="gemini-4-hydrogen-high">Gemini Hydrogen (High) · gemini-4-hydrogen-high</option>
                <option value="gemini-4-hydrogen-medium">Gemini Hydrogen (Medium) · gemini-4-hydrogen-medium</option>
                <option value="gemini-pro-orchestrator-neon">Orchestrator (Neon) · gemini-pro-orchestrator-neon</option>
                <option value="claude-opus-5-5-high">Claude Opus 5.5 (High) · claude-opus-5-5-high</option>
                <option value="claude-sonnet-5-5-high">Claude Sonnet 5.5 (High) · claude-sonnet-5-5-high</option>
              </select>
            </div>
          )}

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 16,
              alignItems: 'center',
              marginTop: 10,
            }}
          >
            <label className="checkbox-row" style={{ marginTop: 0 }}>
              <input
                type="checkbox"
                checked={executionPace === 'step_by_step'}
                onChange={(e) =>
                  setExecutionPace(e.target.checked ? 'step_by_step' : 'auto_all')
                }
              />
              <span>逐步骤卡点确认 (每完成一步暂停等我确认)</span>
            </label>

            <label className="checkbox-row" style={{ marginTop: 0 }}>
              <input
                type="checkbox"
                checked={useGitWorktree}
                onChange={(e) => setUseGitWorktree(e.target.checked)}
              />
              <span>启用 Git Worktree 分支沙箱隔离</span>
            </label>

            <button type="button" className="text-link-btn" onClick={onOpenSkillsModal}>
              已启用 {skills.filter((s) => s.enabled).length} 项实战 Skills
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Multi-Turn Conversation Stream */}
      <div className="chat-messages-scroll">
        {!mission ? (
          <div className="chat-welcome-stage">
            <h2 className="section-heading">像和首席架构师结对一样，多轮推敲后再让 CLI 动手</h2>
            <p style={{ fontSize: 'var(--text-body)', color: 'var(--text-muted)', marginTop: 0 }}>
              你可以先抛出初步设想、粘贴报错或输入 <code className="mono">@</code>{' '}
              引用代码文件。指挥官会在只读沙箱中勘察仓库、向你追问模糊边界，并在右侧同步维护《动态需求规格书》与《分步作战计划》。
            </p>

            <div className="starter-list">
              {CONVERSATION_STARTERS.map((st) => (
                <button
                  key={st.title}
                  type="button"
                  className="starter-card-btn"
                  onClick={() => {
                    setDialogueMode(st.mode);
                    setInput(st.prompt);
                    textareaRef.current?.focus();
                  }}
                >
                  <div className="starter-card-title">{st.title}</div>
                  <div className="starter-card-desc">{st.prompt}</div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="chat-thread-list">
            {mission.messages.map((msg, msgIdx) => {
              const isLatestCommander = msg.id === latestCommanderMsgId;
              const isLastTurn = msgIdx === mission.messages.length - 1;
              return (
                <article
                  key={msg.id}
                  ref={isLastTurn ? latestMessageRef : undefined}
                  className={`chat-turn chat-turn-${msg.role}`}
                >
                  <div className="chat-turn-meta">
                    <strong>
                      {msg.role === 'user'
                        ? '你 (Developer)'
                        : msg.role === 'commander'
                          ? '指挥官 (Commander)'
                          : 'Harness 系统记录'}
                    </strong>
                    <span>
                      {msg.stepBadge ? `${msg.stepBadge} · ` : ''}
                      {new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
                    </span>
                  </div>

                  {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                    <div className="chat-attached-line mono">
                      引用源码: {msg.attachedFiles.map((f) => `@${f}`).join('  ')}
                    </div>
                  )}

                  <div className="chat-turn-body">
                    {msg.role === 'system' ? (
                      msg.content
                    ) : (
                      <MarkdownRenderer content={msg.content} />
                    )}
                  </div>

                  {(msg.specVersion || msg.planVersion || msg.stepBadge === '本轮全部验收通过') && (
                    <div className="chat-artifact-links">
                      {msg.specVersion && (
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() => onSwitchRightTab('spec')}
                        >
                          查看需求拆解与工程文档 v{msg.specVersion}
                        </button>
                      )}
                      {msg.planVersion && (
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() => onSwitchRightTab('plan')}
                        >
                          查看右侧分步计划 v{msg.planVersion}
                        </button>
                      )}
                      {msg.stepBadge === '本轮全部验收通过' && (
                        <>
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => onSwitchRightTab('spec')}
                          >
                            查阅交付简报与技术文档
                          </button>
                          {mission.worktree?.status === 'active' && (
                            <button
                              type="button"
                              className="text-link-btn"
                              style={{ color: 'var(--state-warn)' }}
                              title={`隔离分支 ${mission.worktree.branchName} 待合入主工作区`}
                              onClick={() => onSwitchRightTab('diff')}
                            >
                              合并隔离分支 →
                            </button>
                          )}
                        </>
                      )}
                      {isLatestCommander &&
                        (mission.status === 'needs_attention' ||
                          mission.status === 'failed') && (
                          <button
                            type="button"
                            className="text-link-btn"
                            style={{ color: 'var(--state-fail)' }}
                            onClick={() => onSwitchRightTab('trace')}
                          >
                            打开问题追溯与黑匣子排障 →
                          </button>
                        )}
                    </div>
                  )}

                  {/* Inline Interactive Decision Questions */}
                  {msg.questions && msg.questions.length > 0 && isLatestCommander && (
                    <div className="chat-questions-box">
                      <div className="chat-questions-heading">
                        待你拍板的关键设计选项（点选后可直接发送，也可在下方输入框自由补充）：
                      </div>
                      {msg.questions.map((q, idx) => {
                        const key = `${msg.id}:${q.id}`;
                        const currentVal =
                          questionPicks[key] ?? q.recommendedAnswer ?? q.options[0] ?? '';
                        return (
                          <div key={q.id} className="chat-question-item">
                            <div className="chat-question-title">
                              {idx + 1}. {q.question}
                            </div>
                            <div className="chat-option-list">
                              {q.options.map((opt) => (
                                <button
                                  key={opt}
                                  type="button"
                                  className={`chat-option-btn${
                                    currentVal === opt ? ' is-picked' : ''
                                  }`}
                                  onClick={() =>
                                    setQuestionPicks((prev) => ({ ...prev, [key]: opt }))
                                  }
                                >
                                  {opt}
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                      <div style={{ display: 'flex', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ padding: '7px 14px', fontSize: 'var(--text-sm)' }}
                          disabled={sending || isBusyThinking}
                          onClick={() => submitInlineQuestions(msg, msg.questions!)}
                        >
                          发送所选决策并继续推演
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={sending || isBusyThinking}
                          onClick={() =>
                            void sendTurn(
                              '其余未尽细节请全部采用你推荐的最佳工程实践，直接收敛输出完整可执行计划。',
                              'plan_now'
                            )
                          }
                        >
                          全部按推荐方案直接定稿计划
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Inline Approval / Next-Step Gate Shortcut */}
                  {isLatestCommander &&
                    (mission.status === 'awaiting_approval' ||
                      mission.status === 'awaiting_step_confirmation') && (
                      <div className="chat-ready-bar">
                        <span>
                          {mission.status === 'awaiting_step_confirmation'
                            ? `单步卡点就绪：确认无误可推进第 ${mission.currentStepIndex + 1} 步，或在下方继续对话修改后续计划。`
                            : `分步计划 v${mission.planVersion} 已就绪：可随时继续多轮对话打磨，满意后点击右侧或此处启动执行。`}
                        </span>
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ padding: '7px 14px', fontSize: 'var(--text-sm)' }}
                          onClick={onApproveAndSwitchToStream}
                        >
                          {mission.status === 'awaiting_step_confirmation'
                            ? `继续执行第 ${mission.currentStepIndex + 1} 步`
                            : '确认方案，调度 CLI 执行'}
                        </button>
                      </div>
                    )}
                </article>
              );
            })}

            {(isBusyThinking || isExecutingWorker) && (
              <div className="chat-live-status">
                <strong>
                  {isBusyThinking
                    ? `指挥官正在研读代码与推演回复${busyElapsedSec > 0 ? ` (${busyElapsedSec}s)` : ''}...`
                    : '企业 CLI 执行器正在运行...'}
                </strong>
                {latestLiveEvent && (
                  <div style={{ marginTop: 4, color: 'var(--text-muted)' }}>
                    最新动态: {latestLiveEvent.title}
                  </div>
                )}
              </div>
            )}

            <div ref={threadEndRef} />
          </div>
        )}
      </div>

      {/* Docked Multi-Turn Chat Composer */}
      <div className="chat-composer">
        {showFilePicker && (
          <div className="file-picker-popover">
            <div className="file-picker-header">
              <input
                className="text-input mono"
                style={{ padding: '6px 10px', fontSize: 'var(--text-sm)' }}
                placeholder="输入文件名过滤工作区源码..."
                value={fileSearchQuery}
                onChange={(e) => setFileSearchQuery(e.target.value)}
                autoFocus
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setShowFilePicker(false)}
              >
                关闭
              </button>
            </div>
            <ul className="file-picker-list">
              {loadingFiles && fileCandidates.length === 0 ? (
                <li style={{ padding: '8px 10px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  正在检索工作区源码...
                </li>
              ) : fileCandidates.length === 0 ? (
                <li style={{ padding: '8px 10px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  未找到匹配文件
                </li>
              ) : (
                fileCandidates.map((f) => (
                  <li key={f}>
                    <button
                      type="button"
                      className="file-picker-item mono"
                      onClick={() => attachFile(f)}
                    >
                      @{f}
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        )}

        <div className="composer-toolbar">
          <div className="segmented-tabs" style={{ marginTop: 0 }}>
            <button
              type="button"
              className={`segmented-tab${dialogueMode === 'grill' ? ' is-selected' : ''}`}
              style={{ padding: '5px 11px' }}
              onClick={() => setDialogueMode('grill')}
              title="指挥官主动向你提问拷问模糊边界与架构取舍"
            >
              深度访谈 (Grill)
            </button>
            <button
              type="button"
              className={`segmented-tab${dialogueMode === 'co_design' ? ' is-selected' : ''}`}
              style={{ padding: '5px 11px' }}
              onClick={() => setDialogueMode('co_design')}
              title="边聊边实时同步更新右侧 Spec 规格书与分步计划"
            >
              多轮共创
            </button>
            <button
              type="button"
              className={`segmented-tab${dialogueMode === 'plan_now' ? ' is-selected' : ''}`}
              style={{ padding: '5px 11px' }}
              onClick={() => setDialogueMode('plan_now')}
              title="对未决细节采用最佳默认方案，直接收敛生成待确认计划"
            >
              收敛定稿
            </button>
          </div>

          <button
            type="button"
            className="text-link-btn mono"
            onClick={() => {
              setFileSearchQuery('');
              setShowFilePicker((v) => !v);
            }}
          >
            @ 引用源码文件
          </button>
        </div>

        {attachedFiles.length > 0 && (
          <div className="attached-files-bar">
            {attachedFiles.map((f) => (
              <button
                key={f}
                type="button"
                className="attached-file-pill mono"
                onClick={() => setAttachedFiles((prev) => prev.filter((x) => x !== f))}
                title="点击移除引用"
              >
                @{f} ×
              </button>
            ))}
          </div>
        )}

        {error && (
          <div style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)', marginBottom: 6 }}>
            {error}
          </div>
        )}

        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            id="commander-chat-input"
            className="composer-textarea"
            value={input}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              !mission
                ? '输入你的研发需求、架构疑问或输入 @ 引用文件开启第 1 轮对话 (Enter 发送，Shift+Enter 换行)...'
                : isExecutingWorker
                  ? '执行器运行中：输入补充意见并点击右侧「暂停并插话」可随时纠偏...'
                  : '继续补充约束、反驳方案、调整某一步骤，或在交付后提出下一轮迭代需求 (Enter 发送)...'
            }
          />
          <button
            type="button"
            className="btn-primary"
            disabled={sending || isBusyThinking || !input.trim()}
            onClick={() => void sendTurn(input, undefined, isExecutingWorker)}
          >
            {isExecutingWorker ? '暂停并插话' : sending || isBusyThinking ? '推演中...' : '发送'}
          </button>
        </div>
      </div>
    </section>
  );
};
