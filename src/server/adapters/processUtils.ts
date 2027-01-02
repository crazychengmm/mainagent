import type { ChildProcess } from 'node:child_process';

/**
 * Safely writes a prompt payload to child stdin and closes the stream while absorbing EPIPE
 * errors if the subprocess exits early before consuming stdin.
 */
export function safeWriteStdin(child: ChildProcess, payload?: string): void {
  if (!child.stdin) return;
  child.stdin.on('error', () => {
    // Absorb EPIPE/ERR_STREAM_DESTROYED when child exits immediately on invalid flags or auth check
  });
  if (payload !== undefined && payload.length > 0) {
    child.stdin.write(payload);
  }
  child.stdin.end();
}

/**
 * Terminates a detached process group gracefully via SIGTERM and escalates to SIGKILL
 * after graceMs if the child or any grandchild traps SIGTERM and refuses to exit.
 */
export function terminateProcessTree(child: ChildProcess, graceMs = 2500): void {
  const sendSignal = (sig: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {
        // Fallback to direct child signal if not a process group leader
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Already exited
    }
  };

  sendSignal('SIGTERM');

  const escalation = setTimeout(() => {
    sendSignal('SIGKILL');
  }, graceMs);
  escalation.unref?.();
  child.once('close', () => clearTimeout(escalation));
}
