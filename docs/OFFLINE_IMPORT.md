# 源鉴 · 离线批量导入手册（dsh 生态两场景）

> 本手册由《dshmarket 内网版导入源鉴操作手册》与《离线 npm 包批量导入脚本使用手册》两篇合并（2026-12-09）。
> 两个场景互补，按需选择：
>
> - **第 1 章**：导入 **dshmarket 应用本体**（内网 fork tarball + 其传递依赖），走 `offline-bundle.mjs` / 手工 publish 路线。
> - **第 2 章**：导入 **dsh 离线插件包的完整依赖闭包**（双层 zip、541 个内容寻址 tgz + registry.json），走 `scripts/import-npm-batch.mjs` 批量路线（推荐，已处理 publishConfig / integrity 陷阱）。

---

## 第 1 章 · dshmarket 内网版导入源鉴操作手册

> 原标题：dshmarket 内网版导入源鉴操作手册；适用对象：把 dshmarket 应用（内网 fork）及其传递依赖发布进源鉴。

目标：把 `chengjian0924/dshmarket-intra`（内网版插件市场，包名 `dshmarket@1.73.18-intra.3`）导入源鉴私有 npm 源，供内网 DeepSeek Harness 通过 `dsh plugin add` 安装。

下文 `<HOST>:3000` 换成源鉴实际地址；`<用户>` / `<令牌>` 换成源鉴账号与 API Token。

---

### 0. 先读这一节：四个会让你失败的事实

1. **这个 fork 没有 GitHub Release 预构建包。** 仓库只提交了 `client/client.js`，`lib/` 需要 `tsc` 构建。必须先 clone → build → `npm pack` 得到 tgz。上游 `dsh-market/dsh-market` 的 release tarball 不能用于这个内网 fork（代码不同）。
2. **包名和公网 npm 的 `dshmarket` 完全同名。** 版本 `1.73.18-intra.3` 是 prerelease，`semver.gt('1.73.18-intra.3','1.73.18') === false`。源鉴里若有官方版，内网版不会成为 `latest`。源鉴只放内网版即可。
3. **`publishConfig.registry` 指向 `https://registry.npmjs.org/`。** 不同 npm 版本对它的优先级处理不一致，发布时可能无视 `--registry` 把包推到公网。发布前**必须**从 tgz 的 `package.json` 里删掉该字段。
4. **源鉴没有上游代理，依赖必须全量导入。** `dshmarket` 的依赖 / peerDeps / client inject 涉及多个 `@deepseek-ai/*` 包；`offline-bundle.mjs` 只按名字下载 tarball，**不解析依赖树**。少一个包，`dsh plugin add` 就失败。

---

### 1. 联网侧：构建内网 fork 的 tarball

在有公网的机器上：

```bash
git clone https://github.com/chengjian0924/dshmarket-intra.git
cd dshmarket-intra
npm install
npm run build          # tsc 生成 lib/，并重建 client bundle
npm pack               # → dshmarket-1.73.18-intra.3.tgz
```

`prepack` 脚本会跑 `npm run build` 和 `scripts/preflight.mjs`。若预检因锁文件 foreign-host 规则报错，按提示处理，**不要跳过构建直接 pack**（会缺 `lib/`）。

---

### 2. 联网侧：补齐依赖包

`dshmarket` 需要这些包才能在 dsh 里解析成功。逐个下载 tarball（版本以 dsh 实际安装的版本为准，下面给出的是 `package.json` 声明的范围）：

```bash
mkdir -p deps && cd deps
npm pack js-yaml@4.3.2 undici@7.29.1 \
  @deepseek-ai/cordis@4.0.1 \
  @deepseek-ai/dsh-settings@0.2.1-rc.1 \
  @deepseek-ai/schemastery@3.18.1 \
  @deepseek-ai/dsh-client-locale \
  @deepseek-ai/dsh-client-ui-settings \
  @deepseek-ai/dsh-client-ui-theme \
  dsh-plugin-updates
```

注意：

