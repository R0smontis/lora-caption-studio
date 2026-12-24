# LoRA Caption Studio

Windows 桌面端 LoRA 数据集打标、复核、Anima 训练与模型后处理工作台（Tauri 2 + React + Rust）。支持主流云端多模态 API（含多渠道叠加与思考模型）与本地 WD Tagger 离线打标（CUDA / DirectML / CPU 自动回退）。

---
## 快速开始

1. **配置服务**：进入「API 连接」添加服务商，可使用一键预设补全地址并填入 Key；或使用「WD tagger」下载离线模型。
2. **准备图片**：
   - 直接导入：在「打标任务」中选择单张、多张或整文件夹（可勾选包含子文件夹）；
   - 或先抽样：进入「抽选」页，按数量随机抽取并一键隔离其余未选图片至 `.refusal/`。
3. **设置参数**：在任务控制区配置渠道（支持多连接与各渠道模型）、提示词与高级参数（温度、超时、思考额度等）。
4. **启动打标/复核**：
   - 点击「开始打标」，标签自动写入同名 `.txt`；
   - 或切换至「模型复核」，对照已有标签进行针对性修正；支持随时中止，后续重开自动跳过已处理项目。
5. **精细整理**　切换列表、缩略图和标签词频检查当前筛选结果，用「批量编辑」统一标签。「版本历史」支持单文件恢复和批次撤销。
6. **训练**　勾选需要的图片后点「送入训练」。未勾选时使用全部打标列表。也可以在「Anima 训练」直接选择本地训练集。

## Anima LoRA 训练

### 首次配置

