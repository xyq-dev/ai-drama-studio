# 红果一键生成单集短剧

## [智能编剧 2.0](design/film-auto/SCREENWRITER_V2.md)

新建原创剧本可选择细分题材、节奏、结局。「给我灵感」从对应分类的本地示例中选取，切换类型保留已写文字，并清除不再适用的细分方向。用户原稿沿用原稿入口。整集自动制作把选择纳入同一份送审和提交的故事想法，媒体授权保持原样。

独立编剧的「剧情检查与自动修订」默认开启。系统先审稿，有已核实的严重问题才修订和复审，最多两轮。关闭时保留初审，旧任务继续用原预算与开关。预算不足时明确提示，系统不会提高用户设定的上限。详见[写作与版本规则](AI_AUTO_CREATION.md)。

完成后从剧本页切换场次，对照原文与建议。可以保留原稿或提交修改意见，按需一起修改相关对白。手动修改需先核对调用次数。页眉可查看历次分集稿并下载剧本包。页面中的氛围示例不消耗图片额度。作者有已保存剧本或任务未完整结束时沿用原有查看和恢复流程。

## 创作者能做什么

首页和 `/create` 始终显示「一键生成短剧」。故事灵感选填。留空后点击「AI 自动生成」，系统固定本次创意种子，断线重试沿用同一请求。先看按钮上方的可生成内容，页面加载、刷新或恢复配置本身不会提交生成任务。

「剧本类型」默认 AI 自选。可直接选悬疑、情感、喜剧或逆袭，在「更多」中选家庭、甜宠、职场、古装、穿越、玄幻、科幻或校园，也可自定义 20 字以内的类型。切换类型保留原文。「给我灵感」在本地轮换对应示例，不发模型请求。只选类型、留空灵感即可生成。

独立编剧把选择写入 `constraints.genre`，每个编剧阶段沿用同一约束。自动成片在预检和提交时使用相同的带题材说明的创作想法，作品简介保留原文。导入原稿时隐藏类型，也不发送此前的题材和灵感。刷新可恢复草稿，重试使用原请求记录。

| 当前可用能力 | 点击后做到哪一步 | 如何继续 |
| --- | --- | --- |
| 独立编剧可用，自动制作关闭或缺少已知媒体配置 | 编剧生成剧本、人物和镜头描述。浏览器从当前编剧稿整理文字分镜、画面和视频提示词草案与配音参考，不增加模型调用 | 在本集文本制作包复制或导出。制作就绪后，重新打开作品，带入本集编剧稿，在原作品内确认原稿、使用权和新预算。手动修改的版本须另行核对 |
| 自动制作已获准，文本、视觉、图片和基础设施就绪 | 依次制作到首个未配置环节。缺少配音或归档时保留分镜图与提示词，缺视频时可先完成配音 | 在原任务刷新进度，核对本次总预算和下一环节，手动确认继续。不会因后台改配置自动扩大范围 |
| 全部就绪 | 单集成片和工作台，可导入有权使用的原稿 | 从「我的作品」恢复任务 |
| 授权或存储异常、未知故障、编剧不可用 | 保留界面，提示原因并禁用提交 | 先恢复服务。不会在提交失败后自动换渠道 |

独立编剧只支持按次数控制。按钮同时写明同意按次、次数上限、金额未知且没有金额上限。默认单集、允许两轮修订时最多 12 次，可在「调用设置」中调低。草稿已有金额上限时禁止提交，清除需另行确认。原稿不会当作故事想法发送。编剧调用 `/writing/auto-runs/options`、核验会员后使用 `/projects/{id}/auto-runs`，通过 `/projects/{id}/film?view=script&writing={runId}` 读取结果。回执未确认时先使用原键查 `/projects/{id}/auto-runs/start-receipt`。

