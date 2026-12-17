/** 草稿图片附件转换工具：校验图片类型并转为可预览与传输的 Base64 结构。 */

import type { DraftImage } from './types';
import { arrayBufferToBase64 } from './format';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** 校验用户选择或粘贴的图片文件列表，并转换为带预览地址的草稿图片对象。 */
export async function filesToDraftImages(files: File[]): Promise<{ valid: DraftImage[]; error?: string }> {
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
