/** 原生 macOS 风格左侧栏：新聊天、搜索、置顶/最近会话列表（含最后聊天时间与右键菜单）及左下角独立设置按钮。 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { formatRelativeTime } from '../format';
import type { ChatRecord, ProjectRecord } from '../types';
import { IconBoat, IconNewChat, IconPin, IconSearch, IconSettings, IconTrash } from './Icons';

interface SidebarProps {
  mode: string;
  connected: boolean;
  chats: ChatRecord[];
  projects: ProjectRecord[];
  activeChatId: string | null;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onNewChat: () => void;
  onSelectChat: (chatId: string) => void;
  onRenameChat: (chatId: string, title: string) => void;
  onTogglePin: (chatId: string, pinned: boolean) => void;
  onDeleteChat: (chatId: string) => void;
  onOpenSettings: () => void;
}

export function Sidebar({
  mode,
  connected,
  chats,
  projects,
  activeChatId,
  searchInputRef,
  onNewChat,
  onSelectChat,
  onRenameChat,
  onTogglePin,
  onDeleteChat,
  onOpenSettings,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [menu, setMenu] = useState<{ x: number; y: number; chat: ChatRecord } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ chat: ChatRecord; value: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // 每分钟轻量刷新相对时间文案
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onEsc);
    };
  }, [menu]);

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter((c) => {
      if ((c.title || '').toLowerCase().includes(q)) return true;
      const proj = c.projectId ? projectMap.get(c.projectId) : null;
      return Boolean(proj && proj.name.toLowerCase().includes(q));
    });
  }, [chats, projectMap, query]);

  const modeBadge = !connected ? '已断开' : mode === 'mock' ? '模拟' : '本地';

  return (
    <aside className="sidebar">
      {/* 顶栏预留 macOS 红黄绿交通灯区域，可拖动窗口 */}
      <div className="sidebar-brand wails-drag">
        <div className="brand-left wails-no-drag">
          <span className="brand-mark">
            <IconBoat />
          </span>
          <span className="brand-title">行舟</span>
          <span className={`mode-chip ${connected ? '' : 'offline'}`}>{modeBadge}</span>
        </div>
      </div>

      <div className="sidebar-actions">
        <button type="button" className="new-chat-btn" onClick={onNewChat} title="新建聊天（⌘N）">
          <IconNewChat />
          <span>新聊天</span>
          <kbd>⌘N</kbd>
        </button>

        <label className="sidebar-search">
          <IconSearch />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索聊天或项目…"
          />
        </label>
      </div>

      <div className="sidebar-list-wrap">
        <div className="sidebar-section-label">最近</div>
        {filtered.length === 0 ? (
          <div className="sidebar-empty">{query ? '没有匹配的聊天' : '点击「新聊天」开始对话'}</div>
        ) : (
          <div className="session-list">
            {filtered.map((chat) => {
              const selected = chat.id === activeChatId;
              const proj = chat.projectId ? projectMap.get(chat.projectId) : null;
              const rel = formatRelativeTime(chat.updatedAt || chat.createdAt, nowTick);
              return (
                <button
                  key={chat.id}
                  type="button"
                  className={`session-item ${selected ? 'selected' : ''} ${chat.pinned ? 'pinned' : ''}`}
                  onClick={() => onSelectChat(chat.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ x: Math.min(e.clientX, window.innerWidth - 190), y: Math.min(e.clientY, window.innerHeight - 140), chat });
                  }}
                >
                  <div className="session-row-top">
                    <span className="session-title">{chat.title || '新聊天'}</span>
                    <span className="session-meta">
                      {chat.activeTaskId && <i className="running-dot" />}
                      <span className="session-time">{rel}</span>
                    </span>
                  </div>
                  {proj && <div className="session-sub">{proj.name}</div>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 左下角独立设置入口 */}
      <div className="sidebar-footer">
        <button type="button" className="settings-entry-btn" onClick={onOpenSettings} title="打开设置（⌘,）">
          <IconSettings />
          <span>设置</span>
          <kbd>⌘,</kbd>
        </button>
      </div>

      {/* 右键会话管理菜单 */}
      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          <button
            type="button"
            onClick={() => {
              onTogglePin(menu.chat.id, !menu.chat.pinned);
              setMenu(null);
            }}
          >
            <IconPin />
            <span>{menu.chat.pinned ? '取消置顶' : '置顶聊天'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setRenameTarget({ chat: menu.chat, value: menu.chat.title || '' });
              setMenu(null);
            }}
          >
            <span>重命名…</span>
          </button>
          <div className="context-menu-sep" />
          <button
            type="button"
            className="danger"
            onClick={() => {
              onDeleteChat(menu.chat.id);
              setMenu(null);
            }}
          >
            <IconTrash />
            <span>删除聊天</span>
          </button>
        </div>
      )}

      {/* 轻量重命名弹窗 */}
      {renameTarget && (
        <div className="modal-backdrop" onMouseDown={() => setRenameTarget(null)}>
          <form
            className="mini-dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const next = renameTarget.value.trim();
              if (next) onRenameChat(renameTarget.chat.id, next);
              setRenameTarget(null);
            }}
          >
            <h3>重命名聊天</h3>
            <input
              type="text"
              autoFocus
              maxLength={120}
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
            />
            <div className="mini-dialog-actions">
              <button type="button" className="btn-outline" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button type="submit" className="btn-primary">
                保存
              </button>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
}
