# 截图存储格式与清晰度评测

本文说明 [`scripts/eval_image_storage.py`](../../scripts/eval_image_storage.py) 的用途、运行方法、结果解读和判定标准。脚本在真实截图上回答两个问题：

1. 正式原图从当前 JPEG 改为 WebP 或 AVIF 后，体积能省多少，文字是否仍然清晰。
2. 当前拼图前把每帧等比缩到 `analysis.frameMaxWidth × frameMaxHeight` 以内，会丢失多少文字。

脚本只读取截图，所有结果写到项目 `tmp/` 下的独立目录；正式原图、记录和索引保持原样，也不调用模型。回归测试见 [`tests/test_eval_image_storage.py`](../../tests/test_eval_image_storage.py)。

## 评测原理

“文字是否清晰”用 macOS Vision OCR 做客观度量，识别参数与生产隐私闸门 `sensitive_guard.ocr_lines` 一致：语言为 `zh-Hans`、`en-US`，关闭语言纠正，直接把编码后的图片字节交给 `VNImageRequestHandler`。

1. 对每张样本，用 OCR 识别参照图，作为参照文字。
2. 把同一张图按每个变体重新编码（必要时先缩放），再用 OCR 识别一次。
3. 比较两次结果，得到下列指标。

| 指标 | 含义 |
| --- | --- |
| 状态 | 每个 OCR 档位分别记为“成功 / 无文字 / 失败”。失败表示系统无法解码或请求出错，错误文字写入 CSV 的 `*_error` 列。 |
| 行召回 | 参照行与变体行**一对一配对**后，被识别出的参照行比例，按字数加权。先精确配对（两条相同参照行各需一条候选行），再在未用过的候选行中找相似度最高且≥0.85 的一条；单字行只接受精确配对。这是**主判定指标**。 |
| 最差10% | 行召回最低的 10% 样本的平均值，用于发现小字号、深色终端、低对比度等难例。 |
| 字符召回 | 参照中每个非空白字符在变体中出现的比例，作为辅助指标。 |
| 相对基线 | 与基线同一张图重新编码后的体积比，越小越省空间。 |
| PSNR / SSIM | 像素级画质。缩放变体先放大回原尺寸再比较，因此数值同时反映缩放损失。缺少 numpy 时跳过 SSIM。 |
| 编码 ms | 单张缩放加编码的耗时，用于判断能否放在采集提交路径上执行。 |

召回的计入规则：参照请求未识别出文字（无文字或失败）的样本不计入；参照有字而变体请求失败时按 0 计，表示该格式在生产中不可用。

## 评测的变体

基线质量与拼图参数读取实际生效的 `observer.yaml`（`scening.jpegQuality`、`analysis.frameMaxWidth/frameMaxHeight/jpegQuality`），变体名写明实际参数，报告首部注明来源。下表以模板默认值为例。

| 变体（默认配置下的名称） | 说明 |
| --- | --- |
| `jpeg70_current` | 生产现状：采集尺寸，JPEG `scening.jpegQuality`，optimize。作为基线。 |
| `jpeg70_progressive` | 同质量的渐进式 JPEG，代码改动最小。 |
| `webp75`、`webp85`、`webp90` | WebP 有损压缩，method 4。 |
| `webp_lossless` | WebP 无损压缩。 |
| `avif60_s8`、`avif70_s8`、`avif80_s8` | AVIF，speed 8。本机 Pillow 不支持 AVIF 时自动跳过。 |
| `composite_1440x810_q85_current` | 模拟模型实际收到的每一帧：按 `analysis.frameMax*` 缩放，再用 `analysis.jpegQuality` 编码。 |
| `composite_1440x810_webp85` | 同样缩放，改用 WebP q85，只用于比较拼图体积。 |

## 运行前检查

在项目根执行：

```sh
sw_vers -productVersion
.venv/bin/python -c "from PIL import features; print('webp', features.check('webp'), 'avif', features.check('avif'))"
```

