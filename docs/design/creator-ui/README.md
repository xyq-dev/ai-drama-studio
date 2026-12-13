# 红果创作端 · 用户页面与交互

[可编辑主画布](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=150-1533) · [组件与题材插图](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=150-1534) · [桌面演示](https://www.figma.com/proto/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?page-id=120-503&node-id=155-1704&starting-point-node-id=155-1704&scaling=scale-down) · [手机演示](https://www.figma.com/proto/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?page-id=120-503&node-id=155-1871&starting-point-node-id=155-1871&scaling=scale-down)

[首页自动创作状态与本轮桌面、手机截图](../admin-simplify/README.md#首页自动创作)

创作中心负责开始新作品。「我的作品」负责找回、编辑和管理已有作品。两个入口在桌面侧栏并列，手机从左上角菜单切换。要直接进入已经确认过的故事与单集工作台，在作品列表点「高级编辑」。登录后的默认落点仍按站内返回地址和原有规则决定。

本页所有画面均为演示，采用隔离数据库里的测试作品、测试账号和模型替身。图中价格、连接状态、余额和审核状态均不代表线上配置。没有向供应商提交素材或发起付费任务。

## 创作首页 · 单一入口

以下为新版 Web 生产构建的本地截图，使用模拟账号、模型选项和接口回执。点击可查看原图。截图中的次数取决于当前集数与修改设置。

| 状态 | 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- | --- |
| AI 自主选题 | [![桌面默认](auto-home/home-1440.png)](auto-home/home-1440.png) | [![手机默认](auto-home/home-390.png)](auto-home/home-390.png) |
| 悬疑推理 · 2 集 | [![桌面选择题材](auto-home/selected-1440.png)](auto-home/selected-1440.png) | [![手机选择题材](auto-home/selected-390.png)](auto-home/selected-390.png) |

[宽屏 2048 × 1011 原图](auto-home/home-2048.png) 中，表单左右各留 36px。手机 390 × 844 的开始按钮高 50px，首屏可见。创作首页使用工作区宽度，其他页面保留原宽度。

- `/` 和 `/create` 只挂载「AI 自动创作」。不选题材、不填想法即可按默认集数和时长开始。点选题材后可再次点击取消。选题和改设置不会启动任务。
- 「高级设置」管理作品名、创作限制、资料、模型与分镜选项。预计调用次数、上限、费用提示在按钮旁，展开「查看用量明细」可核对模型和预算。
- 「开始创作」沿用会员预检、幂等重试和原有跳转。AI 负责选题、故事、分集剧本和机器检查。人工审核、付费出图确认和发布权限保持原规则。
- 旧书签仍有效。`#series-start`、`#title-start`、`#script-import`、`#manual-start` 只打开对应工具，`#inspiration` 定位到手动构思的灵感区。
- 复用本项目 Studio 配色、页面外框和题材图片。参考 [project-playbook 0f02707](https://github.com/xyq-dev/project-playbook/tree/0f027073dd6269850afdbfec7f0238ed8e3e6ee7)。该版本的公共项目目录未登记红果设计。下方原版 Figma 与旧版创作中心截图保留为历史对照，本次没有更新 Figma。

## 原版看图与核验

先选同一页面、角色和数据状态，再对照浏览器截图。桌面视口 1440 × 1000，手机视口 390 × 844。点击缩略图打开原图。Figma 和浏览器的字体栅格、图标和换行会有细微差别。完整创建表单见 [桌面长页](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=152-1533) 和 [手机长页](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=154-1533)。

| 页面 | 桌面 | 手机 |
| --- | --- | --- |
| 创作中心 · Figma | [![创作中心 1440](figma/center-1440.png)](figma/center-1440.png) | [![创作中心 390](figma/center-390.png)](figma/center-390.png) |
| 创作中心 · 浏览器 | [![创作中心 1440](browser/center-1440.png)](browser/center-1440.png) | [![创作中心 390](browser/center-390.png)](browser/center-390.png) |
| 我的作品 · Figma | [![我的作品 1440](figma/works-1440.png)](figma/works-1440.png) | [![我的作品 390](figma/works-390.png)](figma/works-390.png) |
| 我的作品 · 浏览器 | [![我的作品 1440](browser/works-1440.png)](browser/works-1440.png) | [![我的作品 390](browser/works-390.png)](browser/works-390.png) |
| 我的作品 · 空列表 · 浏览器 | [![我的作品 · 空列表 1440](browser/empty-1440.png)](browser/empty-1440.png) | [![我的作品 · 空列表 390](browser/empty-390.png)](browser/empty-390.png) |
| 新手模式 · 浏览器 | [![新手模式 1440](browser/guided-1440.png)](browser/guided-1440.png) | [![新手模式 390](browser/guided-390.png)](browser/guided-390.png) |
| 第 2 集剧本 · 浏览器 | [![第 2 集剧本 1440](browser/episode-1440.png)](browser/episode-1440.png) | [![第 2 集剧本 390](browser/episode-390.png)](browser/episode-390.png) |
| AI 自动创作 · 机器检查通过 · 浏览器 | [![AI 自动创作 · 机器检查通过 1440](browser/auto-done-1440.png)](browser/auto-done-1440.png) | [![AI 自动创作 · 机器检查通过 390](browser/auto-done-390.png)](browser/auto-done-390.png) |
| 用量计划 · 浏览器 | [![用量计划 1440](browser/account-1440.png)](browser/account-1440.png) | [![用量计划 390](browser/account-390.png)](browser/account-390.png) |

## 原版交互与组件

- 创作中心的五个入口使用页内定位。桌面使用全称，手机显示「自动、系列、标题、导入、手写」。切换时不提交表单。直接访问 `/create#script-import` 会展开导入区。再次选择同一题材可取消，选择结果与高级设置同步。
- 演示从「创作中心」开始。可点「悬疑推理」查看选中态，或打开其他创作方式。从「我的作品」点「开始创作」返回表单。点《末班车暗号》的「高级编辑」进入已有作品。手机点左上角菜单找「我的作品」。原型只演示页面跳转和选中态，输入、保存、计费与审核由真实产品负责。
- 包含桌面和手机各 27 个视图，另有一个手机导航抽屉。共用网址、查询参数、无任务和已完成状态按下表归类。表单各分段可独立查看。故事与单集的详细保存、送审、冲突演示沿用[既有工作台](../project-workbench-v1/README.md)，保留原组件与起点。
- 色彩、间距和圆角沿用 [Studio 变量](../../../apps/web/src/app/globals.css)，[导航图标](../../../apps/web/public/design/tailadmin-v2)继续复用。六张原创题材插图打包为一张 [960 × 640 WebP](../../../apps/web/public/design/genre-stills.webp)，按三列两行取图，文字和选中标记独立渲染。标签、封面、标题和流程指引均可编辑。
- 用量计划先展示时间、状态、金额，可展开原始记录。价格未定时不显示为 0，读取失败时提示重试。会员与后台权限保持现有控制。

| 序号 | 视图 | 1440 | 390 |
| --- | --- | --- | --- |
| 1 | 创作中心 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-1704) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-1871) |
| 2 | 题材 · 悬疑推理 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-1927) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-2096) |
| 3 | 我的作品 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-2154) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-2459) |
| 4 | 我的作品 · 空白 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-2589) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=155-2701) |
| 5 | 系列编剧 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-1651) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-1770) |
| 6 | 标题创作 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-1815) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-1930) |
| 7 | 导入剧本 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-1973) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2070) |
| 8 | 手动构思 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2100) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2282) |
| 9 | 新手模式 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2322) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2472) |
| 10 | 高级编辑 · 故事 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2554) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2737) |
| 11 | 高级编辑 · 第 2 集 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-2811) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3038) |
| 12 | 故事方向 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3110) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3290) |
| 13 | 剧本工作台 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3397) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3566) |
| 14 | 剧本工作台 · 分集 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3633) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3802) |
| 15 | 自动制作 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-3869) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4003) |
| 16 | 自动创作 · 已完成 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4070) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4185) |
| 17 | 自动创作 · 无记录 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4246) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4309) |
| 18 | 标题创作 · 无记录 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4323) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4391) |
| 19 | 系列编剧 · 无记录 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4411) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4474) |
| 20 | 回收站 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4488) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4565) |
| 21 | 用量计划 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4591) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4668) |
| 22 | 我的会员 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4697) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4793) |
| 23 | 登录 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4842) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4864) |
| 24 | 注册 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4885) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4896) |
| 25 | 创作指南 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-4907) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5003) |
| 26 | 界面示例 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5034) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5142) |
| 27 | 服务状态 | [桌面](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5182) | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5282) |
| 28 | 手机导航 | — | [手机](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d/Hongguo?node-id=156-5325) |

