# 红果后台 · AI 大模型

2026-12-19 · [现有画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-23241) · [Figma 交互说明](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=263-61667) · [桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-23242&starting-point-node-id=262-23242) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-48520&starting-point-node-id=262-48520)

平台管理员先到 **渠道与密钥** 添加凭据、读取目录，再到 **功能配置** 选择各项功能使用的模型。检测连接、实际调用、启用配置分开处理，方便判断失败发生在哪一步。进入后台的旧链接仍可用。

## 从图片 Key 到第一张分镜图

1. 打开 `/admin/ai-models`，默认选中 **FF API · 图片**。点「填入密钥」或「更换密钥」，在密码框输入生图 Key。也可选用已有的 **FF API · 通用**，已有密钥打开页面后按需获取目录和报价，也可点「刷新报价」。两个渠道独立保存，不自动借用其他密钥。
2. 点「检测连接」只读目录，成功后点「保存密钥」。更改输入须重新检测。只显示遮罩，保存结果不回传原文。目录为空、检测失败或报价缺失时查看对应提示。保存密钥不启用模型。
3. 选中模型行的「测试」，或在 `/admin/features` 的「分镜生图」行选渠道和模型后点「试生成」。确认窗口展示单张价格、模型与可能计费的后果。取消不会生成。确认会提交一张测试图。失败、结果未知或测试过期时禁止用该回执启用，结果未知先核对调用记录。
4. 成功后点「用于分镜生图」，核对渠道和模型，点「保存并启用」再确认。该按钮提交生图绑定，编剧与配音分别在各自配置窗口提交。启用需要同一配置的有效测试回执，并在启用时核对当前目录报价。单纯调价后无须重复试生成。更换密钥后须重新测试并启用，新密钥才会接替旧密钥。旧任务不会被自动改绑。
5. 创作者在已有作品的独立分镜页选择不含参考图的镜头。核对单价、张数、总预计费用和构图提示后生成候选，手动采用。图片由 1024 × 1536 居中裁至 864 × 1536，两侧各去掉 80 像素。沿用作品归属、额度、幂等、回执和私有对象存储校验。含参考图、演员照片的请求在发出前拒绝。

## 功能与权限

| 功能 | 渠道与边界 |
| --- | --- |
| 编剧、剧本编辑 | 编剧可选 DeepSeek 或 FF API 通用。剧本编辑显示编剧配置，不另设凭据。按剧名一键创作使用编剧绑定。首页自动创作和其他已有入口仍遵守各自的渠道限制。 |
| AI 配音 | 平台管理员使用[百炼语音](../bailian-voice-admin/README.md)的独立工作空间、密钥、试音及启停。已有模型固定，不能把文本模型选作配音。 |
| 独立分镜生图 | FF API 图片或通用渠道，仅可选兼容的文生图模型。未启用 FF 绑定时保留原有[百炼独立生图](../storyboard-casting/README.md)路径。显式绑定失效时阻止调用，不静默切换。 |
| 图片编辑、图生视频 | 本次接入没有提供这些接口，页面显示未接入。原自动成片、视频及本地上传流程保留各自限制。 |
| 智能剪辑 | 本地剪切、混音与字幕规则无需模型 Key。「查看」打开说明。 |

## 接口与上线前检查

