import type { Request } from 'express';
import { clientIp } from '../common/http.util';
import type { MissingService } from '../missing/missing.service';

/**
 * registry 404 静默登记缺包（npm/pypi 共用，B1 行为）。
 * 私有 scope 的鉴权失败也表现为 404，authPresent 标注出来供管理端区分"缺包"与"无权限"。
 */
export function noteRegistryMiss(
  missing: MissingService,
  ecosystem: 'npm' | 'pypi',
  req: Request,
  name: string,
  versionSpec: string,
): void {
  missing.reportRegistryMiss({
    ecosystem,
    name,
    versionSpec,
    ip: clientIp(req),
    userAgent: req.header('user-agent') || '',
    authPresent: Boolean(req.header('authorization') || req.header('cookie')),
  });
}
