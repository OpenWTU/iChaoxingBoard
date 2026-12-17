import * as cheerio from 'cheerio';

const IMAGE_BASE_URL = 'https://mooc1.chaoxing.com/mooc-ans/';

export function normalizeImageUrl(src: string): string | null {
  const raw = src.trim();
  if (!raw || /^javascript:/i.test(raw)) return null;
  if (/^data:image\/(?:svg\+xml|image\/svg\+xml)/i.test(raw)) return null;
  if (raw.startsWith('data:image/')) return raw;
  if (/^data:/i.test(raw)) return null;
  try {
    const url = raw.startsWith('//') ? `https:${raw}` : new URL(raw, IMAGE_BASE_URL).toString();
    return /^https?:\/\//i.test(url) ? url : null;
  } catch { return null; }
}

/** 提取题干/选项里的内容图片；只收图片地址，真正下载与转 base64 在调用多模态接口时进行。 */
export function extractImageUrls($: cheerio.CheerioAPI, root: any): string[] {
  const out = new Set<string>();
  $(root).find('img').each((_, el) => {
    const img = $(el);
    const width = Number(img.attr('width') || 0);
    const height = Number(img.attr('height') || 0);
    if ((width && width <= 16) || (height && height <= 16)) return;
    const src = img.attr('data-src') || img.attr('data-original') || img.attr('src') || '';
    const url = normalizeImageUrl(src);
    if (url) out.add(url);
  });
  // 少数题目用 div 的背景图放公式或图片
  $(root).find('[style*="url("]').each((_, el) => {
    const style = $(el).attr('style') || '';
    for (const match of style.matchAll(/url\(["']?([^"')]+)["']?\)/gi)) {
      const url = normalizeImageUrl(match[1]);
      if (url) out.add(url);
    }
  });
  return [...out].slice(0, 8);
}
