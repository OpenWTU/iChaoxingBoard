/**
 * Host-scoped CookieJar（吸收 2026 flutter_chaoxing 0.3.0 协议适配）：
 * - 学习通 passport2-api / passport2 / mooc1 / mooc2-ans 会各自下发独立的 JSESSIONID、route 等会话 Cookie；
 *   把 API 域名的 JSESSIONID/route 发送到 Web 域名会触发 tengine 返回 403。
 * - 本类对主机敏感 Cookie（JSESSIONID、route、SERVERID 等）按 host 隔离存储，
 *   同时保持共享身份 Cookie（UID/_uid/uf/vc3/_d/fid/k8s/lv 等）在 *.chaoxing.com 间互通，
 *   并 100% 兼容原有 map / header() / toJSON() 接口。
 */

const HOST_SCOPED_COOKIES = new Set([
  'jsessionid',
  'route',
  'serverid',
  'acw_tc',
  'alicloud_waf',
]);

function normalizeHost(urlOrHost?: string): string {
  if (!urlOrHost) return '';
  try {
    if (urlOrHost.includes('://')) return new URL(urlOrHost).hostname.toLowerCase();
    return urlOrHost.trim().toLowerCase();
  } catch {
    return '';
  }
}

export class CookieJar {
  /** 共享 Cookie 视图（保持向后兼容，供序列化与旧代码读取）。 */
  map = new Map<string, string>();
  /** 主机隔离 Cookie：host -> Map<name, value> */
  private hostMap = new Map<string, Map<string, string>>();

  constructor(init?: string | Record<string, string>) {
    if (typeof init === 'string') this.setFromString(init);
    else if (init) for (const [k, v] of Object.entries(init)) this.map.set(k, v);
  }

