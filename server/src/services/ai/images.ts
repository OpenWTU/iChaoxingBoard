import type { ChaoxingClient } from '../../chaoxing/client.ts';

export async function questionImageToDataUrl(client: ChaoxingClient | undefined, url: string): Promise<string> {
  if (url.startsWith('data:image/')) {
    if (!/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(url)) throw new Error('图片格式不支持');
    if (url.length > 5.5 * 1024 * 1024) throw new Error('图片过大（>4MB）');
    return url;
  }
  if (!client) throw new Error('缺少可下载图片的登录会话');
  const image = await client.fetchBinary(url);
  if (image.buffer.length > 4 * 1024 * 1024) throw new Error('图片过大（>4MB）');
  if (!/^image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(image.contentType)) throw new Error('图片格式不支持');
  const mime = image.contentType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : image.contentType;
  return `data:${mime};base64,${image.buffer.toString('base64')}`;
}
