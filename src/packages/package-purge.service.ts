import { Injectable, Logger } from '@nestjs/common';
import * as fsp from 'node:fs/promises';
import { ApiError } from '../common/errors';
import { DatabaseService } from '../db/database.service';
import { StorageService } from '../storage/storage.service';
import type { Ecosystem } from './names';
import type { PackageRow } from './packages.service';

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

export interface VersionPurgePlan {
  versionId: string;
  packageId: string;
  ecosystem: Ecosystem;
  name: string;
  version: string;
  archKey: string;
  filename: string;
  sha256: string;
  sizeBytes: number;
  status: string;
  deletedAt: string | null;
  /** true 表示本次调用只预览、没有修改任何数据 */
  dryRun: boolean;
  scans: number;
  findings: number;
  scanJobs: number;
  missingDependencies: number;
  importItems: number;
  /** 对象文件仍被其它版本引用，删除时只会删记录不会删文件 */
  sharedObject: boolean;
  /** 这是包下最后一个版本：apply 时会连包壳一起删除 */
  isLastVersion: boolean;
  /** 未处置隔离样本数：非 0 时 apply 会被拒绝 */
  pendingQuarantine: number;
  canPurge: boolean;
}

export interface VersionPurgeResult {
  versionId: string;
  packageId: string;
  ecosystem: Ecosystem;
  name: string;
  version: string;
  dryRun: false;
  freedBytes: number;
  deletedFiles: number;
  sharedBlob: boolean;
  /** 删除后包下已无版本，包壳一并删除 */
  purgedPackage: boolean;
}