## 入口和状态对照

按实际网址和登录角色对照设计。直接打开 `/` 进入创作中心，从「我的作品」点「开始创作」则进入 `/create`。两个网址共用同一套创建表单。已有作品在 `/studio` 里查找。

| 页面 | 地址 | 操作与状态 |
| --- | --- | --- |
| 创作中心、开始创作 | `/`、`/create` | AI 自动创作、系列编剧、AI 一键创作、导入剧本、手动构思各有自己的提交动作。手动构思点「确认创建作品」后才创建，成功后进入新手模式。 |
| 故事方向 | `/categories` → `/create?direction=1#inspiration` | 旧书签定位到选方向区域。选择方向可填入想法，仍可修改。 |
| 我的作品 | `/studio` | 首次无作品时可开始创作，筛选无结果可回到全部作品。读取失败提供重试。点击「继续创作」进入新手模式，有剧本时「查看剧本」按作品来源进入自动创作的分集区或独立剧本工作台。 |
| 回收站 | `/studio/trash` | 可恢复作品或单集稿件。恢复作品后回列表继续创作，恢复稿件后到版本记录查看，定稿需另行确认。 |

### 已有作品

下表的 `P` 代表 `/projects/{作品 ID}`。用普通创作者账号打开自己有权访问的作品。管理员打开这类网址会转到管理端的作品审阅页。

