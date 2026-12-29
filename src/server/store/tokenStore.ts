import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  GlobalTokenLedger,
  MissionTokenSummary,
  TokenCallRecord,
  TokenUsageBreakdown,
} from '../../shared/types.js';

export function createEmptyTokenBreakdown(): TokenUsageBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    callCount: 0,
  };
}

export function createEmptyMissionTokenSummary(): MissionTokenSummary {
  return {
    commander: createEmptyTokenBreakdown(),
    worker: createEmptyTokenBreakdown(),
    total: createEmptyTokenBreakdown(),
    calls: [],
  };
}

export function addUsageToBreakdown(
  target: TokenUsageBreakdown,
  call: Pick<
    TokenCallRecord,
    'inputTokens' | 'outputTokens' | 'cachedTokens' | 'reasoningTokens' | 'totalTokens'
  >
): TokenUsageBreakdown {
  target.inputTokens += call.inputTokens;
  target.outputTokens += call.outputTokens;
  target.cachedTokens += call.cachedTokens;
  target.reasoningTokens += call.reasoningTokens;
  target.totalTokens += call.totalTokens;
  target.callCount += 1;
  return target;
}

export function accumulateMissionTokenCall(
  summary: MissionTokenSummary,
  record: TokenCallRecord
): MissionTokenSummary {
  if (record.actor === 'commander') {
    addUsageToBreakdown(summary.commander, record);
  } else {
    addUsageToBreakdown(summary.worker, record);
  }
  addUsageToBreakdown(summary.total, record);
  summary.calls.push(record);
  if (summary.calls.length > 200) {
    summary.calls.splice(0, summary.calls.length - 200);
  }
  return summary;
}

export class TokenStore {
  private readonly filePath: string;
  private cached: GlobalTokenLedger | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'token-ledger.json');
  }

  private async ensureLoaded(): Promise<GlobalTokenLedger> {
    if (this.cached) return this.cached;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      this.cached = JSON.parse(raw) as GlobalTokenLedger;
    } catch {
      this.cached = {
        updatedAt: new Date().toISOString(),
        grandTotal: createEmptyTokenBreakdown(),
        byProvider: {},
        recentCalls: [],
      };
    }
    return this.cached;
  }

  async getLedger(): Promise<GlobalTokenLedger> {
    return this.ensureLoaded();
  }

  async recordCall(record: TokenCallRecord): Promise<GlobalTokenLedger> {
    const ledger = await this.ensureLoaded();
    addUsageToBreakdown(ledger.grandTotal, record);

    let provBucket = ledger.byProvider[record.providerId];
    if (!provBucket) {
      provBucket = {
        providerId: record.providerId,
        ...createEmptyTokenBreakdown(),
        models: {},
      };
      ledger.byProvider[record.providerId] = provBucket;
    }
    addUsageToBreakdown(provBucket, record);

    const modelKey = record.model || 'default';
    if (!provBucket.models[modelKey]) {
      provBucket.models[modelKey] = createEmptyTokenBreakdown();
    }
    addUsageToBreakdown(provBucket.models[modelKey], record);

    ledger.recentCalls.unshift(record);
    if (ledger.recentCalls.length > 100) {
      ledger.recentCalls.length = 100;
    }
    ledger.updatedAt = new Date().toISOString();

    await this.persist(ledger);
    return ledger;
  }

  async resetLedger(): Promise<GlobalTokenLedger> {
    this.cached = {
      updatedAt: new Date().toISOString(),
      grandTotal: createEmptyTokenBreakdown(),
      byProvider: {},
      recentCalls: [],
    };
    await this.persist(this.cached);
    return this.cached;
  }

  private async persist(ledger: GlobalTokenLedger): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(ledger, null, 2), 'utf8');
    await fs.rename(tmp, this.filePath);
  }
}
