# 源鉴 · 内网容器化部署手册（三角色拆分 / 双架构 / HTTP 直连）

> 本手册由原《容器化部署手册》与《内网离线容器化部署手册》合并（2026-12-09）。arm64 链路已全流程实测；amd64 镜像已构建并冒烟通过，尚未在真实 x86 目标机部署。systemd 裸机形态见 [DEPLOYMENT.md](DEPLOYMENT.md)；两套备份机制的语义与恢复演练见 [BACKUP_RESTORE.md](BACKUP_RESTORE.md)。

## 1. 适用范围与形态

| 项 | 本方案取值 |
| --- | --- |
| 进程形态 | console / npm / pypi 三容器拆分，后台任务只在 console 跑一次 |
| 对外入口 | 三端口直连，无网关：控制台 `:8860`、npm `:8861`、pypi `:8862` |
| 网关 | `deploy/nginx-container.conf` 已预留但**默认不启用**（compose 的 `gateway` profile；无证书时启动会失败，属预期） |
| TLS | HTTP 直连，显式 `ALLOW_INSECURE_BASE_URL=true`，启动日志会打印明文风险告警 |
| 目标架构 | `linux/arm64`（aarch64，`docker/arm64/`）与 `linux/amd64`（x86_64，`docker/amd64/`）双架构，配置完全对称；镜像 tag 分别为 `yuanjian:arm64` / `yuanjian:amd64`（约 90/91 MB gzip，单架构） |
| 运行环境基线 | Docker Engine ≥ 24（实测 29.7.2）+ Docker Compose v2（已在 **2.10.2** 二进制实测全流程） |
| 运维调度 | 宿主 cron 调用临时容器执行 `backup.sh` / `audit-dump.mjs`（见第 8 节，可选） |
| 数据 | 两个本地 named volume；**仅支持单主机**，SQLite WAL 不能跨 NFS/多主机 |

**宿主机无需安装 Node.js、Python、npm、数据库服务或 sqlite3 CLI**：Node 运行时（含内置 `node:sqlite`）、生产依赖、编译产物 `dist/`、运维脚本与 `sqlite3` CLI 全部固化在应用镜像内，容器启动、健康检查、备份转储都在容器内执行，宿主只负责 Docker 与 cron。Python 在运行期完全不被调用——项目里出现的 `python` 只是 PyPI 包的 `requires_python`、wheel 标签等**兼容性元数据**，由 JS 字符串解析处理。

> 只有 `deploy/yuanjian.service` 的**裸机 systemd 部署**才需要宿主安装 Node ≥ 22.5；本容器方案不走该路径。

## 2. 架构与数据布局

### 2.1 三个容器各自的作用

| 容器 | `PROCESS_ROLE` | 职责 | 为什么单独拆出 |
| --- | --- | --- | --- |
| `yuanjian-console` | `console` | Web 控制台、登录鉴权、批量导入、包管理、审计、安全复核；**唯一**运行后台任务（定期复检、隔离区销毁、扫描恢复、retention、备份调度）的进程 | 后台任务必须全平台单实例，多跑会重复执行；也避免 registry 进程并发建号撞唯一约束 |
| `yuanjian-npm` | `npm` | 只承载 `/npm/*` 协议入口：packument 查询、tarball 下载、`npm publish` | 高频下载流量与控制台管理流量隔离，互不影响；packument 里的 tarball 地址由 `NPM_BASE_URL` 决定 |
| `yuanjian-pypi` | `pypi` | 只承载 `/pypi/*` 协议入口：simple 索引、包下载、twine 上传 | 同上；索引展示地址由 `PYPI_BASE_URL` 决定 |

三者跑的是**同一个镜像**，仅靠 `PROCESS_ROLE` 环境变量切换装配的模块（`resolveAppModule`）：`console` 挂 `ConsoleModule`，`npm` 挂 `NpmModule`，`pypi` 挂 `PypiModule`。三角色都通过 `CoreModule` 挂载 `HealthController` 与 `MetricsController`，因此每个容器都能用 `/api/v1/health` 探活。

### 2.2 相互依赖关系

```
console  ──(service_healthy)──▶  npm
         └──(service_healthy)──▶  pypi
nginx(gateway profile) ──▶ console + npm + pypi
```

