# B站跟唱助手（BiliKaraoke）

一个在本机运行的 B 站网页跟唱扩展（Chrome / Edge 116+），配合本地 Python「参考助手」实现：

- 页面右侧边缘悬浮菜单（自动靠边隐藏）：`我要唱歌`、`原声 / 伴奏` 切换与独立音量、跟唱轨道、重计分、录音、设置
- 一键生成参考：从当前 B 站视频下载音频 → GPU（DirectML）分离人声 → YIN 提取音高曲线 → 自动绑定到该视频（按「路径 + 分 P」缓存）
- 跟唱悬浮窗：参考音高条从右向左滚动 + 麦克风音高发光光标 + 实时评分卡；娱乐 / 专业两种模式；可拖动、缩放、折叠
- 麦克风采集与评分在扩展后台（offscreen 文档）运行，关闭侧边栏不中断；支持视频暂停自动关麦、继续播放自动开麦
- 演唱结束弹出 3 秒结果窗（等级 + 总分 + 命中/覆盖/稳定），关闭后视频自动续播；切换视频/刷新/关闭页面等同于结束
- 伴奏切换：`原声` 使用视频自带声音，`伴奏` 静音视频并播放本地分离出的伴奏音轨，自动同步播放进度/倍速/音量
- 麦克风外放监听（可选，独立降噪 + 自适应噪声门）
- 全程本机处理，音频不上传

## 目录结构

```
bili-karaoke-ext/   Chrome/Edge MV3 扩展源码（加载已解压的扩展程序 / 打包发布）
ref-builder/        本地参考助手：参考曲线与伴奏生成器（Python）
README.md           本文件
```

## 快速开始

### 1. 安装扩展

1. 打开 `chrome://extensions`（Edge：`edge://extensions`）→ 开启「开发者模式」。
2. 点「加载已解压的扩展程序」，选择 `bili-karaoke-ext/` 目录。
3. 建议把它固定到工具栏（工具栏图标 / 右键菜单可打开侧边栏设置，侧边栏只是可选设置面板）。

### 2. 安装本地参考助手（用于一键生成参考 / 伴奏）

需要 Python 3.10+ 与 `ffmpeg`（在 PATH 中或设置 `FFMPEG_PATH`）：

```powershell
cd ref-builder
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

- Windows + NVIDIA/AMD 显卡会通过 `onnxruntime-directml` 自动使用 GPU；无 GPU 时回退 CPU（明显更慢）。
- 首次生成会下载约 66.8 MB 的 UVR 分离模型并缓存到 `%LOCALAPPDATA%\bili-karaoke-ref\models`；伴奏音轨缓存到 `%LOCALAPPDATA%\bili-karaoke-ref\stems`（约 3 MB/首）。
- 启动：双击 `ref-builder\start_ref_helper.bat`（常驻黑色窗口，只监听 `127.0.0.1:8765`；关闭窗口即停止）。

### 3. 使用

1. 打开任意 B 站视频页，页面右侧边缘会出现可展开的 🎤 悬浮菜单。
2. 点击「我要唱歌」：视频暂停回到开头 → 检查/生成参考（右下角显示百分比进度）→ 完成后自动开启跟唱轨道与麦克风并从头播放视频。
3. 演唱中可切换 `原声 / 伴奏`、调音量、暂停视频（自动关麦，继续播放自动开麦）；唱完自动关闭轨道与麦克风并弹出 3 秒结果窗，结果窗关闭后视频自动续播。
4. 在侧边栏（可选）可设置麦克风设备、麦克风外放、命中阈值 ±100/±50 音分、评分开关、参考导入/清除、录音（WAV）与历史成绩。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `storage` | 保存设备/音量/悬浮窗与菜单位置/参考记录元数据 |
| `sidePanel` | 可选的侧边栏设置面板 |
| `contextMenus` | 右键工具栏图标「打开 B站跟唱助手设置」 |
| `offscreen` | 后台音频引擎（麦克风采集、评分、伴奏播放），保证关闭侧边栏后继续工作 |
| 主机权限 `bilibili.com` | 注入内容脚本（菜单、悬浮窗、同步视频进度） |
| 主机权限 `http://127.0.0.1:8765/*` | 访问本机参考助手（生成参考/伴奏、读取进度与伴奏音轨） |

扩展不发起任何其他网络请求，不上传音频或视频。

## 测试

```powershell
# 扩展算法单元测试（Node 18+）
node --test bili-karaoke-ext/tests
```

## 说明与限制

- 参考/伴奏依赖本地参考助手运行，纯伴奏或无人声视频无法提取人声参考/伴奏；和声或混响很重的歌曲分离出的伴奏可能残留少量人声。
- 仅匹配 `bilibili.com` 网页；B 站播放器 DOM 大改时可能需要更新 `bili-karaoke-ext/content.js` 中的 `video` 选择器。
- 详细说明见 [bili-karaoke-ext/README.md](bili-karaoke-ext/README.md) 与 [ref-builder/README.md](ref-builder/README.md)。

## 第三方与声明

- 参考分离使用开源项目 `audio-separator`（UVR MDX-Net 模型）；音频下载使用 `yt-dlp`；音频编码使用 `ffmpeg`。
- 本项目仅供个人学习与练唱，请遵守 B 站服务条款与版权法规，不要下载、传播未经授权的音视频。
