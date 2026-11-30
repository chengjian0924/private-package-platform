import { Injectable, Logger } from '@nestjs/common';
import * as fsp from 'node:fs/promises';
import { ApiError } from '../common/errors';
import { DatabaseService } from '../db/database.service';
import { StorageService } from '../storage/storage.service';
import type { Ecosystem } from './names';
import type { PackageRow } from './packages.service';

/** 单次彻底删除的版本上限：避免超大包把三角色共享的 SQLite 写锁占住太久 */
const MAX_PURGE_VERSIONS = 1000;

interface VersionRow {
  id: string;
  package_id: string;
  version: string;
  arch_key: string;
  filename: string;
  sha256: string;
  size_bytes: number;
  status: string;
  deleted_at: string | null;
}

interface ScanRow {
  id: string;
  package_version_id: string | null;
  disposition: string;
  released_at: string | null;
  report_key: string | null;
}

export interface PackagePurgePlan {
  packageId: string;
  ecosystem: Ecosystem;
  name: string;
  /** true 表示本次调用只预览、没有修改任何数据 */
  dryRun: boolean;
  versionCount: number;
  versions: {
    id: string;
    version: string;
    archKey: string;
    filename: string;
    sha256: string;
    sizeBytes: number;
    status: string;
    deletedAt: string | null;
  }[];
  bytes: number;
  scans: number;
  findings: number;
  scanJobs: number;
  missingDependencies: number;
  importItems: number;
  /** 对象文件仍被其它版本引用、删除时只会删记录不会删文件的数量 */
  sharedObjects: number;
  /** 未处置隔离样本数：非 0 时 apply 会被拒绝 */
  pendingQuarantine: number;
  quarantineSamples: string[];
  canPurge: boolean;
}

export interface PackagePurgeResult {
  packageId: string;
  ecosystem: Ecosystem;
  name: string;
  dryRun: false;
  purgedVersions: number;
  purgedPackages: number;
  freedBytes: number;
  deletedFiles: number;
  sharedBlobs: number;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(',');
}

/**
 * 包级彻底删除（管理员专用）。
 *
 * 与保留期的 RetentionService 不同：这里是用户主动触发、立即生效且不可恢复。
 * 约束：
 * - 默认只输出预览（dryRun=true），apply 必须显式确认；
 * - 存在未处置隔离样本时拒绝，避免放行流程回写已删版本；
 * - 库记录在一个事务内删除，物理文件只在事务提交后删除；
 * - 内容寻址对象按 sha256 去重，仍被其它版本引用时只删记录；
 * - audit_logs / 备份 / 漏洞情报按既有约定保留，不属于本服务清理范围。
 */
