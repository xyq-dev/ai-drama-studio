# 红果创作 · AI 剪辑工作台

[桌面可编辑设计](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=244-5388) · [原整集工作台](../film-auto/WORKBENCH.md) · [已确认桌面原图](approved-desktop.png)

![剪辑工作台示例，雨停之前第 2 场第 4 镜](approved-desktop.png)

## 从成片进入剪辑

在自动制作的整集工作台选择「剪辑」，保留选中的镜头。上方可回到剧本、角色、分镜和配音。左侧按场次选镜，中间定位并播放本集，右侧对本集、本场或当前镜头设置剪辑要求。下方的五条轨道共用本集时间。示例《雨停之前》中的片名、台词、波形和横屏画面仅用于视觉对照。实际作品按已采用版本、素材时长与本集画幅打开。

1. 点击分镜、时间尺或配音句可定位播放头。选中镜头同步更新预览和指令引用。窄屏先显示播放器，在素材库、剪辑助手和时间轴之间切换。
2. 配音沿用已采用的角色录音。需换音色或重新生成对白时回到配音页，继续使用原有的确认、预算及版本审核。配乐和环境声按场景匹配，可改选曲目、调整音量和时点，也可导入已获授权的音频。
3. 例如选择「本场」，引用「镜头 04」，输入「林夏回头时压低雨声，让对白更清晰」。应用范围取引用与所选范围的交集。锁住的轨道不改。明确区分可用的端侧模型和本地规则，无法识别时提示重写。原指令不发往外部服务。
4. 点击「生成剪辑预览」从已审核的原始镜头与配音重混。预览和原片可切换，手动采用后才能导出剪辑版。调整后旧预览失效。局部调整只改变目标镜头的参数，渲染仍检查整集，保持片长和完整对白。采用仅作用于当前剪辑会话，保留原始交付版本。
5. 浏览器中区分未保存、草稿已保存、合成中、失败、可对比、已采用。只有写入草稿成功才提示已保存。加载中或无素材时保留刷新入口。授权失效、任务版本变化、质量未通过、对白越界均拦截，禁止回落到演示素材或用原片冒充新版。

## 剪辑参数与媒体边界

- 画面可选硬切、淡入、柔和叠化和缓推。字幕可选择白字、黄色或关闭。配音和字幕使用实测时间，调节配音延时时同步移动字幕，仍允许微调字幕偏移。可控制配乐与音效的音量、开始和避让，支持缩短环境音。剪辑不修改剧本、对白文本或原始镜头版本。
- 草稿按作品、任务、来源版本、集和交付物隔离。本地音频和预览文件不写入网页存储。导入前确认使用权，音乐最长 120 秒，音效最长 30 秒。每次只带上使用中的音轨，服务端临时处理后清理。
- 新增同源 POST `/api/v1/projects/:projectId/film-runs/:runId/edit-preview`。场次和自然语言在前端转换为逐镜白名单参数，输入绑定 runVersion、episodeNo、deliveryId、aspectRatio 和 shots。镜头及媒体路径由服务端解析。无自带音频时使用 JSON，有音频时使用有界二进制请求携带 JSON 和 16 kHz 单声道 PCM。保留工作区权限、肖像有效性、合成开关和来源检查，禁止从任意 URL 取素材。
- 仅向当前用户返回通过完整解码、时长、质量和摘要核对的 MP4。复用原合成引擎，不新增数据库结构、供应商或后台开关。无需迁移。

## 视觉和验收

[统一 UI 设计库](https://github.com/xyq-dev/project-playbook/tree/f607a0a67c7eed6f4099f71b158107f1bc90b683) 本版本没有红果专用子目录，沿用[项目界面规范](../../UI_SYSTEM.md)和确认稿。桌面 1920 × 1080，顶栏 68，面板外距与栏距 16，左右栏 464 和 492，中间 900，下方时间轴通栏。暖白底、珊瑚红操作、深灰文本，轨道还通过图标和文字区分。手机 390 × 844。检查正常、空白、过期、错误、选中和生成状态，使用合成的示例数据，不调用生产模型。

### 统一画布和交互

[桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=244-5388) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=247-5397) · [组件与素材](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=244-5397) · [交互与适配说明](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=252-5502)

