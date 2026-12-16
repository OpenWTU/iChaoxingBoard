import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * 超星章节测验会用一套临时 TTF 字体替换题干字形。
 * 这里按 TrueType 规范读取 glyf 坐标，复刻原实现（fontTools 版）的字形哈希，
 * 再通过哈希表换回原汉字，不依赖 Python 运行时。
 *
 * 哈希表来自 chaoxing-fanya 的公开资源 font_map_table.json；
 * 解码思路与 SocialSisterYi / Samueli924 的实现一致。
 */
const TABLE_PATH = new URL('./data/font_map_table.json', import.meta.url);

let hashToChar: Map<string, string> | null = null;

function loadHashTable(): Map<string, string> {
  if (hashToChar) return hashToChar;
  const raw = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8')) as Record<string, string>;
  hashToChar = new Map();
  for (const [glyphName, hash] of Object.entries(raw)) {
    let cp: number | null = null;
    if (/^uni[0-9A-Fa-f]{4,6}$/.test(glyphName)) cp = parseInt(glyphName.slice(3), 16);
    else if (/^u[0-9A-Fa-f]{4,6}$/.test(glyphName)) cp = parseInt(glyphName.slice(1), 16);
    if (cp != null && Number.isFinite(cp) && cp > 0) {
      // 同一字形哈希优先保留 CJK/常用字符；不覆盖已存在的映射，避免把汉字换成部首变体
      if (!hashToChar.has(hash)) hashToChar.set(hash, String.fromCodePoint(cp));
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

function glyphHash(font: FontFile, glyphId: number): string {
  const cached = font.glyphCache.get(glyphId);
  if (cached !== undefined) return cached;
  const b = font.buf;
  if (glyphId < 0 || glyphId + 1 >= font.loca.length) { font.glyphCache.set(glyphId, ''); return ''; }
  const start = font.glyf.offset + font.loca[glyphId];
  const end = font.glyf.offset + font.loca[glyphId + 1];
  if (end <= start || start + 10 > b.length) { font.glyphCache.set(glyphId, ''); return ''; }
  const numberOfContours = b.readInt16BE(start);
  if (numberOfContours <= 0) { font.glyphCache.set(glyphId, ''); return ''; }
  const endPts: number[] = [];
  let p = start + 10;
  for (let i = 0; i < numberOfContours; i++) { endPts.push(b.readUInt16BE(p)); p += 2; }
  const numPoints = endPts[endPts.length - 1] + 1;
  const instructionLength = b.readUInt16BE(p); p += 2 + instructionLength;
  const flags: number[] = [];
  while (flags.length < numPoints && p < b.length && p < end) {
    const flag = b[p++];
    flags.push(flag);
    if (flag & 0x08) {
      const repeat = b[p++];
      for (let r = 0; r < repeat && flags.length < numPoints; r++) flags.push(flag);
    }
  }
  if (flags.length !== numPoints) { font.glyphCache.set(glyphId, ''); return ''; }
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
  const hash = crypto.createHash('md5').update(data).digest('hex');
  font.glyphCache.set(glyphId, hash);
  return hash;
}

const RADICAL_MAP: Record<string, string> = {
  '⺠': '民', '⻬': '齐', '⻩': '黄', '⻢': '马', '⻜': '飞', '⻅': '见', '⺟': '母', '⻓': '长',
  '⼀': '一', '⼈': '人', '⼒': '力', '⼝': '口', '⼤': '大', '⼥': '女', '⼦': '子', '⼨': '寸', '⼩': '小',
  '⼭': '山', '⼯': '工', '⼴': '广', '⼼': '心', '⼿': '手', '⽂': '文', '⽇': '日', '⽉': '月', '⽊': '木',
  '⽔': '水', '⽕': '火', '⽥': '田', '⽬': '目', '⽯': '石', '⽰': '示', '⽴': '立', '⽵': '竹', '⽶': '米',
  '⾃': '自', '⾄': '至', '⾐': '衣', '⾦': '金', '⾨': '门', '⾬': '雨', '⾳': '音', '⾵': '风',
};

export interface DecodedText { text: string; changed: boolean; fontFound: boolean; }

export function decodeFontText(html: string, text: string): DecodedText {
  const style = html.match(/<style[^>]*id=["']cxSecretStyle["'][^>]*>([\s\S]*?)<\/style>/i)?.[1] || '';
  const b64 = style.match(/base64,([\w+/=]+)/)?.[1];
  if (!b64) return { text, changed: false, fontFound: false };
  let font: FontFile;
  try { font = buildFont(Buffer.from(b64, 'base64')); }
  catch { return { text, changed: false, fontFound: false }; }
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
    out += RADICAL_MAP[replacement] || replacement;
  }
  return { text: out, changed, fontFound: true };
}
