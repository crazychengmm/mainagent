import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  SkillCategory,
  SkillItem,
  SkillPhase,
  SkillScanReport,
} from '../../shared/types.js';
import { resolveWorkspacePath } from '../workspace/workspaceInspector.js';
import { BUILTIN_SKILLS } from './builtinSkills.js';

export class SkillStore {
  private readonly filePath: string;
  private cached: SkillItem[] | null = null;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'skills.json');
  }

  private async ensureLoaded(): Promise<SkillItem[]> {
    if (this.cached) return this.cached;
    let stored: SkillItem[] = [];
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as SkillItem[];
      if (Array.isArray(parsed)) {
        stored = parsed;
      }
    } catch {
      // No stored skills yet
    }

    const byId = new Map<string, SkillItem>();
    for (const b of BUILTIN_SKILLS) {
      byId.set(b.id, { ...b });
    }
    for (const item of stored) {
      if (byId.has(item.id) && item.source === 'builtin') {
        // Keep latest built-in content while honoring user's enabled toggle
        const latestBuiltin = byId.get(item.id)!;
        byId.set(item.id, {
          ...latestBuiltin,
          enabled: item.enabled,
        });
      } else {
        byId.set(item.id, item);
      }
    }

    this.cached = Array.from(byId.values());
    return this.cached;
  }

  async listSkills(): Promise<SkillItem[]> {
    return this.ensureLoaded();
  }

  async listEnabledSkills(): Promise<SkillItem[]> {
    const all = await this.ensureLoaded();
    return all.filter((s) => s.enabled);
  }

  async getSkillsByIds(ids: string[]): Promise<SkillItem[]> {
    const all = await this.ensureLoaded();
    const idSet = new Set(ids);
    return all.filter((s) => idSet.has(s.id));
  }

  getSuggestedLocalDirs(): Array<{ label: string; path: string; exists: boolean }> {
    const home = os.homedir();
    const candidates = [
      { label: '~/.agents/skills', path: path.join(home, '.agents/skills') },
      { label: '~/.claude/skills', path: path.join(home, '.claude/skills') },
      { label: '~/work/devskill', path: path.join(home, 'work/devskill') },
    ];
    return candidates.map((c) => ({
      ...c,
      exists: fsSync.existsSync(c.path),
    }));
  }

  async upsertSkill(input: {
    id?: string;
    name: string;
    description: string;
    category?: SkillCategory;
    tags?: string[];
    phases?: SkillPhase[];
    content: string;
    enabled?: boolean;
  }): Promise<SkillItem> {
    const list = await this.ensureLoaded();
    const cleanId =
      (input.id || input.name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || `skill-${Date.now()}`;

    const idx = list.findIndex((s) => s.id === cleanId);
    const existing = idx >= 0 ? list[idx] : undefined;

    const item: SkillItem = {
      id: cleanId,
      name: input.name.trim(),
      description: input.description.trim(),
      category: input.category ?? existing?.category ?? 'custom',
      tags: input.tags ?? existing?.tags ?? [],
      phases:
        input.phases && input.phases.length > 0
          ? input.phases
          : existing?.phases ?? ['planning', 'execution', 'acceptance'],
      content: input.content.trim(),
      source: existing?.source ?? 'user-created',
      sourcePath: existing?.sourcePath,
      enabled: input.enabled ?? existing?.enabled ?? true,
      updatedAt: new Date().toISOString(),
    };

    if (idx >= 0) {
      list[idx] = item;
    } else {
      list.push(item);
    }

    await this.persist(list);
    return item;
  }

  async toggleSkill(id: string, enabled: boolean): Promise<SkillItem> {
    const list = await this.ensureLoaded();
    const found = list.find((s) => s.id === id);
    if (!found) {
      throw new Error(`找不到 Skill: ${id}`);
    }
    found.enabled = enabled;
    found.updatedAt = new Date().toISOString();
    await this.persist(list);
    return found;
  }

  async deleteSkill(id: string): Promise<boolean> {
    const list = await this.ensureLoaded();
    const target = list.find((s) => s.id === id);
    if (!target) return false;
    if (target.source === 'builtin') {
      throw new Error('内置核心 Skill 不可物理删除，可直接将其关闭禁用');
    }
    this.cached = list.filter((s) => s.id !== id);
    await this.persist(this.cached);
    return true;
  }

  async scanAndImportDirectory(rawDir: string): Promise<SkillScanReport> {
    const resolvedDir = resolveWorkspacePath(rawDir);
    const stat = await fs.stat(resolvedDir).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`扫描目录不存在或不是文件夹: ${resolvedDir}`);
    }

    const skillMdFiles = await findSkillMdFiles(resolvedDir, 5);
    const list = await this.ensureLoaded();
    const imported: SkillItem[] = [];

    for (const filePath of skillMdFiles) {
      const raw = await fs.readFile(filePath, 'utf8').catch(() => '');
      if (!raw.trim()) continue;

      const parsed = parseSkillMarkdown(raw, filePath);
      const idx = list.findIndex((s) => s.id === parsed.id);
      if (idx >= 0) {
        // Do not overwrite built-in skills with same ID, namespace local copy instead
        if (list[idx].source === 'builtin') {
          parsed.id = `local-${parsed.id}`;
        }
      }
      const targetIdx = list.findIndex((s) => s.id === parsed.id);
      if (targetIdx >= 0) {
        list[targetIdx] = {
          ...parsed,
          enabled: list[targetIdx].enabled,
        };
        imported.push(list[targetIdx]);
      } else {
        list.push(parsed);
        imported.push(parsed);
      }
    }

    await this.persist(list);
    return {
      scannedDir: resolvedDir,
      discoveredCount: imported.length,
      importedSkills: imported,
    };
  }

  private async persist(list: SkillItem[]): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fs.rename(tmp, this.filePath);
  }
}

