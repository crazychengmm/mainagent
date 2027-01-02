/**
 * Bounded async concurrency semaphore for heavy CLI worker executions.
 * Supports aborting queued waiters immediately (e.g. when a user pauses or deletes a queued session)
 * without leaking permits or blocking subsequent sessions.
 */
export class WorkerSlotSemaphore {
  private activeCountValue = 0;
  private readonly waiters: Array<{
    missionId: string;
    grant: () => void;
    cancel: () => void;
  }> = [];

  constructor(private readonly getMaxConcurrency: () => Promise<number> | number) {}

  get activeCount(): number {
    return this.activeCountValue;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async acquire(
    missionId: string,
    signal?: AbortSignal,
    onQueued?: (info: { position: number; activeCount: number; limit: number }) => void
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('执行已在排队前取消');
    }

    const rawLimit = await this.getMaxConcurrency();
    const limit = Math.max(1, Math.min(16, Math.round(rawLimit || 3)));

    if (this.activeCountValue < limit) {
      this.activeCountValue += 1;
      return this.createReleaseHandle();
    }

    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.findIndex((w) => w === entry);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error('排队等待已被用户暂停或取消'));
      };

      const entry = {
        missionId,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          this.activeCountValue += 1;
          resolve(this.createReleaseHandle());
        },
        cancel: onAbort,
      };

      this.waiters.push(entry);
      signal?.addEventListener('abort', onAbort, { once: true });

      onQueued?.({
        position: this.waiters.length,
        activeCount: this.activeCountValue,
        limit,
      });
    });
  }

  cancelQueuedMission(missionId: string): void {
    const matching = this.waiters.filter((w) => w.missionId === missionId);
    for (const w of matching) {
      w.cancel();
    }
  }

  private createReleaseHandle(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCountValue = Math.max(0, this.activeCountValue - 1);
      const next = this.waiters.shift();
      if (next) {
        next.grant();
      }
    };
  }
}
