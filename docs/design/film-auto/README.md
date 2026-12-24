# 自动生成单集短剧与生成进度

## 2026-12-25 红果 AI 智能编剧 2.0

[设计源文件、交互原型和双端验收对照](SCREENWRITER_V2.md) · [单集创作入口与恢复](../../FILM_AUTO_EPISODE.md) · [自动修订、复审和预算规则](../../AI_AUTO_CREATION.md)

本版增加细分题材、节奏和结局选项，独立编剧默认开启剧情检查与自动修订。可直接在分场剧本内查看依据、改稿、复审和导出。下列旧版本仅供追溯。

## 原版设计依据

2026-12-18。按 [统一 UI 设计库](https://github.com/xyq-dev/project-playbook/tree/2470d64bcbc4d1d637ecac7a1747d74b82777616) 固定版本、[项目 UI 规范](../../UI_SYSTEM.md) 和下列已确认的 Figma 画板实现。使用现有 CreatorShell、红果主题变量、账号与任务客户端。

## 2026-12-24 首页剧本类型与 FF API 编剧

沿用下表两个已确认的入口布局、红果主题和既有 Figma 节点。核对[统一 UI 设计库](https://github.com/xyq-dev/project-playbook/tree/ce622a070d2c912ff5ecc80a3d9c826eacae667e)，未找到该项目专属设计页，按本地 [UI 规范](../../UI_SYSTEM.md)及原入口实现局部调整。未新建 Figma 画板。

| 1440 × 960 · 悬疑 | 390 × 844 · 情感 |
| --- | --- |
| [![电脑端悬疑示例](genre-1440.webp)](genre-1440.webp) | [![手机端情感示例](genre-390.webp)](genre-390.webp) |

「剧本类型」放在灵感框前，电脑一行，手机两行。默认 AI 自选。「更多」可选其他类型或输入自定义值。原稿模式隐藏该项。「给我灵感」只填入示例，切换题材不会改写已有灵感。生成按钮保留调用上限与费用提示，提交后进入原作品页。详见[生成及恢复规则](../../FILM_AUTO_EPISODE.md)。

新截图来自 Chromium 的首页组件与模拟 HTTP 响应，模型名仅为测试数据。检查了 320、390、768、921、1024、1280 和 1440 像素宽度的选中状态、刷新恢复与请求参数。示例海报仍为原作品《雨停之前》。未连接生产服务、实机或付费模型。

## 设计与浏览器对照

下表按节点原尺寸导出 WebP，点击图片查看大图。桌面为 1440 × 960，手机为 390 × 844。

| 页面与可编辑设计 | Figma | Chromium 组件截图 |
| --- | --- | --- |
| [入口 · 电脑](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=221-4414) | [![入口电脑设计](start-desktop-figma.webp)](start-desktop-figma.webp) | [![入口电脑实现](start-desktop.webp)](start-desktop.webp) |
| [进度 · 电脑](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=222-4521) | [![进度电脑设计](progress-desktop-figma.webp)](progress-desktop-figma.webp) | [![进度电脑实现](progress-desktop.webp)](progress-desktop.webp) |
| [入口 · 手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=221-4598) | [![入口手机设计](start-mobile-figma.webp)](start-mobile-figma.webp) | [![入口手机实现](start-mobile.webp)](start-mobile.webp) |
| [进度 · 手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=222-4698) | [![进度手机设计](progress-mobile-figma.webp)](progress-mobile-figma.webp) | [![进度手机实现](progress-mobile.webp)](progress-mobile.webp) |

原型入口为 [电脑](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=221-4414) 和 [手机](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=221-4598)，未复核 Figma 原型连线。示例素材在 `apps/web/public/design/auto-film/`。正式进度页仅使用当前任务同版本的分镜，未生成时展示空状态。

## 交互与恢复

- 首页和 `/create` 在加载中、编剧可用、部分媒体可用、完整成片和服务异常时均使用同一新版入口。历史作品和任务可继续读取。单集固定竖屏 9:16，可选 60 秒或 90 秒。可留空、写想法，或切换原稿模式粘贴或导入 UTF-8 文本。使用原稿前需要确认使用权。
- 只可编剧时，页面列出剧本、角色、文字分镜、提示词。只有点击写明按次授权、费用未知和上限的按钮后才可提交，草稿中的金额上限会阻止按次提交。结果页可复制提示词、导出文本包，媒体服务就绪后带入本集编剧稿继续。详见[功能说明](../../FILM_AUTO_EPISODE.md)。
- 自动制作可用时，点击「AI 自动生成」会先提交完整设置预检。未取得明确通过回执时不会新建作品。费用上限和调用次数在按钮旁可见，禁止未定价调用。预检通过后使用两组独立的幂等键创建作品和启动任务。回执丢失时保存原请求，只在明确点击重试后重发。
- 「我的作品」沿用 `/projects/{projectId}/film` 读取最新任务。带 run 参数的地址直接恢复该任务。进度来自服务端已完成阶段、有效分镜及采用的配音。对已暂停任务可单独提高上限，再手动继续。无法核实原调用时阻止重复生成。
- 成片就绪后自动切换工作台。制作中可提前查看已有内容，在待处理状态检查候选并返回进度。

## 编剧模式验收

沿用上表两个入口节点的布局。原设计展示完整制作，编剧模式只列出可以产出的四项文字成果，并标明可用模型与按次授权。文本包沿用现有作品页组件。下图为 2026-12-18 的 Next.js 页面，使用 Chromium 158、模拟 HTTP 接口和测试剧本。

| 场景 | 桌面 1440 × 960 | 手机 390 × 844 |
| --- | --- | --- |
| 空白一键创作 | [桌面入口](writing-desktop.webp) | [手机入口](writing-mobile.webp) |
| 逐镜提示词 | [桌面文本包](plan-desktop.webp) | [手机文本包](plan-mobile.webp) |

测试覆盖首页与旧书签、留空原创、刷新保留灵感、停止入口、下载和 320 像素宽的页面溢出检查。未连接生产环境或真实付费模型。

## 原版验收情况

- 用 esbuild 打包实际 React 组件、客户端和样式，在 Playwright 驱动的 Chromium 92 中挂载。隔离的测试入口补充浏览器兼容方法，通过拦截请求提供测试数据。截图覆盖空白入口及已完成四步、配音 8/12 句的状态。另在 320 像素宽检查两页，均无横向页面滚动。
- 对照后修复了旧版 Chromium 海报文字位置与手机操作按钮换行。保留了必要差异。预算显示实际金额与次数，进度页增加进入工作台的按钮。示例仅有两张设计图，入口写作「示例分镜」，不提供虚构的视频播放。账号沿用项目菜单，画幅固定，缩略图使用重复测试素材，字体、图标和间距存在细微差异。
- 本阶段运行了入口、旧编剧、制作工作台及客户端四组 Vitest 测试，共 87 项通过。Next 路由类型生成、TypeScript、涉及源码的 ESLint 通过。此处截图来自隔离组件，未验证生产环境、付费模型、真实手机与完整辅助功能合规性。