- `npm` / `pypi` 都 `depends_on: console: condition: service_healthy`：等控制台健康后才启动，降低首次并发建库时的 SQLite 锁竞争（历史缺陷 S-01 的容器层防御）。
- `nginx` 仅在 `--profile gateway` 启动时才拉起，依赖三个应用全部健康；直连形态下完全不参与。
- 三者**无业务调用依赖**：npm/pypi 不通过 HTTP 调 console，而是共享同一个 SQLite 库和数据目录交换数据。因此它们必须挂同一组卷、且只能在同一台主机上。

### 2.3 端口与数据卷

| 端口 | 所属 | 用途 |
| --- | --- | --- |
| `8860:3000` | console | Web 控制台 + 管理 API + `/api/v1/health`；浏览器和用户操作入口 |
| `8861:3000` | npm | npm registry 协议，客户端配 `registry=http://<host>:8861/npm/` |
| `8862:3000` | pypi | PyPI 协议，pip/twine 配 `-i http://<host>:8862/pypi/simple/` |
| `80` / `443` | nginx（预留） | 仅网关模式启用：80 跳转 443，443 终止 TLS 后按路径分流 |

> 容器内三个进程监听的都是 **3000**（`PORT=3000`），宿主机映射到 8860/8861/8862。改宿主端口只需改 compose 的 `ports` 左侧，同时同步 `.env.production` 里的三个基址。

| 卷 | 容器内路径 | 用途 | 关键点 |
| --- | --- | --- | --- |
| `yuanjian_data` | `/var/lib/yuanjian/data` | `platform.db`（SQLite WAL）、`objects/`（包文件按 sha256 分目录）、`batches/`（导入批次）、`tmp/`、备份目录 | 三容器共享；**必须本地卷**，禁止 NFS/跨主机；备份走 `sqlite3 .backup` 而非拷文件 |
| `yuanjian_quarantine` | `/var/lib/yuanjian/quarantine` | 高危/可疑样本隔离区，目录 0700 | 与业务数据**分卷**是有意设计：恶意样本不随常规备份扩散；启动会自动修正权限 |

卷名前缀 `yuanjian_` 来自 compose 的 `name: yuanjian`。两个卷都由镜像内 uid 10001 的 `yuanjian` 用户持有，宿主 cron 的临时容器用 `-u 10001:10001` 挂载。

## 3. 前置条件与交付物

- 目标机：Docker Engine ≥ 24、Docker Compose v2（兼容 2.10.2）、CPU 架构与镜像一致；宿主工具仅需 `sha256sum`、`tar`（系统自带），`cron`/`crontab` 只有启用备份（第 8 节）才需要。
- 构建机（如选择现场构建）：可访问 npm registry 与 Docker Hub；用统一入口 `./scripts/docker-build.sh <ARCH>`（arm64|amd64）。
- 宿主机开放 8860/8861/8862 三个内网端口；按内网安全策略限制来源网段。
- 磁盘：数据卷预留空间不低于业务预期；隔离样本单独卷，便于排除出常规备份。

架构兼容性已核对：`node:22-bookworm-slim` 与 `nginx:1.27-alpine` 均提供 arm64 / amd64 变体；应用运行时依赖（NestJS、adm-zip、exceljs、tar、semver、rxjs 等）全是纯 JS，无 `node-gyp` 原生编译模块；数据库走 Node 22 内置的 `node:sqlite`，不依赖架构特定的二进制。`fsevents` 仅 macOS 生效，Linux 构建时会被 npm 跳过。

离线交付包（构建机执行 `./scripts/docker-build.sh <ARCH> save` 导出，位于项目 `dist-offline/`，归档名带架构后缀）：

```
dist-offline/
├── MANIFEST.sha256                    # SHA-256 校验和（双架构归档一并登记）
└── images/
    ├── yuanjian-arm64.tar.gz          # arm64 应用镜像（gzip 压缩）
    └── yuanjian-amd64.tar.gz          # amd64 应用镜像（gzip 压缩）
```

