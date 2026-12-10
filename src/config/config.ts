import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  applyDictionaryOverrides,
  clearDictionaryOverrides,
} from './overrides';

export interface TrustedKey {
  keyId: string;
  pem: string;
}

/**
 * 进程角色：all 为单进程三合一；console/npm/pypi 为拆分部署，
 * 分别只暴露控制台 API、npm registry、PyPI 协议入口。
 */
export type ProcessRole = 'all' | 'console' | 'npm' | 'pypi';

/**
 * 部署形态：direct=对外基址直连各角色端口（Docker 宿主端口映射依赖 0.0.0.0）；
 * gateway=统一走 Nginx，应用只监听回环地址，禁止绕过网关。
 * 默认 direct，保证现有 http 明文直连部署零改动即可启动。
 */
export type DeployMode = 'direct' | 'gateway';

const PROCESS_ROLES: ProcessRole[] = ['all', 'console', 'npm', 'pypi'];
const DEPLOY_MODES: DeployMode[] = ['direct', 'gateway'];

/**
 * 对外入口标识：PUBLIC_BASE_URL 对应控制台，NPM_BASE_URL / PYPI_BASE_URL 各对应一个 registry。
 * 明文 HTTP 豁免按入口粒度配置——内网 npm/pypi 允许 http、控制台走网关 TLS 的混合部署很常见，
 * 用一个全局开关会逼着运维在「全部放行」和「全部拒绝」之间二选一。
 */
export type BaseTarget = 'console' | 'npm' | 'pypi';
export const BASE_TARGETS: BaseTarget[] = ['console', 'npm', 'pypi'];

/** 会话 Cookie 的 Secure 属性策略 */
export type CookieSecureMode = 'auto' | 'always' | 'never';
const COOKIE_SECURE_MODES: CookieSecureMode[] = ['auto', 'always', 'never'];

/** SNTP 时钟源：审计时间与 Token 过期判断的可信基准 */
export interface ClockConfig {
  /** SNTP 服务器；空表示不采样 */
  ntpServer: string;
  ntpIntervalMs: number;
  ntpMaxOffsetMs: number;
}

export interface SecurityConfig {
  /** 漏洞扫描与校验总开关：关闭后上传/导入跳过安全扫描直接入库（字典管理可运行时切换） */
  scanEnabled: boolean;
  /** 达到该等级直接拦截，不入库 */
  blockSeverity: 'critical' | 'high';
  /** 达到该等级进入隔离区，等待人工复核 */
  quarantineSeverity: 'high' | 'medium';
  /** 定期复检间隔（秒），<=0 表示关闭定时任务 */
  rescanIntervalSec: number;
  /** 低峰窗口起止小时（0-23），两者均为 -1 表示不限制；支持跨零点，如 23 → 5 */
  rescanWindowStartHour: number;
  rescanWindowEndHour: number;
  /** 复检逐包间隔（毫秒），降低 CPU 占空比，给在线请求让出扫描槽 */
  rescanPauseMs: number;
  requireSignature: boolean;
  /** 漏洞库未初始化时是否禁止发布（默认只告警） */
  requireAdvisoryDb: boolean;
  /** 同时执行的扫描数量上限，避免大包解析长期占用事件循环 */
  scanConcurrency: number;
  /** 等待队列上限，超过后直接拒绝，防止无界堆积 */
  maxScanQueue: number;
  /** 单次扫描超时，超时按扫描失败处理（fail-closed） */
  scanTimeoutMs: number;
  /**
   * 孤儿对象/隔离目录的清理宽限期（小时），最小 1。
   * 语义是「无引用多久后才允许删」，与 orphanSweepIntervalMs（多久检查一次）相互独立；
   * 对象被复用时刷新 mtime，所以「已存在很久但刚被复用」的对象同样受保护。
   */
  orphanGraceHours: number;
  /** 孤儿对象自动清扫间隔（毫秒），<=0 表示关闭自动清扫、只保留手动接口 */
  orphanSweepIntervalMs: number;
  /** 已完成导入批次的文件保留天数，过期后由维护任务回收 */
  batchRetentionDays: number;
  trustedKeys: TrustedKey[];
  /** 单文件扫描大小上限，超出则只做摘要与结构校验 */
  maxScanFileBytes: number;
  /** 归档内最多解析的条目数，防止 zip bomb */
  maxScanEntries: number;
  /** 归档解压后累计可读字节上限 */
  maxScanTotalBytes: number;
  /** 声明解压总量与压缩包体积之比上限，超过按压缩炸弹拒绝 */
  maxCompressionRatio: number;
  /** 单个嵌套归档允许保留并递归扫描的字节数 */
  maxNestedArchiveBytes: number;
  /** 嵌套归档递归层数，0 表示只标记不展开 */
  maxNestedDepth: number;
  /** 隔离区目录，可通过 QUARANTINE_DIR 指向独立挂载卷 */
  quarantineDir: string;
  /** 隔离样本保留天数，超期且未复核的由维护任务销毁 */
  quarantineRetentionDays: number;
  /** 超期销毁检查间隔（毫秒），<=0 表示关闭自动销毁 */
  quarantinePurgeIntervalMs: number;
  /** 扫描记录与报告保留天数（RV-26），超期清理但每个版本至少保留最近一次；0 表示关闭 */
  scanRetentionDays: number;
}

