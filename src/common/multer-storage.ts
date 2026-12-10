import { diskStorage } from 'multer';
import { mkdirSync } from 'node:fs';
import { getConfig } from '../config/config';
import { randomToken } from './http.util';

/**
 * 上传先落磁盘临时文件再处理，避免多文件/大包整块驻留内存（B1）。
 * 三个入口共用：批量导入、缺包补包、twine 上传。
 */
export function diskTmpStorage() {
  return diskStorage({
    destination: (_req, _file, cb) => {
      const dir = getConfig().tmpDir;
      mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, _file, cb) => cb(null, `upload-${Date.now()}-${randomToken(6)}`),
  });
}
