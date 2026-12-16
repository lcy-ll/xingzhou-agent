/** 底部悬浮输入区：项目选择/清除、截图与本地选图预览、IME 安全回车、模型与推理等级（含极致）切换。 */

import { useEffect, useRef, useState } from 'react';
import { arrayBufferToBase64, formatBytes } from '../format';
import { REASONING_TIERS } from '../types';
import type { DraftImage, ModelInfo, ProjectRecord, ReasoningTier } from '../types';
import { IconChat, IconChevronDown, IconClose, IconFolder, IconImage, IconSend, IconStop } from './Icons';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const MOCK_SCENARIOS = [
  { key: 'reply', label: '默认回复' },
  { key: 'search', label: '联网搜索' },
  { key: 'artifact', label: '文件改动与撤销' },
  { key: 'slow', label: '慢响应（测取消/忙碌）' },
  { key: 'failure', label: '模拟失败' },
];

async function filesToDraftImages(files: File[]): Promise<{ valid: DraftImage[]; error?: string }> {
  const valid: DraftImage[] = [];
  let error: string | undefined;
  for (const file of files) {
    const mediaType = file.type || '';
    if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
      error = `不支持的图片格式（${mediaType || file.name}），仅支持 PNG、JPEG、WebP 和 GIF。`;
      continue;
    }
    const buf = await file.arrayBuffer();
    const dataBase64 = arrayBufferToBase64(buf);
    valid.push({
      localId: `att-${crypto.randomUUID().slice(0, 8)}`,
      mediaType,
      dataBase64,
      sizeBytes: buf.byteLength,
      filename: file.name || '粘贴截图.png',
      previewUrl: `data:${mediaType};base64,${dataBase64}`,
    });
  }
  return { valid, error };
}

interface ComposerProps {
  mode: string;
  canSend: boolean;
  isRunning: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  models: ModelInfo[];
  activeModelId: string | null;
  reasoningOverride: ReasoningTier;
  draftText: string;
  draftImages: DraftImage[];
  onDraftTextChange: (text: string) => void;
  onAddImages: (images: DraftImage[]) => void;
  onRemoveImage: (localId: string) => void;
  onSelectProject: (projectId: string | null) => void;
  onPickNewProject: () => void;
  onSelectModel: (modelId: string) => void;
  onSelectReasoning: (tier: ReasoningTier) => void;
  onSend: (scenario?: string) => void;
  onCancel: () => void;
  onWarn: (message: string) => void;
}

