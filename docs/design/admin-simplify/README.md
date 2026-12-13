# 红果后台 · 入口整理

后台默认显示「AI 大模型、作品管理、生成任务、调用记录、用户与权限、会员管理」。从[更多管理](readiness/menu-390.png)打开素材库、操作日志和对象存储。保留旧地址、访问权限和数据。

## 首页自动创作

「AI 大模型 → 功能配置」顶部显示首页实际使用的服务状态。管理员展开「查看开启方法」可看缺少的配置，运维按[服务端步骤](../../AI_AUTO_CREATION.md#9-配置)处理后点「重新检查」。下方「编剧」配置用于 AI 一键创作，两处可以使用不同模型。未开放的视频配置已移除。渠道目录保留已配置的旧渠道，隐藏没有绑定能力且没有模型和密钥的空渠道。

以下是本地生产构建截图，使用模拟登录和接口数据，仅演示状态变化。「配置就绪」指本地配置检查通过，未向模型发出请求。沿用下方 Figma 组件和[创作中心](../creator-ui/README.md)设计，本轮未修改原稿。[本轮设计规范版本](https://github.com/xyq-dev/project-playbook/tree/99293c98d675882a2eb4863afcb9e87bfd818c69)

| 页面 | 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- | --- |
| 管理员查看缺项 | <a href="readiness/admin-off-1440.png"><img alt="管理员查看缺项 1440" src="readiness/admin-off-1440.png" width="500"></a> | <a href="readiness/admin-off-390.png"><img alt="管理员查看缺项 390" src="readiness/admin-off-390.png" width="160"></a> |
| 管理员重新检查 | <a href="readiness/admin-ready-1440.png"><img alt="管理员重新检查 1440" src="readiness/admin-ready-1440.png" width="500"></a> | <a href="readiness/admin-ready-390.png"><img alt="管理员重新检查 390" src="readiness/admin-ready-390.png" width="160"></a> |
| 创作者保留输入 | <a href="readiness/home-off-1440.png"><img alt="创作者保留输入 1440" src="readiness/home-off-1440.png" width="500"></a> | <a href="readiness/home-off-390.png"><img alt="创作者保留输入 390" src="readiness/home-off-390.png" width="160"></a> |

在 320、390、768、1024、1440 像素宽度用 Chromium 检查了关闭、读取失败、恢复、切换菜单和打开编剧配置。创作者选择「悬疑推理」并输入想法后重新检查，输入与选择保留，恢复后可手动开始。检查期间只有读取请求。另测 390 × 600 的菜单滚动和底部账户区。未验证生产环境、真实付费调用和手机真机。

## 入口对照

| 要做的事 | 现在从哪里进入 | 操作结果 |
| --- | --- | --- |
| 接入 FF API | AI 大模型 → 渠道与密钥 → FF API → 接入设置 | 首次添加密钥，已有密钥时可管理。单独点「同步模型」才会请求目录。 |
| 切换编剧模型 | AI 大模型 → 功能配置 → 编剧 → 配置 | 也可从 FF API 目录点「用于编剧」，带入模型并打开同一抽屉。保存草稿不会替换已生效配置。验证可能计费，确认启用后仅新任务使用新配置。 |
| 核对生图和配音 | AI 大模型 → 功能配置 | 直接看生效渠道和状态。下方可展开创作助手技能。 |
| 创建创作者 | 用户与权限 → 创作者 | 只填登录账号、密码和确认密码。账号时间取自更新时间。 |
| 邀请同事 | 用户与权限 → 管理员 → 邀请管理员 | 需要时展开表单。超级管理员邀请保留身份校验。岗位权限和登录安全仍在管理员页。 |
| 查谁改了设置 | 更多管理 → 操作日志 | 统一按操作者、时间和关键词查记录。供应商用量仍在「调用记录」。 |
| 从作品管理退出 | 桌面右上角「账户」，手机菜单底部 | 同一屏只保留一组返回创作中心和退出操作。 |

两个标签沿用各自的网址，`/admin/features` 打开功能配置，`/admin/ai-models` 打开渠道与密钥。旧链接 `/admin/models` 和 `/admin/media-keys` 继续分别跳转至编剧与生图。渠道目录只在正文列出供应商，进入详情后可从侧栏切换供应商。自动创作预检接口增加可选的管理员缺项列表，权限和数据表不变。

## 上一版页面存档

旧导航和视频占位行仅供对照，最新布局见上方「首页自动创作」。

下图均为本地生产构建的浏览器截图，使用演示数据。FF API 的模型目录和验证来自本地模拟响应，账号列表使用模拟账号。FF API 接入页分别展示桌面待同步、手机已同步。点击缩略图查看原图。

| 页面 | 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- | --- |
| 功能配置 | <a href="features-desktop.png"><img alt="功能配置 desktop" src="features-desktop.png" width="500"></a> | <a href="features-mobile.png"><img alt="功能配置 mobile" src="features-mobile.png" width="160"></a> |
| 渠道与密钥 | <a href="channels-desktop.png"><img alt="渠道与密钥 desktop" src="channels-desktop.png" width="500"></a> | <a href="channels-mobile.png"><img alt="渠道与密钥 mobile" src="channels-mobile.png" width="160"></a> |
| FF API 接入 | <a href="settings-desktop.png"><img alt="FF API 接入 desktop" src="settings-desktop.png" width="500"></a> | <a href="settings-mobile.png"><img alt="FF API 接入 mobile" src="settings-mobile.png" width="160"></a> |
| 创作者 | <a href="creators-desktop.png"><img alt="创作者 desktop" src="creators-desktop.png" width="500"></a> | <a href="creators-mobile.png"><img alt="创作者 mobile" src="creators-mobile.png" width="160"></a> |
| 创建创作者账号 | <a href="create-desktop.png"><img alt="创建创作者账号 desktop" src="create-desktop.png" width="500"></a> | <a href="create-mobile.png"><img alt="创建创作者账号 mobile" src="create-mobile.png" width="160"></a> |
| 管理员 | <a href="staff-desktop.png"><img alt="管理员 desktop" src="staff-desktop.png" width="500"></a> | <a href="staff-mobile.png"><img alt="管理员 mobile" src="staff-mobile.png" width="160"></a> |
| 展开邀请 | <a href="invite-desktop.png"><img alt="展开邀请 desktop" src="invite-desktop.png" width="500"></a> | <a href="invite-mobile.png"><img alt="展开邀请 mobile" src="invite-mobile.png" width="160"></a> |

## 设计与核验

- 沿用[后台原桌面稿](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=103-3273)和[原手机稿](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=103-12500)的侧栏、图标、表格和状态样式。原稿保留旧版 FF API 大卡片。本次合并两个侧栏入口，将卡片移至渠道详情，计费提示移至对应抽屉，未修改原 Figma 文件。
- 对照[原管理员页](../../reviews/admin-users-membership-2026-11-23/admin-staff-desktop-1440.png)，两类账号共用一个标题，移除重复的管理日志。手机另测 320 像素宽度下的列表和两个表单。
- [设计规范固定版本](https://github.com/xyq-dev/project-playbook/tree/0f027073dd6269850afdbfec7f0238ed8e3e6ee7) · [FF API 操作与验收步骤](../../FF_API_MODEL_SETTINGS.md)
- 在 1440、390、320 像素下实测从旧媒体链接进入生图、切换两个标签、刷新和打开导航。切换与刷新均未写入后台配置。390 × 600 的短屏菜单可滚动到底部。
- 使用临时加密存储验证登录、保存、同步、带入编剧、取消付费验证、确认验证、启用及刷新。未连接生产数据库，未调用真实供应商，未做手机真机测试。
