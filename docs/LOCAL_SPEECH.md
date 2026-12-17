# 本地 Kokoro 配音

管理入口是「AI 大模型 → AI 配音导演」。合成仍由 API 进程调用本机 Python，不开放新的公网端口。

进程环境（不要写进仓库里的 `.env` 来启用）：

```bash
LOCAL_SPEECH_ENABLED=true
LOCAL_SPEECH_PYTHON=/opt/hongguo/local-speech-v1_1/venv/bin/python
LOCAL_SPEECH_MODEL_DIR=/opt/hongguo/local-speech-v1_1/kokoro-multi-lang-v1_1
```

脚本是 `apps/api/scripts/local-speech.py`。路径只从上面的环境变量读取。同一台机器通过锁文件保证同时只有一个合成，默认两个线程。已核对的六种音色是 `kokoro:zf_005`、`kokoro:zf_045`、`kokoro:zf_003`、`kokoro:zm_064`、`kokoro:zm_080`、`kokoro:zm_072`。本地失败不会改调阿里云百炼。

已有百炼配置保持为默认引擎，直到管理员在后台保存新的默认项。导演策略写在模型配置目录旁的 `dubbing-director.json`，不含密钥。本次没有数据库迁移。
