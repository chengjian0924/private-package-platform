import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuanjian-arch-migration-'));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

// 必须在 DATA_DIR 改写之后再加载 config（getConfig 有进程内缓存）
const { DatabaseService } = require('../../src/db/database.service') as typeof import('../../src/db/database.service');
const { wheelVariantKey } = require('../../src/packages/variant-key') as typeof import('../../src/packages/variant-key');

const OLD_SCHEMA = `
CREATE TABLE packages (
  id TEXT PRIMARY KEY, ecosystem TEXT NOT NULL, normalized_name TEXT NOT NULL,
  display_name TEXT NOT NULL, scope TEXT, status TEXT NOT NULL DEFAULT 'active',
  dist_tags TEXT, created_at TEXT NOT NULL, UNIQUE(ecosystem, normalized_name)
);
CREATE TABLE package_versions (
  id TEXT PRIMARY KEY, package_id TEXT NOT NULL, version TEXT NOT NULL,
  normalized_version TEXT NOT NULL, filename TEXT NOT NULL, sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL, storage_key TEXT NOT NULL, metadata TEXT,
  compatibility TEXT, status TEXT NOT NULL DEFAULT 'active', uploader_id TEXT,
  source TEXT NOT NULL, signature TEXT, created_at TEXT NOT NULL, deleted_at TEXT,
  UNIQUE(package_id, normalized_version)
);
`;

describe('存量库变体键迁移', () => {
  const dbPath = path.join(tempDir, 'platform.db');

  beforeAll(() => {
    // 构造「老版本」数据库：版本表没有 arch_key，唯一键只有 (package_id, normalized_version)
    const db = new DatabaseSync(dbPath);
    db.exec(OLD_SCHEMA);
    db.exec(
      `INSERT INTO packages (id, ecosystem, normalized_name, display_name, created_at)
       VALUES ('pkg-1', 'pypi', 'demo', 'demo', '2026-01-01T00:00:00.000Z')`,
    );
    const rows = [
      {
        id: 'v1',
        version: '1.0.0',
        filename: 'demo-1.0.0-py3-none-any.whl',
        compatibility: { wheelTags: { python: ['py3'], abi: ['none'], platform: ['any'] } },
      },
      {
        id: 'v2',
        version: '2.0.0',
        filename: 'demo-2.0.0-py3-none-manylinux2014_x86_64.whl',
        compatibility: { wheelTags: { python: ['py3'], abi: ['none'], platform: ['manylinux2014_x86_64'] } },
      },
    ];
    const insert = db.prepare(
      `INSERT INTO package_versions
       (id, package_id, version, normalized_version, filename, sha256, size_bytes, storage_key,
        metadata, compatibility, status, source, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const row of rows) {
      insert.run(
        row.id,
        'pkg-1',
        row.version,
        row.version,
        row.filename,
        'abc',
        1,
        'objects/abc',
        null,
        JSON.stringify(row.compatibility),
        'active',
        'cli',
        '2026-01-01T00:00:00.000Z',
      );
    }
    db.close();
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('重建版本表并保留所有旧行，按标签补出 arch_key', () => {
    const service = new DatabaseService();
    service.onModuleInit();
    service.onModuleDestroy();

    const db = new DatabaseSync(dbPath);
    const rows = db
      .prepare('SELECT id, arch_key FROM package_versions ORDER BY id')
      .all() as { id: string; arch_key: string }[];
    expect(rows).toEqual([
      {
        id: 'v1',
        arch_key: wheelVariantKey({ pythonTags: ['py3'], abiTags: ['none'], platformTags: ['any'] }),
      },
      {
        id: 'v2',
        arch_key: wheelVariantKey({
          pythonTags: ['py3'],
          abiTags: ['none'],
          platformTags: ['manylinux2014_x64'],
        }),
      },
    ]);

    const indexes = db.prepare('PRAGMA index_list(package_versions)').all() as { name: string; origin: string }[];
    const uniqueIndex = indexes.find((idx) => idx.origin === 'u');
    expect(uniqueIndex).toBeDefined();
    const columns = (db.prepare(`PRAGMA index_info(${uniqueIndex!.name})`).all() as { name: string }[]).map(
      (col) => col.name,
    );
    expect(columns).toEqual(['package_id', 'normalized_version', 'arch_key']);
    db.close();
  });

  it('再次启动不会重复重建或丢行', () => {
    const service = new DatabaseService();
    service.onModuleInit();
    service.onModuleDestroy();

    const db = new DatabaseSync(dbPath);
    const count = (db.prepare('SELECT COUNT(*) AS c FROM package_versions').get() as { c: number }).c;
    expect(count).toBe(2);
    db.close();
  });
});