export interface AppConfig {
  envName: string;
  /** 进程角色：决定了加载哪些路由模块，以及默认监听端口 */
  role: ProcessRole;
  port: number;
  /** 监听地址：direct 形态保持 0.0.0.0（Docker 端口映射需要）；gateway 形态必须为 127.0.0.1 */
  bindHost: string;
  /** 部署形态：direct（默认，直连端口）或 gateway（统一网关） */
  deployMode: DeployMode;
  dataDir: string;
  dbPath: string;
  objectDir: string;
  metaDir: string;
  batchDir: string;
  tmpDir: string;
  publicDir: string;
  publicBaseUrl: string;
  /** registry 专属对外基址：多进程分端口部署时客户端直连各自入口，未设置时回落 publicBaseUrl */
  npmBaseUrl: string;
  pypiBaseUrl: string;
  /** 生产环境允许 http 基址（无 TLS 网关/应用内 HTTPS 时的显式豁免） */
  allowInsecureBaseUrl: boolean;
  /** 允许明文 HTTP 的具体入口；allowInsecureBaseUrl 是它的兼容布尔投影（任一入口放行即为 true） */
  insecureBaseTargets: BaseTarget[];
  sessionTtlSec: number;
  sessionIdleTtlSec: number;
  /**
   * 会话 Cookie 的 Secure 属性策略：
   * auto（默认）按请求实际协议推断，always/never 供反向代理改写与内网排障显式指定。
   * 之所以不跟着 ALLOW_INSECURE_BASE_URL 走：后者是「基址校验豁免」，两者粒度不同——
   * 基址写 https 但用户直连 http 端口时，带 Secure 的 Cookie 会被浏览器丢弃，登录陷入死循环。
   */
  sessionCookieSecure: CookieSecureMode;
  /** 同一账号保留的有效会话上限，超出吊销最早签发的（异常客户端反复登录不会把会话表撑爆） */
  sessionMaxPerUser: number;
  /** 活跃时间回写节流（秒）：每个请求都写 last_seen_at 会让共享 SQLite 长期占着写锁 */
  sessionTouchIntervalSec: number;
  authCacheTtlMs: number;
  /** 本地账号认证：口令强度、失败锁定与首启管理员引导 */
  auth: {
    passwordMinLength: number;
    loginMaxFailures: number;
    loginLockMinutes: number;
    /**
     * 新建 API 令牌的默认有效期（天）。0 表示不过期。
     * 存量令牌在加列前签发，expires_at 为空，按「永不过期」处理，不会被本次升级影响。
     */
    apiTokenTtlDays: number;
    bootstrapUsername: string;
    /** 内置管理员与新建管理员的固定初始密码（首登强制改密） */
    initialPasswordAdmin: string;
    /** 新建 developer / reader 账号的固定初始密码（首登强制改密） */
    initialPasswordUser: string;
  };
  limits: {
    /** 批量导入单文件上限（env 基线，不进字典） */
    maxUploadBytes: number;
    /**
     * npm publish 的 HTTP body 硬天花板（含 base64，约为 tarball 的 1.33 倍）。
     * 在 express.json 启动时固定读取，字典无法突破；仅防止超大请求打爆内存，
     * 真正的业务上限由 limits.maxNpmUploadBytes（字典可控）决定。
     */
    maxNpmPublishBytes: number;
    /** twine 上传的 multer 单文件硬天花板，语义同上，字典无法突破 */
    maxPypiPublishBytes: number;
    /** npm 解码后包文件大小上限（业务层，字典可控） */
    maxNpmUploadBytes: number;
    /** PyPI 上传文件大小上限（业务层，字典可控） */
    maxPypiUploadBytes: number;
  };
  /** /metrics 采集令牌；为空表示不校验（生产建议设置，并用网络 ACL 限制来源） */
  metrics: {
    token: string;
  };
  /** 结构化日志：level 过滤 + 输出格式 */
  log: {
    level: 'debug' | 'info' | 'warn' | 'error';
    format: 'json' | 'text';
    /** 是否额外按天落盘（journald 采集的部署可关闭，关闭后日志保留策略自然空转） */
    fileEnabled: boolean;
    /** 日志目录，默认 <dataDir>/logs */
    dir: string;
  };
  /** 保留与清理：超期未恢复的软删除包、日志文件、过期会话的存活天数（0 表示不自动清理） */
  retention: {
    deletedPackageDays: number;
    logDays: number;
    /**
     * 已失效会话（过期或已吊销）在库里的保留天数，默认 30 天。
     * 会话行既是排障线索也是审计的关联依据，不能登录即删；但也不能无限累积——
     * 每次登录插一行、从不清理，一年下来 sessions 表会成为全库最大的表。
     */
    sessionDays: number;
  };
  /**
   * 包文件备份：开启后按间隔把对象存储里的包增量复制到备份目录。
   * 关闭只停止后续备份，已生成的备份文件不会被删除（备份目录也不参与保留期清理）。
   */
  backup: {
    enabled: boolean;
    /** 增量同步间隔（分钟），每轮只补齐备份目录里缺失的对象 */
    intervalMinutes: number;
    /** 备份目录，默认 <dataDir>/backups */
    dir: string;
    /**
     * 机制A宽限期回收（天）：只删除「源已被平台硬删除/不再被引用」且已在备份目录
     * 停留超过该天数的副本；0=不回收（默认，维持"只增不删"承诺）。仍被引用的对象永不删。
     */
    gcDays: number;
  };
  /**
   * 缺包自动上报：配置本平台为 npm/pypi 源的下游项目拉取失败（404）时，
   * registry 静默记一条缺失依赖，供管理端查看并补包。显式上报接口不受此开关影响。
   */
  missing: {
    autoReport: boolean;
  };
  /** 进程内限流：按 来源 IP + 请求类别 计数 */
  rateLimit: {
    enabled: boolean;
    windowMs: number;
    authMax: number;
    writeMax: number;
    readMax: number;
    /** registry 协议读请求独立配额（/npm/*、/pypi/*），不占用 readMax */
    registryMax: number;
  };
  /** 磁盘水位保护：百分比与最小剩余空间双阈值，任一触发即降级 */
  storage: {
    diskAlertPercent: number;
    diskReadonlyPercent: number;
    minFreeBytes: number;
    checkIntervalMs: number;
    /** 进入/退出阈值的滞回带宽（百分点），避免水位贴阈值时状态反复翻转 */
    diskHysteresisPercent: number;
  };
  /** 优雅停机：先排空在途请求，超过硬超时强制退出 */
  shutdown: {
    graceMs: number;
    hardTimeoutMs: number;
  };
  clock: ClockConfig;
  defaults: { node: string; python: string };
  defaultBatchMode: 'partial' | 'strict';
  security: SecurityConfig;
}

