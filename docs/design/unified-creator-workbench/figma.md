# 创作工作台 · Figma 交付

2026-12-15 · 《午夜工资单》第 1 集，第 2 场，镜头 03。桌面以三栏同时展示目录、预览与镜头详情，手机优先展示竖屏静帧。已登录创作者使用现有项目入口，账号与访问控制沿用项目原有流程。

[桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=163%3A1958&node-id=163-1959&starting-point-node-id=163%3A1959&scaling=scale-down) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=163%3A1958&node-id=163-1961&starting-point-node-id=163%3A1961&scaling=scale-down)

## 画板与基准图

| 画面 | Figma 原生图层 | 设计基准 | 浏览器截图 |
| --- | --- | --- | --- |
| 分镜与配音 | [桌面 1440 × 960](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=163-1959) | [设计](figma-desktop.png) | [实装](desktop.png) |
| 剧本 | [桌面](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=167-2096) · [手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=171-2836) | [设计](figma-script.png) | [实装](script.png) |
| 角色 | [桌面](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=167-2097) · [手机](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=171-2969) | [设计](figma-cast.png) | [实装](cast.png) |
| 配音设置 | [桌面](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-3446) · [手机弹窗](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=168-2683) | [设计](figma-voice.png) | [实装](voice.png) |
| 手机分镜 | [手机 390 × 844](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=163-1961) | [设计](figma-mobile.png) | [实装](mobile.png) |
| 提示词 | [场景](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=168-2194) · [视频](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=168-2418) | 手机切换后 | [实装](mobile-video.png) |

## 布局与素材

- 桌面顶栏高 64 px。1440 × 960 画板中，三栏起点为 (16, 80)、(336, 80)、(848, 80)，宽度为 304、496、576 px，高 864 px。9∶16 图片位于 (377, 136)，大小为 414 × 736 px。剧本和角色的中栏扩至 568 px，右栏相应缩至 504 px。
- 手机顶栏 56 px、导航 44 px，内容边距与间距均为 12 px。当前镜头在横向列表居中。竖图大小为 171 × 304 px，详情中可切换对白配音、场景提示词和视频提示词。
- 面板圆角 12 px、描边 1 px。Noto Sans SC 的标题、分节、正文、辅助文字分别为 28/40、20/28、16/26、14/22 px。沿用项目 `studio` 变量，底色 `#F6F5F2`、面板 `#FFFFFF`、描边 `#E6E3DD`、正文 `#242824`、强调色 `#C94438`、选中底色 `#FFF0EB`。
- [动作、镜头与媒体组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=164-1920) · [角色与关联镜头组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=167-2098)。图标使用 Lucide 0.514.0 的可编辑矢量资源，网页实现沿用项目图标。[镜头 03 参考图](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=163-1960) 为单独的图片填充，可独立替换。测试样本中其余镜头没有静帧，显示占位图标。未提供角色照片时显示姓名首字。
- 对白波形采用 2.9 秒离线测试音频的 48 个峰值。播放前使用 `#B8B7B3`，已播放部分使用强调色。没有可解码波形时使用进度条。

## 原型覆盖

- 从顶部切换剧本、角色、分镜与配音。剧本目录可定位分场，桌面关联镜头可进入 [02](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2932)、[03](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=163-1959)、[04](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-3188) 镜。使用 [完整剧本](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=168-2719) 阅读全剧，或打开 [大图预览](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=168-2764)。
- 在镜头 03 体验 [播放中](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2679)、[配音设置](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-3446) 和 [重新配音确认](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2424)。试听偏好仅作用于当前标签页。正式配音进入编辑器查看报价后须再次确认。原型演示界面切换，实际音频播放、复制、文件下载、视频回传和成片流程在网页中验证。
- [无分镜](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2304) 可回看剧本。[读取失败](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2348) 可重试，经 [加载中](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=169-2387) 返回工作台。账号登录和权限没有新增入口。
- 对照时先核对同尺寸、同镜头、同弹窗状态，再检查文字换行和图像比例。浏览器与 Figma 在中文字形栅格、图标轮廓、滑块、控件触控面积与随容器伸缩的波形宽度上会有细微差异。
