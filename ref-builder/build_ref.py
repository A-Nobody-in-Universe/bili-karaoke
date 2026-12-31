#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""build_ref.py —— 从 B 站视频（或本地音频/视频）生成跟唱评分参考曲线 .bkref.json

流程：
  1. 音频获取：输入 B 站链接 / BV 号时用 yt-dlp 下载音频并按 ffmpeg 重采样为 44.1 kHz 单声道 WAV；
     输入本地文件时直接用 ffmpeg 提取。B 站下载的音频与视频时间轴一致（从 0 秒开始）。
  2. 人声分离：用 audio-separator（UVR ONNX 模型，首次运行自动下载模型）把原唱人声从伴奏中分离；
     可用 --separate none 跳过，或分离失败时自动降级为原始音频。
  3. 提取音高：YIN（差分函数 + CMNDF + 抛物线插值，75–1100 Hz），逐帧 2048 点窗 / 1024 跳步（约 23.2 ms），
     与扩展 shared/audio-core.js 的口径一致；无声帧（间奏/换气/纯伴奏）记为 0。
  4. 输出 .bkref.json（version=1，hopMs=23.22，f0 为 Hz 数组，0=无声）。

示例：
  python build_ref.py "https://www.bilibili.com/video/BV1xx411c7xx" -o song.bkref.json
  python build_ref.py "D:\\MV\\歌手 - 歌名.mp4" -o local.bkref.json --separate none
  python build_ref.py BV1xx411c7xx --shift-ms 0 --title "歌名"
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import numpy as np

SR = 44100
ANALYSIS_WIN = 2048
ANALYSIS_HOP = 1024
FMIN = 75.0
FMAX = 1100.0
VOICE_GATE_DB = -42.0
VOICED_CLARITY = 0.35
HOP_MS = ANALYSIS_HOP / SR * 1000.0  # 23.21995...

BILI_RE = re.compile(r"(?:bilibili\.com/video/|^)(BV[0-9A-Za-z]{10})")


def log(msg: str) -> None:
    print(f"[build_ref] {msg}", flush=True)


def find_ffmpeg() -> str:
    exe = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg")
    if exe and os.path.exists(exe):
        return exe
    for c in (
        r"C:\ffmpeg\bin\ffmpeg.exe",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
    ):
        if c and os.path.exists(c):
            return c
    raise RuntimeError("找不到 ffmpeg，请先安装并加入 PATH（或设置环境变量 FFMPEG_PATH）")


def run(cmd: list[str], cwd: str | None = None, timeout: int | None = None) -> subprocess.CompletedProcess:
    log("执行：" + " ".join(str(c) for c in cmd[:6]) + (" ..." if len(cmd) > 6 else ""))
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    if p.returncode != 0:
        tail = (p.stderr or p.stdout or "").strip()[-1500:]
        raise RuntimeError(f"命令失败（退出码 {p.returncode}）：{tail}")
    return p


def is_url(s: str) -> bool:
    return s.startswith("http://") or s.startswith("https://")


def normalize_bilibili(s: str) -> str:
    if is_url(s):
        return s
    m = BILI_RE.search(s)
    if m:
        return f"https://www.bilibili.com/video/{m.group(1)}"
    return s


def download_bilibili_audio(url: str, workdir: str, cookies: str | None = None) -> tuple[str, str, str]:
    """用 yt-dlp 下载 B 站音频，返回 (44.1k 单声道 wav 路径, 标题, 来源标识)。"""
    import yt_dlp  # 延迟导入，便于 --separate none 模式下也能给出清晰错误

    out_tpl = os.path.join(workdir, "src_audio.%(ext)s")
    opts = {
        # 优先 103k 左右的音频流（足够音高提取）；B 站最高码率音频在部分网络下会被严重限速
        "format": "ba[abr<=120]/ba",
        "outtmpl": out_tpl,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "retries": 8,
        "fragment_retries": 8,
        "socket_timeout": 20,
        "http_headers": {"Referer": "https://www.bilibili.com/"},
    }
    if cookies:
        opts["cookiefile"] = cookies
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        title = info.get("title") or "B站视频"
        vid = info.get("id") or ""
        src = f"bilibili:{vid}" if vid else "bilibili"
        path = ydl.prepare_filename(info)
    if not os.path.exists(path):
        found = [f for f in os.listdir(workdir) if f.startswith("src_audio.")]
        if not found:
            raise RuntimeError("yt-dlp 未生成音频文件")
        path = os.path.join(workdir, found[0])
    return to_wav(path, os.path.join(workdir, "source.wav")), title, src


