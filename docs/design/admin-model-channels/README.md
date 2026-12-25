# 红果后台 · AI 大模型

2026-12-20 · [现有画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=262-23241) · [Figma 交互说明](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=263-61667) · [桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-23242&starting-point-node-id=262-23242) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=262-48520&starting-point-node-id=262-48520)

平台管理员先到 **渠道与密钥** 添加凭据、读取目录，再到 **功能配置** 选择各项功能使用的模型。检测连接、实际调用、启用配置分开处理，方便判断失败发生在哪一步。进入后台的旧链接仍可用。

第三个页签[调用额度](../writing-quota/README.md)独立管理编剧工作区的次数、并发和预警。限额跟随工作区，切换 FF API 和 DeepSeek 保留已用次数。下方旧截图记录渠道与功能配置的原始设计。

## 从图片 Key 到第一张分镜图

1. 打开 `/admin/ai-models`，默认选中 **FF API · 图片**。点「填入密钥」或「更换密钥」，在密码框输入生图 Key。也可选用已有的 **FF API · 通用**，已有密钥打开页面后按需获取目录和报价，也可点「刷新报价」。两个渠道独立保存，不自动借用其他密钥。
2. 点「检测连接」只读目录，成功后点「保存密钥」。更改输入须重新检测。只显示遮罩，保存结果不回传原文。目录为空、检测失败或报价缺失时查看对应提示。保存密钥不启用模型。
3. 在「功能配置 → 分镜生图」点击「生图设置」。从渠道测试弹窗的「去生图设置」进入时，会保留当前渠道和模型。选择「仅管理员试生成」，核对当前单价及单张费用上限，勾选费用提示后保存。保存不触发生图。
4. 点击「试生成」，确认可能收费后仅测试一张。测试通过后，平台管理员可将使用范围切换到「开放给创作者」。新模型仍需「保存并启用」绑定，已有有效绑定会恢复使用。更换密钥或模型需重新验证。结果未知时先核对调用记录。可随时切回「仅管理员试生成」或关闭新的 FF API 分镜生图请求。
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
- 平台管理员通过 `PUT /api/v1/admin/features/storyboard/settings` 修改使用范围和单张费用上限。只有站点登录有效的环境可以生效。无需手工配置旧的七项进程参数，首次保存前继续沿用历史配置。详见[使用范围与费用](../../FF_API_MODEL_SETTINGS.md#使用范围与费用)。不影响其他供应商、自动成片或看图。正式生成还需要原有的会员、作品权限、存储、FFmpeg、FFprobe 和可写临时目录。
- 上线不自动修改配置，不新增数据库迁移。切换前排空任务，备份数据库、同一时点的模型与功能配置、用量文件、服务指向及运行参数。第一次保存生图设置会在加密配置中增加字段，回退到 #207 前先核对新写入的设置和任务，不能直接覆盖线上文件。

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

### 分镜生图设置

沿用功能配置和渠道测试窗口的布局、按钮、色彩和表单组件。屏幕截图来自本地隔离环境，示例报价 ¥1.50/张，示例上限 ¥2.00。费用上限低于报价时，界面解释拦截原因，服务端在测试和每张生成前重新核对。关闭时可在没有报价的情况下保存，重新开放需再次确认费用。并发更新要求重新读取。

| 操作 | 1440 × 1000 | 390 × 844 |
| --- | --- | --- |
| 从测试窗口进入设置 | [![测试窗口](models-frame-blocked-desktop.png)](models-frame-blocked-desktop.png) | [![手机测试窗口](models-frame-blocked-mobile.png)](models-frame-blocked-mobile.png) |
| 设置使用范围及费用上限 | [![生图设置](models-frame-settings-desktop.png)](models-frame-settings-desktop.png) | [![手机生图设置](models-frame-settings-mobile.png)](models-frame-settings-mobile.png) |

### 试生成结果与断线恢复

沿用原测试弹窗。测试进行中可关闭，重新打开可查看进度。仅在 FF API 明确返回未扣费的上游失败时提示未扣费。回执不明时提供「查询原结果」，只读取红果保存的测试状态。另设「核对 FF API 扣费」，仅查询对应草稿的原单。已扣费显示实际金额，未扣费显示可核实的原因。处理中或证据不足时提醒不要重复提交。扣费结果不能代替验图或直接启用模型。可用的请求号和北京时间方便核对。核实前拦截再次试生成，核实后仍需单独确认费用。[查看核对规则](../../FF_API_MODEL_SETTINGS.md#查询原测试结果)。

| 模拟场景 | 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- | --- |
| 上游明确超时 | [![桌面回执](models-probe-timeout-desktop.png)](models-probe-timeout-desktop.png) | [![手机回执](models-probe-timeout-mobile.png)](models-probe-timeout-mobile.png) |
| 网关 502 无法核实 | [![桌面查询](models-probe-unknown-desktop.png)](models-probe-unknown-desktop.png) | [![手机查询](models-probe-unknown-mobile.png)](models-probe-unknown-mobile.png) |
| 核对原单，模拟上游限流且未扣费 | [![桌面核账](models-probe-receipt-desktop.png)](models-probe-receipt-desktop.png) | [![手机核账](models-probe-receipt-mobile.png)](models-probe-receipt-mobile.png) |

浏览器验收还会模拟首次响应丢失，检查找回成功结果、关闭重开和只读查询时的生图请求次数。上图使用本地模拟数据，未调取生产记录。

### 实时报价与确认

| 试生成确认 · 1440 × 1000 | 试生成确认 · 390 × 844 | 分镜报价 · 390 × 844 |
| --- | --- | --- |
| [![确认试生成桌面](models-quote-desktop.png)](models-quote-desktop.png) | [![确认试生成手机](models-quote-mobile.png)](models-quote-mobile.png) | [![分镜报价手机](models-pricing-mobile.png)](models-pricing-mobile.png) |

### 可复现的验收

按[本地命令](../../FF_API_MODEL_SETTINGS.md#本地验收)运行。浏览器使用真实站点登录、生产构建的 Next、Nest 和临时加密存储。从未设置旧生图参数的环境开始，覆盖停用后的设置入口、保存不扣费、刷新保留、仅试生成、开放、降额、再次停用和未登录跳转、渠道切换、错误密钥、重新输入、目录过滤、报价到期刷新、缺报价禁用、¥1.50 调至 ¥1.75 后阻止旧确认、上游 503 清空目录、取消、测试后单独启用、刷新、专用与通用密钥出图及编剧配置隔离。浏览器脚本通过仅在测试进程注册的本地入口调用分镜服务，实际运行 FFmpeg 和 FFprobe。查看 CI 的 `admin-model-settings-evidence` 可核对完整截图及请求记录。

上游响应均为隔离模拟。未使用生产账号、生产数据库或真实付费服务。真实余额扣费、出图质量、线上作品端到端采用与生产反代等待时长须另行授权验收。
