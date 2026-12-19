/** 底部终端停靠面板：多标签会话、可拖拽高度、命令历史面板与状态持久化。 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { IconClose } from '../../components/Icons';
import { TerminalPane } from './TerminalPane';
import type { TerminalPaneHandle } from './TerminalPane';
import { terminalClose, terminalCreate, terminalHistory } from './terminal-bridge';
import { resolveNewTerminalCwd, resolveTerminalStartCwd } from './terminal-cwd';
import type { TerminalHistoryEntry } from './terminal-bridge';
import './terminal.css';

/** 底部终端栏单个标签页状态。 */
interface TerminalTab {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  integration: boolean;
  alive: boolean;
  createdAt: string;
}

/** 持久化到 localStorage 的终端面板展开状态、高度与标签快照。 */
interface StoredState {
  open: boolean;
  height: number;
  tabs: { cwd?: string; title?: string }[];
  activeIndex?: number;
}

const STORAGE_KEY = 'xingzhou.ui.terminal.v1';
const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 120;

// 从 localStorage 读取上次保存的终端停靠状态
function readStored(): StoredState | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      open: Boolean(parsed.open),
      height: Number(parsed.height) || DEFAULT_HEIGHT,
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs.filter((item) => item && typeof item === 'object') : [],
      activeIndex: Number(parsed.activeIndex) || 0,
    };
  } catch {
    return null;
  }
}

// 将终端展开状态、高度与标签目录持久化到 localStorage
function writeStored(state: StoredState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 忽略受限存储错误
  }
}

// 将面板高度限制在最小高度与视口 75% 之间
function clampHeight(value: number): number {
  const maxHeight = Math.max(MIN_HEIGHT, Math.floor(window.innerHeight * 0.75));
  return Math.min(Math.max(value, MIN_HEIGHT), maxHeight);
}

// 根据当前工作目录生成简洁的标签页标题
function titleForCwd(cwd: string): string {
  if (!cwd) return '终端';
  if (/^\/Users\/[^/]+$/.test(cwd) || /^\/home\/[^/]+$/.test(cwd)) return '~';
  const parts = cwd.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '/';
}

// 命令历史按钮使用的时钟图标
function ClockIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" className="ico" aria-hidden="true">
      <circle cx="10" cy="10" r="7" />
      <path d="M10 6.2V10l2.6 1.8" />
    </svg>
  );
}

interface TerminalDockProps {
  /** 嵌入右侧工作台时以 active 控制显隐，不再使用底部固定停靠。 */
  embedded?: boolean;
  active?: boolean;
  /** 当前会话所属项目路径；终端默认在该目录启动。 */
  projectPath?: string;
  /** 初始会话与项目数据是否已就绪，避免恢复旧终端时误用主目录。 */
  contextReady?: boolean;
}