- WebP：Pillow 负责编码，系统 ImageIO 和 Vision 从 macOS 11 起支持解码，Electron 支持显示。
- AVIF：需要 Pillow 编码支持，系统解码需要 macOS 13 及以上，Electron 支持显示。
- Vision 需要在有屏幕录制权限的正常终端中运行。受限环境下 Vision 会对所有图片返回 `CVPixelBuffer` 创建失败（`-6662`），此时报告标记“无效运行”，退出码为 2。
- 缺少 pyobjc 或在非 macOS 上运行时，使用 `--ocr none`，只评测体积、PSNR 和 SSIM。

## 运行方式

### 1. 无损参照（换格式决策用这一种）

```sh
PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --capture 10 --capture-interval 20 --ocr fast,accurate
```

- 脚本调用系统 `screencapture -x` 静默截取主屏 10 张 PNG，每两张间隔 20 秒。运行期间请正常切换几类常用窗口（终端、IDE、网页、聊天、表格）。
- 每个变体都从无损画面**只编码一次**，与生产“采集帧 → 编码保存”的路径一致，比较才公平。
- 新采的图片保存在输出目录的 `captured/` 下，不进入正式截图目录。截屏内容可能包含敏感信息，`tmp/` 已被 Git 忽略，评测结束后可以删除整个输出目录。
- `screencapture` 按物理像素截图（Retina 屏为 2 倍），生产采集按逻辑点尺寸截图；非 Retina 外接屏两者一致。格式之间的相对比例在两种情况下都有效。

### 2. 已有截图（看缩放损失、看历史画面分布）

```sh
PYTHONPATH=src .venv/bin/python -B scripts/eval_image_storage.py --samples 40 --ocr fast,accurate
```

- 默认按项目规则查找配置并读取 `screenshotDir`；publish 安装请加 `--config <observer-home>/observer.yaml`，也可以用 `--screenshot-dir` 直接指定目录（配置仍用于读取基线参数）。
- 样本按日期目录轮转抽取，避免集中在某一天。`--seed` 固定后结果可复现，默认值为 `20261201`。
- `--days 2026-11-28,2026-11-29` 只抽这几天的截图。

**这种方式不适合判定换格式。** 已有原图本身是 JPEG，同质量 JPEG 重编码几乎不再损失（2026-12-01 实测基线 PSNR 57.8 dB），WebP/AVIF 却要重新压缩原有的 JPEG 块噪点，体积和召回都会系统性地偏向基线。报告在参照为有损图时会给出“参照偏差提示”。

### 常用参数

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `--samples` | 40 | 抽样张数，必须为正整数 |
| `--days` | 全部 | 只取指定日期子目录，逗号分隔 |
| `--ocr` | `fast` | `fast`、`accurate`、`fast,accurate` 或 `none` |
| `--panels` | 8 | 输出肉眼对比图的样本数，0 表示不输出 |
| `--capture` / `--capture-interval` | 0 / 15 秒 | 新采无损 PNG 的张数和间隔 |
| `--config` / `--screenshot-dir` | 项目默认 | 配置文件 / 截图目录 |
| `--out` | `tmp/eval-image-<时间>` | 输出目录 |

退出码：0 正常；2 表示参数或样本无效（样本数非正、目录无截图、OCR 档位非法），或某个请求的 OCR 档位全部参照请求失败（报告仍写出并标记无效运行）。

## 输出内容

```text
tmp/eval-image-<时间>/
  report.md      生效参数、各档参照请求统计、汇总表、存储格式判定表
  results.csv    每张样本 × 每个变体一行，含各档状态、错误、行数与召回，可用表格软件筛选
  panels/*.png   肉眼对比图
  captured/      仅 --capture 模式：新采的 PNG
```

`panels/` 中每张图截取同一块文字最密集的区域（按参照 OCR 框定位），纵向依次排列：参照、基线、`webp85`、`avif70_s8`、当前拼图帧。缩放变体按模型实际像素裁剪，再用最近邻放大到相同尺寸显示，看到的就是模型收到的清晰度。

## 怎么判断结果

