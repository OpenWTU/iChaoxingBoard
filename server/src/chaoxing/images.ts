import * as cheerio from 'cheerio';

const IMAGE_BASE_URL = 'https://mooc1.chaoxing.com/mooc-ans/';

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;     // CGNAT 100.64/10
  if (a === 169 && b === 254) return true;                 // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;        // private
  if (a === 192 && b === 168) return true;                 // private
  return false;
}

function ipv4FromHexGroups(parts: string[]): string | null {
  if (parts.length !== 2 || !parts.every((p) => /^[0-9a-f]{1,4}$/i.test(p))) return null;
  const hi = parseInt(parts[0], 16) || 0;
  const lo = parseInt(parts[1], 16) || 0;
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** URL.hostname 对 IPv6 会保留方括号；同时处理 IPv4 映射/6to4/NAT64 里夹带的私网地址。 */
function isBlockedImageHost(rawHostname: string): boolean {
  let host = rawHostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/%.*$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isPrivateIpv4(host)) return true;
  if (!host.includes(':')) return false;
  if (host === '::' || host === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;       // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;       // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/i.test(host)) return true;          // multicast
  const mapped = host.match(/^::ffff:(.+)$/i);
  if (mapped) {
    const tail = mapped[1];
    if (isPrivateIpv4(tail)) return true;
    const embedded = ipv4FromHexGroups(tail.split(':').filter(Boolean));
    if (embedded && isPrivateIpv4(embedded)) return true;
  }
  if (/^64:ff9b:/i.test(host)) {
    // URL 解析会把 NAT64 内嵌的 IPv4 规范化为十六进制分组（如 64:ff9b::7f00:1）。
    const groups = host.slice('64:ff9b:'.length).split(':').filter(Boolean);
    const embedded = ipv4FromHexGroups(groups.slice(-2));
    if (embedded && isPrivateIpv4(embedded)) return true;
  }
  // 6to4 2002:V4ADDR::/48
  const six = host.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
  if (six) {
    const hi = parseInt(six[1], 16) || 0;
    const lo = parseInt(six[2], 16) || 0;
    if (isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)) return true;
  }
  return false;
}

export function normalizeImageUrl(src: string): string | null {
  const raw = src.trim();
  if (!raw || /^javascript:/i.test(raw)) return null;
  if (/^data:image\/(?:svg\+xml|image\/svg\+xml)/i.test(raw)) return null;
  if (raw.startsWith('data:image/')) return raw;
  if (/^data:/i.test(raw)) return null;
  try {
    const resolved = new URL(raw.startsWith('//') ? `https:${raw}` : raw, IMAGE_BASE_URL);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    if (isBlockedImageHost(resolved.hostname)) return null;
    return resolved.toString();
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