1. 按 [anima_lora 安装说明](https://github.com/sorryhyun/anima_lora/blob/36d3f2dd88c08bdb5cbdb99b50081e64db0789ff/docs/installation/安装.md) 完成环境安装，再按 [上游指南](https://github.com/sorryhyun/anima_lora/blob/36d3f2dd88c08bdb5cbdb99b50081e64db0789ff/docs/guidelines/指南书.md) 准备模型。对接版本为 `sorryhyun/anima_lora@36d3f2d`，需要支持 `tasks.py preprocess-config`。Studio 不包含训练器、Python、CUDA 或训练权重。只选择可信的本地安装目录，启动时会执行其中的 Python 脚本。
2. 在「训练环境」选择包含 `tasks.py`、`train.py`、`configs` 和 `.venv` 的根目录。Windows 使用该环境中的 `.venv\Scripts\pythonw.exe`。Studio 按进程环境变量、`ANIMA_DOTENV` 指定文件、训练器 `.env`、`configs/base.toml` 的顺序查找 `ANIMA_DIT`、`ANIMA_TEXT_ENCODER` 和 `ANIMA_VAE`，也可单独选择三个 `.safetensors` 文件。
3. 指定可写的输出目录，建议放在原始图片目录之外。首次默认使用训练器内的 `output/caption-studio`。训练参数和模型路径保存在本机。训练器可能按自身设置下载词表等辅助文件，离线使用前请按上游指南备齐。

### 运行与结果

- 数据源可选打标列表、勾选项或本地文件夹。文件夹支持递归扫描。只有带非空同名 `.txt` 的图片参与训练，启动时重新读取磁盘文件。手动估算不会启动训练。
- 选择标准或低显存预设，核对分辨率、Rank、Alpha、学习率、Batch Size、梯度累积与保存间隔。可覆盖自动推荐的 Epoch 和 Repeat。「复制参数」只复制配置片段。预计步数按有效批量计算，分桶和尾批会影响结果，以训练器回报的实际步数为准。
- 每次运行创建独立目录。`source` 保存所选图片和 UTF-8 标签的编号副本，`dataset.toml` 指向本次运行的 `resized` 与 `cache`。预处理依次缩放、缓存 VAE 和文本编码，再运行 `train.py --method lora`。不同路径的同名图片互不覆盖。
- 在训练页查看最近 100 行日志、步数、Loss 与显存。切换页面不影响后台训练。停止会结束本次训练进程树，没有自动断点续训。退出应用前如有训练正在运行会要求确认。失败或停止时保留工作目录，请根据磁盘空间自行清理副本和缓存。
- 保存结果在 `checkpoints`，进度文件为 `progress.jsonl`，训练器日志目录为 `logs`。仅在进程成功退出并通过最终文件的 SafeTensors 头部与数据区检查后显示完成。「送入后处理」先检查元数据，手动选择「另存无元数据副本」才会写出新文件。

---

## 核心功能模块

### 1. 图像打标与模型复核
- **双模态工作流**：支持「生成标签」（从零打标）与「模型复核」（对照图片修订已有 `.txt` 标签）。
- **图片尺寸自适应控制**：提交 API 前自动检测分辨率，长边超过 2048px (2K) 自动等比缩放为高质量 JPEG，未超限原样发送，避免超时与服务端体积限制。
- **复核安全与格式保护**：
  - **截断与骤减防护**：复核输出比原内容减少超过 50% 时自动拦截并不覆盖原文件，标记错误（支持界面一键手动忽略）。
  - **标签格式自动规范**：自动统一标签分隔格式为 `tag1, tag2, tag3`（逗号加单空格），清理多余空格与空段。
  - **复核去重与修订计数**：已复核成功的图片自动标记，停止任务后重开默认跳过；直观展示各图片累计被修订次数（`修订×N`）。
- **图片检索与排序**：支持按文件名、标签内容或错误信息搜索，支持按文件名自然序、修订次数、标签字数升降序排列。

### 2. 多模型接入与多渠道叠加
- **广泛的 API 协议兼容**：
  - OpenAI 兼容格式、Anthropic 原生接口、Google Gemini 原生多模态接口。
  - 内置 16 家常用服务商预设（火山方舟/豆包、OpenAI、DeepSeek、SiliconFlow、Kimi、通义、混元、Ollama、LM Studio 等）。
  - 自动识别并剥离深度思考模型内容（如 `<think>...</think>`），避免推理过程污染数据集标签。
- **多渠道叠加 (Multi-Channel Routing)**：
  - 支持配置多组独立的「连接 + 模型」组合（可多开也可单选）。
  - 各渠道 Key 槽位统一池化轮询分发，单渠道配额耗尽或受限自动故障隔离。
- **弹性并发与重试**：
  - 每 Key 独立并发限制，最少活动 Key 优先；
  - 429 自动读取 `Retry-After` 退避；网络瞬态异常（503/超时/连接断开）自动重试最多 6 次。
  - 最终无响应项目标记为「无响应」，不污染成功/错误统计与性能指标。

### 3. 本地离线打标 (WD Tagger)
- **内置模型家族**：支持 WD v1.4 (ViT, ConvNeXt, SwinV2, Moat) 与 v3 / EVA02 等 7 款经典打标模型，按需下载。
- **硬件加速引擎 (ONNX Runtime)**：
  - 优先启用 **NVIDIA CUDA EP**（支持 TensorFloat-32 加速）；
  - 失败时自动降级尝试 **DirectML EP**（DX12 通用 GPU 加速）；
  - 兜底回退 **CPU 离线推理**，并在任务日志中实时汇报实际运行设备。
- **打标参数调校**：支持置信度阈值（Threshold）、最多标签数限制（Max Tags）以及下划线转换开关。

### 4. 智能抽选与数据集管理
- **随机抽选**：从文件夹随机抽取指定数量图片，确认后将保留项加入打标列表，其余预览项连同同名 `.txt` 按相对路径移入 `.refusal/`。同名冲突和与保留项共用标签的图片会跳过。
- **AI 智能抽样**：
  - 支持多轮迭代筛选（按用户自然语言要求过滤）；
  - 结果实时流转为「AI 通过 / 待分析 / AI 丢弃」，支持多轮评分与人工干预微调。
- **清单可视化预览**：支持在抽样/打标前双列表对比保留项与丢弃项，支持跨区拖动、批量移动与关键词搜索。

### 5. 批量编辑与版本历史
- **规则化批量修改**：
  - Tag 模式与纯文本模式，支持插入（开头/结尾/指定位置/锚点前后）、替换与正则删除。
  - **缺失检测添加**：支持「仅当内容缺失时添加」，已包含指定 Tag 时自动跳过，避免重复追加。
  - 应用前实时 Diff 高亮预览，支持冲突检测。
- **全链路版本恢复**：
  - 任何标签覆盖均记录 SQLite 版本变更历史，支持单文件任意版本恢复或整批撤销；
  - 版本历史支持多选批量恢复，自动去重同一文件的多次历史只恢复最新项。

### 6. 数据集辅助工具
- **Tag 词频统计**：实时统计当前数据集高频词覆盖率与出现频次。
- **Anima LoRA 训练**　从选片、参数估算到预处理、启动、监控、停止和导出，详见上方的训练说明。
- **Safetensors 模型后处理**：批量清除 LoRA 模型的 `__metadata__` 私有训练参数，原文件保留并经 SHA-256 完整性校验。

---

## 数据安全与容灾

应用数据保存在当前用户应用数据目录中（`%APPDATA%\local.lora.captionstudio`），**完全独立于程序安装目录**：

| 数据项 | 存储路径 / 机制 | 安全与备份策略 |
|---|---|---|
| **配置与元数据** | `caption-studio.db` (SQLite WAL) | 每日首次启动自动在线快照；配置每次更新自动备份最近 20 份快照 |
| **敏感凭据** | `secrets.bin` | Windows DPAPI 用户级加密存储，内存按需解密，日志全脱敏 |
| **本地打标模型** | 文档目录下的 `LoRA Caption Studio/models` | 可用 `LORA_CAPTION_MODEL_DIR` 覆盖 |
| **灾难恢复** | 损坏自动隔离 | 若 DB 或凭据文件被外部损坏，自动隔离为 `.corrupt` 并以干净状态启动，杜绝白屏崩溃 |

> **提示**：更新或重新安装客户端**不会丢失任何模型和配置**。

---

## 开发与构建

### 环境要求
- Node.js 22.12+ 与 npm（本次构建为 Node.js 24）
- Rust stable 与 Cargo
- Windows 10/11 x64

### 本地开发
```powershell
npm.cmd ci
npm.cmd test
cargo test --manifest-path src-tauri\Cargo.toml
npm.cmd run tauri dev
```

### 自动化验证套件
```powershell
cargo fmt --manifest-path src-tauri\Cargo.toml -- --check
cargo clippy --manifest-path src-tauri\Cargo.toml --all-targets
cargo test --manifest-path src-tauri\Cargo.toml        # 包含端到端模拟与调度测试
npm.cmd test                                            # 前端组件与功能测试
npx tsc --noEmit                                        # 类型系统检查
python scripts\security_scan.py                         # 源码凭据泄露审计
```

### 构建安装包
```powershell
$env:CI = "false"
npm.cmd run tauri build
```
- 输出程序：`src-tauri\target\release\lora-caption-studio.exe`
- 输出安装包：`src-tauri\target\release\bundle\nsis\LoRA Caption Studio_0.2.0_x64-setup.exe`

### 运行时资源（源码编译说明）
仓库不跟踪大体积运行库。`npm.cmd run tauri build -- --no-bundle` 生成发布程序。使用 Windows GNU 工具链打便携包时，请同时携带发布目录中的 `WebView2Loader.dll` 与 `resources` 文件夹。Windows 需安装 WebView2 Runtime。

API 打标和 Anima 训练可以独立使用。WD Tagger 和本地推理测试需要兼容 `ort` 的 ONNX Runtime，可将 `onnxruntime.dll` 与其配套 DLL 放入 `src-tauri/resources/onnxruntime/`，或为开发环境设置 `ORT_DYLIB_PATH`。CPU 版本已用 ONNX Runtime 1.27.0 验证。GPU 推理依赖所用发行包提供的 CUDA 或 DirectML 执行提供程序，CUDA 的配套运行库放在 `src-tauri/resources/cuda/`。构建时会复制 `resources` 中的文件，请勿放入私有配置或训练权重。

Windows 子进程测试可指定已有的 Python 3.11+ 虚拟环境。测试使用临时数据和替身脚本，验证参数传递、进度解析、预处理失败和停止进程树，不调用 GPU。

```powershell
$env:ANIMA_TEST_VENV = (Resolve-Path .venv).Path
cargo test --locked --manifest-path src-tauri\Cargo.toml --lib windows_subprocess_smoke -- --ignored
```

---

## 开源许可

本项目以 [MIT License](LICENSE) 发布，可自由使用、修改与分发（含商业用途），保留版权声明即可。

第三方资源归属：

- 依赖库：Tauri、React、ONNX Runtime、lucide-react 等均为 MIT / Apache-2.0 / ISC 许可，与本项目兼容。
- `src-tauri/resources/wd14_selected_tags.csv`：摘自 [SmilingWolf 的 WD Tagger 系列](https://huggingface.co/SmilingWolf)（Apache-2.0）的标签表，用于本地打标模型输出对齐。
- 本地打标模型权重（WD Tagger / EVA02 系列）不随本仓库或安装包分发，由用户在应用内按需下载，遵循各自模型仓库的许可。
- CUDA / cuDNN 运行库不随本仓库分发，需按 [NVIDIA 官方发行包](https://developer.nvidia.com/cuda-downloads) 的可再分发条款自行获取。
