import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { TaskRecord } from '@xingzhou/protocol';
import type { DesktopBridge, SidebarItem, SidebarLayout, SidebarTarget } from '../shared/desktop';

export type SidebarMenuAnchor = SidebarTarget & { x: number; y: number; origin: HTMLElement };

export function sidebarMenuAnchor(event: MouseEvent<HTMLElement>, target: SidebarTarget): SidebarMenuAnchor {
  event.preventDefault();
  const rect = event.currentTarget.getBoundingClientRect();
  return { ...target, origin: event.currentTarget, x: event.clientX || rect.left + 20, y: event.clientY || rect.bottom };
}

export type SidebarDialogState = {
  title: string;
  value?: string;
  detail?: string;
  danger?: boolean;
  confirm: (value: string) => Promise<void>;
};

export function SidebarDialog({ request, close }: { request: SidebarDialogState; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(request.value ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);

  return <dialog ref={dialog} className="sidebar-dialog" aria-labelledby="sidebar-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={async event => {
      event.preventDefault();
      setBusy(true);
      setError('');
      try { await request.confirm(value.trim()); close(); }
      catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setBusy(false); }
    }}>
      <h2 id="sidebar-dialog-title">{request.title}</h2>
      {request.detail && <p>{request.detail}</p>}
      {request.value !== undefined && <input value={value} aria-label="名称" autoFocus maxLength={100}
        onFocus={event => event.currentTarget.select()} onChange={event => setValue(event.target.value)} disabled={busy} />}
      {error && <p role="alert" className="bubble error">{error}</p>}
      <footer>
        <button type="button" className="ghost" disabled={busy} onClick={close} autoFocus={request.value === undefined}>取消</button>
        <button className={request.danger ? 'ghost danger' : 'primary'} disabled={busy || (request.value !== undefined && !value.trim())}>
          {request.danger ? request.title : '保存'}
        </button>
      </footer>
    </form>
  </dialog>;
}

type MenuItem = { label: string; shortcut?: string; open?: () => void; nested?: boolean; danger?: boolean; disabled?: boolean };