def to_wav(src: str, dst: str) -> str:
    ff = find_ffmpeg()
    run([ff, "-y", "-i", src, "-vn", "-ac", "1", "-ar", str(SR), "-acodec", "pcm_s16le", dst])
    return dst


DEFAULT_SEPARATOR_MODEL = "UVR-MDX-NET-Voc_FT.onnx"
MODEL_META_RELEASE = "https://github.com/nomadkaraoke/python-audio-separator/releases/download/model-configs"


def default_model_dir() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "bili-karaoke-ref", "models")


def ensure_separator_model_meta(model_dir: str) -> None:
    """audio-separator 加载 MDX 模型时会从 raw.githubusercontent.com 拉取模型参数表，
    该域名在部分网络不可达；这里预先从 GitHub Release 镜像下载同名文件放到模型目录，使其跳过远程拉取。"""
    import requests

    os.makedirs(model_dir, exist_ok=True)
    for name in ("mdx_model_data.json", "vr_model_data.json", "download_checks.json"):
        dst = os.path.join(model_dir, name)
        if os.path.exists(dst) and os.path.getsize(dst) > 100:
            continue
        url = f"{MODEL_META_RELEASE}/{name}"
        try:
            r = requests.get(url, timeout=40)
            if r.status_code == 200 and len(r.content) > 100:
                with open(dst, "wb") as f:
                    f.write(r.content)
                log(f"已缓存模型元数据 {name}（{len(r.content)} 字节）")
            else:
                log(f"警告：模型元数据 {name} 获取失败（HTTP {r.status_code}）")
        except Exception as e:
            log(f"警告：模型元数据 {name} 获取失败：{e}")


def directml_available() -> bool:
    try:
        import onnxruntime as ort

        return "DmlExecutionProvider" in ort.get_available_providers()
    except Exception:
        return False