/**
 * 版本级彻底删除（管理员专用）。
 *
 * 与普通的版本软删除同一粒度：一次只处理一条 package_versions 记录。
 * 区别在于本服务物理删除、不可恢复，同名同版本可立即重新上传占用。
 * 唯一的例外：如果这是包下最后一个版本，连空包壳一并删除，不留幽灵包。
 *
 * 约束：
 * - 默认只输出预览（dryRun=true），apply 必须显式输入包名确认；
 * - 隔离中的版本直接拒绝，交由安全复核流程处置；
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

  private findVersion(versionId: string): { version: VersionRow; pkg: PackageRow } {
    const version = this.db.get<VersionRow>('SELECT * FROM package_versions WHERE id = ?', versionId);
    if (!version) throw new ApiError('PKG_NOT_FOUND', { versionId });
    const pkg = this.db.get<PackageRow>('SELECT * FROM packages WHERE id = ?', version.package_id);
    if (!pkg) throw new ApiError('PKG_NOT_FOUND', { versionId });
    // active 与已软删除的版本可以硬删；隔离等其它状态由安全复核流程处置
    if (version.status !== 'active' && !(version.status === 'deleted' && version.deleted_at)) {
      throw new ApiError('PKG_VERSION_STATE_INVALID', { versionId, status: version.status });
    }
    return { version, pkg };
  }

  /** 生成清理计划：只读，不修改任何数据 */
  plan(versionId: string): VersionPurgePlan {
    const { version, pkg } = this.findVersion(versionId);

    const scans = this.db.all<ScanRow>(
      `SELECT id, package_version_id, disposition, released_at, report_key
         FROM security_scans WHERE package_version_id = ?`,
      versionId,
    );
    const scanIds = scans.map((s) => s.id);
    const countIn = (table: string, column: string, values: string[]): number => {
      if (!values.length) return 0;
      return (
        this.db.get<{ c: number }>(
          `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} IN (${new Array(values.length).fill('?').join(',')})`,
          ...values,
        )?.c ?? 0
      );
    };

    // released_at 为 'pending:<runId>' 时表示复核流程正在处置，同样视为未完毕
    const pending = scans.filter(
      (s) => s.disposition === 'QUARANTINE' && (!s.released_at || s.released_at.startsWith('pending:')),
    );
    const refs = this.db.get<{ c: number }>(
      'SELECT COUNT(*) AS c FROM package_versions WHERE sha256 = ? AND id <> ?',
      version.sha256,
      versionId,
    )?.c ?? 0;
    const remaining = this.db.get<{ c: number }>(
      'SELECT COUNT(*) AS c FROM package_versions WHERE package_id = ?',
      pkg.id,
    )?.c ?? 0;

    return {
      versionId,
      packageId: pkg.id,
      ecosystem: pkg.ecosystem,
      name: pkg.display_name,
      version: version.version,
      archKey: version.arch_key,
      filename: version.filename,
      sha256: version.sha256,
      sizeBytes: Number(version.size_bytes),
      status: version.status,
      deletedAt: version.deleted_at,
      dryRun: true,
      scans: scans.length,
      findings: countIn('security_findings', 'scan_id', scanIds),
      scanJobs: countIn('security_scan_jobs', 'scan_id', scanIds),
      missingDependencies: countIn('missing_dependencies', 'resolved_version_id', [versionId]),
      importItems: countIn('import_batch_items', 'package_version_id', [versionId]),
      sharedObject: refs > 0,
      isLastVersion: remaining <= 1,
      pendingQuarantine: pending.length,
      canPurge: pending.length === 0,
    };
  }

  /**
   * 执行彻底删除。`confirmName` 必须与包的显示名完全一致（前端要求手工输入）。
   * dry-run 由调用方直接走 plan()，本方法只在确认后调用。
   */
  async purge(versionId: string, confirmName: unknown): Promise<VersionPurgeResult> {
    const plan = this.plan(versionId);
    if (typeof confirmName !== 'string' || confirmName.trim() !== plan.name) {
      throw new ApiError('PKG_PURGE_CONFIRM_REQUIRED', { name: plan.name });
    }
    if (plan.pendingQuarantine > 0) {
      throw new ApiError('PKG_PURGE_QUARANTINE_BLOCKED', { count: plan.pendingQuarantine });
    }

    const scans = this.db.all<ScanRow>(
      `SELECT id, package_version_id, disposition, released_at, report_key
         FROM security_scans WHERE package_version_id = ?`,
      versionId,
    );
    const scanIds = scans.map((s) => s.id);
    const ph = (n: number) => new Array(n).fill('?').join(',');

    let purgedPackage = false;

    // 事务内只做 DB：此处持有 BEGIN IMMEDIATE，不能掺入 await 文件 I/O
    this.db.tx(() => {
      if (scanIds.length) {
        this.db.run(`DELETE FROM security_findings WHERE scan_id IN (${ph(scanIds.length)})`, ...scanIds);
        this.db.run(`DELETE FROM security_scan_jobs WHERE scan_id IN (${ph(scanIds.length)})`, ...scanIds);
        this.db.run(`DELETE FROM security_scans WHERE id IN (${ph(scanIds.length)})`, ...scanIds);
      }
      // 决策：回退为待补，避免留下「已解决但无版本」的脏数据；registry 404 探针可重新登记
      this.db.run(
        "UPDATE missing_dependencies SET status = 'open', resolved_version_id = NULL WHERE resolved_version_id = ?",
        versionId,
      );
      this.db.run('UPDATE import_batch_items SET package_version_id = NULL WHERE package_version_id = ?', versionId);
      // 一次只删一条版本；如果已无剩余版本，顺手清掉空包壳，不留无版本的幽灵包
      this.db.run('DELETE FROM package_versions WHERE id = ?', versionId);
      const remaining = this.db.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM package_versions WHERE package_id = ?',
        plan.packageId,
      )?.c ?? 0;
      if (remaining === 0) {
        this.db.run('DELETE FROM packages WHERE id = ?', plan.packageId);
        purgedPackage = true;
      }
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

    // 事务提交后重新确认引用：并发上传可能刚好复用同一对象
    const refs = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM package_versions WHERE sha256 = ?', plan.sha256)
      ?.c ?? 0;
    let freedBytes = 0;
    let deletedFiles = 0;
    if (refs > 0) {
      this.logger.warn(`对象 ${plan.sha256} 仍被 ${refs} 个版本引用，跳过物理删除`);
    } else {
      try {
        if (await this.storage.deleteObject(plan.sha256)) {
          deletedFiles = 1;
          freedBytes = plan.sizeBytes;
        }
      } catch (err) {
        this.logger.warn(`对象文件清理失败 ${plan.sha256}: ${(err as Error).message}`);
      }
    }

    return {
      versionId,
      packageId: plan.packageId,
      ecosystem: plan.ecosystem,
      name: plan.name,
      version: plan.version,
      dryRun: false,
      freedBytes,
      deletedFiles,
      sharedBlob: refs > 0,
      purgedPackage,
    };
  }
}
