import {
  ANY_ARCH_KEY,
  parseWheelFilename,
  variantKeyFromFilename,
  variantKeyFromRow,
  wheelVariantKey,
} from '../../src/packages/variant-key';

describe('构件变体键', () => {
  it('解析 wheel 文件名中的 PEP 425 标签', () => {
    expect(parseWheelFilename('demo-1.0.0-cp310-cp310-manylinux_2_17_x86_64.whl')).toEqual({
      name: 'demo',
      version: '1.0.0',
      pythonTags: ['cp310'],
      abiTags: ['cp310'],
      platformTags: ['manylinux_2_17_x86_64'],
    });
    expect(parseWheelFilename('demo-1.0.0.tar.gz')).toBeNull();
  });

  it('架构别名归一：x86_64 / amd64 / win64 都落到 x64，aarch64 落到 arm64', () => {
    const x64 = wheelVariantKey({
      pythonTags: ['py3'],
      abiTags: ['none'],
      platformTags: ['manylinux2014_x86_64'],
    });
    expect(x64).toBe(
      wheelVariantKey({
        pythonTags: ['py3'],
        abiTags: ['none'],
        platformTags: ['manylinux2014_amd64'],
      }),
    );
    expect(x64).not.toBe(
      wheelVariantKey({
        pythonTags: ['py3'],
        abiTags: ['none'],
        platformTags: ['manylinux2014_aarch64'],
      }),
    );
    expect(variantKeyFromFilename('pypi', 'demo-1.0-py3-none-win_amd64.whl')).toBe(
      wheelVariantKey({ pythonTags: ['py3'], abiTags: ['none'], platformTags: ['win_x64'] }),
    );
  });

  it('标签顺序无关；python/abi 标签不同也视为不同构件', () => {
    const a = wheelVariantKey({
      pythonTags: ['cp310', 'cp311'],
      abiTags: ['abi3'],
      platformTags: ['manylinux_2_17_x86_64', 'manylinux_2_28_x86_64'],
    });
    const b = wheelVariantKey({
      pythonTags: ['cp311', 'cp310'],
      abiTags: ['abi3'],
      platformTags: ['manylinux_2_28_x86_64', 'manylinux_2_17_x86_64'],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(
      wheelVariantKey({
        pythonTags: ['cp312'],
        abiTags: ['abi3'],
        platformTags: ['manylinux_2_17_x86_64', 'manylinux_2_28_x86_64'],
      }),
    );
  });

  it('npm 恒为 any；sdist 与 wheel 键不同', () => {
    expect(variantKeyFromFilename('npm', 'demo-1.0.0.tgz')).toBe(ANY_ARCH_KEY);
    const sdist = variantKeyFromFilename('pypi', 'demo-1.0.0.tar.gz');
    const wheel = variantKeyFromFilename('pypi', 'demo-1.0.0-py3-none-any.whl');
    expect(sdist).toBe('py:any');
    expect(wheel).not.toBe(sdist);
  });

  it('存量行优先用 compatibility.wheelTags，其次回退文件名', () => {
    const compatibility = JSON.stringify({
      wheelTags: { python: ['py3'], abi: ['none'], platform: ['manylinux2014_aarch64'] },
    });
    expect(
      variantKeyFromRow({
        ecosystem: 'pypi',
        filename: 'demo-1.0.0-py3-none-any.whl',
        compatibility,
      }),
    ).toBe(
      wheelVariantKey({ pythonTags: ['py3'], abiTags: ['none'], platformTags: ['manylinux2014_arm64'] }),
    );
    expect(
      variantKeyFromRow({ ecosystem: 'pypi', filename: 'demo-1.0.0-py3-none-any.whl' }),
    ).toBe(wheelVariantKey({ pythonTags: ['py3'], abiTags: ['none'], platformTags: ['any'] }));
    expect(variantKeyFromRow({ ecosystem: 'npm', filename: 'demo-1.0.0.tgz' })).toBe(ANY_ARCH_KEY);
  });
});
