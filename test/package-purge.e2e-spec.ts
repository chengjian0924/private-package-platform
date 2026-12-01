import request from 'supertest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADMIN, DEVELOPER, READER, createTestApp, type TestContext } from './app-factory';
import { makeNpmTarball } from './fixtures';

interface Plan {
  versionId: string;
  packageId: string;
  name: string;
  version: string;
  archKey: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
  status: string;
  dryRun: boolean;
  scans: number;
  findings: number;
  scanJobs: number;
  missingDependencies: number;
  importItems: number;
  sharedObject: boolean;
  isLastVersion: boolean;
  pendingQuarantine: number;
  canPurge: boolean;
}

async function publish(ctx: TestContext, name: string, version: string): Promise<string> {
  const tarball = await makeNpmTarball(name, version, { description: '彻底删除用例' });
  await request(ctx.baseUrl)
    .put(`/npm/${name}`)
    .auth(ADMIN.username, ctx.npmTokens[ADMIN.username])
    .send({
      _id: name,
      name,
      'dist-tags': { latest: version },
      versions: { [version]: { name, version, dist: {} } },
      _attachments: { [`${name}-${version}.tgz`]: { data: tarball.toString('base64'), length: tarball.length } },
    })
    .expect(201);
  const detail = await request(ctx.baseUrl)
    .get(`/api/v1/packages/detail?ecosystem=npm&name=${encodeURIComponent(name)}&includeDeleted=1`)
    .auth(ADMIN.username, ADMIN.password)
    .expect(200);
  const row = (detail.body.data.versions as { id: string; version: string; sha256: string }[]).find(
    (v) => v.version === version,
  );
  if (!row) throw new Error('发布后未查询到版本');
  return row.id;
}

function packageIdOf(ctx: TestContext, name: string): string {
  const db = new DatabaseSync(path.join(ctx.dataDir, 'platform.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT id FROM packages WHERE display_name = ?').get(name) as { id: string } | undefined;
    if (!row) throw new Error(`找不到包 ${name}`);
    return row.id;
  } finally {
    db.close();
  }
}

function packageExists(ctx: TestContext, name: string): boolean {
  const db = new DatabaseSync(path.join(ctx.dataDir, 'platform.db'), { readOnly: true });
  try {
    return Boolean(db.prepare('SELECT 1 FROM packages WHERE display_name = ?').get(name));
  } finally {
    db.close();
  }
}

