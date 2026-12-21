import type { ChaoxingClient } from '../../chaoxing/client.ts';

/**
 * 题目图片下载与 Base64 转换（吸收 ocsjs 2026-09 会话级图片 LRU 缓存优化）：
 * 多次投票采样或复核同一道图片题时直接复用内存 LRU 缓存，避免重复请求学习通图片服务器。
 */

const IMAGE_LRU_MAX = 64;
const imageDataUrlCache = new Map<string, string>();

export function clearQuestionImageCache(): void {
  imageDataUrlCache.clear();
}

export function questionImageCacheSize(): number {
  return imageDataUrlCache.size;
}

function getCachedImage(url: string): string | undefined {
  const hit = imageDataUrlCache.get(url);
  if (hit === undefined) return undefined;
  imageDataUrlCache.delete(url);
  imageDataUrlCache.set(url, hit);
  return hit;
}

function setCachedImage(url: string, dataUrl: string): void {
  if (imageDataUrlCache.size >= IMAGE_LRU_MAX) {
    const oldest = imageDataUrlCache.keys().next().value;
    if (oldest !== undefined) imageDataUrlCache.delete(oldest);
  }
  imageDataUrlCache.set(url, dataUrl);
}

export async function questionImageToDataUrl(client: ChaoxingClient | undefined, url: string): Promise<string> {
  if (url.startsWith('data:image/')) {
    if (!/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(url)) throw new Error('图片格式不支持');
    if (url.length > 5.5 * 1024 * 1024) throw new Error('图片过大（>4MB）');
    return url;
  }
  const cached = getCachedImage(url);
  if (cached) return cached;
  if (!client) throw new Error('缺少可下载图片的登录会话');
  const image = await client.fetchBinary(url);
  if (image.buffer.length > 4 * 1024 * 1024) throw new Error('图片过大（>4MB）');
  if (!/^image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(image.contentType)) throw new Error('图片格式不支持');
  const mime = image.contentType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : image.contentType;
  const dataUrl = `data:${mime};base64,${image.buffer.toString('base64')}`;
  setCachedImage(url, dataUrl);
  return dataUrl;
}
