# 我的作品 · 管理员回收站

## 修复范围

已绑定后台账号的管理员从「我的作品」预览删除时，原页面为每部作品调用一次个人接口，触发个人回收站的身份限制。页面现在复用服务端已有的会话检查，只把回收站入口类型传给作品列表。权限、归属、版本、任务状态和审计仍由原 API 判断。

| 账号与状态 | 作品列表行为 |
| --- | --- |
| 已绑定后台账号，同时有审核作品和管理回收站权限 | 调用一次后台批量预览。填写原因并确认后，只提交允许移入的作品 ID 及预览版本。每次最多 50 部。 |
| 缺少任一权限或后台账号信息异常 | 禁用移入操作，保留归类。预览被拒绝时提示刷新核对权限，不改走其他接口。 |
| 普通创作者、明确未绑定的旧环境管理员、关闭站点登录的本地模式 | 继续使用个人回收站和逐项版本校验。 |

管理员的回收站链接和旧地址 `/studio/trash` 指向 `/admin/works?tab=trash`。后台确认 `canManageWorks` 后才读取回收站。取消操作保留勾选。提交后刷新列表，跳过项和未收到回执的项目分别提示。分集操作、后端守卫、数据库和模型配置未变。

## 设计与浏览器验收

沿用[创作者工作台与后台作品归属](../creator-admin-workbench-v1/README.md)中的[我的作品桌面版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2024)、[手机版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2036)和现有后台回收站确认组件。设计库基线 `117efa3c9edd0fd3f0199677dff4d016412559e5`。本次修复复用已确认组件，未新建画板。

| 桌面 1440 × 960 | 手机 390 × 844 |
| --- | --- |
| [![桌面六部作品核对弹窗](desktop.png)](desktop.png) | [![手机六部作品核对弹窗](mobile.png)](mobile.png) |

截图来自本地 Next.js 构建和 Chromium，使用虚构作品及模拟接口。对照现有工作台及后台弹窗检查标题、列表、操作原因、取消和确认按钮。另测 320 × 710 与 2048 × 1007，弹窗均在视口内，无横向溢出。核验全选、取消保留选择、空原因拦截、确认仅一次批量请求、刷新和恢复入口。未执行线上数据写入或付费生成。

## 复测

- `pnpm --filter @ai-drama/web test` 覆盖页面会话分流、拒绝访问、批量预览、部分回执和回收站直达。
- `pnpm --filter @ai-drama/api exec vitest run src/admin/admin-directory.http.spec.ts src/admin/admin-directory.service.spec.ts src/studio/project-library.ops-view.http.spec.ts` 复核个人与后台接口边界。
- `node scripts/project-library-ui-check.mjs` 使用创作者隔离数据检查作品列表、归类与个人回收站。
