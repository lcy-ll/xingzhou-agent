/** 工作台「画面」面板：轮询电脑操控实时预览帧，展示当前浏览器/桌面画面与动作状态。 */

import { useEffect, useRef, useState } from 'react';
import { engineCall } from '../../bridge';
import { IconEye, IconStop } from '../../components/Icons';

interface ComputerPreview {
  version: number;
  changed: boolean;
  appName?: string;
  action?: string;
  detail?: string;
  updatedAt?: string;
  imageBase64?: string;
}

interface ComputerPermissions {
  supported: boolean;
  accessibility: boolean;
  screenRecording: boolean;
}

/** 实时画面面板：无帧时显示等待状态，有帧时自适应展示最近一次桌面/浏览器截图。 */
export function ComputerPreviewPanel() {
  const [preview, setPreview] = useState<ComputerPreview | null>(null);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const versionRef = useRef(0);

  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const res = await engineCall<ComputerPreview>('computer.preview', { since: versionRef.current });
        if (!live) return;
        if (res) {
          if (res.changed) {
            versionRef.current = res.version || 0;
            setPreview(res);
          } else if (res.version === 0 && versionRef.current !== 0) {
            versionRef.current = 0;
            setPreview(null);
          }
        }
        setError('');
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : '读取画面失败');
      }
      if (live) timer = window.setTimeout(() => void tick(), 650);
    };
    void tick();
    return () => {
      live = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    let live = true;
    engineCall<{ permissions: ComputerPermissions }>('computer.permissions', { prompt: false })
      .then((res) => {
        if (live && res?.permissions) setPerms(res.permissions);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const missing =
    perms?.supported && (!perms.accessibility || !perms.screenRecording)
      ? !perms.accessibility
        ? '辅助功能未授权'
        : '屏幕录制未授权'
      : '';

  async function stopComputer() {
    if (stopping) return;
    setStopping(true);
    try {
      await engineCall('computer.abort', {});
    } catch (err) {
      setError(err instanceof Error ? err.message : '停止失败');
    } finally {
      window.setTimeout(() => setStopping(false), 1200);
    }
  }

  const src = preview?.imageBase64 ? `data:image/png;base64,${preview.imageBase64}` : '';
  const title = preview?.appName ? `正在操作 ${preview.appName}` : '电脑操控画面';

  return (
    <section className="workbench-panel" aria-label="电脑操控画面">
      <header className="workbench-panel-head">
        <div className="workbench-panel-title">
          <IconEye className="ico sm" />
          <strong>画面</strong>
          <small>{missing || preview?.detail || '浏览器 / 桌面实时预览'}</small>
        </div>
        <div className="workbench-panel-actions">
          <button type="button" className="btn-outline sm" disabled={stopping} onClick={() => void stopComputer()}>
            <IconStop className="ico sm" />
            <span>{stopping ? '停止中…' : '急停'}</span>
          </button>
        </div>
      </header>
      <div className="computer-preview-panel">
        {src ? (
          <>
            <div className="computer-preview-box">
              <img className="computer-preview-image" src={src} alt="当前电脑操作画面" />
            </div>
            <div className="computer-preview-meta">
              <strong>{title}</strong>
              {preview?.detail || preview?.action || '最近一次电脑操控预览'}
            </div>
          </>
        ) : (
          <div className="workbench-empty">
            <strong>还没有实时画面</strong>
            当行舟执行电脑操控或浏览器操控任务时，这里会显示最新画面与动作说明；右下角浮窗会同步提醒。
            {missing && <div>当前缺少权限：{missing}，请到「设置 → 智能体与工具」授权。</div>}
          </div>
        )}
        {error && <div className="insights-error">{error}</div>}
      </div>
    </section>
  );
}