> `docker load` 原生支持 gzip 压缩归档，无需先解压。目标机只需拷贝**与本机架构一致**的那一个归档，另一个可留在构建机。网关镜像 `nginx:1.27-alpine` 未纳入离线包（当前不启用）；若后续切网关，需在联网机上 `docker pull --platform <架构> nginx:1.27-alpine` 后 `docker save` 传入。

## 4. 部署路径（三选一）

### 4.1 目标机直接构建（同架构，无需联网构建机）

把项目目录拷到目标机（`ARCH` 换成 `arm64` 或 `amd64`）：

```bash
./scripts/docker-build.sh "$ARCH" build --no-cache
./scripts/docker-build.sh "$ARCH" up
```

等价 compose 写法：`cd docker/arm64`（或 `docker/amd64`）后 `docker compose build --no-cache && docker compose up -d`。注意：目标机若完全断网则无法 `build`（需要镜像仓库与 npm 源），断网环境请用 4.2。

### 4.2 离线交付（断网目标机，推荐）

```bash
# ① 传输：把项目目录（含 dist-offline/、docker/<ARCH>/、deploy/）整体拷到目标机
# ② 校验：在目标机核对归档（MANIFEST 登记了双架构，本机架构那条 OK 即可，另一条 No such file 忽略）
cd /opt/yuanjian/dist-offline && sha256sum -c MANIFEST.sha256
# 预期（arm64 示例）：images/yuanjian-arm64.tar.gz: OK ——校验失败说明传输损坏，禁止继续部署

# ③ 加载镜像（amd64 机器把归档名与 tag 换成 amd64）
docker load -i dist-offline/images/yuanjian-arm64.tar.gz
docker image inspect yuanjian:arm64 --format '{{.Repository}}:{{.Tag}} {{.Architecture}}/{{.Os}}'
# 预期：yuanjian:arm64 arm64/linux（架构不符后续会报 exec format error）
```

然后从第 5 节继续。

### 4.3 异构构建机交叉构建

```bash
docker buildx create --use --name multiarch      # 首次；非本机架构需 QEMU/binfmt
# 以 x86 构建机产出 arm64 镜像为例（上下文必须是项目根，最后的 . 不能省）
docker buildx build --platform linux/arm64 \
  -f docker/arm64/Dockerfile -t yuanjian:arm64 --load .
./scripts/docker-build.sh arm64 save             # 导出到 dist-offline/images/
# 目标机：docker load -i dist-offline/images/yuanjian-arm64.tar.gz && 启动对应 compose
```

> 实测单向可用：arm64 构建机 → amd64 镜像（buildx + Rosetta，约 1 分钟）。反向（x86 机 → arm64）依赖 binfmt/QEMU，未实机验证。buildx 状态目录已默认重定向到 `/tmp/yj-buildx`，规避 `~/.docker/buildx` 写入受限的宿主环境。`docker compose build` 在异构机器上同样需要 QEMU；报 `exec format error` 先查架构与 QEMU。

## 5. 首次配置

**最简部署：只改 5 个值，然后 `up -d`。** 其余配置项已在模板中按生产默认值预置，不用碰；备份目录和 cron 属上线后可选运维（第 8 节），不配置不影响启动。

```bash
cd /opt/yuanjian
cp deploy/.env.production.example deploy/.env.production
chmod 600 deploy/.env.production
vi deploy/.env.production        # 只改下面「必改 5 项」
docker compose up -d
```

**必改 5 项**：

| 变量 | 要求 |
| --- | --- |
| `PUBLIC_BASE_URL` | `http://<内网可达地址>:8860`，**不要写 `127.0.0.1`**（那是容器回环） |
| `NPM_BASE_URL` | `http://<同一地址>:8861`——漏配会让 packument 的 tarball 指回控制台端口，安装 404 |
| `PYPI_BASE_URL` | `http://<同一地址>:8862`——漏配会让 simple 索引下载地址错误 |
| `INITIAL_PASSWORD_ADMIN` | 一次性强口令（生产首启必填，见下方护栏说明）；**首次改密后从文件删除该行** |
| `INITIAL_PASSWORD_USER` | 普通账号一次性初始口令，同上 |

