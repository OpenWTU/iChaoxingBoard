import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * 超星章节测验/作业/考试会用一套临时 TTF 字体（font-cxsecret）替换题干字形。
 * 这里按 TrueType 规范读取 glyf 坐标，复刻 fontTools 版字形哈希，再通过哈希表换回原汉字，
 * 不依赖 Python 运行时。
 *
 * 2026 升级（吸收 Samueli924/chaoxing v3.1.4 #500 & PR #630）：
 * - 哈希碰撞时优先保留常用 CJK 统一表意文字（0x4E00–0x9FFF），避免部首/兼容区字符覆盖常用字；
 * - 兼容多种 @font-face / cxSecretStyle Base64 嵌入形式；
 * - 支持复合字形（numberOfContours < 0）组件递归哈希；
 * - 扩展部首转标准汉字映射表（胸⻣ -> 胸骨、⻝堂 -> 食堂等）并导出 normalizeRadicals。
 */
const TABLE_PATH = new URL('./data/font_map_table.json', import.meta.url);

let hashToChar: Map<string, string> | null = null;

function isCommonCjk(cp: number): boolean {
  return cp >= 0x4E00 && cp <= 0x9FFF;
}

function loadHashTable(): Map<string, string> {
  if (hashToChar) return hashToChar;
  const raw = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8')) as Record<string, string>;
  hashToChar = new Map();
  for (const [glyphName, hash] of Object.entries(raw)) {
    let cp: number | null = null;
    if (/^uni[0-9A-Fa-f]{4,6}$/.test(glyphName)) cp = parseInt(glyphName.slice(3), 16);
    else if (/^u[0-9A-Fa-f]{4,6}$/.test(glyphName)) cp = parseInt(glyphName.slice(1), 16);
    if (cp != null && Number.isFinite(cp) && cp > 0) {
      const ch = String.fromCodePoint(cp);
      const existing = hashToChar.get(hash);
      if (!existing) {
        hashToChar.set(hash, ch);
      } else {
        const existingCp = existing.codePointAt(0) || 0;
        // 碰撞时优先保留常用 CJK 统一汉字，避免被部首区（2E80-2FDF）或兼容区覆盖
        if (!isCommonCjk(existingCp) && isCommonCjk(cp)) {
          hashToChar.set(hash, ch);
        }
      }
    }
  }
  return hashToChar;
}

interface TableRecord { offset: number; length: number }

interface FontFile {
  buf: Buffer;
  tables: Map<string, TableRecord>;
  cmap4: number[];
  cmap12: number[];
  loca: number[];
  glyf: TableRecord;
  glyphCache: Map<number, string>;
}

function parseCmap(font: FontFile, cmapOffset: number): void {
  const b = font.buf;
  const num = b.readUInt16BE(cmapOffset + 2);
  const candidates: Array<{ format: number; offset: number; score: number }> = [];
  for (let i = 0; i < num; i++) {
    const rec = cmapOffset + 4 + i * 8;
    const platform = b.readUInt16BE(rec);
    const encoding = b.readUInt16BE(rec + 2);
    const sub = cmapOffset + b.readUInt32BE(rec + 4);
    const format = b.readUInt16BE(sub);
    if (format !== 4 && format !== 12) continue;
    let score = 0;
    if (format === 12) score += 20;
    if (platform === 3 && encoding === 10) score += 30;
    else if (platform === 0 && (encoding === 4 || encoding === 6)) score += 25;
    else if (platform === 3 && encoding === 1) score += 15;
    candidates.push({ format, offset: sub, score });
  }
  for (const c of candidates.sort((a, b) => b.score - a.score)) {
    if (c.format === 4 && font.cmap4.length === 0) font.cmap4 = collectCmap4(font.buf, c.offset);
    if (c.format === 12 && font.cmap12.length === 0) font.cmap12 = collectCmap12(font.buf, c.offset);
  }
}

function collectCmap4(b: Buffer, sub: number): number[] {
  const segCount = b.readUInt16BE(sub + 6) / 2;
  const endBase = sub + 14;
  return [segCount, endBase];
}

function collectCmap12(b: Buffer, sub: number): number[] {
  const nGroups = b.readUInt32BE(sub + 12);
  return [nGroups, sub];
}

function lookupGlyphId(font: FontFile, cp: number): number {
  const b = font.buf;
  if (font.cmap12.length) {
    const [nGroups, sub] = font.cmap12;
    let lo = 0, hi = nGroups - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rec = sub + 16 + mid * 12;
      const start = b.readUInt32BE(rec);
      const end = b.readUInt32BE(rec + 4);
      if (cp < start) hi = mid - 1;
      else if (cp > end) lo = mid + 1;
      else return b.readUInt32BE(rec + 8) + (cp - start);
    }
  }
  if (font.cmap4.length && cp <= 0xFFFF) {
    const [segCount, endBase] = font.cmap4;
    const startBase = endBase + segCount * 2 + 2;
    const deltaBase = startBase + segCount * 2;
    const rangeBase = deltaBase + segCount * 2;
    for (let i = 0; i < segCount; i++) {
      const end = b.readUInt16BE(endBase + i * 2);
      const start = b.readUInt16BE(startBase + i * 2);
      if (cp < start || cp > end) continue;
      const delta = b.readInt16BE(deltaBase + i * 2);
      const rangeOffset = b.readUInt16BE(rangeBase + i * 2);
      if (rangeOffset === 0) return (cp + delta) & 0xFFFF;
      const addr = rangeBase + i * 2 + rangeOffset + (cp - start) * 2;
      if (addr + 2 > b.length) return 0;
      let gid = b.readUInt16BE(addr);
      if (gid !== 0) gid = (gid + delta) & 0xFFFF;
      return gid;
    }
  }
  return 0;
}