| 页面 | 地址 | 操作与状态 |
| --- | --- | --- |
| 新手模式 | `P/create` | 按进度进入待完成的步骤。普通作品依次为定故事、看剧本、定人物、试一段、出成片。系列作品只开放文本步骤。可转到「高级编辑」。 |
| 高级编辑 | `P`、`P?focus=script&episode=2` | 默认打开故事，目录可选集。单集修改保存后，再提交该版本审核。遇到版本冲突时保留本机稿，先核对差异。手机点定位栏打开目录。 |
| 高级编辑的其他视图 | `P?focus=…` | 角色和场地使用 `character`、`location`。场景、分镜和多镜编排分别使用 `scene`、`shot`、`episode-compose`，按需带上集号、场景 ID 和镜头 ID。 |
| 独立剧本工作台 | `P/script` | 导入原文先进入当前标签页的第 1 集草稿。确认设定与大纲后可逐集保存、提交审稿，再确认定稿。查看分集用 `?view=episodes`。 |
| AI 自动创作 | `P/auto` | 查看进度、分集正文及质量检查。按任务结果提供修改、继续或下载。可转到自动制作工作台。 |
| AI 一键创作 | `P/writing` | 查看题名创作任务。无记录时可回到开始页或手动创作，剧本写入后可进对应单集编辑。 |
| 系列编剧 | `P/series` | 核对预算和授权，查看全剧规划、分批进度和剧集。交付包就绪后可下载，作品工作台负责审核。 |
| 自动制作 | `P/film` | `view` 依次支持 `flow` 创作流程、`script` 剧本、`shots` 分镜与提示词、`videos` 视频回传、`delivery` 成片预览。没有制作任务时仅能进入流程页。上传后需等待校验，制作资格及可用操作以服务端为准。 |

### 账号、帮助与权限

| 页面 | 地址 | 操作与状态 |
| --- | --- | --- |
| 登录、注册 | `/login`、`/register` | 开启站点登录时，未登录访问受保护页面会跳到登录页。登录成功返回安全的站内地址，缺省为 `/studio`。公开注册关闭时提示使用已有账号或联系管理员。 |
| 用量计划、我的会员 | `/account`、`/account/membership` | 分别查看计划与账本、会员状态与额度。单价未配置显示「尚未计价」，会员由管理员开通。 |
| 创作指南、界面示例、服务状态 | `/help`、`/preview`、`/status` | 指南可跳到示例或服务状态。示例展示样例内容，点「开始自己的作品」前往创建页。服务状态展示实际连接检查结果。 |

普通创作者启动 AI 自动创作、系列编剧或 AI 一键创作前会核对写作资格。未开通、已停用、过期、套餐未包含编剧、额度耗尽或核对失败时，页面提示原因并阻止启动。预检本身不扣额度。

`/activate` 用于管理员邀请。`/settings` 转到运维专用的 `/settings/storage`，开启站点登录后普通创作者访问存储设置会回到 `/studio`。

相关交互细节见[故事与单集](../project-workbench-v1/README.md)、[独立编剧](../script-workbench-v1.md)和[自动制作](../yangzi-studio-v1.md)。路由及访问规则见 [App Router](../../../apps/web/src/app) 和 [页面访问控制](../../../apps/web/src/proxy.ts)。

## 对照依据与验证范围

- 产品基线为 `xyq-dev/ai-drama-studio` 的 `3bdea8a792d1a51e7ac6779d2f6b8690f5bcc42c`。本轮设计与开发统一参考 [project-playbook @ 0f02707](https://github.com/xyq-dev/project-playbook/tree/0f027073dd6269850afdbfec7f0238ed8e3e6ee7) 中的 AGENTS、DESIGN、上游版本锁和 UI 验收清单。该版本没有红果单独目录，沿用本仓库的 Studio 组件。
- 生产构建在隔离的 Web、API、PostgreSQL、Redis 环境中核对桌面与手机共 55 个入口及页面状态，另测 2 个自动创作完成态。验证创作方式切换、刷新定位、导入、题材、草稿保留、确认按钮归属、用量读取失败和作品列表。无整页横向溢出。桌面和手机的创作中心与我的作品附 Figma 导出和实测截图。
- 手机采用浏览器模拟视口。真实手机软键盘、安全区、线上服务及付费生成未验证。原型连线可通过节点检查，验收产品以浏览器操作为准。运营设置、受限管理页面、未开放的制作流程不在本次改动范围。
