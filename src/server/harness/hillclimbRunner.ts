import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  HillclimbConfig,
  HillclimbDirection,
  HillclimbIterationRecord,
  HillclimbRunState,
  HillclimbSampleStats,
  Mission,
} from '../../shared/types.js';
import { runVerificationCommand } from '../workspace/workspaceInspector.js';
import { sanitizeTsvCell } from './docSuiteGenerator.js';

export const HILLCLIMB_HYPOTHESIS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['limiter', 'hypothesis', 'targetFiles', 'workerInstruction'],
  properties: {
    limiter: { type: 'string' },
    hypothesis: { type: 'string' },
    targetFiles: {
      type: 'array',
      items: { type: 'string' },
    },
    workerInstruction: { type: 'string' },
  },
};

export interface HillclimbHypothesisProposal {
  limiter: string;
  hypothesis: string;
  targetFiles: string[];
  workerInstruction: string;
}

/**
 * Extracts a numeric benchmark metric from stdout using:
 * 1. User-supplied regex (capture group 1 if present, else full match)
 * 2. Explicit `METRIC=<number>` or JSON `"metric": <number>`
 * 3. Trailing numeric value on the last non-empty stdout line
 */
export function parseMetricFromStdout(stdout: string, customPattern?: string): number | null {
  const clean = stdout.trim();
  if (!clean) return null;

  if (customPattern && customPattern.trim()) {
    try {
      const rx = new RegExp(customPattern.trim(), 'm');
      const m = clean.match(rx);
      if (m) {
        const rawNum = m[1] !== undefined ? m[1] : m[0];
        const parsed = Number(String(rawNum).replace(/,/g, ''));
        if (Number.isFinite(parsed)) return parsed;
      }
    } catch {
      // Fall through to standard extractors if user regex is malformed
    }
  }

  const kvMatch =
    clean.match(/METRIC\s*[:=]\s*(-?[0-9]+(?:\.[0-9]+)?)/i) ||
    clean.match(/"metric"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?)/i);
  if (kvMatch) {
    const val = Number(kvMatch[1]);
    if (Number.isFinite(val)) return val;
  }

  const lines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const tailMatch = lines[i].match(/(-?[0-9]+(?:\.[0-9]+)?)(?:\s*[a-zA-Z/%_]+)?\s*$/);
    if (tailMatch) {
      const val = Number(tailMatch[1]);
      if (Number.isFinite(val)) return val;
    }
  }

  return null;
}

