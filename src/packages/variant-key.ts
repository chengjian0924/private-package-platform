/**
 * 构件变体键：同一个包名 + 版本下，区分不同「架构 / 平台 / ABI / Python 标签」的构件。
 *
 * 设计边界：
 * - npm 协议一个版本只有一个 tarball，cpu/os 只是包内元数据，不能生成第二个下载地址，
 *   所以 npm 侧统一落到 `any`，不参与变体去重。
 * - PyPI wheel 的 PEP 425 标签（python / abi / platform）天然描述同一版本的多个构件，
 *   架构不同必须共存，sdist 与 wheel 也应共存。
 * - 本模块保持纯函数、零外部依赖：数据库迁移与业务代码都要用，不能形成循环依赖。
 */

export const ANY_ARCH_KEY = 'any';

export interface WheelInfo {
  name: string;
  version: string;
  pythonTags: string[];
  abiTags: string[];
  platformTags: string[];
}

/** 解析 wheel 文件名中的 PEP 425 标签；非法文件名返回 null */
export function parseWheelFilename(filename: string): WheelInfo | null {
  if (!/\.whl$/i.test(filename)) return null;
  const parts = filename.replace(/\.whl$/i, '').split('-');
  if (parts.length < 5) return null;
  const platformTags = parts[parts.length - 1].split('.');
  const abiTags = parts[parts.length - 2].split('.');
  const pythonTags = parts[parts.length - 3].split('.');
  const rest = parts.slice(0, parts.length - 3);
  const name = rest[0];
  const version = rest[1];
  if (!name || !version) return null;
  return { name, version, pythonTags, abiTags, platformTags };
}

/** 架构别名归一：x86_64/amd64/win64 → x64，aarch64 → arm64，i686/win32 → x86 */
function normalizeTag(tag: string): string {
  return tag
    .trim()
    .toLowerCase()
    .replace(/x86_64|amd64|win64|x64/g, 'x64')
    .replace(/aarch64|arm64/g, 'arm64')
    .replace(/i[3-6]86|win32/g, 'x86');
}

/** 标签集合是「集合」不是「顺序」：排序去重后再拼，避免标签书写顺序影响判重 */
function tagSet(tags: string[]): string {
  return [...new Set(tags.map(normalizeTag).filter(Boolean))].sort().join(',');
}

export function wheelVariantKey(tags: {
  pythonTags: string[];
  abiTags: string[];
  platformTags: string[];
}): string {
  return `py:${tagSet(tags.pythonTags)}|${tagSet(tags.abiTags)}|${tagSet(tags.platformTags)}`;
}

/** 从文件名推导变体键。导入、twine 上传都走这里，保证同一文件名必然落到同一键 */
export function variantKeyFromFilename(ecosystem: 'npm' | 'pypi', filename: string): string {
  if (ecosystem === 'npm') return ANY_ARCH_KEY;
  const wheel = parseWheelFilename(filename);
  if (wheel) return wheelVariantKey(wheel);
  return 'py:any';
}

function safeJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return out.length ? out : null;
}

/**
 * 存量库迁移用：从已落库的 metadata / compatibility / filename 反推变体键。
 * 优先用 wheelTags（twine 上传路径把它写在 compatibility 里），再回退到文件名解析。
 */
export function variantKeyFromRow(input: {
  ecosystem: string;
  filename: string;
  metadata?: string | null;
  compatibility?: string | null;
}): string {
  if (input.ecosystem === 'npm') return ANY_ARCH_KEY;

  const meta = safeJson(input.metadata);
  const compat = safeJson(input.compatibility);
  const rawTags = compat?.wheelTags;
  const wheelTags = rawTags && typeof rawTags === 'object' && !Array.isArray(rawTags)
    ? (rawTags as Record<string, unknown>)
    : null;

  const pythonTags = stringArray(wheelTags?.python) ?? stringArray(meta?.pythonTags);
  const abiTags = stringArray(wheelTags?.abi) ?? stringArray(meta?.abiTags);
  const platformTags = stringArray(wheelTags?.platform) ?? stringArray(meta?.platformTags);
  if (pythonTags && abiTags && platformTags) {
    return wheelVariantKey({ pythonTags, abiTags, platformTags });
  }

  const wheel = parseWheelFilename(input.filename);
  if (wheel) return wheelVariantKey(wheel);
  return 'py:any';
}
