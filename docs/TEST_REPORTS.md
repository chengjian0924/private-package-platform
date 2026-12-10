# 源鉴平台 · 测试与验收报告（存档）

> 本文件由五份阶段性报告合并归档（2026-12-09），每节保留原报告全部内容，仅标题降一级。
> **注意**：各节用例/套件数字均为当时测试时点的结果，不代表当前基线。当前基线见 `docs/开发文档.md` 测试章节：`npm test` 71 套件 / 500 用例全绿，`npm run test:system` 22/22。

| # | 报告 | 日期 | 原文件（已删除） |
| --- | --- | --- | --- |
| 1 | [模块完善功能验收报告](#1-模块完善功能验收报告) | 2026-11-16 | `MODULE_COMPLETION_ACCEPTANCE.md` |
| 2 | [模块测试报告（三轮）](#2-模块测试报告三轮-2026-11-18) | 2026-11-18 | `MODULE_TEST_REPORT.md` |
| 3 | [集成测试报告](#3-集成测试报告) | 2026-11-18 | `INTEGRATION_TEST_REPORT.md` |
| 4 | [系统测试报告](#4-系统测试报告) | 2026-11-18 | `SYSTEM_TEST_REPORT.md` |
| 5 | [本地源鉴运行与双源安装验证报告](#5-本地源鉴运行与双源安装验证报告) | 2026-11-19 | `LOCAL_RUNTIME_VERIFICATION.md` |


---

## 1. 模块完善功能验收报告（2026-11-16）

> 原标题：# 模块完善功能验收报告

- **日期**：2026-11-16
- **范围**：MVP 交付基线（A/B 批次完成后）之上的模块完善改造，批次 1-6 全部闭环
- **结论**：**通过**。typecheck / build / 全量测试（19 套件 113 用例）全绿，dist 产物部署形态冒烟通过，新增功能均有对应测试覆盖

### 1. 验收范围

本次改造针对 MVP 阶段登记的遗留项，按六条规范逐批实施：

| 批次 | 规范条目 | 完成项 | 状态 |
| --- | --- | --- | --- |
| 1. npm 发布通道加固 | 补全业务逻辑 / 异常边界 | 多版本原子发布（RV-22）、SRI integrity 权威校验（RV-23）、附件 key 精确匹配、自定义 dist-tags 持久化 | ✅ |
| 2. 隔离区与复检一致性 | 补全业务逻辑 / 异常边界 | 放行幂等三段式 claim/complete/abandon（RV-18）、复检互斥（RV-19）、隔离列表按 sha 分组 versions[]（RV-17）、批量放行 | ✅ |
| 3. 审计转储与保留期 | 补全业务逻辑 / 接口闭环 | 审计每日转储脚本（C-04，上线前必须项）、扫描/报告/埋点保留期清理（RV-26）、报告下载审计（RV-31） | ✅ |
| 4. 单元测试体系 | 单元测试 | jest 支持 `*.spec.ts` 单测通道，补 4 套件 24 用例（包名规范化、摘要工具、审计脱敏、遥测） | ✅ |
| 5. 结构与注释 | 可维护性 | 关键路径中文注释（两阶段发布、三段式处置、保留期清理、转储校验）；telemetry `list()` 死代码清理 | ✅ |
| 6. 全模块联调 | 联调验收 | typecheck + build + 19 套件 113 用例 + dist 生产形态冒烟（健康/登录/转储脚本） | ✅ |

### 2. 功能验收明细

#### 2.1 npm 发布通道（批次 1）

| 用例 | 验证点 | 结果 |
| --- | --- | --- |
| registry.e2e：多版本原子发布 | `{1.1.0, 1.5.0, 1.2.0}` 中 1.5.0 重复 → 整体 409，packument 不含 1.1.0/1.2.0 | ✅ |
| registry.e2e：SRI 权威校验 | integrity 填错 + shasum 填对 → 400 `PKG_INTEGRITY_MISMATCH`（旧实现会被 shasum 掩盖放过） | ✅ |
| registry.e2e：dist-tags | `--tag beta` 发布后 packument `dist-tags.beta` 持久化输出；标签指向非本次版本 → 400 `SYS_VALIDATION` | ✅ |

实现要点：预检（解码→大小→SRI→查重→预扫描）全部通过后，单事务（`db.tx()`）写入全部版本；回滚时对象文件按内容寻址自然成为孤儿，由既有 orphans 清扫回收。`packages` 表新增 `dist_tags` 列（`ensureColumn` 迁移，存量库自动补列）。

#### 2.2 隔离区与复检（批次 2）

| 用例 | 验证点 | 结果 |
| --- | --- | --- |
| quarantine.e2e：放行幂等 | 二次放行返回 `already=true`，审计仅 1 条 release，包只入库一次 | ✅ |
| quarantine.e2e：批量放行 | `POST quarantine/release`（ids 数组）逐条独立结果，无效 id 报 `SEC_NOT_FOUND`，空 ids 400 | ✅ |
| quarantine.e2e：versions 分组 | 隔离列表按 sha256 分组输出 `versions[]`，组内每条记录可独立追溯 | ✅ |
| quarantine.e2e：复检互斥 | 存在 RUNNING 运行记录时 manual 复检 → 409 `SEC_RESCAN_BUSY`；进程崩溃残留的僵尸锁（>24h）自动释放 | ✅ |

新增错误码：`SEC_QUARANTINE_BUSY`（409）、`SEC_RESCAN_BUSY`（409）。

#### 2.3 审计转储与保留期（批次 3）

| 用例 | 验证点 | 结果 |
| --- | --- | --- |
| retention.e2e：保留期清理 | dry-run 预览 → apply 删除超期扫描；每版本保留最近一次（徽标依赖）；报告文件同步清理 | ✅ |
| retention.e2e：报告下载审计 | 下载 json 报告 → `audit_logs` 落 `security.report.download`（含格式与包坐标） | ✅ |
| retention.e2e：转储脚本 | 全量快照 + 哈希链校验通过（退出码 0，行数与库内一致）；同日重跑幂等覆盖 | ✅ |
| retention.e2e：篡改检出 | 库副本上篡改一行审计 → 退出码 1 + `.BROKEN` 取证文件 | ✅ |
| retention.e2e：留存底线 | `--retention 90` → 退出码 2 拒绝执行（等保 ≥180 天） | ✅ |

配置与接口：`SECURITY_SCAN_RETENTION_DAYS`（默认 180，0 关闭）、`POST /api/v1/security/maintenance/purge-scans`（默认 dry-run）、`scripts/audit-dump.mjs`（`AUDIT_DUMP_DIR` 必填，转储文件 0444 只读）。

#### 2.4 单元测试体系（批次 4）

| 套件 | 覆盖 | 用例数 |
| --- | --- | --- |
| unit/names.spec.ts | npm/PyPI（PEP 503）包名规范化与合法性边界（scope、长度 214、非法字符） | 10 |
| unit/http-util.spec.ts | sha256Hex/digestOf（sha256/sha1/SRI sha512）与 node:crypto 对齐、空内容边界 | 5 |
| unit/audit-sanitize.spec.ts | 审计脱敏：敏感键打码、深度上限 4、数组截断 50、长串截断 500 | 5 |
| unit/telemetry.spec.ts | 埋点写入（schema 版本、traceId、payload 兜底）、行序递增 | 3 |

jest 配置：`testRegex` 扩展为 `.*\.(e2e-)?spec\.ts$`，单测与 e2e 同命令运行、互不影响。

### 3. 联调验证

| 项 | 命令/方式 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | ✅ 0 错误 |
| 构建 | `npm run build` | ✅ 产物正常 |
| 全量测试 | `npm test` | ✅ 19 套件 113 用例全绿（改造前 78 → 净增 35） |
| 部署形态冒烟 | dist 产物 + 生产环境变量启动 | ✅ `/api/v1/health` 200（production）；admin 登录成功并触发首登强制改密（符合设计）；包列表 403（改密前会话受限，符合设计） |
| 转储脚本生产冒烟 | 真实生产库跑 `audit-dump.mjs` | ✅ 哈希链校验通过、快照 0444 只读 |

### 4. 变更清单

**源码**（8 文件）：
- `src/registry-npm/registry-npm.controller.ts`：publish 两阶段重写
- `src/packages/packages.service.ts`：`insertVersionSync` 拆分、`insertVersionsAtomic`、`mergeDistTags`、`assertNotDuplicate` 公共化、packument 合并标签
- `src/security/security.service.ts`：隔离处置三段式、复检互斥、`purgeExpiredScans`、隔离列表分组
- `src/security/security.controller.ts`：release/remove 重编排、批量放行、purge-scans 接口、报告下载审计
- `src/security/scheduler.ts`：保留期清理接入定时任务
- `src/config/config.ts`：`scanRetentionDays` 配置
- `src/db/database.service.ts`：`packages.dist_tags` 列 + 迁移
- `src/audit/audit.service.ts`：`sanitizeAuditDetail` 导出；`src/telemetry/telemetry.service.ts`：死代码清理

**脚本**：`scripts/audit-dump.mjs`（新增）

**测试**：`registry.e2e-spec.ts` +3、`security-quarantine.e2e-spec.ts` +3、`retention-audit.e2e-spec.ts`（新增）+5、`test/unit/`（新增）4 套件 24 用例

**文档**：`docs/DEPLOYMENT.md`（8.2 审计转储章节、环境变量、验收清单第 12 项、残余风险更新）、`README.md`（环境变量表）

### 5. 遗留事项（本次范围外，已在 HANDOFF 登记）

- **C1-C4 架构升级**：数据层外部化、多实例、扫描独立服务、HA 拓扑（超出单机 MVP 边界）
- **目标主机 A4 验收**：需 Linux 主机环境，按 DEPLOYMENT 第 7 章清单执行（已新增第 12 项审计转储验收）
- **RV-30**：扫描结果 sha256 缓存（当前仅并发去重）
- **RV-32 / O-07**：安全规则外置（当前硬编码于 `rules.ts`）
- **RV-27 / RV-28**：控制台分页筛选 UI、漏洞库浏览页（前端迭代项，后端接口已就绪）

---

## 2. 模块测试报告（三轮）(2026-11-18)

> 原标题：# 源鉴平台 · 模块测试报告

| 项目 | 内容 |
| --- | --- |
| 被测项目 | 源鉴 · 内网依赖安全治理平台 MVP（`yuanjian` v1.0.0） |
| 测试阶段 | 模块测试（单元 / 模块级），**未执行集成测试与系统测试** |
| 测试日期 | 2026-11-18 |
| 测试框架 | Jest 29 + ts-jest，Node `node:test` SQLite |
| 执行命令 | `npx jest --runInBand --forceExit test/unit` |
| 测试环境 | `test/setup-env.ts` 注入（NODE_ENV=test，DATA_DIR 隔离，指纹与生产基线一致） |

> **第二轮（缺陷修复 + 用例扩充）已完成**：修复 F-01、F-02 两处产品代码，并在原有 105 用例基础上扩充至 **150 用例，全部通过**。
> **第三轮（观察项处置）已完成**：确认「未知生态回落 pypi」无实际影响、不改代码；确认审计脱敏名单盲点为真实风险并修复（F-03），用例增至 **151，全部通过**。各节内容为最终状态。

### 一、总体结果（修复后）

| 指标 | 数值 |
| --- | --- |
| 测试套件 | 13 个（执行 13） |
| 测试用例 | **151 个**（首轮 105 + 第二轮 45 + 第三轮 1） |
| 通过 | **151** |
| 失败 | **0** |
| 通过率 | 100% |
| 执行耗时 | 约 4 秒 |
| 类型检查 | `npm run typecheck` 通过 |

结论：**首轮 2 个缺陷 + 第三轮 1 个确认有影响的观察项均已修复并回归验证通过，151 个模块用例全绿；未执行集成/系统测试。**

### 二、模块清单与覆盖情况

| # | 功能模块 | 源码位置 | 测试文件 | 用例数 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 1 | 口令规则 / 批量建号解析 | `auth/password.ts`、`auth/batch-import.util.ts` | `password-rules.spec.ts` | 10 | 全过 |
| 2 | 口令哈希与初始密码 | `auth/password.ts` | `password-hash.spec.ts` *(新增)* | 10 | 全过 |
| 3 | 包名规范化 | `packages/names.ts` | `names.spec.ts` | 17 | 全过 |
| 4 | 包元数据 / 完整性校验 | `packages/package-validator.ts` | `package-validator.spec.ts` | 24 | 全过 |
| 5 | 漏洞库版本范围匹配 | `security/vuln.service.ts` | `vuln-version.spec.ts` *(新增)* | 11 | 全过 |
| 6 | 安全行为规则（误报回归） | `security/scan-runner.ts`、`rules.ts` | `behavior-false-positive.spec.ts` | 2 | 全过 |
| 7 | 审计详情脱敏 | `audit/audit.service.ts` | `audit-sanitize.spec.ts` | 12 | 全过（F-03 已修） |
| 8 | 摘要 / 时间工具 | `common/http.util.ts` | `http-util.spec.ts` | 5 | 全过 |
| 9 | 接口限流 / 磁盘水位判定 | `common/http-security.ts`、`disk-guard.service.ts` | `rate-limit-disk.spec.ts` *(新增)* | 19 | 全过 |
| 10 | 统一错误码 | `common/errors.ts` | `errors.spec.ts` *(新增)* | 10 | 全过（F-02 已修） |
| 11 | 配置字典覆盖层 | `config/overrides.ts` | `config-overrides.spec.ts` *(新增)* | 9 | 全过 |
| 12 | 存储路径与对象读写 | `storage/storage.service.ts` | `storage-path.spec.ts` *(新增)* | 19 | 全过（F-01 已修） |
| 13 | 遥测埋点 | `telemetry/telemetry.service.ts` | `telemetry.spec.ts` | 3 | 全过 |

> 第一轮：原 7 套件 60 用例 → 新增 6 套件 45 用例（共 105），发现 2 缺陷。
> 第二轮：修复 2 缺陷，并扩充 45 用例至 150（存储 +13、限流磁盘 +8、包名 +6、审计 +6、口令哈希 +4、漏洞版本 +3、错误码 +2、配置 +3）。

### 三、测试维度说明

每个模块均按四类场景设计用例：

- **核心逻辑**：纯函数逐位对齐标准实现（如 `sha256Hex` 对齐 `node:crypto`）、区间匹配、状态机等。
- **正常流程**：合法输入得到预期输出（正确口令校验通过、合法 key 解析到 DATA_DIR 内、区间内版本命中）。
- **边界条件**：长度上下限（8 位口令、214 字符包名）、窗口临界值、水位阈值（85%/95%）、窗口到期重计数、`~=` / `==1.*` 版本语义、`totalBytes=0` 兜底。
- **异常场景**：脏数据不抛错（空哈希返回 false、超大 scrypt 参数防 DoS）、目录穿越、未登记错误码、非法文件类型、被篡改的完整性摘要。

### 四、发现的问题

#### F-01　`StorageService.absolutePath` 路径前缀混淆（中危，纵深防御缺陷）

- **状态**：首轮失败（`BUG-F01`），第二轮已修复并通过（`storage-path.spec.ts` → `F-01 回归`）
- **源码**：`src/storage/storage.service.ts:134-141`
- **现象**：校验逻辑为 `abs.startsWith(path.resolve(base))`。当兄弟目录名恰好以 `DATA_DIR` 目录名为前缀时，`../<baseName>-evil/secret.txt` 解析后仍以 base 字符串开头，校验被绕过，函数返回 DATA_DIR 之外的绝对路径且不抛错。
- **复现步骤**：
  1. 设 `DATA_DIR = /tmp/yuanjian-storage-unit-abc`；
  2. 调用 `storage.absolutePath('../yuanjian-storage-unit-abc-evil/secret.txt')`；
  3. 预期：抛 `非法存储路径`；实际：正常返回 `/tmp/yuanjian-storage-unit-abc-evil/secret.txt`。
- **影响范围**：`absolutePath` 被导入服务（`detail.storedFile`）、npm / PyPI 注册表控制器（`version.storage_key`）、安全服务共 9 处调用。**当前所有调用方传入的都是系统生成的相对 key**（`batches/<uuid>/files/<清洗后文件名>`、`objects/<sha256前2位>/<sha256>`），未见外部输入直达路径，因此**当前无已确认的可利用链路**；但作为唯一路径防线，其契约已失效，一旦未来有可控 key 传入即升级为任意文件读取。属于中危纵深防御缺陷。
- **修复建议**：改用基于路径段的判定，不要字符串前缀比较：
  ```ts
  const root = path.resolve(base);
  const abs = path.resolve(base, relativeKey);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('非法存储路径');
  return abs;
  ```
  已按此方案修复，`F-01 回归` 用例已转绿。

#### F-02　错误码 `BATCH_EMPTY` 未在错误码表登记（低危，用户体验缺陷）

- **状态**：首轮失败（`BUG-F02`），第二轮已修复并通过（`errors.spec.ts` → `F-02 回归`）
- **源码**：抛出点 `src/import/import.service.ts:528`；错误码表 `src/common/errors.ts:10-105`
- **现象**：`commit()` 在批次条目数为 0 时抛 `new ApiError('BATCH_EMPTY')`，但 `ERROR_DEFS` 中无此键。构造器回退为 `{ status: 400, message: 'BATCH_EMPTY' }`，前端拿到的是英文裸 code，而非统一中文提示。同类兄弟码 `BATCH_NOT_FOUND` / `BATCH_NO_FILES` / `BATCH_STATE_INVALID` 均已登记，属遗漏。
- **复现步骤**：
  1. 静态扫描全部 `fail(...)` / `new ApiError(...)` 调用，与 `ERROR_DEFS` 求差集 → 差集为 `['BATCH_EMPTY']`；
  2. 或构造状态为 `VALIDATED` 且条目数为 0 的批次调用 `commit()`，观察返回 `message = 'BATCH_EMPTY'`。
- **影响范围**：仅影响“批次校验完成后条目为空即提交”这一边界路径；当前批次保存时通常已有条目，触发概率低。影响为错误提示退化，不涉及数据安全与权限。
- **修复建议**：在 `ERROR_DEFS` 增加一条，例如 `BATCH_EMPTY: { status: 400, message: '批次中没有可入库的条目' }`。已按此登记，`F-02 回归` 用例已转绿；全量一致性断言已保留，防止后续再漏登记。

#### F-03　审计脱敏名单未覆盖常见凭据键名（中危，凭据外泄风险）

- **状态**：第三轮确认有影响并修复（`audit-sanitize.spec.ts` → `F-03 回归`）
- **源码**：`src/audit/audit.service.ts:20`
- **现象**：脱敏名单 `SENSITIVE_KEYS = /pass(word)?|token|secret|authorization|credential/i` 未覆盖 `x-api-key`、`apiKey`、`api_key`、`privateKey`、`session_id`、`session`、`auth`、`cookie` 等常见凭据键名。审计 `detail` 按**键名**脱敏，这些键会原样落库。
- **影响范围**：审计日志落盘且可导出（`audit.controller.ts`），并进入 `prev_hash` 哈希链。`packages.controller.ts` 把 `deleteVersion`/`restoreVersion` 的 `result` 对象整体展开写入 `detail`；任何后续把带上述键名对象写入 detail 的调用点都会静默泄露凭据到持久化审计。属真实风险，非理论问题。
- **修复**：扩展正则覆盖 `api[_-]?key` / `x-apikey` / `private[_-]?key` / `session[_-]?id` / `passwd` 等词片段，并增加 `SENSITIVE_EXACT_KEYS` 精确集合处理 `session`/`auth`/`cookie`/`set-cookie`/`apikey`/`sessionid` 等短键（用整键匹配避免误伤 `revokedSessions`、`sessionCount`、`actorRole` 等统计字段）。

#### O-01　未知生态回落 pypi（无实际影响，不修复）

- **结论**：保持现状，不改代码。
- **依据**：`isValidName`/`normalizeName` 的全部调用点中，`ecosystem` 均为内部产生——导入阶段由文件名/清单识别后写死 `'npm'`/`'pypi'`（`import.service.ts:264,270,276`），`packages.controller.ts:19` 对 query 参数做了白名单过滤，TS 类型已约束为 `'npm' | 'pypi'`。外部无法传入未知生态，该回落分支不可达。改它属于无意义重构，违背"保持核心行为不变"。

### 五、缺陷修复与测试用例扩充（第二、三轮）

#### 5.1 产品代码改动（共 3 处，无接口签名与核心行为变更）

| 文件 | 改动 | 原因 | 影响范围 |
| --- | --- | --- | --- |
| `src/storage/storage.service.ts` | `absolutePath` 把 `abs.startsWith(base)` 改为 `path.relative(base, abs)` 后判断 `rel === '..' \|\| rel.startsWith('..' + path.sep) \|\| path.isAbsolute(rel)` | 字符串前缀比较把同前缀兄弟目录误判为在根内；改用路径段判定按真实层级越界检查 | 仅路径合法性判定结果；正常 key 解析结果、返回类型、`Error('非法存储路径')` 异常类型与文案均不变；`''`/`.` 指向根目录仍放行 |
| `src/common/errors.ts` | `ERROR_DEFS` 批次分组新增 `BATCH_EMPTY: { status: 400, message: '批次中没有可入库的条目' }` | 抛出的 `BATCH_EMPTY` 未登记，构造器回退成英文裸 code | 仅该错误码的展示文案由 `BATCH_EMPTY` 变为中文；status 仍 400，接口与调用签名不变 |
| `src/audit/audit.service.ts`（第三轮） | 扩展 `SENSITIVE_KEYS` 覆盖 api-key/private-key/session-id/passwd 等写法；新增 `SENSITIVE_EXACT_KEYS` 整键集合处理 session/auth/cookie 等短键 | 脱敏名单漏掉常见凭据键名，审计 detail 按键名脱敏会静默落库 | 仅扩展被脱敏的键名集合；`sanitizeAuditDetail` 签名不变；已验证 `revokedSessions`/`sessionCount`/`actorRole` 等统计字段不误伤 |

未改动任何其他源码；无重构、无依赖增减。类型检查 `npm run typecheck` 通过。

#### 5.2 新增测试覆盖点（共 +46 用例）

**F-01 路径安全回归（`storage-path.spec.ts`，6→19）**
- 合法路径：普通 key、空 key/`.` 指向根目录、`./` 前导与 `..` 内部归一
- 非法输入：`../` 父级穿越、同前缀兄弟目录（`base-evil`、`base2`）、绝对路径、多层绕过后再绕回、`../../` 连续上跳
- 存储读写：空 Buffer、128KB 较大写入、`putMeta` 字符串/Buffer 一致 key、删除不存在对象返回 false
- 文件名清洗：安全字符保留、绝对路径取 basename、空文件名边界

**F-02 错误码回归（`errors.spec.ts`，8→10）**
- `BATCH_EMPTY` 返回中文提示且不等于裸 code、全项目抛出码与错误码表一致性门禁
- 空 code / 超长 code / undefined 入参兜底不抛 TypeError

**其他模块边界与异常扩充**
- 口令哈希（6→10）：空/超长/Unicode 口令哈希校验、篡改 salt/key 的哈希校验失败、scrypt 参数越界拒绝、初始密码长度 1 与 128 极端值
- 漏洞版本匹配（8→11）：空白范围、`||` 空分支、非标准版本回退、`==`/`!=` 精确比较
- 限流与磁盘（11→19）：limit=1 边界、极大 windowMs/limit 不溢出、2 万+ key 剪枝兜底、空 key、阈值恰好相等取更严重档、minFreeBytes 严格小于边界、free>total 异常采样、阈值 0 极端配置
- 包名规范（11→17）：null/undefined、单字符与 214/215 长度边界、scope 多段/空段/点开头、连续分隔符折叠、Unicode 拒绝、未知生态回落语义记录
- 审计脱敏（5→12）：空对象/空数组、多命名风格敏感键、非敏感字段不误伤、数组内对象递归脱敏、500 字符边界、F-03 凭据键名回归（api-key/private-key/session-id/cookie 等写法）、统计类键名不误伤
- 配置覆盖层（6→9）：null 值覆盖语义、全分组字段一次性覆盖、清空幂等

#### 5.3 验证结果

- `npx jest --runInBand --forceExit test/unit`：13 套件 / **151 用例全过**，0 失败。
- 首轮两个失败用例（BUG-F01 / BUG-F02）及第三轮 F-03 相关断言均已转为通过的回归用例。
- 「未知生态回落 pypi」经调用链分析判定为不可达分支，以中性用例记录行为、不改代码。

### 六、测试范围边界（明确声明）

- 本次**仅执行模块测试**：测试对象为单个模块内的纯函数与类方法，依赖通过临时目录 / 假对象隔离，不启动完整 Nest 应用、不发起真实 HTTP 请求、不跨模块串联业务流。
- **未执行**集成测试（模块间接口、真实 DB 事务联动）与系统测试（端到端业务场景、性能、部署）。`test/*.e2e-spec.ts` 下的 25 个端到端套件本次未运行。
- 因此本报告不能替代集成/系统测试结论；三个缺陷（F-01/F-02/F-03）已修复且模块测试全绿，后续可进入集成测试阶段。

### 七、修复优先级与后续动作

| 优先级 | 动作 | 状态 |
| --- | --- | --- |
| P1 | 修复 F-01 路径校验，消除潜在任意文件读取面 | 已完成 |
| P2 | 补齐 F-02 错误码，恢复统一中文提示 | 已完成 |
| P3 | 扩充用例并回归，确认 13 套件 / 150 用例全绿 + 类型检查通过 | 已完成 |
| P4 | 评估两个观察项：未知生态回落（无影响，不改）、审计脱敏盲点（有影响，修 F-03） | 已完成 |
| P5 | 确认 13 套件 / 151 用例全绿 + 类型检查通过 | 已完成 |
| P6 | 进入集成测试阶段（另立测试计划），覆盖模块间协作与真实 DB 事务 | 待开展 |

---

## 3. 集成测试报告（2026-11-18）

> 原标题：# 源鉴平台 · 集成测试报告

| 项目 | 内容 |
| --- | --- |
| 被测项目 | 源鉴 · 内网依赖安全治理平台 MVP（`yuanjian` v1.0.0） |
| 测试阶段 | **集成测试**（模块间接口调用、数据流转、核心业务流程） |
| 测试日期 | 2026-11-18 |
| 测试框架 | Jest 29 + ts-jest；Nest 真实 HTTP 服务 + `node:sqlite` 内嵌库（Node v22.22.2） |
| 执行命令 | `npx jest --runInBand --forceExit`（全量）；`npx jest --runInBand --forceExit test/integration-flows.e2e-spec.ts`（新增套件） |
| 测试环境 | `test/setup-env.ts` + 每套件独立 `DATA_DIR` / 空闲端口（见「集成依赖配置」） |
| 与模块测试的关系 | 模块测试（`本档 §2`）验证纯逻辑；本报告验证模块协作，二者互补、不重复 |

### 一、总体结果

| 指标 | 数值 |
| --- | --- |
| 集成测试套件（e2e） | **27 个**（原有 26 + 本次新增 1） |
| 集成测试用例 | **167 个**（原有 161 + 本次新增 6 条跨模块用例） |
| 集成用例通过 / 失败 | **167 / 0** |
| 全量回归套件 | **40 个**（27 e2e + 13 unit） |
| 全量回归用例 | **318 个，全部通过**（167 e2e + 151 unit） |
| 类型检查 | `npm run typecheck` 通过 |
| 执行耗时 | 全量约 30 秒 |

**结论：现有集成基线稳定，26 个原有 e2e 套件（161 用例）全部通过；新增跨模块集成套件 6 条用例全部通过，集成测试合计 167 用例全绿。未发现产品缺陷。测试过程中首次编写的 2 条断言因与真实接口契约不符而失败，已核实为用例问题并按实际行为修正，非产品问题（详见第四节）。**

### 二、测试范围

#### 2.1 集成依赖配置检查

| 检查项 | 结论 |
| --- | --- |
| Node 运行时 | v22.22.2，满足 `node:sqlite` 实验特性要求；启动有 ExperimentalWarning，属正常提示，不影响功能 |
| 外部依赖 | 无独立数据库、无 Redis、无消息队列；SQLite 内嵌库随应用进程启动，降低集成环境搭建成本 |
| 数据隔离 | 每套件 `createTestApp(name)` 以 `data/e2e-<name>` 建独立目录，启动前 `rmSync` 清理、关闭后再次清理，实测无残留 |
| 端口隔离 | 通过 `net` 监听端口 0 动态分配空闲端口，避免与本地进程或套件间冲突 |
| 环境注入 | `test/setup-env.ts` 统一注入 `NODE_ENV=test` 及全部安全/限流参数，与 `.env.test` 对齐，防止直连开发数据 |
| 共享状态清理 | 各套件对配置覆盖层/字典覆盖层调用 `resetConfigCache` / `clearDictionaryOverrides` 共 28 处，跨套件无状态泄漏 |
| 测试夹具 | `fixtures.ts` 生成真实 npm tarball / zip / wheel，安全校验路径被真实覆盖，非占位桩 |

#### 2.2 原有 e2e 覆盖清单（26 套件 / 161 用例，全部通过）

按业务域分组，验证各模块**内部**闭环：

| 业务域 | 套件 | 用例数 |
| --- | --- | --- |
| 认证与授权 | auth、auth-forced-change、token-revoke、token-scope、service-account、admin | 6 套件 |
| 包仓库协议 | registry、registry-python-versions、regression-official-package | 3 套件 |
| 导入与缺包 | import、missing-report | 2 套件 |
| 安全治理 | security、security-quarantine、security-rescan、security-queue、rescan-pacing、disk-guard | 6 套件 |
| 包生命周期 | package-delete、retention、retention-audit、backup | 4 套件 |
| 配置与基础设施 | config、dictionary、http-security、logger、shutdown | 5 套件 |

执行结果：26/26 套件通过，161/161 用例通过。

#### 2.3 本次新增：跨模块数据流集成套件（1 套件 / 6 用例）

新增文件：`test/integration-flows.e2e-spec.ts`。聚焦**同一业务对象依次流经多个模块**时的接口契约与数据一致性，这是按模块切分的原有用例较少覆盖的维度。

| # | 用例 | 涉及模块链路 | 场景类型 |
| --- | --- | --- | --- |
| I-01 | 导入批次 → 校验 → 入库 → 包详情 → registry 下载 → 审计，同一对象全链路数据一致 | import → security → packages → registry → audit | 主要成功路径 |
| I-02 | registry 发布 → 删除 → registry 不可见 → 恢复 → registry 重新可下载 | registry → packages → audit | 状态流转 + 跨模块一致性 |
| I-03 | 缺包上报 → 补包导入 → 入库 → registry 可下载 → 缺包关闭 → 审计闭环 | missing → import → packages → registry → audit | 主要成功路径（业务闭环） |
| I-04 | 高危包隔离 → registry 与包详情均不可见 → 放行 → 两出口同步可见 | security → packages → registry | 关键异常场景 |
| I-05 | 全失败批次 partial 提交成功但零入库，strict 模式整批拒绝 | import → packages | 边界条件（空结果集） |
| I-06 | 重复版本再次导入不产生重复入库，registry 版本数保持不变 | registry → import → packages | 边界条件（幂等/重复数据） |

### 三、执行结果明细

#### 3.1 新增套件逐用例结果

```
PASS test/integration-flows.e2e-spec.ts
  ✓ I-01 导入 → 校验 → 入库 → 详情 → registry 下载 → 审计 (349 ms)
  ✓ I-02 发布 → 删除 → registry 不可见 → 恢复 → 重新可下载 (308 ms)
  ✓ I-03 缺包上报 → 补包 → 入库 → 下载 → 关闭 → 审计 (277 ms)
  ✓ I-04 高危包隔离 → 双出口不可见 → 放行 → 双出口可见 (304 ms)
  ✓ I-05 全失败批次 partial 零入库 / strict 整批拒绝 (474 ms)
  ✓ I-06 重复导入幂等，registry 版本数不变 (358 ms)

Test Suites: 1 passed, 1 total
Tests:       6 passed, 6 total
```

#### 3.2 关键数据流转验证点

- **I-01**：验证 `import-batches` 建批次 → `validate` 产出安全扫描记录 → `commit` 写入包库 → `packages/detail` 可见 → `npm` 协议 packument 与 tarball 可下载（字节数与上传包一致）→ `audit-logs` 可按 `resourceId` 追溯。证明数据从导入模块流出后被 registry 与审计模块正确消费。
- **I-02**：验证包版本的"软删除/恢复"状态在 `packages` 模块与 `registry` 下载出口**同步**——删除后 tarball 返回 404，恢复后返回 200 且内容一致；删除/恢复动作均进入审计。
- **I-03**：验证缺包记录（`missing_dependencies`）经补包接口直接驱动入库，补包后能被 registry 协议下载，缺包状态同步从 `open` 变 `resolved`，补包动作进审计——五模块闭环无断点。
- **I-04**：验证安全隔离结论在多个出口一致生效——高危包被拦截后，registry packument 与包详情同时 404，隔离区可见；放行后两个出口同时恢复可见，体现 `security → packages → registry` 的数据流转。
- **I-05 / I-06**：覆盖空结果集与重复数据两类边界，确认跨模块写入不产生孤立数据或重复版本。

#### 3.3 全量回归

- `npx jest --runInBand --forceExit`：**40 套件 / 318 用例全部通过，0 失败**（27 e2e / 167 用例 + 13 unit / 151 用例）。
- `npm run typecheck`：通过。

### 四、发现的问题、失败原因与处置

#### 4.1 产品缺陷

**本次集成测试未发现产品缺陷。** 26 个原有 e2e 套件与 6 条新增跨模块用例全部通过，模块间接口契约与数据流转行为正常。

#### 4.2 测试编写过程中的失败（均为用例问题，已修正）

首次运行新增套件时 2 条用例失败，经核实均为**我对接口契约的假设错误**，非产品问题：

| 现象 | 失败原因 | 处置 |
| --- | --- | --- |
| I-03 缺包记录查不到：`.find(i => i.name === name)` 返回 undefined | `missing_dependencies` 列表返回的字段是 `normalized_name`（规范化后的包名），不是 `name` | 用例改用 `normalized_name` 匹配后通过 |
| I-05 期望全失败批次提交返回 400 `BATCH_EMPTY`，实际返回 201 | `BATCH_EMPTY` 仅在批次**条目数为 0** 时抛（服务层防御），auto 识别阶段会提前拦截空文件；端到端可达的是"有条目但全 invalid"，partial 正常跳过、提交成功但 committed=0 | 用例改断言为"partial 提交成功零入库 + strict 整批拒绝"的真实行为；`BATCH_EMPTY` 本身的回归由模块测试 `errors.spec.ts` 覆盖 |

修正后 6 条用例全部通过。这两次失败恰好体现了集成测试的价值：**暴露了测试对真实跨模块契约的理解偏差**，避免把错误假设固化进用例。

#### 4.3 观察到的边界说明（非缺陷，未改代码）

- **BATCH_EMPTY 端到端不可达**：auto 导入的空文件在识别阶段即被拦截，服务层 `items.length === 0` 的防御在正常 API 路径下不会触发。该错误码仍保留作为内部防御，模块测试已覆盖其登记与文案。
- **审计哈希链**：由 `retention-audit.e2e-spec.ts` 的转储脚本专门校验（全量快照、篡改取证、180 天底线），本报告不重复建设。
- **配置运行时覆盖**：由 `dictionary.e2e-spec.ts` 覆盖"扫描开关开启/关闭直接改变 registry 入库行为"，跨模块联动已验证，未重复。

### 五、修复建议

本次无需产品代码修复。后续建议：

| 优先级 | 建议 |
| --- | --- |
| P2 | 将 `test/integration-flows.e2e-spec.ts` 纳入常规 CI 的 e2e 阶段，作为跨模块数据流的回归门禁 |
| P3 | 后续如新增"模块间状态同步"类需求（如新的发布渠道、新的处置动作），在 `integration-flows` 中按 I-01~I-06 的模式补充链路用例 |
| P3 | 集成测试当前串行执行（`--runInBand`）以共享 `NODE_ENV` 与配置覆盖层状态；如需并行，应先解决配置缓存的进程内共享问题 |

### 六、测试范围边界（明确声明）

- 本报告聚焦**集成测试**：模块间接口调用、数据流转、核心业务流程。
- 未开展**系统测试**（如多进程拆分部署 `PROCESS_ROLE=console/npm/pypi` 的跨进程协作、真实外部注册表连通性、生产规模性能压测）——这些属于后续系统测试阶段。
- 纯函数/模块内部逻辑由模块测试覆盖（`本档 §2`），本报告不重复。
- 测试全程未修改任何产品源码；仅新增 1 个集成测试文件。

---

## 4. 系统测试报告（2026-11-18）

> 原标题：# 源鉴平台 · 系统测试报告

| 项目 | 内容 |
| --- | --- |
| 被测项目 | 源鉴 · 内网依赖安全治理平台 MVP（`yuanjian` v1.0.0） |
| 测试阶段 | **系统测试**（真实部署形态，多进程拆分） |
| 测试日期 | 2026-11-18 |
| 测试脚本 | `test/system/system-test.mjs`（Node 原生，运行 `dist/main.js`） |
| 执行命令 | `npm run test:system`（= `npm run build` + `node test/system/system-test.mjs`） |
| 部署形态 | `PROCESS_ROLE=console/npm/pypi` 三个独立 OS 进程，共享 `DATA_DIR`（SQLite WAL + 动态端口） |

### 一、测试目标与边界

系统测试验证**单进程 e2e 无法覆盖的多进程协作属性**。与集成测试（`本档 §3`，单进程 AppModule + supertest）的区别：

| 维度 | 集成测试 | 本系统测试 |
| --- | --- | --- |
| 代码形态 | ts-jest 源码 | 生产构建 `dist/main.js` |
| 进程数 | 单进程 AppModule | 三进程 console/npm/pypi |
| 网络 | supertest 内存 HTTP | 真实 TCP 端口 + 原生 fetch |
| 数据 | 单库单连接 | 三进程共享库（WAL 并发） |

**边界**：本报告不覆盖真实外部注册表连通性（离线内网环境）、生产规模性能压测、TLS 网关层——这些需要真实外部依赖或生产环境。

### 二、总体结果

| 指标 | 数值 |
| --- | --- |
| 系统测试用例 | **22 项** |
| 通过 / 失败 | **22 / 0** |
| 稳定性 | 修复后连跑 8 次 + 6 次，均全过 |
| 全量 jest 回归 | **40 套件 / 318 用例全过** |
| 类型检查 | `npm run typecheck` 通过 |
| 发现产品缺陷 | **1 个（已修复）** |

### 三、测试场景与结果

#### 阶段 1：三进程启动与协议探活
- ✓ console/npm/pypi 三进程均启动并响应协议探活（health / ping / simple）
- ✓ 角色隔离：console API 在 npm 进程端口不可用（404）

#### 阶段 2：跨进程认证与令牌
- ✓ 内置管理员账号就绪且首登成功
- ✓ 首登触发强制改密
- ✓ 跨进程改密成功，后续管理 API 用长期口令
- ✓ 改密后 console 进程鉴权通过、改密态持久化
- ✓ console 进程创建 API 令牌
- ✓ console 签发的令牌在 npm 进程可用（跨进程鉴权，共享 DB 验证）

#### 阶段 3：跨进程数据流与状态同步
- ✓ npm 进程发布包成功（写入共享 DATA_DIR）
- ✓ npm 进程发布的包在 console 进程可见（跨进程数据共享）
- ✓ npm 进程下载到与上传字节数一致的 tarball
- ✓ console 删除版本后 npm 进程出口同步 404（跨进程状态一致）
- ✓ console 恢复版本后 npm 进程出口同步恢复

#### 阶段 4：跨进程审计哈希链完整性
- ✓ 三进程并发请求均成功（WAL 写入无冲突）
- ✓ 审计哈希链在多进程写入后完整（9 条，逐条重算 hash 与 prev_hash 校验通过）

#### 阶段 5：优雅停机（真实 SIGTERM）
- ✓ npm 进程收到 SIGTERM 后及时退出（8~13ms）
- ✓ 退出由 SIGTERM 触发（Nest shutdown hook 标准行为）
- ✓ 停机前执行了在途请求排空日志
- ✓ 停机后 npm 端口停止服务

### 四、发现的问题与修复

#### 问题 S-01（产品缺陷）：三进程并发启动偶发 `database is locked`，进程启动失败

| 项 | 内容 |
| --- | --- |
| **现象** | 5 次连跑中 1 次 pypi 进程启动失败，日志：`启动失败 Error: database is locked at DatabaseService.onModuleInit` |
| **根因** | `onModuleInit` 执行 `this.db.exec(SCHEMA)`，而 SCHEMA 首句是 `PRAGMA journal_mode = WAL`。拆分部署三进程同时启动时，切换 WAL 日志模式需要独占锁；但 `PRAGMA busy_timeout = 5000` 写在 SCHEMA 第 11 行（WAL 之后），**超时设置在锁冲突发生时尚未生效**，后启动的进程直接抛 `SQLITE_BUSY` 崩溃 |
| **影响范围** | 多进程拆分部署（`PROCESS_ROLE` 非 `all`）的冷启动；并发启动角色越多、命中概率越高。单进程部署不受影响 |
| **复现** | `npm run build`，同一 DATA_DIR 下按 console/npm/pypi 三角色并发启动 `dist/main.js`，重复约 5 次可复现 |
| **修复** | `src/db/database.service.ts` 的 `onModuleInit`：在 `new DatabaseSync` 之后、`exec(SCHEMA)` 之前**单独执行 `PRAGMA busy_timeout = 10000;`**，让 SCHEMA 内所有语句（含 WAL 切换）都受超时保护 |
| **改动范围** | 仅 1 处产品代码，新增 1 行 pragma + 说明注释。不改接口、不改 SCHEMA 内容、不改业务逻辑 |
| **验证** | 修复后连跑 8 次 + 6 次系统测试全过，`database is locked` 未再出现；全量 jest 318 用例回归通过 |

#### 问题 S-02（测试逻辑）：内置管理员建号竞态导致首登断言偶发失败

| 项 | 内容 |
| --- | --- |
| **现象** | 5 次连跑中 1 次「内置管理员首登触发强制改密」断言失败 |
| **根因** | `main.ts` 中 `ensureBootstrapAdmin()` 在 `app.listen()` 之后异步执行。测试探活只等 `/api/v1/health` 返回 200（代表 HTTP 已监听），此时管理员账号可能尚未建立，登录请求返回失败 |
| **性质** | **测试脚本时序问题，非产品缺陷**。生产环境账号最终一定会建好，这只是测试断言过早 |
| **修复** | `test/system/system-test.mjs`：阶段 2 改用正确初始密码轮询登录（最多 40 次 × 150ms）直到成功，拿到登录结果直接断言，消除建号竞态 |
| **验证** | 修复后 6 次连跑全过 |

#### 问题 S-03（测试断言）：优雅停机退出码断言不符框架设计

| 项 | 内容 |
| --- | --- |
| **现象** | 首次断言期望 SIGTERM 后进程 `code === 0`，实测 `code=null`（shell 下 143） |
| **根因** | 查证 `@nestjs/core@10.4.22` 源码：enableShutdownHooks 的 cleanup 在排空完成后主动 `process.kill(process.pid, signal)` 重新发送信号，进程以 SIGTERM 退出是**框架刻意设计**，非异常终止 |
| **性质** | **测试断言错误，非产品缺陷** |
| **修复** | `test/system/system-test.mjs`：断言改为"及时退出 + 由 SIGTERM 触发 + 有排空日志 + 端口停止服务"，不再要求 `code === 0` |
| **验证** | 修正后连跑全过 |

### 五、修改汇总

| 文件 | 类型 | 改动 |
| --- | --- | --- |
| `src/db/database.service.ts` | **产品代码**（1 处） | `onModuleInit` 在 `exec(SCHEMA)` 前置 `PRAGMA busy_timeout = 10000;`，修复多进程并发启动的 `database is locked` |
| `test/system/system-test.mjs` | 新增测试 | 三进程系统测试脚本，22 项断言；含管理员就绪轮询、Nest 停机语义的正确断言 |
| `package.json` | 配置 | 新增 `test:system` 脚本（`npm run build && node test/system/system-test.mjs`） |

未改动其他产品代码。产品代码改动最小化，仅为数据库初始化增加一条超时 pragma。

### 六、遗留风险

| 风险 | 说明 | 建议 |
| --- | --- | --- |
| `busy_timeout` 是等待而非排队 | 10 秒超时内任一进程完成 WAL 切换即可；若极端并发超过 10 秒仍有理论失败可能。但 14 次连跑未复现，且三角色并发规模有限，风险低 | 若未来角色数增加或启动竞争加剧，可在 `onModuleInit` 外层加有限重试（首次建库场景） |
| 未覆盖真实外部依赖 | 离线内网环境未连真实 npm/PyPI 公网；缺包上报的 registry 404 兜底在 e2e 已用桩验证 | 上线前在预发环境验证真实客户端（npm CLI / twine / pip）连接 |
| 未覆盖生产规模性能 | 未做并发压测、大数据量导入（5000 条目上限）的端到端性能验证 | 按部署文档的验收清单（含 200MB 上传）在预发执行 |
| 未覆盖 TLS 网关层 | 系统测试走明文 HTTP；HTTPS 终止在 Nginx 层 | 按部署文档步骤验证 HTTPS 与证书 |
| SIGTERM 退出码 143 | 运维脚本若以 `exit code === 0` 判定优雅停机，会误判为失败 | systemd 场景用 `SuccessExitStatus=143` 或按 signal 判定 |

### 七、测试阶段全景

| 阶段 | 报告 | 结果 |
| --- | --- | --- |
| 模块测试 | `本档 §2` | 13 套件 / 151 用例，全过（含 F-01/F-02/F-03 修复） |
| 集成测试 | `本档 §3` | 27 e2e 套件 / 167 用例，全过（含 6 条跨模块链路） |
| **系统测试** | **本报告** | **22 项，全过；修复 1 个产品缺陷（S-01）** |

全量回归：`npx jest --runInBand --forceExit` 40 套件 / 318 用例全过，`npm run typecheck` 通过，`npm run test:system` 22 项全过。

---

## 5. 本地源鉴运行与双源安装验证报告（2026-11-19）

> 原标题：# 本地源鉴运行与双源安装验证报告

验证日期：2026-11-19
环境：macOS arm64 / Node 22.22.2 / Python 3.13.12
目标实例：`http://127.0.0.1:3000`（development，`data/dev`）

### 一、服务状态

| 项 | 结果 |
|---|---|
| health | `status: ok`，包数 516（514 npm + 2 pypi），存储占用 66.1% |
| 控制台 `GET /` | HTTP 200，64 KB |
| npm registry `GET /npm/<pkg>` | HTTP 200（`/npm/` 根路径 404 属正常，无空名包） |
| PyPI simple `GET /pypi/simple/` | HTTP 200，索引 numpy / pandas |

服务在验证前已运行于 3000 端口，验证全程未中断，结束时仍为 `ok`。

### 二、numpy 安装（PyPI 源）

源内原有 numpy 2.5.5 / 2.5.4 均为 `cp315-win_arm64`，与本机（Python 3.13 / macOS arm64）不兼容。为使验证具备真实可运行性，先从上游下载兼容 wheel 并上传至源鉴，再完全通过源鉴安装。

**步骤与结果**

| 步骤 | 结果 |
|---|---|
| 下载 `numpy-2.2.6-cp313-cp313-macosx_14_0_arm64.whl`（5.1 MB） | 成功，sha256 `f1372f04…b74d` |
| 插入临时 API token 并 `POST /pypi/legacy/` 上传 | HTTP 200，simple 页出现新版本 |
| `pip install --index-url http://127.0.0.1:3000/pypi/simple/ numpy==2.2.6`（隔离 venv） | 成功，从源鉴下载 5.1 MB，408 MB/s |
| `import numpy` 及计算 | 版本 2.2.6；矩阵乘 `[[19,22],[43,50]]`、特征值 `[-0.3723, 5.3723]` 均正确 |

结论：PyPI 索引 → 文件下载 → sha256 校验 → pip 安装 → 运行时计算，全链路通过。

### 三、npm 包安装（npm 源）

#### 包的选择依据

未指定具体包名，选择标准是与本项目（dsh 内网插件方案）直接相关且能覆盖不同复杂度：

| 包 | 版本 | 选择依据 |
|---|---|---|
| `dshmarket` | 1.73.18-intra.3 | 内网插件市场核心入口，22 个目标插件之一 |
| `dsh-ops` | 0.4.1 | 目标插件之一，验证零直接依赖包的发布/拉取 |
| `dsh-ppt` | 0.20.5 | 目标插件之一，5 个直接依赖，验证传递依赖闭包 |

`.npmrc` 指向 `http://127.0.0.1:3000/npm/`，在隔离目录用真实 `npm install` 安装。

#### 结果

| 项 | 结果 |
|---|---|
| `npm install dshmarket@1.73.18-intra.3` | added 4 packages / 422 ms |
| `npm install dsh-ops` | added 1 package / 511 ms |
| `npm install dsh-ppt` | added 12 packages / 578 ms |
| `npm ls --depth=1` | 三个顶层包与全部传递依赖均解析正确，无 `UNMET DEPENDENCY` |
| tarball 来源 | `package-lock.json` 中均为 `http://127.0.0.1:3000/npm/...` |

`dsh-ppt` 实测依赖树：`@office-kit/pptx@0.21.0`、`@stardustlc/dsh-updates@0.1.4`、`csv-parse@6.1.0`、`fflate@0.8.3`、`jsep@1.4.0`；其 `dsh.bundle.patch` 与 client inject 元数据完整保留。

#### 发现的异常（包自身问题，非源鉴故障）

`require('dshmarket')` 首次失败：

```
Cannot find package '@deepseek-ai/schemastery' imported from .../dshmarket/lib/settings.js
```

原因：`dshmarket` 的 `package.json` 只声明了 `js-yaml`、`undici`，但代码 import 了 `@deepseek-ai/*` 系列包（源码中检索到 20+ 个），属于上游包元数据依赖声明不完整。这些包本应由 dsh 运行时提供，在纯净 npm 项目中不被解析。

处理：从源鉴手动 `npm install @deepseek-ai/schemastery`（源内有 3.19.0 / 3.18.5）后，加载成功，导出 `apply`、`describeProfileContext`、`name`、`useLauncherInstallAnchor`、`useTrustedHosts`。

影响：dsh 实际运行环境自带这些 runtime 包，不影响插件在 dsh 内使用；但若要在普通 Node 项目直接 import dshmarket，需手动补齐 `@deepseek-ai/*` 依赖。

### 四、基础功能测试

| 编号 | 测试 | 期望 | 实际 | 状态 |
|---|---|---|---|---|
| T1 | 未鉴权拉取 npm 公开包 | 200 | 200 | 通过 |
| T2 | 未鉴权访问 PyPI simple | 200 | 200 | 通过 |
| T3 | 未鉴权 npm publish | 401 | 401 | 通过 |
| T4 | 未鉴权 twine upload | 401 | 401 | 通过 |
| T5 | 带 token 访问管理 API | 200 | 200 | 通过 |
| T6 | 不存在的 npm 包 | 404 | 404 | 通过 |
| T7 | integrity 篡改包 | 拒绝 | 400 `PKG_INTEGRITY_MISMATCH` | 通过 |
| T8 | 缺包访问自动登记 | 落库 | `missing_dependencies` 新增记录，hits=1 | 通过 |
| T9 | PyPI wheel 下载哈希 | 与声明一致 | 下载 sha256 与 simple 页声明完全相同 | 通过 |
| T10 | npm tarball 重复下载 | 200 | 200 | 通过 |

**关键日志/响应**

- T7：`{"error":"PKG_INTEGRITY_MISMATCH","reason":"文件摘要与声明不一致","traceId":"5cd54204-..."}` HTTP 400
- T8：`{"dedupe_key":"registry:pypi:definitely-not-a-real-package-xyz:*","ecosystem":"pypi","hits":1,...}`
- T9：下载与声明 sha256 均为 `f1372f041402e37e5e633e586f62aa53de2eac8d98cbfb822806ce4bbefcb74d`

10 项全部通过，无失败项。

### 五、清理与留存

- 验证用 API token 已撤销（`revoked_at` 已写，active token 为 0）
- 临时 venv、npm 项目、wheel 缓存均已删除
- 源鉴服务保持运行；上传的 numpy 2.2.6 wheel 留在 PyPI 源中作为可用包
- 服务最终状态：`status ok`，packages 516