/** 底部停靠终端容器，负责多标签生命周期、拖拽调高、快捷键响应与命令历史检索。 */
export function TerminalDock({ embedded = false, active = true, projectPath = '', contextReady = true }: TerminalDockProps = {}) {
  const [open, setOpen] = useState(embedded);
  const visible = embedded ? active : open;
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [tabs, setTabs] = useState<TerminalTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyEntries, setHistoryEntries] = useState<TerminalHistoryEntry[]>([]);

  const paneHandles = useRef(new Map<string, TerminalPaneHandle>());
  const tabsRef = useRef(tabs);
  const projectPathRef = useRef(projectPath);
  const activeIdRef = useRef(activeId);
  const heightRef = useRef(height);
  const openRef = useRef(open);
  const initializedRef = useRef(false);
  const hydratedRef = useRef(false);
  const everCreatedRef = useRef(false);
  tabsRef.current = tabs;
  projectPathRef.current = projectPath || '';
  activeIdRef.current = activeId;
  heightRef.current = height;
  openRef.current = open;

  const toTab = (info: Awaited<ReturnType<typeof terminalCreate>>, fallbackTitle?: string): TerminalTab => ({
    id: info.id,
    title: fallbackTitle || info.title || titleForCwd(info.cwd),
    cwd: info.cwd,
    shell: info.shell,
    integration: info.integration,
    alive: info.alive,
    createdAt: info.createdAt,
  });

  // 创建新的后端 PTY 会话并切换为当前激活标签
  const createTab = useCallback(async (cwd?: string) => {
    setCreating(true);
    everCreatedRef.current = true;
    setError('');
    try {
      const current = tabsRef.current.find((tab) => tab.id === activeIdRef.current);
      const targetCwd = cwd !== undefined
        ? resolveTerminalStartCwd(cwd, projectPathRef.current)
        : resolveNewTerminalCwd(projectPathRef.current, current?.cwd);
      const info = await terminalCreate({ cwd: targetCwd, cols: 100, rows: 24 });
      const tab = toTab(info);
      setTabs((prev) => [...prev, tab]);
      setActiveId(info.id);
      if (!embedded) setOpen(true);
      return info;
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法创建终端');
      return null;
    } finally {
      setCreating(false);
    }
  }, [embedded]);

  // 首次挂载：等待项目上下文就绪后恢复上次保存的标签与高度；嵌入工作台时即使暂未选中终端也先恢复已有会话描述。
  useEffect(() => {
    if (!contextReady || initializedRef.current) return;
    initializedRef.current = true;
    const saved = readStored();
    if (saved) {
      setHeight(clampHeight(saved.height || DEFAULT_HEIGHT));
      const shouldRestore = embedded || saved.open;
      const restoreTabs = saved.tabs.slice(0, 6);
      if (shouldRestore && restoreTabs.length === 0 && !embedded) {
        hydratedRef.current = true;
        void createTab();
        return;
      }
      if (shouldRestore && restoreTabs.length > 0) {
        if (!embedded) setOpen(true);
        void (async () => {
          const created: TerminalTab[] = [];
          for (const item of restoreTabs) {
            try {
              const info = await terminalCreate({
                cwd: resolveTerminalStartCwd(item.cwd, projectPathRef.current),
                cols: 100,
                rows: 24,
              });
              created.push(toTab(info, item.title));
            } catch (err) {
              setError(err instanceof Error ? err.message : '恢复终端失败');
              break;
            }
          }
          if (created.length > 0) {
            everCreatedRef.current = true;
            setTabs(created);
            const index = Math.min(Math.max(saved.activeIndex ?? 0, 0), created.length - 1);
            setActiveId(created[index].id);
          }
          hydratedRef.current = true;
        })();
        return;
      }
    }
    hydratedRef.current = true;
  }, [createTab, embedded, contextReady]);

  // 工作台切到终端标签时，如尚无任何标签则自动创建首个会话（用户手动关完所有标签后不再反复创建）。
  useEffect(() => {
    if (!embedded || !active || !hydratedRef.current || !contextReady) return;
    if (tabsRef.current.length === 0 && !creating && !everCreatedRef.current) {
      void createTab();
    }
  }, [embedded, active, creating, createTab, contextReady, tabs.length]);

  // 状态同步到 CSS 变量、顶栏按钮事件与本地存储；嵌入模式下不改动主壳高度。
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('xz:terminal-state', { detail: { open: embedded ? active : open } }));
    if (!embedded) {
      document.documentElement.classList.toggle('terminal-open', open);
      document.documentElement.style.setProperty('--xz-terminal-h', `${height}px`);
    }
  }, [open, height, embedded, active]);

  useEffect(() => {
    if (!hydratedRef.current) return;
    const activeIndex = Math.max(
      0,
      tabs.findIndex((tab) => tab.id === activeId),
    );
    writeStored({
      open,
      height,
      tabs: tabs.map((tab) => ({ cwd: tab.cwd, title: tab.title })),
      activeIndex,
    });
  }, [open, height, tabs, activeId]);

  useEffect(
    () => () => {
      if (embedded) return;
      document.documentElement.classList.remove('terminal-open');
      document.documentElement.style.removeProperty('--xz-terminal-h');
      document.body.classList.remove('term-resizing');
    },
    [embedded],
  );

  // 展开或收起终端面板，首次展开且无标签时自动新建一个会话
  const toggleOpen = useCallback(() => {
    const next = !openRef.current;
    if (next) {
      setOpen(true);
      if (tabsRef.current.length === 0) {
        void createTab();
      }
    } else {
      setOpen(false);
    }
  }, [createTab]);

  useEffect(() => {
    const onToggle = () => {
      if (!embedded) toggleOpen();
    };
    const onQuery = () => {
      window.dispatchEvent(new CustomEvent('xz:terminal-state', { detail: { open: embedded ? active : openRef.current } }));
    };
    const onKey = (event: KeyboardEvent) => {
      if (!embedded && event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        toggleOpen();
        return;
      }
      if (!embedded && event.ctrlKey && !event.metaKey && event.key === '`') {
        event.preventDefault();
        toggleOpen();
        return;
      }
      if (visible && event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 't') {
        const target = event.target as HTMLElement | null;
        if (target?.closest('.terminal-dock')) {
          event.preventDefault();
          void createTab();
        }
      }
    };
    window.addEventListener('xz:toggle-terminal', onToggle);
    window.addEventListener('xz:terminal-query', onQuery);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('xz:toggle-terminal', onToggle);
      window.removeEventListener('xz:terminal-query', onQuery);
      window.removeEventListener('keydown', onKey);
    };
  }, [toggleOpen, createTab, embedded, active, visible]);

  // 按关键词和当前标签工作目录查询命令历史
  const loadHistory = useCallback(async (query: string) => {
    try {
      const cwd = tabsRef.current.find((tab) => tab.id === activeIdRef.current)?.cwd || '';
      const list = await terminalHistory(query, cwd, 80);
      setHistoryEntries(list);
    } catch {
      setHistoryEntries([]);
    }
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const timer = window.setTimeout(() => void loadHistory(historyQuery), 70);
    return () => window.clearTimeout(timer);
  }, [historyOpen, historyQuery, loadHistory]);

  // 关闭指定终端标签并结束其后台进程，清空后自动收起面板
  const closeTab = useCallback((id: string) => {
    void terminalClose(id).catch(() => {});
    paneHandles.current.delete(id);
    setTabs((prev) => {
      const index = prev.findIndex((tab) => tab.id === id);
      const next = prev.filter((tab) => tab.id !== id);
      if (next.length === 0) {
        setActiveId(null);
        if (!embedded) setOpen(false);
      } else if (activeIdRef.current === id) {
        const neighbor = next[Math.min(Math.max(index, 0), next.length - 1)];
        setActiveId(neighbor.id);
      }
      return next;
    });
  }, [embedded]);

  // 在原工作目录重新启动已退出的终端标签
  const restartTab = useCallback(async (id: string) => {
    const tab = tabsRef.current.find((item) => item.id === id);
    if (!tab) return;
    setError('');
    try {
      const info = await terminalCreate({ cwd: tab.cwd || '', cols: 100, rows: 24 });
      paneHandles.current.delete(id);
      setTabs((prev) => prev.map((item) => (item.id === id ? toTab(info, item.title) : item)));
      setActiveId((prev) => (prev === id ? info.id : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : '重新启动终端失败');
    }
  }, []);

  // 根据 shell OSC 7 上报的工作目录更新标签标题
  const updateCwd = useCallback((id: string, cwd: string) => {
    setTabs((prev) =>
      prev.map((tab) => (tab.id === id && tab.cwd !== cwd ? { ...tab, cwd, title: titleForCwd(cwd) } : tab)),
    );
  }, []);

  // 标记指定终端标签的后台进程已退出
  const markExited = useCallback((id: string) => {
    setTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, alive: false } : tab)));
  }, []);

  // 处理顶部拖拽条指针事件以实时调整底部终端高度
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = heightRef.current;
    const onMove = (ev: PointerEvent) => {
      setHeight(clampHeight(startHeight - (ev.clientY - startY)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('term-resizing');
    };
    document.body.classList.add('term-resizing');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  if (!embedded && !open) return null;

  return (
    <div
      className={`terminal-dock ${embedded ? 'is-embedded' : ''} ${embedded && !active ? 'is-hidden' : ''}`}
      style={embedded ? undefined : { height: `${height}px` }}
    >
      <div
        className="terminal-resize-handle"
        role="separator"
        aria-orientation="horizontal"
        title="拖动调整终端高度（双击重置）"
        onPointerDown={startResize}
        onDoubleClick={() => setHeight(DEFAULT_HEIGHT)}
      />
      <div className="terminal-tabs">
        <div className="terminal-tabs-list">
          {tabs.map((tab) => (
            <div key={tab.id} className={`terminal-tab ${tab.id === activeId ? 'active' : ''}`}>
              <button
                type="button"
                className="terminal-tab-main"
                onClick={() => setActiveId(tab.id)}
                title={tab.cwd || tab.title}
              >
                <span className={`terminal-tab-dot ${tab.alive ? '' : 'dead'}`} />
                <span className="terminal-tab-title">{tab.title}</span>
              </button>
              <button
                type="button"
                className="terminal-tab-close"
                onClick={(event) => {
                  event.stopPropagation();
                  closeTab(tab.id);
                }}
                title="关闭标签（结束该终端进程）"
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className="terminal-tab-add"
            onClick={() => void createTab()}
            disabled={creating}
            title="新建终端标签（⌘T）"
          >
            ＋
          </button>
        </div>
        <div className="terminal-toolbar">
          <button
            type="button"
            className={`icon-btn ${historyOpen ? 'active' : ''}`}
            onClick={() => setHistoryOpen((value) => !value)}
            title="命令历史（单击插入，双击执行）"
            aria-pressed={historyOpen}
          >
            <ClockIcon />
          </button>
          {!embedded && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setOpen(false)}
              title="收起终端（会话保持运行，⌘J 重新打开）"
            >
              <IconClose />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="terminal-error">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} title="关闭提示">×</button>
        </div>
      )}

      <div className="terminal-body">
        {tabs.length === 0 && !creating && (
          <div className="terminal-empty">
            <p>还没有打开的终端</p>
            <button type="button" className="btn-outline sm" onClick={() => void createTab()}>
              新建终端
            </button>
          </div>
        )}
        {tabs.map((tab) => (
          <TerminalPane
            key={tab.id}
            ref={(handle) => {
              if (handle) {
                paneHandles.current.set(tab.id, handle);
              } else {
                paneHandles.current.delete(tab.id);
              }
            }}
            session={{
              id: tab.id,
              title: tab.title,
              cwd: tab.cwd,
              shell: tab.shell,
              integration: tab.integration,
              alive: tab.alive,
              createdAt: tab.createdAt,
            }}
            active={tab.id === activeId}
            onCwd={(cwd) => updateCwd(tab.id, cwd)}
            onExit={() => markExited(tab.id)}
            onRestart={() => void restartTab(tab.id)}
            onHistoryChanged={() => {
              if (historyOpen) void loadHistory(historyQuery);
            }}
          />
        ))}
      </div>

      {historyOpen && (
        <div className="terminal-history-panel">
          <div className="terminal-history-head">
            <strong>命令历史</strong>
            <input
              autoFocus
              value={historyQuery}
              onChange={(event) => setHistoryQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setHistoryOpen(false);
                }
              }}
              placeholder="搜索历史命令…"
              spellCheck={false}
            />
            <button type="button" onClick={() => setHistoryOpen(false)} title="关闭历史面板">×</button>
          </div>
          <div className="terminal-history-list">
            {historyEntries.length === 0 ? (
              <div className="terminal-history-empty">
                暂无匹配的历史命令。在终端里执行过的命令会自动记录，并支持 ↑↓、Tab 补全与路径补全。
              </div>
            ) : (
              historyEntries.map((entry, index) => (
                <button
                  key={`${entry.command}-${index}`}
                  type="button"
                  className="terminal-history-item"
                  title={entry.cwd ? `${entry.command}\n${entry.cwd}` : entry.command}
                  onClick={() => paneHandles.current.get(activeIdRef.current || '')?.insertCommand(entry.command, false)}
                  onDoubleClick={() => {
                    paneHandles.current.get(activeIdRef.current || '')?.insertCommand(entry.command, true);
                    setHistoryOpen(false);
                  }}
                >
                  <code>{entry.command}</code>
                  {entry.cwd && <small>{entry.cwd}</small>}
                </button>
              ))
            )}
          </div>
          <div className="terminal-history-foot">单击插入当前终端 · 双击直接执行 · Esc 关闭</div>
        </div>
      )}
    </div>
  );
}
