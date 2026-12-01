# 截图存储格式与清晰度评测

本文说明 [`scripts/eval_image_storage.py`](../../scripts/eval_image_storage.py) 的用途、运行方法、结果解读和判定标准。脚本在真实截图上回答两个问题：

1. 正式原图从 JPEG q70 改为 WebP 或 AVIF 后，体积能省多少，文字是否仍然清晰。
2. 当前拼图前把每帧等比缩到 1440×810 以内，会丢失多少文字。

脚本只读取已有截图，所有结果写到项目 `tmp/` 下的独立目录；正式原图、记录和索引保持原样，也不调用模型。

## 评测原理

“文字是否清晰”用 macOS Vision OCR 做客观度量，识别参数与生产隐私闸门 `sensitive_guard.ocr_lines` 一致：语言为 `zh-Hans`、`en-US`，关闭语言纠正，直接把编码后的图片字节交给 `VNImageRequestHandler`。

1. 对每张样本，先用 OCR 识别原图，作为参照文字。
2. 把同一张图按每个变体重新编码（必要时先缩放），再用 OCR 识别一次。
3. 比较两次结果，得到下列指标。

| 指标 | 含义 |
| --- | --- |
| 行召回 | 参照中能识别出的文字行，在变体中仍能识别出的比例，按字数加权；两行相似度≥0.85 记为识别出。这是**主判定指标**。 |
| 最差10% | 行召回最低的 10% 样本的平均值，用于发现小字号、深色终端、低对比度等难例。 |
| 字符召回 | 参照中每个非空白字符在变体中出现的比例，作为辅助指标。 |
| 系统可解码 | Vision 直接读取该格式成功的样本数。读取失败表示生产 OCR 闸门无法处理这种格式。 |
| 相对当前 | 与 `jpeg70_current` 同一张图重新编码后的体积比，越小越省空间。 |
| PSNR / SSIM | 像素级画质。缩放变体先放大回原尺寸再比较，因此数值同时反映缩放损失。缺少 numpy 时跳过 SSIM。 |
| 编码 ms | 单张缩放加编码的耗时，用于判断能否放在采集提交路径上执行。 |

## 评测的变体

| 变体 | 说明 |
| --- | --- |
| `jpeg70_current` | 生产现状：采集尺寸，JPEG q70，optimize。作为基线。 |
| `jpeg70_progressive` | 同质量的渐进式 JPEG，代码改动最小。 |
| `webp75`、`webp85` | WebP 有损压缩，method 4。 |
| `webp_lossless` | WebP 无损压缩，适合纯 UI、纯色块较多的画面。 |
| `avif60_s8`、`avif70_s8` | AVIF，speed 8。本机 Pillow 不支持 AVIF 时自动跳过。 |
| `composite_current` | 模拟模型实际收到的每一帧：缩到 1440×810 以内，再用 JPEG q85 编码。 |
| `composite_webp85` | 同样缩放，改用 WebP q85，只用于比较拼图体积。 |

## 运行前检查

在项目根执行：

```sh
sw_vers -productVersion
.venv/bin/python -c "from PIL import features; print('webp', features.check('webp'), 'avif', features.check('avif'))"
```

- WebP：Pillow 负责编码，系统 ImageIO 和 Vision 从 macOS 11 起支持解码，Electron 支持显示。
- AVIF：需要 Pillow 编码支持，系统解码需要 macOS 13 及以上，Electron 支持显示。
- 缺少 pyobjc 或在非 macOS 上运行时，使用 `--ocr none`，只评测体积、PSNR 和 SSIM。

## 运行方式

### 1. 使用已有截图（推荐先跑）

```sh
PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --samples 40 --ocr fast,accurate
```

- 默认读取 `home/observer.yaml` 中的 `screenshotDir`；publish 安装请加 `--config <observer-home>/observer.yaml`，也可以用 `--screenshot-dir` 直接指定目录。
- 样本按日期目录轮转抽取，避免集中在某一天。`--seed` 固定后结果可复现，默认值为 `20261201`。
- `--days 2026-11-28,2026-11-29` 只抽这几天的截图，适合挑选包含终端、IDE、表格、聊天等典型场景的日期。
- `--ocr fast,accurate` 同时比较两种 OCR 档位，可以顺带确认 `fast` 档在中文界面上的识别能力。
- 40 张样本在 Apple Silicon 上约需数分钟，其中 accurate 档耗时较多。