其余**无需修改**、已预置：`METRICS_TOKEN`（随机 64 位 hex，**不要清空**，见 §5.1）、`ALLOW_INSECURE_BASE_URL=true`、数据目录及安全/限流/日志参数。运行时目标 `DEFAULT_NODE_TARGET`/`DEFAULT_PYTHON_TARGET` **默认注释留空**（通用源不做入库比对；下游有统一运行时再启用，见模板内注释）。

> **生产首启护栏（以代码为准，`AuthService.ensureBootstrapAdmin`）**：生产环境且用户表为空时，**必须**显式设置 `INITIAL_PASSWORD_ADMIN` 且通过口令强度校验，否则启动直接失败（拒绝以默认弱口令 `admin123` 建号）；首登强制改密。用户表非空后这些变量不再生效，应从文件删除。开发环境无此护栏，才会回落到默认口令。

### 5.1 METRICS_TOKEN（已预置，无需配置）

模板已写入随机 64 位 hex 令牌，部署时**不用生成、不用填写**，`up -d` 直接生效。之所以预置而不留空：`GET /metrics` 以 Prometheus 文本格式输出 22 项 `yj_*` 指标（请求量与延迟、扫描队列、漏洞库规模、隔离区、磁盘与时钟观测等），供 Prometheus 每 30s 抓取，配合 `docs/ALERT_RULES.md` 的告警规则使用——留空就等于把运行指标公开。

> 用固定预置值而非每次自动生成，是为了让 Prometheus 抓取配置保持稳定；轮换令牌后需同步更新抓取端。多套环境务必各自轮换，不要共用同一个值。

| 状态 | 行为 |
| --- | --- |
| **已设置**（模板默认状态） | 抓取须带 `Authorization: Bearer <METRICS_TOKEN>`，否则返回 401；比较使用 `timingSafeEqual` 定长比较，防止通过响应时间推断令牌 |
| **留空** | 该端点**匿名可读、无任何身份校验**（`MetricsController` 未挂登录守卫，全局仅有磁盘写保护守卫），等同于把运行指标公开 |

查看 / 轮换 / 验证（仅在需要接 Prometheus 或做安全加固时才做）：

```bash
grep '^METRICS_TOKEN=' deploy/.env.production                    # 查看（勿打印到共享日志）
sed -i "s|^METRICS_TOKEN=.*|METRICS_TOKEN=$(openssl rand -hex 32)|" deploy/.env.production
docker compose up -d                                             # env_file 变化触发重建生效
TOKEN=$(grep '^METRICS_TOKEN=' deploy/.env.production | cut -d= -f2)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8860/metrics | head   # 带令牌出 yj_*，不带应 401
```

```yaml
# Prometheus 抓取配置须与 .env.production 一致
scrape_configs:
  - job_name: yuanjian
    scrape_interval: 30s
    static_configs:
      - targets: ['127.0.0.1:8860']
    authorization:
      credentials: "<METRICS_TOKEN>"
```

> HTTP 直连形态下 8860 对外可达，`/metrics` 随之暴露：除令牌外还须用防火墙把 8860 收敛到 Prometheus / 研发网段。切网关模式后 `/metrics` 返回 404，Prometheus 应在容器内直连 `console:3000/metrics` 并携带令牌。

## 6. 启停与命令速查

以下命令均在**所选架构目录**（`docker/arm64/` 或 `docker/amd64/`）执行，或用 `-f docker/<ARCH>/docker-compose.yml` 从项目根调用；统一入口 `./scripts/docker-build.sh <ARCH> up` 等价于 `up -d --build`。

**启动 / 重建**

```bash
docker compose up -d                              # 启动（镜像已存在时）
docker compose up -d --build                      # 改了代码或 Dockerfile 后重建并启动
docker compose up -d console                      # 只启动单个服务
docker compose --profile gateway up -d            # 连预留的 nginx 网关一起启动
```

首次启动确认日志出现 `角色=console`、`内置管理员` 建号成功，以及三个对外地址与 `.env.production` 一致；三个服务健康检查应变为 `healthy`（探针 `GET /api/v1/health`）。

**状态检查**

```bash
docker compose ps                                 # 各服务状态与端口映射（running (healthy)）
docker compose ps -a                              # 含已退出的容器（排查重启循环）
docker compose top                                # 容器内进程
docker stats --no-stream                          # 实时 CPU/内存
docker compose exec console node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>r.json()).then(console.log)"   # 应用级健康详情
```