@Injectable()
export class PackagePurgeService {
  private readonly logger = new Logger('PackagePurge');

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
  ) {}

  /** 生成清理计划：只读，不修改任何数据 */
  plan(packageId: string): PackagePurgePlan {
    const pkg = this.db.get<PackageRow>('SELECT * FROM packages WHERE id = ?', packageId);
    if (!pkg) throw new ApiError('PKG_NOT_FOUND', { packageId });

    const versions = this.db.all<VersionRow>(
      `SELECT id, package_id, version, arch_key, filename, sha256, size_bytes, status, deleted_at
         FROM package_versions WHERE package_id = ? ORDER BY created_at ASC`,
      packageId,
    );
    if (versions.length > MAX_PURGE_VERSIONS) {
      throw new ApiError('SYS_VALIDATION', { field: 'packageId', reason: '版本数超过单次彻底删除上限' });
    }
    const ids = versions.map((v) => v.id);
    const scans: ScanRow[] = ids.length
      ? this.db.all<ScanRow>(
          `SELECT id, package_version_id, disposition, released_at, report_key
             FROM security_scans WHERE package_version_id IN (${placeholders(ids.length)})`,
          ...ids,
        )
      : [];
    const scanIds = scans.map((s) => s.id);

    const countIn = (table: string, column: string, values: string[]): number => {
      if (!values.length) return 0;
      return (
        this.db.get<{ c: number }>(
          `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} IN (${placeholders(values.length)})`,
          ...values,
        )?.c ?? 0
      );
    };

    // released_at 为 'pending:<runId>' 时表示复核流程正在处置，同样视为未完毕
    const pending = scans.filter(
      (s) => s.disposition === 'QUARANTINE' && (!s.released_at || s.released_at.startsWith('pending:')),
    );
    const digests = [...new Set(versions.map((v) => v.sha256))];
    const sharedObjects = digests.filter(
      (sha) => (this.db.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM package_versions WHERE sha256 = ? AND package_id <> ?',
        sha,
        packageId,
      )?.c ?? 0) > 0,
    ).length;

    return {
      packageId: pkg.id,
      ecosystem: pkg.ecosystem,
      name: pkg.display_name,
      dryRun: true,
      versionCount: versions.length,
      versions: versions.map((v) => ({
        id: v.id,
        version: v.version,
        archKey: v.arch_key,
        filename: v.filename,
        sha256: v.sha256,
        sizeBytes: Number(v.size_bytes),
        status: v.status,
        deletedAt: v.deleted_at,
      })),
      bytes: versions.reduce((sum, v) => sum + Number(v.size_bytes), 0),
      scans: scans.length,
      findings: countIn('security_findings', 'scan_id', scanIds),
      scanJobs: countIn('security_scan_jobs', 'scan_id', scanIds),
      missingDependencies: countIn('missing_dependencies', 'resolved_version_id', ids),
      importItems: countIn('import_batch_items', 'package_version_id', ids),
      sharedObjects,
      pendingQuarantine: pending.length,
      quarantineSamples: pending.slice(0, 10).map((s) => s.id),
      canPurge: pending.length === 0,
    };
  }

  /**
   * 执行彻底删除。`confirmName` 必须与包的显示名完全一致（前端要求手工输入）。
   * dry-run 由调用方直接走 plan()，本方法只在确认后调用。
   */
  async purge(packageId: string, confirmName: unknown): Promise<PackagePurgeResult> {
    const plan = this.plan(packageId);
    if (typeof confirmName !== 'string' || confirmName.trim() !== plan.name) {
      throw new ApiError('PKG_PURGE_CONFIRM_REQUIRED', { name: plan.name });
    }
    if (plan.pendingQuarantine > 0) {
      throw new ApiError('PKG_PURGE_QUARANTINE_BLOCKED', { count: plan.pendingQuarantine });
    }

    const versions = this.db.all<VersionRow>(
      `SELECT id, package_id, version, arch_key, filename, sha256, size_bytes, status, deleted_at
         FROM package_versions WHERE package_id = ?`,
      packageId,
    );
    const ids = versions.map((v) => v.id);
    const scans: ScanRow[] = ids.length
      ? this.db.all<ScanRow>(
          `SELECT id, package_version_id, disposition, released_at, report_key
             FROM security_scans WHERE package_version_id IN (${placeholders(ids.length)})`,
          ...ids,
        )
      : [];
    const scanIds = scans.map((s) => s.id);
    const digests = [...new Set(versions.map((v) => v.sha256))];

    // 事务内只做 DB：此处持有 BEGIN IMMEDIATE，不能掺入 await 文件 I/O
    this.db.tx(() => {
      if (scanIds.length) {
        this.db.run(`DELETE FROM security_findings WHERE scan_id IN (${placeholders(scanIds.length)})`, ...scanIds);
        this.db.run(`DELETE FROM security_scan_jobs WHERE scan_id IN (${placeholders(scanIds.length)})`, ...scanIds);
        this.db.run(`DELETE FROM security_scans WHERE id IN (${placeholders(scanIds.length)})`, ...scanIds);
      }
      if (ids.length) {
        // 决策：回退为待补，避免留下「已解决但无版本」的脏数据；registry 404 探针可重新登记
        this.db.run(
          `UPDATE missing_dependencies SET status = 'open', resolved_version_id = NULL
            WHERE resolved_version_id IN (${placeholders(ids.length)})`,
          ...ids,
        );
        this.db.run(
          `UPDATE import_batch_items SET package_version_id = NULL
            WHERE package_version_id IN (${placeholders(ids.length)})`,
          ...ids,
        );
        this.db.run(`DELETE FROM package_versions WHERE package_id = ?`, packageId);
      }
      this.db.run('DELETE FROM packages WHERE id = ?', packageId);
    });

    // 事务已提交：此时再做物理删除，DB 回滚时不会留下「记录还在、文件没了」的半截状态
    for (const scan of scans) {
      if (!scan.report_key) continue;
      try {
        await fsp.rm(this.storage.absolutePath(scan.report_key), { force: true });
      } catch (err) {
        this.logger.warn(`扫描报告清理失败 ${scan.report_key}: ${(err as Error).message}`);
      }
    }

    let freedBytes = 0;
    let sharedBlobs = 0;
    let deletedFiles = 0;
    for (const sha of digests) {
      // 事务提交后重新确认引用：并发上传可能刚好复用同一对象
      const refs = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM package_versions WHERE sha256 = ?', sha)?.c ?? 0;
      if (refs > 0) {
        sharedBlobs += 1;
        continue;
      }
      try {
        if (await this.storage.deleteObject(sha)) {
          deletedFiles += 1;
          freedBytes += versions.find((v) => v.sha256 === sha)?.size_bytes ?? 0;
        }
      } catch (err) {
        this.logger.warn(`对象文件清理失败 ${sha}: ${(err as Error).message}`);
      }
    }

    return {
      packageId,
      ecosystem: plan.ecosystem,
      name: plan.name,
      dryRun: false,
      purgedVersions: versions.length,
      purgedPackages: 1,
      freedBytes,
      deletedFiles,
      sharedBlobs,
    };
  }
}
