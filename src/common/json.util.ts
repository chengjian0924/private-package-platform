/**
 * JSON 解析兜底（带 fallback 语义的统一实现）：
 * 脏数据只应表现为取默认值，不能把 500 抛给调用方。
 * 注意：packages.service / variant-key 各自有语义不同的本地实现
 * （无 fallback 版 / 对象校验版），刻意不在此合并。
 */
export function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
