/** 单个终端标签页：xterm.js 渲染、PTY 输入输出、OSC 集成、历史补全弹层与终端内搜索。 */

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { openExternalUrl } from '../../bridge';
import {
  decodeBase64,
  onTerminalEvent,
  terminalHistory,
  terminalRecordCommand,
  terminalResize,
  terminalSnapshot,
  terminalWrite,
} from './terminal-bridge';
import type { TerminalDataEvent, TerminalExitEvent, TerminalHistoryEntry, TerminalSessionInfo } from './terminal-bridge';

export interface TerminalPaneHandle {
  focus(): void;
  fit(): void;
  insertCommand(command: string, execute: boolean): void;
}

interface TerminalPaneProps {
  session: TerminalSessionInfo;
  active: boolean;
  onCwd: (cwd: string) => void;
  onExit: (exitCode: number) => void;
  onRestart: () => void;
  onHistoryChanged: () => void;
}

const THEME = {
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
  const suggestionsRef = useRef<TerminalHistoryEntry[]>([]);
  const suggestionIndexRef = useRef(0);
  const pendingCommandRef = useRef('');
  const writtenSeqRef = useRef(0);
  const acceptSuggestionRef = useRef<((index?: number, remainderOnly?: boolean) => void) | null>(null);
  const onCwdRef = useRef(onCwd);
  const onExitRef = useRef(onExit);
  const onHistoryChangedRef = useRef(onHistoryChanged);
  onCwdRef.current = onCwd;
  onExitRef.current = onExit;
  onHistoryChangedRef.current = onHistoryChanged;

  const [lineText, setLineText] = useState('');
  const [suggestions, setSuggestions] = useState<TerminalHistoryEntry[]>([]);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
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
      theme: THEME,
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
    suggestionsRef.current = [];
    suggestionIndexRef.current = 0;
    pendingCommandRef.current = '';
    setLineText('');
    setSuggestions([]);
    setSuggestionIndex(0);
    setExited(null);

    const setBuffer = (value: string) => {
      bufferRef.current = value;
      setLineText(value);
    };
    const clearSuggest = () => {
      suggestionsRef.current = [];
      suggestionIndexRef.current = 0;
      setSuggestions([]);
      setSuggestionIndex(0);
    };
    let suggestTimer: number | undefined;
    const requestSuggest = (value: string) => {
      if (suggestTimer) window.clearTimeout(suggestTimer);
      if (!value.trim()) {
        clearSuggest();
        return;
      }
      suggestTimer = window.setTimeout(() => {
        void terminalHistory(value, cwdRef.current, 8)
          .then((list) => {
            if (bufferRef.current !== value) return;
            const filtered = list.filter((item) => item.command && item.command !== value.trim()).slice(0, 8);
            suggestionsRef.current = filtered;
            suggestionIndexRef.current = 0;
            setSuggestions(filtered);
            setSuggestionIndex(0);
          })
          .catch(() => {
            // 补全失败不影响输入
          });
      }, 55);
    };
    const acceptSuggestion = (index?: number, remainderOnly = false) => {
      const list = suggestionsRef.current;
      if (list.length === 0) return;
      const idx = Math.min(Math.max(index ?? suggestionIndexRef.current, 0), list.length - 1);
      const command = list[idx].command;
      const current = bufferRef.current;
      if (remainderOnly) {
        if (!command.startsWith(current) || command.length <= current.length) return;
        void terminalWrite(session.id, command.slice(current.length));
        setBuffer(command);
      } else {
        void terminalWrite(session.id, '\x15' + command);
        setBuffer(command);
      }
      clearSuggest();
      term.focus();
    };
    acceptSuggestionRef.current = acceptSuggestion;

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
      if (kind === 'A') {
        setBuffer('');
        clearSuggest();
      } else if (kind === 'C') {
        setBuffer('');
        clearSuggest();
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
        setBuffer('');
        clearSuggest();
        return;
      }
      if (data === '\x7f' || data === '\b') {
        const next = bufferRef.current.slice(0, -1);
        setBuffer(next);
        requestSuggest(next);
        return;
      }
      if (data === '\t') {
        // 交给 shell 原生补全时无法跟踪行内容，清空本地缓冲避免后续建议错位。
        setBuffer('');
        clearSuggest();
        return;
      }
      if (data === '\x03' || data === '\x15' || data === '\x0b') {
        setBuffer('');
        clearSuggest();
        if (data === '\x03') pendingCommandRef.current = '';
        return;
      }
      if (data.includes('\x1b')) {
        const pasteMatch = /^\x1b\[200~([\s\S]*?)\x1b\[201~$/.exec(data);
        if (pasteMatch) {
          const pasted = pasteMatch[1].replace(/\r?\n/g, ' ');
          const next = bufferRef.current + pasted;
          setBuffer(next);
          requestSuggest(next);
          return;
        }
        setBuffer('');
        clearSuggest();
        return;
      }
      const printable = data.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      if (printable) {
        const next = bufferRef.current + printable;
        setBuffer(next);
        requestSuggest(next);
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
      const list = suggestionsRef.current;
      if (list.length > 0) {
        if (event.key === 'Tab' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          acceptSuggestion();
          return false;
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          const next = (suggestionIndexRef.current + 1) % list.length;
          suggestionIndexRef.current = next;
          setSuggestionIndex(next);
          return false;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          const next = (suggestionIndexRef.current - 1 + list.length) % list.length;
          suggestionIndexRef.current = next;
          setSuggestionIndex(next);
          return false;
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          acceptSuggestion(undefined, true);
          return false;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          clearSuggest();
          return false;
        }
        if (event.key === 'Enter') {
          clearSuggest();
          return true;
        }
      }
      return true;
    });

    const resizeSub = term.onResize(({ cols, rows }) => {
      if (cols > 0 && rows > 0) {
        void terminalResize(session.id, cols, rows);
      }
    });

    // ---- 订阅会话输出并回放缓冲，使用字节偏移去重避免重连时重复写入 ----
    let loaded = false;
    const queue: TerminalDataEvent[] = [];
    const applyData = (ev: TerminalDataEvent) => {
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
        const bytes = decodeBase64(snap.data);
        writtenSeqRef.current = snap.seq;
        if (bytes.length > 0) term.write(bytes);
        loaded = true;
        for (const ev of queue.splice(0)) applyData(ev);
      })
      .catch(() => {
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
      cancelAnimationFrame(raf);
      observer.disconnect();
      if (suggestTimer) window.clearTimeout(suggestTimer);
      unsubscribe();
      dataSub.dispose();
      resizeSub.dispose();
      cwdSub.dispose();
      markerSub.dispose();
      commandSub.dispose();
      acceptSuggestionRef.current = null;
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
        setLineText(bufferRef.current);
        suggestionsRef.current = [];
        suggestionIndexRef.current = 0;
        setSuggestions([]);
        setSuggestionIndex(0);
        if (execute && !session.integration) {
          void terminalRecordCommand({ command, cwd: cwdRef.current, at: new Date().toISOString() })
            .then(() => onHistoryChangedRef.current())
            .catch(() => {});
        }
      },
    }),
    [session.id, session.integration],
  );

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

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery('');
    searchRef.current?.clearDecorations();
    termRef.current?.focus();
  };

  const showSuggestions = suggestions.length > 0 && lineText.trim().length > 0 && exited === null;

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
      {showSuggestions && (
        <div className="term-suggest" role="listbox" aria-label="命令补全建议">
          <div className="term-suggest-head">
            <span>历史与路径补全</span>
            <small>Tab 接受 · ↑↓ 选择 · → 补全剩余 · Esc 关闭</small>
          </div>
          {suggestions.map((item, index) => (
            <button
              key={`${item.command}-${index}`}
              type="button"
              role="option"
              aria-selected={index === suggestionIndex}
              className={`term-suggest-item ${index === suggestionIndex ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                acceptSuggestionRef.current?.(index, false);
              }}
              title={item.cwd || item.command}
            >
              <span className="term-suggest-cmd">{item.command}</span>
              {item.cwd && <small>{item.cwd}</small>}
            </button>
          ))}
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