- `dsh-settings` / `schemastery` 在 `peerDependenciesMeta` 里标了 `optional`，但 client 注入链可能用到；内网离线环境建议全导。
- `@deepseek-ai/*` 的版本必须从目标 dsh 实例的 lockfile 里取精确版本，避免 API 不兼容。
- 这些包本身还有传递依赖。稳妥做法是在联网机器上建临时项目写全量依赖，`npm install` 后用 `npm pack` 逐个导出，或从 `node_modules` 批量打包。

---

### 3. 联网侧（可选）：镜像整个插件市场目录

如果只想用市场插件本身，跳过这一步——`offline: true` 下**源鉴里的包就是目录**，不需要 `plugins.json`。

如果要批量镜像市场里列出的所有插件（`scripts/offline-bundle.mjs` 来自 dshmarket 离线交付包，**不是本仓库的 scripts/**）：

```bash
node scripts/offline-bundle.mjs \
  --out ./bundle \
  --target http://<HOST>:3000/npm/ \
  --registry https://registry.npmjs.org \
  --replace dshmarket=./dshmarket-1.73.18-intra.3.tgz
```

产出：

- `bundle/tarballs/*.tgz` —— 版本 pinned 的 tarball
- `bundle/tarballs/publish.sh` / `publish.cmd` —— 生成的发布脚本
- `bundle/plugins.json` —— 只含可安装条目的目录（GitHub-only 条目被剔除）
- `bundle/README.txt` —— 配置片段

`--replace` 是关键：不用它，脚本会从 npmjs 下载**官方版** dshmarket 覆盖你的内网 fork。

---

### 4. 内网侧：登录源鉴

```bash
npm config set registry http://<HOST>:3000/npm/
npm login --registry http://<HOST>:3000/npm/
```

`npm login` 成功后会把 API Token 写进 `.npmrc` 的 `_auth`。手工配置时 `_auth` = `base64(用户名:令牌)`。源鉴 npm 路由的 Basic 认证**只认 API Token**，不认用户名口令。

---

### 5. 内网侧：发布（关键步骤）

#### 5.1 去掉 tgz 里的 publishConfig

对每个要发布的 tgz 执行（以 dshmarket 为例）：

```bash
mkdir -p /tmp/dsh-publish && cd /tmp/dsh-publish
tar xzf /path/to/dshmarket-1.73.18-intra.3.tgz
node -e '
const fs = require("fs");
const f = "package/package.json";
const p = JSON.parse(fs.readFileSync(f, "utf8"));
delete p.publishConfig;
fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n");
'
tar czf dshmarket-1.73.18-intra.3.tgz package
```

#### 5.2 发布

```bash
npm publish ./dshmarket-1.73.18-intra.3.tgz --registry http://<HOST>:3000/npm/
```

然后按同样方式发布第 2 步（和第 3 步）的所有依赖 tarball。用 `offline-bundle.mjs` 的话，在 `tarballs/` 目录里直接 `sh publish.sh`——但**先按 5.1 处理每个 tgz 的 publishConfig**，生成脚本里没有这一步。

#### 5.3 验证

```bash
npm view dshmarket versions --registry http://<HOST>:3000/npm/
curl -s http://<HOST>:3000/npm/dshmarket
```

在源鉴控制台「包管理」确认版本 `1.73.18-intra.3` 已入库、扫描结论为 PASS。若被 `BLOCK` / `QUARANTINE`，按扫描详情整改；临时放行需管理员在「字典管理」关闭扫描开关（fail-open，谨慎）。

---

### 6. 内网侧：配置 dsh

#### 6.1 市场配置（profile 的 `cordis.patch.yml`）

```yaml
- id: dsh-market
  name: dshmarket
  config:
    offline: true
    npmRegistry: http://<HOST>:3000/npm/
```

`offline: true` 下源鉴就是目录：每个声明了 `dsh` 字段的包都会上架，不需要维护 `plugins.json`。只有需要固定顺序或人工筛选时才加 `catalog:` / `plugins: [...]`。

#### 6.2 pnpm 的 registry（profile 目录 `.npmrc`）

`dsh plugin add` 底层转发给 profile 目录内的 pnpm，它读的是 profile 的 `.npmrc`：

```ini
registry=http://<HOST>:3000/npm/
//<HOST>:3000/npm/:_auth=<base64 of 用户名:令牌>
```

如果内网所有包都在源鉴，全局 registry 指过去即可；如果只有私有 scope 走源鉴，用 `@scope:registry=...` 分流。

#### 6.3 安装与验证

```bash
dsh plugin --profile web add dshmarket
dsh --profile web --dump-config | grep -A3 dsh-market
dsh web
```

打开 Plugins 页的 **Plugin Market** 标签（dsh 0.2.1+），列表应来自源鉴。

---

### 7. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 包被推到 npmjs.org | tgz 里 `publishConfig.registry` 覆盖了 `--registry` | 执行 5.1 |
| `dsh plugin add` 报 404 | 依赖包没入库（源鉴无上游代理） | 补齐第 2 步全部依赖 |
| 市场列表为空 | 包没声明 `dsh` 字段，或 `npmRegistry` 路径写错 | 检查包内 `package.json` 的 `dsh.bundle`；确认 registry 带 `/npm/` |
| 市场只显示少数几个插件，导入的插件大部分看不到 | 旧版源鉴的 `/-/v1/search` 写死 `LIMIT 25` 且忽略 `size`/`from`，dshmarket 按分页枚举时只拿到 25 个包，插件被普通依赖挤掉 | 升级到已修复 search 分页的镜像：现支持 `size`/`from`（上限 500）、`total` 返回匹配总数，且带 `dsh` 的插件包优先排序，保证插件落在 dshmarket 取的前 400 个候选内。验证：`curl -s 'http://<HOST>:8861/npm/-/v1/search?text=&size=250' \| jq '.total'` 应等于 npm 包总数，而非 25 |
| 安装时报 `the registry answered none of /-/v1/search, /-/all or /-/ping` | 旧版源鉴把 `/npm/*` 的 GET 计入控制台 `readMax=600`，dshmarket 每次开页约 400 个请求直接打满，安装阶段 search 收到 429 | 升级到已修复分桶的镜像：`/npm/*`、`/pypi/*` 的 GET/HEAD 走独立 `RATE_LIMIT_REGISTRY_MAX`（默认 20000 次/分钟，npm 与 pypi 分开计数），读写仍用原配额；可在「字典管理 → 限流参数 → Registry 读上限」调整。验证：`curl -i http://<HOST>:8861/npm/-/ping` 的 `RateLimit-Limit` 应远高于 `600` |
| `dsh plugin add dshmarket` 提示「没有声明组合包」但 tgz 里确实有 `dsh.bundle` | 旧版源鉴入库时丢弃了 `dsh` 等字段，packument 无法透出 | 升级到已修复字段透传的镜像；存量包在维护窗口执行 `node scripts/backfill-npm-dsh.mjs --data-dir /var/lib/yuanjian/data`，会一并回填 `dsh`/peerDeps/os/cpu/bin 等白名单字段，无需重新导入 |
| 安装到错误 profile | Desktop 版 profile 不是 `web` | Desktop 用应用内 Settings → Plugins 安装 |
| 上传被安全扫描拦截 | client bundle 或 install 脚本命中规则 | 看扫描详情，整改或管理员临时关闭扫描 |
| 内网版不是 `latest` | prerelease 版本号排序低于正式版 | 源鉴只保留内网版，或显式指定版本安装 |


---

## 第 2 章 · 离线 npm 依赖闭包批量导入脚本手册

> 原标题：离线 npm 包批量导入脚本使用手册；适用对象：`njcb-offline-plugins-*.zip` 这类带完整依赖闭包的离线插件包（不含运行时安装程序 exe）。

`scripts/import-npm-batch.mjs`：把一个 dsh 离线插件包（双层 zip，内层含 541 个 `tarballs/*.tgz` + `registry.json`）里的全部 tgz，按 npm publish 协议批量导入源鉴私有 npm 源。

适用对象：`njcb-offline-plugins-win-x64.zip` 这类**带完整依赖闭包**的离线包。不包含运行时安装程序（`njcb-harness-*-win-x64.zip`，那个是 exe，进不了源鉴）。

---

### 0. 为什么不用 `npm publish`

三条理由，每条都是硬约束：

1. **文件名不匹配。** 包内 tgz 的文件名是内容 sha256（如 `67ed61ee....tgz`），不是 npm CLI 要求的 `<name>-<version>.tgz`。直接 `npm publish <file>` 会失败。
2. **`publishConfig` 指向公网。** 每个包的 `package.json` 里带 `publishConfig.registry = https://registry.npmjs.org/`。npm CLI 会按它推送到公网——内网包绝对不能这么干。本脚本直接构造 publish body 发往你指定的 `--base`，`publishConfig` 完全不参与路由，并且在构造元数据时已删除该字段。
3. **integrity 必须原样保留。** 脚本校验每个 tgz 的实际 sha256 与 `registry.json.artifacts` 声明一致，再把元数据里的 `dist.integrity` / `dist.shasum` 原样透传。源鉴用解码后的文件重算 sha512 比对，内容一致就不会触发 `PKG_INTEGRITY_MISMATCH`。**不要手工重打包 tgz**，那会改变字节使 integrity 失效。

---

### 1. 前置条件

- Node.js ≥ 22（项目本身要求；脚本用到原生 `fetch`）
- 项目已 `npm install`（脚本依赖 `adm-zip`，项目已有该依赖）
- 源鉴账号具备 `package:publish` 权限，且已取得 API Token（`yj_...`）
- 源鉴「字典管理 → 上传包大小上限 → npm」不低于要导入的最大包（本包最大 `@dsh-ops/bash-win32-x64@0.2.1` 为 **161MB**，默认 200MB 已够；若把字典调低会被 `UPLOAD_FILE_TOO_LARGE` 拒绝）
- 若源鉴开着漏洞扫描（`security.scanEnabled=true`），带原生二进制的包（如上面那个 161MB 包）可能被判 `QUARANTINE`/`BLOCK`。可通过控制台关闭扫描或放行后再导（详见 `USER_GUIDE.md` 安全校验章节）

#### 取 API Token

控制台登录后：`POST /api/v1/auth/tokens` `{"name":"offline-import"}`，或页面「API 令牌」菜单创建。令牌只在创建时展示一次。首次登录的内置管理员必须先改密才能建 token。

---

### 2. 命令

#### 2.1 先 dry-run（强烈建议）

```bash
cd /opt/yuanjian   # 项目目录

node scripts/import-npm-batch.mjs \
  --zip /data/njcb-offline-plugins-win-x64.zip \
  --base http://<host>:3000 \
  --username <用户> --token "$YJ_TOKEN" \
  --dry-run
```

dry-run 只解压、读清单、校验文件齐全与体积，打印每个包的顺序与大小，**不发任何请求**。确认清单数量（应为 541）和大包体积后再实导。

#### 2.2 正式导入

```bash
node scripts/import-npm-batch.mjs \
  --zip /data/njcb-offline-plugins-win-x64.zip \
  --base http://<host>:3000 \
  --username <用户> --token "$YJ_TOKEN" \
  --batch-size 20 --concurrency 4
```

参数说明：

| 参数 | 默认 | 作用 |
|---|---|---|
| `--zip` / `--dir` | 必填二选一 | 双层 zip 路径；或已解压的内层目录（含 `tarballs/` + `registry.json`）。给 `--dir` 可跳过解压，适合重复导入 |
| `--base` | `http://127.0.0.1:3000` | 源鉴根地址，不带 `/npm/` 后缀 |
| `--username` / `--token` | 环境变量 `YJ_USERNAME` / `YJ_TOKEN` | Basic 认证的 `用户名:令牌` |
| `--batch-size` | `20` | 每批包数；`0` 表示不分批一次全导 |
| `--concurrency` | `4` | 批内并发数。源鉴默认限流写入较宽松，4 足够；失败多可降到 1 |
| `--limit` | `0`（不限） | 只导前 N 个，调试用 |
| `--only-targets` | 关 | 只导 `plugins.txt` 里的 22 个包（**不推荐**：会跳过依赖闭包，安装时 404） |
| `--retry` / `--retry-delay` | `3` / `1000` | 5xx / 网络错误按指数退避重试；409 已存在不重试 |
| `--timeout` | `120000` | 单请求超时 ms；161MB 包 base64 后约 215MB，慢网可调到 300000 |
| `--batch-delay` | `500` | 批间停顿 ms |
| `--state` | `<zip同级>/.import-npm-state.json` | 断点状态文件；失败清单写到同目录 `.import-npm-failures.json` |
| `--reset` | 关 | 忽略状态文件从头跑（已入库的包会返回 409，被当作幂等成功，不会重复写入） |
| `--fail-fast` | 关 | 首个失败即停止；默认继续跑完当前批 |
| `--dry-run` | 关 | 只扫描不发送 |

#### 2.3 断点续传

脚本每成功一个包就写状态文件。中断后直接重跑同一条命令（**不要加 `--reset`**），已成功的包会被跳过：

```
成功=N 已存在=M 状态跳过=K 失败=F
```

`--reset` 也不会造成重复写入：源鉴 `PKG_VERSION_DUPLICATE`（409）被识别为幂等成功。

---

### 3. 输出与排错

进度逐行打印：`OK <name>@<version>` 或 `FAIL <name>@<version> [状态] 原因`。失败详情写到 `.import-npm-failures.json`，含原始错误码与响应片段。

常见失败：

| 错误 | 原因 | 处理 |
|---|---|---|
| `AUTH_UNAUTHENTICATED` | token 无效或用户名不匹配 | 重新创建 token；确认 `--username` 与建 token 的账号一致 |
| `SYS_VALIDATION` + `UPLOAD_FILE_TOO_LARGE` | 包超过字典业务上限 | 调大字典「npm 上传包大小上限」或提高 HTTP 硬天花板 `MAX_NPM_PUBLISH_BYTES` 后重启 |
| `SEC_*` / `QUARANTINE` / `BLOCK` | 安全扫描拦截原生二进制或可疑命令 | 看失败清单里的 scanId，到控制台「安全校验」复核；或临时关闭扫描后重跑 |
| `PKG_VERSION_DUPLICATE` | 版本已存在 | 脚本已按成功处理，无需干预 |
| `PKG_TARBALL_INVALID` + `tarball 中未找到 package.json` | 少数离线包（如 `@types/*`）用真实包名作顶层目录（`d3-array/package.json`），而非 npm 标准 `package/package.json` | 源鉴已兼容两种布局（含安全扫描的 manifest 定位）。若仍失败，确认镜像版本 ≥ `2937dd7`；这批包全部自带 package.json，不是缺清单 |
| `local-hash-mismatch` | 本地 tgz 与 registry.json 声明的 sha256 不一致 | 离线包损坏，重新下载；不要强行重打包 |
| 请求超时 | 大包 + 慢网 | `--timeout 300000`，并把 `--concurrency` 降到 1 |

导入完成后，下游 dsh profile 的 `.npmrc` 指向源鉴，并在 `cordis.patch.yml` 配 `offline: true` + `npmRegistry: http://<host>:3000/npm/`。市场会把源鉴里所有带 `dsh` 字段的包自动上架。注意 tarball 下载地址里的 host 由源鉴 `NPM_BASE_URL` / `PUBLIC_BASE_URL` 决定：**必须设成下游能访问的地址**，否则 packument 里会写回 `localhost:3000`，下游拉包失败（与导入脚本无关）。

packument 只透传安装解析需要的白名单字段：`description`、`engines`、`dependencies`、`peerDependencies`、`peerDependenciesMeta`、`optionalDependencies`、`os`、`cpu`、`bin`、`main`、`module`、`exports`、`dsh`、`license`、`repository`、`homepage`、`keywords`。`scripts`、`publishConfig` 等执行/发布相关字段刻意不透传；`dist`、`security`、`dist-tags` 由服务端计算。

---

### 4. 已验证范围

在本地隔离实例上做过端到端验证：

- 双层 zip 自动解压 → 识别 541 个 tgz → 按体积升序分批
- 实导小样本（3 个包），入库后 packument 版本元数据正确
- 从源鉴下载 tarball，sha256 与离线包声明完全一致
- 409 幂等、断点续传、状态文件、失败清单路径均验证通过

未做的：541 个全量实导（耗时取决于网络与安全扫描策略）、Windows 客户端 `dsh plugin add` 的实际安装。建议先小批量实导 + 一台客户端试装，再全量铺开。

