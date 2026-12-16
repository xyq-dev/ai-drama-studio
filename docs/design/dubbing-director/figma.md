# 红果创作 · 配音工作台设计交接

[桌面原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=163%3A1958&node-id=180-2872&starting-point-node-id=180%3A2872&scaling=scale-down) · [手机原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=163%3A1958&node-id=182-3496&starting-point-node-id=182%3A3496&scaling=scale-down) · [仅本句生成原型](https://www.figma.com/proto/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?page-id=163%3A1958&node-id=185-3892&starting-point-node-id=185%3A3892&scaling=scale-down)

本次沿用[创作工作台画布](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=163-1958)。样例为《灯塔》第 1 集，镜头 14，第 13 句。阿满在电台前紧急示警，语速 1.12×。图片取自 [浏览器测试素材](../../../scripts/fixtures/dubbing-director/)，分镜字幕为单独文本层。

切换百炼后沿用原型布局。音色名称、试听收费确认、台词预估和表演指令发送提示以[当前浏览器实测](README.md)为准。

## 画板

| 画面 | 1440 × 960 | 390 × 844 |
| --- | --- | --- |
| 配音工作台 | [180:2872](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=180-2872) | [182:3496](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=182-3496) |
| AI 音色推荐 | [181:3028](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=181-3028) | [183:3510](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=183-3510) |
| 查看全部音色 | [184:3650](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=184-3650) | [183:4699](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=183-4699) |
| 仅本句 · 两版已满 | [181:3347](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=181-3347) | [183:3814](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=183-3814) |
| 本集缺音 · 生成前确认 | [181:3643](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=181-3643) | [183:4095](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=183-4095) |
| 生成中 | [185:4623](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=185-4623) | [185:4929](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=185-4929) |
| 停止后续录 | [186:4240](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=186-4240) | [186:4548](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=186-4548) |
| 生成完成 | [184:4007](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=184-4007) | [183:4424](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=183-4424) |

另有[仅保留 A 版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=185-3892)和[仅本句新增 B 版](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=185-4319)两个桌面状态，用于检查新增录音前的确认流程。

## 原型走查

- 点「AI 推荐」查看三种音色的匹配理由，点「查看全部音色」展开候选，再点「选择音色」或「取消」返回。
- 主画面已有两版候选，点「一键配音」可看到「仅本句」受保护。切到「本集缺音」，核对已有 13 句、待补 7 句和费用，再开始生成。已有录音包括尚未采用的候选，左栏采用进度因此为 12 / 20。
- 进度页可停止，再继续生成余下 4 句。完成后点「返回试听」。另从仅保留 A 版的原型起点进入，可操作「开始生成本句」并回到双版本对比画面。
- 通过 Figma 交互接口回读了 48 条连接及目标，其中 46 条点击、2 条延时。原型演示固定样例和画面跳转，真实试听、文件导入、保存和合成由应用完成。

## 组件与布局

[分镜与角色组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=177-2872) · [录音 A/B 组件](https://www.figma.com/design/dboh2Kg4ZNPIgVkY5BxVLv/Hongguo?node-id=179-2872)

- 桌面顶部 64 px，外边距与栏间距各 16 px。对白列表、画面、调音区宽度为 352、448、576 px。分镜画面 414 × 736，右侧内容宽 536。手机顶部 100 px，横向对白条、171 × 304 分镜和可滚动编辑区依次排列，底部保留主要操作。
- 复用 studio 颜色变量与现有工作台品牌、放大、编辑、播放组件。暖白画布 #F6F5F2，正文 #242824，主操作 #C94438，选中底色 #FFF0EB。Figma 中文字体为 Noto Sans SC，桌面主标题 24 px、台词 22 px、分组标题 19 px，正文 15–16 px。
- 原生主画面桌面含 77 个文本层、15 个组件实例，手机含 61 个文本层和 6 个实例。波形在设计稿中是可编辑图形，应用按实际录音计算振幅。
