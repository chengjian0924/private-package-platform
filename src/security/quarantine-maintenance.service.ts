import { Injectable, Logger } from '@nestjs/common';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { nowIso } from '../common/http.util';
import { getConfig } from '../config/config';
import { DatabaseService } from '../db/database.service';
import { AuditService } from '../audit/audit.service';
import { TelemetryService } from '../telemetry/telemetry.service';
import { isOlderThan, pathSize, relativeDataKey, resolveQuarantinePath, walkFiles } from './quarantine-files.util';

/**
 * 隔离区与孤儿资源维护（阶段 3 从 SecurityService 拆出）：
 * 孤儿清扫、超期销毁、保留期回收、隔离区概况。
 * SecurityService 保留同名门面方法，调用方与返回结构不变。
 */
@Injectable()
export class QuarantineMaintenanceService {
  private readonly logger = new Logger('Security');
  /** 最近一次真正执行超期销毁的时间，供指标与健康检查读取 */
  private lastPurgeAt: string | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly telemetry: TelemetryService,
  ) {}

  /**
   * 孤儿资源清扫：对象库按 storage_key 引用判断，隔离区按扫描记录判断，
   * 批次文件按 finished_at 过期判断。默认只统计不删除，apply=true 才真正回收。
   */
  async sweepOrphans(apply = false) {
    const cfg = getConfig();
    const cutoff = Date.now() - Math.max(0, cfg.security.orphanGraceHours) * 3600_000;

    const referenced = new Set(
      this.db
        .all<{ storage_key: string }>('SELECT DISTINCT storage_key FROM package_versions')
        .map((row) => row.storage_key),
    );
    const orphanObjects: string[] = [];
    for (const abs of await walkFiles(cfg.objectDir)) {
      const relative = relativeDataKey(abs);
      if (referenced.has(relative)) continue;
      if (!(await isOlderThan(abs, cutoff))) continue;
      orphanObjects.push(relative);
    }
    const quarantineRefs = this.db
      .all<{ quarantine_path: string }>('SELECT quarantine_path FROM security_scans WHERE quarantine_path IS NOT NULL')
      .map((row) => row.quarantine_path.replace(/\\/g, '/'));
    const orphanQuarantine: string[] = [];
    for (const entry of await fsp.readdir(cfg.security.quarantineDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const relative = `quarantine/${entry.name}`;
      if (quarantineRefs.some((item) => item === relative || item.startsWith(`${relative}/`))) continue;
      // 隔离区可能挂在独立卷，不能拼 DATA_DIR
      if (!(await isOlderThan(resolveQuarantinePath(relative), cutoff))) continue;
      orphanQuarantine.push(relative);
    }

    const batchCutoff = new Date(
      Date.now() - Math.max(1, cfg.security.batchRetentionDays) * 24 * 60 * 60 * 1000,
    ).toISOString();
    const expiredBatches = new Set(
      this.db
        .all<{ id: string }>(
          "SELECT id FROM import_batches WHERE status IN ('COMPLETED','PARTIAL_COMPLETED','FAILED') AND COALESCE(finished_at, created_at) < ?",
          batchCutoff,
        )
        .map((row) => `batches/${row.id}/`),
    );
    const expiredBatchFiles = (await walkFiles(cfg.batchDir))
      .map((abs) => relativeDataKey(abs))
      .filter((key) => Array.from(expiredBatches).some((prefix) => key.startsWith(prefix)));

    // 删前二次确认：扫描文件树与真正删除之间可能刚好有新上传复用同一个内容寻址对象
    // （putObject 命中已存在文件会直接复用），只删此刻仍然无引用的，避免删掉刚入库的包。
    // 放在 apply 分支内，预览接口保持「按扫描时刻的判定」语义不变。
    let removableObjects = orphanObjects;
    if (apply) {
      const referencedNow = new Set(
        this.db
          .all<{ storage_key: string }>("SELECT DISTINCT storage_key FROM package_versions WHERE storage_key IS NOT NULL")
          .map((row) => row.storage_key),
      );
      removableObjects = orphanObjects.filter((key) => !referencedNow.has(key));
      for (const key of [...removableObjects, ...expiredBatchFiles]) {
        await fsp.rm(path.join(cfg.dataDir, key), { force: true }).catch(() => undefined);
      }
      for (const key of orphanQuarantine) {
        await fsp.rm(resolveQuarantinePath(key), { recursive: true, force: true }).catch(() => undefined);
      }
      this.telemetry.record('security.orphans.swept', {
        objects: removableObjects.length,
        quarantine: orphanQuarantine.length,
        batchFiles: expiredBatchFiles.length,
      });
    }

    return {
      applied: apply,
      // applied=true 时返回实际删除的集合（已剔除期间新被引用的），预览保持扫描结果
      orphanObjects: { count: removableObjects.length, sample: removableObjects.slice(0, 20) },
      orphanQuarantine: { count: orphanQuarantine.length, sample: orphanQuarantine.slice(0, 20) },
      expiredBatchFiles: { count: expiredBatchFiles.length, sample: expiredBatchFiles.slice(0, 20) },
    };
  }

  /**
   * 超期销毁：只删样本文件，保留 security_scans 记录并写审计，
   * 保证「删了什么、什么时候删、依据哪条保留期」都可追溯。
   */
  async purgeExpiredQuarantine(apply = false) {
    const cfg = getConfig().security;
    const cutoff = new Date(Date.now() - cfg.quarantineRetentionDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db.all<{ id: string; ecosystem: string; package_name: string; package_version: string }>(
      `SELECT id, ecosystem, package_name, package_version FROM security_scans
       WHERE disposition = 'QUARANTINE' AND released_at IS NULL AND quarantine_path IS NOT NULL AND created_at < ?
       ORDER BY created_at ASC`,
      cutoff,
    );

    let bytes = 0;
    const ids: string[] = [];
    for (const row of rows) {
      const dir = path.join(cfg.quarantineDir, row.id);
      bytes += await pathSize(dir);
      if (!apply) continue;
      await fsp.rm(dir, { recursive: true, force: true }).catch((err) => {
        this.logger.warn(`过期隔离样本清理失败 ${row.id}: ${(err as Error).message}`);
      });
      this.db.run(
        'UPDATE security_scans SET released_at = ?, released_by = ? WHERE id = ?',
        nowIso(),
        `retention:${cfg.quarantineRetentionDays}d`,
        row.id,
      );
      this.audit.log({
        actorId: 'system',
        action: 'security.quarantine.expire',
        resourceType: 'security_scan',
        resourceId: row.id,
        result: 'success',
        detail: {
          package: `${row.ecosystem}:${row.package_name}@${row.package_version}`,
          retentionDays: cfg.quarantineRetentionDays,
        },
      });
      ids.push(row.id);
    }

    if (apply) {
      this.lastPurgeAt = nowIso();
      this.telemetry.record('security.quarantine.purged', {
        count: rows.length,
        retentionDays: cfg.quarantineRetentionDays,
      });
    }
    return { applied: apply, retentionDays: cfg.quarantineRetentionDays, cutoff, count: rows.length, bytes, ids };
  }

  /**
   * 扫描记录与报告保留期清理（RV-26）：
   * - 超过 scanRetentionDays 的扫描记录连同 findings 与报告文件删除；
   * - 每个版本至少保留最近一次扫描（版本安全徽标依赖 latest 查询）；
   * - 未处置的隔离样本不在此清理（走隔离区独立的销毁流程）；
   * - 已完成的扫描任务记录与埋点事件同步按保留期回收。0 表示关闭。
   */
  async purgeExpiredScans(apply = false) {
    const cfg = getConfig().security;
    if (cfg.scanRetentionDays <= 0) {
      return { applied: apply, retentionDays: 0, cutoff: null, scanCount: 0, jobCount: 0, telemetryCount: 0, ids: [] };
    }
    const cutoff = new Date(Date.now() - cfg.scanRetentionDays * 24 * 60 * 60 * 1000).toISOString();

    // 可删集合：超期 + 非未处置隔离 + 不属于任何版本的最新扫描（按 created_at 保留每版本最新一条，徽标依赖）
    const rows = this.db.all<{ id: string; report_key: string | null }>(
      `SELECT s.id, s.report_key FROM security_scans s
       WHERE s.created_at < ?
         AND NOT (s.disposition = 'QUARANTINE' AND s.released_at IS NULL)
         AND s.id NOT IN (
           SELECT v.id FROM security_scans v
           JOIN (
             SELECT package_version_id, MAX(created_at) AS latest_at FROM security_scans
             WHERE package_version_id IS NOT NULL GROUP BY package_version_id
           ) m ON v.package_version_id = m.package_version_id AND v.created_at = m.latest_at
         )
       ORDER BY s.created_at ASC`,
      cutoff,
    );

    const ids: string[] = [];
    for (const row of rows) {
      if (!apply) {
        ids.push(row.id);
        continue;
      }
      // 报告 meta 文件先删；删除失败不阻塞 DB 清理（孤儿 meta 可被离线巡检发现）
      if (row.report_key) {
        await fsp.rm(path.join(getConfig().dataDir, row.report_key), { force: true }).catch((err) => {
          this.logger.warn(`扫描报告文件清理失败 ${row.report_key}: ${(err as Error).message}`);
        });
      }
      this.db.run('DELETE FROM security_findings WHERE scan_id = ?', row.id);
      this.db.run('DELETE FROM security_scans WHERE id = ?', row.id);
      ids.push(row.id);
    }

    // 已完成扫描任务与埋点事件：队列/观测数据，超期直接回收
    let jobCount = 0;
    let telemetryCount = 0;
    if (apply) {
      const jobs = this.db.run(
        "DELETE FROM security_scan_jobs WHERE status IN ('COMPLETED', 'FAILED') AND created_at < ?",
        cutoff,
      );
      jobCount = jobs.changes;
      const telemetry = this.db.run('DELETE FROM telemetry_events WHERE occurred_at < ?', cutoff);
      telemetryCount = telemetry.changes;
    } else {
      jobCount =
        this.db.get<{ c: number }>(
          "SELECT COUNT(*) AS c FROM security_scan_jobs WHERE status IN ('COMPLETED', 'FAILED') AND created_at < ?",
          cutoff,
        )?.c ?? 0;
      telemetryCount = this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM telemetry_events WHERE occurred_at < ?', cutoff)?.c ?? 0;
    }

    if (apply && ids.length > 0) {
      this.audit.log({
        actorId: 'system',
        action: 'security.scan.purge',
        resourceType: 'security_scan',
        resourceId: ids[0],
        result: 'success',
        detail: { retentionDays: cfg.scanRetentionDays, purged: ids.length, jobs: jobCount, telemetry: telemetryCount },
      });
    }

    return { applied: apply, retentionDays: cfg.scanRetentionDays, cutoff, scanCount: ids.length, jobCount, telemetryCount, ids };
  }

  /** 隔离区概况：待复核数、超期数、占用字节与目录权限，供健康检查与指标使用 */
  async quarantineStats(includeBytes = true) {
    const cfg = getConfig().security;
    const rows = this.db.all<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM security_scans
       WHERE disposition = 'QUARANTINE' AND released_at IS NULL AND quarantine_path IS NOT NULL`,
    );
    const cutoff = Date.now() - cfg.quarantineRetentionDays * 24 * 60 * 60 * 1000;
    let bytes = 0;
    let expired = 0;
    for (const row of rows) {
      if (includeBytes) bytes += await pathSize(path.join(cfg.quarantineDir, row.id));
      if (Date.parse(row.created_at) < cutoff) expired++;
    }
    const mode = await fsp.stat(cfg.quarantineDir).then((stat) => stat.mode & 0o777).catch(() => 0);
    return {
      pending: rows.length,
      expired,
      bytes,
      retentionDays: cfg.quarantineRetentionDays,
      dirMode: mode ? `0${mode.toString(8)}` : 'unknown',
      lastPurgeAt: this.lastPurgeAt,
    };
  }
}
