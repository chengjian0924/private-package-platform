/**
 * 生产首启管理员护栏（2026-12-09，需求文档 §9-7 整改）：
 * - 生产 + 用户表为空：必须显式设置 INITIAL_PASSWORD_ADMIN 且通过强度校验，否则拒绝建号；
 * - 用户表非空：跳过校验（建号后按 DEPLOYMENT 指引移除该变量，重启不受影响）；
 * - 非生产：维持固定弱口令 + 首登强制改密兜底。
 */
import { getConfig, resetConfigCache } from '../../src/config/config';
import { AuthService } from '../../src/auth/auth.service';
import type { DatabaseService } from '../../src/db/database.service';

function fakeDb(userCount: number) {
  const inserted: unknown[][] = [];
  const db = {
    get: () => ({ n: userCount }),
    run: (sql: string, ...args: unknown[]) => inserted.push([sql, ...args]),
  } as unknown as DatabaseService;
  return { db, inserted };
}

describe('生产首启管理员护栏（ensureBootstrapAdmin）', () => {
  const savedEnv: Record<string, string | undefined> = {
    NODE_ENV: process.env.NODE_ENV,
    INITIAL_PASSWORD_ADMIN: process.env.INITIAL_PASSWORD_ADMIN,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfigCache();
  });

  it('生产 + 变量未设置 + 空表：拒绝建号', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.INITIAL_PASSWORD_ADMIN;
    resetConfigCache();
    expect(getConfig().envName).toBe('production');
    const { db, inserted } = fakeDb(0);
    await expect(new AuthService(db).ensureBootstrapAdmin()).rejects.toThrow(/INITIAL_PASSWORD_ADMIN/);
    expect(inserted).toHaveLength(0);
  });

  it('生产 + 显式设为默认弱口令 admin123：强度校验拒绝', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INITIAL_PASSWORD_ADMIN = 'admin123';
    resetConfigCache();
    const { db, inserted } = fakeDb(0);
    await expect(new AuthService(db).ensureBootstrapAdmin()).rejects.toThrow(/强度校验/);
    expect(inserted).toHaveLength(0);
  });

  it('生产 + 显式设置强口令：放行建号', async () => {
    process.env.NODE_ENV = 'production';
    process.env.INITIAL_PASSWORD_ADMIN = 'Str0ng-Passw0rd-9527';
    resetConfigCache();
    const { db, inserted } = fakeDb(0);
    await new AuthService(db).ensureBootstrapAdmin();
    expect(inserted).toHaveLength(1);
  });

  it('生产 + 用户表非空：不校验、可直接重启', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.INITIAL_PASSWORD_ADMIN;
    resetConfigCache();
    const { db, inserted } = fakeDb(1);
    await expect(new AuthService(db).ensureBootstrapAdmin()).resolves.toBeUndefined();
    expect(inserted).toHaveLength(0);
  });

  it('非生产 + 空表：维持默认口令建号（开发体验不变）', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.INITIAL_PASSWORD_ADMIN;
    resetConfigCache();
    const { db, inserted } = fakeDb(0);
    await new AuthService(db).ensureBootstrapAdmin();
    expect(inserted).toHaveLength(1);
  });
});
