# 自动创作 · 本地处理记录

创作者在自动创作任务页可以看出哪些内容经过整理、哪些内容还需要确认，以及整理是否额外调用了模型。

## 界面与操作

- 在「状态」内、任务操作之前增加一块处理记录。任务状态、机器质检、人工审核仍各自显示。没有成功处理的记录就不显示这块内容。
- 默认显示「已自动处理 2 项」与「处理这些问题未额外调用模型。」数量按已完成的阶段计。同一阶段整理多场只计一项，详情列出全部场号。任务后续正常生成和改稿仍按原规则计费。
- 「查看详情」展开本次任务各阶段记录，「收起详情」折叠。使用键盘也可操作。展开、折叠、刷新和下载均不发起模型调用。
- 研究与受众分析显示「已移除缺少依据的观看时长判断，按创意策划继续。」仅在没有可用市场证据且实际替换了创作理由时显示。
- 单集或修改阶段显示「已整理第 4 场的素材需求，保留全部不同素材。」同一集的初稿和改稿分别列明。
- 对无法安全处理的回答，保留原拒收说明、确认费用和继续入口。旧任务沿用原校验规则。

## 布局依据

沿用[桌面自动创作结果](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2006)和[手机自动创作结果](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2015)的创作流程与现有 Studio 字体、颜色和组件。桌面按 1440、手机按 390 设计，另验 320 宽度。细边框、12px 圆角、20/16px 内边距，操作区域至少 44px。详情在窄屏换行。

[设计规范固定版本](https://github.com/xyq-dev/project-playbook/tree/99293c98d675882a2eb4863afcb9e87bfd818c69) · [校验和计费说明](../../AI_AUTO_CREATION.md)

## 设计和实现对照

[Figma 桌面 1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=143-1930) · [Figma 手机 390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=143-2040) · [展开与折叠组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=142-2033) · [桌面交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=143-1930) · [手机交互](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=143-2040)

下图为演示数据。使用本地 Next.js 生产构建加载自动创作引擎的模型替身结果，手机端已滚至「状态」。桌面设计稿展开用于检查，产品两端默认收起。

| 桌面 1440 × 1000 | 手机 390 × 844 |
| --- | --- |
| [![桌面展开](desktop.png)](desktop.png) | [![手机收起](mobile-collapsed.png)](mobile-collapsed.png) |

[查看手机展开原图](mobile.png)

## 验收记录

- 以实际失败的字段与错误分类构造样本。缺少市场依据的观看时长判断和改稿第 4 场五项素材同时出现时，模拟任务经过八次正常调用，完成二轮质检，生成可下载的剧本包。历史模型原话没有留存。
- 隔离 PostgreSQL 的 base、testsite、breakdown 三套场景各通过 47 项。重新读取、Markdown 和 JSON 都能看到两项记录。故事仍是待人工审核的草稿。
- Chromium + Next.js + NestJS + PostgreSQL 浏览器验收 12 项通过。新增 B1 从 390px 首页点击「开始创作」，同一次任务命中两种问题，刷新展开记录，在 390px 和 1280px 复核，再实点下载两个剧本包。
- Chromium 实测鼠标、Enter 与空格键开合，1440、390、320 三种宽度无横向滚动、无脚本错误和写请求。桌面卡片 1168 × 120 / 201，手机 358 × 112 / 245，与 Figma 对应状态尺寸相符。整行可点击，高 78px，右侧按钮高度 44px。
- 已检查 Figma 变体及交互连线。未在 Figma Present 实点，未使用手机真机或真实付费模型，未部署。
