/** 单个终端标签页：xterm.js 渲染、PTY 输入输出、OSC 集成、行内灰色补全（zsh-autosuggestions）与终端内搜索。 */

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { openExternalUrl } from '../../bridge';
import { getCurrentResolvedTheme, subscribeResolvedTheme } from '../../theme';
import {
  decodeBase64,
  onTerminalEvent,
  terminalRecordCommand,
  terminalResize,
  terminalSnapshot,
  terminalWrite,
} from './terminal-bridge';
import type { TerminalDataEvent, TerminalExitEvent, TerminalSessionInfo } from './terminal-bridge';

/** 暴露给 TerminalDock 调用的终端面板命令式操作句柄。 */
export interface TerminalPaneHandle {
  focus(): void;
  fit(): void;
  insertCommand(command: string, execute: boolean): void;
}

/** 单个终端标签页组件属性。 */
interface TerminalPaneProps {
  session: TerminalSessionInfo;
  active: boolean;
  onCwd: (cwd: string) => void;
  onExit: (exitCode: number) => void;
  onRestart: () => void;
  onHistoryChanged: () => void;
}

const DARK_THEME = {
  background: '#0d1015',
  foreground: '#d7dde8',
  cursor: '#7aa2f7',
  cursorAccent: '#0d1015',
  selectionBackground: 'rgba(122, 162, 247, 0.28)',
  black: '#1a1d24',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#c0caf5',
  brightBlack: '#565f89',
  brightRed: '#ff899d',
  brightGreen: '#b9f27c',
  brightYellow: '#f4c67a',
  brightBlue: '#8fb2ff',
  brightMagenta: '#c9a6ff',
  brightCyan: '#9ad8ff',
  brightWhite: '#e6edf7',
};

const LIGHT_THEME = {
  background: '#f8f9fb',
  foreground: '#1f2328',
  cursor: '#007aff',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(0, 122, 255, 0.22)',
  black: '#24292f',
  red: '#cf222e',
  green: '#1a7f37',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#2da44e',
  brightYellow: '#bf8700',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
};

