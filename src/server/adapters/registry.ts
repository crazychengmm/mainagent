import type { AdapterHealth, WorkerAdapterId, WorkerProfile } from '../../shared/types.js';
import type { WorkerProfileStore } from '../store/workerProfileStore.js';
import { AgyWorkerAdapter } from './agyAdapter.js';
import { ClaudeWorkerAdapter } from './claudeAdapter.js';
import { CodexWorkerAdapter } from './codexAdapter.js';
import type { WorkerAdapter } from './types.js';
import { UniversalCliWorkerAdapter } from './universalCliAdapter.js';

export class AdapterRegistry {
  constructor(private readonly profileStore: WorkerProfileStore) {}

  private instantiate(profile: WorkerProfile): WorkerAdapter {
    if (profile.outputMode === 'agy-stream-json') {
      return new AgyWorkerAdapter(profile);
    }
    if (profile.outputMode === 'codex-jsonl') {
      return new CodexWorkerAdapter(profile);
    }
    if (profile.outputMode === 'claude-stream-json') {
      return new ClaudeWorkerAdapter(profile);
    }
    return new UniversalCliWorkerAdapter(profile);
  }

  async get(id: WorkerAdapterId): Promise<WorkerAdapter> {
    const profile = await this.profileStore.getProfile(id);
    if (!profile) {
      const all = await this.profileStore.listProfiles();
      if (all.length > 0) {
        return this.instantiate(all[0]);
      }
      throw new Error(`找不到执行器配置: ${id}`);
    }
    return this.instantiate(profile);
  }

  async detectAll(): Promise<AdapterHealth[]> {
    const profiles = await this.profileStore.listProfiles();
    return Promise.all(profiles.map((p) => this.instantiate(p).detect()));
  }

  async testProfile(profile: WorkerProfile): Promise<AdapterHealth> {
    return this.instantiate(profile).detect();
  }
}
