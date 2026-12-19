/** 电脑操控实时预览浮窗：跟随当前任务显示最新桌面/浏览器画面、动作状态、权限缺口与紧急停止按钮。 */

import { useEffect, useRef, useState } from 'react';
import { engineCall } from '../../bridge';
import './computerPip.css';

/** 引擎返回的电脑操控实时预览状态。 */
interface ComputerPreview {
  version: number;
  changed: boolean;
  appName?: string;
  action?: string;
  detail?: string;
  updatedAt?: string;
  imageBase64?: string;
}

/** 当前 macOS 电脑操控权限状态。 */
interface ComputerPermissions {
  supported: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  hint?: string;
}

/** 浮窗左上角位置。 */
interface PipPosition {
  x: number;
  y: number;
}

/** 浮窗位置持久化键；未设置时沿用右下角默认位置。 */
const POSITION_KEY = 'xingzhou.ui.computer-pip.v1';

/** 读取上次拖动保存的位置，损坏或缺失时返回 null。 */
function readStoredPosition(): PipPosition | null {
  try {
    const raw = window.localStorage.getItem(POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PipPosition>;
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null;
    if (!Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null;
    return { x: parsed.x, y: parsed.y };
  } catch {
    return null;
  }
}

/** 保存浮窗位置；传 null 表示清除记录、恢复默认右下角。 */
function writeStoredPosition(pos: PipPosition | null): void {
  try {
    if (pos) {
      window.localStorage.setItem(POSITION_KEY, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }));
    } else {
      window.localStorage.removeItem(POSITION_KEY);
    }
  } catch {
    // 忽略受限存储错误
  }
}

/** 将浮窗左上角限制在视口内，避免拖出屏幕后抓不回来。 */
function clampPosition(pos: PipPosition, width: number, height: number): PipPosition {
  const maxX = Math.max(0, window.innerWidth - width);
  const maxY = Math.max(0, window.innerHeight - height);
  return {
    x: Math.min(Math.max(pos.x, 0), maxX),
    y: Math.min(Math.max(pos.y, 0), maxY),
  };
}

interface ComputerPipProps {
  /** 当前任务是否涉及电脑操控（运行中且最近/正在使用桌面或浏览器工具）。 */
  active: boolean;
  /** 尚无预览帧时的兜底状态文案（如等待审批、活动提示）。 */
  status?: string;
}

