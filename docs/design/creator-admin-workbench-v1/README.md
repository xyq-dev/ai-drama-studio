# 创作者工作台与后台作品归属

管理员自己的作品进入创作工作台。后台作品详情阅读真实正文，查看他人作品时只读。历史归属不自动认领。

本次未能读取私有设计库 `xyq-dev/ui-design-library` 与 `xyq-dev/project-playbook`（远端返回 repository not found）。画面沿用本仓库已确认的 TailAdmin 后台：颜色、侧栏、按钮和字体不另起一套。Figma 使用现有文件，新增页面，未删除仍在使用的画板。

## Figma

文件：[Hongguo](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=133-1920)

页面「创作者作品归属 v1」。图层为可编辑文字和自动布局，不是截图铺底。

| 页面 | 桌面 1440 | 手机 390 |
| --- | --- | --- |
| 01 后台作品管理列表 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1920) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1927) |
| 02 后台作品详情与作品概览 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1934) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1948) |
| 03 后台分集剧本 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1962) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1973) |
| 04 管理员个人创作工作台 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1984) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-1995) |
| 05 AI 自动创作结果 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2006) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2015) |
| 06 我的作品继续创作 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2024) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2036) |
| 07 历史作品归属待确认 | [1440](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2048) | [390](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=134-2058) |

1920、2048 和 320 在浏览器里检查，不另建重复画板。正文阅读宽度约 72 字。没有数据的标签不出现。

## 流程

1. 首页仍以「AI 自动创作」为主要创作入口。
2. 创建作品时写入当前登录者的个人归属，不再写入共用的历史归属。
3. 自动编剧完成后留在创作工作台或该作品的自动创作结果页。管理员不会被送到后台只读核对。
4. 任务成功只表示生成结束。剧本尚未写入分集草稿时，结果页展示这次任务的真实正文，并说明还没有入库，也不会因此再发起一次生成。
5. 我的作品提供继续创作、查看剧本、查看进度和更多操作。继续创作回到该作品上次有效位置。
6. 后台作品列表进入详情。自己的作品显示「继续创作」。他人作品显示「只读查看」。归属未确认的作品保持原数据，一次只能登记一部。

## 权限

- 管理员同时可以运营和创作。自己的作品沿用现有创作、审核、计费和幂等规则。
- 普通创作者只能访问自己的作品，不能打开管理后台。
- 有作品查看权限的管理员可以阅读他人作品的正文、进度、任务和已有产出。默认不能改他人的作品。
- 归属登记需要作品管理权限、明确确认，且只接受仍在历史归属上的一部作品。不能改回历史归属，也不能批量认领。
- 判断在服务端完成。前端菜单和地址不能授权。

## 浏览器预览

下列图来自本地页面和模拟接口，不是生产数据，也没有调用付费模型。时间按北京时间显示，例如 2026-12-13 14:42。1440、1920、2048、390、320 均无横向滚动。320 宽下分集正文滚到底后，底部操作栏停在正文下方。

| 页面 | 1440 | 390 |
| --- | --- | --- |
| 作品列表 | <a href="preview/01-list-1440.png"><img alt="作品列表 1440" src="preview/01-list-1440.png" width="480"></a> | <a href="preview/01-list-390.png"><img alt="作品列表 390" src="preview/01-list-390.png" width="160"></a> |
| 作品概览 | <a href="preview/02-overview-1440.png"><img alt="作品概览 1440" src="preview/02-overview-1440.png" width="480"></a> | <a href="preview/02-overview-390.png"><img alt="作品概览 390" src="preview/02-overview-390.png" width="160"></a> |
| 分集剧本 | <a href="preview/03-scripts-1440.png"><img alt="分集剧本 1440" src="preview/03-scripts-1440.png" width="480"></a> | <a href="preview/03-scripts-390.png"><img alt="分集剧本 390" src="preview/03-scripts-390.png" width="160"></a> |
| 创作工作台 | <a href="preview/04-workbench-1440.png"><img alt="创作工作台 1440" src="preview/04-workbench-1440.png" width="480"></a> | <a href="preview/04-workbench-390.png"><img alt="创作工作台 390" src="preview/04-workbench-390.png" width="160"></a> |
| 自动创作结果 | <a href="preview/05-auto-1440.png"><img alt="自动创作结果 1440" src="preview/05-auto-1440.png" width="480"></a> | <a href="preview/05-auto-390.png"><img alt="自动创作结果 390" src="preview/05-auto-390.png" width="160"></a> |
| 我的作品 | <a href="preview/06-mine-1440.png"><img alt="我的作品 1440" src="preview/06-mine-1440.png" width="480"></a> | <a href="preview/06-mine-390.png"><img alt="我的作品 390" src="preview/06-mine-390.png" width="160"></a> |
| 归属待确认 | <a href="preview/07-pending-1440.png"><img alt="归属待确认 1440" src="preview/07-pending-1440.png" width="480"></a> | <a href="preview/07-pending-390.png"><img alt="归属待确认 390" src="preview/07-pending-390.png" width="160"></a> |

同目录还有 1920、2048、320 宽度，以及创作者打开后台后进入创作中心的 `08-creator-blocked-1440.png`。手机底部正文见 `03-scripts-320-bottom.png`。

未在真机、生产库和生产登录上复核。