export function computeSampleStats(runs: number[]): HillclimbSampleStats {
  if (runs.length === 0) {
    throw new Error('采样结果为空，无法计算基准中位数');
  }
  const sorted = [...runs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianRaw =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const median = Number(medianRaw.toFixed(4));
  const min = Number(sorted[0].toFixed(4));
  const max = Number(sorted[sorted.length - 1].toFixed(4));
  const spreadPct =
    Math.abs(median) > 1e-9 ? Number((((max - min) / Math.abs(median)) * 100).toFixed(2)) : 0;

  return {
    runs: runs.map((n) => Number(n.toFixed(4))),
    median,
    min,
    max,
    spreadPct,
  };
}

/**
 * Evaluates whether `afterStats.median` beats `beforeMedian` beyond the minimum improvement / noise gate.
 * Returns signed `deltaPct` (raw change %) and directional `improvementPct` (+ means better).
 */
export function evaluateHillclimbKeepOrRevert(params: {
  beforeMedian: number;
  afterStats: HillclimbSampleStats;
  direction: HillclimbDirection;
  minImprovementPct: number;
}): {
  deltaPct: number;
  improvementPct: number;
  verdict: 'kept' | 'reverted';
  reason: string;
} {
  const denom = Math.abs(params.beforeMedian) > 1e-9 ? Math.abs(params.beforeMedian) : 1;
  const rawDeltaPct = Number(
    (((params.afterStats.median - params.beforeMedian) / denom) * 100).toFixed(2)
  );
  const improvementPct =
    params.direction === 'lower_is_better' ? -rawDeltaPct : rawDeltaPct;

  if (improvementPct <= 0) {
    return {
      deltaPct: rawDeltaPct,
      improvementPct: Number(improvementPct.toFixed(2)),
      verdict: 'reverted',
      reason: `指标未改善 (${params.beforeMedian} -> ${params.afterStats.median}，变化 ${
        rawDeltaPct >= 0 ? `+${rawDeltaPct}%` : `${rawDeltaPct}%`
      })，已自动回滚至上一最优快照`,
    };
  }

  if (improvementPct < params.minImprovementPct) {
    return {
      deltaPct: rawDeltaPct,
      improvementPct: Number(improvementPct.toFixed(2)),
      verdict: 'reverted',
      reason: `提升幅度 ${improvementPct.toFixed(2)}% 低于最小显著性阈值 ${
        params.minImprovementPct
      }%（采样波动区间 ${params.afterStats.spreadPct}%），按 Benchmark Checklist 判定为噪声并回滚`,
    };
  }

  return {
    deltaPct: rawDeltaPct,
    improvementPct: Number(improvementPct.toFixed(2)),
    verdict: 'kept',
    reason: `指标有效提升 +${improvementPct.toFixed(2)}% (${params.beforeMedian} -> ${
      params.afterStats.median
    })，封存为新最优基线`,
  };
}

export function isHillclimbTargetReached(
  median: number,
  config: HillclimbConfig
): boolean {
  if (config.targetValue === undefined || !Number.isFinite(config.targetValue)) {
    return false;
  }
  return config.direction === 'lower_is_better'
    ? median <= config.targetValue
    : median >= config.targetValue;
}

/**
 * Runs the frozen benchmark command `sampleRuns` times (Median of N),
 * enforcing Benchmark Checklist Question #4 (zero errors) & Question #7 (metric emitted).
 */
export async function runMultiSampleBenchmark(params: {
  executionPath: string;
  config: HillclimbConfig;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  stats?: HillclimbSampleStats;
  errorDetail?: string;
  lastStdout?: string;
}> {
  const sampleCount = Math.max(1, Math.min(9, Math.round(params.config.sampleRuns || 3)));
  const values: number[] = [];
  let lastStdout = '';

  for (let i = 0; i < sampleCount; i++) {
    if (params.signal?.aborted) {
      return { ok: false, errorDetail: '采样已被用户中断' };
    }
    const res = await runVerificationCommand(
      params.config.benchmarkCommand,
      params.executionPath,
      params.signal,
      90_000
    );
    const combinedOut = [res.stdout, res.stderr].filter(Boolean).join('\n');
    lastStdout = combinedOut.slice(0, 2000);

    // Benchmark Checklist Q4: Did it error? Fast rejections/crashes must never count as speedups!
    if (res.exitCode !== 0) {
      return {
        ok: false,
        errorDetail: `第 ${i + 1}/${sampleCount} 次基准运行报错 (exit ${res.exitCode}): ${combinedOut.slice(
          0,
          360
        )}`,
        lastStdout,
      };
    }

    // Benchmark Checklist Q7: Did the measured work actually emit a valid metric?
    const val = parseMetricFromStdout(res.stdout || combinedOut, params.config.metricPattern);
    if (val === null) {
      return {
        ok: false,
        errorDetail: `第 ${i + 1}/${sampleCount} 次基准输出未能匹配到数值指标（正则: ${
          params.config.metricPattern || 'METRIC=<number>'
        }），输出预览: ${combinedOut.slice(0, 240)}`,
        lastStdout,
      };
    }
    values.push(val);
  }

  return {
    ok: true,
    stats: computeSampleStats(values),
    lastStdout,
  };
}

/**
 * Serializes the 9-column pstack hillclimb ledger (`id, hypothesis, change, before, after, delta, tests, verdict, note`)
 * and persists it to `.codeagent/hillclimb.tsv` (gitignored / out of repo tree).
 */
export async function syncHillclimbTsvLedger(
  executionPath: string,
  state: HillclimbRunState
): Promise<string> {
  const header = 'id\thypothesis\tchange\tbefore\tafter\tdelta\ttests\tverdict\tnote';
  const unit = state.config.metricUnit ? ` ${state.config.metricUnit}` : '';

  const rows: string[] = [];
  if (state.baseline) {
    rows.push(
      [
        '0-baseline',
        'frozen baseline measurement',
        '-',
        '-',
        `${state.baseline.median}${unit} [${state.baseline.min}..${state.baseline.max}]`,
        '0%',
        'PASS',
        'kept',
        `median of ${state.baseline.runs.length} runs (spread ${state.baseline.spreadPct}%)`,
      ]
        .map(sanitizeTsvCell)
        .join('\t')
    );
  }

  for (const it of state.iterations) {
    rows.push(
      [
        `iter-${it.iteration}`,
        `[${it.limiter}] ${it.hypothesis}`,
        it.changeSummary || it.changedFiles.join(', ') || '(no diff)',
        `${it.beforeMedian}${unit}`,
        it.afterStats
          ? `${it.afterStats.median}${unit} [${it.afterStats.min}..${it.afterStats.max}]`
          : 'ERR',
        it.deltaPct !== undefined
          ? `${it.deltaPct >= 0 ? '+' : ''}${it.deltaPct}%`
          : 'n/a',
        it.testsPassed ? 'PASS' : 'FAIL',
        it.verdict,
        it.verdictReason,
      ]
        .map(sanitizeTsvCell)
        .join('\t')
    );
  }

  const tsv = `${[header, ...rows].join('\n')}\n`;
  state.tsvLedger = tsv;

  const dir = path.join(executionPath, '.codeagent');
  await fs.mkdir(dir, { recursive: true }).catch(() => undefined);
  await fs.writeFile(path.join(dir, 'hillclimb.tsv'), tsv, 'utf8').catch(() => undefined);

  return tsv;
}

export function buildHillclimbHypothesisPrompt(params: {
  mission: Mission;
  state: HillclimbRunState;
  iteration: number;
  workspaceContext: string;
  candidateSnippets: Array<{ path: string; snippet: string }>;
}): string {
  const { state, iteration, workspaceContext, candidateSnippets } = params;
  const cfg = state.config;
  const unit = cfg.metricUnit || '';

  return [
    `你是 pstack 科学爬山实验指挥官 (Hillclimb Supervisor)，正在主导第 ${iteration}/${cfg.maxIterations} 轮单指标优化实验。`,
    '核心纪律 (One Change, One Measurement, Keep or Revert)：',
    '1. 每轮只允许提出【1 个具体、有架构与源码依据的瓶颈改进假设 (Hypothesis)】，绝不允许泛泛猜测或一次堆叠多处不相关改动。',
    '2. 仔细阅读下方 `.codeagent/hillclimb.tsv` 历史实验账本：对于此前已被 `reverted` 的失败假设，严禁重复相同无效思路，必须分析其瓶颈 (Limiter) 并转向新的有效机制（如减少冗余循环/拷贝、预编译正则/索引查找、批处理 I/O、消除不必要分配、算法复杂度降维）。',
    `3. **反作弊红线**：严禁修改或触碰冻结的跑分基准文件 [${
      cfg.frozenBenchmarkPaths.join(', ') || '(跑分脚本)'
    }] 或削弱回归测试断言！所有现有测试 (${cfg.regressionGateCommand || '回归门禁'}) 必须 100% 保持通过。`,
    '',
    `=== 冻结基准与当前最优水位 ===`,
    `- 目标指标: ${cfg.metricName} (${unit || '数值'}) · 优化方向: ${
      cfg.direction === 'lower_is_better' ? '越小越好 (Lower is better)' : '越大越好 (Higher is better)'
    }`,
    `- 基准测量命令: \`${cfg.benchmarkCommand}\` (每轮采样 ${cfg.sampleRuns} 次取中位数，最小显著提升阈值 ${cfg.minImprovementPct}%)`,
    `- 初始基线 (Baseline): ${state.baseline?.median ?? 'n/a'} ${unit} (波动 ${state.baseline?.spreadPct ?? 0}%)`,
    `- 当前最优 (Current Best): ${state.bestStats?.median ?? state.baseline?.median ?? 'n/a'} ${unit} (累计净提升 +${state.cumulativeImprovementPct}%)`,
    cfg.targetValue !== undefined ? `- 目标阈值: ${cfg.targetValue} ${unit}` : '',
    '',
    `=== 历史实验账本 (.codeagent/hillclimb.tsv) ===\n${state.tsvLedger || '(首轮实验)'}`,
    '',
    `=== 工作区结构概览 ===\n${workspaceContext}`,
    candidateSnippets.length > 0
      ? `=== 待优化源码真实片段 ===\n${candidateSnippets
          .map((f) => `--- FILE: ${f.path} ---\n${f.snippet}`)
          .join('\n\n')}`
      : '',
    '',
    '请输出符合 JSON Schema 的纯 JSON 对象：',
    '- `limiter`: 当前制约该指标继续提升的具体代码瓶颈点（精确到函数/数据结构/操作）。',
    '- `hypothesis`: 本轮单一科学假设（写明“修改什么机制 -> 为什么能改善该瓶颈”）。',
    '- `targetFiles`: 允许本轮 CLI 执行器修改的目标源码相对路径列表（绝不包含冻结基准脚本）。',
    '- `workerInstruction`: 下发给底层 CLI 执行器的明确、紧凑的单步代码改造指令。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function buildHillclimbWorkerPrompt(params: {
  config: HillclimbConfig;
  iteration: number;
  proposal: HillclimbHypothesisProposal;
}): string {
  const { config, iteration, proposal } = params;
  return [
    `# pstack Hillclimb 第 ${iteration}/${config.maxIterations} 轮单假设实验任务`,
    '',
    `- **优化指标**: ${config.metricName} (${
      config.direction === 'lower_is_better' ? '越小越优' : '越大越优'
    })`,
    `- **定位瓶颈 (Limiter)**: ${proposal.limiter}`,
    `- **本轮单一科学假设**: ${proposal.hypothesis}`,
    `- **允许修改的目标文件**: ${proposal.targetFiles.join(', ') || '核心业务实现源码'}`,
    config.frozenBenchmarkPaths.length > 0
      ? `- **严禁触碰的冻结跑分与测试文件 (触碰将立即被传感器还原并判负)**: ${config.frozenBenchmarkPaths.join(
          ', '
        )}`
      : '',
    '',
    '## 具体实施要求',
    proposal.workerInstruction,
    '',
    config.regressionGateCommand
      ? `修改完成后请先自行运行回归测试确保功能零破坏: \`${config.regressionGateCommand}\``
      : '修改完成后请确保原有导出签名与业务语义完全等价。',
    '请保持改动最小化、专注验证本轮单一假设，完成后用两句话简述所改机制。',
  ]
    .filter(Boolean)
    .join('\n');
}
