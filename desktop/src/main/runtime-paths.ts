import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { ObserverConfigSchema } from '../shared/scening.generated';
import type { RuntimeMode } from '../runtime-mode';
import { resolveConfiguredPath } from './config-paths';

const LocationsSchema = ObserverConfigSchema.pick({
  home: true,
  screenshotDir: true,
}).strip();
const LauncherSchema = ObserverConfigSchema.pick({ kmhLauncher: true }).strip();
const ErrorCodeSchema = z.object({ code: z.string() });
const MappingSchema = z.record(z.string(), z.unknown());
declare const __OBSERVER_DEFAULT_CONFIG__: string;

function document(content: string) {
  const parsed = parseDocument(content, { uniqueKeys: true });
  if (parsed.errors.length)
    throw new Error(parsed.errors.map((error) => error.message).join('；'));
  return parsed;
}

/** 旧显式配置需要的默认字段随应用编译，运行中的应用无须第二份项目配置文件。 */
export async function readConfigDefaults(root: string) {
  return document(
    typeof __OBSERVER_DEFAULT_CONFIG__ === 'string'
      ? __OBSERVER_DEFAULT_CONFIG__
      : await readFile(path.join(root, 'observer.yaml'), 'utf8'),
  );
}

/** 先确定 home 配置位置。仅初始化时读取模板或迁移旧开发配置。 */
export async function prepareRuntimePaths(
  root: string,
  mode: RuntimeMode,
  explicitConfig?: string,
  publishTemplate?: string,
  userHome = homedir(),
  configuredHome?: string,
) {
  const basePath = path.join(root, 'observer.yaml');
  const home = resolveConfiguredPath(
    basePath,
    configuredHome ?? (mode === 'dev' ? './home' : '~/.scening'),
    userHome,
  );
  const configPath =
    explicitConfig !== undefined && configuredHome === undefined
      ? resolveConfiguredPath(basePath, explicitConfig, userHome)
      : path.join(home, 'observer.yaml');
  if (
    mode === 'dev' &&
    explicitConfig !== undefined &&
    configuredHome === undefined
  ) {
    return {
      configPath,
      cacheRoot: path.join(root, 'desktop/.cache'),
      logRoot: path.join(root, 'logs'),
    };
  }
  let dataHome: string;
  try {
    const managed =
      explicitConfig === undefined || configuredHome !== undefined;
    let content = managed
      ? await readOptional(configPath)
      : await readFile(configPath, 'utf8');
    if (content === undefined) {
      const initial = await initialConfig(
        root,
        mode,
        home,
        userHome,
        configuredHome !== undefined,
        publishTemplate,
      );
      await mkdir(home, { recursive: true });
      await createConfig(configPath, initial);
      content = await readFile(configPath, 'utf8');
    }
    const raw: unknown = document(content).toJS();
    const locations = LocationsSchema.parse(raw);
    dataHome = resolveConfiguredPath(configPath, locations.home, userHome);
    resolveConfiguredPath(configPath, locations.screenshotDir, userHome);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置读取失败：${configPath}：${message}`, {
      cause: error,
    });
  }
  return {
    configPath,
    cacheRoot: path.join(mode === 'dev' ? root : dataHome, 'desktop/.cache'),
    logRoot: path.join(mode === 'dev' ? root : dataHome, 'logs'),
  };
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error: unknown) {
    if (ErrorCodeSchema.safeParse(error).data?.code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** 迁移相对路径时先按原文件位置解释，再写成相对新配置的等价路径。 */
async function initialConfig(
  root: string,
  mode: RuntimeMode,
  home: string,
  userHome: string,
  customHome: boolean,
  publishTemplate?: string,
): Promise<string> {
  const basePath = path.join(root, 'observer.yaml');
  const legacyPath = path.join(root, 'observer_dev.yaml');
  const dev = mode === 'dev' && !customHome;
  const legacy = dev ? await readOptional(legacyPath) : undefined;
  const defaults =
    publishTemplate === undefined
      ? await readConfigDefaults(root)
      : document(publishTemplate);
  const project =
    dev && legacy === undefined ? await readOptional(basePath) : undefined;
  const template =
    legacy !== undefined
      ? document(legacy)
      : project !== undefined
        ? document(project)
        : defaults;
  const devPaths =
    dev && legacy === undefined
      ? await readOptional(path.join(root, 'observer.defaults_dev.yaml'))
      : undefined;
  if (devPaths !== undefined) {
    const locations = LocationsSchema.parse(document(devPaths).toJS());
    template.set('home', locations.home);
    template.set('screenshotDir', locations.screenshotDir);
  }
  const rawDefaults: unknown = defaults.toJS();
  const blocks = MappingSchema.parse(rawDefaults);
  if (!template.has('kmhLauncher'))
    template.set('kmhLauncher', blocks.kmhLauncher);
  for (const key of [
    'scening',
    'analysis',
    'control',
    'dailyReview',
    'taskTypes',
    'taskTimeline',
    'desktop',
  ]) {
    if (!template.has(key) && key in blocks) template.set(key, blocks[key]);
  }
  const review = MappingSchema.safeParse(
    MappingSchema.parse(template.toJS()).dailyReview,
  ).data;
  // 旧版只保存回顾字数时，迁移保留字数并补齐原先由默认值提供的日程。
  if (
    review &&
    Object.keys(review).length === 1 &&
    Object.hasOwn(review, 'maxChars')
  ) {
    template.set('dailyReview', {
      ...MappingSchema.parse(blocks.dailyReview),
      ...review,
    });
  }
  const raw: unknown = template.toJS();
  const locations = LocationsSchema.parse(raw);
  const { kmhLauncher } = LauncherSchema.parse(raw);
  const original = legacy === undefined ? basePath : legacyPath;
  const relative = (value: string) =>
    path.relative(home, resolveConfiguredPath(original, value, userHome)) ||
    '.';
  if (customHome) {
    template.set('home', '.');
    template.set('screenshotDir', './snapshots');
  } else if (dev) {
    const fresh =
      project === undefined && legacy === undefined && devPaths === undefined;
    template.set('home', fresh ? '.' : relative(locations.home));
    template.set(
      'screenshotDir',
      fresh ? '../data/snapshot-v1' : relative(locations.screenshotDir),
    );
  } else {
    resolveConfiguredPath(basePath, locations.home, userHome);
    resolveConfiguredPath(basePath, locations.screenshotDir, userHome);
  }
  template.set('kmhLauncher', relative(kmhLauncher));
  return template.toString();
}

async function createConfig(file: string, content: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, file);
  } catch (error: unknown) {
    if (ErrorCodeSchema.safeParse(error).data?.code !== 'EEXIST') throw error;
  } finally {
    await unlink(temporary);
  }
}

/** 从正在运行的主进程定位源码预览或固定目录下的本地构建。 */
export function resolveSourceRoot(
  mainDirectory: string,
  packaged: boolean,
  platform: NodeJS.Platform,
): string {
  if (!packaged) return path.resolve(mainDirectory, '../../..');
  const output = path.resolve(
    mainDirectory,
    platform === 'darwin' ? '../../../../../../..' : '../../../../..',
  );
  const release = ['dev', 'publish'].includes(path.basename(output))
    ? path.dirname(output)
    : output;
  return path.resolve(release, '../..');
}
