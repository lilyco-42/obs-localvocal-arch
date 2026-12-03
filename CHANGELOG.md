# Changelog

## v0.2.1 — 2026-11-14

字幕「越播越慢 / 不同步」的根因修复：CPU 跑 small 模型单次推理 2.5–4.8s，追不上 3 秒分段，`whisper_loop` 又不会丢积压，于是永久滞后。

- **默认改用 GPU 推理**：`obs-captions-setup` 从 OBS 日志里读出 ggml 后端列表，挑到 Vulkan 设备就填 `backend_device` 并打开 `enable_flash_attn`，没有可用 GPU 才回 `-1`（CPU）。实测同一段 3 秒中文：CPU 42.7s / 核显 0.59s 进程 CPU 时间，延迟 4.8s → 0.64s。
- **模型回到 `ggml-small-q5_1`**（181MB）：`base`/`tiny` 中文会明显乱码（「尼奧雯雁來陶河之魄」），small 才是中文可用下限。
- **规避上游 bug**：`SetSourceFilterSettings` 判断「后端是否变化」的条件写反，且外部模型同路径时直接 return，改设置不会重建 whisper 线程。凡 `backend_device` / `enable_flash_attn` / 模型 / 语言 / `n_threads` 有变化，脚本改为 `RemoveSourceFilter` + `CreateSourceFilter` 重建，并读回日志确认出现 `Using GPU device N (Vulkan0) for inference`。
- `segment_duration` 7000→3000ms、`partial_latency` 1100→700ms（2000ms 实测识别质量崩坏，3000ms 是下限）；`vad_threshold` 保持 0.65。
- 新增 `n_threads=4` 默认：实测 16 线程比 4 线程慢 3–10 倍。新增环境变量 `CAPTION_BACKEND`（`auto`/`cpu`/设备号）、`CAPTION_THREADS`、`CAPTION_FLASH_ATTN=0`。
- `obs-captions-setup` 用 `SetSceneItemIndex` 强制字幕源置顶（否则全屏采集源会盖住字幕）；`obs-captions-doctor` 增加 `scene_item_index` 检查，并在检测到「有 GPU 却在跑 CPU」「GPU 却没开 flash-attn」时打印 `VERIFY_WARN`。
- 文档：新增 GPU 实测对照表与两个上游坑说明；12 语言 README 的「约 0.7s」改为端到端「约 3–5 秒」并说明自动选 GPU；中文文档补充首次出字需连续说 8–10 秒、麦克风电平约 -12dB。
## v0.2.0 — 2026-11-13

- 多语言文档：README + QUICKSTART 译为 12 种语言（中/英/日/韩/西/法/德/俄/巴葡/阿/印地/波兰），每页带 12 项语言切换器。
- 新增 `obs-captions-help`：`--list` 列语言、`<代码>` 打印本地化入门；按 `CAPTION_UI_LANG` / `LANG` 自动识别，未匹配兜底英文。
- 安装器末尾引导与 PATH 提示改为本地化输出；安装 `lib/lang.mjs` / `lib/help.mjs` 并加入语法门禁。
- `CAPTION_LANG` 接受语言名 / locale / 别名（`chinese` → `zh`、`ja-JP` → `ja`），`auto` 转为空值触发自动检测。
- 新增 `docs/I18N.md`（i18n 范围、码表、加语言流程）与 `docs/TRANSLATION.md`（多语言识别、中译英、字体/RTL）。
- 修正 11 个翻译页「中文」链接、`docs/i18n/README.md` 索引链接；卸载脚本同步删除 `obs-captions-help`。

## v0.1.0 — 2026-11-13

- 初始发布：obs-localvocal 0.6.2 的 Arch/CachyOS 用户级安装器。
- 校验官方 .deb、ICU70、中文 Whisper 模型；补 OpenBLAS，<code>ldd -r</code> 门禁。
- Node 内置 WebSocket 的 obs-websocket 5 客户端；幂等创建滤镜与底部中文字幕源。
- 启动包装器、自检、可选场景模板、卸载脚本。
- 中文 README / QUICKSTART / GUIDE / ARCHITECTURE 与端到端出字截图。
