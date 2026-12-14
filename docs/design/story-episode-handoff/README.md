# 从「定故事」到「看剧本」

适用于短剧作品的「定故事」「看剧本」与 AI 自动创作任务页。故事审核通过后，创作者可以在作品页写入已生成的分集草稿，直接阅读正文。原有审核和任务页入口保留。

## 设计与实现对照

沿用[红果创作画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=133-1920)及原有五步导航。[桌面稿](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=162-1953) · [手机稿](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=162-1954) · [可编辑组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=162-2055) · [桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=162-1953) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=162-1954)

| 预览 | 桌面 | 手机 |
| --- | --- | --- |
| Figma 原图 | [![桌面设计](design-desktop.png)](design-desktop.png) | [![手机设计](design-mobile.png)](design-mobile.png) |
| 浏览器同状态截图拼图 | [![桌面实现](cards-desktop.png)](cards-desktop.png) | [![手机实现](cards-mobile.png)](cards-mobile.png) |
| 审核通过后的页面 | [![桌面截图](page-desktop.png)](page-desktop.png) | [![手机截图](page-mobile.png)](page-mobile.png) |

拼图依次展示审核通过、待确认、版本变化与已写入。页面只展示对应的一种状态。截图用本地构建和模拟的《回信》数据，不含线上用户信息。

- 1440 × 960 桌面页面，卡片宽 1168，四种高度依次为 86、86、134、86。390 × 844 手机页面，卡片宽 358，高度依次为 214、166、262、190。实测尺寸与设计一致。
- 沿用 Studio 的白底、浅色描边、12 px 圆角、16 px 内边距和红色主按钮。标题 16/24，正文 15/24，辅助链接 14/22。操作区最小高度 44 px。手机端主按钮在链接上方，底部「前往分集写入」只移动焦点，不提交。
- 浏览器使用系统字体及原生复选框。与 Figma 的 Noto Sans SC 相比，字形、复选框描边及个别文字换行略有差异。保留系统键盘操作与焦点反馈。原型交互已检查连线，未在 Present 模式实点。
- 本次 UI 规范基线为 [xyq-dev/ui-design-library 对应仓库](https://github.com/xyq-dev/project-playbook/tree/117efa3c9edd0fd3f0199677dff4d016412559e5) 的 `117efa3c9edd0fd3f0199677dff4d016412559e5`。项目沿用[既有自动创作页面](../auto-creation-recovery/README.md)与网页设计变量。

## 交互与边界

1. 从「我的作品」或任务页进入作品。只读最新任务。待人工审核时显示「故事待确认」，仍在原版本面板提交审核、通过。普通手写作品不显示任务卡片。
2. 仅完整的剧本包、有效的当前已审核故事和对应分集可以写入。作品已有未保存文本时先保存。原始故事未成功存入作品时不提供直接写入。审核期间改过故事或改稿产生故事版本冲突时，明确勾选后才允许使用这版剧本。
3. 「写入并查看剧本」复用 `POST /api/v1/projects/:projectId/auto-runs/:runId/scripts`。只提交一次，写入中禁用。核对任务、作品与各集结果，刷新分集列表后进入「看剧本」。已有剧本保留并提示集号。收到不完整回执或网络中断时先重新读取，不自动重发写入。
4. 已写入后，作品页「查看剧本」和任务页「查看分集剧本」只打开已有内容。修改故事后保留差异提示。写入草稿不会通过剧本审核，不触发编剧、分镜、配音或视频生成。

## 验收

- 本地 Web 生产构建、类型检查、Lint、106 个测试文件共 1,509 项测试通过。API 变动仅涉及浏览器验收用例，其文件已通过 ESLint。
- 本地 Chromium 加载构建后的 Web，用模拟接口跑过 320、390、1280、1440 四种宽度。核对待审核、版本确认、写入并显示正文、从剧本页写入和重看已有剧本。无横向溢出、页面异常或预期之外的写请求。
- 隔离环境验收入口为 `apps/api/src/studio/auto-creation.browser-acceptance.spec.ts` 的 A2。用例在重新登录后返回「定故事」，再次核对按钮，验证写入后显示正文、刷新不再写入、任务页可回看、数据库只有一版草稿且模拟模型请求数不变。运行结果以该提交的 GitHub Actions 为准。
- 不修改接口、数据库结构、模型配置或生产数据。线上验收需在部署后单独核验。