/** 承载单个 xterm.js 实例的终端面板，负责 PTY 双向通信、快照去重回放与终端内搜索。 */
export const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(function TerminalPane(
  { session, active, onCwd, onExit, onRestart, onHistoryChanged },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef(active);
  const cwdRef = useRef(session.cwd || '');
  const bufferRef = useRef('');
  const pendingCommandRef = useRef('');
  const writtenSeqRef = useRef(0);
  const onCwdRef = useRef(onCwd);
  const onExitRef = useRef(onExit);
  const onHistoryChangedRef = useRef(onHistoryChanged);
  onCwdRef.current = onCwd;
  onExitRef.current = onExit;
  onHistoryChangedRef.current = onHistoryChanged;

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [exited, setExited] = useState<number | null>(null);

  useEffect(() => {
    activeRef.current = active;
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      const container = containerRef.current;
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        try {
          fitRef.current?.fit();
        } catch {
          // 忽略布局瞬态错误
        }
      }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      allowProposedApi: true,
      fontFamily: '"SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, "PingFang SC", monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 12000,
      macOptionIsMeta: true,
      theme: getCurrentResolvedTheme() === 'light' ? LIGHT_THEME : DARK_THEME,
    });
    const unsubTheme = subscribeResolvedTheme((resolved) => {
      term.options.theme = resolved === 'light' ? LIGHT_THEME : DARK_THEME;
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        if (/^https?:\/\//i.test(uri)) {
          void openExternalUrl(uri);
        }
      }),
    );
    term.open(container);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;
    writtenSeqRef.current = 0;
    bufferRef.current = '';
    pendingCommandRef.current = '';
    setExited(null);

    // ---- OSC 标记：工作目录、命令边界与命令文本 ----
    const cwdSub = term.parser.registerOscHandler(7, (data) => {
      const rest = data.startsWith('file://') ? data.slice('file://'.length) : data;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        let path = rest.slice(slash);
        try {
          path = decodeURIComponent(path);
        } catch {
          // 保留原始路径
        }
        cwdRef.current = path;
        onCwdRef.current(path);
      }
      return true;
    });
    const markerSub = term.parser.registerOscHandler(133, (data) => {
      const [kind, ...rest] = data.split(';');
      if (kind === 'A' || kind === 'C') {
        bufferRef.current = '';
      } else if (kind === 'D') {
        const code = Number.parseInt(rest[0] || '0', 10);
        const command = pendingCommandRef.current;
        pendingCommandRef.current = '';
        if (command && command.trim()) {
          void terminalRecordCommand({
            command: command.trim(),
            cwd: cwdRef.current,
            at: new Date().toISOString(),
            exitCode: Number.isFinite(code) ? code : undefined,
          })
            .then(() => onHistoryChangedRef.current())
            .catch(() => {});
        }
      }
      return true;
    });
    const commandSub = term.parser.registerOscHandler(633, (data) => {
      if (data.startsWith('E;')) {
        pendingCommandRef.current = data.slice(2);
      }
      return true;
    });

    const dataSub = term.onData((data) => {
      void terminalWrite(session.id, data);
      if (data === '\r') {
        const current = bufferRef.current;
        if (current.trim() && !session.integration) {
          void terminalRecordCommand({
            command: current.trim(),
            cwd: cwdRef.current,
            at: new Date().toISOString(),
          })
            .then(() => onHistoryChangedRef.current())
            .catch(() => {});
        }
        bufferRef.current = '';
        return;
      }
      if (data === '\x7f' || data === '\b') {
        bufferRef.current = bufferRef.current.slice(0, -1);
        return;
      }
      if (data === '\x03' || data === '\x15' || data === '\x0b' || data === '\t') {
        bufferRef.current = '';
        if (data === '\x03') pendingCommandRef.current = '';
        return;
      }
      if (data.includes('\x1b')) {
        const pasteMatch = /^\x1b\[200~([\s\S]*?)\x1b\[201~$/.exec(data);
        if (pasteMatch) {
          bufferRef.current += pasteMatch[1].replace(/\r?\n/g, ' ');
          return;
        }
        bufferRef.current = '';
        return;
      }
      const printable = data.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (printable) {
        bufferRef.current += printable;
      }
    });

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      if (event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        setSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
        return false;
      }
      if (event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        event.stopPropagation();
        term.clear();
        return false;
      }
      return true;
    });

    const resizeSub = term.onResize(({ cols, rows }) => {
      if (cols > 0 && rows > 0) {
        void terminalResize(session.id, cols, rows);
      }
    });

    // ---- 订阅会话输出并回放缓冲，使用字节偏移去重避免重连时重复写入 ----
    let alive = true;
    let loaded = false;
    const queue: TerminalDataEvent[] = [];
    const applyData = (ev: TerminalDataEvent) => {
      if (!alive) return;
      const bytes = decodeBase64(ev.data);
      const endSeq = ev.seq;
      const startSeq = endSeq - bytes.length;
      if (endSeq <= writtenSeqRef.current) return;
      const skip = writtenSeqRef.current > startSeq ? writtenSeqRef.current - startSeq : 0;
      term.write(skip > 0 ? bytes.subarray(skip) : bytes);
      writtenSeqRef.current = endSeq;
    };
    const unsubscribe = onTerminalEvent((kind, payload) => {
      if (payload.id !== session.id) return;
      if (kind === 'data') {
        const ev = payload as TerminalDataEvent;
        if (!loaded) {
          queue.push(ev);
        } else {
          applyData(ev);
        }
      } else {
        const ev = payload as TerminalExitEvent;
        setExited(ev.exitCode);
        onExitRef.current(ev.exitCode);
      }
    });
    void terminalSnapshot(session.id)
      .then((snap) => {
        if (!alive) return;
        const bytes = decodeBase64(snap.data);
        writtenSeqRef.current = snap.seq;
        if (bytes.length > 0) term.write(bytes);
        loaded = true;
        for (const ev of queue.splice(0)) applyData(ev);
      })
      .catch(() => {
        if (!alive) return;
        loaded = true;
        for (const ev of queue.splice(0)) applyData(ev);
      });

    const fitNow = () => {
      const el = containerRef.current;
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      try {
        fit.fit();
      } catch {
        // 忽略布局瞬态错误
      }
    };
    const observer = new ResizeObserver(() => {
      if (activeRef.current) fitNow();
    });
    observer.observe(container);
    const raf = requestAnimationFrame(() => {
      if (activeRef.current) fitNow();
    });

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      unsubTheme();
      unsubscribe();
      dataSub.dispose();
      resizeSub.dispose();
      cwdSub.dispose();
      markerSub.dispose();
      commandSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
  }, [session.id, session.integration]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => termRef.current?.focus(),
      fit: () => {
        try {
          fitRef.current?.fit();
        } catch {
          // 忽略布局瞬态错误
        }
      },
      insertCommand: (command: string, execute: boolean) => {
        const term = termRef.current;
        if (!term) return;
        term.focus();
        void terminalWrite(session.id, '\x15' + command + (execute ? '\r' : ''));
        bufferRef.current = execute ? '' : command;
        if (execute && !session.integration) {
          void terminalRecordCommand({ command, cwd: cwdRef.current, at: new Date().toISOString() })
            .then(() => onHistoryChangedRef.current())
            .catch(() => {});
        }
      },
    }),
    [session.id, session.integration],
  );

  // 在终端缓冲区中增量向前或向后查找文本
  const runSearch = (query: string, backwards: boolean) => {
    setSearchQuery(query);
    if (!query) {
      searchRef.current?.clearDecorations();
      return;
    }
    if (backwards) {
      searchRef.current?.findPrevious(query, { caseSensitive: false, incremental: true });
    } else {
      searchRef.current?.findNext(query, { caseSensitive: false, incremental: true });
    }
  };

  // 关闭终端搜索条、清除高亮装饰并交还焦点给终端
  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery('');
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  return (
    <div className="term-pane" style={{ display: active ? 'flex' : 'none' }}>
      <div
        className="term-xterm"
        ref={containerRef}
        onMouseDown={() => {
          termRef.current?.focus();
        }}
      />
      {searchOpen && (
        <div className="term-search">
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => runSearch(e.target.value, false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                runSearch(searchQuery, e.shiftKey);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                closeSearch();
              }
            }}
            placeholder="在终端中查找…"
            spellCheck={false}
          />
          <button type="button" onClick={() => runSearch(searchQuery, true)} title="上一个匹配">↑</button>
          <button type="button" onClick={() => runSearch(searchQuery, false)} title="下一个匹配">↓</button>
          <button type="button" onClick={closeSearch} title="关闭搜索">×</button>
        </div>
      )}
      {exited !== null && (
        <div className="term-exit">
          <span>终端进程已退出（退出码 {exited}）</span>
          <button type="button" className="btn-outline sm" onClick={onRestart}>
            重新启动终端
          </button>
        </div>
      )}
    </div>
  );
});