这种方式的限制：已有原图本身就是 JPEG q70，参照里已经包含一次 JPEG 损失。因此它衡量的是“相对现状的进一步损失”，适合判断换格式是否会变差。

### 2. 新采无损 PNG 作为参照

```sh
PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --capture 10 --capture-interval 20 --ocr fast,accurate
```

- 脚本调用系统 `screencapture -x` 静默截取主屏 10 张 PNG，每两张间隔 20 秒。运行期间请正常切换几类常用窗口。
- 新采的图片保存在输出目录的 `captured/` 下，不进入正式截图目录。
- `screencapture` 按物理像素截图（Retina 屏为 2 倍），生产采集按逻辑点尺寸截图，两者的绝对体积不可直接比较；格式之间的相对比例仍然有效。
- 截屏内容可能包含敏感信息，`tmp/` 已被 Git 忽略，评测结束后可以删除整个输出目录。

### 常用参数

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `--samples` | 40 | 抽样张数 |
| `--days` | 全部 | 只取指定日期子目录，逗号分隔 |
| `--ocr` | `fast` | `fast`、`accurate`、`fast,accurate` 或 `none` |
| `--panels` | 8 | 输出肉眼对比图的样本数 |
| `--capture` / `--capture-interval` | 0 / 15 秒 | 新采无损 PNG 的张数和间隔 |
| `--out` | `tmp/eval-image-<时间>` | 输出目录 |

## 输出内容

```text
tmp/eval-image-<时间>/
  report.md      汇总表和指标说明
  results.csv    每张样本 × 每个变体一行，包含全部指标，可用表格软件筛选
  panels/*.png   肉眼对比图
  captured/      仅 --capture 模式：新采的 PNG
```

`panels/` 中每张图截取同一块文字最密集的区域（按参照 OCR 框定位），纵向依次排列：参照原图、`jpeg70_current`、`webp75`、`avif60_s8`、`composite_current`。缩放变体按模型实际像素裁剪，再用最近邻放大到相同尺寸显示，看到的就是模型收到的清晰度。每行标签注明体积和行召回。

## 怎么判断结果

### 存储格式（问题 1）

采用某个格式需要同时满足三条：

1. **清晰度不降**：平均行召回与 `jpeg70_current` 的差距不超过 1 个百分点，最差10% 的差距不超过 2 个百分点。
2. **系统可读**：系统可解码为全部样本，否则生产 OCR 闸门无法读取该格式的文件。
3. **耗时可接受**：编码 ms 明显小于 `scening.actionIntervalSeconds`（默认 20 秒）。正式图每 20～60 秒才保存一张，几百毫秒可以接受。

满足条件的变体中选“相对当前”最小的一个。参照规划，预期结论是 WebP q75～85 可作为默认格式，AVIF 作为 macOS 13 以上的可选项；最终以你本机的报告为准。

### 拼图缩放（问题 2）

- 看 `composite_current` 与 `jpeg70_current` 的行召回差，这就是缩放丢失的文字比例。
- 按屏幕尺寸分组查看 `results.csv`（`width` 列）。2560 宽及以上的外接屏缩放系数约 0.5，损失通常最大。
- 差距超过 10 个百分点时，说明模型确实看不清相当一部分文字，值得推进“按焦点窗口裁剪、附带窗口标题”的方案。改动后用同一组样本重跑，对比行召回的提升。

### 复现与对比

- 改代码前后使用相同的 `--seed`、`--days` 和 `--samples`，两份 `results.csv` 可以逐行对比。
- 结论记录时标明证据类型：本脚本产出的是“真实数据离线测试”，不同于连续运行验证；格式切换上线后，仍需单独记录一天真实运行的磁盘占用和分析结果。

## 已有验证记录

| 日期 | 证据类型 | 范围 | 结果 |
| --- | --- | --- | --- |
| 2026-12-01 | 测试（Linux，`--ocr none`） | 仓库内 3 张截图：`docs/screenshot1.png` 和 `tests/fixtures/memory_ocr_native/` 中的两张 PNG | 脚本流程、CSV、报告和对比图正常生成。相对当前体积：webp75 为 43%，avif60_s8 为 29%，composite_current 为 44%；PSNR：当前 44.0 dB，webp75 48.3 dB，composite_current 36.9 dB。未运行 OCR，行召回与系统可解码待 macOS 实测。 |