let cached: AppConfig | undefined;

function requireEnv(key: string): string {
  const value = process.env[key];
  if (value === undefined || value === '') {
    throw new Error(`缺少必填环境变量 ${key}，请检查 .env.development / .env.test`);
  }
  return value;
}

function intEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`环境变量 ${key} 必须为数字，当前值: ${raw}`);
  return Math.trunc(parsed);
}

function boolEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return raw.toLowerCase() === 'true';
}

/**
 * ALLOW_INSECURE_BASE_URL 的取值形态：
 * - true/all/1/yes → 三个入口全部放行（与历史布尔语义完全一致）
 * - false/空/0/no   → 全部拒绝
 * - console,npm,pypi 的逗号组合 → 只放行指定入口（内网 registry + 网关 TLS 控制台的混合部署）
 * 拼错的入口直接抛错，避免运维以为放行了某个入口、实际没生效。
 */
function insecureBaseTargetsEnv(key: string): BaseTarget[] {
  const raw = (process.env[key] || '').trim().toLowerCase();
  if (!raw || ['false', '0', 'no', 'off'].includes(raw)) return [];
  if (['true', '1', 'yes', 'on', 'all', '*'].includes(raw)) return [...BASE_TARGETS];
  const aliases: Record<string, BaseTarget> = {
    console: 'console',
    web: 'console',
    public: 'console',
    npm: 'npm',
    pypi: 'pypi',
    pip: 'pypi',
  };
  const out: BaseTarget[] = [];
  for (const part of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
    const target = aliases[part];
    if (!target) {
      throw new Error(
        `环境变量 ${key} 取值非法: ${part}，可选 true/false 或 console/npm/pypi 的逗号组合（如 ALLOW_INSECURE_BASE_URL=npm,pypi）`,
      );
    }
    if (!out.includes(target)) out.push(target);
  }
  return out;
}

function cookieSecureModeEnv(key: string): CookieSecureMode {
  const raw = (process.env[key] || 'auto').trim().toLowerCase();
  if (!COOKIE_SECURE_MODES.includes(raw as CookieSecureMode)) {
    throw new Error(`环境变量 ${key} 取值非法: ${raw}，可选 ${COOKIE_SECURE_MODES.join('/')}`);
  }
  return raw as CookieSecureMode;
}

/** 拆分部署的默认端口：控制台 3000、npm 3001、pypi 3002（测试环境整体 +100，避免与本机开发端口冲突） */
function defaultPort(envName: string, role: ProcessRole): number {
  const base = envName === 'test' ? 3100 : 3000;
  if (role === 'npm') return base + 1;
  if (role === 'pypi') return base + 2;
  return base;
}

function severityEnv(key: string, fallback: string, allowed: string[]): string {
  const raw = (process.env[key] || fallback).toLowerCase();
  if (!allowed.includes(raw)) throw new Error(`环境变量 ${key} 取值非法: ${raw}，可选 ${allowed.join('/')}`);
  return raw;
}

/** 可信公钥通过 JSON 数组配置：[{"keyId":"corp-2026","pem":"-----BEGIN PUBLIC KEY-----..."}] */
function trustedKeysEnv(key: string): TrustedKey[] {
  const raw = process.env[key];
  if (!raw || raw.trim() === '' || raw.trim() === '[]') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`环境变量 ${key} 必须是合法 JSON 数组`);
  }
  if (!Array.isArray(parsed)) throw new Error(`环境变量 ${key} 必须是数组`);
  return parsed.map((item, index) => {
    if (typeof item === 'string') return { keyId: `key-${index}`, pem: item };
    const obj = item as Partial<TrustedKey>;
    if (!obj || typeof obj.pem !== 'string' || obj.pem.trim() === '') {
      throw new Error(`环境变量 ${key} 第 ${index} 项缺少 pem`);
    }
    return { keyId: obj.keyId || `key-${index}`, pem: obj.pem };
  });
}

