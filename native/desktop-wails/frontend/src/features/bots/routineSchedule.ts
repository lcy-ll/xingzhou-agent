/** 定时任务调度编辑器纯函数：一次 / 间隔 / 每天 / 每周 / Cron 与表达式互转、校验与人类可读描述。 */

export type RoutinePreset = 'once' | 'interval' | 'daily' | 'weekly' | 'cron';

export interface ScheduleDraft {
  preset: RoutinePreset;
  /** 一次性任务的本地日期 YYYY-MM-DD。 */
  onceDate: string;
  /** 本地时间 HH:MM。 */
  time: string;
  /** 每周任务的星期（0=周日，1=周一…6=周六）。 */
  weekdays: number[];
  intervalValue: string;
  intervalUnit: 'minutes' | 'hours';
  /** Cron 预设下的原始表达式（也兼容 @hourly / @daily / daily HH:MM 等）。 */
  cron: string;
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

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localDateString(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function splitTime(time: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function normalizeTime(time: string): string {
  const hm = splitTime(time);
  return hm ? `${pad2(hm.hour)}:${pad2(hm.minute)}` : '09:00';
}

function weekdayLabel(values: number[], separator = '、'): string {
  const order = [1, 2, 3, 4, 5, 6, 0];
  return order
    .filter((d) => values.includes(d))
    .map((d) => WEEKDAY_OPTIONS.find((o) => o.value === d)?.label || '')
    .join(separator);
}

function isWorkdays(values: number[]): boolean {
  const unique = Array.from(new Set(values)).sort((a, b) => a - b);
  return unique.length === 5 && unique.every((d, i) => d === i + 1);
}

export function defaultScheduleDraft(): ScheduleDraft {
  const today = localDateString(new Date());
  return {
    preset: 'weekly',
    onceDate: today,
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    intervalValue: '30',
    intervalUnit: 'minutes',
    cron: '',
  };
}

/** 解析已保存的调度表达式为可视化草稿；无法识别的表达式归入 Cron 并原样保留。 */
export function parseSchedule(schedule: string): ScheduleDraft {
  const raw = (schedule || '').trim();
  const draft = defaultScheduleDraft();
  if (!raw) return draft;
  const lower = raw.toLowerCase();

  if (lower.startsWith('once ')) {
    const m = /^once\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})$/i.exec(raw);
    if (m && splitTime(m[2])) {
      return { ...draft, preset: 'once', onceDate: m[1], time: normalizeTime(m[2]), cron: raw };
    }
    return { ...draft, preset: 'cron', cron: raw };
  }
  if (lower.startsWith('@every ')) {
    const m = /^@every\s+(\d+)\s*([mh])$/i.exec(raw);
    if (m) {
      return { ...draft, preset: 'interval', intervalValue: m[1], intervalUnit: m[2].toLowerCase() === 'h' ? 'hours' : 'minutes' };
    }
    return { ...draft, preset: 'cron', cron: raw };
  }
  if (lower === '@hourly') return { ...draft, preset: 'cron', cron: raw };
  if (lower === '@daily') return { ...draft, preset: 'daily', time: '09:00' };
  if (lower.startsWith('daily ')) {
    const hm = splitTime(raw.slice(6));
    if (hm) return { ...draft, preset: 'daily', time: `${pad2(hm.hour)}:${pad2(hm.minute)}` };
    return { ...draft, preset: 'cron', cron: raw };
  }
  const fields = raw.split(/\s+/);
  if (fields.length === 5) {
    const minute = Number(fields[0]);
    const hour = Number(fields[1]);
    const numericTime = /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1]) && fields[2] === '*' && fields[3] === '*';
    if (numericTime && minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
      const time = `${pad2(hour)}:${pad2(minute)}`;
      if (fields[4] === '*') return { ...draft, preset: 'daily', time };
      if (fields[4] === '1-5') return { ...draft, preset: 'weekly', time, weekdays: [1, 2, 3, 4, 5] };
      const tokens = fields[4].split(',');
      const days: number[] = [];
      let ok = tokens.length > 0;
      for (const token of tokens) {
        const range = /^([0-6])-([0-6])$/.exec(token);
        if (range) {
          const from = Number(range[1]);
          const to = Number(range[2]);
          for (let d = from; d <= to; d += 1) days.push(d);
          continue;
        }
        if (!/^[0-6]$/.test(token)) {
          ok = false;
          break;
        }
        days.push(Number(token));
      }
      if (ok && days.length > 0) {
        return { ...draft, preset: 'weekly', time, weekdays: Array.from(new Set(days)) };
      }
    }
  }
  return { ...draft, preset: 'cron', cron: raw };
}

