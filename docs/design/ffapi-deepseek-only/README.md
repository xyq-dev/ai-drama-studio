> 本页保留 2026-12-16 编剧渠道调整记录。当前密钥入口、配音和分镜生图范围以[后台 AI 大模型](../admin-model-channels/README.md)为准。

# 红果创作 · FF API 和 DeepSeek

[百炼配音后台](../bailian-voice-admin/README.md)单独管理语音凭据和启停。下文的两项接入仅指编剧。

2026-12-16。进入「AI 大模型 → 渠道与密钥」管理两项接入，在「功能配置 → 编剧」选择渠道和模型。保存密钥不会提交模型调用。验证草稿可能计费，验证通过后仍需单独确认启用。旧供应商链接和原媒体密钥页返回渠道列表。

## 哪些功能可用

| 功能 | 当前行为 |
| --- | --- |
| 首页自动创作 | 使用后台已启用的 DeepSeek 或 FF API 模型。任务固定渠道、原始模型 ID 和对应凭据。模型不可用或迁移缺失时不发送。 |
| 按剧名一键创作 | 可用 DeepSeek 或 FF API。FF API 从同步的目录选择模型，保留模型原名。 |
| 系列编剧、剧本候选和拆解 | 沿用各入口原有的 DeepSeek 配置和权限。 |
| 分镜、配音与视频 | 新建自动创作采用自行上传分镜。暂停正式生图、旧语音渠道、视频、音乐及自动成片。配音工作台单独接入[百炼](../../BAILIAN_SPEECH.md)。保留已有素材、上传、模拟和原有本地处理能力。 |
| 历史任务 | 保留原渠道标识、下载及已有记录。停用渠道不能重新发起调用、恢复付费执行、重新验证或回滚启用。 |

管理员配置与验收命令见[操作说明](../../FF_API_MODEL_SETTINGS.md)。FF API 目录中的模型名来自转发服务，出现第三方模型名仍只通过 FF API 调用。首页编剧支持选题材，见[创作入口](../film-auto/README.md)。本次不改变媒体能力和计费方式。

## 桌面与手机验收

复用[后台设计图层](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=99-1920)、[桌面交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-3273&starting-point-node-id=103-3273)和[手机交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=99%3A1920&node-id=103-12500&starting-point-node-id=103-12500)。沿用[原列表和卡片](../admin-simplify/README.md)的间距、颜色、图标和抽屉，移除多余的行和配置区，无新画板。本轮使用[统一规范 913eca1](https://github.com/xyq-dev/project-playbook/tree/913eca13dcd7104e33b82ae71b1decdde699e1dc)。

下图来自隔离 Chromium。后台视口为 1440×1000 和 390×844，创作页为 1440×900 和 390×844，长页面保留全高。后台模拟启用 FF API 的状态，创作页使用独立 DeepSeek 测试配置。

| 页面 | 桌面 | 手机 |
| --- | --- | --- |
| 渠道与密钥 | [![桌面渠道列表](ff-desktop-channels.png)](ff-desktop-channels.png) | [![手机渠道列表](ff-mobile-channels.png)](ff-mobile-channels.png) |
| 功能配置 | [![桌面功能配置](ff-desktop.png)](ff-desktop.png) | [![手机功能配置](ff-mobile.png)](ff-mobile.png) |
| FF API 接入 | [![桌面接入设置](ff-desktop-settings.png)](ff-desktop-settings.png) | [![手机接入设置](ff-mobile-settings.png)](ff-mobile-settings.png) |
| 自动创作 | [![桌面自动创作](01-auto-start-1440.png)](01-auto-start-1440.png) | [![手机自动创作](01-auto-start-390.png)](01-auto-start-390.png) |
| 按剧名编剧 | [![桌面按剧名编剧](01-start-desktop.png)](01-start-desktop.png) | [![手机按剧名编剧](01-start-390.png)](01-start-390.png) |

后台测试覆盖登录、旧入口跳转、拒绝旧接口、模拟同步、保存草稿、费用确认、显式启用、密钥遮蔽和退出。对照同尺寸原版截图，检查内容缩减、状态、操作可见性和横向溢出。所有模型传输使用替身，未验证线上密钥、真实费用或生成质量。

## 上线和回退

无需数据库迁移。保留已应用的迁移及加密文件，别按[百炼历史说明](../bailian-model-studio/README.md)重复操作。切换前在受限目录备份配置，确认队列、等待回执和外部执行中的旧任务已清空，有未决记录时先停止发布。共享包、API、Worker 与 Web 必须同步更新，避免旧进程继续提交或轮询。切换后只读核验。异常时保持暂停接单，按原版本回退应用并确认不会恢复旧渠道调用，不覆盖数据或密钥。
