# 自动生成后的整集工作台

[生成入口与进度](README.md)沿用同一个任务。自动视频任务进入 `PREVIEW_READY` 后直接打开工作台，其他任务保留原流程。制作中也可查看已有素材并返回进度页。

## 设计与实现对照

按 [统一 UI 设计库](https://github.com/xyq-dev/ui-design-library/tree/2470d64bcbc4d1d637ecac7a1747d74b82777616)、[项目规范](../../UI_SYSTEM.md) 和已确认的 Figma 节点核对。点击缩略图查看原尺寸。对照场景使用《雨停之前》测试数据，选择第二场第 4 镜，提供两个可试听的配音版本。桌面视口 1440 × 960，手机视口 390 × 844。

| 设计链接 | Figma | Chromium 组件 |
| --- | --- | --- |
| [桌面工作台](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=223-5371) | [![桌面设计](workbench-desktop-figma.webp)](workbench-desktop-figma.webp) | [![桌面实现](workbench-desktop.webp)](workbench-desktop.webp) |
| [手机工作台](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5492) | [![手机设计](workbench-mobile-figma.webp)](workbench-mobile-figma.webp) | [![手机实现](workbench-mobile.webp)](workbench-mobile.webp) |

其他参考节点包括[桌面预览](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5807)、[桌面导出](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5779)、[手机预览](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5892)、[手机导出](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5864)、[手机剧本](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-5923)和[手机提示词](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=224-6051)。

主要差异为头像和分镜使用测试素材，波形从示例录音解码，播放器初始暂停。已采用版本显示为不可重复采用，镜头景别和运镜按接口合在同一个字段。使用项目图标、浏览器选择框和系统中文字体，部分尺寸、间距与裁切有差异。手机打开配音面板，可切换剧本和提示词。另在 320 × 700 和 1024 × 768 检查布局，页面无横向溢出，分镜条可横向滚动，小屏内容允许向下滚动。

## 离线流程的浏览器验收

使用 esbuild 和 Playwright 在 Chromium 92 隔离环境挂载实际组件、样式与客户端。浏览器请求回放离线服务生成的《末班车》进度和完成数据，合成使用测试媒体。该集有 6 镜 12 句，每场仅一镜，因此下方显示整集分镜，当前句仅有一份配音。配音和视频使用本次制作的真实版本，未使用设计稿中的虚拟时长与版本。

| 视口 | 工作台 | 导出 |
| --- | --- | --- |
| 1440 × 960 | [桌面截图](workbench-proof-workbench-1440.webp) | [导出窗口](workbench-proof-export-1440.webp) |
| 390 × 844 | [手机截图](workbench-proof-workbench-390.webp) | [导出窗口](workbench-proof-export-390.webp) |

- 播放整集时浏览器读取时长 60 秒，当前句 WAV 可试听。按媒体接口提供的 HTTP 206 分段读取，从第 2 镜定位到 10 秒。桌面与手机导出均取到 2,049,295 字节的 MP4，SHA-256 为 `2055b06200021b269a537eaa85845edbd3d14e695608b629c874f103b7001032`。
- 11 项工作台 Vitest 用例覆盖场次和对白联动、版本校验、切换配音、局部重做、表单保留、剧本及分镜修改、预览和导出。连同入口、既有制作、交付和镜头工作台，共 5 个测试文件 98 项通过。
- 本次未调用付费模型，未连接生产数据，未验收真机、真实供应商时延或完整无障碍合规性。

## 使用与数据边界

- 集数、场次、台词和缩略图共同选择当前镜头。选中台词后可按成片字幕时间定位，尚未合成时可查看该镜视频或分镜图。点击标题打开版本记录。只有当前任务和媒体版本一致才使用媒体与提交修改。
- 点击剧本编辑、画面提示词、景别或时长可保存独立候选。原稿只读。保存候选后通过「检查版本」采用，按进度页提示同步受影响的成果。新增镜头从当前镜头拆分时间，保留原镜头 ID 和对白。调整时长要另选一个镜头分配差额，保持集长不变。已投影镜头不能删除。
- 点击视频提示词可修改，保存携带原始分镜图标识与摘要。重做画面、润色提示词和重新配音都明确指定目标，在调用前确认可能产生的费用。「AI 推荐」恢复当前角色已有的生成音色与语速。历史配音只在来源仍有效时可切换。
- 导出只针对本集已采用且检查通过的 MP4，下载走同源授权媒体地址。历史、待采用、来源变化或检查未通过的内容不会直接作为当前成片导出。

## AI 剪辑工作台

从整集工作台进入[剪辑、混音、预览与导出](../ai-editing/README.md)。