/** 由可视化草稿生成调度表达式。 */
export function buildSchedule(draft: ScheduleDraft): string {
  const hm = splitTime(draft.time) || { hour: 9, minute: 0 };
  switch (draft.preset) {
    case 'once': {
      const date = (draft.onceDate || '').trim();
      return `once ${date} ${pad2(hm.hour)}:${pad2(hm.minute)}`.trim();
    }
    case 'interval': {
      const value = Math.max(1, Math.floor(Number(draft.intervalValue) || 1));
      return `@every ${value}${draft.intervalUnit === 'hours' ? 'h' : 'm'}`;
    }
    case 'daily':
      return `${hm.minute} ${hm.hour} * * *`;
    case 'weekly': {
      const order = [1, 2, 3, 4, 5, 6, 0];
      const days = order.filter((d) => draft.weekdays.includes(d));
      const picked = days.length > 0 ? days : [1];
      const field = isWorkdays(picked) ? '1-5' : picked.join(',');
      return `${hm.minute} ${hm.hour} * * ${field}`;
    }
    default:
      return draft.cron.trim();
  }
}

/** 把调度表达式转成卡片与运行记录上的人类可读文案。 */
export function describeSchedule(schedule: string): string {
  const raw = (schedule || '').trim();
  if (!raw) return '未设置调度';
  const lower = raw.toLowerCase();
  if (lower.startsWith('once ')) {
    const m = /^once\s+(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}:\d{2})$/i.exec(raw);
    if (m) return `一次性 ${Number(m[2])}月${Number(m[3])}日 ${normalizeTime(m[4])}`;
    return `一次性 · ${raw.slice(5).trim()}`;
  }
  if (lower.startsWith('@every ')) {
    const m = /^@every\s+(\d+)\s*([mh])$/i.exec(lower);
    if (m) return m[2] === 'h' ? `每 ${m[1]} 小时` : `每 ${m[1]} 分钟`;
    return `每 ${raw.slice(7)}`;
  }
  if (lower === '@hourly') return '每小时整点';
  if (lower === '@daily') return '每天 09:00';
  if (lower.startsWith('daily ')) return `每天 ${raw.slice(6).trim()}`;
  const draft = parseSchedule(raw);
  if (draft.preset === 'cron') return `Cron · ${raw}`;
  if (draft.preset === 'daily') return `每天 ${draft.time}`;
  if (draft.preset === 'weekly') {
    if (isWorkdays(draft.weekdays)) return `工作日 ${draft.time}`;
    return `每周${weekdayLabel(draft.weekdays)} ${draft.time}`;
  }
  if (draft.preset === 'interval') {
    return draft.intervalUnit === 'hours' ? `每 ${draft.intervalValue} 小时` : `每 ${draft.intervalValue} 分钟`;
  }
  return raw;
}

/** 把某次触发时间格式化为「今天 · 9:00 / 明天 · 9:00 / 12月22日周二 · 9:00」。 */
export function formatUpcoming(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const time = `${d.getHours()}:${pad2(d.getMinutes())}`;
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(d) - dayStart(now)) / 86400000);
  if (diffDays === 0) return `今天 · ${time}`;
  if (diffDays === 1) return `明天 · ${time}`;
  if (diffDays === 2) return `后天 · ${time}`;
  return `${d.getMonth() + 1}月${d.getDate()}日${WEEKDAY_NAMES[d.getDay()]} · ${time}`;
}