> Compose 2.10.2 注意：`docker compose ps --format '{{.Name}}'` 不支持 Go 模板（报 `parsing failed`），直接用不带 `--format` 的 `ps`，或用 `docker port <容器名>` 看端口映射。

**日志查看**

```bash
docker compose logs -f                            # 跟踪全部服务
docker compose logs -f console                    # 跟踪单个服务
docker compose logs --tail=200 npm                # 末尾 200 行
docker compose logs --since=30m pypi              # 最近 30 分钟
docker compose logs -f --timestamps console       # 带时间戳
```

**重启 / 停止 / 清理**

```bash
docker compose restart console                    # 重启单个服务（保留容器与卷）
docker compose restart                            # 重启全部服务
docker compose stop                               # 停止但不删除容器（发 SIGTERM，走优雅排空）
docker compose start                              # 启动已停止的容器
docker compose down                               # 停止并删除容器与网络，保留 named volume
docker compose down -v                            # 连同数据卷一起删除（危险：数据不可恢复）
```

> **不要用 `docker kill` 或 `docker compose kill` 做常规停机**：会跳过 A-07 优雅排空。`stop`/`down` 发 SIGTERM，应用有 25s 宽限 + 35s 看门狗，compose 的 `stop_grace_period: 40s` 与之对齐。
>
> `down` 只删容器不删卷，升级与回滚可安全执行；只有确认要彻底重置数据才用 `down -v`，执行前必须先备份（第 8 节）。

## 7. 验收与验证

```bash
HOST=yuanjian.example.internal   # 换成真实内网地址
```

### 7.1 容器与端口

```bash
docker compose ps                  # 三服务均 running (healthy)
docker port yuanjian-console       # 3000/tcp -> 0.0.0.0:8860
docker port yuanjian-npm           # 3000/tcp -> 0.0.0.0:8861
docker port yuanjian-pypi          # 3000/tcp -> 0.0.0.0:8862
```

### 7.2 容器内健康检查（最可靠）

若宿主机已有其他服务占用 8860 端口，`curl 127.0.0.1:8860` 可能打到错误进程（曾出现 `env=development` 假象）。**始终用容器内探活判定**：

```bash
for s in console npm pypi; do
  docker compose exec -T $s node -e \
    "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>r.json()).then(d=>console.log('$s',r.status,d.data.status,d.data.env))" 2>/dev/null
done
# 期望：status=ok、env=production、dataDir=/var/lib/yuanjian/data
```

### 7.3 三协议入口与跨容器互通

```bash
docker compose exec -T console node -e "fetch('http://127.0.0.1:3000/').then(r=>console.log('console / =>',r.status))"
docker compose exec -T npm node -e "fetch('http://127.0.0.1:3000/npm/-/ping').then(r=>console.log('npm ping =>',r.status))"
docker compose exec -T pypi node -e "fetch('http://127.0.0.1:3000/pypi/simple/').then(r=>console.log('pypi simple =>',r.status))"
docker compose exec -T pypi node -e "fetch('http://console:3000/api/v1/health').then(r=>console.log('pypi->console =>',r.status))"
# 四条都应输出 200
```

### 7.4 关键业务链路（arm64 实测 10/10 通过）

1. 浏览器打开 `http://<PUBLIC_BASE_URL>`，用初始管理员登录，首登强制改密。
2. 改密后从 `.env.production` 删除 `INITIAL_PASSWORD_ADMIN`，`docker compose up -d` 重建容器。
3. 控制台「批量导入」上传一个 npm tarball → 自动识别 → 校验 → 提交入库。
4. 客户端验证：

```bash
npm config set registry http://<NPM_BASE_URL>/npm/
npm view <刚导入的包名> version          # 应返回版本号
pip index versions <包名> -i http://<PYPI_BASE_URL>/pypi/simple/
```

5. 控制台查看审计日志，确认上述操作均已记录。

跨容器链路验收（导入→入库→registry 下载→审计）也可复用 `test/integration-flows.e2e-spec.ts` 的调用顺序，把 `baseUrl` 换成上述直连地址。