export function SidebarMenu({ anchor, name, item, layout, running, api, close, run, saveLayout, dialog, removeProject, deleted, open, notify }: {
  anchor: SidebarMenuAnchor;
  name: string;
  item: SidebarItem;
  layout: SidebarLayout;
  running: boolean;
  api: DesktopBridge;
  close: (restoreFocus?: boolean) => void;
  run: (work: () => Promise<void>) => Promise<void>;
  saveLayout: (layout: SidebarLayout) => void;
  dialog: (request: SidebarDialogState) => void;
  removeProject: (dir: string) => void;
  deleted: (id: string) => void;
  open: (task: TaskRecord) => void;
  notify: (message: string) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<'section' | 'copy'>();
  const { kind, id } = anchor;
  const target = { kind, id };
  const isProject = kind === 'project';
  const action = (work: () => Promise<void>) => () => { close(); void run(work); };
  const update = (changes: SidebarItem) => api.updateSidebarItem({ ...target, changes }).then(saveLayout);
  const rename = () => {
    close(false);
    dialog({ title: isProject ? '编辑项目名称' : '重命名', value: name.slice(0, 100), confirm: value => update({ name: value }) });
  };
  const move: MenuItem = { label: '移至分区', nested: true, open: () => setSubmenu('section') };
  const pin: MenuItem = { label: item.pinned ? '取消置顶' : '置顶', shortcut: 'P', open: action(() => update({ pinned: !item.pinned })) };
  const copy = (label: string, part: 'name' | 'transcript' | 'id'): MenuItem => ({ label, open: action(async () => {
    await api.copyConversation({ taskId: id, part });
    notify('已复制到剪贴板');
  }) });
  const groups: MenuItem[][] = submenu === 'section' ? [[
    { label: '返回', open: () => setSubmenu(undefined) },
    { label: '默认分区', disabled: !item.sectionId, open: action(() => update({ sectionId: null })) },
    ...layout.sections.map(section => ({ label: section.name, disabled: item.sectionId === section.id,
      open: action(() => update({ sectionId: section.id })) })),
    { label: '新建分区…', open: () => {
      close(false);
      dialog({ title: '新建分区', value: '', confirm: async value => saveLayout(await api.createSidebarSection({ ...target, name: value })) });
    } },
  ]] : submenu === 'copy' ? [[
    { label: '返回', open: () => setSubmenu(undefined) },
    copy('复制名称', 'name'), copy('复制聊天记录', 'transcript'), copy('复制会话 ID', 'id'),
  ]] : isProject ? [
    [pin, { label: '编辑', shortcut: 'E', open: rename }],
    [move, { label: navigator.platform.includes('Mac') ? '在 Finder 中显示' : '在文件管理器中显示', shortcut: 'O', open: action(() => api.revealProject({ dir: id })) }],
    [{ label: '归档聊天', shortcut: 'A', open: action(async () => saveLayout(await api.archiveProjectChats({ dir: id }))) }],
    [{ label: '移除项目', danger: true, open: () => { close(false); removeProject(id); } }],
  ] : [
    [{ label: '重命名', shortcut: 'R', open: rename }, pin,
      { label: item.unread ? '标记为已读' : '标记为未读', shortcut: 'U', open: action(() => update({ unread: !item.unread })) },
      { label: '在新窗口中打开', shortcut: 'W', open: action(() => api.openConversationWindow({ taskId: id })) }, move],
    [{ label: '创建聊天分支', open: action(async () => {
      const { task } = await api.forkConversation({ taskId: id });
      saveLayout((await api.getSidebar()).layout);
      open(task);
    }) }],
    [{ label: '分享…', open: action(async () => { if (await api.exportConversation({ taskId: id })) notify('聊天记录已导出'); }) },
      { label: '复制', nested: true, open: () => setSubmenu('copy') }],
    [{ label: item.archived ? '取消归档' : '归档', shortcut: 'A', open: action(() => update({ archived: !item.archived })) },
      { label: '永久删除', danger: true, disabled: running, open: () => {
        close(false);
        dialog({ title: '永久删除', detail: `将删除「${name}」的本地聊天和撤销记录。项目文件不会被修改。`, danger: true,
          confirm: async () => { await api.deleteConversation({ taskId: id }); deleted(id); } });
      } }],
  ];

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    element.style.left = `${Math.max(8, Math.min(anchor.x, innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(anchor.y, innerHeight - element.offsetHeight - 8))}px`;
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [anchor, submenu]);

  return <div className="sidebar-menu-layer" onPointerDown={event => { if (event.target === event.currentTarget) close(); }}
    onContextMenu={event => event.preventDefault()}>
    <div className="sidebar-menu" role="menu" aria-label={isProject ? '项目操作' : '会话操作'} ref={menu} onKeyDown={event => {
      const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
      const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'Escape' || event.key === 'ArrowLeft') {
        if (submenu) setSubmenu(undefined); else close();
      } else if (event.key === 'ArrowDown') buttons[(active + 1) % buttons.length]?.focus();
      else if (event.key === 'ArrowUp') buttons[(active - 1 + buttons.length) % buttons.length]?.focus();
      else if (event.key === 'Home') buttons[0]?.focus();
      else if (event.key === 'End') buttons.at(-1)?.focus();
      else if (event.key === 'ArrowRight' && buttons[active]?.getAttribute('aria-haspopup') === 'menu') buttons[active].click();
      else if (event.key === 'Tab') close(false);
      else {
        const shortcut = groups.flat().find(row => !row.disabled && row.shortcut?.toLowerCase() === event.key.toLowerCase());
        if (!shortcut) return;
        shortcut.open?.();
      }
      event.preventDefault();
    }}>
      {groups.map((group, index) => <div role="group" className="sidebar-menu-group" key={index}>
        {group.map(row => <button type="button" role="menuitem" key={row.label} className={row.danger ? 'danger' : undefined}
          disabled={row.disabled} aria-haspopup={row.nested ? 'menu' : undefined} onClick={row.open}>
          <span>{row.label}</span>{row.nested || row.shortcut ? <small aria-hidden="true">{row.nested ? '›' : row.shortcut}</small> : null}
        </button>)}
      </div>)}
    </div>
  </div>;
}