def separate_vocals(wav_path: str, workdir: str, mode: str, model_dir: str, model_name: str,
                    device: str = "auto") -> tuple[str | None, str | None, bool]:
    """返回 (分离后的人声 wav 路径或 None, 伴奏 wav 路径或 None, 是否实际使用了 GPU)。"""
    if mode == "none":
        return None, None, False
    if mode == "demucs":
        try:
            log("使用 demucs 分离人声（CPU/GPU）...")
            run([sys.executable, "-m", "demucs", "--two-stems", "vocals", "-n", "htdemucs", "-o", os.path.join(workdir, "demucs"), wav_path])
            base = os.path.splitext(os.path.basename(wav_path))[0]
            voc = os.path.join(workdir, "demucs", "htdemucs", base, "vocals.wav")
            inst = os.path.join(workdir, "demucs", "htdemucs", base, "no_vocals.wav")
            if os.path.exists(voc):
                return voc, (inst if os.path.exists(inst) else None), False
        except Exception as e:
            log(f"demucs 分离失败，降级为原始音频：{e}")
        return None, None, False

    # 默认 auto / uvr：audio-separator（UVR MDX-NET ONNX 模型）
    try:
        from audio_separator.separator import Separator
    except Exception as e:
        log(f"未安装 audio-separator（{e}），跳过人声分离")
        return None, None, False
    out_dir = os.path.join(workdir, "uvr")
    os.makedirs(out_dir, exist_ok=True)

    has_gpu = directml_available()
    use_gpu = device != "cpu" and has_gpu
    if device == "gpu" and not has_gpu:
        log("警告：未检测到 DirectML GPU（NVIDIA/AMD 显卡需安装 onnxruntime-directml），改用 CPU")
    if device == "auto" and not has_gpu:
        log("未检测到 DirectML GPU，使用 CPU 分离（可安装 onnxruntime-directml 启用 GPU 加速）")

    def run_sep(gpu: bool) -> tuple[list, bool]:
        ensure_separator_model_meta(model_dir)
        sep = Separator(
            output_dir=out_dir,
            output_format="WAV",
            model_file_dir=model_dir,
            use_directml=False,
        )
        if gpu:
            # audio-separator 的 DirectML 探测额外依赖 torch-directml（暂无 Python 3.13 轮子），
            # 这里直接把 ONNX Runtime 的推理提供者设为 DmlExecutionProvider；STFT 等少量 torch 运算仍在 CPU。
            import onnxruntime as ort

            if "DmlExecutionProvider" in ort.get_available_providers():
                sep.onnx_execution_provider = ["DmlExecutionProvider", "CPUExecutionProvider"]
            else:
                log("警告：DmlExecutionProvider 不可用，回退 CPU")
                gpu = False
        log(f"使用 audio-separator 分离人声（模型 {model_name}，设备：{'GPU DirectML' if gpu else 'CPU'}，首次运行会下载约 67MB 模型到 {model_dir}）...")
        sep.load_model(model_name)
        return sep.separate(wav_path), gpu

    try:
        try:
            outputs, used_gpu = run_sep(use_gpu)
        except Exception as e:
            if use_gpu:
                log(f"GPU 人声分离失败（{e}），改用 CPU 重试...")
                outputs, used_gpu = run_sep(False)
            else:
                raise
        log("分离输出：" + ", ".join(str(o) for o in outputs))
        # 取含 Vocals 的输出；否则取第一个输出（部分模型只输出伴奏+人声两轨）
        voc = None
        for o in outputs:
            name = os.path.basename(str(o)).lower()
            if "vocal" in name and not name.endswith("instrumental.wav"):
                voc = str(o)
                break
        if voc is None and outputs:
            voc = str(outputs[0])
        if voc is None:
            raise RuntimeError("分离未产生输出文件")
        if not os.path.isabs(voc):
            voc = os.path.join(out_dir, voc)
        if not os.path.exists(voc):
            raise RuntimeError(f"分离输出不存在：{voc}")
        inst = None
        for o in outputs:
            name = os.path.basename(str(o)).lower()
            if "instrumental" in name:
                cand = str(o)
                if not os.path.isabs(cand):
                    cand = os.path.join(out_dir, cand)
                if os.path.exists(cand) and os.path.abspath(cand) != os.path.abspath(voc):
                    inst = cand
                break
        return voc, inst, used_gpu
    except Exception as e:
        log(f"audio-separator 分离失败，降级为原始音频：{e}")
        return None, None, False


def read_wav_mono(path: str) -> np.ndarray:
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        nch = w.getnchannels()
        sw = w.getsampwidth()
        raw = w.readframes(w.getnframes())
    if sw != 2:
        raise RuntimeError(f"期望 16-bit WAV，实际采样位宽 {sw * 8}")
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        x = x.reshape(-1, nch).mean(axis=1)
    if sr != SR:
        raise RuntimeError(f"期望采样率 {SR}，实际 {sr}")
    return x