### 7.5 数据持久化

```bash
docker compose down && docker compose up -d
# 重新登录后：之前导入的包、改过的口令、审计日志都应仍在
```

### 7.6 优雅停机

```bash
time docker stop yuanjian-npm     # 应在 40s 内退出；日志出现「收到 SIGTERM，开始优雅停机」
docker compose up -d yuanjian-npm
```

> Nest 排空完成后会主动重发 SIGTERM，进程退出码为 143（shell 视角）。compose 已设 `restart: unless-stopped` 与 `stop_grace_period: 40s`，这是预期行为，不是崩溃。

## 8. 备份与审计转储（可选，部署阶段可整节跳过）

> **不配置不影响 `docker compose up -d`，也不影响业务运行。** 这是上线后的运维任务。机制A（应用内包对象增量副本）已随容器自动开启；本节针对机制B（整机归档）与审计转储。

镜像内已装 `sqlite3` CLI，宿主 cron 调临时容器执行（脚本在镜像 `/app/scripts/`）。宿主目录不在 compose 的 `volumes` 声明中，由 cron 用 `-v` 绑定，须先建好并按 uid 10001 授权：

| 用途 | 宿主目录（地址） | 临时容器内挂载点 | 产物 |
| --- | --- | --- | --- |
| 一致性备份归档 | `/srv/yuanjian-backups` | `/backups` | `yuanjian-<时间戳>.tar.gz` 及同名 `.sha256` |
| 审计日志转储 | `/srv/yuanjian-audit-dump` | `/dump` | `*.jsonl` 快照（0444 只读） |
| cron 运行日志 | `/var/log/yuanjian-backup.log`、`/var/log/yuanjian-audit-dump.log` | — | 脚本 stdout/stderr |
| 业务数据卷 | named volume `yuanjian_data` | `/var/lib/yuanjian/data` | `platform.db`、`objects/` 等 |

```bash
sudo mkdir -p /srv/yuanjian-backups /srv/yuanjian-audit-dump
sudo chown 10001:10001 /srv/yuanjian-backups /srv/yuanjian-audit-dump

# 机制B一键启用（幂等：建目录→装 cron→立即验证一轮），完整步骤/参数持久化/排查：
sudo /opt/yuanjian/deploy/backup-control.sh enable     # 详见 docs/DEPLOYMENT.md §8.1
sudo /opt/yuanjian/deploy/backup-control.sh status
```

审计转储无一键脚本，手工 crontab（下例按 arm64；amd64 换镜像名）：

```cron
20 2 * * * cd /opt/yuanjian && docker run --rm -v yuanjian_data:/var/lib/yuanjian/data -v /srv/yuanjian-audit-dump:/dump -e DATA_DIR=/var/lib/yuanjian/data -e AUDIT_DUMP_DIR=/dump -e AUDIT_RETENTION_DAYS=365 -u 10001:10001 yuanjian:arm64 node /app/scripts/audit-dump.mjs >> /var/log/yuanjian-audit-dump.log 2>&1
```

等价的手工备份 cron（仅无法使用 `backup-control.sh` 时采用；不带字典总闸与状态记录）：

```cron
10 2 * * * cd /opt/yuanjian && docker run --rm -v yuanjian_data:/var/lib/yuanjian/data -v /srv/yuanjian-backups:/backups -e DATA_DIR=/var/lib/yuanjian/data -e BACKUP_ROOT=/backups -u 10001:10001 yuanjian:arm64 /app/scripts/backup.sh --prune >> /var/log/yuanjian-backup.log 2>&1
```

**必须配成功哨兵监控**：cron 退出码和日志容易被忽略。曾实测发现旧脚本因镜像缺 `rsync` 每天静默失败、零归档却无人察觉（已修复为 `cp -a`）：

```bash
# 退出码 0 = 今日备份存在；1 = 缺失，需立即排查
test -n "$(find /srv/yuanjian-backups -name 'yuanjian-*.tar.gz' -mtime -1 -print -quit)" \
  && echo "backup OK" || echo "ALERT: 24h 内无新备份归档"
```

