/**
 * 旧版 WebView 兼容：Android 11 自带的 Chromium 83 不支持 flex 布局的 gap，
 * 样式里的 gap 会被忽略，按钮图标、课程统计、排名明细、筛选条等会挤成一团。
 * 检测到不支持时，按计算后的 gap 给直接子项补 margin（同时兼容夹在元素之间的文本节点），
 * 并在 DOM / 窗口变化后重算；现代浏览器支持原生 flex gap，直接跳过。
 */

type ChangedMap = Map<HTMLElement, Map<string, string>>;

const changed: ChangedMap = new Map();
let installed = false;
let timer: number | null = null;
let lastPatched = -1;

function parsePx(value: string | null | undefined): number {
  if (!value) return 0;
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function resolveGap(cs: CSSStyleDeclaration): [number, number] {
  let row = parsePx(cs.rowGap);
  let col = parsePx(cs.columnGap);
  if (row <= 0 && col <= 0) {
    // 部分旧内核只暴露 gap 简写；解析后同样能得到正确间距。
    const raw = (cs.getPropertyValue('gap') || '').trim();
    const parts = raw.split(/\s+/).filter(Boolean).map(parsePx);
    if (parts.length === 1) { row = parts[0]; col = parts[0]; }
    else if (parts.length >= 2) { row = parts[0]; col = parts[1]; }
  }
  return [row, col];
}

function restore(): void {
  changed.forEach((props, el) => {
    props.forEach((prev, name) => {
      if (prev) el.style.setProperty(name, prev);
      else el.style.removeProperty(name);
    });
  });
  changed.clear();
}

function addGap(el: HTMLElement, side: 'left' | 'right' | 'top' | 'bottom', px: number): boolean {
  if (!(px > 0)) return false;
  const prop = `margin-${side}`;
  let props = changed.get(el);
  if (!props) {
    props = new Map();
    changed.set(el, props);
  }
  if (!props.has(prop)) {
    const base = el.style.getPropertyValue(prop);
    props.set(prop, base);
    // 页面主动写的非零内联 margin（例如 margin-left:auto）不覆盖，避免打乱对齐。
    if (base && base !== '0px' && base !== '0') return false;
  } else {
    const base = props.get(prop) || '';
    if (base && base !== '0px' && base !== '0') return false;
  }
  el.style.setProperty(prop, `${Math.round(px * 100) / 100}px`);
  return true;
}

function hasTextBefore(el: Element): boolean {
  let n: Node | null = el.previousSibling;
  while (n) {
    if (n.nodeType === 3) {
      if ((n.nodeValue || '').trim()) return true;
    } else if (n.nodeType === 1) {
      return false;
    }
    n = n.previousSibling;
  }
  return false;
}

function hasTextAfter(el: Element): boolean {
  let n: Node | null = el.nextSibling;
  while (n) {
    if (n.nodeType === 3) {
      if ((n.nodeValue || '').trim()) return true;
    } else if (n.nodeType === 1) {
      return false;
    }
    n = n.nextSibling;
  }
  return false;
}

function visibleChildren(el: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    const kid = c as HTMLElement;
    let cs: CSSStyleDeclaration;
    try { cs = getComputedStyle(kid); } catch { continue; }
    if (cs.position === 'absolute' || cs.position === 'fixed') continue;
    if (cs.display === 'none') continue;
    out.push(kid);
  }
  return out;
}

