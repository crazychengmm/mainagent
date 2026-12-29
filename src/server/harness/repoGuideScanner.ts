import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RepoGuideInfo } from '../../shared/types.js';

const GUIDE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md', 'ARCHITECTURE.md', '.cursorrules'];

export async function scanRepositoryGuides(workspacePath: string): Promise<{
  info: RepoGuideInfo;
  feedforwardPromptBlock: string;
}> {
  const foundFiles: RepoGuideInfo['foundFiles'] = [];
  const promptBlocks: string[] = [];

  for (const name of GUIDE_CANDIDATES) {
    const full = path.join(workspacePath, name);
    const st = await fs.stat(full).catch(() => null);
    if (st?.isFile() && st.size <= 64_000) {
      const content = await fs.readFile(full, 'utf8').catch(() => '');
      if (content.trim()) {
        const lines = content.split(/\r?\n/);
        foundFiles.push({
          relativePath: name,
          lineCount: lines.length,
          preview: lines.slice(0, 12).join('\n'),
        });
        // Follow OpenAI ~100-line map progressive disclosure: cap injected section cleanly
        promptBlocks.push(`--- 仓库前馈规约 (${name}) ---\n${lines.slice(0, 130).join('\n')}`);
      }
    }
  }

  // Discover nested subdirectory AGENTS.md (up to 4 packages in monorepos)
  const entries = await fs.readdir(workspacePath, { withFileTypes: true }).catch(() => []);
  let subCount = 0;
  for (const entry of entries) {
    if (subCount >= 4) break;
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    const subAgents = path.join(workspacePath, entry.name, 'AGENTS.md');
    const st = await fs.stat(subAgents).catch(() => null);
    if (st?.isFile() && st.size <= 32_000) {
      const content = await fs.readFile(subAgents, 'utf8').catch(() => '');
      if (content.trim()) {
        subCount += 1;
        const rel = `${entry.name}/AGENTS.md`;
        const lines = content.split(/\r?\n/);
        foundFiles.push({
          relativePath: rel,
          lineCount: lines.length,
          preview: lines.slice(0, 8).join('\n'),
        });
        promptBlocks.push(`--- 子模块规约 (${rel}) ---\n${lines.slice(0, 80).join('\n')}`);
      }
    }
  }

  const detectedSensors = detectWorkspaceSensors(workspacePath);
  const hasAgentsMd = foundFiles.some((f) => f.relativePath === 'AGENTS.md');

  return {
    info: {
      foundFiles,
      hasAgentsMd,
      detectedSensors,
    },
    feedforwardPromptBlock:
      promptBlocks.length > 0
        ? `【Harness 前馈工程地图 (Repository Guides)】\n${promptBlocks.join('\n\n')}`
        : '',
  };
}

export function detectWorkspaceSensors(workspacePath: string): string[] {
  const sensors: string[] = [];

  if (
    fsSync.existsSync(path.join(workspacePath, 'tsconfig.json')) &&
    fsSync.existsSync(path.join(workspacePath, 'node_modules/.bin/tsc'))
  ) {
    sensors.push('npx tsc --noEmit');
  }

  if (fsSync.existsSync(path.join(workspacePath, 'go.mod'))) {
    sensors.push('go vet ./...');
  }

  if (fsSync.existsSync(path.join(workspacePath, 'Cargo.toml'))) {
    sensors.push('cargo check --quiet');
  }

  if (fsSync.existsSync(path.join(workspacePath, 'mvnw'))) {
    sensors.push('./mvnw test-compile -q');
  } else if (fsSync.existsSync(path.join(workspacePath, 'gradlew'))) {
    sensors.push('./gradlew testClasses -q');
  }

  if (
    fsSync.existsSync(path.join(workspacePath, 'pyproject.toml')) ||
    fsSync.existsSync(path.join(workspacePath, 'setup.py'))
  ) {
    sensors.push('python3 -m compileall -q .');
  }

  return sensors;
}

export function buildAgentsMdGenerationPrompt(workspaceContext: string): string {
  return [
    '请基于以下仓库结构与配置快照，遵循 OpenAI Harness Engineering 的「~100 行地图而非百科全书」原则，为该仓库编写一份高信噪比的 `AGENTS.md`（中文或中英双语关键命令）。',
    '必须包含以下精简章节（总行数控制在 45-95 行之间，纯 Markdown 内容，不要包裹在外层 ```markdown 代码块中）：',
    '1. `# AGENTS.md` 与一句话仓库定位',
    '2. `## 核心目录地图 (Repository Map)`：关键目录职责索引',
    '3. `## 构建、类型检查与测试命令 (Commands & Sensors)`：供 Coding Agent 非交互运行的精确命令',
    '4. `## 架构边界与不变量 (Architectural Boundaries)`：修改代码时必须遵守的红线与禁止事项',
    '',
    `仓库快照:\n${workspaceContext}`,
  ].join('\n');
}