def yin_f0(frame: np.ndarray, sr: int = SR, fmin: float = FMIN, fmax: float = FMAX, threshold: float = 0.15):
    """与扩展 shared/audio-core.js 同口径的 YIN（FFT 加速差分函数），返回 (f0 或 None, clarity)。"""
    n = frame.shape[0]
    w = n >> 1
    tau_min = max(2, int(sr / fmax))
    tau_max = min(int(sr / fmin), w - 1)
    if tau_max <= tau_min:
        return None, 0.0
    # 差分函数 d(tau) = sum_{j<w} (x[j] - x[j+tau])^2
    #   = e_a + e_b(tau) - 2 * c(tau)，c 为互相关，用 FFT 计算
    a = frame[:w]
    b = frame[:w + tau_max]
    need = w + b.shape[0] - 1
    L = 1
    while L < need:
        L <<= 1
    fa = np.fft.rfft(a, L)
    fb = np.fft.rfft(b[::-1], L)
    conv = np.fft.irfft(fa * fb, L)
    offset = b.shape[0] - 1
    c = conv[offset: offset + tau_max + 1]
    e_a = float(np.dot(a, a))
    cs = np.concatenate(([0.0], np.cumsum(b * b)))
    taus = np.arange(tau_max + 1)
    e_b = cs[taus + w] - cs[taus]
    d = np.maximum(e_a + e_b - 2.0 * c, 0.0)
    d[0] = 0.0

    # 累积均值归一化 CMNDF
    cmndf = np.ones(tau_max + 1, dtype=np.float64)
    cum = np.cumsum(d[1:])
    tt = np.arange(1, tau_max + 1, dtype=np.float64)
    safe_cum = np.where(cum > 1e-12, cum, 1.0)
    cmndf[1:] = np.where(cum > 1e-12, d[1:] * tt / safe_cum, 1.0)

    sub = cmndf[tau_min: tau_max + 1]
    below = np.where(sub < threshold)[0]
    if below.size:
        tau = tau_min + int(below[0])
        while tau + 1 <= tau_max and cmndf[tau + 1] < cmndf[tau]:
            tau += 1
    else:
        tau = tau_min + int(np.argmin(sub))
    y0 = d[tau - 1]
    y1 = d[tau]
    y2 = d[tau + 1] if tau + 1 < d.shape[0] else d[tau]
    denom = y0 - 2 * y1 + y2
    shift = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-12 else 0.0
    shift = max(-1.0, min(1.0, shift))
    f0 = sr / (tau + shift)
    clarity = min(1.0, max(0.0, 1.0 - float(cmndf[tau])))
    if not math.isfinite(f0) or f0 < fmin or f0 > fmax:
        return None, clarity
    return float(f0), clarity


