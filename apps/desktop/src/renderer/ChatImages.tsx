import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { chatImageMediaTypes, maxChatImageBytes, maxChatImages } from '../shared/chat-images';
import { errorText } from './format';

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取图片。'));
    reader.onerror = () => reject(reader.error ?? new Error('无法读取图片。'));
    reader.readAsDataURL(file);
  });
}

export function useChatImageDraft() {
  const [images, setImages] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const revision = useRef(0);
  const busy = useRef(false);

  function reset() {
    revision.current++;
    busy.current = false;
    setReading(false);
    setImages([]);
    setError('');
  }

  async function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboard = event.clipboardData;
    const files = Array.from(clipboard.files).filter(file => file.type.startsWith('image/'));
    if (!files.length) {
      for (const item of clipboard.items) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    event.preventDefault();
    if (busy.current) return;
    if (files.length + images.length > maxChatImages) {
      setError(`每条消息最多添加 ${maxChatImages} 张图片。`);
      return;
    }
    if (files.some(file => !chatImageMediaTypes.some(type => type === file.type) || file.size === 0 || file.size > maxChatImageBytes)) {
      setError('请粘贴 3 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。');
      return;
    }

    const operation = revision.current;
    busy.current = true;
    setReading(true);
    setError('');
    try {
      const pasted = await Promise.all(files.map(readImage));
      if (operation === revision.current) setImages(previous => [...previous, ...pasted]);
    } catch (cause) {
      if (operation === revision.current) setError(errorText(cause));
    } finally {
      if (operation === revision.current) {
        busy.current = false;
        setReading(false);
      }
    }
  }

  return {
    images, reading, error, reset, paste,
    remove(index: number) {
      setImages(previous => previous.filter((_, position) => position !== index));
      setError('');
    },
  };
}

export function DraftImages({ images, remove, disabled }: {
  images: string[]; remove: (index: number) => void; disabled: boolean;
}) {
  if (!images.length) return null;
  return <div className="draft-images" role="group" aria-label="待发送的图片">
    {images.map((image, index) => <div key={index} className="draft-image">
      <img src={image} alt={`待发送图片 ${index + 1}`} />
      <button type="button" aria-label={`移除图片 ${index + 1}`} disabled={disabled} onClick={() => remove(index)}>×</button>
    </div>)}
  </div>;
}

export function ConversationImages({ taskId, ids, onLoad }: {
  taskId: string; ids: string[]; onLoad: () => void;
}) {
  const [images, setImages] = useState<Record<string, string>>();
  useEffect(() => {
    let cancelled = false;
    window.desktopTasks.getChatImages({ taskId, ids }).then(result => {
      if (!cancelled) setImages(result);
    }).catch(() => {
      if (!cancelled) setImages({});
    });
    return () => { cancelled = true; };
  }, [taskId, ids]);
  return <div className="conversation-images" role="group" aria-label="消息图片">
    {ids.map((id, index) => images?.[id]
      ? <img key={id} src={images[id]} alt={`图片 ${index + 1}`} onLoad={onLoad} />
      : <span key={id} className="image-placeholder">{images ? '图片无法读取' : '正在加载图片…'}</span>)}
  </div>;
}