function dbCall<T>(ctx: TestContext, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(ctx.dataDir, 'platform.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function preview(account: { username: string; password: string }, ctx: TestContext, versionId: string) {
  return request(ctx.baseUrl)
    .post(`/api/v1/packages/versions/${encodeURIComponent(versionId)}/purge`)
    .auth(account.username, account.password)
    .send({});
}

function apply(account: { username: string; password: string }, ctx: TestContext, versionId: string, confirmName: string) {
  return request(ctx.baseUrl)
    .post(`/api/v1/packages/versions/${encodeURIComponent(versionId)}/purge`)
    .auth(account.username, account.password)
    .send({ apply: true, confirmName });
}

function objectPath(sha256: string, ctx: TestContext): string {
  return path.join(ctx.dataDir, 'objects', sha256.slice(0, 2), sha256);
}

describe('版本级彻底删除（e2e）', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp('package-purge');
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('仅管理员可用：developer 与 reader 预览即被拒绝，默认预览不修改任何数据', async () => {
    const name = 'purge-permission';
    const versionId = await publish(ctx, name, '1.0.0');

    expect((await preview(DEVELOPER, ctx, versionId)).body.code).toBe('AUTH_FORBIDDEN');
    expect((await preview(READER, ctx, versionId)).body.code).toBe('AUTH_FORBIDDEN');
    expect((await apply(DEVELOPER, ctx, versionId, name)).body.code).toBe('AUTH_FORBIDDEN');

    const res = await preview(ADMIN, ctx, versionId).expect(200);
    const plan = res.body.data as Plan;
    expect(plan.dryRun).toBe(true);
    expect(plan.versionId).toBe(versionId);
    expect(plan.name).toBe(name);
    expect(plan.version).toBe('1.0.0');
    expect(plan.canPurge).toBe(true);
    expect(plan.sizeBytes).toBeGreaterThan(0);

    // 预览是纯读操作：版本与对象文件都还在
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(200);
    const row = dbCall(ctx, (db) =>
      db.prepare('SELECT status FROM package_versions WHERE id = ?').get(versionId) as { status: string } | undefined,
    );
    expect(row?.status).toBe('active');
  });

  it('apply 必须输入完整包名；错误确认不删除任何数据', async () => {
    const name = 'purge-confirm';
    const versionId = await publish(ctx, name, '1.0.0');

    const wrong = await apply(ADMIN, ctx, versionId, 'purge-conf').expect(400);
    expect(wrong.body.code).toBe('PKG_PURGE_CONFIRM_REQUIRED');
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(200);

    const missing = await request(ctx.baseUrl)
      .post(`/api/v1/packages/versions/${versionId}/purge`)
      .auth(ADMIN.username, ADMIN.password)
      .send({ apply: true })
      .expect(400);
    expect(missing.body.code).toBe('PKG_PURGE_CONFIRM_REQUIRED');
  });

  it('apply 只删指定版本：包与其它版本保留，同名同版本可重新上传', async () => {
    const name = 'purge-apply';
    const versionId = await publish(ctx, name, '1.0.0');
    await publish(ctx, name, '2.0.0');
    const packageId = packageIdOf(ctx, name);

    const plan = (await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan;
    const object = objectPath(plan.sha256, ctx);
    await expect(fsp.stat(object)).resolves.toBeTruthy();

    const result = (await apply(ADMIN, ctx, versionId, name).expect(200)).body.data as {
      versionId: string;
      packageId: string;
      freedBytes: number;
      deletedFiles: number;
      sharedBlob: boolean;
      purgedPackage: boolean;
    };
    expect(plan.isLastVersion).toBe(false);
    expect(result.versionId).toBe(versionId);
    expect(result.packageId).toBe(packageId);
    expect(result.deletedFiles).toBe(1);
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(result.sharedBlob).toBe(false);
    // 还有 2.0.0，包壳保留
    expect(result.purgedPackage).toBe(false);

    await expect(fsp.stat(object)).rejects.toThrow();
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(404);
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-2.0.0.tgz`).expect(200);
    await request(ctx.baseUrl)
      .post(`/api/v1/packages/versions/${versionId}/restore`)
      .auth(ADMIN.username, ADMIN.password)
      .expect(404);

    const detail = await request(ctx.baseUrl)
      .get(`/api/v1/packages/detail?ecosystem=npm&name=${encodeURIComponent(name)}&includeDeleted=1`)
      .auth(ADMIN.username, ADMIN.password)
      .expect(200);
    expect((detail.body.data.versions as { version: string }[]).map((v) => v.version)).toEqual(['2.0.0']);
    expect(packageIdOf(ctx, name)).toBe(packageId);

    // 唯一键释放：同名同版本可以重新发布，且新版本 id 不同
    const republished = await publish(ctx, name, '1.0.0');
    expect(republished).not.toBe(versionId);
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(200);
  });

  it('已软删除的版本可以彻底删除', async () => {
    const name = 'purge-deleted';
    const versionId = await publish(ctx, name, '1.0.0');
    await request(ctx.baseUrl)
      .delete(`/api/v1/packages/versions/${versionId}`)
      .auth(ADMIN.username, ADMIN.password)
      .expect(200);

    const plan = (await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan;
    expect(plan.status).toBe('deleted');
    expect(plan.canPurge).toBe(true);
    expect(plan.isLastVersion).toBe(true);
    const result = (await apply(ADMIN, ctx, versionId, name).expect(200)).body.data as {
      purgedPackage: boolean;
    };
    expect(result.purgedPackage).toBe(true);
    await request(ctx.baseUrl)
      .post(`/api/v1/packages/versions/${versionId}/restore`)
      .auth(ADMIN.username, ADMIN.password)
      .expect(404);
    expect(packageExists(ctx, name)).toBe(false);
  });

  it('共享对象只删记录不删文件；扫描/导入/缺失关联按决策清理', async () => {
    const name = 'purge-relations';
    const versionId = await publish(ctx, name, '1.0.0');
    const sha256 = ((await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan).sha256;

    // 发布本身会生成一条 ALLOW 扫描，先记录基线，下面在此基础上追加关联数据
    const baseline = (await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan;

    // 构造另一条引用同一对象的版本（内容寻址共享），以及四种关联记录
    dbCall(ctx, (db) => {
      const scanId = `scan-purge-${versionId}`;
      db.prepare(
        `INSERT INTO security_scans
         (id, package_version_id, ecosystem, package_name, package_version, filename, sha256, size_bytes,
          trigger, verdict, disposition, risk_score, report_key, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        scanId,
        versionId,
        'npm',
        name,
        '1.0.0',
        `${name}-1.0.0.tgz`,
        sha256,
        1,
        'upload',
        'PASS',
        'ALLOW',
        0,
        'meta/reports/purge-share.json',
        '2026-01-01T00:00:00.000Z',
      );
      db.prepare(
        `INSERT INTO security_findings (scan_id, dimension, rule_id, severity, title, created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(scanId, 'malware', 'TEST', 'low', 'test', '2026-01-01T00:00:00.000Z');
      db.prepare(
        `INSERT INTO security_scan_jobs
         (id, idempotency_key, status, scan_id, ecosystem, package_name, package_version, filename,
          sha256, size_bytes, source, trigger, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        `job-${scanId}`,
        `idem-${scanId}`,
        'COMPLETED',
        scanId,
        'npm',
        name,
        '1.0.0',
        `${name}-1.0.0.tgz`,
        sha256,
        1,
        'upload',
        'upload',
        '2026-01-01T00:00:00.000Z',
      );
      db.prepare(
        `INSERT INTO missing_dependencies
         (id, dedupe_key, ecosystem, normalized_name, version_spec, hits, first_seen_at, last_seen_at, status, resolved_version_id)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        `miss-${versionId}`,
        `npm:${name}:1.0.0`,
        'npm',
        name,
        '1.0.0',
        1,
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        'resolved',
        versionId,
      );
      db.prepare(
        `INSERT INTO import_batches
         (id, manifest_hash, ecosystem, mode, status, created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(`batch-${versionId}`, `hash-${versionId}`, 'npm', 'partial', 'COMPLETED', '2026-01-01T00:00:00.000Z');
      db.prepare(
        `INSERT INTO import_batch_items
         (id, batch_id, item_no, ecosystem, name, version, file_path, status, package_version_id)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(
        `item-${versionId}`,
        `batch-${versionId}`,
        1,
        'npm',
        name,
        '1.0.0',
        `${name}-1.0.0.tgz`,
        'SUCCESS',
        versionId,
      );
      db.prepare(
        `INSERT INTO packages (id, ecosystem, normalized_name, display_name, status, created_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(`other-${versionId}`, 'npm', 'purge-share-other', 'purge-share-other', 'active', '2026-01-01T00:00:00.000Z');
      db.prepare(
        `INSERT INTO package_versions
         (id, package_id, version, normalized_version, arch_key, filename, sha256, size_bytes,
          storage_key, status, source, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        `other-v-${versionId}`,
        `other-${versionId}`,
        '1.0.0',
        '1.0.0',
        'any',
        'purge-share-other-1.0.0.tgz',
        sha256,
        1,
        `objects/${sha256.slice(0, 2)}/${sha256}`,
        'active',
        'cli',
        '2026-01-01T00:00:00.000Z',
      );
    });

    const plan = (await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan;
    expect(plan.scans).toBe(baseline.scans + 1);
    expect(plan.findings).toBe(baseline.findings + 1);
    expect(plan.scanJobs).toBe(baseline.scanJobs + 1);
    expect(plan.missingDependencies).toBe(baseline.missingDependencies + 1);
    expect(plan.importItems).toBe(baseline.importItems + 1);
    expect(plan.sharedObject).toBe(true);
    expect(plan.isLastVersion).toBe(true);

    const result = (await apply(ADMIN, ctx, versionId, name).expect(200)).body.data as {
      sharedBlob: boolean;
      deletedFiles: number;
      purgedPackage: boolean;
    };
    expect(result.sharedBlob).toBe(true);
    expect(result.deletedFiles).toBe(0);
    expect(result.purgedPackage).toBe(true);
    await expect(fsp.stat(objectPath(sha256, ctx))).resolves.toBeTruthy();

    dbCall(ctx, (db) => {
      const count = (table: string, where: string, arg: string): number =>
        (db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(arg) as { c: number }).c;
      expect(count('package_versions', 'id = ?', versionId)).toBe(0);
      // 共享对象对应的另一版本与包不受影响
      expect(count('package_versions', 'id = ?', `other-v-${versionId}`)).toBe(1);
      expect(count('packages', 'id = ?', `other-${versionId}`)).toBe(1);
      expect(count('security_scans', 'id = ?', `scan-purge-${versionId}`)).toBe(0);
      expect(count('security_findings', 'scan_id = ?', `scan-purge-${versionId}`)).toBe(0);
      expect(count('security_scan_jobs', 'scan_id = ?', `scan-purge-${versionId}`)).toBe(0);
      const missing = db.prepare('SELECT status, resolved_version_id FROM missing_dependencies WHERE id = ?').get(
        `miss-${versionId}`,
      ) as { status: string; resolved_version_id: string | null };
      expect(missing.status).toBe('open');
      expect(missing.resolved_version_id).toBeNull();
      const item = db
        .prepare('SELECT package_version_id FROM import_batch_items WHERE id = ?')
        .get(`item-${versionId}`) as { package_version_id: string | null };
      expect(item.package_version_id).toBeNull();
    });
  });

  it('未处置隔离样本阻断 apply，处置后可删除', async () => {
    const name = 'purge-quarantine';
    const versionId = await publish(ctx, name, '1.0.0');

    dbCall(ctx, (db) => {
      db.prepare(
        `INSERT INTO security_scans
         (id, package_version_id, ecosystem, package_name, package_version, filename, sha256, size_bytes,
          trigger, verdict, disposition, risk_score, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        `q-${versionId}`,
        versionId,
        'npm',
        name,
        '1.0.0',
        `${name}-1.0.0.tgz`,
        'abc',
        1,
        'upload',
        'MALWARE',
        'QUARANTINE',
        100,
        '2026-01-01T00:00:00.000Z',
      );
    });

    const blocked = (await preview(ADMIN, ctx, versionId).expect(200)).body.data as Plan;
    expect(blocked.canPurge).toBe(false);
    expect(blocked.pendingQuarantine).toBe(1);
    const denied = await apply(ADMIN, ctx, versionId, name).expect(409);
    expect(denied.body.code).toBe('PKG_PURGE_QUARANTINE_BLOCKED');
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(200);

    dbCall(ctx, (db) => {
      db.prepare('UPDATE security_scans SET released_at = ? WHERE id = ?').run(
        '2026-01-02T00:00:00.000Z',
        `q-${versionId}`,
      );
    });
    const result = (await apply(ADMIN, ctx, versionId, name).expect(200)).body.data as {
      purgedPackage: boolean;
    };
    expect(result.purgedPackage).toBe(true);
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(404);
    expect(packageExists(ctx, name)).toBe(false);
  });

  it('隔离状态的版本拒绝彻底删除，交安全复核处置', async () => {
    const name = 'purge-isolated';
    const versionId = await publish(ctx, name, '1.0.0');
    dbCall(ctx, (db) => {
      db.prepare("UPDATE package_versions SET status = 'quarantined' WHERE id = ?").run(versionId);
    });

    const denied = await preview(ADMIN, ctx, versionId).expect(409);
    expect(denied.body.code).toBe('PKG_VERSION_STATE_INVALID');
    expect((await apply(ADMIN, ctx, versionId, name)).body.code).toBe('PKG_VERSION_STATE_INVALID');
    // 隔离版本本就不可下载，但必须仍在库里等待安全复核，不能被彻底删除绕过
    await request(ctx.baseUrl).get(`/npm/${name}/-/${name}-1.0.0.tgz`).expect(404);
    const stillThere = dbCall(ctx, (db) =>
      (db.prepare('SELECT COUNT(*) AS c FROM package_versions WHERE id = ?').get(versionId) as { c: number }).c,
    );
    expect(stillThere).toBe(1);
  });

  it('成功与失败都写审计，且审计链不被破坏', async () => {
    const name = 'purge-audit';
    const versionId = await publish(ctx, name, '1.0.0');

    await apply(ADMIN, ctx, versionId, 'wrong-name').expect(400);
    await apply(ADMIN, ctx, versionId, name).expect(200);

    dbCall(ctx, (db) => {
      const rows = db
        .prepare(
          "SELECT action, result, resource_id, detail FROM audit_logs WHERE action = 'package.version.purge' ORDER BY id",
        )
        .all() as { action: string; result: string; resource_id: string; detail: string }[];
      const mine = rows.filter((r) => r.resource_id === versionId);
      expect(mine.map((r) => r.result)).toEqual(['failure', 'success']);
      expect(JSON.parse(mine[1].detail).version).toBe('1.0.0');
      const invalid = db
        .prepare('SELECT COUNT(*) AS c FROM audit_logs WHERE hash IS NULL OR prev_hash IS NULL')
        .get() as { c: number };
      expect(invalid.c).toBe(0);
    });
  });
});