  setFromString(cookie: string, urlOrHost?: string): void {
    const host = normalizeHost(urlOrHost);
    for (const pair of String(cookie || '').split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!name) continue;
      if (host && HOST_SCOPED_COOKIES.has(name.toLowerCase())) {
        this.setHostCookie(host, name, value);
      } else {
        this.map.set(name, value);
      }
    }
  }

  private setHostCookie(host: string, name: string, value: string): boolean {
    let bucket = this.hostMap.get(host);
    if (!bucket) {
      bucket = new Map();
      this.hostMap.set(host, bucket);
    }
    if (bucket.get(name) === value) return false;
    bucket.set(name, value);
    return true;
  }

  private deleteHostCookie(host: string, name: string): boolean {
    const bucket = this.hostMap.get(host);
    if (!bucket) return false;
    return bucket.delete(name);
  }

  addFromResponse(res: Response, requestUrl?: string): boolean {
    const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const reqHost = normalizeHost(requestUrl);
    let changed = false;
    const now = Date.now();
    for (const item of raw) {
      const parts = item.split(';');
      const pair = parts[0];
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!name) continue;
      let expired = !value;
      let explicitDomain = '';
      for (const attr of parts.slice(1)) {
        const eq = attr.indexOf('=');
        if (eq <= 0) continue;
        const k = attr.slice(0, eq).trim().toLowerCase();
        const v = attr.slice(eq + 1).trim();
        if (k === 'max-age') {
          const sec = Number(v);
          if (Number.isFinite(sec) && sec <= 0) expired = true;
        } else if (k === 'expires') {
          const ts = Date.parse(v);
          if (Number.isFinite(ts) && ts <= now) expired = true;
        } else if (k === 'domain') {
          explicitDomain = v.replace(/^\./, '').toLowerCase();
        }
      }

      // 若未指定泛域名 Domain 且属于主机敏感 Cookie（JSESSIONID/route 等），按请求 host 隔离存储
      const isBroadDomain = explicitDomain === 'chaoxing.com' || explicitDomain === 'cldisk.com' || explicitDomain === 'ananas.com';
      const isHostScoped = Boolean(reqHost) && !isBroadDomain && HOST_SCOPED_COOKIES.has(name.toLowerCase());

      if (isHostScoped) {
        if (expired) {
          if (this.deleteHostCookie(reqHost, name)) changed = true;
        } else if (this.setHostCookie(reqHost, name, value)) {
          changed = true;
        }
        // 同时仅当共享表尚无该键时做回填，保证旧调用方 jar.header() 仍可用
        if (!expired && !this.map.has(name)) {
          this.map.set(name, value);
          changed = true;
        }
      } else {
        if (expired) {
          if (this.map.delete(name)) changed = true;
          if (reqHost && this.deleteHostCookie(reqHost, name)) changed = true;
        } else if (this.map.get(name) !== value) {
          this.map.set(name, value);
          changed = true;
        }
      }
    }
    return changed;
  }

  /** 返回发往指定 URL 的 Cookie 头：合并共享 Cookie 与该主机的隔离 Cookie。 */
  headerFor(urlOrHost: string): string {
    const host = normalizeHost(urlOrHost);
    const merged = new Map<string, string>();
    const hostBucket = host ? this.hostMap.get(host) : undefined;
    for (const [k, v] of this.map.entries()) {
      // 若已记录其他主机的隔离 Cookie，避免把陌生主机的 JSESSIONID/route 发到当前主机
      if (host && HOST_SCOPED_COOKIES.has(k.toLowerCase())) {
        if (hostBucket) continue;
        // 若存在任何主机隔离记录但当前主机没有，说明这是其他主机下发的会话 Cookie，不跨主机泄漏
        if (this.hostMap.size > 0) continue;
      }
      merged.set(k, v);
    }
    if (hostBucket) {
      for (const [k, v] of hostBucket.entries()) merged.set(k, v);
    }
    return [...merged.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** 导出适用于某一主机的扁平 Cookie 对象（浏览器/隐藏 WebView 注入时保持该主机自己的会话）。 */
  toJSONForHost(urlOrHost: string): Record<string, string> {
    const header = this.headerFor(urlOrHost);
    const out: Record<string, string> = {};
    for (const pair of header.split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      if (name) out[name] = pair.slice(idx + 1).trim();
    }
    return out;
  }

  /** 持久化用：按主机隔离的 Cookie 快照（与共享的 map 一起写入保险库）。 */
  hostSnapshot(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    for (const [host, bucket] of this.hostMap.entries()) {
      out[host] = Object.fromEntries(bucket.entries());
    }
    return out;
  }

  /** 从保险库恢复按主机隔离的 Cookie。 */
  setHostSnapshot(snapshot: Record<string, Record<string, string>> | null | undefined): void {
    this.hostMap.clear();
    if (!snapshot || typeof snapshot !== 'object') return;
    for (const [rawHost, bucket] of Object.entries(snapshot)) {
      const host = normalizeHost(rawHost);
      if (!host || !bucket || typeof bucket !== 'object') continue;
      const next = new Map<string, string>();
      for (const [name, value] of Object.entries(bucket)) {
        if (name && value != null && value !== '') next.set(name, String(value));
      }
      if (next.size) this.hostMap.set(host, next);
    }
  }

  /** 读取当前持久化的主机隔离 Cookie（用于 Playwright 验证窗口等按域名注入）。 */
  hostCookieEntries(): Array<{ host: string; name: string; value: string }> {
    const out: Array<{ host: string; name: string; value: string }> = [];
    for (const [host, bucket] of this.hostMap.entries()) {
      for (const [name, value] of bucket.entries()) out.push({ host, name, value });
    }
    return out;
  }

  header(): string {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  get(name: string, urlOrHost?: string): string | undefined {
    const host = normalizeHost(urlOrHost);
    if (host) {
      const val = this.hostMap.get(host)?.get(name);
      if (val !== undefined) return val;
    }
    return this.map.get(name);
  }

  toJSON(): Record<string, string> { return Object.fromEntries(this.map.entries()); }

  clear(): void {
    this.map.clear();
    this.hostMap.clear();
  }
}
