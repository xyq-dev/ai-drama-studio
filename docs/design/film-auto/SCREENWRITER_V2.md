# 红果 AI 智能编剧 2.0

2026-12-25 · 自动创作与分场审稿 · [项目界面规范](../../UI_SYSTEM.md) · [统一 UI 设计库本次版本](https://github.com/xyq-dev/project-playbook/tree/ffb86a9f6fe2433cc214f432d1200f990654cbbd)

创作者选定题材、节奏与结局后提交想法。新创作默认开启自动修订和复审。进入剧本页后，可以对照原文查看问题和修改建议，保留原稿，或选用建议并复审。示例采用《雨夜来信》、60 秒、心理悬疑和第 3 场「厂车后排」。

## 设计和对照

| 确认稿 · 自动创作 | 确认稿 · 剧情检查 |
| --- | --- |
| [![自动创作确认稿](v2-start-approved.webp)](v2-start-approved.webp) | [![剧情检查确认稿](v2-review-approved.webp)](v2-review-approved.webp) |

点击左列进入原项目的可编辑 Figma 画板，点击截图查看原尺寸。手机画板按 390 × 844 视口纵向滚动，入口实现图保留了按钮和题材示例所在的完整页面。

| 页面和设计源文件 | Figma | Chromium 实现 |
| --- | --- | --- |
| [自动创作 · 电脑](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=283-5510) | [![电脑入口设计](v2-start-desktop-figma.webp)](v2-start-desktop-figma.webp) | [![电脑入口实现](v2-home-1440.webp)](v2-home-1440.webp) |
| [剧情检查 · 电脑](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=284-5569) | [![电脑复审设计](v2-review-desktop-figma.webp)](v2-review-desktop-figma.webp) | [![电脑复审实现](v2-review-1440.webp)](v2-review-1440.webp) |
| [自动创作 · 手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=283-5672) | [![手机入口设计](v2-start-mobile-figma.webp)](v2-start-mobile-figma.webp) | [![手机入口实现](v2-home-390.webp)](v2-home-390.webp) |
| [剧情检查 · 手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=284-5691) | [![手机复审设计](v2-review-mobile-figma.webp)](v2-review-mobile-figma.webp) | [![手机复审实现](v2-review-390.webp)](v2-review-390.webp) |

### 原型

[从电脑开始](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=283-5510&starting-point-node-id=283%3A5510) · [从手机开始](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=283-5672&starting-point-node-id=283%3A5672) · [组件和两张可替换原画](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=281-5510)

在入口切换自动修订开关再打开，点击「生成第 1 集剧本」查看审稿示例。手机可点标题旁的「剧情检查」跳到下方建议。原型省略生成等待，不会调用模型。下表列出可返回的分支。

| 操作 | 电脑 | 手机 | 返回方式 |
| --- | --- | --- | --- |
| 关闭自动修订 | [仅检查](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-5585) | [仅检查](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-6004) | 再点开关 |
| 保留原稿 | [保留反馈](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-5748) | [保留反馈](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-6142) | 重新考虑 |
| 采用修改并复审 | [核对次数](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-5873) | [核对次数](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=285-6256) | 取消 |

## 操作与反馈

### 自动创作

1. 选「AI 自选」或从 12 个题材里挑选。每个预设题材另有 4 种细分方向。「更多」支持自定义。切换题材清除不匹配的细分项，保留用户正文。「给我灵感」「换个灵感」使用本地示例。
2. 剧情节奏和结局方式均可交给 AI 选择。快节奏、反转收尾只代表这组图的选中状态。页面保留单集时长、竖屏和画面风格设置。字数按可用正文长度计算。
3. 新创作默认按服务能力开启至多三轮自动修订与复审（V22）。沿用草稿里明确关闭的选择。关闭后仍有首次检查。可用轮次为零时禁用开关并说明原因。自动修订受总调用上限约束，次数不足时在开关旁提示。
4. 展示实际编剧服务和模型。图中的 FF API 与调用次数是样例。单集首次流程 6 次，最多三轮，每轮修改与复审各 1 次。含确认重发总计最多 12 次。复审退步时保留较优稿，并在版本记录中保留修改候选。关闭后上限为 8 次。用户已设更低上限时继续尊重该上限。未计价时说明金额未知、无金额上限。点击生成仅授权本次文字任务。
5. 正在核对配置或已经提交时不可重复发起。自定义题材为空、字数超限或预算不合法时保留输入并提示修正。服务不可用时显示原因和重新检查入口。登录失效时走现有登录流程。

### 分场审稿

- 先选集、场，再看场景、时长、动作和对白。原稿中的关联证据用带色条的浅色块标记。雨夜画面标注「雨夜氛围示例」，只作为静态示例使用。其他场景按数据展示。
- 点击一条意见可查看关联场次、原文或原设定、建议修改。涉及故事设定时需要同时核对大纲和正文。有同场、可采纳的对白建议时才显示「同步修改台词」，默认不勾选。
- 多集作品按所选集修订。切换集数时清空上一集的修改说明和报价。若报价与所选集不符，则提示刷新并阻止提交。
- 「写意见」打开修改说明。「保留原稿」不请求改写。「采用修改并复审」先查本轮所需次数和剩余轮次，手动确认后才提交。请求结果未知时沿用原请求核实。版本记录可查看旧稿与当前稿，支持导出剧本和 JSON。
- 首次检查与复审分别标注结果。没有待修改项时展示评估，待检查时不显示通过。剩余次数或轮次不足时说明原因并保留导出入口。已在其他位置编辑的内容避免自动覆盖。

## 规格与素材

- 电脑画板为 1440 × 960，主体最大宽度 1320，间距 20。入口按 776 和 524 分栏，内边距 28。审稿按 770 和 530 分栏，内边距 24。手机页边距 16，卡片宽 358，内边距 16。题材分行，示例移至表单下方，剧本和检查结果纵向排列。
- 沿用项目主题。页面底色 `#F6F5F2`，白色卡片，正文 `#242824`，主要操作 `#C94438`，边框 `#E6E3DD`。入口卡片圆角 18，审稿卡片 16，图片 12，控件 10。中文使用 Noto Sans SC 作为 Figma 字体，封面片名用 Noto Serif SC。电脑主标题 32，正文 16–20，手机主要正文 16。
- 品牌、导航、开关和矢量图标复用原设计文件。标签、按钮、状态和图像分别由组件控制。封面、图片遮罩、标题和按钮可单独修改。两张无文字局部图像来自确认稿，应用中使用 [雨夜站台](../../../apps/web/public/design/auto-film/rain-letter.webp) 和 [车厢内把手](../../../apps/web/public/design/auto-film/rain-cabin.webp)。

## 对照结果

已逐屏对照以上四组设计和实现截图。入口和审稿区域的栏宽、题材选中、默认开启、场次定位、关联台词和主操作位置一致。实现沿用站点账号菜单与浏览器原生选择控件，字形、下拉箭头、封面裁切与 Figma 略有差别。原确认稿的「编辑」改为更明确的「写意见」，动作与对白按接口字段分组。十个画板的可见文字边界和十五条原生交互均已在 Figma 文件中检查。未在 Figma 播放器逐次手点，也未使用截图证明实际模型质量或生产计费。

## V22 自动修订验收

2026-12-26 · [本轮界面规范](https://github.com/xyq-dev/project-playbook/tree/64244cba18e6a65f30b508b0ab04bc2dfa9f4328)

沿用上方的创作入口和开关布局。以下是隔离 Chromium 的实现截图，调用次数、渠道和额度为模拟数据。桌面和手机均验证了默认开启、关闭后仅做首次检查、重新开启后最多三轮，以及单任务最多 12 次。多集的剩余次数不够完成整轮时，页面会提示停止修订。

| 电脑 · 1440 × 1024 | 手机 · 390 × 844，完整页面 |
| --- | --- |
| [![电脑上的修订开关与上限](v22-home-1440.webp)](v22-home-1440.webp) | [![手机上的修订开关与上限](v22-home-390.webp)](v22-home-390.webp) |

## V23 观赏性检查

2026-12-26 · [本轮界面规范](https://github.com/xyq-dev/project-playbook/tree/317c876ff6bc3e2e8549c903f4ae245f442bef9f) · [检查规则](../../AI_AUTO_CREATION.md#viewer-checks-v23)

在原有审稿卡片与每轮检查记录中加入「查看 5 项观赏性检查」。默认收起。点击或用键盘展开，依次阅读开场、情绪、对白、留存风险和结尾意见。展开和收起只切换当前记录，不发起模型请求，不改变已选稿件。旧记录缺少短评时隐藏入口。

复用原有折叠区、列表和排版。以下为隔离浏览器加载真实组件和模拟审阅数据的展开截图。桌面与手机均已检查按钮、换行、滚动与键盘操作。本次未新增 Figma 画板，未做新版画板的像素比对。

| 电脑 · 1440 × 960 | 手机 · 390 × 844 |
| --- | --- |
| [![电脑审稿卡片](v23-review-1440.webp)](v23-review-1440.webp) | [![手机审稿卡片](v23-review-390.webp)](v23-review-390.webp) |