export function parseSkillMarkdown(rawContent: string, filePath: string): SkillItem {
  const folderName = path.basename(path.dirname(filePath));
  let frontmatter = '';
  let body = rawContent.trim();

  const fmMatch = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    frontmatter = fmMatch[1];
    body = fmMatch[2].trim();
  }

  const meta = parseSimpleYamlFrontmatter(frontmatter);
  const rawName = meta.name || folderName;
  const description =
    meta.description ||
    extractFirstParagraph(body) ||
    `从本地 ${folderName}/SKILL.md 导入的研发技能规程`;

  const id =
    rawName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || folderName.toLowerCase();

  const { category, phases, tags } = classifySkillHeuristically(rawName, description);

  return {
    id,
    name: rawName,
    description: description.slice(0, 280),
    category,
    tags,
    phases,
    content: body.slice(0, 12_000),
    source: 'local-file',
    sourcePath: filePath,
    enabled: true,
    updatedAt: new Date().toISOString(),
  };
}

function parseSimpleYamlFrontmatter(fm: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fm.trim()) return result;

  const lines = fm.split(/\r?\n/);
  let activeKey = '';
  for (const line of lines) {
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      activeKey = kv[1];
      const val = kv[2].trim();
      if (val === '>' || val === '|') {
        result[activeKey] = '';
      } else {
        result[activeKey] = val.replace(/^['"]|['"]$/g, '');
      }
    } else if (activeKey && /^\s+\S/.test(line)) {
      result[activeKey] = `${result[activeKey]} ${line.trim()}`.trim();
    }
  }
  return result;
}

function extractFirstParagraph(md: string): string {
  for (const line of md.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('>') || t.startsWith('```')) continue;
    return t;
  }
  return '';
}

function classifySkillHeuristically(
  name: string,
  desc: string
): { category: SkillCategory; phases: SkillPhase[]; tags: string[] } {
  const text = `${name} ${desc}`.toLowerCase();
  if (/test|tdd|测试|验收/.test(text)) {
    return {
      category: 'testing',
      phases: ['execution', 'acceptance'],
      tags: ['imported', 'testing'],
    };
  }
  if (/review|评审|规范|standard|audit/.test(text)) {
    return {
      category: 'standards',
      phases: ['execution', 'acceptance'],
      tags: ['imported', 'review'],
    };
  }
  if (/plan|analyze|grill|spec|架构|拆任务|需求/.test(text)) {
    return {
      category: 'architecture',
      phases: ['planning', 'execution'],
      tags: ['imported', 'planning'],
    };
  }
  if (/debug|leak|troubleshoot|排障|调试/.test(text)) {
    return {
      category: 'debugging',
      phases: ['execution', 'acceptance'],
      tags: ['imported', 'debugging'],
    };
  }
  if (/frontend|ui|css|a11y|design|界面/.test(text)) {
    return {
      category: 'frontend',
      phases: ['execution', 'acceptance'],
      tags: ['imported', 'frontend'],
    };
  }
  return {
    category: 'custom',
    phases: ['planning', 'execution', 'acceptance'],
    tags: ['imported'],
  };
}

async function findSkillMdFiles(rootDir: string, maxDepth: number): Promise<string[]> {
  const found: string[] = [];
  const visitedRealPaths = new Set<string>();

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || found.length >= 80) return;
    const real = await fs.realpath(dir).catch(() => null);
    if (!real || visitedRealPaths.has(real)) return;
    visitedRealPaths.add(real);

    const directSkill = path.join(dir, 'SKILL.md');
    const directStat = await fs.stat(directSkill).catch(() => null);
    if (directStat?.isFile()) {
      found.push(directSkill);
    }

    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const childPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(childPath, depth + 1);
      } else if (entry.isSymbolicLink()) {
        const st = await fs.stat(childPath).catch(() => null);
        if (st?.isDirectory()) {
          await walk(childPath, depth + 1);
        }
      }
    }
  }

  await walk(rootDir, 0);
  return found;
}
