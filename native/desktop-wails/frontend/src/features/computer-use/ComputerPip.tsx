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

interface ComputerPipProps {
  /** 当前任务是否涉及电脑操控（运行中且最近/正在使用桌面或浏览器工具）。 */
  active: boolean;
  /** 尚无预览帧时的兜底状态文案（如等待审批、活动提示）。 */
  status?: string;
}

/** 固定在右下角的电脑操控实时预览与停止浮窗。 */
export function ComputerPip({ active, status }: ComputerPipProps) {
  const [preview, setPreview] = useState<ComputerPreview | null>(null);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [permTick, setPermTick] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const versionRef = useRef(0);
  const activeAtRef = useRef(0);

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

  return (
    <section className="computer-pip" role="status" aria-label="电脑操控实时预览">
      <header className="computer-pip-head">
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
