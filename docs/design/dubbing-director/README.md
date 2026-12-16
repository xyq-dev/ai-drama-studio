# 红果创作 · 配音工作台

[确认效果图](approved.png) · [可编辑 Figma 画板、组件与双端原型](figma.md) · [百炼配置、验收与回退](../../BAILIAN_SPEECH.md)

从「我的作品 → 创作工作台 → 配音」进入。工作台保留集数及当前镜头，在同一集里选择对白、查看分镜、分配角色和对比录音。桌面左侧定位台词，中间对画试听，右侧处理表演和录音。手机横向选句，向下滚动编辑，主要操作固定在底部。

设计以[项目规范](../../UI_SYSTEM.md)、[已有工作台](../unified-creator-workbench/README.md)和本次确认稿为准。统一设计库已更名，本次核对 [project-playbook 的 913eca13](https://github.com/xyq-dev/project-playbook/tree/913eca13dcd7104e33b82ae71b1decdde699e1dc)，沿用项目配色和组件。页面使用当前作品的数据，《灯塔》图片仅用于原型和浏览器验收。

## 选声、配音和交付

1. 选中对白后检查说话人。无法唯一确定时手动指定，避免把台词里称呼的人当作说话人。缺少分镜图片不妨碍配音。没有对白时回到分镜补充台词。
2. 「AI 推荐」使用浏览器本地的朴素贝叶斯风格分类与音色特征匹配，参考角色描述、台词、语速和表演指令，展示最多三个候选及依据。可展开全部四种百炼音色。生成固定示范句需要确认计费，已成功生成的样音可在当前工作台重播。推荐本身不向百炼发请求。选声后仍可调整，不会替换已有录音。分类使用内置的小样本，匹配理由仅供试听参考。
3. 「一键配音」先确认仅本句或本集缺音，列出可生成和跳过的情况。已有原音或备选的句子不会在补齐时重录。单句最多两个本地版本，两版已满需先确认移除一版。按句生成和保存，遇到失败或主动停止后可继续补齐。提交前按台词估算费用，展示会员额度规则。确认后按句向百炼发送台词、音色、语速和表演指令。若上次结果未知，应先核对账单。旧音色不会自动改配，新生成需先选百炼音色。配音关闭时仍可导入录音。
4. 「采用」和「生成」分开计数。可对比 A/B、逐句试听和连听已采用录音。原有服务器音频保持只读。草稿按账号、作品和集数保存在当前浏览器的 IndexedDB，写入冲突提示刷新。清除站点数据、换浏览器或换设备前须导出。
5. 「导出方案」生成 ZIP，含 JSON、已采用和备选录音。仅对有起点和实测时长的已采用台词生成 SRT。上限 1000 句、录音 128 MiB。不会向服务器写入新媒体资产或自动加入成片。

## 同尺寸截图对照

《灯塔》第 1 集，镜头 14，第 13 句。桌面 1440 × 960，手机 390 × 844。Figma 为原布局基准，右列为切换后的实测画面，音色、表演指令和费用提示以右列为准。当前已采用 12 句，另有 1 句仅含候选，补齐余下 7 句。

| 画面 | Figma | Chromium 生产构建 |
| --- | --- | --- |
| 桌面工作台 | [![桌面工作台设计](figma-desktop.png)](figma-desktop.png) | [![桌面工作台实测](browser-desktop.png)](browser-desktop.png) |
| 手机工作台 | [![手机工作台设计](figma-mobile.png)](figma-mobile.png) | [![手机工作台实测](browser-mobile.png)](browser-mobile.png) |
| 桌面推荐 | [![桌面推荐设计](figma-recommend.png)](figma-recommend.png) | [![桌面推荐实测](browser-recommend.png)](browser-recommend.png) |
| 手机推荐 | [![手机推荐设计](figma-mobile-recommend.png)](figma-mobile-recommend.png) | [![手机推荐实测](browser-mobile-recommend.png)](browser-mobile-recommend.png) |
| 本句两版已满 | [![本句两版已满设计](figma-single.png)](figma-single.png) | [![本句两版已满实测](browser-single.png)](browser-single.png) |
| 桌面生成确认 | [![桌面生成确认设计](figma-generate.png)](figma-generate.png) | [![桌面生成确认实测](browser-generate.png)](browser-generate.png) |
| 手机生成确认 | [![手机生成确认设计](figma-mobile-generate.png)](figma-mobile-generate.png) | [![手机生成确认实测](browser-mobile-generate.png)](browser-mobile-generate.png) |
| 桌面批量进度 | [![桌面批量进度设计](figma-batch.png)](figma-batch.png) | [![桌面批量进度实测](browser-batch.png)](browser-batch.png) |
| 手机批量进度 | [![手机批量进度设计](figma-mobile-batch.png)](figma-mobile-batch.png) | [![手机批量进度实测](browser-mobile-batch.png)](browser-mobile-batch.png) |

补充状态见[手机编辑区](browser-mobile-editor.png)和[未启用语音引擎](browser-disabled.png)。实现从音频计算波形，原型为矢量示意。系统字体、原生播放滑杆和手机弹窗下方的滚动位置可能略有差别。对照后修正了深链接选中句的滚动定位、选中边框和播放按钮宽度。

## 验收与复现

- 浏览器在隔离接口和测试音频下验证两种尺寸、音色推荐与试听、生成 A 和导入 B、采用、刷新、切换账号、ZIP 与字幕、引擎关闭后的导入与移除。故意令批量第 2 句失败，继续后只补余下 6 句。
- 另用模拟 SSE 验证分块合成与断流，用隔离 PostgreSQL 验证两个 API 实例争用相同请求时仅提交一次。真实云端权限、音质和计费仍待单独验证。未调用付费接口、连接生产数据或发布线上服务。
- 安装锁定依赖和 Playwright Chromium 后，在仓库根目录启动以下**隔离测试构建**。仅供回环地址验收，发布时按目标环境重新构建。

```bash
export NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3862
pnpm --filter @ai-drama/web... build
pnpm --filter @ai-drama/web exec next start -H 127.0.0.1 -p 3362
```

在第二个终端运行 `node scripts/dubbing-director-browser.mjs`，默认写入 test-results/dubbing-director。[验收脚本](../../../scripts/dubbing-director-browser.mjs)仅连接本地，更新对照图时可指定 `SCREENSHOT_DIR=docs/design/dubbing-director`。
