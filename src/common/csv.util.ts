/**
 * CSV 单元格转义（全平台唯一实现）：
 * - 以 = + - @ 开头的内容会被 Excel 当公式执行（公式注入），前置单引号强制按文本处理；
 * - 含引号/逗号/换行的值按 RFC 4180 加引号转义。
 * 安全报告导出、导入批次报告与审计日志导出三方共用，见 docs/开发文档.md §12-8 的防护口径。
 */
export function csvCell(value: unknown): string {
  let raw = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(raw)) raw = `'${raw}`;
  return /[",\n\r]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

/** CSV 正文统一出口：前置 BOM，Excel 才能按 UTF-8 正确识别中文 */
export function csvDocument(header: string, rows: unknown[][]): string {
  return `\ufeff${[header, ...rows.map((row) => row.map(csvCell).join(','))].join('\n')}`;
}