const EMPTY_LOCA: number[] = [];

function buildFont(fontBytes: Buffer): FontFile {
  const b = fontBytes;
  const numTables = b.readUInt16BE(4);
  const tables = new Map<string, TableRecord>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > b.length) break;
    const tag = b.toString('ascii', rec, rec + 4);
    tables.set(tag, { offset: b.readUInt32BE(rec + 8), length: b.readUInt32BE(rec + 12) });
  }
  const head = tables.get('head');
  const maxp = tables.get('maxp');
  const cmap = tables.get('cmap');
  const locaTable = tables.get('loca');
  const glyf = tables.get('glyf');
  if (!head || !maxp || !cmap || !locaTable || !glyf) throw new Error('字体缺少必要表');
  const font: FontFile = { buf: b, tables, cmap4: [], cmap12: [], loca: EMPTY_LOCA, glyf, glyphCache: new Map() };
  parseCmap(font, cmap.offset);
  const numGlyphs = b.readUInt16BE(maxp.offset + 4);
  const longLoca = b.readInt16BE(head.offset + 50) !== 0;
  const loca: number[] = [];
  for (let i = 0; i <= numGlyphs; i++) {
    const p = locaTable.offset + (longLoca ? i * 4 : i * 2);
    if (p >= b.length) break;
    loca.push(longLoca ? b.readUInt32BE(p) : b.readUInt16BE(p) * 2);
  }
  font.loca = loca;
  return font;
}

function glyphCoordinateData(font: FontFile, glyphId: number, depth = 0): string {
  if (depth > 4) return '';
  const b = font.buf;
  if (glyphId < 0 || glyphId + 1 >= font.loca.length) return '';
  const start = font.glyf.offset + font.loca[glyphId];
  const end = font.glyf.offset + font.loca[glyphId + 1];
  if (end <= start || start + 10 > b.length) return '';
  const numberOfContours = b.readInt16BE(start);
  if (numberOfContours === 0) return '';

  // 复合字形（numberOfContours < 0）：遍历组件并拼接子字形坐标序列
  if (numberOfContours < 0) {
    let p = start + 10;
    let combined = '';
    while (p + 4 <= end && p + 4 <= b.length) {
      const flags = b.readUInt16BE(p);
      const compGid = b.readUInt16BE(p + 2);
      p += 4;
      // 跳过参数（ARG_1_AND_2_ARE_WORDS）
      p += (flags & 0x0001) ? 4 : 2;
      // 跳过变换矩阵（SCALE / XY_SCALE / TWO_BY_TWO）
      if (flags & 0x0008) p += 2;
      else if (flags & 0x0040) p += 4;
      else if (flags & 0x0080) p += 8;
      combined += glyphCoordinateData(font, compGid, depth + 1);
      if (!(flags & 0x0020)) break; // MORE_COMPONENTS
    }
    return combined;
  }

  const endPts: number[] = [];
  let p = start + 10;
  for (let i = 0; i < numberOfContours; i++) {
    if (p + 2 > b.length) return '';
    endPts.push(b.readUInt16BE(p));
    p += 2;
  }
  const numPoints = endPts[endPts.length - 1] + 1;
  if (p + 2 > b.length) return '';
  const instructionLength = b.readUInt16BE(p);
  p += 2 + instructionLength;
  const flags: number[] = [];
  while (flags.length < numPoints && p < b.length && p < end) {
    const flag = b[p++];
    flags.push(flag);
    if (flag & 0x08) {
      const repeat = b[p++];
      for (let r = 0; r < repeat && flags.length < numPoints; r++) flags.push(flag);
    }
  }
  if (flags.length !== numPoints) return '';
  const xCoords: number[] = []; let x = 0;
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 0x02) { const dx = b[p++]; x += (f & 0x10) ? dx : -dx; }
    else if (!(f & 0x10)) { x += b.readInt16BE(p); p += 2; }
    xCoords.push(x);
  }
  const yCoords: number[] = []; let y = 0;
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 0x04) { const dy = b[p++]; y += (f & 0x20) ? dy : -dy; }
    else if (!(f & 0x20)) { y += b.readInt16BE(p); p += 2; }
    yCoords.push(y);
  }
  let data = '';
  let startPt = 0;
  for (const endPt of endPts) {
    for (let i = startPt; i <= endPt && i < numPoints; i++) {
      data += `${xCoords[i]}${yCoords[i]}${flags[i] & 0x01}`;
    }
    startPt = endPt + 1;
  }
  return data;
}