### 存储格式（问题 1）

报告的“存储格式判定”表对每个候选格式逐档给出结论。某档通过需要同时满足：

1. 平均行召回比基线下降不超过 1 个百分点；
2. 最差10% 比基线下降不超过 2 个百分点；
3. 该档没有请求失败。

采用一个格式需要 **fast 和 accurate 两档都通过**：

- **fast 档必须通过**。补分析和积压的二轮隐私检查会对已保存的图片文件跑 fast OCR（`sensitive_guard.ocr_lines`）。保存格式让 fast 读不出字，就等于削弱了隐私闸门。
- accurate 档近似“文字对一个较强的读者是否仍可读”，用来代表分析质量。

满足条件的格式中再选体积最小的；编码耗时应明显小于 `scening.actionIntervalSeconds`（默认 20 秒）。判定以无损参照（`--capture`）的结果为准。

### 拼图缩放（问题 2）

- 看当前拼图帧与基线的行召回差，这就是缩放丢失的 OCR 可读文字。accurate 档更接近模型的阅读能力；fast 档对缩放极其敏感，仅作参考。
- 按屏幕尺寸分组查看 `results.csv`（`width` 列）。2560 宽及以上的外接屏缩放系数约 0.56，损失通常最大。
- OCR 读不出不等于模型读不出。是否推进“按焦点窗口裁剪、附带窗口标题”，应再用同一批拼图做模型对照（裁剪前后各分析一次，比较正文中文件名、项目名等实体的命中）。

### 复现与对比

- 改代码前后使用相同的 `--seed`、`--days` 和 `--samples`，两份 `results.csv` 可以逐行对比。
- 结论记录时标明证据类型：本脚本产出的是“真实数据离线测试”，不同于连续运行验证；格式切换上线后，仍需单独记录一天真实运行的磁盘占用和分析结果。

## 已有验证记录

| 日期 | 证据类型 | 范围 | 结果 |
| --- | --- | --- | --- |
| 2026-12-01 | 测试（Linux，`--ocr none`） | 仓库内 3 张截图：`docs/screenshot1.png` 和 `tests/fixtures/memory_ocr_native/` 中的两张 PNG | 脚本流程、CSV、报告和对比图正常生成。从无损 PNG 编码时，相对当前体积：webp75 为 43%，avif60_s8 为 29%。未运行 OCR。 |
| 2026-12-01 | 真实数据离线测试（macOS 15.6，Pillow 11.3.0，PR #1 版本脚本） | dev 截图目录 19,170 张中按日期抽 40 张 2560×1440 JPEG q70，fast + accurate | 以已有 JPEG 为参照：webp75 体积 68%，fast 行召回 94.2% → 38.1%，accurate 96.7% → 88.4%；avif60_s8 体积 66%，fast 50.7%，accurate 90.1%；webp_lossless 体积 364%。当前拼图帧 fast 行召回 0.2%、accurate 42.5%（CR 另测 accurate 单图识别行数中位数 77 → 74，字符召回 76.3%）。该版本存在 CR B1～B4，召回数值可能偏高；且参照为 JPEG，结论不能用于换格式判定，只说明“历史 JPEG 不宜批量转码”。 |
| 2026-12-01 | 测试（Linux，单元测试 12 项） | `tests/test_eval_image_storage.py` | CR B1～B4 修复后全部通过：重复行/近似行/单字行一对一配对；fast 失败不被 accurate 掩盖且全失败退出 2；自定义配置的基线与拼图参数进入变体名与报告；零样本、空目录、非法档位被拒绝。macOS 上的无损参照重跑待执行。 |

## 修订记录

- 2026-12-01：按 CR 报告（`cr-20261201-205200`）修复 B1 行召回重复计分、B2 OCR 状态被覆盖及全失败成功退出、B3 基线参数未读配置、B4 零样本成功退出。新增 webp90、avif80_s8 变体，新增存储格式判定表与参照偏差提示；判定标准改为 fast、accurate 两档均需通过，换格式以无损参照为准。