export function Composer({
  mode,
  canSend,
  isRunning,
  projects,
  activeProject,
  models,
  activeModelId,
  reasoningOverride,
  draftText,
  draftImages,
  onDraftTextChange,
  onAddImages,
  onRemoveImage,
  onSelectProject,
  onPickNewProject,
  onSelectModel,
  onSelectReasoning,
  onSend,
  onCancel,
  onWarn,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [openMenu, setOpenMenu] = useState<'project' | 'model' | 'reasoning' | null>(null);
  const [scenario, setScenario] = useState('reply');
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(40, el.scrollHeight))}px`;
  }, [draftText]);

  useEffect(() => {
    if (!openMenu) return;
    const onOutside = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [openMenu]);

  const activeModel = models.find((m) => m.id === activeModelId) || null;
  const effectiveReasoning = reasoningOverride || (activeModel?.reasoningEffort as ReasoningTier) || '';
  const reasoningLabel = REASONING_TIERS.find((t) => t.value === effectiveReasoning)?.label || '默认';
  const hasContent = draftText.trim().length > 0 || draftImages.length > 0;

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) return;
    e.preventDefault();
    const { valid, error } = await filesToDraftImages(imageFiles);
    if (error) onWarn(error);
    if (valid.length > 0) onAddImages(valid);
  };

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || []);
    e.target.value = '';
    if (list.length === 0) return;
    const { valid, error } = await filesToDraftImages(list);
    if (error) onWarn(error);
    if (valid.length > 0) onAddImages(valid);
  };

  const triggerSend = () => {
    if (!canSend || isRunning || !hasContent) return;
    onSend(mode === 'mock' ? scenario : undefined);
  };

  return (
    <div className="composer-dock" ref={menuWrapRef}>
      <div className="composer-card">
        {/* 顶行：项目切换胶囊 + mock 场景选择 */}
        <div className="composer-top">
          <div className="dropdown-anchor">
            <button
              type="button"
              className={`composer-pill ${activeProject ? 'bound' : ''}`}
              onClick={() => setOpenMenu((m) => (m === 'project' ? null : 'project'))}
              title={activeProject?.path || '点击选择本地项目目录'}
            >
              {activeProject ? <IconFolder /> : <IconChat />}
              <span>{activeProject ? activeProject.name : '选择项目'}</span>
              <IconChevronDown className="ico chevron" />
            </button>

            {openMenu === 'project' && (
              <div className="popover-card menu-popover up-left">
                <button
                  type="button"
                  className={`menu-row ${!activeProject ? 'chosen' : ''}`}
                  onClick={() => {
                    onSelectProject(null);
                    setOpenMenu(null);
                  }}
                >
                  <span>不在项目中工作（清除项目）</span>
                </button>
                {projects.length > 0 && <div className="menu-divider" />}
                {projects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`menu-row ${activeProject?.id === p.id ? 'chosen' : ''}`}
                    onClick={() => {
                      onSelectProject(p.id);
                      setOpenMenu(null);
                    }}
                  >
                    <div className="menu-row-main">
                      <span>{p.name}</span>
                      <small>{p.path}</small>
                    </div>
                  </button>
                ))}
                <div className="menu-divider" />
                <button
                  type="button"
                  className="menu-row accent"
                  onClick={() => {
                    setOpenMenu(null);
                    onPickNewProject();
                  }}
                >
                  <IconFolder />
                  <span>选择本地项目文件夹…</span>
                </button>
              </div>
            )}
          </div>

          {mode === 'mock' && (
            <select
              className="mock-scenario-select"
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
              aria-label="模拟场景"
            >
              {MOCK_SCENARIOS.map((s) => (
                <option key={s.key} value={s.key}>
                  模拟：{s.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* 待发图片预览行 */}
        {draftImages.length > 0 && (
          <div className="draft-image-strip">
            {draftImages.map((img) => (
              <div key={img.localId} className="draft-thumb" title={`${img.filename} · ${formatBytes(img.sizeBytes)}`}>
                <img src={img.previewUrl} alt={img.filename} />
                <button
                  type="button"
                  className="draft-thumb-remove"
                  aria-label={`移除 ${img.filename}`}
                  onClick={() => onRemoveImage(img.localId)}
                >
                  <IconClose />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 主输入文本框（IME 安全回车） */}
        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          value={draftText}
          placeholder="输入消息，可直接 ⌘V 粘贴截图…（Enter 发送，Shift+Enter 换行）"
          onChange={(e) => onDraftTextChange(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              triggerSend();
            }
          }}
        />

        {/* 底部操作栏：选图、模型切换、推理等级（含极致）、发送/停止 */}
        <div className="composer-foot">
          <div className="composer-foot-left">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => void handleFileInput(e)}
            />
            <button
              type="button"
              className="composer-ghost-btn"
              onClick={() => fileInputRef.current?.click()}
              title="选择本地图片（最多 4 张，单张 ≤ 3 MiB）"
            >
              <IconImage />
              <span>图片</span>
            </button>
          </div>

          <div className="composer-foot-right">
            {/* 模型选择器 */}
            <div className="dropdown-anchor">
              <button
                type="button"
                className="composer-ghost-btn"
                onClick={() => setOpenMenu((m) => (m === 'model' ? null : 'model'))}
                disabled={models.length === 0}
              >
                <span className="truncate-label">
                  {activeModel ? `${activeModel.name}${activeModel.supportsImage ? '' : '（纯文本）'}` : '未配置模型'}
                </span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'model' && models.length > 0 && (
                <div className="popover-card menu-popover up-right">
                  {models.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`menu-row ${m.id === activeModelId ? 'chosen' : ''}`}
                      onClick={() => {
                        onSelectModel(m.id);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="menu-row-main">
                        <span>{m.name}</span>
                        <small>{m.supportsImage ? '支持视觉' : '纯文本'}</small>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 推理等级选择器（含极致） */}
            <div className="dropdown-anchor">
              <button
                type="button"
                className={`composer-ghost-btn ${reasoningOverride ? 'accent-text' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'reasoning' ? null : 'reasoning'))}
                title="切换本次发送的推理等级（含「极致」）"
              >
                <span>推理：{reasoningLabel}</span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'reasoning' && (
                <div className="popover-card menu-popover up-right">
                  <div className="menu-title">推理等级</div>
                  {REASONING_TIERS.map((tier) => (
                    <button
                      key={tier.value || 'default'}
                      type="button"
                      className={`menu-row ${reasoningOverride === tier.value ? 'chosen' : ''}`}
                      onClick={() => {
                        onSelectReasoning(tier.value);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="menu-row-main">
                        <span>{tier.label}</span>
                        <small>{tier.desc}</small>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {isRunning ? (
              <button type="button" className="stop-btn" onClick={onCancel}>
                <IconStop />
                <span>停止</span>
              </button>
            ) : (
              <button type="button" className="send-btn" disabled={!canSend || !hasContent} onClick={triggerSend}>
                <IconSend />
                <span>发送</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
