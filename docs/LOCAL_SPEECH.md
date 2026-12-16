# 红果配音工作台的离线语音

新入口只在 API 所在机器用 CPU 生成单句普通话录音。它使用《灯塔》样片的 Kokoro 多音色中文模型，不请求云端，不写计费账本，也不恢复历史的直连媒体渠道。FF API 平台模式当前提供模型、聊天和图片接口，未提供合成语音的路由，见 [FF API 实际路由](https://github.com/xyq-dev/ff-api/blob/7e79ac426c228b0ea14f96436a81205fdd131eb2/router/main.go)。旧付费服务保持停用。

## 可用范围

- 每次请求需要当前登录账号拥有该项目。作品归属字段缺失、跨账号、管理员跨作品浏览模式、已归档或失效项目都会被拒绝。系列作品仍限文本。沿用站点登录、同源请求与 CSRF 校验。
- 支持清亮、温柔、活泼三种女声，以及浑厚、清朗、低沉三种男声。名称和描述供创作者筛选，实际以试听为准。仅支持自然语气，语速为 0.70 至 1.40 倍。表演指令供选声和人工试音参考，合成器只接收台词、音色和语速。
- 每句最多 160 个 UTF-16 代码单元。返回单声道 24 kHz、16 位 PCM WAV，最长 96 秒。浏览器按句保存并让用户比较与选用，API 不保管生成文件。清除站点数据或更换浏览器前请导出。
- 这是同步的本地试音与配音功能，不创建正式媒体 Job、Asset 或混音交付记录。无需新增表或执行迁移，不依赖可选语音及批量 SQL 草案。

## 安装与配置

默认关闭。API 发布目录应包含 `apps/api/scripts/local-speech.py`，与 `apps/api/dist` 同级的 `scripts` 目录要随版本切换。仅在 API 主机安装依赖，Web 和 Worker 无需配置。建议按以下步骤在 Linux x86_64、Python 3.12 环境操作。命令中的 `root` 指向独立的版本化依赖目录，应由运维选择新的空目录，保留前一版本。

```bash
set -eu
root=/opt/hongguo/local-speech-v1_1
mkdir -p "$root"
python3.12 -m venv "$root/venv"
"$root/venv/bin/python" -m pip install --only-binary=:all: \
  numpy==2.3.5 sherpa-onnx==2.0.4 sherpa-onnx-core==2.0.4
archive="$root/kokoro-multi-lang-v1_1.tar.bz2"
curl --fail --location --output "$archive" \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2
printf '%s  %s\n' b78e1ac42b852e839cceaafbe88f66806bf5860992d1d7b9a3f2ad1198427aed "$archive" | sha256sum --check -
tar --extract --bzip2 --no-same-owner --file "$archive" --directory "$root"
```

已具备相同文件时可直接核验并复用。离线主机可由受控镜像或已校验的文件包提供依赖。保留压缩包内的授权文件和完整目录，包含 `espeak-ng-data`。模型与解释器应只允许可信管理员修改，API 用户只需读取和执行。启动脚本没有下载模型的逻辑。每次合成会再次核验模型、音色、词典和 token 文件的 SHA-256。

在仓库根目录以 API 服务用户进行离线检查，正常输出为 `ready`。此操作加载模型，既不读项目对白也不调用外部接口。

```bash
printf '%s' '{"probe":true}' | "$root/venv/bin/python" -I -B -X utf8 \
  apps/api/scripts/local-speech.py "$root/kokoro-multi-lang-v1_1"
```

通过检查后，用 API 服务的**进程环境变量**启用。路径必须为实际绝对路径，以下示例与上方命令一致。仓库的 `.env` 和浏览器变量不会启用推理。

```ini
LOCAL_SPEECH_ENABLED=true
LOCAL_SPEECH_PYTHON=/opt/hongguo/local-speech-v1_1/venv/bin/python
LOCAL_SPEECH_MODEL_DIR=/opt/hongguo/local-speech-v1_1/kokoro-multi-lang-v1_1
```

需保留既有站点登录和数据库配置。不要为此打开 `REAL_MEDIA_ENABLED`、`FILM_PRODUCTION_ENABLED`，不要修改密钥或执行历史供应商配置脚本。无模型时保持关闭，返回空目录，其他功能独立运行。

## 接口与验收

两个操作共用 `/api/v1/projects/{projectId}/local-speech`，均返回 `Cache-Control: private, no-store`。

| 操作 | 请求 | 返回 |
| --- | --- | --- |
| GET | 登录并打开本人的短剧作品 | `accountId`、`available`、`reasonCode`、`catalogVersion`、`voices`。目录可用时有 6 条，音色标识以目录为准 |
| POST 试听 | `{"voiceId":"kokoro:zf_005","sample":true}` | 固定示范句的 WAV |
| POST 合成 | `{"voiceId":"kokoro:zm_064","text":"雨停了。","speed":1.1}` | 本句的 WAV |

API 每个进程最多同时启动一个合成子进程，每次两个推理线程，60 秒超时。浏览器按顺序提交多句。每个请求独立加载模型以隔离任务，首次目录检测另需加载一次。成功探测缓存 5 分钟，失败探测缓存 15 秒。预留模型加载及推理内存，避免在同一台机器上同时启用多个 API 副本。发生资源不足时先关闭本地推理。

- 通过当前作品试听两个不同音色。用虚构短句测试一次合成和下载，检查时长、采样率和静音。不要将试音成功视作正式成片审核通过。
- 未登录返回 401，错误来源或 CSRF 返回 403，不属于本人的作品返回 404。参数越界返回 400，合成繁忙返回 429，模型未配置或合成失败返回 503。无自动重试，无付费回退。
- 回退时将 `LOCAL_SPEECH_ENABLED=false` 并重启 API，无需数据库回退。保留此前运行版本、用户已有录音和模型目录。

## 开发验证

在依赖已构建的仓库根目录运行以下测试。默认测试仅使用替身。真实模型验证使用上述离线检测和虚构对白，不要求 CI 下载模型。

```bash
pnpm --filter @ai-drama/api exec vitest run src/studio/local-speech.spec.ts src/studio/speech.controller.spec.ts src/studio/speech.service.spec.ts src/config/env.spec.ts
pnpm --filter @ai-drama/database exec vitest run src/speech-store.ownership.spec.ts src/speech-store.spec.ts
```

## 本地测试记录

在 Linux x86_64、Python 3.12 环境中，使用上述版本的本地文件验证了 Node 调用 Python 的实际合成。六个音色分别生成非静音的 24 kHz 单声道 PCM16 录音。以 0.70 倍速单独测试 160 字中文时，音频约 60.19 秒，推理耗时约 36 秒，子进程峰值常驻内存约 713 MiB。数据用于预估资源，不代表生产服务器的性能或配音质量。HTTP 权限和并发检查使用模拟数据，未连接生产数据库。
