import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ApiError } from '../common/errors';
import { getConfig } from '../config/config';

/**
 * 隔离区与文件树遍历的无状态工具（阶段 3 从 SecurityService 拆出）：
 * SecurityService 门面与 QuarantineMaintenanceService 共用，避免两份实现漂移。
 */

/**
 * 隔离区可能通过 QUARANTINE_DIR 挂到独立卷，不能再假设它在 DATA_DIR 下；
 * 同时拦截历史脏数据里的 ../ 逃逸。
 */
export function resolveQuarantinePath(relativeKey: string): string {
  const key = relativeKey.replace(/\\/g, '/');
  const rel = key.startsWith('quarantine/') ? key.slice('quarantine/'.length) : key;
  const root = path.resolve(getConfig().security.quarantineDir);
  const resolved = path.resolve(root, rel);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new ApiError('SEC_QUARANTINE_NOT_FOUND', { id: relativeKey });
  }
  return resolved;
}

export function relativeDataKey(absPath: string): string {
  return path.relative(getConfig().dataDir, absPath).split(path.sep).join('/');
}

/** 目录占用按一层子目录内的普通文件累加；隔离区结构固定为 quarantine/<scanId>/<file> */
export async function pathSize(dir: string): Promise<number> {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await pathSize(abs);
    else if (entry.isFile()) total += await fsp.stat(abs).then((stat) => stat.size).catch(() => 0);
  }
  return total;
}

export async function isOlderThan(absPath: string, cutoff: number): Promise<boolean> {
  const stat = await fsp.stat(absPath).catch(() => null);
  return Boolean(stat && stat.mtimeMs <= cutoff);
}

export async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile()) out.push(abs);
    }
  }
  return out;
}
