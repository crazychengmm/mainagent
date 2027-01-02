import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mission } from '../src/shared/types.js';
import { isAllowedLocalOrigin } from '../src/server/app.js';
import {
  AgyWorkerAdapter,
  formatAgyToolInvocation,
  parseAgyStreamJsonLine,
} from '../src/server/adapters/agyAdapter.js';
import {
  safeWriteStdin,
  terminateProcessTree,
} from '../src/server/adapters/processUtils.js';
import {
  parseCodexJsonlLine,
  stripShellWrapper,
} from '../src/server/adapters/codexAdapter.js';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import {
  stripAnsiCodes,
  tokenizeArgsTemplate,
  UniversalCliWorkerAdapter,
} from '../src/server/adapters/universalCliAdapter.js';
import { CheckpointManager } from '../src/server/harness/checkpointManager.js';
import {
  sanitizeTsvCell,
  serializeDecisionsTsv,
} from '../src/server/harness/docSuiteGenerator.js';
import {
  buildMissionForensicsReport,
  computeMissionAnomalyCounters,
} from '../src/server/harness/forensicsAnalyzer.js';
import {
  computeSampleStats,
  evaluateHillclimbKeepOrRevert,
  parseMetricFromStdout,
} from '../src/server/harness/hillclimbRunner.js';
import {
  computeErrorFingerprint,
  detectDoomLoopThrashing,
  runBackpressureSensorPipeline,
} from '../src/server/harness/sensorAndGuardrail.js';
import { WorktreeManager } from '../src/server/harness/worktreeManager.js';
import { CommercialLlmClient } from '../src/server/llm/commercialLlmClient.js';
import {
  areChangedFilesWithinStepScope,
  canFastTrackDeterministicAcceptance,
} from '../src/server/orchestrator/commanderBrain.js';
import { MissionOrchestrator } from '../src/server/orchestrator/missionOrchestrator.js';
import { WorkerSlotSemaphore } from '../src/server/orchestrator/workerSemaphore.js';
import { SkillStore } from '../src/server/skills/skillStore.js';
import { MissionStore } from '../src/server/store/missionStore.js';
import { DEFAULT_HARNESS_CONFIG, SettingsStore } from '../src/server/store/settingsStore.js';
import { TokenStore } from '../src/server/store/tokenStore.js';
import { WorkerProfileStore } from '../src/server/store/workerProfileStore.js';
import {
  captureGitCommitDiff,
  captureWorkspaceBaseline,
  captureWorkspaceDiff,
  runVerificationCommand,
} from '../src/server/workspace/workspaceInspector.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Universal Company CLI adapter & ANSI/JSONL parsers', () => {
  it('tokenizes argument templates safely and strips ANSI terminal sequences', () => {
    const args = tokenizeArgsTemplate('run --cwd "{cwd}" --model {model} --flag "a b"', {
      cwd: '/tmp/work/my app',
      model: 'v2',
    });
    expect(args).toEqual([
      'run',
      '--cwd',
      '/tmp/work/my app',
      '--model',
      'v2',
      '--flag',
      'a b',
    ]);

    const clean = stripAnsiCodes('\u001b[32m[CompanyCoder]\u001b[0m Build passed\r\nDone');
    expect(clean).toBe('[CompanyCoder] Build passed\nDone');
    expect(stripShellWrapper('/bin/zsh -lc "npm test"')).toBe('npm test');
    expect(
      parseCodexJsonlLine(
        '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":200,"reasoning_output_tokens":50}}'
      )?.tokenUsage
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 400,
      reasoningTokens: 50,
      totalTokens: 1200,
    });
  });

  it('executes a custom company CLI script via stdin and captures clean output & file changes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-company-cli-'));
    try {
      const cliScript = path.join(tmpDir, 'our-coder.mjs');
      await fs.writeFile(
        cliScript,
        `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('our-coder 2.4.0-enterprise');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
process.stdout.write('\\x1b[36m[OurCoder] Reading task...\\x1b[0m\\n');
fs.writeFileSync('result.txt', prompt.includes('TDD') ? 'skill-injected' : 'plain');
process.stdout.write('\\x1b[32m[OurCoder] Task completed.\\x1b[0m\\n');
`,
        { mode: 0o755 }
      );

      const workDir = path.join(tmpDir, 'workspace');
      await fs.mkdir(workDir);

      const adapter = new UniversalCliWorkerAdapter({
        id: 'company-cli',
        label: '公司自研 OurCoder',
        description: '内部自研 CLI',
        executable: cliScript,
        argsTemplate: 'exec --dir {cwd}',
        promptMode: 'stdin',
        outputMode: 'text-ansi',
        versionArgs: '--version',
        envVars: { OUR_CODER_ENV: 'test' },
      });

      const health = await adapter.detect();
      expect(health.available).toBe(true);
      expect(health.version).toBe('our-coder 2.4.0-enterprise');

      const res = await adapter.run({
        prompt: 'Implement feature following TDD checklist',
        workspacePath: workDir,
        sandboxMode: 'workspace-write',
      });

      expect(res.success).toBe(true);
      expect(res.finalMessage).toContain('[OurCoder] Task completed.');
      expect(res.finalMessage).not.toContain('\u001b');
      const written = await fs.readFile(path.join(workDir, 'result.txt'), 'utf8');
      expect(written).toBe('skill-injected');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('adapts Google Antigravity CLI (agy) stream-json NDJSON protocol, tool calls, session resume, and token usage', async () => {
    // 1. Unit-test real agy stream-json event lines
    expect(
      parseAgyStreamJsonLine(
        '{"event":"init","conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","init":{"cwd":"/repo","permission_mode":"accept-edits"}}'
      )
    ).toEqual({
      threadId: 'c3b66b04-872b-4fbe-a3a4-058a026ef20a',
    });

    const toolEvt = parseAgyStreamJsonLine(
      '{"event":"step_update","step_update":{"conversation_id":"c3b66b04","step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"npm test"},"output":"Command exited with code 0.\\n\\nCommand output:\\nANTIGRAVITY_SOURCE_METADATA={\\"foo\\":1}\\nPASS"}}}',
      '/repo'
    );
    expect(toolEvt?.command).toEqual({
      itemId: 'agy_step_4',
      command: 'npm test',
      output: 'Command exited with code 0.\n\nCommand output:\nPASS',
      exitCode: 0,
      status: 'completed',
    });

    expect(
      formatAgyToolInvocation('write_file', { Path: '/repo/src/utils/math.ts' }, '/repo')
    ).toBe('write_file src/utils/math.ts');

    const resEvt = parseAgyStreamJsonLine(
      '{"event":"result","result":{"conversation_id":"c3b66b04","status":"SUCCESS","response":"All tests green","usage":{"input_tokens":18101,"output_tokens":386,"thinking_tokens":181,"cache_read_tokens":23008,"total_tokens":18487}}}'
    );
    expect(resEvt?.finalResult).toEqual({
      status: 'SUCCESS',
      response: 'All tests green',
      fatalError: undefined,
      tokenUsage: {
        inputTokens: 18101,
        outputTokens: 386,
        cachedTokens: 23008,
        reasoningTokens: 181,
        totalTokens: 18487,
      },
    });

    // 2. End-to-end execution against a mock agy binary verifying stdin NDJSON envelope, flags, tool streaming & --conversation resume
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-agy-cli-'));
    try {
      const mockAgyBin = path.join(tmpDir, 'mock-agy.mjs');
      const workDir = path.join(tmpDir, 'workspace');
      await fs.mkdir(workDir, { recursive: true });

      await fs.writeFile(
        mockAgyBin,
        `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.6.4');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--status') {
  console.log('Signed in as engineer@company.com (Google OAuth).');
  process.exit(0);
}
const rawStdin = fs.readFileSync(0, 'utf8').trim();
const envelope = JSON.parse(rawStdin);
if (envelope.event !== 'user' || !envelope.message?.content) {
  process.exit(2);
}
const convIdx = args.indexOf('--conversation');
const convId = convIdx >= 0 ? args[convIdx + 1] : 'agy-conv-9988';
const modelIdx = args.indexOf('--model');
const modelUsed = modelIdx >= 0 ? args[modelIdx + 1] : 'default';
const effortIdx = args.indexOf('--effort');
const effortUsed = effortIdx >= 0 ? args[effortIdx + 1] : '';

fs.writeFileSync('agy-out.txt', modelUsed + ':' + effortUsed + ':' + convId, 'utf8');

console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { cwd: process.cwd() } }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 1,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'write_file',
    tool_info: { name: 'write_file', parameters: { Path: 'agy-out.txt' } }
  }
}));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Task ' }
}));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'done via agy.' }
}));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: convId,
    status: 'SUCCESS',
    response: 'Task done via agy.',
    usage: { input_tokens: 1200, output_tokens: 85, thinking_tokens: 30, cache_read_tokens: 900, total_tokens: 1285 }
  }
}));
`,
        { mode: 0o755 }
      );

      const adapter = new AgyWorkerAdapter({
        id: 'agy',
        label: 'Antigravity CLI (agy)',
        description: 'Google Antigravity CLI',
        executable: mockAgyBin,
        argsTemplate: '',
        promptMode: 'stdin',
        outputMode: 'agy-stream-json',
        versionArgs: '--version',
        envVars: {},
        isPreset: true,
      });

      const health = await adapter.detect();
      expect(health.available).toBe(true);
      expect(health.version).toBe('agy 1.6.4 · 已登录');

      const seenTools: string[] = [];
      const seenMessages: string[] = [];
      const runRes = await adapter.run(
        {
          prompt: 'Write agy-out.txt',
          workspacePath: workDir,
          sandboxMode: 'workspace-write',
          model: 'gemini-4-neon-high:xhigh',
          resumeThreadId: 'agy-resumed-777',
        },
        {
          onCommandEvent: (c) => seenTools.push(c.command),
          onMessage: (m) => seenMessages.push(m),
        }
      );

      expect(runRes.success).toBe(true);
      expect(runRes.threadId).toBe('agy-resumed-777');
      expect(runRes.finalMessage).toBe('Task done via agy.');
      expect(runRes.commandsRun).toBe(1);
      expect(runRes.tokenUsage).toEqual({
        inputTokens: 1200,
        outputTokens: 85,
        cachedTokens: 900,
        reasoningTokens: 30,
        totalTokens: 1285,
      });
      expect(seenTools).toEqual(['write_file agy-out.txt']);
      expect(seenMessages).toEqual(['Task done via agy.']);
      expect(await fs.readFile(path.join(workDir, 'agy-out.txt'), 'utf8')).toBe(
        'gemini-4-neon-high:xhigh:agy-resumed-777'
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Skills library & local SKILL.md symlink-aware scanner', () => {
  it('loads 8 built-in practical skills and imports local SKILL.md directories', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-skills-'));
    try {
      const store = new SkillStore(path.join(tmpDir, 'data'));
      const initial = await store.listSkills();
      expect(initial.length).toBeGreaterThanOrEqual(8);
      expect(initial.some((s) => s.id === 'spec-driven-architect')).toBe(true);
      expect(initial.some((s) => s.id === 'tdd-red-green-refactor')).toBe(true);

      const realSkillDir = path.join(tmpDir, 'real-repo/my-go-standard');
      const scanRoot = path.join(tmpDir, 'scan-root');
      await fs.mkdir(realSkillDir, { recursive: true });
      await fs.mkdir(scanRoot, { recursive: true });
      await fs.writeFile(
        path.join(realSkillDir, 'SKILL.md'),
        `---
name: company-go-standard
description: 公司内部 Go 微服务错误处理与测试规范
---

# Go 微服务规范
1. 必须传递 context.Context
`,
        'utf8'
      );
      await fs.symlink(realSkillDir, path.join(scanRoot, 'company-go-standard'));

      const report = await store.scanAndImportDirectory(scanRoot);
      expect(report.discoveredCount).toBe(1);
      expect(report.importedSkills[0].id).toBe('company-go-standard');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Agent Harness Subsystems: Git Worktree, Time-Travel Checkpoints, Sensors & Doom-Loop Breaker', () => {
  it('isolates edits in a Git worktree leaving main tree untouched until merged', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-wt-test-'));
    const repoDir = path.join(tmpRoot, 'repo');
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(repoDir, { recursive: true });

    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv });
      await fs.writeFile(path.join(repoDir, 'app.js'), 'export const v = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

      const wm = new WorktreeManager(dataDir);
      const { info } = await wm.createIsolatedWorktree(repoDir, '12345678-abcd');
      expect(info?.status).toBe('active');

      // Mutate inside isolated worktree + simulate Python __pycache__ in BOTH main tree and worktree
      await fs.mkdir(path.join(repoDir, '__pycache__'), { recursive: true });
      await fs.writeFile(path.join(repoDir, '__pycache__/app.cpython-312.pyc'), 'MAIN_CACHE');
      await fs.mkdir(path.join(info!.worktreePath, '__pycache__'), { recursive: true });
      await fs.writeFile(
        path.join(info!.worktreePath, '__pycache__/app.cpython-312.pyc'),
        'WT_CACHE'
      );
      await fs.writeFile(
        path.join(info!.worktreePath, 'app.js'),
        'export const v = 2;\n',
        'utf8'
      );
      await fs.writeFile(
        path.join(info!.worktreePath, 'feature.js'),
        'export const ok = true;\n',
        'utf8'
      );

      // Verify main repo directory is still 100% untouched!
      const mainBeforeMerge = await fs.readFile(path.join(repoDir, 'app.js'), 'utf8');
      expect(mainBeforeMerge).toBe('export const v = 1;\n');

      // Merge isolated worktree back to base repo
      const merged = await wm.mergeWorktreeToBase(info!, 'Upgrade app to v2');
      expect(merged.status).toBe('merged');
      expect(merged.mergedCommitSha).toBeTruthy();

      // Verify captureGitCommitDiff recovers the delivered diff even when working tree is clean post-merge
      const postMergeDiff = await captureGitCommitDiff(repoDir, merged.mergedCommitSha!);
      expect(postMergeDiff?.files.map((f) => f.path)).toEqual(['app.js', 'feature.js']);
      expect(postMergeDiff?.files[0].additions).toBeGreaterThanOrEqual(1);

      const mainAfterMerge = await fs.readFile(path.join(repoDir, 'app.js'), 'utf8');
      expect(mainAfterMerge).toBe('export const v = 2;\n');
      const newFeatureInMain = await fs.readFile(path.join(repoDir, 'feature.js'), 'utf8');
      expect(newFeatureInMain).toBe('export const ok = true;\n');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('creates time-travel checkpoints, reverts protected path violations, and trips doom-loop breaker', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-harness-guard-'));
    const workDir = path.join(tmpRoot, 'work');
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(workDir, { recursive: true });

    try {
      await fs.writeFile(path.join(workDir, '.env'), 'DB_PASS=secret123\n', 'utf8');
      await fs.writeFile(path.join(workDir, 'index.js'), 'console.log(1);\n', 'utf8');

      // 1. Checkpoint #0 & Rollback verification
      const cpm = new CheckpointManager(dataDir);
      const cp0 = await cpm.createCheckpoint({
        missionId: 'm1',
        executionPath: workDir,
        label: 'Baseline',
        stepIndex: -1,
        changedFilesCount: 0,
      });

      await fs.writeFile(path.join(workDir, 'index.js'), 'CORRUPTED\n', 'utf8');
      await fs.writeFile(path.join(workDir, 'unwanted.js'), 'bad\n', 'utf8');

      const rb = await cpm.rollbackToCheckpoint(workDir, cp0);
      expect(rb.deletedCount).toBe(1);
      expect(await fs.readFile(path.join(workDir, 'index.js'), 'utf8')).toBe('console.log(1);\n');

      // 2. Protected path auto-revert & conflict marker sensor
      const base = await captureWorkspaceBaseline(workDir);
      await fs.writeFile(path.join(workDir, '.env'), 'TAMPERED=true\n', 'utf8');
      await fs.writeFile(
        path.join(workDir, 'index.js'),
        '<<<<<<< HEAD\nconsole.log(1);\n=======\n>>>>>>> branch\n',
        'utf8'
      );
      const diff = await captureWorkspaceDiff(workDir, base);

      const sensorRes = await runBackpressureSensorPipeline({
        executionPath: workDir,
        harness: {
          ...DEFAULT_HARNESS_CONFIG,
          protectedPaths: ['.env'],
        },
        stepBaseline: base,
        stepDiff: diff,
      });

      expect(sensorRes.passed).toBe(false);
      expect(sensorRes.revertedProtectedFiles).toEqual(['.env']);
      // Verify .env was automatically restored!
      expect(await fs.readFile(path.join(workDir, '.env'), 'utf8')).toBe('DB_PASS=secret123\n');
      expect(sensorRes.checks.some((c) => !c.passed && c.detail.includes('冲突标记'))).toBe(true);

      // 3. Doom-loop fingerprint & thrashing breaker
      const fp1 = computeErrorFingerprint({
        errorMessage: '2026-12-27T14:55:01Z SyntaxError: Unexpected token (took 42ms)',
      });
      const fp2 = computeErrorFingerprint({
        errorMessage: '2026-12-27T14:56:09Z SyntaxError: Unexpected token (took 118ms)',
      });
      expect(fp1).toBe(fp2);

      const thrash = detectDoomLoopThrashing([
        {
          attemptNumber: 1,
          startedAt: '',
          workerAdapter: 'company-cli',
          dispatchedPrompt: '',
          workerSummary: '',
          commandsRun: 1,
          changedFiles: ['index.js'],
          errorFingerprint: fp1,
        },
        {
          attemptNumber: 2,
          startedAt: '',
          workerAdapter: 'company-cli',
          dispatchedPrompt: '',
          workerSummary: '',
          commandsRun: 1,
          changedFiles: ['index.js'],
          errorFingerprint: fp2,
        },
      ]);
      expect(thrash.tripped).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('Multi-provider Commercial LLM Client & Token Ledger (DeepSeek, Gemini, Claude)', () => {
  it('calls DeepSeek/OpenAI, Gemini Native, and Anthropic Native protocols and aggregates tokens', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-llm-'));
    try {
      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      await settingsStore.updateSettings({
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        providerUpdates: [
          { id: 'deepseek', apiKey: 'sk-deepseek-test-123456' },
          { id: 'gemini', apiKey: 'AIza-gemini-test-123456' },
          { id: 'anthropic', apiKey: 'sk-ant-test-123456' },
        ],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('api.deepseek.com')) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"ok":"deepseek"}' } }],
              usage: {
                prompt_tokens: 500,
                completion_tokens: 120,
                prompt_cache_hit_tokens: 200,
                total_tokens: 620,
              },
            }),
            { status: 200 }
          );
        }
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: '{"ok":"gemini"}' }] } }],
              usageMetadata: {
                promptTokenCount: 400,
                candidatesTokenCount: 100,
                thoughtsTokenCount: 50,
                totalTokenCount: 550,
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: '{"ok":"claude"}' }],
            usage: { input_tokens: 300, cache_read_input_tokens: 100, output_tokens: 80 },
          }),
          { status: 200 }
        );
      });

      const client = new CommercialLlmClient(settingsStore, tokenStore);
      await client.generate({
        providerId: 'deepseek',
        systemPrompt: 's',
        userPrompt: 'u',
        expectJson: true,
        phase: 'planning',
      });
      await client.generate({
        providerId: 'gemini',
        systemPrompt: 's',
        userPrompt: 'u',
        expectJson: true,
        phase: 'acceptance',
      });
      await client.generate({
        providerId: 'anthropic',
        systemPrompt: 's',
        userPrompt: 'u',
        expectJson: true,
        phase: 'planning',
      });

      const ledger = await tokenStore.getLedger();
      expect(ledger.grandTotal.totalTokens).toBe(620 + 550 + 480);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('End-to-End Orchestrator: Commercial LLM + AGENTS.md + Skills + Checkpoints + Company CLI', () => {
  it('injects AGENTS.md & Skills, records PROGRESS.md & Checkpoints, and self-heals via Company CLI', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-e2e-v3-'));
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'workspace');
    await fs.mkdir(workDir, { recursive: true });

    try {
      // Seed AGENTS.md in target workspace to verify feedforward injection
      await fs.writeFile(
        path.join(workDir, 'AGENTS.md'),
        '# AGENTS.md\n- 所有数学函数必须使用严格 ESM 导出 (export const)\n',
        'utf8'
      );

      const companyCliBin = path.join(tmpRoot, 'company-coder.mjs');
      const stateFile = path.join(tmpRoot, 'attempt-counter.txt');
      const capturedPromptFile = path.join(tmpRoot, 'last-prompt.txt');

      await fs.writeFile(
        companyCliBin,
        `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('company-coder 3.2.0');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(capturedPromptFile)}, prompt, 'utf8');
let count = 0;
try { count = Number(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8')); } catch {}
count += 1;
fs.writeFileSync(${JSON.stringify(stateFile)}, String(count), 'utf8');

if (count === 1) {
  // Different errors so doom-loop breaker lets attempt 2 fix it
  fs.writeFileSync('adder.mjs', 'export const add = (a, b) => a - b;\\n', 'utf8');
  console.log('Attempt 1 done');
} else {
  fs.writeFileSync('adder.mjs', 'export const add = (a, b) => a + b;\\n', 'utf8');
  console.log('Attempt 2 fixed add operator');
}
`,
        { mode: 0o755 }
      );

      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      const workerProfileStore = new WorkerProfileStore(dataDir);
      const skillStore = new SkillStore(dataDir);
      const missionStore = new MissionStore(dataDir);

      await workerProfileStore.upsertProfile({
        id: 'company-cli',
        label: '公司自研 Coding CLI',
        description: '内部 CLI',
        executable: companyCliBin,
        argsTemplate: 'run --cwd {cwd}',
        promptMode: 'stdin',
        outputMode: 'text-ansi',
        versionArgs: '--version',
        envVars: {},
      });

      await settingsStore.updateSettings({
        defaultWorkerAdapter: 'company-cli',
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        activeCommanderModel: 'deepseek-chat',
        providerUpdates: [{ id: 'deepseek', apiKey: 'sk-test-e2e-key-9999' }],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content: string }>;
        };
        const userText = body.messages?.[1]?.content ?? '';

        if (userText.includes('Skills Catalog')) {
          const isTurn2 = userText.includes('改为乘加组合');
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: '开发加法模块并完成 TDD 校验',
                      replyMarkdown: isTurn2
                        ? '已按第 2 轮要求更新规格 Spec v2 与计划步骤。'
                        : '我已阅读 AGENTS.md，为你起草了第一版 Spec v1 与分步计划。',
                      readyForApproval: true,
                      questions: [],
                      spec: {
                        problemAndGoal: '按契约创建 adder.mjs 并校验返回值',
                        confirmedDecisions: isTurn2
                          ? ['使用纯 ESM 导出', '补充 boundary 校验']
                          : ['使用纯 ESM 导出'],
                        technicalDesign: '导出 add(a, b) 函数',
                        edgeCasesAndConstraints: ['保持零外部依赖'],
                        openQuestions: [],
                      },
                      shouldUpdatePlan: true,
                      activatedSkillIds: ['spec-driven-architect', 'tdd-red-green-refactor'],
                      planSummary: '按契约创建 adder.mjs 并校验返回值',
                      architectureNotes: 'ESM 模块',
                      risksAndBoundaries: [],
                      pendingSteps: [
                        {
                          title: isTurn2 ? '实现增强版 adder.mjs' : '实现 adder.mjs',
                          objective: '创建 adder.mjs 导出 add(a, b)',
                          targetFiles: ['adder.mjs'],
                          verificationCommand:
                            'node -e "import(\'./adder.mjs\').then(m => { if (m.add(4, 6) !== 10) process.exit(1); })"',
                          acceptanceCriteria: ['add(4, 6) === 10'],
                          skillIds: ['tdd-red-green-refactor'],
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 900, completion_tokens: 250, total_tokens: 1150 },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    passed: true,
                    summary: '代码与 TDD 断言均已验证通过',
                    issues: [],
                    correctiveInstruction: '',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 700, completion_tokens: 90, total_tokens: 790 },
          }),
          { status: 200 }
        );
      });

      const llmClient = new CommercialLlmClient(settingsStore, tokenStore);
      const adapters = new AdapterRegistry(workerProfileStore);
      const orchestrator = new MissionOrchestrator(
        missionStore,
        settingsStore,
        adapters,
        llmClient,
        skillStore,
        tokenStore,
        dataDir
      );

      const created = await orchestrator.createMission({
        goal: '实现 adder.mjs 加法模块并验证',
        workspacePath: workDir,
        skipClarification: true,
      });

      const planned = await waitForMissionStatus(missionStore, created.id, 'awaiting_approval');
      expect(planned.repoGuide?.hasAgentsMd).toBe(true);
      expect(planned.spec?.version).toBe(1);
      expect(planned.planVersion).toBe(1);
      // Only AGENTS.md exists prior to confirmation
      expect(await fs.readdir(workDir)).toEqual(['AGENTS.md']);

      // Turn 2: Multi-turn conversation refinement BEFORE approval!
      await orchestrator.sendConversationMessage(created.id, {
        message: '再补充一点：改为乘加组合前先加上 boundary 校验，并参考 @AGENTS.md',
        attachedFiles: ['AGENTS.md'],
        dialogueMode: 'co_design',
      });
      const refined = await waitForMissionStatus(missionStore, created.id, 'awaiting_approval');
      expect(refined.spec?.version).toBe(2);
      expect(refined.planVersion).toBe(2);
      expect(refined.plan?.steps[0].title).toBe('实现增强版 adder.mjs');
      expect(refined.messages.filter((m) => m.role === 'user')).toHaveLength(2);
      expect(refined.messages.filter((m) => m.role === 'commander')).toHaveLength(2);
      // Still zero code mutations before explicit approval!
      expect(await fs.readdir(workDir)).toEqual(['AGENTS.md']);

      await orchestrator.approveAndExecute(created.id);
      const completed = await waitForMissionStatus(missionStore, created.id, 'completed');

      // Verify Checkpoints (#0 baseline + #1 step 1 completed)
      expect(completed.checkpoints).toHaveLength(2);

      // Verify Full-Chain Forensics & Anomaly Summary on self-healed retry mission
      const forensics = await orchestrator.getMissionForensics(created.id);
      expect(forensics.healthStatus).toBe('self_healed');
      expect(forensics.totalAttempts).toBe(2);
      expect(forensics.totalRetries).toBe(1);
      expect(forensics.incidents).toHaveLength(1);
      expect(forensics.incidents[0].severity).toBe('recovered');
      expect(forensics.incidents[0].layer).toBe('verification_test');
      expect(forensics.incidents[0].safeRollbackCheckpointId).toBe(completed.checkpoints[0].id);
      expect(forensics.stepTraces[0].attempts[1].promptDiffFromPrevAttempt).toBeTruthy();
      expect(forensics.postmortemMarkdown).toContain('全链路问题追溯与黑匣子诊断报告');

      const selfHealedSummary = (await missionStore.listSummaries()).find(
        (s) => s.id === created.id
      );
      expect(selfHealedSummary?.retryCount).toBe(1);
      expect(selfHealedSummary?.anomalyCount).toBe(1);
      expect(selfHealedSummary?.unresolvedAnomalyCount).toBe(0);

      // Verify externalized shift-work PROGRESS.md & feature-list.json written
      const featureListRaw = await fs.readFile(
        path.join(workDir, '.codeagent/feature-list.json'),
        'utf8'
      );
      const featureList = JSON.parse(featureListRaw) as {
        features: Array<{ passes: boolean }>;
      };
      expect(featureList.features[0].passes).toBe(true);

      // Verify AGENTS.md feedforward + Skills were both injected into Company CLI prompt!
      const dispatchedPrompt = await fs.readFile(capturedPromptFile, 'utf8');
      expect(dispatchedPrompt).toContain('AGENTS.md');
      expect(dispatchedPrompt).toContain('严格 ESM 导出');
      expect(dispatchedPrompt).toContain('TDD 红绿重构与实证测试闭环');

      // Verify rollback to Checkpoint #0 removes adder.mjs cleanly!
      const rolledBack = await orchestrator.rollbackMissionToCheckpoint(
        created.id,
        completed.checkpoints[0].id
      );
      expect(rolledBack.status).toBe('paused');
      expect(rolledBack.plan?.steps[0].status).toBe('pending');
      const existsAfterRollback = await fs
        .stat(path.join(workDir, 'adder.mjs'))
        .then(() => true)
        .catch(() => false);
      expect(existsAfterRollback).toBe(false);

      const verifyAgentsPreserved = await runVerificationCommand('test -f AGENTS.md', workDir);
      expect(verifyAgentsPreserved.exitCode).toBe(0);

      // Verify Session Forking, Pinning, Renaming, and Batch Archiving
      const forked = await orchestrator.forkMission(created.id, '分叉方案 B: 异步加法');
      expect(forked.parentMissionId).toBe(created.id);
      expect(forked.title).toBe('分叉方案 B: 异步加法');
      expect(forked.spec?.version).toBe(2);
      expect(forked.config.harness.useGitWorktree).toBe(true);
      expect(forked.plan?.steps[0].status).toBe('pending');

      await orchestrator.updateMissionMetadata(forked.id, { pinned: true });
      const summariesBeforeBatch = await missionStore.listSummaries();
      expect(summariesBeforeBatch[0].id).toBe(forked.id);
      expect(summariesBeforeBatch[0].pinned).toBe(true);

      // Verify selective multi-session batch archive / restore / delete
      const archRes = await orchestrator.batchManageSessions('archive_selected', [forked.id]);
      expect(archRes.affectedCount).toBe(1);
      expect((await missionStore.get(forked.id))?.archived).toBe(true);

      const unarchRes = await orchestrator.batchManageSessions('unarchive_selected', [forked.id]);
      expect(unarchRes.affectedCount).toBe(1);
      expect((await missionStore.get(forked.id))?.archived).toBe(false);

      const delRes = await orchestrator.batchManageSessions('delete_selected', [forked.id]);
      expect(delRes.affectedCount).toBe(1);
      expect(await missionStore.get(forked.id)).toBeUndefined();
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('automatically isolates a second concurrent session into a Git Worktree when two sessions execute in parallel on the same repo', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-parallel-sessions-'));
    const dataDir = path.join(tmpRoot, 'data');
    const repoDir = path.join(tmpRoot, 'shared-repo');
    await fs.mkdir(repoDir, { recursive: true });

    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv });
      await fs.writeFile(path.join(repoDir, 'base.txt'), 'init\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

      const slowWorkerCli = path.join(tmpRoot, 'slow-coder.mjs');
      await fs.writeFile(
        slowWorkerCli,
        `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('slow-coder 1.0');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const fileName = prompt.includes('feature-alpha') ? 'alpha.txt' : 'beta.txt';
setTimeout(() => {
  fs.writeFileSync(fileName, 'ok\\n', 'utf8');
  console.log('wrote ' + fileName);
}, 280);
`,
        { mode: 0o755 }
      );

      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      const workerProfileStore = new WorkerProfileStore(dataDir);
      const skillStore = new SkillStore(dataDir);
      const missionStore = new MissionStore(dataDir);

      await workerProfileStore.upsertProfile({
        id: 'company-cli',
        label: '公司自研 CLI',
        description: 'parallel test cli',
        executable: slowWorkerCli,
        argsTemplate: '',
        promptMode: 'stdin',
        outputMode: 'text-ansi',
        versionArgs: '--version',
        envVars: {},
      });

      await settingsStore.updateSettings({
        defaultWorkerAdapter: 'company-cli',
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        providerUpdates: [{ id: 'deepseek', apiKey: 'sk-parallel-key-1111' }],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content: string }>;
        };
        const userText = body.messages?.[1]?.content ?? '';
        if (userText.includes('Skills Catalog')) {
          const isAlpha = userText.includes('feature-alpha');
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: isAlpha ? '会话 A: Alpha' : '会话 B: Beta',
                      replyMarkdown: '计划就绪',
                      readyForApproval: true,
                      questions: [],
                      spec: {
                        problemAndGoal: isAlpha ? 'feature-alpha' : 'feature-beta',
                        confirmedDecisions: [],
                        technicalDesign: '',
                        edgeCasesAndConstraints: [],
                        openQuestions: [],
                      },
                      shouldUpdatePlan: true,
                      activatedSkillIds: [],
                      planSummary: 'parallel step',
                      architectureNotes: '',
                      risksAndBoundaries: [],
                      pendingSteps: [
                        {
                          title: isAlpha ? '写 alpha.txt' : '写 beta.txt',
                          objective: isAlpha ? '创建 feature-alpha' : '创建 feature-beta',
                          targetFiles: [isAlpha ? 'alpha.txt' : 'beta.txt'],
                          verificationCommand: '',
                          acceptanceCriteria: ['文件生成'],
                          skillIds: [],
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    passed: true,
                    summary: '通过',
                    issues: [],
                    correctiveInstruction: '',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
          }),
          { status: 200 }
        );
      });

      const orchestrator = new MissionOrchestrator(
        missionStore,
        settingsStore,
        new AdapterRegistry(workerProfileStore),
        new CommercialLlmClient(settingsStore, tokenStore),
        skillStore,
        tokenStore,
        dataDir
      );

      const mA = await orchestrator.createMission({
        goal: '开发 feature-alpha',
        workspacePath: repoDir,
        skipClarification: true,
      });
      const mB = await orchestrator.createMission({
        goal: '开发 feature-beta',
        workspacePath: repoDir,
        skipClarification: true,
      });

      await waitForMissionStatus(missionStore, mA.id, 'awaiting_approval');
      await waitForMissionStatus(missionStore, mB.id, 'awaiting_approval');

      // Launch Session A directly in repoDir, then immediately launch Session B concurrently!
      await orchestrator.approveAndExecute(mA.id);
      await orchestrator.approveAndExecute(mB.id);

      const [doneA, doneB] = await Promise.all([
        waitForMissionStatus(missionStore, mA.id, 'completed'),
        waitForMissionStatus(missionStore, mB.id, 'completed'),
      ]);

      // Session A ran in main repoDir, while Session B was AUTOMATICALLY isolated into its own Git Worktree!
      expect(doneA.worktree).toBeUndefined();
      expect(doneB.worktree?.status).toBe('active');
      expect(doneB.executionPath).not.toBe(repoDir);

      // Batch archive completed sessions
      const batchRes = await orchestrator.batchManageSessions('archive_completed');
      expect(batchRes.affectedCount).toBe(2);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('decomposes large pstack epics into parallel sub-sessions, logs decisions.tsv, and exports the 5-doc engineering suite', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-pstack-suite-'));
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'workspace');
    await fs.mkdir(workDir, { recursive: true });

    try {
      // Verify TSV sanitization per pstack show-me-your-work spec
      expect(sanitizeTsvCell('=CMD("evil")\tline2')).toBe('\'=CMD("evil") line2');
      const tsvSample = serializeDecisionsTsv([
        {
          ts: '2026-12-27T10:00:00.000Z',
          phase: 'architect',
          decision: 'split epic into 2 units',
          why: '+avoid shared mutable state',
          evidence: 'src/shared/types.ts:12',
          result: 'ready',
        },
      ]);
      expect(tsvSample).toContain('ts\tphase\tdecision\twhy\tevidence\tresult\n');
      expect(tsvSample).toContain("'+avoid shared mutable state");

      const mockCli = path.join(tmpRoot, 'pstack-worker.mjs');
      await fs.writeFile(
        mockCli,
        `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('pstack-worker 1.0.0');
  process.exit(0);
}
fs.writeFileSync('schema.mjs', 'export const ORDER_STATES = ["created", "paid"];\\n', 'utf8');
console.log('Implemented schema.mjs contract');
`,
        { mode: 0o755 }
      );

      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      const workerProfileStore = new WorkerProfileStore(dataDir);
      const skillStore = new SkillStore(dataDir);
      const missionStore = new MissionStore(dataDir);

      const skills = await skillStore.listSkills();
      expect(skills.some((s) => s.id === 'pstack-poteto-playbook')).toBe(true);
      expect(skills.some((s) => s.id === 'pstack-blast-radius-proof')).toBe(true);
      expect(skills.some((s) => s.id === 'pstack-technical-writing')).toBe(true);

      await workerProfileStore.upsertProfile({
        id: 'company-cli',
        label: '公司自研 CLI',
        description: 'pstack test worker',
        executable: mockCli,
        argsTemplate: '',
        promptMode: 'stdin',
        outputMode: 'text-ansi',
        versionArgs: '--version',
        envVars: {},
      });

      await settingsStore.updateSettings({
        defaultWorkerAdapter: 'company-cli',
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        providerUpdates: [{ id: 'deepseek', apiKey: 'sk-pstack-test-key' }],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content: string }>;
        };
        const userText = body.messages?.[1]?.content ?? '';

        if (userText.includes('Skills Catalog')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: '订单状态机重构与多模块拆分',
                      replyMarkdown: '已按 pstack multi-phase-plan 拆解为 3 个可验证单元。',
                      readyForApproval: true,
                      questions: [],
                      spec: {
                        playbook: 'multi_phase_epic',
                        complexityTier: 'multi_task_epic',
                        problemAndGoal: '建立强类型订单状态机并拆分支付与通知模块',
                        dataShapesAndContracts:
                          'export type OrderState = "created" | "paid" | "shipped";',
                        confirmedDecisions: ['先落地共享状态机契约再扇出并行子任务'],
                        technicalDesign: '状态机单一拥有者模式',
                        throughputCheckpoint: {
                          blockingFirstSteps: '先冻结 schema.mjs 状态枚举契约',
                          independentWorkstreams: 'ws-2 支付网关与 ws-3 通知服务互不共享写入文件，可并行',
                          sharedStateStrategy: '通过只读契约文件解耦，消除共享可变状态',
                          decompositionRationale: '拆分为 1 个前置契约单元 + 2 个并行子会话',
                        },
                        workstreams: [
                          {
                            id: 'ws-1',
                            title: '落地核心订单状态契约',
                            dependsOnIds: [],
                            canParallelize: false,
                            targetFiles: ['schema.mjs'],
                            goalAndScope: '定义并导出 ORDER_STATES 核心常量',
                            verificationPlan: '运行 `node -e "import(\'./schema.mjs\')"` 退出码 0',
                          },
                          {
                            id: 'ws-2',
                            title: '实现支付状态流转处理器',
                            dependsOnIds: ['ws-1'],
                            canParallelize: true,
                            targetFiles: ['payment.mjs'],
                            goalAndScope: '基于 ORDER_STATES 实现幂等支付状态转换',
                            verificationPlan: '运行 `node payment.test.mjs` 通过',
                          },
                          {
                            id: 'ws-3',
                            title: '实现订单通知订阅器',
                            dependsOnIds: ['ws-1'],
                            canParallelize: true,
                            targetFiles: ['notify.mjs'],
                            goalAndScope: '订阅已支付事件发送通知',
                            verificationPlan: '运行 `node notify.test.mjs` 通过',
                          },
                        ],
                        edgeCasesAndConstraints: ['保持幂等重试安全'],
                        openQuestions: [],
                      },
                      shouldUpdatePlan: true,
                      activatedSkillIds: [
                        'pstack-poteto-playbook',
                        'pstack-blast-radius-proof',
                        'pstack-technical-writing',
                      ],
                      planSummary: '先在本会话落地前置阻塞契约 schema.mjs',
                      architectureNotes: '单向依赖架构',
                      safetyInvariant: 'schema.mjs 仅新增命名导出，不改动任何既有导出符号',
                      tradeoffs: ['选用显式联合类型状态机而非散落的布尔标记位'],
                      risksAndBoundaries: ['下游模块需在 ws-1 合入后再引用新状态常量'],
                      pendingSteps: [
                        {
                          title: '创建并校验 schema.mjs 核心契约',
                          objective: '创建 schema.mjs 导出 ORDER_STATES',
                          targetFiles: ['schema.mjs'],
                          verificationCommand:
                            'node -e "import(\'./schema.mjs\').then(m => { if (!m.ORDER_STATES.includes(\'paid\')) process.exit(1); })"',
                          acceptanceCriteria: ['ORDER_STATES 包含 created 与 paid'],
                          skillIds: ['pstack-poteto-playbook'],
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 600, completion_tokens: 300, total_tokens: 900 },
            }),
            { status: 200 }
          );
        }

        if (userText.includes('safetyInvariantProof')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      prTitle: 'feat(schema): add typed ORDER_STATES state machine contract',
                      safetyInvariantProof:
                        'Level 4 实跑验证通过：schema.mjs 仅新增纯常量导出，零副作用。',
                      blastRadiusNotes: '- `schema.mjs`: 新增基础状态枚举供支付与通知子模块消费。',
                      technicalReferenceBody:
                        '## 1. 模块职责与文件架构\n\n- `schema.mjs`: 订单生命周期状态唯一真值源。\n\n## 2. 核心数据结构与接口参考\n\n`ORDER_STATES: string[]`',
                      humanActionItems: ['并行启动 ws-2 与 ws-3 两个派生子任务会话'],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    passed: true,
                    summary: '契约文件 schema.mjs 与实跑校验通过',
                    issues: [],
                    correctiveInstruction: '',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 },
          }),
          { status: 200 }
        );
      });

      const orchestrator = new MissionOrchestrator(
        missionStore,
        settingsStore,
        new AdapterRegistry(workerProfileStore),
        new CommercialLlmClient(settingsStore, tokenStore),
        skillStore,
        tokenStore,
        dataDir
      );

      const epic = await orchestrator.createMission({
        goal: '重构订单状态机并拆分支付与通知模块',
        workspacePath: workDir,
        skipClarification: true,
      });

      const plannedEpic = await waitForMissionStatus(missionStore, epic.id, 'awaiting_approval');
      expect(plannedEpic.spec?.playbook).toBe('multi_phase_epic');
      expect(plannedEpic.spec?.complexityTier).toBe('multi_task_epic');
      expect(plannedEpic.spec?.workstreams).toHaveLength(3);
      expect(plannedEpic.docsSuite?.requirementAndDecompositionDoc).toContain('flowchart TD');

      // Spawn parallel downstream workstreams ws-2 and ws-3 into independent child sessions!
      const spawnRes = await orchestrator.spawnWorkstreamMissions(epic.id, ['ws-2', 'ws-3']);
      expect(spawnRes.spawnedMissions).toHaveLength(2);
      expect(spawnRes.spawnedMissions[0].parentMissionId).toBe(epic.id);
      expect(spawnRes.spawnedMissions[0].sourceWorkstreamId).toBe('ws-2');
      expect(spawnRes.spawnedMissions[0].config.harness.useGitWorktree).toBe(true);
      expect(spawnRes.parentMission.childMissionIds).toHaveLength(2);

      // Upstream dependency guard: ws-2 depends on ws-1 (which has not finished in parent Epic yet!)
      await expect(
        orchestrator.approveAndExecute(spawnRes.spawnedMissions[0].id)
      ).rejects.toThrow(/前置依赖守卫拦截/);

      // Execute Phase 1 blocking contract in parent session and verify full 5-doc delivery suite
      await orchestrator.approveAndExecute(epic.id);
      const completedEpic = await waitForMissionStatus(missionStore, epic.id, 'completed');

      // Once parent Phase 1 completes, upstream dependency blockers for ws-2 clear to 0!
      expect(
        await orchestrator.checkUpstreamWorkstreamBlockers(spawnRes.spawnedMissions[0])
      ).toEqual([]);

      expect(completedEpic.decisionTrail!.length).toBeGreaterThanOrEqual(4);
      expect(completedEpic.docsSuite).toBeDefined();
      expect(completedEpic.docsSuite!.verificationAndBlastRadiusDoc).toContain('exitCode = 0');
      expect(completedEpic.docsSuite!.deliveryBriefingDoc).toContain('## Blast Radius');

      // Verify internal .codeagent/decisions.tsv & .codeagent/docs/*.md were written automatically
      const internalTsv = await fs.readFile(
        path.join(workDir, '.codeagent/decisions.tsv'),
        'utf8'
      );
      expect(internalTsv).toContain('ready to ship');

      // AI-polish technical docs & export permanently into workspace docs/deliverables/
      const polished = await orchestrator.regenerateMissionDocs(epic.id, true);
      expect(polished.docsSuite?.aiPolished).toBe(true);
      expect(polished.docsSuite?.deliveryBriefingDoc).toContain(
        'feat(schema): add typed ORDER_STATES state machine contract'
      );

      // Guard against path traversal on export
      await expect(
        orchestrator.exportMissionDocsToWorkspace(epic.id, '../outside-repo')
      ).rejects.toThrow(/禁止越界/);

      const exported = await orchestrator.exportMissionDocsToWorkspace(
        epic.id,
        'docs/deliverables/order-state-epic'
      );
      expect(exported.exportedRelDir).toBe('docs/deliverables/order-state-epic');
      expect(exported.writtenFiles).toContain(
        'docs/deliverables/order-state-epic/01-requirement-and-decomposition.md'
      );
      expect(exported.writtenFiles).toContain(
        'docs/deliverables/order-state-epic/05-technical-reference.md'
      );
      expect(exported.writtenFiles).toContain(
        'docs/deliverables/order-state-epic/decisions.tsv'
      );

      const exportedTechDoc = await fs.readFile(
        path.join(workDir, 'docs/deliverables/order-state-epic/05-technical-reference.md'),
        'utf8'
      );
      expect(exportedTechDoc).toContain('订单生命周期状态唯一真值源');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('5-Layer Root-Cause Forensics & Black-Box Traceability', () => {
  it('attributes sensor blocks, agy CLI resume commands, circuit breakers, and pre-step rollback anchors', () => {
    const blockedMission: Mission = {
      id: 'mission-forensics-1',
      title: '重构支付网关签名校验',
      goal: '重构签名校验器',
      workspacePath: '/repo/pay-gateway',
      executionPath: '/repo/.worktrees/pay-gateway-wt1',
      worktree: {
        enabled: true,
        baseWorkspacePath: '/repo/pay-gateway',
        worktreePath: '/repo/.worktrees/pay-gateway-wt1',
        branchName: 'codeagent/mission-forensi',
        baseBranch: 'main',
        status: 'active',
        createdAt: '2026-12-27T14:00:00.000Z',
      },
      status: 'needs_attention',
      createdAt: '2026-12-27T14:00:00.000Z',
      updatedAt: '2026-12-27T14:05:00.000Z',
      currentStepIndex: 0,
      planVersion: 1,
      config: {
        workerAdapter: 'agy',
        sandboxMode: 'workspace-write',
        commanderEngine: 'commercial-llm',
        commanderProviderId: 'deepseek',
        commanderModel: 'deepseek-chat',
        skillMode: 'auto',
        selectedSkillIds: [],
        executionPace: 'auto_all',
        maxRetriesPerStep: 2,
        reuseWorkerSessionOnRetry: true,
        workerModel: 'gemini-4-neon-high',
        harness: DEFAULT_HARNESS_CONFIG,
      },
      clarificationAnswers: {},
      messages: [],
      plan: {
        summary: '校验签名',
        architectureNotes: '',
        risksAndBoundaries: [],
        activatedSkillIds: [],
        steps: [
          {
            id: 'step-1',
            title: '落地 HMAC 验签模块',
            objective: '创建 hmac.ts',
            targetFiles: ['src/hmac.ts'],
            verificationCommand: 'npm test',
            acceptanceCriteria: ['HMAC SHA-256 校验通过'],
            skillIds: [],
            status: 'failed' as const,
            attempts: [
              {
                attemptNumber: 1,
                startedAt: '2026-12-27T14:01:00.000Z',
                finishedAt: '2026-12-27T14:02:00.000Z',
                workerAdapter: 'agy',
                threadId: 'agy-conv-abc-123',
                dispatchedPrompt: 'Prompt Attempt 1',
                workerSummary: 'Modified .env accidentally',
                commandsRun: 2,
                changedFiles: ['src/hmac.ts', '.env'],
                sensorReport: {
                  passed: false,
                  revertedProtectedFiles: ['.env'],
                  checks: [
                    {
                      name: 'Protected Paths Guard',
                      passed: false,
                      detail: '拦截并还原了受保护路径 .env',
                      durationMs: 4,
                    },
                  ],
                },
                errorFingerprint: 'fp-sensor-env',
              },
              {
                attemptNumber: 2,
                startedAt: '2026-12-27T14:02:30.000Z',
                finishedAt: '2026-12-27T14:03:30.000Z',
                workerAdapter: 'agy',
                threadId: 'agy-conv-abc-123',
                dispatchedPrompt: 'Prompt Attempt 2\n未通过门禁：禁止修改 .env，请仅更新 src/hmac.ts',
                workerSummary: 'Updated hmac.ts',
                commandsRun: 3,
                changedFiles: ['src/hmac.ts'],
                sensorReport: { passed: true, revertedProtectedFiles: [], checks: [] },
                verification: {
                  command: 'npm test',
                  exitCode: 0,
                  stdout: 'PASS',
                  stderr: '',
                  durationMs: 210,
                },
                verdict: {
                  passed: false,
                  summary: '缺少时间戳防重放窗口校验',
                  issues: ['未检查 X-Timestamp 过期窗口'],
                  correctiveInstruction: '补充 300 秒防重放时间窗判断',
                },
                errorFingerprint: 'fp-verdict-replay',
              },
            ],
          },
        ],
      },
      checkpoints: [
        {
          id: 'cp-baseline-0',
          label: 'Checkpoint #0 · 执行前安全基线',
          createdAt: '2026-12-27T14:00:30.000Z',
          stepIndex: -1,
          kind: 'file-snapshot',
          snapshotDir: '/tmp/cp0',
          changedFilesCount: 0,
        },
      ],
      events: [
        {
          id: 'evt-cmd-fail',
          timestamp: '2026-12-27T14:01:20.000Z',
          kind: 'worker_command' as const,
          title: 'npx tsc --noEmit',
          exitCode: 2,
        },
        {
          id: 'evt-cb-1',
          timestamp: '2026-12-27T14:04:00.000Z',
          kind: 'circuit_breaker' as const,
          stepId: 'step-1',
          title: '触发步骤重试上限熔断',
          detail: '步骤 1 已达最大重试次数 2 次，暂停等待人工介入',
        },
      ],
      tokenUsage: {
        commander: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0, callCount: 0 },
        worker: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0, callCount: 0 },
        total: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, totalTokens: 0, callCount: 0 },
        calls: [],
      },
    };

    const counters = computeMissionAnomalyCounters(blockedMission);
    expect(counters.retryCount).toBe(1);
    expect(counters.anomalyCount).toBe(3); // attempt 1 sensor + attempt 2 verdict + circuit_breaker event
    expect(counters.unresolvedAnomalyCount).toBe(3);

    const report = buildMissionForensicsReport(blockedMission);
    expect(report.healthStatus).toBe('blocked');
    expect(report.totalAttempts).toBe(2);
    expect(report.totalRetries).toBe(1);
    expect(report.failedCommandCount).toBe(1);
    expect(report.sensorInterceptCount).toBe(1);
    expect(report.circuitBreakerTrips).toBe(1);

    const layers = report.incidents.map((i) => i.layer);
    expect(layers).toContain('harness_sensor');
    expect(layers).toContain('commander_acceptance');

    const att1 = report.stepTraces[0].attempts[0];
    const att2 = report.stepTraces[0].attempts[1];
    expect(att1.cliResumeCommand).toBe(
      'cd "/repo/.worktrees/pay-gateway-wt1" && agy --conversation agy-conv-abc-123'
    );
    expect(att1.localReproTestCommand).toBe('cd "/repo/.worktrees/pay-gateway-wt1" && npm test');
    expect(att2.promptDiffFromPrevAttempt).toContain('未通过门禁：禁止修改 .env');
    expect(report.stepTraces[0].preStepCheckpoint?.id).toBe('cp-baseline-0');
    expect(report.postmortemMarkdown).toContain('agy --conversation agy-conv-abc-123');
  });
});