/**
 * 进程内单例配置；服务与测试均通过此函数读取，保证两套环境参数唯一来源。
 * 返回值 = env 基线 + 字典覆盖（字典管理保存的运行时配置），
 * 无覆盖时返回基线对象本身，与历史行为完全一致。
 */
export function getConfig(): AppConfig {
  if (!cached) buildConfig();
  return applyDictionaryOverrides(cached!);
}

/** env 基线配置：不含字典覆盖，字典管理用于展示「环境默认值」与回退依据 */
export function getEnvConfig(): AppConfig {
  if (!cached) buildConfig();
  return cached!;
}

function buildConfig(): void {
  const envName = process.env.NODE_ENV || 'development';
  // 角色取值非法直接拒绝启动，避免拼错后静默退化成单进程（会重复跑后台任务）
  const roleRaw = (process.env.PROCESS_ROLE || 'all').trim().toLowerCase();
  const role = PROCESS_ROLES.includes(roleRaw as ProcessRole) ? (roleRaw as ProcessRole) : null;
  if (!role) {
    throw new Error(`环境变量 PROCESS_ROLE 取值非法: ${roleRaw}，可选 ${PROCESS_ROLES.join('/')}`);
  }
  const deployModeRaw = (process.env.DEPLOY_MODE || 'direct').trim().toLowerCase();
  const deployMode = DEPLOY_MODES.includes(deployModeRaw as DeployMode) ? (deployModeRaw as DeployMode) : null;
  if (!deployMode) {
    throw new Error(`环境变量 DEPLOY_MODE 取值非法: ${deployModeRaw}，可选 ${DEPLOY_MODES.join('/')}`);
  }
  const dataDir = path.resolve(process.cwd(), process.env.DATA_DIR || './data/dev');
  const mode = (process.env.BATCH_DEFAULT_MODE || 'partial').toLowerCase();
  // 明文 HTTP 豁免按入口解析：布尔语义照旧（true=全部放行），也支持 console,npm,pypi 子集
  const insecureBaseTargets = insecureBaseTargetsEnv('ALLOW_INSECURE_BASE_URL');
  // 配置层先收敛为字面量联合类型，避免下游再做类型断言
  const blockSeverity = severityEnv('SECURITY_BLOCK_SEVERITY', 'critical', ['critical', 'high']);
  const quarantineSeverity = severityEnv('SECURITY_QUARANTINE_SEVERITY', 'high', ['high', 'medium']);

  // A-05：85% 告警、95% 只读；同时叠加最小剩余空间，避免大共享盘上百分比失真
  const diskAlertPercent = intEnv('DISK_ALERT_PERCENT', 85);
  const diskReadonlyPercent = intEnv('DISK_READONLY_PERCENT', 95);
  if (diskAlertPercent <= 0 || diskReadonlyPercent > 100 || diskAlertPercent >= diskReadonlyPercent) {
    throw new Error(
      `磁盘水位阈值不合法：DISK_ALERT_PERCENT=${diskAlertPercent}、DISK_READONLY_PERCENT=${diskReadonlyPercent}，需满足 0 < 告警 < 只读 ≤ 100`,
    );
  }
  // 滞回带宽必须小于两档间距，否则退出阈值会跨到另一档，语义就乱了。
  // 未显式配置时取 2 与「间距 - 1」的较小值：像 99/100 这种紧贴的存量配置
  // 会自动退化为 0（等价旧行为），不会因为升级后引入新校验而起不来。
  const gap = diskReadonlyPercent - diskAlertPercent;
  const hysteresisRaw = (process.env.DISK_HYSTERESIS_PERCENT || '').trim();
  const diskHysteresisPercent =
    hysteresisRaw === '' ? Math.min(2, Math.max(0, gap - 1)) : intEnv('DISK_HYSTERESIS_PERCENT', 0);
  if (diskHysteresisPercent < 0 || diskHysteresisPercent >= gap) {
    throw new Error(
      `磁盘滞回带宽不合法：DISK_HYSTERESIS_PERCENT=${diskHysteresisPercent}，需满足 0 ≤ 滞回 < 只读 - 告警（${gap}）`,
    );
  }

  // A-06：低峰窗口默认关闭（-1），由运维按机房负载显式开启；逐包间隔默认 200ms
  const rescanWindowStartHour = intEnv('SECURITY_RESCAN_WINDOW_START', -1);
  const rescanWindowEndHour = intEnv('SECURITY_RESCAN_WINDOW_END', -1);
  const windowDisabled = rescanWindowStartHour === -1 && rescanWindowEndHour === -1;
  const windowValid =
    rescanWindowStartHour >= 0 &&
    rescanWindowStartHour <= 23 &&
    rescanWindowEndHour >= 0 &&
    rescanWindowEndHour <= 23 &&
    rescanWindowStartHour !== rescanWindowEndHour;
  if (!windowDisabled && !windowValid) {
    throw new Error(
      `复检低峰窗口不合法：SECURITY_RESCAN_WINDOW_START=${rescanWindowStartHour}、SECURITY_RESCAN_WINDOW_END=${rescanWindowEndHour}，需同时为 -1 或 0-23 内不相等的小时`,
    );
  }
  const rescanPauseMs = intEnv('SECURITY_RESCAN_PAUSE_MS', 200);
  if (rescanPauseMs < 0) {
    throw new Error(`复检逐包间隔不合法：SECURITY_RESCAN_PAUSE_MS=${rescanPauseMs}，需 ≥ 0`);
  }
  const shutdownGraceMs = intEnv('SHUTDOWN_GRACE_MS', 25_000);
  const shutdownHardTimeoutMs = intEnv('SHUTDOWN_HARD_TIMEOUT_MS', 35_000);
  if (shutdownGraceMs <= 0 || shutdownHardTimeoutMs <= shutdownGraceMs) {
    throw new Error(
      `停机超时配置不合法：SHUTDOWN_GRACE_MS=${shutdownGraceMs}、SHUTDOWN_HARD_TIMEOUT_MS=${shutdownHardTimeoutMs}，需满足 0 < 宽限 < 硬超时`,
    );
  }

  // 本地认证：阈值一次校验完，避免出现“0 次失败即锁定”这类上线后才炸的配置
  const passwordMinLength = intEnv('PASSWORD_MIN_LENGTH', 8);
  const loginMaxFailures = intEnv('LOGIN_MAX_FAILURES', 5);
  const loginLockMinutes = intEnv('LOGIN_LOCK_MINUTES', 15);
  if (passwordMinLength < 8 || passwordMinLength > 64) {
    throw new Error(`密码最小长度不合法：PASSWORD_MIN_LENGTH=${passwordMinLength}，需在 8-64 之间`);
  }
  if (loginMaxFailures < 1 || loginMaxFailures > 100) {
    throw new Error(`登录失败次数上限不合法：LOGIN_MAX_FAILURES=${loginMaxFailures}，需在 1-100 之间`);
  }
  if (loginLockMinutes < 1 || loginLockMinutes > 1440) {
    throw new Error(`登录锁定时长不合法：LOGIN_LOCK_MINUTES=${loginLockMinutes}，需在 1-1440 之间`);
  }

  // 会话：上限 1-1000，节流间隔 0-3600 秒（0 表示每个请求都回写，仅排障时用）
  const sessionMaxPerUser = intEnv('SESSION_MAX_PER_USER', 20);
  const sessionTouchIntervalSec = intEnv('SESSION_TOUCH_INTERVAL_SEC', 60);
  if (sessionMaxPerUser < 1 || sessionMaxPerUser > 1000) {
    throw new Error(`会话数上限不合法：SESSION_MAX_PER_USER=${sessionMaxPerUser}，需在 1-1000 之间`);
  }
  if (sessionTouchIntervalSec < 0 || sessionTouchIntervalSec > 3600) {
    throw new Error(`会话回写间隔不合法：SESSION_TOUCH_INTERVAL_SEC=${sessionTouchIntervalSec}，需在 0-3600 之间`);
  }

  // 保留与清理：包与日志的存活天数，0 表示不自动清理；上限 10 年挡掉手滑填的 9999
  const deletedPackageRetentionDays = intEnv('DELETED_PACKAGE_RETENTION_DAYS', 30);
  const logRetentionDays = intEnv('LOG_RETENTION_DAYS', 180);
  const sessionRetentionDays = intEnv('SESSION_RETENTION_DAYS', 30);
  for (const [envName, value] of [
    ['DELETED_PACKAGE_RETENTION_DAYS', deletedPackageRetentionDays],
    ['LOG_RETENTION_DAYS', logRetentionDays],
    ['SESSION_RETENTION_DAYS', sessionRetentionDays],
  ] as const) {
    if (value < 0 || value > 3650) {
      throw new Error(`保留天数不合法：${envName}=${value}，需在 0-3650 之间（0 表示不自动清理）`);
    }
  }

  // 包文件备份：默认开启、每小时增量一次；间隔上限一周，0 视为配置错误（关闭备份请用开关，不要填 0）
  const backupIntervalMinutes = intEnv('BACKUP_INTERVAL_MINUTES', 60);
  if (backupIntervalMinutes < 1 || backupIntervalMinutes > 10_080) {
    throw new Error(
      `备份间隔不合法：BACKUP_INTERVAL_MINUTES=${backupIntervalMinutes}，需在 1-10080 之间（要停用备份请设 BACKUP_ENABLED=false）`,
    );
  }
  const backupGcDays = intEnv('BACKUP_GC_DAYS', 0);
  if (backupGcDays < 0 || backupGcDays > 3650) {
    throw new Error(`备份回收宽限期不合法：BACKUP_GC_DAYS=${backupGcDays}，需在 0-3650 之间（0 表示不回收）`);
  }
  const backupDir = path.resolve(
    process.cwd(),
    (process.env.BACKUP_DIR || '').trim() || path.join(dataDir, 'backups'),
  );
  // 备份目录与对象目录重合会把「备份」做成自我复制，直接拒绝而不是留到运行期才发现
  if (backupDir === path.join(dataDir, 'objects')) {
    throw new Error(`备份目录不能与对象目录相同：BACKUP_DIR=${backupDir}`);
  }

  // SNTP 时钟源：用于观测主机时钟偏移，审计时间与 Token 过期判断依赖它
  const ntpServer = (process.env.NTP_SERVER || '').trim();
  const ntpIntervalMs = intEnv('NTP_CHECK_INTERVAL_MS', 300_000);
  const ntpMaxOffsetMs = intEnv('NTP_MAX_OFFSET_MS', 1000);
  if (ntpIntervalMs < 1000) {
    throw new Error(`NTP 采样间隔不合法：NTP_CHECK_INTERVAL_MS=${ntpIntervalMs}，需 ≥ 1000`);
  }
  if (ntpMaxOffsetMs <= 0) {
    throw new Error(`NTP 偏移阈值不合法：NTP_MAX_OFFSET_MS=${ntpMaxOffsetMs}，需 > 0`);
  }

  // B6：隔离区可挂到独立卷；超期销毁默认 30 天、每天检查一次
  const quarantineDir = path.resolve(
    process.cwd(),
    (process.env.QUARANTINE_DIR || '').trim() || path.join(dataDir, 'quarantine'),
  );
  const quarantineRetentionDays = intEnv('QUARANTINE_RETENTION_DAYS', 30);
  const quarantinePurgeIntervalMs = intEnv('QUARANTINE_PURGE_INTERVAL_MS', 24 * 60 * 60 * 1000);
  if (quarantineRetentionDays < 1) {
    throw new Error(`隔离样本保留期不合法：QUARANTINE_RETENTION_DAYS=${quarantineRetentionDays}，需 ≥ 1`);
  }
  if (quarantinePurgeIntervalMs < 0) {
    throw new Error(`隔离区销毁间隔不合法：QUARANTINE_PURGE_INTERVAL_MS=${quarantinePurgeIntervalMs}，需 ≥ 0`);
  }

  cached = {
    envName,
    role,
    deployMode,
    port: intEnv('PORT', defaultPort(envName, role)),
    // direct 形态保持全网卡监听（Docker 端口映射依赖）；gateway 形态由护栏强制收敛到回环
    bindHost: (process.env.BIND_HOST || '').trim() || '0.0.0.0',
    dataDir,
    dbPath: path.join(dataDir, 'platform.db'),
    objectDir: path.join(dataDir, 'objects'),
    metaDir: path.join(dataDir, 'meta'),
    batchDir: path.join(dataDir, 'batches'),
    tmpDir: path.join(dataDir, 'tmp'),
    publicDir: path.resolve(__dirname, '..', '..', 'public'),
    publicBaseUrl: requireEnv('PUBLIC_BASE_URL').replace(/\/+$/, ''),
    // 单进程部署不设 NPM/PYPI_BASE_URL 即与控制台同址；拆进程后各自指向独立入口
    npmBaseUrl: (process.env.NPM_BASE_URL || requireEnv('PUBLIC_BASE_URL')).replace(/\/+$/, ''),
    pypiBaseUrl: (process.env.PYPI_BASE_URL || requireEnv('PUBLIC_BASE_URL')).replace(/\/+$/, ''),
    allowInsecureBaseUrl: insecureBaseTargets.length > 0,
    insecureBaseTargets,
    sessionTtlSec: intEnv('SESSION_TTL_SEC', 28800),
    sessionIdleTtlSec: intEnv('SESSION_IDLE_TTL_SEC', 1800),
    sessionCookieSecure: cookieSecureModeEnv('SESSION_COOKIE_SECURE'),
    sessionMaxPerUser,
    sessionTouchIntervalSec,
    authCacheTtlMs: intEnv('AUTH_CACHE_TTL_MS', 5000),
    auth: {
      passwordMinLength,
      loginMaxFailures,
      loginLockMinutes,
      apiTokenTtlDays: Math.max(0, intEnv('API_TOKEN_TTL_DAYS', 90)),
      bootstrapUsername: (process.env.BOOTSTRAP_ADMIN_USERNAME || '').trim() || 'admin',
      // 固定初始密码：仅用于建号，首次登录必须改密；不参与强度校验（本身就是一次性弱口令）
      initialPasswordAdmin: process.env.INITIAL_PASSWORD_ADMIN || 'admin123',
      initialPasswordUser: process.env.INITIAL_PASSWORD_USER || '123123123',
    },
    limits: {
      maxUploadBytes: intEnv('MAX_UPLOAD_BYTES', 200 * 1024 * 1024),
      // HTTP body 硬天花板：200MB 包体经 base64 膨胀约 1.33 倍，留到 288MB 容纳元数据。
      // 该值在 express.json 初始化时固定，字典只控制下面的业务上限，不能突破此天花板。
      // 实测峰值内存约为请求体的 3 倍（JSON 解析 + 分块解码 + 扫描），上调需评估内存。
      maxNpmPublishBytes: intEnv('MAX_NPM_PUBLISH_BYTES', 288 * 1024 * 1024),
      // twine 走磁盘落盘（multer diskStorage），硬天花板按等容量设置；字典不能突破。
      maxPypiPublishBytes: intEnv('MAX_PYPI_PUBLISH_BYTES', 288 * 1024 * 1024),
      // 业务上限：默认 200MB，可由控制台「字典管理」运行时调整（min 1MB / max 256MB）。
      maxNpmUploadBytes: intEnv('MAX_NPM_UPLOAD_BYTES', 200 * 1024 * 1024),
      maxPypiUploadBytes: intEnv('MAX_PYPI_UPLOAD_BYTES', 200 * 1024 * 1024),
    },
    metrics: {
      token: process.env.METRICS_TOKEN || '',
    },
    // 测试环境默认只输出 warn 以上，避免用例刷屏；生产默认 json 便于日志采集
    log: {
      level: (process.env.LOG_LEVEL || (envName === 'test' ? 'warn' : envName === 'production' ? 'info' : 'debug')) as
        | 'debug'
        | 'info'
        | 'warn'
        | 'error',
      format: (process.env.LOG_FORMAT || (envName === 'development' ? 'text' : 'json')) as 'json' | 'text',
      // 落盘开关与目录：journald 采集的部署可关闭；测试环境默认关闭，避免每个用例往临时目录写日志
      fileEnabled: boolEnv('LOG_FILE_ENABLED', envName !== 'test'),
      dir: path.resolve(process.cwd(), (process.env.LOG_DIR || '').trim() || path.join(dataDir, 'logs')),
    },
    // 软删除包与日志文件的存活期：超期未恢复的软删除包硬删除，超期日志文件删除
    retention: {
      deletedPackageDays: deletedPackageRetentionDays,
      logDays: logRetentionDays,
      sessionDays: sessionRetentionDays,
    },
    // 包文件备份：默认开启；字典里可关闭或改间隔，关闭后已有备份保留
    backup: {
      enabled: boolEnv('BACKUP_ENABLED', true),
      intervalMinutes: backupIntervalMinutes,
      dir: backupDir,
      gcDays: backupGcDays,
    },
    // 缺包自动上报：默认开启；关闭后 404 不再静默登记，显式上报接口仍可用
    missing: {
      autoReport: boolEnv('MISSING_AUTO_REPORT', true),
    },
    // 测试环境默认关闭，避免用例之间共享计数导致误报；需要时显式打开
    rateLimit: (() => {
      const enabled = boolEnv('RATE_LIMIT_ENABLED', envName !== 'test');
      const windowMs = intEnv('RATE_LIMIT_WINDOW_MS', 60_000);
      const authMax = intEnv('RATE_LIMIT_AUTH_MAX', 10);
      const writeMax = intEnv('RATE_LIMIT_WRITE_MAX', 60);
      const readMax = intEnv('RATE_LIMIT_READ_MAX', 600);
      // dshmarket/pip/npm 会按依赖逐个拉 simple/packument/tarball，默认给高配额；
      // 与控制台 API 的 readMax 分桶，避免批量安装把自己的额度打满后误判“不是 registry”
      const registryMax = intEnv('RATE_LIMIT_REGISTRY_MAX', 20_000);

      // 关闭限流只认 RATE_LIMIT_ENABLED 一个开关。*_MAX 填 0 曾经被计费函数当成
      // 「不限流」静默放行，与字典项最小 1 的口径冲突，运维误填会无声关掉防护，
      // 所以启用状态下显式拒绝非正数，避免两套关闭语义并存。
      if (enabled) {
        for (const [name, value] of [
          ['RATE_LIMIT_WINDOW_MS', windowMs],
          ['RATE_LIMIT_AUTH_MAX', authMax],
          ['RATE_LIMIT_WRITE_MAX', writeMax],
          ['RATE_LIMIT_READ_MAX', readMax],
          ['RATE_LIMIT_REGISTRY_MAX', registryMax],
        ] as const) {
          if (!Number.isFinite(value) || value < 1) {
            throw new Error(`${name}=${value} 不合法：必须 ≥ 1；如需关闭限流请设 RATE_LIMIT_ENABLED=false`);
          }
        }
      }

      return { enabled, windowMs, authMax, writeMax, readMax, registryMax };
    })(),
    storage: {
      diskAlertPercent,
      diskReadonlyPercent,
      minFreeBytes: intEnv('DISK_MIN_FREE_BYTES', 1024 * 1024 * 1024),
      checkIntervalMs: intEnv('DISK_CHECK_INTERVAL_MS', 60_000),
      diskHysteresisPercent,
    },
    shutdown: {
      graceMs: shutdownGraceMs,
      hardTimeoutMs: shutdownHardTimeoutMs,
    },
    clock: {
      ntpServer,
      ntpIntervalMs,
      ntpMaxOffsetMs,
    },
    defaults: {
      node: process.env.DEFAULT_NODE_TARGET || '',
      python: process.env.DEFAULT_PYTHON_TARGET || '',
    },
    defaultBatchMode: mode === 'strict' ? 'strict' : 'partial',
    security: {
      scanEnabled: boolEnv('SECURITY_SCAN_ENABLED', true),
      blockSeverity: blockSeverity === 'high' ? 'high' : 'critical',
      quarantineSeverity: quarantineSeverity === 'medium' ? 'medium' : 'high',
      rescanIntervalSec: intEnv('SECURITY_RESCAN_INTERVAL_SEC', 86400),
      rescanWindowStartHour,
      rescanWindowEndHour,
      rescanPauseMs,
      requireSignature: boolEnv('SECURITY_REQUIRE_SIGNATURE', false),
      requireAdvisoryDb: boolEnv('SECURITY_REQUIRE_ADVISORY_DB', false),
      scanConcurrency: intEnv('SECURITY_SCAN_CONCURRENCY', 2),
      maxScanQueue: intEnv('SECURITY_MAX_SCAN_QUEUE', 50),
      scanTimeoutMs: intEnv('SECURITY_SCAN_TIMEOUT_MS', 60_000),
      // 宽限期是「无引用多久后才允许删」，与清扫间隔是两件事：间隔只决定多久检查一次，
      // 宽限期决定对象最早能活多久。设为 0 会让正在上传（对象已落盘、DB 未提交）的文件
      // 在扫描瞬间被删，故下限固定 1 小时——远大于任何单次上传+扫描耗时。
      // 默认取一个扫描周期（6 小时）：删除延迟 6~12 小时，既不会误删在途文件，
      // 也不会让失败上传留下的孤儿在磁盘上压一整天（水位紧张时这点很重要）。
      orphanGraceHours: Math.max(1, intEnv('SECURITY_ORPHAN_GRACE_HOURS', 6)),
      orphanSweepIntervalMs: intEnv('SECURITY_ORPHAN_SWEEP_INTERVAL_MS', 6 * 60 * 60 * 1000),
      batchRetentionDays: intEnv('SECURITY_BATCH_RETENTION_DAYS', 7),
      trustedKeys: trustedKeysEnv('SECURITY_TRUSTED_KEYS'),
      // 与上传硬天花板对齐：否则 200MB 包会先被 INT-010 拦截，导致「允许上传」形同虚设
      maxScanFileBytes: intEnv('SECURITY_MAX_SCAN_FILE_BYTES', 288 * 1024 * 1024),
      maxScanEntries: intEnv('SECURITY_MAX_SCAN_ENTRIES', 5000),
      maxScanTotalBytes: intEnv('SECURITY_MAX_SCAN_TOTAL_BYTES', 32 * 1024 * 1024),
      maxCompressionRatio: intEnv('SECURITY_MAX_COMPRESSION_RATIO', 100),
      maxNestedArchiveBytes: intEnv('SECURITY_MAX_NESTED_ARCHIVE_BYTES', 8 * 1024 * 1024),
      maxNestedDepth: intEnv('SECURITY_MAX_NESTED_DEPTH', 2),
      quarantineDir,
      quarantineRetentionDays,
      quarantinePurgeIntervalMs,
      scanRetentionDays: intEnv('SECURITY_SCAN_RETENTION_DAYS', 180),
    },
  };
}