/** 电脑操控实时预览与停止浮窗：默认在右下角，可按住拖动移动、双击复位并记住位置。 */
export function ComputerPip({ active, status }: ComputerPipProps) {
  const [preview, setPreview] = useState<ComputerPreview | null>(null);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [permTick, setPermTick] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [position, setPosition] = useState<PipPosition | null>(() => readStoredPosition());
  const [dragging, setDragging] = useState(false);
  const pipRef = useRef<HTMLElement | null>(null);
  const versionRef = useRef(0);
  const activeAtRef = useRef(0);

  // 浮窗出现或窗口尺寸变化时把已保存位置收回视口内。
  useEffect(() => {
    if (!active) return;
    const keepInViewport = () => {
      const el = pipRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setPosition((prev) => {
        if (!prev) return prev;
        const next = clampPosition(prev, rect.width, rect.height);
        return next.x === prev.x && next.y === prev.y ? prev : next;
      });
    };
    keepInViewport();
    window.addEventListener('resize', keepInViewport);
    return () => window.removeEventListener('resize', keepInViewport);
  }, [active]);

  useEffect(() => {
    if (!active) {
      versionRef.current = 0;
      setPreview(null);
      setStopping(false);
      setExpanded(false);
      setError('');
      return;
    }
    activeAtRef.current = Date.now() - 1500;
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await engineCall<ComputerPreview>('computer.preview', { since: versionRef.current });
        if (!live) return;
        if (res) {
          if (res.changed) {
            versionRef.current = res.version || 0;
            const updatedAt = res.updatedAt ? Date.parse(res.updatedAt) : 0;
            // 忽略上一个任务遗留的旧预览帧，只展示本次任务开始后更新的画面。
            if (!updatedAt || updatedAt >= activeAtRef.current) setPreview(res);
          } else if (res.version === 0 && versionRef.current !== 0) {
            versionRef.current = 0;
            setPreview(null);
          }
        }
        setError('');
      } catch (err) {
        if (live) setError(String(err));
      }
      if (live) timer = window.setTimeout(() => void tick(), 650);
    };
    void tick();
    return () => {
      live = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active]);

  // 从系统设置返回行舟时立即重新探测权限，避免浮窗残留「未授权」提示。
  useEffect(() => {
    if (!active) return;
    const refresh = () => setPermTick((n) => n + 1);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    engineCall<{ permissions: ComputerPermissions }>('computer.permissions', { prompt: false })
      .then((res) => {
        if (live && res?.permissions) setPerms(res.permissions);
      })
      .catch(() => {
        // 非 macOS 或模拟模式下静默忽略权限探测
      });
    return () => {
      live = false;
    };
  }, [active, permTick]);

  if (!active) return null;

  const missingAccessibility = Boolean(perms?.supported && !perms.accessibility);
  const missingScreen = Boolean(perms?.supported && !perms.screenRecording);
  const missingPermissions = missingAccessibility || missingScreen;
  const imageSrc = preview?.imageBase64 ? `data:image/png;base64,${preview.imageBase64}` : '';
  const headline = preview?.appName ? `正在操作 ${preview.appName}` : '正在操作电脑';
  const detail = preview?.detail || status || '等待界面画面…';

  async function openPermission(kind: 'accessibility' | 'screen') {
    try {
      await engineCall('computer.openSettings', { kind });
      setPermTick((n) => n + 1);
    } catch (err) {
      setError(String(err));
    }
  }

  async function stopComputer() {
    if (stopping) return;
    setStopping(true);
    try {
      await engineCall('computer.abort', {});
    } catch (err) {
      setError(String(err));
    } finally {
      window.setTimeout(() => setStopping(false), 1200);
    }
  }

  /** 按住浮窗非交互区域拖动来移动浮窗，松开后记住位置。 */
  function startDrag(event: React.PointerEvent<HTMLElement>) {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select')) return;
    const el = pipRef.current;
    if (!el) return;
    event.preventDefault();
    const rect = el.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let latest: PipPosition | null = null;
    setDragging(true);
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      // 小于 3px 视作点击，不切换定位方式
      if (!latest && Math.hypot(dx, dy) < 3) return;
      latest = clampPosition({ x: rect.left + dx, y: rect.top + dy }, rect.width, rect.height);
      setPosition(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('computer-pip-dragging');
      setDragging(false);
      if (latest) writeStoredPosition(latest);
    };
    document.body.classList.add('computer-pip-dragging');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  /** 双击标题栏恢复默认右下角位置。 */
  function resetPosition() {
    setPosition(null);
    writeStoredPosition(null);
  }

  return (
    <section
      ref={pipRef}
      className={`computer-pip ${dragging ? 'is-dragging' : ''}`}
      role="status"
      aria-label="电脑操控实时预览"
      style={position ? { left: position.x, top: position.y, right: 'auto', bottom: 'auto' } : undefined}
      onPointerDown={startDrag}
    >
      <header className="computer-pip-head" title="按住拖动浮窗，双击复位到右下角" onDoubleClick={resetPosition}>
        <span className="computer-pip-live" aria-hidden="true" />
        <strong>{headline}</strong>
      </header>
      <p className="computer-pip-detail" title={detail}>
        {detail}
      </p>
      {missingPermissions && (
        <div className="computer-pip-perm">
          <span>缺少{missingAccessibility ? '辅助功能' : '屏幕录制'}权限</span>
          <button type="button" className="btn-outline sm" onClick={() => void openPermission(missingAccessibility ? 'accessibility' : 'screen')}>
            去授权
          </button>
        </div>
      )}
      {imageSrc ? (
        <button
          type="button"
          className={`computer-pip-shot ${expanded ? 'is-expanded' : ''}`}
          title={expanded ? '点击缩小预览' : '点击放大预览'}
          onClick={() => setExpanded((v) => !v)}
        >
          <img src={imageSrc} alt="当前电脑操作画面" />
        </button>
      ) : (
        <div className="computer-pip-empty">等待界面画面…</div>
      )}
      {error && <p className="computer-pip-error">{error}</p>}
      <footer className="computer-pip-foot">
        <span>可随时停止 · ⌘⇧Esc 急停</span>
        <button type="button" className="computer-pip-stop" onClick={() => void stopComputer()} disabled={stopping}>
          {stopping ? '正在停止…' : '停止操控'}
        </button>
      </footer>
    </section>
  );
}