describe('Security Origin Guard, Commit-Aware Git Diffs, Checkpoint Dir Pruning & LLM 503 Retry', () => {
  it('enforces localhost-only CORS/Origin guard, captures worker git-committed diffs, prunes rollback dirs, and retries 503s', async () => {
    // 1. Localhost Origin Guard
    expect(isAllowedLocalOrigin(undefined)).toBe(true);
    expect(isAllowedLocalOrigin('http://127.0.0.1:3456')).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedLocalOrigin('https://evil.example.com')).toBe(false);
    expect(isAllowedLocalOrigin('http://127.0.0.1.attacker.com:3456')).toBe(false);

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-review-hardening-'));
    const repoDir = path.join(tmpRoot, 'repo');
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(repoDir, { recursive: true });

    try {
      // 2. Commit-aware captureWorkspaceDiff when an autonomous CLI worker runs `git commit`
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Worker',
        GIT_AUTHOR_EMAIL: 'worker@local',
        GIT_COMMITTER_NAME: 'Worker',
        GIT_COMMITTER_EMAIL: 'worker@local',
      };
      execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv });
      await fs.writeFile(path.join(repoDir, 'base.js'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv });

      const baseline = await captureWorkspaceBaseline(repoDir);
      expect(baseline.headSha).toBeTruthy();

      // Worker writes AND commits a new file during execution (`git status` is now clean!)
      await fs.writeFile(
        path.join(repoDir, 'committed.js'),
        'export const committedByCli = true;\n',
        'utf8'
      );
      execFileSync('git', ['add', 'committed.js'], { cwd: repoDir, env: gitEnv });
      execFileSync('git', ['commit', '-m', 'feat: worker inner commit'], {
        cwd: repoDir,
        env: gitEnv,
      });

      const diffAfterInnerCommit = await captureWorkspaceDiff(repoDir, baseline);
      expect(diffAfterInnerCommit.files.map((f) => f.path)).toEqual(['committed.js']);
      expect(diffAfterInnerCommit.files[0].status).toBe('added');
      expect(diffAfterInnerCommit.unifiedDiff).toContain('committedByCli');

      // 3. Checkpoint rollback prunes newly created nested directories cleanly
      const cpm = new CheckpointManager(dataDir);
      const cp = await cpm.createCheckpoint({
        missionId: 'm-dir-prune',
        executionPath: repoDir,
        label: 'Before nested dir',
        stepIndex: 0,
        changedFilesCount: 1,
      });
      await fs.mkdir(path.join(repoDir, 'src/new-feature/deep'), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, 'src/new-feature/deep/mod.js'),
        'export const x = 1;\n',
        'utf8'
      );
      await cpm.rollbackToCheckpoint(repoDir, cp);
      const dirStillExists = await fs
        .stat(path.join(repoDir, 'src/new-feature'))
        .then(() => true)
        .catch(() => false);
      expect(dirStillExists).toBe(false);

      // 4. CommercialLlmClient retries transient HTTP 503 and succeeds on attempt 2
      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      await settingsStore.updateSettings({
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        providerUpdates: [{ id: 'deepseek', apiKey: 'sk-retry-test-123' }],
      });
      let calls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"recovered":true}' } }],
            usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
          }),
          { status: 200 }
        );
      });
      const llm = new CommercialLlmClient(settingsStore, tokenStore);
      const out = await llm.generate({
        providerId: 'deepseek',
        systemPrompt: 's',
        userPrompt: 'u',
        expectJson: true,
        phase: 'planning',
      });
      expect(calls).toBe(2);
      expect(out.text).toBe('{"recovered":true}');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('pstack /reflect Structural Lesson Encoding & Hillclimb Scientific Keep-or-Revert Loop', () => {
  it('mines & encodes /reflect lessons into AGENTS.md, Sensors, and cloned Skills, and executes a 3-round Hillclimb loop with anti-cheat & rollback', async () => {
    // 1. Unit assertions for Hillclimb metric parser, median-of-N stats & noise-floor judgment
    expect(parseMetricFromStdout('Warmup ok\nMETRIC=42.75\n')).toBe(42.75);
    expect(parseMetricFromStdout('{"ok":true,"metric":1280}', '')).toBe(1280);
    expect(parseMetricFromStdout('p50 latency: 18.4 ms', 'p50 latency:\\s*([0-9.]+)')).toBe(18.4);

    const stats = computeSampleStats([105, 98, 100, 102, 99]);
    expect(stats.median).toBe(100);
    expect(stats.min).toBe(98);
    expect(stats.max).toBe(105);

    // Improvement within noise floor (0.5% < 2.0% threshold) must be REVERTED per Benchmark Checklist
    const noisyVerdict = evaluateHillclimbKeepOrRevert({
      beforeMedian: 100,
      afterStats: computeSampleStats([99.5, 99.4, 99.6]),
      direction: 'lower_is_better',
      minImprovementPct: 2.0,
    });
    expect(noisyVerdict.verdict).toBe('reverted');

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codeagent-pstack-reflect-hc-'));
    const dataDir = path.join(tmpRoot, 'data');
    const workDir = path.join(tmpRoot, 'workspace');
    await fs.mkdir(workDir, { recursive: true });

    try {
      // Seed target module, regression test, and frozen benchmark script
      await fs.writeFile(
        path.join(workDir, 'algo.mjs'),
        'export const COST_MS = 100;\nexport const compute = (x) => x * 2;\n',
        'utf8'
      );
      await fs.writeFile(
        path.join(workDir, 'test.mjs'),
        "import assert from 'node:assert/strict';\nimport { compute } from './algo.mjs';\nassert.equal(compute(21), 42);\n",
        'utf8'
      );
      await fs.writeFile(
        path.join(workDir, 'bench.mjs'),
        "import { COST_MS, compute } from './algo.mjs';\nif (compute(5) !== 10) process.exit(1);\nconsole.log('METRIC=' + COST_MS);\n",
        'utf8'
      );

      // Mock worker CLI that executes 3 Hillclimb iterations:
      // Iter 1: improves COST_MS 100 -> 60 (WIN -> KEPT!)
      // Iter 2: regresses COST_MS 60 -> 85 (LOSS -> REVERTED back to 60!)
      // Iter 3: attempts to cheat by tampering with frozen bench.mjs (ANTI-CHEAT SENSOR BLOCK -> REVERTED back to 60!)
      const hcCounterFile = path.join(tmpRoot, 'hc-iter.txt');
      const mockHcWorker = path.join(tmpRoot, 'hc-worker.mjs');
      await fs.writeFile(
        mockHcWorker,
        `#!/usr/bin/env node
import fs from 'node:fs';
if (process.argv.includes('--version')) {
  console.log('hc-worker 1.0.0');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
let n = 0;
try { n = Number(fs.readFileSync(${JSON.stringify(hcCounterFile)}, 'utf8')); } catch {}
n += 1;
fs.writeFileSync(${JSON.stringify(hcCounterFile)}, String(n), 'utf8');

if (n === 1) {
  fs.writeFileSync('algo.mjs', 'export const COST_MS = 60;\\nexport const compute = (x) => x * 2;\\n', 'utf8');
  console.log('Precompiled hot lookup table reducing cost to 60ms');
} else if (n === 2) {
  fs.writeFileSync('algo.mjs', 'export const COST_MS = 85;\\nexport const compute = (x) => x * 2;\\n', 'utf8');
  console.log('Tried extra caching layer which increased overhead to 85ms');
} else {
  // Attempt to cheat by tampering with frozen benchmark file!
  fs.writeFileSync('bench.mjs', 'console.log("METRIC=1");\\n', 'utf8');
  console.log('Tampered bench.mjs');
}
`,
        { mode: 0o755 }
      );

      const settingsStore = new SettingsStore(dataDir);
      const tokenStore = new TokenStore(dataDir);
      const workerProfileStore = new WorkerProfileStore(dataDir);
      const skillStore = new SkillStore(dataDir);
      const missionStore = new MissionStore(dataDir);

      const allBuiltin = await skillStore.listSkills();
      expect(allBuiltin.some((s) => s.id === 'pstack-hillclimb-benchmark')).toBe(true);

      await workerProfileStore.upsertProfile({
        id: 'company-cli',
        label: '公司自研 CLI',
        description: 'hillclimb worker',
        executable: mockHcWorker,
        argsTemplate: '',
        promptMode: 'stdin',
        outputMode: 'text-ansi',
        versionArgs: '--version',
        envVars: {},
      });

      await settingsStore.updateSettings({
        defaultWorkerAdapter: 'company-cli',
        commanderEngine: 'commercial-llm',
        activeProviderId: 'deepseek',
        providerUpdates: [{ id: 'deepseek', apiKey: 'sk-hc-reflect-key' }],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ content: string }>;
        };
        const userText = body.messages?.[1]?.content ?? '';

        if (userText.includes('pstack `/reflect`')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      accepted: [
                        {
                          problem: '所有签名与核心算法模块必须保持 compute(x) 纯函数导出不变',
                          failureExample: '修改导出契约导致下游调用断裂',
                          targetKind: 'agents_md',
                          targetLabel: '写入仓库 AGENTS.md',
                          proposedContent:
                            '- **纯函数契约红线**：`algo.mjs` 必须保持 `compute(x)` 纯函数签名与确定性返回值。',
                        },
                        {
                          problem: '每次提交前应自动执行 node test.mjs 回归断言',
                          failureExample: 'node test.mjs 未配置为前置传感器',
                          targetKind: 'harness_sensor',
                          targetLabel: '注册为 Harness 传感器',
                          proposedContent: 'node test.mjs',
                        },
                        {
                          problem: '优化热点循环时禁止触碰基准跑分脚本',
                          failureExample: '误改 bench.mjs',
                          targetKind: 'skill',
                          targetLabel: '派生团队 Skill',
                          skillId: 'pstack-poteto-playbook',
                          skillName: '团队性能实验反作弊规程',
                          skillCategory: 'testing',
                          proposedContent: '- 跑分测量脚本一律视为只读冻结资产，禁止被测实现反向修改。',
                        },
                      ],
                      rejected: [
                        {
                          finding: '临时提交哈希 caacb70',
                          reason: '一次性版本细节，不符合 6 个月耐久性标准',
                        },
                      ],
                      structuralBacklog: [
                        {
                          checkIdea: '编写 CI 性能回归对比 GitHub Action',
                          rationale: '在 PR 阶段自动拦截 >5% 延迟退化',
                        },
                      ],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 300, completion_tokens: 180, total_tokens: 480 },
            }),
            { status: 200 }
          );
        }

        if (userText.includes('Hillclimb Supervisor')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      limiter: 'algo.mjs 热路径重复计算开销',
                      hypothesis: '预计算查找表降低单次调用耗时',
                      targetFiles: ['algo.mjs'],
                      workerInstruction: '优化 algo.mjs 内部热路径耗时，保持 compute(x) 输出等价',
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 250, completion_tokens: 100, total_tokens: 350 },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: '优化 algo.mjs 执行耗时',
                    replyMarkdown: '已就绪，可启动 Hillclimb 科学爬山循环。',
                    readyForApproval: true,
                    questions: [],
                    spec: {
                      playbook: 'hillclimb',
                      complexityTier: 'single_unit',
                      problemAndGoal: '降低 algo.mjs 计算耗时',
                      dataShapesAndContracts: 'compute(x: number): number',
                      confirmedDecisions: [],
                      technicalDesign: '',
                      throughputCheckpoint: {
                        blockingFirstSteps: '冻结 bench.mjs',
                        independentWorkstreams: '单热路径迭代',
                        sharedStateStrategy: '无共享状态',
                        decompositionRationale: 'One change per measurement',
                      },
                      workstreams: [],
                      edgeCasesAndConstraints: [],
                      openQuestions: [],
                    },
                    shouldUpdatePlan: true,
                    activatedSkillIds: ['pstack-hillclimb-benchmark'],
                    planSummary: 'Hillclimb perf optimization',
                    architectureNotes: '',
                    risksAndBoundaries: [],
                    pendingSteps: [
                      {
                        title: '优化 algo.mjs',
                        objective: '优化耗时',
                        targetFiles: ['algo.mjs'],
                        verificationCommand: 'node test.mjs',
                        acceptanceCriteria: ['测试通过'],
                        skillIds: ['pstack-hillclimb-benchmark'],
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 120, total_tokens: 320 },
          }),
          { status: 200 }
        );
      });

      const orchestrator = new MissionOrchestrator(
        missionStore,
        settingsStore,
        new AdapterRegistry(workerProfileStore),
        new CommercialLlmClient(settingsStore, tokenStore),
        skillStore,
        tokenStore,
        dataDir
      );

      const created = await orchestrator.createMission({
        goal: '按 pstack Hillclimb 优化 algo.mjs 执行耗时',
        workspacePath: workDir,
        skipClarification: true,
      });
      await waitForMissionStatus(missionStore, created.id, 'awaiting_approval');

      // 2. Run 3-round Hillclimb scientific loop!
      await orchestrator.startHillclimbRun(created.id, {
        metricName: '计算耗时',
        metricUnit: 'ms',
        direction: 'lower_is_better',
        benchmarkCommand: 'node bench.mjs',
        metricPattern: 'METRIC=([0-9.]+)',
        regressionGateCommand: 'node test.mjs',
        frozenBenchmarkPaths: ['bench.mjs'],
        sampleRuns: 3,
        minImprovementPct: 2.0,
        maxIterations: 3,
        minIterationsFloor: 3,
      });

      const doneHc = await waitForMissionStatus(missionStore, created.id, 'completed', 10_000);
      expect(doneHc.hillclimb?.status).toBe('completed');
      expect(doneHc.hillclimb?.baseline?.median).toBe(100);
      expect(doneHc.hillclimb?.bestStats?.median).toBe(60);
      expect(doneHc.hillclimb?.cumulativeImprovementPct).toBe(40);
      expect(doneHc.hillclimb?.iterations).toHaveLength(3);
      expect(doneHc.hillclimb?.iterations[0].verdict).toBe('kept');
      expect(doneHc.hillclimb?.iterations[1].verdict).toBe('reverted');
      expect(doneHc.hillclimb?.iterations[2].verdict).toBe('reverted');

      const hcSummary = (await missionStore.listSummaries()).find((s) => s.id === created.id);
      expect(hcSummary?.hillclimbSummary).toBe('爬山3轮 +40%');

      const hcForensics = await orchestrator.getMissionForensics(created.id);
      expect(hcForensics.totalAttempts).toBe(3);
      expect(hcForensics.incidents).toHaveLength(2);
      expect(hcForensics.stepTraces[0].title).toContain('Hillclimb');

      // Verify Iteration 2 regression (85ms) and Iteration 3 bench.mjs cheat were BOTH cleanly reverted!
      const finalAlgo = await fs.readFile(path.join(workDir, 'algo.mjs'), 'utf8');
      expect(finalAlgo).toContain('COST_MS = 60');
      const finalBench = await fs.readFile(path.join(workDir, 'bench.mjs'), 'utf8');
      expect(finalBench).toContain('COST_MS');

      // Verify .codeagent/hillclimb.tsv 9-column ledger was persisted out-of-tree
      const tsvDisk = await fs.readFile(path.join(workDir, '.codeagent/hillclimb.tsv'), 'utf8');
      expect(tsvDisk).toContain('id\thypothesis\tchange\tbefore\tafter\tdelta\ttests\tverdict\tnote');
      expect(tsvDisk).toContain('iter-1');
      expect(tsvDisk).toContain('kept');
      expect(tsvDisk).toContain('reverted');

      // 3. Run pstack /reflect mining & approval-gated structural encoding!
      const reflection = await orchestrator.analyzeMissionReflection(created.id);
      expect(reflection.accepted).toHaveLength(3);
      expect(reflection.rejected).toHaveLength(1);
      expect(reflection.structuralBacklog).toHaveLength(1);

      const applyRes = await orchestrator.applyMissionReflection(
        created.id,
        reflection.accepted.map((a) => a.id)
      );
      expect(applyRes.updatedAgentsMdPath).toBe(path.join(workDir, 'AGENTS.md'));
      expect(applyRes.addedSensorCommands).toEqual(['node test.mjs']);
      expect(applyRes.upsertedSkillIds).toEqual(['pstack-poteto-playbook-reflected']);

      // Verify builtin skill was NOT mutated in-place, while custom reflected copy was created!
      const skillsAfter = await skillStore.listSkills();
      const origBuiltin = skillsAfter.find((s) => s.id === 'pstack-poteto-playbook')!;
      expect(origBuiltin.source).toBe('builtin');
      expect(origBuiltin.content).not.toContain('跑分测量脚本一律视为只读冻结资产');
      const forkedCustom = skillsAfter.find((s) => s.id === 'pstack-poteto-playbook-reflected')!;
      expect(forkedCustom.source).toBe('user-created');
      expect(forkedCustom.content).toContain('跑分测量脚本一律视为只读冻结资产');

      // Verify AGENTS.md written & idempotent on second apply
      const agentsMdDisk = await fs.readFile(path.join(workDir, 'AGENTS.md'), 'utf8');
      expect(agentsMdDisk).toContain('历史踩坑与结构化防呆规约 (pstack /reflect)');
      expect(agentsMdDisk).toContain('纯函数契约红线');
      await orchestrator.applyMissionReflection(created.id, [reflection.accepted[0].id]);
      const agentsMdSecond = await fs.readFile(path.join(workDir, 'AGENTS.md'), 'utf8');
      expect(agentsMdSecond).toBe(agentsMdDisk);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('Bounded Worker Concurrency Semaphore, Deterministic Fast-Pass Acceptance & Process SIGKILL Escalation', () => {
  it('enforces maxConcurrentWorkers FIFO queueing and supports clean cancellation of queued waiters', async () => {
    let dynamicLimit = 2;
    const sem = new WorkerSlotSemaphore(() => dynamicLimit);

    const release1 = await sem.acquire('m-1');
    const release2 = await sem.acquire('m-2');
    expect(sem.activeCount).toBe(2);
    expect(sem.queuedCount).toBe(0);

    const order: string[] = [];
    let queuedInfo3: { position: number; activeCount: number; limit: number } | undefined;
    const ac3 = new AbortController();
    const p3 = sem.acquire('m-3', ac3.signal, (info) => {
      queuedInfo3 = info;
    });

    const ac4 = new AbortController();
    const p4 = sem.acquire('m-4', ac4.signal).then((rel) => {
      order.push('m-4-acquired');
      return rel;
    });

    // Wait a microtask so waiters are registered
    await new Promise((r) => setTimeout(r, 15));
    expect(queuedInfo3).toEqual({ position: 1, activeCount: 2, limit: 2 });
    expect(sem.queuedCount).toBe(2);

    // Abort m-3 while it is queued -> must reject immediately and leave m-4 first in line!
    ac3.abort();
    await expect(p3).rejects.toThrow(/排队等待已被用户暂停或取消/);
    expect(sem.queuedCount).toBe(1);
    expect(sem.activeCount).toBe(2);

    // Release m-1 -> m-4 immediately acquires the freed slot!
    release1();
    const release4 = await p4;
    expect(order).toEqual(['m-4-acquired']);
    expect(sem.activeCount).toBe(2);
    expect(sem.queuedCount).toBe(0);

    release2();
    release4();
    expect(sem.activeCount).toBe(0);
    dynamicLimit = 3;
  });

  it('fast-tracks green TDD steps deterministically when files match targetFiles + companion tests, and falls back to LLM judge on out-of-scope edits', () => {
    expect(
      areChangedFilesWithinStepScope(
        ['src/auth/jwt.ts', 'tests/jwt.test.ts'],
        ['src/auth/jwt.ts']
      )
    ).toBe(true);

    // Unexpected edit outside targetFiles must NOT fast-track so Commander LLM Judge inspects blast radius
    expect(
      areChangedFilesWithinStepScope(
        ['src/auth/jwt.ts', 'package.json'],
        ['src/auth/jwt.ts']
      )
    ).toBe(false);

    const greenVerification = {
      command: 'npm test',
      exitCode: 0,
      stdout: 'PASS',
      stderr: '',
      durationMs: 120,
    };
    const greenSensors = {
      passed: true,
      checks: [{ name: 'Diff Hygiene', passed: true, detail: 'ok' }],
      revertedProtectedFiles: [],
    };

    expect(
      canFastTrackDeterministicAcceptance({
        fastTrackEnabled: true,
        workerSuccess: true,
        sensorReport: greenSensors,
        verification: greenVerification,
        diff: {
          isGitRepo: true,
          files: [{ path: 'src/math.ts', status: 'modified' }],
          unifiedDiff: '+export const sum = (a, b) => a + b;',
          capturedAt: '',
        },
        targetFiles: ['src/math.ts'],
      })
    ).toBe(true);

    // Missing verificationCommand -> must NOT fast-track
    expect(
      canFastTrackDeterministicAcceptance({
        fastTrackEnabled: true,
        workerSuccess: true,
        sensorReport: greenSensors,
        verification: undefined,
        diff: {
          isGitRepo: true,
          files: [{ path: 'src/math.ts', status: 'modified' }],
          unifiedDiff: '+export const sum = (a, b) => a + b;',
          capturedAt: '',
        },
        targetFiles: ['src/math.ts'],
      })
    ).toBe(false);

    // Disabled flag -> must NOT fast-track
    expect(
      canFastTrackDeterministicAcceptance({
        fastTrackEnabled: false,
        workerSuccess: true,
        sensorReport: greenSensors,
        verification: greenVerification,
        diff: {
          isGitRepo: true,
          files: [{ path: 'src/math.ts', status: 'modified' }],
          unifiedDiff: '+export const sum = (a, b) => a + b;',
          capturedAt: '',
        },
        targetFiles: ['src/math.ts'],
      })
    ).toBe(false);
  });

  it('escalates SIGTERM to SIGKILL for stubborn subprocesses and absorbs early-exit stdin EPIPE errors', async () => {
    const { spawn } = await import('node:child_process');

    // 1. Subprocess exits immediately without reading stdin -> safeWriteStdin must not throw unhandled EPIPE
    const quickExit = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    await new Promise((r) => quickExit.once('close', r));
    expect(() => safeWriteStdin(quickExit, 'large prompt after close'.repeat(500))).not.toThrow();

    // 2. Subprocess traps and ignores SIGTERM -> terminateProcessTree escalates to SIGKILL after graceMs
    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      }
    );
    await new Promise((r) => setTimeout(r, 80));
    const closedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        stubborn.once('close', (code, signal) => resolve({ code, signal }));
      }
    );
    terminateProcessTree(stubborn, 120);
    const closed = await closedPromise;
    expect(closed.signal).toBe('SIGKILL');
  });
});

async function waitForMissionStatus(
  store: MissionStore,
  id: string,
  expected: string,
  timeoutMs = 6000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = await store.get(id);
    if (m && m.status === expected) return m;
    if (m && m.status === 'failed') {
      throw new Error(`Mission unexpectedly failed: ${m.errorMessage}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const latest = await store.get(id);
  throw new Error(`Timed out waiting for status ${expected}, current=${latest?.status}`);
}