**备份与数据分机/分盘**：`/srv/yuanjian-backups` 与数据卷在同一台机器，能防误删/逻辑损坏，但防不了主机硬件故障或机房灾难。生产环境须每日把归档 `scp`/`rsync` 到另一台机器或对象存储，保留期按等保要求 ≥180 天。

手动恢复（**先停机**，避免恢复过程中有写入）：

```bash
./scripts/docker-build.sh "$ARCH" down     # 或 docker compose down（在架构目录执行）
docker run --rm \
  -v yuanjian_data:/var/lib/yuanjian/data \
  -v /srv/yuanjian-backups:/backups:ro \
  -u 10001:10001 \
  yuanjian:"$ARCH" \
  /app/scripts/restore.sh /backups/yuanjian-<时间戳>.tar.gz /var/lib/yuanjian/data --force
./scripts/docker-build.sh "$ARCH" up
```

恢复后校验：健康端点 200、审计转储退出码 0、抽查 3 个包的下载哈希与库内记录一致。

## 9. 切换到网关模式（可选，当前不启用）

1. 把内网 CA 签发的证书放到 `deploy/certs/`（`yuanjian.example.internal.crt` / `.key`），并在 `deploy/nginx-container.conf` 中确认 `server_name` 与证书路径一致。
2. 修改 `deploy/.env.production`：三个基址改为 `https://<网关域名>`（不带端口），**删除** `ALLOW_INSECURE_BASE_URL=true`。
3. 修改所选架构的 `docker/<ARCH>/docker-compose.yml`：把三个应用的 `ports` 改为仅本机可见，例如 `127.0.0.1:8860:3000`（网关容器通过内部网络访问 `console:3000`，不依赖宿主映射）。
4. 启动：`./scripts/docker-build.sh "$ARCH" up --profile gateway`。

网关按 `/npm/`、`/pypi/`、其余路径分流；`/metrics` 返回 404，Prometheus 应在容器内直连 `console:3000/metrics` 并带 `METRICS_TOKEN`。缺证书时 nginx 容器 `restarting` 报 `cannot load certificate` 属预期，直连形态下可 `docker compose stop nginx && docker compose rm -f nginx` 清掉。启用网关前需重新走一遍第 7 节验收。

## 10. 与 systemd 形态的差异

| 项 | systemd（`docs/DEPLOYMENT.md`） | 容器（本方案） |
| --- | --- | --- |
| 配置位置 | `/opt/yuanjian/.env.production` | `deploy/.env.production` |
| 初始密码变量 | 沿用既有 `.env.production` 配置 | `INITIAL_PASSWORD_ADMIN` / `INITIAL_PASSWORD_USER` |
| `DEPLOY_MODE` | `gateway`（护栏强制回环监听） | `direct`（默认，端口直连） |
| `BIND_HOST` | 网关形态 `127.0.0.1` | `0.0.0.0`（Docker 端口映射依赖，隔离由容器网络负责） |
| 端口 | 按角色默认 3000/3001/3002 | 容器内统一 3000，宿主映射 8860/8861/8862 |
| 日志 | journald | `docker logs` / 日志驱动采集 stdout |
| 自愈 | `Restart=always` | `restart: unless-stopped` |
| 备份 | 宿主脚本直连数据目录 | 宿主 cron 调临时容器挂卷执行 |
| 沙箱加固 | systemd 的 `ProtectSystem` 等 | 非 root uid 10001 + 只读代码层（镜像）+ 独立卷 |

## 11. 升级与回滚

```bash
# 升级前必做备份（第 8 节）
./scripts/docker-build.sh "$ARCH" down
# 替换镜像：重新构建，或 docker load 新版镜像（tag 同名则直接 load 覆盖）
./scripts/docker-build.sh "$ARCH" build --no-cache      # 或 docker load -i <新归档>
./scripts/docker-build.sh "$ARCH" up
for p in 8860 8861 8862; do curl -fsS "http://$HOST:$p/api/v1/health" >/dev/null && echo "$p ok"; done
```

回滚：停服 → 切回旧镜像（改 tag 或重新 load 旧版）→ 若涉及数据库结构变更，先按第 8 节恢复升级前备份 → 启动。**禁止用 `docker kill` 常规停服**，会跳过 A-07 优雅排空。

## 12. 排障 FAQ