/** 仅供测试在同一进程内切换环境变量后复用的场景；同时清掉字典覆盖，保证用例间互不串扰 */
export function resetConfigCache(): void {
  cached = undefined;
  clearDictionaryOverrides();
}

/** 配置校验失败：携带完整问题清单，便于一次改完而不是逐条试错 */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`生产配置校验未通过（${problems.length} 项）`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const MIN_NODE = { major: 22, minor: 5 };

function nodeVersion(): { major: number; minor: number } {
  const [major = 0, minor = 0] = process.versions.node.split('.').map((part) => Number(part));
  return { major, minor };
}

/**
 * 生产环境硬性检查：这些项一旦放行就等于放弃身份鉴别或传输安全，
 * 因此统一 fail-fast，不提供“只告警”的降级开关。
 */
export function productionConfigProblems(cfg: AppConfig): string[] {
  if (cfg.envName !== 'production') return [];
  const problems: string[] = [];

  // 内置管理员初始密码是固定弱口令，靠 must_change_password 强制首登改密兜底，
  // 因此这里不再对它做强度校验（校验会导致默认 admin123 直接拒绝建号）

  // 显式豁免 ALLOW_INSECURE_BASE_URL 用于直连部署；默认仍要求 HTTPS（三个入口逐个校验）。
  // 豁免按入口粒度生效：只放行 npm/pypi 时，控制台仍必须是 https，
  // 不会因为「给 registry 开了 http」顺带把登录入口也降级成明文。
  for (const [label, base, target] of [
    ['PUBLIC_BASE_URL', cfg.publicBaseUrl, 'console'],
    ['NPM_BASE_URL', cfg.npmBaseUrl, 'npm'],
    ['PYPI_BASE_URL', cfg.pypiBaseUrl, 'pypi'],
  ] as const) {
    if (base.startsWith('https://')) continue;
    if (cfg.insecureBaseTargets.includes(target)) continue;
    problems.push(
      `${label} 必须为 https://（当前 ${base}）；确需该入口直连 HTTP 请显式设置 ALLOW_INSECURE_BASE_URL=${target}` +
        `（多个入口用逗号分隔，如 console,npm,pypi）`,
    );
  }

  // 网关形态下应用只应监听回环：0.0.0.0 会让后端端口绕过网关 TLS/ACL 直接暴露。
  // direct 形态（默认）必须允许 0.0.0.0：Docker 的 8860/8861/8862 → 3000 端口映射依赖它。
  if (cfg.deployMode === 'gateway' && cfg.bindHost === '0.0.0.0') {
    problems.push(
      `DEPLOY_MODE=gateway 时 BIND_HOST 必须为 127.0.0.1（当前 ${cfg.bindHost}），否则后端端口可绕过网关直连`,
    );
  }

  const version = nodeVersion();
  if (version.major < MIN_NODE.major || (version.major === MIN_NODE.major && version.minor < MIN_NODE.minor)) {
    problems.push(`Node.js 版本过低（当前 ${process.versions.node}），要求 ≥ ${MIN_NODE.major}.${MIN_NODE.minor}`);
  }

  // 数据目录先建后测写权限，避免运行期才发现无法落盘
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.accessSync(cfg.dataDir, fs.constants.W_OK);
  } catch (err) {
    problems.push(`DATA_DIR 不可写（${cfg.dataDir}）：${(err as Error).message}`);
  }

  return problems;
}

/** 启动前调用：非生产环境直接放行，生产环境发现问题即抛错 */
export function assertProductionReady(): void {
  const problems = productionConfigProblems(getConfig());
  if (problems.length) throw new ConfigError(problems);
}