def extract_curve(x: np.ndarray, sr: int = SR) -> tuple[list[float], dict]:
    n = x.shape[0]
    n_frames = max(0, (n - ANALYSIS_WIN) // ANALYSIS_HOP + 1)
    f0s = [0.0] * n_frames
    voiced = 0
    lo, hi = 0, ANALYSIS_WIN
    for i in range(n_frames):
        frame = x[lo:hi].astype(np.float64)
        lo += ANALYSIS_HOP
        hi += ANALYSIS_HOP
        rms = float(np.sqrt(np.mean(frame * frame)))
        rms_db = 20.0 * math.log10(max(rms, 1e-9))
        if rms_db < VOICE_GATE_DB:
            continue
        f0, clarity = yin_f0(frame, sr)
        if f0 is not None and clarity >= VOICED_CLARITY:
            f0s[i] = f0
            voiced += 1

    # 八度误判纠正：与 ±350ms 局部中位音高相差 8.5~15.5 半音时折回最近八度
    hops_ms = ANALYSIS_HOP / SR * 1000.0
    v_idx = [i for i in range(n_frames) if f0s[i] > 0]
    if v_idx:
        mids = [69.0 + 12.0 * math.log2(f0s[i] / 440.0) for i in v_idx]
        win_frames = 350.0 / hops_ms
        corrected = list(mids)
        l = 0
        r = -1
        mlen = len(v_idx)
        for k in range(mlen):
            center = v_idx[k]
            while l < k and center - v_idx[l] > win_frames:
                l += 1
            if r < k:
                r = k
            while r + 1 < mlen and v_idx[r + 1] - center <= win_frames:
                r += 1
            vals = sorted(mids[l: r + 1])
            med = vals[len(vals) // 2]
            diff = mids[k] - med
            if 8.5 <= abs(diff) <= 15.5:
                corrected[k] = mids[k] - 12.0 * round(diff / 12.0)
        for k, i in enumerate(v_idx):
            f0s[i] = 440.0 * (2.0 ** ((corrected[k] - 69.0) / 12.0))

    # 去掉过短的有声孤岛（<3 帧 ≈70ms 的噪声/辅音毛刺）
    i = 0
    while i < n_frames:
        if f0s[i] > 0:
            j = i
            while j < n_frames and f0s[j] > 0:
                j += 1
            if j - i < 3:
                for k in range(i, j):
                    f0s[k] = 0.0
            i = j
        else:
            i += 1
    voiced = sum(1 for v in f0s if v > 0)

    # 中值平滑（仅在有声帧上，抑制颤音/毛刺），保持无声帧为 0
    sm = list(f0s)
    k = 2
    for i in range(n_frames):
        if f0s[i] <= 0:
            continue
        vals = [f0s[j] for j in range(max(0, i - k), min(n_frames, i + k + 1)) if f0s[j] > 0]
        if vals:
            vals.sort()
            sm[i] = round(vals[len(vals) // 2], 1)
    stats = {"frames": n_frames, "voiced": voiced, "voicedRatio": (voiced / n_frames) if n_frames else 0.0}
    return sm, stats


def export_stem_m4a(src_wav: str, out_path: str) -> bool:
    """把伴奏 wav 转成体积较小的 AAC m4a（约 128kbps），供扩展本地播放。"""
    try:
        log("导出伴奏音轨…")
        ff = find_ffmpeg()
        Path(out_path).parent.mkdir(parents=True, exist_ok=True)
        run([ff, "-y", "-i", src_wav, "-vn", "-c:a", "aac", "-b:a", "128k", out_path])
        return os.path.exists(out_path) and os.path.getsize(out_path) > 1024
    except Exception as e:
        log(f"导出伴奏音轨失败：{e}")
        return False


def build(source: str, out_path: str, title: str | None, shift_ms: float, separate: str, cookies: str | None,
          model_dir: str | None = None, model_name: str = DEFAULT_SEPARATOR_MODEL, device: str = "auto",
          stem_out_path: str | None = None) -> dict:
    workdir = tempfile.mkdtemp(prefix="bkref_")
    try:
        if not model_dir:
            model_dir = default_model_dir()
        src_id = ""
        if is_url(normalize_bilibili(source)) or BILI_RE.search(source):
            url = normalize_bilibili(source)
            log(f"下载 B 站音频：{url}")
            wav, dl_title, src_id = download_bilibili_audio(url, workdir, cookies)
            if not title:
                title = dl_title
        else:
            p = Path(source)
            if not p.exists():
                raise RuntimeError(f"输入文件不存在：{source}")
            log(f"读取本地媒体：{source}")
            wav = to_wav(str(p), os.path.join(workdir, "source.wav"))
            src_id = p.name
            if not title:
                title = p.stem

        t_start = time.time()
        voc, inst, used_gpu = separate_vocals(wav, workdir, separate, model_dir, model_name, device)
        stem_ok = False
        if stem_out_path and inst and os.path.exists(inst):
            stem_ok = export_stem_m4a(inst, stem_out_path)
        use = voc or wav
        log(f"提取音高曲线（{'分离人声' if voc else '原始音频'}）：{os.path.basename(use)}")
        x = read_wav_mono(use)
        duration = len(x) / SR
        f0s, stats = extract_curve(x)
        log(f"完成：{stats['frames']} 帧，有声 {stats['voiced']} 帧（{stats['voicedRatio'] * 100:.1f}%），耗时 {time.time() - t_start:.1f}s")

        if shift_ms:
            # 正 shift 表示参考整体后移（参考第 0 帧对应视频 shift_ms 毫秒）
            start_ms = float(shift_ms)
        else:
            start_ms = 0.0
        data = {
            "version": 1,
            "title": title or "",
            "source": src_id,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "duration": round(duration, 2),
            "startMs": start_ms,
            "hopMs": round(HOP_MS, 5),
            "f0": f0s,
            "stats": {
                "frames": stats["frames"],
                "voiced": stats["voiced"],
                "voicedRatio": round(stats["voicedRatio"], 4),
                "vocalSeparated": bool(voc),
                "separator": separate,
                "device": "gpu" if used_gpu else "cpu",
                "stemExported": bool(stem_ok),
            },
        }
        out = Path(out_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        with open(out, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        log(f"已写入：{out}（{out.stat().st_size / 1024:.1f} KB）")
        return data
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def build_stem(source: str, stem_out_path: str, title: str | None = None, cookies: str | None = None,
               model_dir: str | None = None, model_name: str = DEFAULT_SEPARATOR_MODEL, device: str = "auto") -> dict:
    """只生成伴奏音轨（m4a），用于给已有参考的视频补伴奏。"""
    workdir = tempfile.mkdtemp(prefix="bkstem_")
    try:
        if not model_dir:
            model_dir = default_model_dir()
        if is_url(normalize_bilibili(source)) or BILI_RE.search(source):
            url = normalize_bilibili(source)
            log(f"下载 B 站音频：{url}")
            wav, dl_title, _src_id = download_bilibili_audio(url, workdir, cookies)
        else:
            p = Path(source)
            if not p.exists():
                raise RuntimeError(f"输入文件不存在：{source}")
            log(f"读取本地媒体：{source}")
            wav = to_wav(str(p), os.path.join(workdir, "source.wav"))
        t0 = time.time()
        _voc, inst, used_gpu = separate_vocals(wav, workdir, "auto", model_dir, model_name, device)
        if not inst or not os.path.exists(inst):
            raise RuntimeError("未能分离出伴奏音轨（可能视频无人声或模型分离失败）")
        if not export_stem_m4a(inst, stem_out_path):
            raise RuntimeError("导出伴奏音轨失败")
        return {"ok": True, "device": "gpu" if used_gpu else "cpu", "bytes": os.path.getsize(stem_out_path), "elapsed": round(time.time() - t0, 1)}
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="从 B 站视频/本地音频生成跟唱评分参考曲线 .bkref.json")
    ap.add_argument("source", help="B 站视频链接、BV 号，或本地音频/视频文件路径")
    ap.add_argument("-o", "--out", default="reference.bkref.json", help="输出 .bkref.json 路径（默认 reference.bkref.json）")
    ap.add_argument("--title", default=None, help="参考标题（默认取 B 站标题/文件名）")
    ap.add_argument("--shift-ms", type=float, default=0.0, help="参考整体时间偏移（毫秒；参考第 0 帧对应视频的该时刻，默认 0）")
    ap.add_argument("--separate", choices=["auto", "uvr", "demucs", "none"], default="auto", help="人声分离方式（默认 auto：audio-separator，失败降级原始音频）")
    ap.add_argument("--cookies", default=None, help="可选：cookies.txt 路径（B 站需要登录/大会员的视频）")
    ap.add_argument("--model", default=DEFAULT_SEPARATOR_MODEL, help=f"audio-separator 模型文件名（默认 {DEFAULT_SEPARATOR_MODEL}）")
    ap.add_argument("--model-dir", default=None, help=f"模型缓存目录（默认 {default_model_dir()}）")
    ap.add_argument("--device", choices=["auto", "gpu", "cpu"], default="auto", help="人声分离设备（默认 auto：有 DirectML GPU 用 GPU，否则 CPU）")
    args = ap.parse_args(argv)
    try:
        build(args.source, args.out, args.title, args.shift_ms, args.separate, args.cookies, args.model_dir, args.model, args.device)
    except Exception as e:
        log(f"失败：{e}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
