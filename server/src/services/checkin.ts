import { parseActiveList } from '../chaoxing/parsers.ts';

/**
 * 课堂签到预览（吸收 2026 flutter_chaoxing 0.1.3–0.3.1 activeSort 完整 9 类签到分类）：
 * 所有签到都必须由用户在官方页面/明确确认后完成，不自动绕过验证码、定位或人脸。
 */

export type CheckinKind = 'plain' | 'captcha' | 'photo' | 'gesture' | 'location' | 'qr' | 'face' | 'code' | 'other';

export interface CheckinPreview {
  id: string;
  title: string;
  kind: CheckinKind;
  activeSort?: number;
  status: number;
  requiresManualConfirmation: true;
  reason: string;
  actions: string[];
  raw: any;
}

function classifyActivity(raw: any, title: string): { kind: CheckinKind; activeSort?: number; reason: string; actions: string[] } {
  const sortRaw = raw?.activeSort ?? raw?.otherId;
  const activeSort = sortRaw !== undefined && sortRaw !== null && sortRaw !== '' && Number.isFinite(Number(sortRaw))
    ? Number(sortRaw)
    : undefined;

  // 优先按学习通 2026 官方 activeSort 精确分类（activeType=2 下的 1~9 子类）
  if (activeSort !== undefined) {
    if (activeSort === 5) return { kind: 'face', activeSort, reason: '位置+人脸核验不能自动绕过，请在学习通官方页面完成', actions: ['打开学习通活动列表', '人工完成定位与人脸核验'] };
    if (activeSort === 6 || activeSort === 7 || activeSort === 8) return { kind: 'qr', activeSort, reason: '二维码签到需要实时动态 enc，不能预生成或代扫', actions: ['打开学习通活动列表', '人工扫码确认'] };
    if (activeSort === 4) return { kind: 'location', activeSort, reason: '位置签到依赖真实定位，请在官方页面人工确认位置', actions: ['打开学习通活动列表', '在官方页面人工确认位置'] };
    if (activeSort === 3) return { kind: 'photo', activeSort, reason: '拍照签到需要现场上传照片，请在官方页面完成', actions: ['打开学习通活动列表', '人工拍照签到'] };
    if (activeSort === 2) return { kind: 'captcha', activeSort, reason: '防作弊/图形验证签到需要人工完成验证', actions: ['打开学习通活动列表', '人工完成图形验证'] };
    if (activeSort === 9) return { kind: 'code', activeSort, reason: '签到码/口令必须由本人输入，避免多次试错触发锁定', actions: ['打开学习通活动列表', '人工输入签到码'] };
    if (activeSort === 1) return { kind: 'plain', activeSort, reason: '普通签到默认需人工确认后执行', actions: ['打开学习通活动列表', '核对课程后点击签到'] };
  }

  const text = `${title} ${JSON.stringify(raw || {})}`;
  if (/人脸|face/i.test(text)) return { kind: 'face', activeSort, reason: '人脸核验不能自动绕过，请在学习通官方页面完成', actions: ['打开学习通活动列表', '人工完成人脸核验'] };
  if (/二维码|扫码|qr/i.test(text)) return { kind: 'qr', activeSort, reason: '二维码签到需要实时二维码，不能预生成或代扫', actions: ['打开学习通活动列表', '人工扫码确认'] };
  if (/位置|定位|经纬度|location|address/i.test(text)) return { kind: 'location', activeSort, reason: '位置签到依赖真实定位，不能伪造位置', actions: ['打开学习通活动列表', '在官方页面人工确认位置'] };
  if (/拍照|照片|photo/i.test(text)) return { kind: 'photo', activeSort, reason: '拍照签到需要上传现场照片，请在官方页面完成', actions: ['打开学习通活动列表', '人工拍照确认'] };
  if (/手势|gesture/i.test(text)) return { kind: 'gesture', activeSort, reason: '手势/图案签到需要本人按页面提示完成', actions: ['打开学习通活动列表', '人工完成手势'] };
  if (/验证码|口令|数字|签到码|code/i.test(text)) return { kind: 'code', activeSort, reason: '签到口令/验证码必须由本人输入', actions: ['打开学习通活动列表', '人工输入口令'] };
  return { kind: 'other', activeSort, reason: '签到活动默认转人工，不自动提交', actions: ['打开学习通活动列表', '核对活动要求后人工确认'] };
}

export function buildCheckinPreview(json: any): CheckinPreview[] {
  return parseActiveList(json).map((activity) => {
    const info = classifyActivity(activity.raw, activity.title);
    return {
      id: activity.id,
      title: activity.title,
      kind: info.kind,
      ...(info.activeSort !== undefined ? { activeSort: info.activeSort } : {}),
      status: activity.status,
      requiresManualConfirmation: true,
      reason: info.reason,
      actions: info.actions,
      raw: activity.raw,
    };
  });
}

/** 任何自动提交调用都必须显式带上用户确认；否则直接拒绝，避免默认自动化误触签到。 */
export function assertManualCheckinConfirmation(confirmed: boolean, kind: CheckinKind): void {
  if (!confirmed) throw new Error(`签到 ${kind} 必须由用户在官方页面明确确认，不自动提交`);
}
