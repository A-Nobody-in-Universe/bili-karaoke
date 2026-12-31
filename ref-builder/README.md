# 参考曲线生成器（ref-builder）

用同一个 B 站视频的音频生成跟唱评分的参考旋律曲线 `.bkref.json`，配合浏览器扩展「B站跟唱助手」的参考评分。

## 最简单的用法（推荐）

1. 双击本目录的 `start_ref_helper.bat`，弹出黑色窗口即启动本地参考助手（监听 `http://127.0.0.1:8765`，只在本机；窗口保持打开，关闭即停止）。
2. 在浏览器打开要跟唱的 B 站视频页 → 扩展侧边栏「参考旋律」卡片 → 点「一键生成参考」。
3. 等待约 30 秒（首次会下载约 67MB 模型，界面会显示已用秒数），完成后自动绑定到当前视频并切换到参考模式，无需手动保存或导入文件。

生成过程：`yt-dlp` 下载该视频音频 → `audio-separator` + `UVR-MDX-NET-Voc_FT.onnx` 用 GPU（DirectML）分离人声 → YIN 提取逐帧音高 → 返回给扩展存入 IndexedDB（按「路径 + 分 P」绑定）。纯伴奏/无人声视频提取不到参考，请换有原唱人声的版本。

## 命令行用法（可选）

```powershell
# 建议在 ref-builder 目录建虚拟环境并安装依赖（见下方「环境与依赖」）
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# B 站链接或 BV 号（默认自动用 GPU）
.\.venv\Scripts\python.exe build_ref.py "https://www.bilibili.com/video/BV1xx411c7xx" -o song.bkref.json

# 本地音频/视频文件
.\.venv\Scripts\python.exe build_ref.py "D:\MV\歌手 - 歌名.mp4" -o song.bkref.json --separate none

# 需要登录/大会员的视频：提供 cookies.txt
.\.venv\Scripts\python.exe build_ref.py BV1xx411c7xx -o song.bkref.json --cookies cookies.txt
```

`start_ref_helper.bat` 会优先使用 `ref-builder\.venv\Scripts\python.exe`，不存在时使用系统 `python`。

生成后的 `.bkref.json` 可在侧边栏「导入已生成文件」导入。

| 参数 | 说明 |
| --- | --- |
| `-o/--out` | 输出 `.bkref.json` 路径，默认 `reference.bkref.json` |
| `--title` | 参考标题，默认取 B 站标题/文件名 |
| `--shift-ms` | 参考整体时间偏移（毫秒），参考第 0 帧对应视频的该时刻，默认 0（同一视频无需设置） |
| `--separate` | `auto`（默认，audio-separator） / `uvr` / `demucs` / `none` |
| `--device` | `auto`（默认，有 DirectML GPU 用 GPU） / `gpu` / `cpu` |
| `--cookies` | cookies.txt 路径（可选） |
| `--model` | 模型文件名，默认 `UVR-MDX-NET-Voc_FT.onnx` |
| `--model-dir` | 模型缓存目录，默认 `%LOCALAPPDATA%\bili-karaoke-ref\models` |

## 环境与依赖

- Python 3.10+、`ffmpeg` 在 PATH 中（或设置环境变量 `FFMPEG_PATH`）。
- 安装依赖（建议在 `ref-builder` 下建独立虚拟环境，`start_ref_helper.bat` 会自动优先使用它）：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

- GPU 加速：`onnxruntime-directml`（Windows + NVIDIA/AMD 显卡）。`audio-separator` 自带的 DirectML 开关还需 `torch-directml`，该包暂无 Python 3.13 轮子，所以脚本直接把 ONNX Runtime 推理提供者设为 `DmlExecutionProvider`（少量 STFT 运算仍在 CPU）。没有 DirectML 时会自动退回 CPU。
- 首次运行会下载 `UVR-MDX-NET-Voc_FT.onnx`（约 66.8 MB，来自 GitHub Release）并缓存到 `%LOCALAPPDATA%\bili-karaoke-ref\models`；模型参数表也一并缓存（避开部分网络不可达的 raw.githubusercontent.com）。模型下载失败时自动降级为原始音频提取（可用 `--separate none` 强制关闭分离）。
- 实测（Ryzen 5 5500 + RTX 3050，212 秒歌曲）：GPU 分离约 18–20 秒、全流程约 22–30 秒；CPU 分离约 2 分 20 秒（GPU 约 7 倍加速）；伴奏导出约 3.4 MB m4a。B 站音频优先选 103k 流（下载约 1–2 秒，避开高码率流限速）；YIN 提取约 4–7 秒；参考输出约 50 KB。

## 输出格式

```json
{"version":1,"title":"...","source":"bilibili:BV...","duration":234.5,"startMs":0,"hopMs":23.22,"f0":[0,0,440.2,...],"stats":{"frames":9142,"voiced":7268,"voicedRatio":0.795,"vocalSeparated":true,"device":"gpu"}}
```

- 44.1 kHz 单声道，2048 点窗 / 1024 跳步（hopMs≈23.22），75–1100 Hz，响度门限 -42 dBFS，清晰度 ≥ 0.35；无声/间奏帧记 0；有声帧做 5 点中值平滑。

## 本地参考助手接口

`ref_server.py` 仅监听 `127.0.0.1:8765`：

- `GET /health` → `{ok, gpu, modelReady, busy, elapsed, percent, stage, modelDir}`
- `POST /generate` body `{"source": "B站链接或 BV 号", "title": "可选"}` → `{ok, ref: {...}, elapsed, device, stemId}`（只接受 B 站链接；一次一个任务；同时把伴奏导出为 `%LOCALAPPDATA%\bili-karaoke-ref\stems\<stemId>.m4a`，分离失败时 `stemId=null`）
- `POST /separate` 同上请求体 → `{ok, stemId, elapsed, device, bytes}`（只生成/缓存伴奏音轨，供已有参考的视频切换伴奏）
- `GET /stem/<stemId>` → 返回 `audio/mp4` 伴奏音频流（供扩展后台播放）