| 界面 | 桌面 1920 × 1080 | 手机 390 × 844 |
| --- | --- | --- |
| 设计原图 | [![桌面 Figma](figma-desktop.png)](figma-desktop.png) | [<img alt="手机 Figma" src="figma-mobile.png" width="195">](figma-mobile.png) |
| 浏览器实测 | [![桌面工作台](implementation-desktop.png)](implementation-desktop.png) | [<img alt="手机工作台" src="implementation-mobile.png" width="195">](implementation-mobile.png) |
| 生成后对比 | [剪辑版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-6365) / [原片](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-7210) | [剪辑版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-5428) / [原片](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-5651) |
| 采用和下载 | [采用](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-8055) / [导出](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-6343) | [采用](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-5874) / [导出](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=251-5406) |

手机下栏可在[素材库](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=253-5502)、[剪辑助手](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=247-5397)与[五轨时间轴](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/?node-id=253-5593)之间切换。在第几集按钮中更改输出画幅。Figma 内的 56 条原型连接已回读检查。下载确认后的浏览器行为以实现为准。

### 对照结果与复验

- 在 Chromium 隔离挂载实际整集工作台，用测试任务、同场素材、测试音频与 60 秒样片定位到 28.40 秒。核对了 1920、1440、1280、1024、390、320 宽度，页面无横向溢出。修正了手机进度条遮挡字幕、引用标签高度和较矮窗口下生成按钮的可见性。手机采用浏览器尺寸模拟。
- 确认稿里的六个临时缩略图裁切已换成画布同场素材。页面用「草稿已保存」说明保存范围。成片字幕来自视频，位置和大小跟随源文件。配音波形来自可解码的录音，配乐与音效显示实际增益包络。素材不同会影响文字、波形、片段宽度和时间点。内置曲目和音效的短试听仅为示意。
- 入口只对自动制作模式下已通过质量检查且版本匹配的整集开放。剪辑助手在安全环境中可用本机中文模型时做指令分类，其他环境走中文规则，显示实际解析方式。内置曲目和环境声按逐镜环境与动作关键词选择。断网语音输入依赖本机已安装的中文识别能力。本次浏览器实测使用本地规则，端侧模型使用测试替身，未实测真机离线听写。配音页负责新录音生成。
- 检查授权音频的格式、时长、使用权和请求大小。输入限 WAV、MP3、M4A 或 OGG，单文件上限 20 MiB，每类保留一个，重新选择会影响引用该素材的所有镜头。只在需要时发往同源服务。每次采用与下载均以相同请求体调用预览接口并附带 `?validate=1`，要求 204。拒绝过期授权、错误工作区、未采用素材、摘要不匹配和失效的原片依赖。
- 每个 API 实例同时处理一份剪辑合成，超时 15 分钟，源文件合计最多 512 MiB。需要可写临时目录、同一发布版本的 Python 媒体模块、FFmpeg、FFprobe、中文字体及现有登录和制作开关。检查 [自动制作运行要求](../../FILM_AUTO_EPISODE.md) 和 [制作服务发布说明](../../FILM_PRODUCTION.md)。无新增迁移、生产配置或付费模型。未对生产环境执行操作。

本地复验时先按仓库指引准备依赖并构建共享包。以下检查只使用离线测试数据。

```sh
pnpm --filter @ai-drama/contracts exec vitest run src/film-edit.spec.ts
pnpm --filter @ai-drama/api exec vitest run src/studio/film-edit-preview.spec.ts
pnpm --filter @ai-drama/web exec vitest run src/components/film-auto-workbench.spec.tsx src/components/film-auto.spec.tsx src/components/film-edit src/lib/film-edit
PYTHONPATH=services/media-worker/src python3 -m unittest discover -s services/media-worker/tests -p test_film_compose.py
```
