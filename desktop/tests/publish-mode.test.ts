import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { resolveBuildMode } from '../src/runtime-mode';
import { resolveConfiguredPath } from '../src/main/config-paths';
import {
  prepareRuntimePaths,
  resolveSourceRoot,
} from '../src/main/runtime-paths';
import { readLocalDay } from '../src/main/data';

const project = path.resolve(import.meta.dirname, '../..');

async function fixture(
  run: (root: string, user: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(project, 'tmp/publish-mode-'));
  const previousHome = process.env.HOME;
  const user = path.join(root, 'user');
  process.env.HOME = user;
  try {
    await writeFile(
      path.join(root, 'observer.yaml'),
      '# 发布配置注释保留\n' +
        (await readFile(path.join(project, 'observer.yaml'), 'utf8')),
    );
    await writeFile(
      path.join(root, 'observer.defaults_dev.yaml'),
      await readFile(path.join(project, 'observer.defaults_dev.yaml'), 'utf8'),
    );
    await run(root, user);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
}

await test('publish: 本地和普通CI默认dev，GitHub Release或tag构建自动publish', () => {
  assert.equal(resolveBuildMode({}), 'dev');
  assert.equal(resolveBuildMode({ GITHUB_ACTIONS: 'true' }), 'dev');
  assert.equal(
    resolveBuildMode({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'release' }),
    'publish',
  );
  assert.equal(
    resolveBuildMode({ GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'tag' }),
    'publish',
  );
  assert.equal(
    resolveBuildMode({
      OBSERVER_BUILD_MODE: 'dev',
      GITHUB_ACTIONS: 'true',
      GITHUB_REF_TYPE: 'tag',
    }),
    'dev',
  );
  assert.equal(resolveBuildMode({ OBSERVER_BUILD_MODE: 'publish' }), 'publish');
  assert.throws(() => resolveBuildMode({ OBSERVER_BUILD_MODE: 'invalid' }));
});

await test('publish: ~、相对和绝对路径按配置位置解析，空路径拒绝', () => {
  const config = '/project/observer.yaml';
  assert.equal(resolveConfiguredPath(config, '~', '/user'), '/user');
  assert.equal(
    resolveConfiguredPath(config, '~/.scening', '/user'),
    '/user/.scening',
  );
  assert.equal(
    resolveConfiguredPath(config, './home', '/user'),
    '/project/home',
  );
  assert.equal(
    resolveConfiguredPath(config, '/absolute/home', '/user'),
    '/absolute/home',
  );
  assert.throws(() => resolveConfiguredPath(config, '   ', '/user'));
});

await test('指定 home 的配置优先，损坏时报告该文件', () =>
  fixture(async (root, user) => {
    // 指定 home 后，项目模板缺失也能读取已存在的完整配置。
    const home = path.join(user, 'chosen home');
    await mkdir(home, { recursive: true });
    const configPath = path.join(home, 'observer.yaml');
    const content = 'home: .\nscreenshotDir: ./images\n';
    await writeFile(configPath, content);
    const source = path.join(root, 'absent-source');
    for (const mode of ['dev', 'publish'] as const) {
      const layout = await prepareRuntimePaths(
        source,
        mode,
        undefined,
        undefined,
        user,
        home,
      );
      assert.equal(layout.configPath, configPath);
      assert.equal(
        (await readLocalDay(source, '2026-11-25', configPath)).locations.home,
        home,
      );
    }
    await writeFile(configPath, 'home: [broken');
    await assert.rejects(
      prepareRuntimePaths(source, 'dev', undefined, undefined, user, home),
      /observer\.yaml/,
    );
  }));

await test('dev首次迁移个人配置，路径指向原位置，后续只读取 home 配置', () =>
  fixture(async (root, user) => {
    const legacy = path.join(root, 'observer_dev.yaml');
    const original = (await readFile(path.join(root, 'observer.yaml'), 'utf8'))
      .replace('home: ~/.scening', 'home: ./home')
      .replace(
        'screenshotDir: ~/.scening/snapshots',
        'screenshotDir: ./data/snapshot-v1',
      );
    await writeFile(legacy, original);
    const layout = await prepareRuntimePaths(root, 'dev');
    assert.deepEqual(layout, {
      configPath: path.join(root, 'home/observer.yaml'),
      cacheRoot: path.join(root, 'desktop/.cache'),
      logRoot: path.join(root, 'logs'),
    });
    const config = parseDocument(await readFile(layout.configPath, 'utf8'));
    assert.equal(config.get('home'), '.');
    assert.equal(
      resolveConfiguredPath(
        layout.configPath,
        String(config.get('screenshotDir')),
      ),
      path.join(root, 'data/snapshot-v1'),
    );
    assert.equal(
      resolveConfiguredPath(
        layout.configPath,
        String(config.get('kmhLauncher')),
      ),
      path.join(root, 'desktop/.cache/kmh-runtime/kmh.mjs'),
    );
    assert.equal(await readFile(legacy, 'utf8'), original);
    const personal =
      '# 个人配置原文\nhome: ./private\nscreenshotDir: ./private-shots\n';
    await writeFile(layout.configPath, personal);
    await rm(path.join(root, 'observer.yaml'));
    await rm(path.join(root, 'observer.defaults_dev.yaml'));
    assert.deepEqual(await prepareRuntimePaths(root, 'dev'), layout);
    assert.equal(await readFile(layout.configPath, 'utf8'), personal);
    const explicit = await prepareRuntimePaths(
      root,
      'dev',
      '~/custom.yaml',
      undefined,
      user,
    );
    assert.equal(explicit.configPath, path.join(user, 'custom.yaml'));
    await assert.rejects(readFile(path.join(user, '.scening/observer.yaml')));
  }));

await test('首次选定独立 home 时创建配置，并发启动保留首份完整内容', () =>
  fixture(async (root, user) => {
    const home = path.join(user, 'new home');
    const launch = () =>
      prepareRuntimePaths(root, 'dev', undefined, undefined, user, home);
    const [first, second] = await Promise.all([launch(), launch()]);
    assert.deepEqual(first, second);
    assert.equal(first.configPath, path.join(home, 'observer.yaml'));
    const snapshot = await readLocalDay(root, '2026-11-25', first.configPath);
    assert.deepEqual(snapshot.issues, []);
    assert.equal(snapshot.locations.home, home);
    assert.equal(
      snapshot.locations.screenshotDir,
      path.join(home, 'snapshots'),
    );
    await assert.rejects(
      prepareRuntimePaths(root, 'dev', undefined, undefined, user, ' '),
      /路径应有内容/,
    );
  }));

await test('publish: 首次创建用户配置，保留参数和注释，缓存及日志位于用户数据根', () =>
  fixture(async (root, user) => {
    await writeFile(
      path.join(root, 'observer_dev.yaml'),
      'home: ./private\nscreenshotDir: ./private-shots\n',
    );
    const layout = await prepareRuntimePaths(
      root,
      'publish',
      undefined,
      undefined,
      user,
    );
    assert.equal(layout.configPath, path.join(user, '.scening/observer.yaml'));
    assert.equal(layout.cacheRoot, path.join(user, '.scening/desktop/.cache'));
    assert.equal(layout.logRoot, path.join(user, '.scening/logs'));
    const generated = await readFile(layout.configPath, 'utf8');
    const document = parseDocument(generated);
    assert.equal(document.get('home'), '~/.scening');
    assert.equal(document.get('screenshotDir'), '~/.scening/snapshots');
    assert.equal(document.getIn(['dailyReview', 'scheduledTime']), '03:00');
    assert.ok(!generated.includes('private-shots'));
    assert.ok(generated.includes('# 发布配置注释保留'));
    const snapshot = await readLocalDay(root, '2026-11-04', layout.configPath);
    assert.deepEqual(snapshot.issues, []);
    assert.equal(snapshot.locations.home, path.join(user, '.scening'));
    assert.equal(
      snapshot.locations.screenshotDir,
      path.join(user, '.scening/snapshots'),
    );
  }));

await test('publish: 已有用户配置逐字保留，后续缓存跟随用户设置的home', () =>
  fixture(async (root, user) => {
    const first = await prepareRuntimePaths(
      root,
      'publish',
      undefined,
      undefined,
      user,
    );
    const content =
      '# 用户自定义\nhome: ~/custom-home\nscreenshotDir: ~/custom-shots\n';
    await writeFile(first.configPath, content);
    const second = await prepareRuntimePaths(
      root,
      'publish',
      undefined,
      undefined,
      user,
    );
    assert.equal(await readFile(second.configPath, 'utf8'), content);
    assert.equal(
      second.cacheRoot,
      path.join(user, 'custom-home/desktop/.cache'),
    );
  }));

await test('publish: 显式配置优先，默认用户配置保持零创建', () =>
  fixture(async (root, user) => {
    const explicit = path.join(root, 'custom.yaml');
    await writeFile(explicit, 'home: ./custom\nscreenshotDir: ./images\n');
    const layout = await prepareRuntimePaths(
      root,
      'publish',
      explicit,
      undefined,
      user,
    );
    assert.equal(layout.configPath, explicit);
    assert.equal(layout.logRoot, path.join(root, 'custom/logs'));
    await assert.rejects(readFile(path.join(user, '.scening/observer.yaml')));
  }));

await test('publish: 编入的模板可独立创建配置，目录阻塞和损坏配置保留原文件', () =>
  fixture(async (root, user) => {
    const template = await readFile(path.join(root, 'observer.yaml'), 'utf8');
    const layout = await prepareRuntimePaths(
      path.join(root, 'missing-source'),
      'publish',
      undefined,
      template,
      user,
    );
    await writeFile(layout.configPath, 'home: [broken');
    await assert.rejects(
      prepareRuntimePaths(root, 'publish', undefined, template, user),
    );
    assert.equal(await readFile(layout.configPath, 'utf8'), 'home: [broken');
    await rm(path.join(user, '.scening'), { recursive: true });
    await writeFile(path.join(user, '.scening'), 'blocked');
    await assert.rejects(
      prepareRuntimePaths(root, 'publish', undefined, template, user),
    );
    assert.equal(
      await readFile(path.join(user, '.scening'), 'utf8'),
      'blocked',
    );
  }));

await test('publish: 非法发布路径在创建配置前拒绝', () =>
  fixture(async (root, user) => {
    await assert.rejects(
      prepareRuntimePaths(
        root,
        'publish',
        undefined,
        'home: ""\nscreenshotDir: ~/images\n',
        user,
      ),
    );
    await assert.rejects(readFile(path.join(user, '.scening/observer.yaml')));
    await mkdir(path.join(user, 'config'), { recursive: true });
    const explicit = path.join(user, 'config/observer.yaml');
    await writeFile(explicit, 'home: 123\nscreenshotDir: ~/images\n');
    await assert.rejects(
      prepareRuntimePaths(root, 'publish', explicit, undefined, user),
    );
  }));

await test('构建目录在运行时定位，支持开发预览和固定目录的应用', () => {
  // 当前 dev 产物比旧包多一层模式目录。
  assert.equal(
    resolveSourceRoot(
      '/project/desktop/release/dev/mac-arm64/x-scening.app/Contents/Resources/app.asar/out/main',
      true,
      'darwin',
    ),
    '/project',
  );
  assert.equal(
    resolveSourceRoot('/project/desktop/out/main', false, 'darwin'),
    '/project',
  );
  assert.equal(
    resolveSourceRoot(
      '/project/desktop/release/mac-arm64/x-scening.app/Contents/Resources/app.asar/out/main',
      true,
      'darwin',
    ),
    '/project',
  );
  assert.equal(
    resolveSourceRoot(
      '/project/desktop/release/linux-unpacked/resources/app.asar/out/main',
      true,
      'linux',
    ),
    '/project',
  );
});