| 现象 | 原因与处理 |
| --- | --- |
| 只改了 5 项就 `up -d`，没建备份目录、没管 METRICS_TOKEN | **正常**。令牌已预置在模板中，备份属可选运维，两者都不影响启动。只有三个基址和初始口令必须按内网实际填写 |
| 容器反复重启，日志「生产环境配置校验未通过」 | 三个基址必须是 `http://`（或配 https 并移除豁免）；镜像内 Node ≥22.5（由镜像提供，宿主无需安装）；数据目录可写。查 `docker compose logs console` |
| 生产首启报「必须显式设置 INITIAL_PASSWORD_ADMIN」 | 生产护栏（拒绝默认弱口令 admin123 建号）。在 `.env.production` 设置一次性强口令后重启；首登改密后删除该行 |
| 健康端点 `env=development` 或 `dataDir` 是宿主路径 | `curl 127.0.0.1:8860` 打到了宿主机残留进程。用 §7.2 的容器内探活判定，别被误导 |
| npm 安装 404、tarball 地址指向控制台端口 | `NPM_BASE_URL` / `PYPI_BASE_URL` 漏配或端口写错；查健康端点 `endpoints` 字段 |
| 包校验提示 `engines.node=... 与默认目标 Node ... 不一致` | **正常提示，不阻断入库**。平台为通用源，运行时元数据只告警，由 `npm` 按客户端环境挑选。建议 `engines.node` 填具体版本号（如 `22.23.5`）而非 `>=18` 范围值 |
| 批次校验 valid=0 且无上述错误 | 查批次明细 `GET /api/v1/import-batches/<id>` 的 `reasonCodes`；重复版本是 `PKG_VERSION_DUPLICATE`，换包名重测 |
| `database is locked` | 卷必须是本地卷，禁止 NFS/跨主机；确认只有一个 compose 项目操作同一数据卷 |
| `docker compose ps --format` 报 `parsing failed` | Compose 2.10.2 不支持 Go 模板格式化，去掉 `--format` 或用 `docker port` |
| nginx 容器 `restarting`，日志 `cannot load certificate` | 预留网关缺证书，属预期。直连形态 `docker compose stop nginx && docker compose rm -f nginx`；启用按第 9 节放证书并切 https 基址 |
| 构建/运行报 `exec format error` | 镜像架构与目标机不符：`docker image inspect` 核对 Architecture；交叉构建需启用 binfmt/QEMU |
| 退出码 143 被监控判定为崩溃 | Nest 优雅停机后主动重发 SIGTERM，143 是预期；compose 已用 `unless-stopped`，不要用 `restart: on-failure` |
| 日志出现明文 HTTP 告警 | 已设 `ALLOW_INSECURE_BASE_URL=true` 的预期风险提示；若网络隔离不到位，按第 9 节切网关 |

## 13. 已知边界与约束

- **单主机部署**：SQLite WAL 跨主机文件锁不可靠，不支持 swarm/K8s 多副本共享同一卷。
- **HTTP 直连**：登录态与令牌在内网明文传输，依赖网络隔离；切网关模式（第 9 节）可消除该风险。
- **网关配置预留但未实机验收**：缺证书场景已验证行为符合预期；当前交付只保证直连形态，启用网关前需重新走一遍第 7 节验收。
- **双架构验证状态**：arm64 已在本机实测构建与全流程部署；amd64 镜像已构建（Apple Silicon 经 buildx + Rosetta）并通过容器冒烟（healthy、health 端点正常、`Arch=amd64` 确认），但**尚未在真实 x86 目标机上部署过**，首次部署按第 4 节执行并用 `./scripts/docker-build.sh "$ARCH" inspect` 确认架构一致。
- **跨架构交叉构建实测单向可用**（arm64 机 → amd64 镜像）；反向依赖 binfmt/QEMU，未实机验证。
- **依赖漏洞基线**：镜像构建时 `npm ci` 报告 10 个依赖漏洞（6 moderate / 4 high），来自间接依赖，不影响运行；建议后续安排依赖升级评估。
- **离线归档范围**：`dist-offline/images/` 只含应用镜像；启用网关需另行传入 `nginx:1.27-alpine`（见第 3 节）。