独立编剧读取「AI 大模型 → 功能配置 → 编剧」当前启用的 DeepSeek 或 FF API 模型。FF API 仅使用已验证并启用的通用渠道。提交前再次核对当前模型，任务创建时绑定该版本的凭据。配置失效、模型下架或存储未就绪时停止，不切换渠道。FF API 首页编剧需先按[数据库说明](../packages/database/README.md#ff-api-automatic-creation)完成自动创作渠道约束升级，不影响旧版数据库上的 DeepSeek 编剧。

自动制作使用金额和次数双上限，先预检再创建作品并启动任务。任务地址为 `/projects/{projectId}/film?run={runId}`。在同一标签页修改预算或编剧次数后刷新，草稿会保留各项最近一次有效的上限。草稿不代表已授权生成。

[新建与进度](design/film-auto/README.md)和[整集工作台](design/film-auto/WORKBENCH.md)附原始 Figma 节点、桌面与手机浏览器对照图及已知差异。

完整制作生成一集 9∶16 中文竖屏短剧，时长 60 或 90 秒。自动创作依次产出剧本、角色及资产、分镜图、视频提示词、逐句配音、逐镜视频，最后一次编码为 H.264/AAC MP4。原视频对白关闭。字幕依据实测音频生成并保存 WebVTT，成片合成使用本地配乐和环境声。完成后可预览本集、编辑、试听、切换录音或下载。旧任务仍按[外部视频流程](FILM_PRODUCTION.md)读取。启用新模式后，未结束的旧版任务暂停并释放并发名额，只查询可恢复的原回执，不会启动新付费操作。

每镜 2 至 15 整秒，合计时长须等于本集目标。自动配音最多 20 句且不得超过后台实际限制，每句最多 160 字。视频提示词最多 800 个 UTF-16 单元。对白时间超过镜头或素材校验失败时停止，保留已完成的成果。修订次数已满时，在进度页展开「检查并修复创作阶段」处理。分镜与提示词异常可展开「检查分镜图和视频提示词」，或通过任务地址的 `view=shots` 参数打开。只修改一句配音时复用已通过校验的画面及其他台词，重新合成本集。新录音与同镜其他台词合计超时时保留原录音和原成片，不自动重试。

## 接口与恢复

| 操作 | 行为 |
| --- | --- |
| `GET /api/v1/film-runs/options` | 读取开关、版本、默认金额和次数、就绪状态与阻塞原因 |
| `POST /api/v1/film-runs/preflight` | 检查授权、存储、模型、价格、技术规格和本地媒体工具，不发送生成请求 |
| `POST /api/v1/projects/{id}/film-runs` | 使用独立的 Idempotency-Key。服务器固定配置、版本和来源依赖 |
| `GET /api/v1/projects/{id}/film-runs/latest` | 取最近一次任务。已知任务可直接按任务 ID 读取 |
| `POST /api/v1/projects/{id}/film-runs/{runId}/resume` | 常规继续仅传 `expectedVersion`。等待配音或视频时另需新确认的 `autoConfigVersion`。校验发起人、版本、未结调用和已授权报价，追加授权写入既有任务快照 |
| `POST /api/v1/projects/{id}/film-runs/{runId}/budget` | 仅发起人可在暂停或待处理、无未结请求时按版本提高上限。仍需点击继续 |
| `GET /api/v1/projects/{id}/film-runs/{runId}/media/{artifactId}/content` | 在作品权限内提供媒体，支持分段读取 |

现有 API 后台维护循环驱动制作，客户端只轮询进度。供应商提交前预留预算并校验会员额度。按每次调用的保守价格上限累计预算，不能代替供应商实际账单。未知结果保留预算和原请求身份，只能查询原回执。不能核实的请求不得重发。单集内以来源版本和文件摘要判断是否可复用。最终状态 `PREVIEW_READY` 要求成片通过解码、时长、摘要和质量检查。

## 发布默认关闭

本次入口修复未新增迁移。**从 #192 升级时，#193 已增加 `20261217000100_dubbing_archive`。** 必须按各服务实际运行 SHA 对比目标版本的迁移目录和生产迁移账本，不能按最后一个 PR 推断整个发布范围。只读核对既有 `20261207000100_film_production`、`20261207000200_film_media_upload`、`20261217000100_dubbing_archive` 及会员、对象存储前置条件。缺失时保持关闭并单列缺项。发布不包含生产迁移、启用供应商或发起收费验证。若曾启用，关闭自动生成后保留原有授权、回执密钥和原供应商凭据以查询在途请求。只收取原有回执，不派发新任务。

保持 `FILM_PRODUCTION_ENABLED=false`、`FILM_AUTO_VIDEO_ENABLED=false`。若仍是 #192 且仅缺配音归档，核对原 API 的自动编剧、回执与创作能力接口兼容后，可单独发布 Web 以修复文字入口，暂缓 API 和 Worker。必须明确记录各服务版本差异，不得报告整集视频已上线。单纯加载入口不产生付费调用，创作者主动点击仍可能消耗会员额度及模型费用。禁止把管理密钥、回执密钥或模型请求内容写入日志、提交或前端。回滚前先阻止新请求，保留运行目录、模型版本、历史凭据和对象存储，记录待核实回执，按原服务方式切回原版本。不要清空队列或回滚数据库。

## 将来获准开通时逐项核验

能力接口的 `autoVideo.pauseBefore` 可为 `tts` 或 `video`。只有已明确开通制作、基础设施和前置报价齐全时才提供分段制作。配音归档要同时查迁移账本和五张业务表。已启动任务锁定原配置及已授权的价格，新增阶段可以补齐对应报价。共享价格版本、已确认的单价或上限变化会阻止继续，禁止绕过校验重发。

以下是独立开通条件。本次只核验，不开启、不试音、不访问收费模型。

| 项目 | 进程与管理端要求 |
| --- | --- |
| 隔离开关 | 站点登录有效。`FILM_PRODUCTION_ENABLED`、`FILM_AUTO_VIDEO_ENABLED`、`REAL_MEDIA_ENABLED` 须明确开启。生产另需 `FILM_PRODUCTION_ALLOW_PRODUCTION`、`REAL_MEDIA_ALLOW_PRODUCTION`、`BAILIAN_TTS_ALLOW_PRODUCTION`。自动视频开关只从进程读入 |
| 管理端 | 编剧功能、`short-drama-write`、支持 JSON 的 FF API 编剧模型。`FILM_VISION_MODELS` 为经管理员核验的 `ff-api:模型ID`，多项逗号分隔。当前网关使用同一 FF API 凭据 |
| 配音 | 管理端百炼配音已通过试音验证并启用推荐、配音和可用音色。沿用当前仓库的 `qwen-audio-3.1-tts-plus`。独立的配音日上限也生效 |
| 图片和视频 | 百炼北京渠道 `qwen-image-3.0`、`wan2.6-i2v-flash`。专用 `DASHSCOPE_MEDIA_API_KEY`、`DASHSCOPE_MEDIA_CREDENTIAL_VERSION`，按需指定 `DASHSCOPE_IMAGE_WORKSPACE_ID`。不可使用订阅计划密钥代替媒体密钥。轮换时保留上一版本直至回执结清 |
| 回执与价格 | `REAL_MEDIA_RECEIPT_KEY` 为 32 字节密钥的 Base64，核对版本。`REAL_MEDIA_PRICE_VERSION`、`DASHSCOPE_MEDIA_PRICE_IMAGE`、`DASHSCOPE_MEDIA_PRICE_VIDEO_SECOND`、`REAL_MEDIA_MAX_SINGLE_CNY` 均须核实 |
| 默认预算 | `FILM_AUTO_BUDGET_CNY` 为正值，`FILM_AUTO_MAX_CALLS` 默认为 100。用户可修改本次上限。`FILM_PRODUCTION_MAX_CALLS_PER_DAY` 默认 200，`FILM_PRODUCTION_MAX_ACTIVE_RUNS` 默认 1 |
| 报价依据 | `FILM_TEXT_MAX_CNY` 与 `FILM_VISION_MAX_CNY` 是每次文本及视觉请求的人民币费用上限。`FILM_TTS_PRICE_PER_CHARACTER_CNY` 按计费字符计价。由运营方依据合同核实，不能从样例推算 |
| 媒体依赖 | S3 或托管对象存储可用。API 运行用户可写 `FILM_MEDIA_WORK_DIR`，`FILM_MEDIA_WORKER_ROOT` 指向同一发布版的 `services/media-worker/src`。核验 Python 3、FFmpeg、ffprobe、libx264、aac、pcm_s16le、png 和中文字体 |

## 无付费验收

从仓库根目录执行，先安装锁定依赖、Playwright Chromium、FFmpeg 和中文字体。选择全新临时目录。测试使用内存制作存储和模拟供应商，禁止外部请求。浏览器读取本次导出的实际任务快照和媒体文件。

```bash
pnpm --filter '@ai-drama/api...' build
pnpm --filter '@ai-drama/web...' build
export FILM_TEST_SNAPSHOT_DIR="$(mktemp -d)/episode"
pnpm --filter @ai-drama/api exec vitest run src/studio/film-auto-episode.acceptance.spec.ts
test -s "$FILM_TEST_SNAPSHOT_DIR/delivery.mp4"
FILM_BROWSER_CASE=auto node scripts/film-production-browser-check.mjs
```

2026-12-18 离线用例《末班车》在 39 次模拟模型操作后直接进入工作台，未上传外部视频。共 8 次文本、7 次图片、6 次视觉分析、12 次配音、6 次图生视频。四个角色，六镜，12 句字幕。实际生成 720×1280、60 秒的 MP4。界面测试在 1440×960 和 390×844 两端完成创建、轮询、刷新、下载，下载文件与合成文件摘要相同。单句重配只新增一次模拟语音操作，六个镜头和其余 11 句复用。0.01 元预算用例在第一笔 0.02 元模拟请求前停止。

浏览器验证使用 Next 页面与模拟 HTTP 回放。独立的后台测试实际调用执行器、媒体适配器、文件校验和 FFmpeg。未验证生产登录会话、真实付费供应商的效果或实际账单。CI 默认用色块和合成音测试时序，界面验收另用本地测试素材。