function glyphHash(font: FontFile, glyphId: number): string {
  const cached = font.glyphCache.get(glyphId);
  if (cached !== undefined) return cached;
  const data = glyphCoordinateData(font, glyphId);
  if (!data) {
    font.glyphCache.set(glyphId, '');
    return '';
  }
  const hash = crypto.createHash('md5').update(data).digest('hex');
  font.glyphCache.set(glyphId, hash);
  return hash;
}

const RADICAL_MAP: Record<string, string> = {
  '⺠': '民', '⻬': '齐', '⻫': '齐', '⻩': '黄', '⻢': '马', '⻜': '飞', '⻅': '见', '⺟': '母', '⻓': '长',
  '⻣': '骨', '⻝': '食', '⻠': '食', '⻛': '风', '⻔': '门', '⻋': '车', '⻐': '金', '⻊': '足', '⻂': '衣',
  '⻉': '贝', '⻗': '雨', '⻙': '韦', '⻤': '鬼', '⻥': '鱼', '⻦': '鸟', '⻧': '卤', '⻨': '麦', '⻭': '齿',
  '⻮': '齿', '⻯': '龙', '⻰': '龙', '⻱': '龟', '⻳': '龟', '⺮': '竹', '⺼': '月', '⻪': '黄',
  '⼀': '一', '⼈': '人', '⼒': '力', '⼝': '口', '⼤': '大', '⼥': '女', '⼦': '子', '⼨': '寸', '⼩': '小',
  '⼭': '山', '⼯': '工', '⼴': '广', '⼼': '心', '⼿': '手', '⽂': '文', '⽇': '日', '⽉': '月', '⽊': '木',
  '⽔': '水', '⽕': '火', '⽥': '田', '⽬': '目', '⽯': '石', '⽰': '示', '⽴': '立', '⽵': '竹', '⽶': '米',
  '⾃': '自', '⾄': '至', '⾐': '衣', '⾦': '金', '⾨': '门', '⾬': '雨', '⾳': '音', '⾵': '风', '⾷': '食',
  '⻌': '辶', '⻍': '辶', '⻎': '辶', '⻏': '阝', '⻖': '阝',
};

/** 将 Unicode CJK 部首字符规范化为标准汉字（如 胸⻣ -> 胸骨、⻝堂 -> 食堂）。 */
export function normalizeRadicals(text: string): string {
  if (!text) return text;
  let out = '';
  for (const ch of text) out += RADICAL_MAP[ch] || ch;
  return out;
}

/** 从学习通页面 HTML 提取加密字体 Base64（兼容 cxSecretStyle 及各种 @font-face font-cxsecret 变体）。 */
export function extractSecretFontBase64(html: string): string {
  if (!html) return '';
  const byId = html.match(/<style[^>]*id=["']cxSecretStyle["'][^>]*>([\s\S]*?)<\/style>/i)?.[1] || '';
  const b64FromId = byId.match(/base64\s*,\s*([A-Za-z0-9+/=\s]+)/i)?.[1]?.replace(/\s+/g, '');
  if (b64FromId) return b64FromId;
  // 兼容无 id="cxSecretStyle" 但包含 font-cxsecret @font-face 的新版页面
  const fontFaceRe = /@font-face\s*\{[^}]*font-cxsecret[^}]*\}/gi;
  for (const block of html.match(fontFaceRe) || []) {
    const m = block.match(/base64\s*,\s*([A-Za-z0-9+/=\s]+)/i)?.[1]?.replace(/\s+/g, '');
    if (m) return m;
  }
  return '';
}

export function hasSecretFontInHtml(html: string): boolean {
  return /id=["']cxSecretStyle["']|font-cxsecret/i.test(html || '');
}

export interface DecodedText { text: string; changed: boolean; fontFound: boolean; }

export function decodeFontText(html: string, text: string): DecodedText {
  const b64 = extractSecretFontBase64(html);
  if (!b64) {
    const norm = normalizeRadicals(text);
    return { text: norm, changed: norm !== text, fontFound: false };
  }
  let font: FontFile;
  try { font = buildFont(Buffer.from(b64, 'base64')); }
  catch {
    const norm = normalizeRadicals(text);
    return { text: norm, changed: norm !== text, fontFound: false };
  }
  const table = loadHashTable();
  let out = '';
  let changed = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) { out += ch; continue; }
    let replacement = ch;
    const gid = lookupGlyphId(font, cp);
    if (gid) {
      const hash = glyphHash(font, gid);
      const decoded = hash ? table.get(hash) : undefined;
      if (decoded && decoded !== ch) { replacement = decoded; changed = true; }
    }
    const normalized = RADICAL_MAP[replacement] || replacement;
    if (normalized !== ch) changed = true;
    out += normalized;
  }
  return { text: out, changed, fontFound: true };
}
