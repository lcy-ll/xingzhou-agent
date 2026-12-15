import { randomUUID } from 'node:crypto';
import type { ModelAdapter } from '@xingzhou/engine';
import { maxChatImageBytes, maxChatImages } from '../shared/chat-images';

export type ChatImages = Record<string, string>;

const imageData = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const maxImageDataLength = 4 * Math.ceil(maxChatImageBytes / 3) + 32;
const maxRequestImages = 8;

export function readChatImages(images: unknown): ChatImages {
  if (images === undefined) return {};
  if (!Array.isArray(images) || images.length > maxChatImages) {
    throw new Error(`每条消息最多添加 ${maxChatImages} 张图片。`);
  }
  return Object.fromEntries(images.map(image => {
    if (typeof image !== 'string' || image.length > maxImageDataLength || !imageData.test(image)
        || Buffer.byteLength(image.slice(image.indexOf(',') + 1), 'base64') > maxChatImageBytes) {
      throw new Error('图片格式无效或超过 3 MB。请选择 PNG、JPEG、WebP 或 GIF 图片。');
    }
    return [randomUUID(), image];
  }));
}

export function withChatImages(model: ModelAdapter, lookup: (ids: readonly string[]) => ChatImages): ModelAdapter {
  return {
    id: model.id,
    stream(request) {
      const ids = request.messages.flatMap(message => message.imageIds ?? []).slice(-maxRequestImages);
      if (!ids.length) return model.stream(request);
      const images = lookup(ids);
      if (ids.some(id => !images[id])) throw new Error('会话中的图片无法读取，请重新粘贴后发送。');
      return model.stream({
        ...request,
        messages: request.messages.map(message => {
          if (!message.imageIds?.length) return message;
          const imageUrls = message.imageIds.flatMap(id => images[id] ? [images[id]] : []);
          const content = message.content || (imageUrls.length ? '' : '（早期图片）');
          return { ...message, content, imageUrls };
        }),
      });
    },
  };
}