- 复用已有管理员授权、同源请求、CSRF、加密功能配置文件及版本冲突检查。`/api/v1/admin/models/ff-api-image`，与 `ff-api` 一样支持 GET 状态、PUT 保存、POST `/check` 和 `/sync`。功能绑定走 `/api/v1/admin/features/storyboard` 下的草稿、测试、启用和回退操作。创作者沿用作品的 `frames/:episodeNo/quote` 与 `generate`。
- [FF API 接口依据](https://github.com/xyq-dev/ff-api/tree/55f12789683994816872b99ad4faab2f8ce8bea8)。固定服务地址 `https://api.playhubs.cn/v1`。从 `GET /models` 按图片类型、按张计费、端点、尺寸、质量与格式过滤。向 `POST /images/generations` 发送单张、max、PNG 请求。只接收符合预期的内嵌图片，拒绝跳转、URL 下载与错误尺寸。结果未知不自动重试。Web 单独延长测试及分镜提交的等待时间，部署时核对外层反代超时。
- 报价由 FF API 目录提供。渠道列表与所选分镜模型下方显示人民币单价、北京时间及「刷新报价」。[缓存与核价规则](../../FF_API_MODEL_SETTINGS.md#报价来源和确认)区分展示和付费确认。变价须核对新报价，缺价、无效密钥或同步失败时禁用试生成。报价有效但开关关闭时仍可查看价格并看到「功能未启用」。同步或查看不发出付费请求。
- 正式调用依赖站点登录、`FRAME_GENERATION_ENABLED`、`FRAME_GENERATION_ALLOW_PRODUCTION`、`REAL_MEDIA_ENABLED`、`REAL_MEDIA_ALLOW_PRODUCTION`、`REAL_MEDIA_RECEIPT_KEY`、`REAL_MEDIA_PRICE_VERSION`、`REAL_MEDIA_MAX_SINGLE_CNY`、可写临时目录、FFmpeg 和 FFprobe。独立生图不要求开启自动成片。不自动替管理员开通付费能力。
- 无新增数据库迁移。原有费用策略版本与单次上限保留，FF API 每次调价无需更改策略版本或重启服务。切换前排空任务并备份同一时点的加密配置、用量文件、服务指向及运行参数。若已有新写入，旧版本可能无法识别新字段。暂停相关操作、保留新数据，先核对兼容性和未决调用，再决定如何回退，不盲目覆盖配置或回退数据库。

## 设计与验收

[UI 规范及上游版本锁](https://github.com/xyq-dev/project-playbook/blob/f607a0a67c7eed6f4099f71b158107f1bc90b683/references/upstream-lock.json) · [桌面组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=261-21764) · [手机组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=261-23540)。设计、开发、验收沿用同一规范提交 `f607a0a67c7eed6f4099f71b158107f1bc90b683`，本项目以确认的 Figma 画布为准。保留后台导航、白色面板、蓝色主操作、状态文字和图标。桌面左侧选择渠道、右侧查看密钥与目录，手机改为下拉切换和单列功能卡片。

以下为同一尺寸的设计和本地生产构建实测。原型的示例填充、模拟结果选择器与重置按钮仅供演示，正式页面使用真实权限、输入校验和服务回执。实测用隔离目录模拟 ¥1.50/张和无报价两种情况，配音经过停用验证。手机分镜报价位于功能列表下方，另附滚动到该行的截图。手机保留后台菜单。模型名称、状态、行数、弹窗高度及部分图标随实现变化。

### 渠道与密钥

[桌面画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-23242) · [手机画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-48520)

| 尺寸 | Figma 原图 | 实现截图 |
| --- | --- | --- |
| 1440 × 1000 | <a href="figma-channels-desktop.png"><img alt="渠道与密钥 设计 desktop" width="515" src="figma-channels-desktop.png"></a> | <a href="models-channels-desktop.png"><img alt="渠道与密钥 实测 desktop" width="515" src="models-channels-desktop.png"></a> |
| 390 × 844 | <a href="figma-channels-mobile.png"><img alt="渠道与密钥 设计 mobile" width="230" src="figma-channels-mobile.png"></a> | <a href="models-channels-mobile.png"><img alt="渠道与密钥 实测 mobile" width="230" src="models-channels-mobile.png"></a> |

### 更换图片密钥

[桌面画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-23263) · [手机画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-48538)

| 尺寸 | Figma 原图 | 实现截图 |
| --- | --- | --- |
| 1440 × 1000 | <a href="figma-key-desktop.png"><img alt="更换图片密钥 设计 desktop" width="515" src="figma-key-desktop.png"></a> | <a href="models-key-desktop.png"><img alt="更换图片密钥 实测 desktop" width="515" src="models-key-desktop.png"></a> |
| 390 × 844 | <a href="figma-key-mobile.png"><img alt="更换图片密钥 设计 mobile" width="230" src="figma-key-mobile.png"></a> | <a href="models-key-mobile.png"><img alt="更换图片密钥 实测 mobile" width="230" src="models-key-mobile.png"></a> |

### 功能配置

[桌面画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-23243) · [手机画板](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-48521)

| 尺寸 | Figma 原图 | 实现截图 |
| --- | --- | --- |
| 1440 × 1000 | <a href="figma-features-desktop.png"><img alt="功能配置 设计 desktop" width="515" src="figma-features-desktop.png"></a> | <a href="models-features-desktop.png"><img alt="功能配置 实测 desktop" width="515" src="models-features-desktop.png"></a> |
| 390 × 844 | <a href="figma-features-mobile.png"><img alt="功能配置 设计 mobile" width="230" src="figma-features-mobile.png"></a> | <a href="models-features-mobile.png"><img alt="功能配置 实测 mobile" width="230" src="models-features-mobile.png"></a> |

### 实时报价与确认

| 试生成确认 · 1440 × 1000 | 试生成确认 · 390 × 844 | 分镜报价 · 390 × 844 |
| --- | --- | --- |
| [![确认试生成桌面](models-quote-desktop.png)](models-quote-desktop.png) | [![确认试生成手机](models-quote-mobile.png)](models-quote-mobile.png) | [![分镜报价手机](models-pricing-mobile.png)](models-pricing-mobile.png) |

### 可复现的验收

按[本地命令](../../FF_API_MODEL_SETTINGS.md#本地验收)运行。浏览器使用真实站点登录、生产构建的 Next、Nest 和临时加密存储。覆盖未登录跳转、渠道切换、错误密钥、重新输入、目录过滤、报价到期刷新、缺报价禁用、¥1.50 调至 ¥1.75 后阻止旧确认、上游 503 清空目录、取消、测试后单独启用、刷新、专用与通用密钥出图及编剧配置隔离。浏览器脚本通过仅在测试进程注册的本地入口调用分镜服务，实际运行 FFmpeg 和 FFprobe。查看 CI 的 `admin-model-settings-evidence` 可核对完整截图及请求记录。

上游响应均为隔离模拟。未使用生产账号、生产数据库或真实付费服务。真实余额扣费、出图质量、线上作品端到端采用与生产反代等待时长须另行授权验收。
