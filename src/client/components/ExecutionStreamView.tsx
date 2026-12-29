import React, { useEffect, useRef, useState } from 'react';
import type { Mission } from '../../shared/types';
import { api } from '../api';

interface ExecutionStreamViewProps {
  mission: Mission;
  onMissionUpdated: (mission: Mission) => void;
}

export const ExecutionStreamView: React.FC<ExecutionStreamViewProps> = ({
  mission,
  onMissionUpdated,
}) => {
  const [guidance, setGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [autoFollow, setAutoFollow] = useState(true);
  const [expandedEventIds, setExpandedEventIds] = useState<Record<string, boolean>>({});
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // Scroll to the latest output when opening the Execution Terminal tab or when new events stream in
  useEffect(() => {
    if (autoFollow && mission.events.length > 0) {
      bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [mission.id]);

  useEffect(() => {
    if (autoFollow && (mission.status === 'executing' || mission.status === 'drafting_plan')) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [mission.events.length, mission.status, autoFollow]);

  const handleIntervene = async (action: 'retry' | 'skip') => {
    setBusy(true);
    setError('');
    try {
      const res = await api.interveneStep(mission.id, action, guidance);
      setGuidance('');
      onMissionUpdated(res.mission);
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const activeStep = mission.plan?.steps[mission.currentStepIndex];

  return (
    <div>
      {(mission.status === 'needs_attention' || mission.status === 'paused') && activeStep && (
        <div className="action-banner is-warn" style={{ alignItems: 'flex-start' }}>
          <div style={{ flex: 1 }}>
            <h2 style={{ margin: '0 0 6px', fontSize: 'var(--text-heading)' }}>
              人工指挥介入: 步骤 {mission.currentStepIndex + 1}「{activeStep.title}」
            </h2>
            <p
              style={{
                margin: '0 0 12px',
                fontSize: 'var(--text-body)',
                color: 'var(--text-muted)',
              }}
            >
              补充一条针对性修复提示后重新调度执行器，或前往「Harness 护栏与检查点」回滚至历史快照。
            </p>
            <div className="input-row">
              <input
                className="text-input"
                value={guidance}
                onChange={(e) => setGuidance(e.target.value)}
                placeholder="可选：告诉执行器具体修复方向或环境注意事项..."
              />
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => void handleIntervene('retry')}
              >
                重试当前步骤
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void handleIntervene('skip')}
              >
                跳过此步
              </button>
            </div>
            {error && (
              <p style={{ color: 'var(--state-fail)', fontSize: 'var(--text-sm)', marginTop: 8 }}>
                {error}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="stream-sticky-bar">
        <h2 className="section-heading" style={{ marginBottom: 0 }}>
          实时执行与传感器终端 ({mission.events.length} 条记录)
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <label className="checkbox-row" style={{ marginTop: 0 }}>
            <input
              type="checkbox"
              checked={autoFollow}
              onChange={(e) => setAutoFollow(e.target.checked)}
            />
            <span>自动跟随最新输出</span>
          </label>
          {mission.events.length > 6 && (
            <button
              type="button"
              className="text-link-btn"
              onClick={() => bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })}
            >
              跳至底部 ↓
            </button>
          )}
        </div>
      </div>

      {mission.events.length === 0 ? (
        <p style={{ color: 'var(--text-muted)', fontSize: 'var(--text-body)' }}>
          暂无执行记录。
        </p>
      ) : (
        <div className="event-feed">
          {mission.events.map((evt) => {
            const isCmd = evt.kind === 'worker_command' || evt.kind === 'verification_result';
            const timeLabel = formatTime(evt.timestamp);

            return (
              <div key={evt.id} className="event-item">
                <div className="event-header">
                  <div className="event-title">
                    {evt.kind === 'acceptance_verdict' && (
                      <span
                        className={`status-text ${evt.passed ? 'is-pass' : 'is-fail'}`}
                        style={{ marginRight: 8 }}
                      >
                        {evt.passed ? '[验收通过]' : '[打回修复]'}
                      </span>
                    )}
                    {evt.kind === 'sensor_report' && (
                      <span
                        className={`status-text ${evt.passed ? 'is-pass' : 'is-fail'}`}
                        style={{ marginRight: 8 }}
                      >
                        {evt.passed ? '[传感器通过]' : '[传感器拦截]'}
                      </span>
                    )}
                    {evt.kind === 'checkpoint_saved' && (
                      <span className="status-text is-active" style={{ marginRight: 8 }}>
                        [检查点]
                      </span>
                    )}
                    {evt.kind === 'circuit_breaker' && (
                      <span className="status-text is-warn" style={{ marginRight: 8 }}>
                        [熔断保护]
                      </span>
                    )}
                    {evt.kind === 'error' && (
                      <span className="status-text is-fail" style={{ marginRight: 8 }}>
                        [异常]
                      </span>
                    )}
                    {isCmd ? (
                      <span>
                        {evt.kind === 'verification_result' ? '执行验收校验命令' : '执行终端动作'}
                      </span>
                    ) : (
                      evt.title
                    )}
                  </div>
                  <span className="event-time">{timeLabel}</span>
                </div>

                {!isCmd && evt.detail && <p className="event-detail">{evt.detail}</p>}

                {isCmd && (
                  <div className="terminal-block">
                    <div className="terminal-bar">
                      <span className="terminal-cmd">$ {evt.command || evt.title}</span>
                      <span
                        className={`terminal-exit ${
                          evt.exitCode === 0
                            ? 'is-ok'
                            : evt.exitCode !== null && evt.exitCode !== undefined
                              ? 'is-err'
                              : ''
                        }`}
                      >
                        {evt.commandStatus === 'in_progress'
                          ? '运行中...'
                          : evt.exitCode !== null && evt.exitCode !== undefined
                            ? `exit ${evt.exitCode}`
                            : '已完成'}
                      </span>
                    </div>
                    {evt.output && (() => {
                      const lines = evt.output.split('\n');
                      const isLong = lines.length > 26;
                      const isExpanded = Boolean(expandedEventIds[evt.id]);
                      const shownOutput =
                        isLong && !isExpanded
                          ? `${lines.slice(0, 12).join('\n')}\n... [中间省略 ${lines.length - 20} 行] ...\n${lines.slice(-8).join('\n')}`
                          : evt.output;
                      return (
                        <>
                          <pre className="terminal-output">{shownOutput}</pre>
                          {isLong && (
                            <div className="terminal-expand-bar">
                              <button
                                type="button"
                                className="terminal-expand-btn"
                                onClick={() =>
                                  setExpandedEventIds((prev) => ({
                                    ...prev,
                                    [evt.id]: !isExpanded,
                                  }))
                                }
                              >
                                {isExpanded
                                  ? '收起长输出'
                                  : `展开完整输出 (共 ${lines.length} 行)`}
                              </button>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>
      )}
    </div>
  );
};

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}