function scan(): void {
  if (!document.body) return;
  restore();
  let patched = 0;
  const all = document.body.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i] as HTMLElement;
    let cs: CSSStyleDeclaration;
    try { cs = getComputedStyle(el); } catch { continue; }
    if (cs.display !== 'flex' && cs.display !== 'inline-flex') continue;
    const [rowGap, colGap] = resolveGap(cs);
    if (!(rowGap > 0) && !(colGap > 0)) continue;
    const kids = visibleChildren(el);
    if (!kids.length) continue;

    const dir = cs.flexDirection || 'row';
    const wrap = cs.flexWrap || 'nowrap';
    let applied = false;

    if (dir.indexOf('column') === 0) {
      const reverse = dir.indexOf('reverse') >= 0;
      const vGap = rowGap > 0 ? rowGap : colGap;
      kids.forEach((kid, k) => {
        if (reverse) {
          if (k > 0 || hasTextBefore(kid)) applied = addGap(kid, 'bottom', vGap) || applied;
          if (hasTextAfter(kid)) applied = addGap(kid, 'top', vGap) || applied;
        } else {
          if (k > 0 || hasTextBefore(kid)) applied = addGap(kid, 'top', vGap) || applied;
          if (hasTextAfter(kid)) applied = addGap(kid, 'bottom', vGap) || applied;
        }
      });
    } else {
      const reverse = dir.indexOf('reverse') >= 0;
      const innerSide: 'left' | 'right' = reverse ? 'right' : 'left';
      const outerSide: 'left' | 'right' = reverse ? 'left' : 'right';
      const hGap = colGap > 0 ? colGap : rowGap;

      if (wrap !== 'nowrap' && rowGap > 0 && kids.length > 1) {
        // 换行容器：先按视觉行分组，行内补水平间距，换行后的行补垂直间距。
        const lines: number[][] = [];
        let lineBottom = -Infinity;
        for (let k = 0; k < kids.length; k++) {
          const rect = kids[k].getBoundingClientRect();
          if (!lines.length || rect.top >= lineBottom - 0.5) {
            lines.push([k]);
            lineBottom = rect.bottom;
          } else {
            lines[lines.length - 1].push(k);
            if (rect.bottom > lineBottom) lineBottom = rect.bottom;
          }
        }
        lines.forEach((line, li) => {
          line.forEach((k, pi) => {
            const kid = kids[k];
            if (pi > 0 || (li === 0 && pi === 0 && hasTextBefore(kid))) applied = addGap(kid, innerSide, hGap) || applied;
            if (hasTextAfter(kid)) applied = addGap(kid, outerSide, hGap) || applied;
            if (li > 0) applied = addGap(kid, 'top', rowGap) || applied;
          });
        });
      } else {
        kids.forEach((kid, k) => {
          if (k > 0 || hasTextBefore(kid)) applied = addGap(kid, innerSide, hGap) || applied;
          if (hasTextAfter(kid)) applied = addGap(kid, outerSide, hGap) || applied;
        });
      }
    }
    if (applied) patched += 1;
  }
  if (patched !== lastPatched) {
    lastPatched = patched;
    console.info(`[compat] flex gap fallback patched ${patched} containers`);
  }
}

function schedule(): void {
  if (timer !== null) return;
  timer = window.setTimeout(() => {
    timer = null;
    scan();
  }, 60);
}

function flexGapSupported(): boolean {
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;top:0;display:flex;flex-direction:column;row-gap:3px;visibility:hidden;pointer-events:none;';
  const a = document.createElement('div');
  const b = document.createElement('div');
  a.style.cssText = 'height:0;padding:0;margin:0;border:0;';
  b.style.cssText = 'height:0;padding:0;margin:0;border:0;';
  host.appendChild(a);
  host.appendChild(b);
  document.body.appendChild(host);
  const ok = b.getBoundingClientRect().top - a.getBoundingClientRect().top > 1;
  host.remove();
  return ok;
}

export function installFlexGapFallback(): void {
  if (installed || typeof document === 'undefined' || typeof window === 'undefined') return;
  if (!document.body) {
    document.addEventListener('DOMContentLoaded', () => installFlexGapFallback(), { once: true });
    return;
  }
  installed = true;
  if (flexGapSupported()) return;
  console.info('[compat] flex gap unsupported on this WebView; installing margin fallback');
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'hidden', 'aria-hidden', 'open'],
  });
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('load', schedule, { once: true });
  schedule();
}
