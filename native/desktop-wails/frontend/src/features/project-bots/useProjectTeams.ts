import { useEffect, useReducer, useRef, useState } from 'react';
import { engineCall } from '../../bridge';

export type TeamMode = 'pipeline' | 'deliberate';

export interface TeamStep {
  id?: string;
  chatId: string;
  name: string;
  modelId?: string;
  role: 'investigator' | 'implementer' | 'reviewer' | 'deliberator';
  round?: number;
  attempts?: number;
  taskId?: string;
  status: string;
  verdict?: 'pass' | 'rework' | '';
  feedback?: string;
  excerpt?: string;
  files?: string[];
  waitingApproval?: string;
}

export interface TeamRun {
  id: string;
  projectId: string;
  goal: string;
  mode?: TeamMode;
  status: string;
  reworkRound?: number;
  maxRework?: number;
  useWorktree?: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeStatus?: 'active' | 'merged' | 'discarded' | '';
  error?: string;
  steps: TeamStep[];
  createdAt?: string;
  updatedAt?: string;
}

export function isActiveTeam(team: TeamRun) {
  return ['investigating', 'implementing', 'reviewing', 'deliberating'].includes(team.status);
}

export function hasWaitingStep(team: TeamRun) {
  return team.steps.some((step) => step.status === 'waiting');
}

// 指挥台可以关闭，Go 继续执行。数据未变化时不触发组件重渲染，避免干扰对话流式性能。
export function useProjectTeams(projectId: string | null, watchTask: (chatId: string, taskId: string) => Promise<void>) {
  const [snapshot, setSnapshot] = useState<{ projectId: string; teams: TeamRun[]; error?: string }>();
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const observed = useRef(new Map<string, string>());
  const digestRef = useRef<{ projectId: string; json: string; error?: string }>({ projectId: '', json: '' });

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    let timer: number | undefined;
    async function refresh(id: string) {
      let nextDelay = 3500;
      try {
        const teams = (await engineCall<TeamRun[]>('bot.team.list', { projectId: id })) || [];
        if (!live) return;
        if (teams.some(isActiveTeam)) nextDelay = 1200;
        const json = JSON.stringify(teams);
        if (digestRef.current.projectId !== id || digestRef.current.json !== json || digestRef.current.error) {
          digestRef.current = { projectId: id, json };
          setSnapshot({ projectId: id, teams });
        }
        const lastStep = new Map<string, TeamStep>();
        for (const team of teams) {
          for (const step of [...team.steps].reverse()) {
            if (step.taskId && step.status !== 'unavailable' && !lastStep.has(step.chatId)) lastStep.set(step.chatId, step);
          }
        }
        for (const step of lastStep.values()) {
          const taskId = step.taskId!;
          const previous = observed.current.get(step.chatId);
          if (previous === taskId) continue;
          observed.current.set(step.chatId, taskId);
          const isLive = ['queued', 'running', 'waiting'].includes(step.status);
          if (isLive || previous) void watchTask(step.chatId, taskId);
        }
      } catch (err) {
        const msg = String(err);
        if (live && (digestRef.current.projectId !== id || digestRef.current.error !== msg)) {
          digestRef.current = { projectId: id, json: digestRef.current.json, error: msg };
          setSnapshot((current) => ({ projectId: id, teams: current?.projectId === id ? current.teams : [], error: msg }));
        }
      } finally {
        if (live) timer = window.setTimeout(() => void refresh(id), nextDelay);
      }
    }
    void refresh(projectId);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [projectId, revision, watchTask]);

  return {
    teams: snapshot?.projectId === projectId ? snapshot.teams : [],
    error: snapshot?.projectId === projectId ? snapshot.error : undefined,
    reload,
  };
}
