import { useEffect, useReducer, useRef, useState } from 'react';
import { engineCall } from '../../bridge';

export interface TeamStep {
  chatId: string;
  name: string;
  role: 'investigator' | 'implementer' | 'reviewer';
  taskId?: string;
  status: string;
}

export interface TeamRun {
  id: string;
  projectId: string;
  goal: string;
  status: string;
  error?: string;
  steps: TeamStep[];
}

export function isActiveTeam(team: TeamRun) {
  return ['investigating', 'implementing', 'reviewing'].includes(team.status);
}

// 指挥台可以关闭，Go 继续执行。打开参战 Bot 时自动接回其最新任务。
export function useProjectTeams(projectId: string | null, watchTask: (chatId: string, taskId: string) => Promise<void>) {
  const [snapshot, setSnapshot] = useState<{ projectId: string; teams: TeamRun[]; error?: string }>();
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const observed = useRef(new Map<string, string>());
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    let timer: number | undefined;
    async function refresh(id: string) {
      try {
        const teams = await engineCall<TeamRun[]>('bot.team.list', { projectId: id });
        if (!live) return;
        setSnapshot({ projectId: id, teams });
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
        if (live) setSnapshot(current => ({ projectId: id, teams: current?.projectId === id ? current.teams : [], error: String(err) }));
      } finally {
        if (live) timer = window.setTimeout(() => void refresh(id), 1500);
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
