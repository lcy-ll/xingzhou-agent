/** 例行任务调度编辑器纯函数：cron / 间隔表达式与可视化频率草稿互转，以及人类可读描述。 */

export type RoutinePreset = 'daily' | 'weekdays' | 'weekly' | 'interval' | 'custom';

export interface ScheduleDraft {
  preset: RoutinePreset;
  time: string;
  weekdays: number[];
  intervalValue: string;
  intervalUnit: 'minutes' | 'hours';
  custom: string;
}

export const WEEKDAY_OPTIONS: { value: number; label: string }[] = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function splitTime(time: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function weekdayLabel(values: number[]): string {
  const order = [1, 2, 3, 4, 5, 6, 0];
  return order
    .filter((d) => values.includes(d))
    .map((d) => WEEKDAY_OPTIONS.find((o) => o.value === d)?.label || '')
    .join('、');
}

export function defaultScheduleDraft(): ScheduleDraft {
  return {
    preset: 'weekdays',
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    intervalValue: '30',
    intervalUnit: 'minutes',
    custom: '',
  };
}

export function parseSchedule(schedule: string): ScheduleDraft {
  const raw = (schedule || '').trim();
  const draft = defaultScheduleDraft();
  if (!raw) return draft;
  const lower = raw.toLowerCase();
  if (lower.startsWith('@every ')) {
    const m = /^@every\s+(\d+)\s*([mh])$/.exec(lower);
    if (m) {
      return { ...draft, preset: 'interval', intervalValue: m[1], intervalUnit: m[2] === 'h' ? 'hours' : 'minutes', custom: raw };
    }
    return { ...draft, preset: 'custom', custom: raw };
  }
  if (lower === '@hourly') return { ...draft, preset: 'custom', custom: raw };
  if (lower === '@daily') return { ...draft, preset: 'daily', time: '09:00' };
  if (lower.startsWith('daily ')) {
    const hm = splitTime(raw.slice(6));
    if (hm) return { ...draft, preset: 'daily', time: `${pad2(hm.hour)}:${pad2(hm.minute)}` };
    return { ...draft, preset: 'custom', custom: raw };
  }
  const fields = raw.split(/\s+/);
  if (fields.length === 5) {
    const minute = Number(fields[0]);
    const hour = Number(fields[1]);
    const numericTime = /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1]) && fields[2] === '*' && fields[3] === '*';
    if (numericTime && minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const time = `${pad2(hour)}:${pad2(minute)}`;
      if (fields[4] === '*') return { ...draft, preset: 'daily', time };
      if (fields[4] === '1-5') return { ...draft, preset: 'weekdays', time, weekdays: [1, 2, 3, 4, 5] };
      const days = fields[4].split(',').map((x) => Number(x));
      if (days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        return { ...draft, preset: 'weekly', time, weekdays: Array.from(new Set(days)) };
      }
    }
  }
  return { ...draft, preset: 'custom', custom: raw };
}

export function buildSchedule(draft: ScheduleDraft): string {
  switch (draft.preset) {
    case 'daily':
    case 'weekdays':
    case 'weekly': {
      const hm = splitTime(draft.time) || { hour: 9, minute: 0 };
      if (draft.preset === 'daily') return `${hm.minute} ${hm.hour} * * *`;
      if (draft.preset === 'weekdays') return `${hm.minute} ${hm.hour} * * 1-5`;
      const order = [1, 2, 3, 4, 5, 6, 0];
      const days = order.filter((d) => draft.weekdays.includes(d));
      const picked = days.length > 0 ? days : [1];
      return `${hm.minute} ${hm.hour} * * ${picked.join(',')}`;
    }
    case 'interval': {
      const value = Math.max(1, Math.floor(Number(draft.intervalValue) || 1));
      return `@every ${value}${draft.intervalUnit === 'hours' ? 'h' : 'm'}`;
    }
    default:
      return draft.custom.trim();
  }
}

/** 把调度表达式转成卡片上的人类可读文案。 */
export function describeSchedule(schedule: string): string {
  const raw = (schedule || '').trim();
  if (!raw) return '未设置调度';
  const lower = raw.toLowerCase();
  if (lower.startsWith('@every ')) {
    const m = /^@every\s+(\d+)\s*([mh])$/.exec(lower);
    if (m) return m[2] === 'h' ? `每 ${m[1]} 小时` : `每 ${m[1]} 分钟`;
    return `每 ${raw.slice(7)}`;
  }
  if (lower === '@hourly') return '每小时整点';
  if (lower === '@daily') return '每天 09:00';
  if (lower.startsWith('daily ')) return `每天 ${raw.slice(6).trim()}`;
  const draft = parseSchedule(raw);
  if (draft.preset === 'custom') return `自定义 · ${raw}`;
  if (draft.preset === 'daily') return `每天 ${draft.time}`;
  if (draft.preset === 'weekdays') return `工作日 ${draft.time}`;
  if (draft.preset === 'weekly') return `每周${weekdayLabel(draft.weekdays)} ${draft.time}`;
  if (draft.preset === 'interval') {
    return draft.intervalUnit === 'hours' ? `每 ${draft.intervalValue} 小时` : `每 ${draft.intervalValue} 分钟`;
  }
  return raw;
}
