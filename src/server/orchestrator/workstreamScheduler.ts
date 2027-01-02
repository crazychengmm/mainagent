import crypto from 'node:crypto';
import type { Mission, PlanStep } from '../../shared/types.js';
import {
  appendDecisionLog,
  syncMissionDocumentationSuite,
} from '../harness/docSuiteGenerator.js';
import type { MissionStore } from '../store/missionStore.js';
import { createEmptyMissionTokenSummary } from '../store/tokenStore.js';

export async function spawnWorkstreamChildMissions(params: {
  parent: Mission;
  workstreamIds?: string[];
  missionStore: MissionStore;
}): Promise<{ parentMission: Mission; spawnedMissions: Mission[] }> {
  const { parent, workstreamIds, missionStore } = params;
  const workstreams = parent.spec?.workstreams ?? [];
  if (workstreams.length === 0) {
    throw new Error('当前任务尚未包含多子任务拆解单元 (Workstreams)，请先在对话中让指挥官拆解大任务');
  }

  const targets = workstreams.filter((ws) => {
    if (ws.spawnedMissionId) return false;
    if (workstreamIds && workstreamIds.length > 0) {
      return workstreamIds.includes(ws.id);
    }
    return true;
  });

  if (targets.length === 0) {
    throw new Error('所选子任务单元均已派生为独立会话，可在左侧会话栏直接切换查看');
  }

  const spawnedMissions: Mission[] = [];
  if (!Array.isArray(parent.childMissionIds)) {
    parent.childMissionIds = [];
  }

  for (const ws of targets) {
    const now = new Date().toISOString();
    const childId = crypto.randomUUID();
    const extractedCmdMatch = ws.verificationPlan.match(/`([^`]+)`/);
    const verificationCommand = extractedCmdMatch ? extractedCmdMatch[1].trim() : '';

    const depTitles = ws.dependsOnIds
      .map((depId) => workstreams.find((w) => w.id === depId)?.title || depId)
      .filter(Boolean);

    const childStep: PlanStep = {
      id: `step-${crypto.randomUUID().slice(0, 8)}`,
      title: ws.title,
      objective: ws.goalAndScope,
      targetFiles: [...ws.targetFiles],
      verificationCommand,
      acceptanceCriteria: [
        ws.verificationPlan,
        ...(depTitles.length > 0 ? [`确认前置依赖单元已完成: ${depTitles.join(', ')}`] : []),
      ],
      skillIds: parent.plan?.activatedSkillIds ?? ['pstack-poteto-playbook'],
      status: 'pending',
      attempts: [],
    };

    const childMission: Mission = {
      id: childId,
      parentMissionId: parent.id,
      sourceWorkstreamId: ws.id,
      title: `[子任务 ${ws.order}] ${ws.title}`.slice(0, 72),
      goal: ws.goalAndScope,
      workspacePath: parent.workspacePath,
      executionPath: parent.workspacePath,
      status: 'awaiting_approval',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      tags: Array.from(new Set([...(parent.tags ?? []), `epic:${parent.id.slice(0, 6)}`])),
      config: {
        ...parent.config,
        selectedSkillIds: [...parent.config.selectedSkillIds],
        harness: {
          ...parent.config.harness,
          useGitWorktree: ws.canParallelize || parent.config.harness.useGitWorktree,
          customSensorCommands: [...parent.config.harness.customSensorCommands],
          protectedPaths: [...parent.config.harness.protectedPaths],
        },
      },
      messages: [
        {
          id: crypto.randomUUID(),
          role: 'system',
          content: `本会话由母任务「${parent.title}」的子单元 #${ws.order} (${ws.id}) 拆解派生。${
            depTitles.length > 0
              ? `前置依赖单元：${depTitles.join('、')}。`
              : '无前置阻塞，可直接基于主干独立推进。'
          }${
            ws.canParallelize
              ? '已自动开启 Git Worktree 沙箱分支隔离以支持多会话并发执行。'
              : ''
          }`,
          createdAt: now,
        },
        {
          id: crypto.randomUUID(),
          role: 'commander',
          content: `已为你载入子任务 **${ws.title}** 的独立规格与可执行计划：\n- **交付范围**：${ws.goalAndScope}\n- **目标文件**：${
            ws.targetFiles.join(', ') || '按需定位'
          }\n- **独立验收标准**：${ws.verificationPlan}\n\n你可以直接在下方继续多轮细化本子任务，或点击确认立即调度 CLI 执行器落地。`,
          createdAt: now,
          specVersion: 1,
          planVersion: 1,
          readyForApproval: true,
        },
      ],
      spec: {
        version: 1,
        updatedAt: now,
        playbook: parent.spec?.playbook ?? 'feature',
        complexityTier: 'single_unit',
        problemAndGoal: ws.goalAndScope,
        dataShapesAndContracts: parent.spec?.dataShapesAndContracts,
        confirmedDecisions: [
          ...(parent.spec?.confirmedDecisions ?? []),
          `归属母任务「${parent.title}」拆分子单元 ${ws.id} (${ws.title})`,
        ],
        technicalDesign: parent.spec?.technicalDesign || ws.goalAndScope,
        edgeCasesAndConstraints: [...(parent.spec?.edgeCasesAndConstraints ?? [])],
        openQuestions: [],
      },
      plan: {
        version: 1,
        summary: ws.goalAndScope,
        architectureNotes:
          parent.spec?.dataShapesAndContracts || parent.plan?.architectureNotes || '',
        safetyInvariant: parent.plan?.safetyInvariant,
        tradeoffs: parent.plan?.tradeoffs ? [...parent.plan.tradeoffs] : undefined,
        risksAndBoundaries: [...(parent.spec?.edgeCasesAndConstraints ?? [])],
        activatedSkillIds: [...(parent.plan?.activatedSkillIds ?? ['pstack-poteto-playbook'])],
        steps: [childStep],
      },
      planVersion: 1,
      currentStepIndex: 0,
      events: [
        {
          id: crypto.randomUUID(),
          timestamp: now,
          kind: 'plan_ready',
          title: `已从母任务派生子单元会话: ${ws.title}`,
          detail: ws.goalAndScope,
        },
      ],
      decisionTrail: [
        {
          ts: now,
          phase: 'start',
          decision: `从母任务 ${parent.id.slice(0, 8)} 派生独立可验证子单元 ${ws.id}`,
          why: ws.canParallelize
            ? '该子单元文件边界独立，支持独立 Worktree 并行开发与验证'
            : '按 sequence-verifiable-units 原则拆分独立交付闭环',
          evidence: ws.targetFiles.join(', ') || ws.id,
          result: 'ready for execution',
        },
      ],
      tokenUsage: createEmptyMissionTokenSummary(),
      checkpoints: [],
      repoGuide: parent.repoGuide,
    };

    await syncMissionDocumentationSuite(childMission);
    await missionStore.save(childMission);

    ws.spawnedMissionId = childId;
    parent.childMissionIds.push(childId);
    spawnedMissions.push(childMission);

    appendDecisionLog(parent, {
      phase: 'decompose',
      decision: `将子单元 ${ws.id}「${ws.title}」派生为独立会话 ${childId.slice(0, 8)}`,
      why: ws.canParallelize ? '无共享写状态，启用独立会话并行加速' : '拆分独立验证边界控制单次变更规模',
      evidence: `childMission=${childId.slice(0, 8)}`,
      result: 'spawned',
    });
  }

  parent.messages.push({
    id: crypto.randomUUID(),
    role: 'system',
    content: `已按任务拆解拓扑派生 ${spawnedMissions.length} 个独立子任务会话：${spawnedMissions
      .map((m) => `「${m.title}」`)
      .join('、')}。可在左侧多会话栏或顶部「会话调度盘」并行调度执行。`,
    createdAt: new Date().toISOString(),
  });

  await syncMissionDocumentationSuite(parent);
  await missionStore.save(parent);
  await missionStore.appendOrUpdateCommandEvent(parent.id, {
    kind: 'subtask_spawned',
    title: `已拆解派生 ${spawnedMissions.length} 个独立子任务会话`,
    detail: spawnedMissions.map((m) => m.title).join(' · '),
  });

  return { parentMission: parent, spawnedMissions };
}

export async function findUpstreamWorkstreamBlockers(
  mission: Mission,
  missionStore: MissionStore
): Promise<string[]> {
  if (!mission.parentMissionId || !mission.sourceWorkstreamId) {
    return [];
  }
  const parent = await missionStore.get(mission.parentMissionId);
  const workstreams = parent?.spec?.workstreams;
  if (!parent || !workstreams || workstreams.length === 0) {
    return [];
  }
  const myWs = workstreams.find((w) => w.id === mission.sourceWorkstreamId);
  if (!myWs || myWs.dependsOnIds.length === 0) {
    return [];
  }

  const blockers: string[] = [];
  for (const depId of myWs.dependsOnIds) {
    const depWs = workstreams.find((w) => w.id === depId);
    if (!depWs) continue;

    if (depWs.spawnedMissionId) {
      const depChild = await missionStore.get(depWs.spawnedMissionId);
      if (!depChild) continue;
      if (depChild.status !== 'completed') {
        blockers.push(`子单元 ${depWs.id}「${depChild.title}」尚未交付完成`);
      } else if (depChild.worktree?.status === 'active') {
        blockers.push(
          `子单元 ${depWs.id}「${depChild.title}」的隔离分支 (${depChild.worktree.branchName}) 尚未合并回主分支`
        );
      }
    } else {
      if (parent.status !== 'completed') {
        blockers.push(`母会话前置阶段 ${depWs.id}「${depWs.title}」尚未交付完成`);
      } else if (parent.worktree?.status === 'active') {
        blockers.push(
          `母会话「${parent.title}」的隔离分支 (${parent.worktree.branchName}) 尚未合并回主分支`
        );
      }
    }
  }
  return blockers;
}
