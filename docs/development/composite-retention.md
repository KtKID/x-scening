# 拼图不长期保留

2026-12-01 用户确认：派生拼图（`home/analysis/YYYY-MM-DD/*_batch.jpg`）只在模型分析时使用，分析结束后删除，以减少磁盘占用。正式原图、活动记录与 `frames` 保持不变；需要拼图时按原图重建。

## 依据

- 拼图只有两处读取方：模型分析（结束后不再读取），以及桌面详情的“整组截图”。
- 已分析判定、画面去重、任务关联、周期总结、每日回顾与 MCP 都只读原图引用或文字，不读拼图。
- 新记录的 `frames` 保存三张原图引用与采集信息，`compose_batch` 可按当前 `analysis` 配置重建拼图。
- 体积参照（[scening 模块说明](../../src/scening/README.md)的空间快照）：拼图约占截图总占用的 27%。

## 配置

`observer.yaml` 的 `analysis` 块新增：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `keepComposite` | `false` | false：每批分析结束（成功或失败）删除该批拼图；true：保留旧行为，拼图长期保留。修改后重启生效。 |

旧用户配置的 `analysis` 块缺少该项时，Python 读取与桌面设置页都按项目模板补齐；设置页保存时写回该项。设置页“分析与总结”分组提供“保留分析拼图”开关。

## 流程

```mermaid
sequenceDiagram
    participant Q as 截图队列（同日锁）
    participant P as ActivityPipeline / backfill_day
    participant B as analysis_batch
    participant M as KMH 模型
    participant R as records/日期.json
    participant L as logs

    Q->>P: 一批已通过隐私检查的原图
    P->>B: compose_batch(frames)
    B-->>P: 拼图（home/analysis/…_batch.jpg）
    P->>M: analyze(拼图, 逐帧元信息)
    M-->>P: 结构化观察
    P->>R: append(record：screenshot/mini 指向拼图，frames 指向原图)
    Note over P,R: 模型或提交失败时跳过 append，异常照常上抛
    P->>B: finally：release_composite(拼图, analysis)
    alt keepComposite=false
        B->>B: 删除该批拼图
        P->>L: analysis_batch / released
    else keepComposite=true
        B-->>P: 不删除
    end
    Note over P,L: 删除失败只写 release_failed，记录与返回值不变
```

要点：

- 删除放在 `finally` 中：成功提交后删除；模型失败、提交失败或取消时同样删除。失败批的重试会重新拼图，旧拼图不再被读取，因此不会留下孤儿。
- 画面无变化的批次只延长末条 `end`，不生成拼图，也不涉及删除。
- 补分析 CLI 不初始化项目 logs，删除日志按尽力写入，日志不可写时不中断补分析。

## 桌面显示

`readSnapshotImage` 读取整组截图时，如果拼图文件不存在（`ENOENT`）且记录有 `frames`，就改为返回图1原图，并附说明“整组拼图已在分析后删除，当前显示图1；可切换图1～图N查看全部原图”。详情页在截图下方显示这句说明。没有 `frames` 的旧记录仍显示缺图提示。

## 历史拼图清理与重建

[`scripts/prune_composites.py`](../../scripts/prune_composites.py) 处理开关生效前留下的历史拼图和失败重试留下的孤儿拼图：

```sh
# 只统计（默认）：可删、孤儿、保留三类的数量与体积；--list 输出明细
PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py prune --list tmp/composites-plan.json
# 指定日期范围，统计和执行使用相同参数。此例处理到 11 月 24 日。
PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py prune --before 2026-11-25 --list tmp/composites-before-1125.json
PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py prune --before 2026-11-25 --apply
# 需要拼图时（如模型验收）按原图重建某天，输出到 tmp，不写回 home
PYTHONPATH=src .venv/bin/python -B scripts/prune_composites.py rebuild --day 2026-11-30
```

publish 安装加 `--config <observer-home>/observer.yaml`。分类规则：

| 类别 | 条件 | 处理 |
| --- | --- | --- |
| 可删 | 被记录引用，且该记录 `frames` 非空、原图全部存在 | `--apply` 时删除 |
| 孤儿 | 没有记录引用，且修改时间早于 `--min-age-minutes`（默认 60） | `--apply` 时删除 |
| 保留 | 被没有 `frames` 的旧记录引用，或原图有缺失 | 不删除，拼图是唯一图片证据 |

发现拼图目录后，统计与删除都会完整读取活动记录。目录读取失败、JSON 损坏或列表含无效条目时，脚本列出出错位置，返回退出码 2。已有清单文件保留，须以本次成功统计为准。

`--before YYYY-MM-DD` 按拼图所在日期目录筛选，截止日当天及之后、旧平铺目录均保留。执行删除时尝试取得候选日期的同日分析锁，忙碌日期跳过。脚本在锁内再次核对记录和原图，只删除两次清单都允许的图片。先保存 `records/*.json` 的 SHA-256，执行后核对并用同一日期范围复扫。

## 验证记录

| 日期 | 证据类型 | 范围 | 结果 |
| --- | --- | --- | --- |
| 2026-12-01 | 测试（Linux，macOS 依赖以导入桩代替） | `tests/test_analysis_batch.py` 新增 t13～t16；`tests/test_prune_composites.py` 共 9 项 | 成功后删除且模型读到完整拼图、记录引用不变、原图保留；失败批与重试不留拼图；删除失败只写日志；true 保持旧行为；旧配置缺项补齐；清理脚本分类、只统计、执行删除、同日锁跳过、明细与重建；补分析删除在日志目录缺失时不中断。既有用例中回读拼图内容的改为显式 `keepComposite: true`。逐模块对比改动前基线，无新增失败（基线中依赖 Quartz/Vision 的失败保持原样）。 |
| 2026-12-01 | 静态检查（Linux） | 桌面端 | 契约由 `generate-contracts.mjs` 重新生成；改动文件通过 TypeScript 语法检查与 prettier。项目依赖无法在沙箱安装，`npm run check`、`npm test`（含新增的 `multi-task.test.ts` 拼图回退用例与 `settings.test.ts` 全字段用例）待 macOS 执行。 |
| 2026-12-01 | macOS 0.2.32 dev | 真实客户端与本机模型 | 默认模式连续 602 秒产生 7 条活动，停止后当天派生拼图为 0。新卡片可查看全部三张原图；历史卡片的整组图与原文件一致。打开“保留分析拼图”保存后重启采集，下一批记录提交、拼图保留。 |
| 2026-12-01 | 回归与清理 | 旧配置开关、清理范围、读取失败及锁内复核 | Python 367 项通过、3 项跳过，桌面 128 项通过。截止日期、保护唯一证据与锁内复核见[脚本测试](../../tests/test_prune_composites.py)，设置保存与 YAML 回读见[桌面端到端测试](../../desktop/tests/electron.e2e.ts)。 |
