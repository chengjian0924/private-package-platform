import request from 'supertest';
import AdmZip from 'adm-zip';
import { ADMIN, createTestApp, type TestContext } from './app-factory';

/** 构造最小 wheel：内容不参与判重，文件名携带 PEP 425 标签 */
function makeWheel(name: string, version: string): Buffer {
  const zip = new AdmZip();
  const distInfo = `${name.replace(/-/g, '_')}-${version.replace(/[^0-9a-z.]/gi, '_')}.dist-info`;
  zip.addFile(
    `${distInfo}/METADATA`,
    Buffer.from(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`),
  );
  zip.addFile(`${distInfo}/RECORD`, Buffer.from(''));
  return zip.toBuffer();
}

async function publish(
  ctx: TestContext,
  name: string,
  version: string,
  filename: string,
  body: Buffer,
): Promise<request.Response> {
  return request(ctx.baseUrl)
    .post('/pypi/legacy/')
    .auth(ADMIN.username, ADMIN.password)
    .field('name', name)
    .field('version', version)
    .field(':action', 'file_upload')
    .attach('file', body, filename);
}

describe('PyPI 同版本不同架构 wheel 共存（e2e）', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp('pypi-arch-variants');
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('x86_64 与 aarch64 同版本都可以入库，simple 索引和下载各自暴露', async () => {
    const name = 'arch-demo';
    const version = '1.0.0';
    const x64 = `arch_demo-${version}-py3-none-manylinux_2_17_x86_64.whl`;
    const arm64 = `arch_demo-${version}-py3-none-manylinux_2_17_aarch64.whl`;

    expect((await publish(ctx, name, version, x64, makeWheel(name, version))).status).toBe(200);
    expect((await publish(ctx, name, version, arm64, makeWheel(name, version))).status).toBe(200);

    const project = await request(ctx.baseUrl).get('/pypi/simple/arch-demo/').expect(200);
    expect(project.text).toContain(x64);
    expect(project.text).toContain(arm64);

    await request(ctx.baseUrl).get(`/pypi/packages/${x64}`).expect(200);
    await request(ctx.baseUrl).get(`/pypi/packages/${arm64}`).expect(200);

    const detail = await request(ctx.baseUrl)
      .get('/api/v1/packages/detail?ecosystem=pypi&name=arch-demo')
      .auth(ADMIN.username, ADMIN.password)
      .expect(200);
    const versions = detail.body.data.versions as { version: string; filename: string; archKey: string }[];
    expect(versions).toHaveLength(2);
    expect(versions.every((v) => v.version === version)).toBe(true);
    expect(new Set(versions.map((v) => v.archKey)).size).toBe(2);
  });

  it('架构别名归一：amd64 与 x86_64 视为同一变体，第二个被判重复', async () => {
    const name = 'arch-alias';
    const version = '2.0.0';
    const x64 = `arch_alias-${version}-py3-none-manylinux2014_x86_64.whl`;
    const amd64 = `arch_alias-${version}-py3-none-manylinux2014_amd64.whl`;

    expect((await publish(ctx, name, version, x64, makeWheel(name, version))).status).toBe(200);
    const duplicate = await publish(ctx, name, version, amd64, makeWheel(name, version));
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toBe('PKG_TARBALL_INVALID');
    expect(duplicate.body.reason).toContain('该版本已存在于私有源');
  });

  it('同架构但 Python/ABI 标签不同仍是不同构件', async () => {
    const name = 'arch-pytags';
    const version = '3.0.0';
    const py3 = `arch_pytags-${version}-py3-none-manylinux_2_17_x86_64.whl`;
    const cp310 = `arch_pytags-${version}-cp310-cp310-manylinux_2_17_x86_64.whl`;

    expect((await publish(ctx, name, version, py3, makeWheel(name, version))).status).toBe(200);
    expect((await publish(ctx, name, version, cp310, makeWheel(name, version))).status).toBe(200);

    const project = await request(ctx.baseUrl).get('/pypi/simple/arch-pytags/').expect(200);
    expect(project.text.match(/href="\/pypi\/packages\//g)).toHaveLength(2);
  });

  it('同一变体重复上传仍被拒绝', async () => {
    const name = 'arch-duplicate';
    const version = '4.0.0';
    const wheel = `arch_duplicate-${version}-py3-none-manylinux_2_17_x86_64.whl`;

    expect((await publish(ctx, name, version, wheel, makeWheel(name, version))).status).toBe(200);
    const duplicate = await publish(ctx, name, version, wheel, makeWheel(name, version));
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toBe('PKG_TARBALL_INVALID');
    expect(duplicate.body.reason).toContain('该版本已存在于私有源');

    const project = await request(ctx.baseUrl).get('/pypi/simple/arch-duplicate/').expect(200);
    expect(project.text.match(/href="\/pypi\/packages\//g)).toHaveLength(1);
  });
});
