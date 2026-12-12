# 创作工作台实装验收

以下截图来自普通创作者在 Next.js 生产构建中的实际操作。测试通过本机 Nest API，在专用 PostgreSQL 中创建《末班车暗号》和审核记录。测试账号、内容和历史版本属于隔离环境。

| 状态 | 桌面 1440px | 手机 390px | 已确认的设计 |
| --- | --- | --- | --- |
| 故事第 2 版已通过 | [![桌面故事](./story-1440.png)](./story-1440.png) | [![手机故事](./story-390.png)](./story-390.png) | [桌面](../新设计-桌面.png) · [手机](../新设计-手机.png) |
| 打开作品目录 | 见桌面故事页 | [目录抽屉](./directory-390.png) | [手机](../新设计-手机-目录.png) |
| 编辑第 2 集第 3 版 | [![桌面编辑](./episode-edit-1440.png)](./episode-edit-1440.png) | [![手机编辑](./episode-edit-390.png)](./episode-edit-390.png) | [桌面](../单集-新设计-桌面.png) · [手机](../单集-新设计-手机.png) |
| 滚到末尾 | — | [底部操作栏与正文](./episode-end-390.png) | [手机](../单集-新设计-手机-末尾.png) |
| 已保存第 4 版，待提交 | [桌面已保存](./episode-saved-1440.png) | [手机已保存](./episode-saved-390.png) | [桌面 D3](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d?node-id=124-1175) · [手机](../单集-已保存待提交-手机.png) |
| 第 4 版审核中 | [桌面审核中](./episode-review-1440.png) | [手机审核中](./episode-review-390.png) | [桌面 D4](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d?node-id=124-1586) · [手机 M7](https://www.figma.com/design/Bh40hsPnp1r9GDqB0KEB1d?node-id=131-1958) |
| 编辑时遇到服务器第 4 版 | [桌面冲突](./episode-conflict-1440.png) | [手机第 4、5 行对照](./episode-conflict-390.png) | [桌面](../单集-保存冲突-桌面.png) · [手机](../单集-保存冲突-手机.png) |
| 高级 JSON 增改字段后保存 | [桌面第 6 版](./episode-json-field-1440.png) | [手机第 6 版](./episode-json-field-390.png) | 切回正文后仍按完整内容保存 |
| 过期剧本原样保存新版 | [桌面第 7 版](./episode-stale-relink-1440.png) | [手机第 7 版](./episode-stale-relink-390.png) | 故事新版通过后，未改正文也可重新关联 |

## 验证内容

- 两个尺寸都通过作品目录进入第 2 集，修改第 5 行，点击「保存为第 4 版」再点击「提交第 4 版审核」。分别通过 HTTP 读取持久化的草稿与审核中版本，校验同一条修订、同一份正文。
- 服务端并发写入第 4 版后，携带旧版本号的保存请求返回 409。刷新浏览器后本机修改仍在；显式确认后生成第 5 版，第 4 版服务器原文可重新读取。
- 高级 JSON 增加非正文字段后切回正文，主按钮仍为保存新版本；保存第 6 版后重新读取，字段与正文一致，可提交同一版审核。
- 故事新版通过后，未改正文的过期剧本可保存第 7 版并关联当前故事；历史第 6 版保留为已过期。新手模式与高级编辑来回切换时，未保存故事草稿一致。
- 两个尺寸都保存过故事新版本，并通过接口确认旧版正文继续可读。手机目录支持 Escape 关闭并将焦点还给定位按钮。每张截图都检查了文档宽度。桌面常规视口为 1440 × 1000，冲突页为 1440 × 1193，手机为 390 × 844。
- 全站导航显示真实登录账号。剧本用可编辑的原生文本框，并提示修改的行号。版本及费用等内容按该测试账号的数据展示。真机软键盘、安全区留待设备验收。

实际结果见 [evidence.json](./evidence.json)。移动端滚到底时，最后一个可点区块与固定操作栏的实测距离为 16px。

## 重跑

按仓库要求安装 Node、pnpm 和依赖，准备 Chromium 以及回环地址上的全新空 PostgreSQL 数据库。数据库名以 `ads_workbench_browser_` 开头，运行账号仅需访问这个测试库。Web 使用本机 3012 端口，API 使用 3001，Redis 使用 6399。验收脚本会在这个空库运行测试所需的迁移并准备普通创作者账号。

```sh
pnpm install --frozen-lockfile
pnpm --filter @ai-drama/api... build
pnpm --filter @ai-drama/web... build
pnpm exec playwright install chromium

# WORKBENCH_BROWSER_TEST_URL 指向上述空库
WORKBENCH_BROWSER_ALLOW_WRITES=true WORKBENCH_BROWSER_ALLOW_DRAFT=true \
WORKBENCH_BROWSER_EVIDENCE=test-results/project-workbench \
node scripts/script-workbench-browser-check.mjs --project-editor
```
