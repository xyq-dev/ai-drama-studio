# 自动创作遇到受众年龄检查时的处理

从 `/create` 输入「80后当爹」，选 9:16 竖屏，1 集、每集 60 秒。进入 `/projects/{projectId}/auto`。本次为现有页面的局部修复。[检查和本地处理规则](../../AI_AUTO_CREATION.md) 见 3.23。

## 同一失败状态的截图对照

| 视口 | 修改前 | 修改后 |
| --- | --- | --- |
| 1440 × 900 | [![桌面修改前](before-1440.png)](before-1440.png) | [![桌面修改后](after-1440.png)](after-1440.png) |
| 390 × 844 | [![手机修改前](before-390.png)](before-390.png) | [![手机修改后](after-390.png)](after-390.png) |

以上为整页截图。两侧均为旧规则的研究阶段拒收，1 次调用，错误位置为 `audience.viewingNeeds[1]`，原因是 `audience_age`。测试账号随机生成。修改前使用 c0859bf2 的页面和校验，修改后读取隔离库中构造的同错误码旧记录。线上拒收原句没有保存。测试文字为合成样本。

- 原页面在状态、继续和阶段列表三处显示同一失败。新页面把原因和操作放到状态前，详情默认收起。独立的其他错误、调用记录和计费提示保留。
- 已知为旧规则的年龄拒收，主操作「返回创作页」进入空表单。不会代填、发送或扣次。另一个操作「从已保存的阶段继续」沿用原规则，可能再次收费。未确认上次继续请求时只允许重试原请求。
- 未完成的 Markdown 下载标为「下载当前进度」。任务完成后仍可下载剧本包。保留机器检查和人工审核的状态区分。

## 新建任务与边界测试

| 合成输入 | 浏览器及数据库验证 |
| --- | --- |
| 第 2 条需求写「看到80后当爹的日常困境」 | 旧版同位置拒收。新版保留整句并传入选题，依次完成研究、选题、设定、大纲、单集剧本和质检，模拟调用 6 次。查看[桌面](completed-1440.png)和[手机](completed-390.png)完成页。 |
| 在有效需求外增加「满足35岁观众的期待」 | 缺少市场证据时仅移除额外项，重新校验后继续。重读、幂等重放、JSON 导出和选题提示均未带入被删原文。 |
| 第 2 条需求写「80后观众占比达到70%」 | 仍拒收，无研究正文落库，仅 1 次模拟调用。展开详情、刷新、打开创作页均未重发。 |

使用 Chromium、Next.js 生产构建、Nest API 和隔离 PostgreSQL。浏览器场景在 `apps/api/src/studio/auto-creation.browser-acceptance.spec.ts` 的 B-age，数据库场景在 `auto-creation.acceptance.spec.ts` 的 checks v22。供应商为项目内的 DeepSeek 模拟服务，后续固定剧本《午夜工资单》只用于流程验证。未验证真实模型内容、正式站和真机，未使用生产数据。

## 设计与复核

2026-12-15 核对 [xyq-dev/ui-design-library](https://github.com/xyq-dev/ui-design-library) 的 main。GitHub 重定向到同一仓库 ID 1446358909，现名 [xyq-dev/project-playbook](https://github.com/xyq-dev/project-playbook/tree/a4bda0a116ca9c524088953be8cd52942d464d4b)。本次统一使用 a4bda0a116ca9c524088953be8cd52942d464d4b 的 AGENTS.md、DESIGN.md、references/impeccable.md、checklists/ui-review.md 和[上游锁定清单](https://github.com/xyq-dev/project-playbook/blob/a4bda0a116ca9c524088953be8cd52942d464d4b/references/upstream-lock.json)。该版本无 projects/ai-drama-studio/，项目根目录无单独 DESIGN.md。

沿用[项目规范](../../UI_SYSTEM.md)、[桌面自动创作结果](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2006)与[手机自动创作结果](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2015)。没有新增画板或视觉组件。复核了原有中文排版、白底卡片、主次按钮、展开状态和重试费用提示。1280 × 800、1440 × 900、390 × 844 下完成与失败两种状态均无横向溢出，定位到的主操作未被遮挡。登录、旧版和缺失版本、禁止续跑及不同错误的显示按测试覆盖，管理后台和多主题不适用。
