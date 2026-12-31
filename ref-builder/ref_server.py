#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""ref_server.py —— 本地参考助手：给浏览器扩展提供「一键生成参考」的本地 HTTP 接口。

启动（双击 start_ref_helper.bat 即可）：
  E:\\KTV\\MaidongKTV\\src\\.venv\\Scripts\\python.exe ref_server.py
只监听 127.0.0.1:8765，不对外网开放。

接口：
  GET  /health   -> {ok, name, version, gpu, busy, modelReady, elapsed}
  POST /generate  body: {"source": "https://www.bilibili.com/video/BV...", "title": "..."}
                  -> {ok, ref: {...bkref.json 内容...}, elapsed, device, error?}
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_ref  # noqa: E402

HOST = "127.0.0.1"
PORT = int(os.environ.get("BKREF_PORT", "8765"))

_state = {
    "busy": False,
    "startedAt": 0.0,
    "source": "",
    "stage": "空闲",
    "stageStart": 0.0,
    "percentBase": 0.0,
    "percent": 0,
}
_lock = threading.Lock()


def model_ready() -> bool:
    path = os.path.join(build_ref.default_model_dir(), build_ref.DEFAULT_SEPARATOR_MODEL)
    return os.path.exists(path) and os.path.getsize(path) > 1024 * 1024


def stems_dir() -> str:
    return os.path.join(os.path.dirname(build_ref.default_model_dir()), "stems")


def stem_id_for(source: str) -> str:
    norm = build_ref.normalize_bilibili((source or "").strip())
    return hashlib.md5(norm.encode("utf-8")).hexdigest()[:16]


def stem_path(stem_id: str) -> str:
    return os.path.join(stems_dir(), f"{stem_id}.m4a")


def _make_progress_log(orig_log, extra_stage: bool = False):
    def _progress_log(msg):
        orig_log(msg)
        try:
            now = time.time()
            if "下载 B 站音频" in msg or "读取本地媒体" in msg:
                _state.update({"stage": "下载音频…", "percentBase": 3.0, "stageStart": now})
            elif "使用 audio-separator" in msg:
                _state.update({"stage": "分离人声…", "percentBase": 12.0, "stageStart": now})
            elif "导出伴奏音轨" in msg:
                _state.update({"stage": "导出伴奏音轨…", "percentBase": 95.0, "stageStart": now})
            elif (not extra_stage) and "提取音高曲线" in msg:
                _state.update({"stage": "提取音高（YIN）…", "percentBase": 90.0, "stageStart": now})
            elif (not extra_stage) and "完成：" in msg:
                _state.update({"stage": "写入参考文件…", "percentBase": 98.0, "stageStart": now})
        except Exception:
            pass

    return _progress_log


def _compute_percent() -> int:
    if not _state["busy"]:
        return 100 if _state.get("percent") == 100 else 0
    base = float(_state.get("percentBase", 0.0))
    stage = _state.get("stage", "")
    elapsed_stage = max(0.0, time.time() - float(_state.get("stageStart") or time.time()))
    if "分离" in stage:
        pct = base + 78.0 * (1.0 - math.exp(-elapsed_stage / 40.0))
        return int(min(90, max(base, pct)))
    if "提取" in stage:
        pct = base + 7.0 * (1.0 - math.exp(-elapsed_stage / 4.0))
        return int(min(98, max(base, pct)))
    return int(min(99, base + min(2.0, elapsed_stage * 0.5)))


def health_payload() -> dict:
    busy = _state["busy"]
    elapsed = round(time.time() - _state["startedAt"], 1) if busy else 0.0
    return {
        "ok": True,
        "name": "bili-karaoke-ref-helper",
        "version": 2,
        "gpu": build_ref.directml_available(),
        "modelReady": model_ready(),
        "busy": busy,
        "elapsed": elapsed,
        "stage": _state["stage"] if busy else "空闲",
        "percent": _compute_percent(),
        "modelDir": build_ref.default_model_dir(),
    }


def valid_source(source: str) -> str:
    s = (source or "").strip()
    if not s:
        raise ValueError("缺少视频链接")
    if build_ref.is_url(s):
        if "bilibili.com/" not in s and "b23.tv/" not in s:
            raise ValueError("只支持 B 站视频链接")
        return s
    if build_ref.BILI_RE.search(s):
        return build_ref.normalize_bilibili(s)
    raise ValueError("只支持 B 站视频链接或 BV 号")


def generate(req: dict) -> dict:
    source = valid_source(req.get("source", ""))
    title = req.get("title") or None
    shift_ms = float(req.get("shiftMs") or 0.0)
    if not _lock.acquire(blocking=False):
        return {"ok": False, "error": "参考助手正忙，请等待当前任务完成"}
    tmpdir = tempfile.mkdtemp(prefix="bkref_out_")
    try:
        t0 = time.time()
        _state.update({
            "busy": True,
            "startedAt": t0,
            "source": source,
            "stage": "准备中…",
            "stageStart": t0,
            "percentBase": 3.0,
            "percent": 0,
        })
        orig_log = build_ref.log
        out_path = os.path.join(tmpdir, "out.bkref.json")
        sid = stem_id_for(source)
        spath = stem_path(sid)
        os.makedirs(stems_dir(), exist_ok=True)
        build_ref.log = _make_progress_log(orig_log, extra_stage=False)
        try:
            data = build_ref.build(source, out_path, title, shift_ms, "auto", None, None, build_ref.DEFAULT_SEPARATOR_MODEL, "auto",
                                   stem_out_path=spath)
        finally:
            build_ref.log = orig_log
        stem_ok = os.path.exists(spath) and os.path.getsize(spath) > 1024
        elapsed = round(time.time() - t0, 1)
        _state.update({"percentBase": 100.0, "percent": 100, "stage": "完成", "stageStart": time.time()})
        device = "gpu" if data.get("stats", {}).get("device") == "gpu" else "cpu"
        return {"ok": True, "ref": data, "elapsed": elapsed, "device": device, "stemId": sid if stem_ok else None}
    except Exception as e:
        traceback.print_exc()
        return {"ok": False, "error": str(e)}
    finally:
        _lock.release()
        _state.update({"busy": False, "stage": "空闲"})
        build_ref.shutil.rmtree(tmpdir, ignore_errors=True)


def separate(req: dict) -> dict:
    """为已有参考的视频单独生成伴奏音轨（缓存为 m4a）。"""
    source = valid_source(req.get("source", ""))
    title = req.get("title") or None
    if not _lock.acquire(blocking=False):
        return {"ok": False, "error": "参考助手正忙，请等待当前任务完成"}
    sid = stem_id_for(source)
    spath = stem_path(sid)
    try:
        t0 = time.time()
        _state.update({
            "busy": True,
            "startedAt": t0,
            "source": source,
            "stage": "准备中…",
            "stageStart": t0,
            "percentBase": 3.0,
            "percent": 0,
        })
        os.makedirs(stems_dir(), exist_ok=True)
        orig_log = build_ref.log
        build_ref.log = _make_progress_log(orig_log, extra_stage=True)
        try:
            info = build_ref.build_stem(source, spath, title=title, cookies=None, model_dir=None,
                                        model_name=build_ref.DEFAULT_SEPARATOR_MODEL, device="auto")
        finally:
            build_ref.log = orig_log
        elapsed = round(time.time() - t0, 1)
        _state.update({"percentBase": 100.0, "percent": 100, "stage": "完成", "stageStart": time.time()})
        return {"ok": True, "stemId": sid, "elapsed": elapsed, "device": info.get("device", "cpu"), "bytes": info.get("bytes", 0)}
    except Exception as e:
        traceback.print_exc()
        return {"ok": False, "error": str(e)}
    finally:
        _lock.release()
        _state.update({"busy": False, "stage": "空闲"})


class Handler(BaseHTTPRequestHandler):
    server_version = "BiliKaraokeRefHelper/2"

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")

    def _json(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _origin_allowed(self) -> bool:
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return (
            origin.startswith("chrome-extension://")
            or origin.startswith("moz-extension://")
            or origin.startswith("http://127.0.0.1")
            or origin.startswith("http://localhost")
        )

    def do_GET(self) -> None:
        if not self._origin_allowed():
            self._json(403, {"ok": False, "error": "forbidden origin"})
            return
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._json(200, health_payload())
            return
        if path.startswith("/stem/"):
            sid = path[len("/stem/"):].strip("/")
            if not re.fullmatch(r"[0-9a-f]{8,32}", sid or ""):
                self._json(400, {"ok": False, "error": "invalid stem id"})
                return
            fp = stem_path(sid)
            if not os.path.exists(fp):
                self._json(404, {"ok": False, "error": "stem not found"})
                return
            try:
                size = os.path.getsize(fp)
                self.send_response(200)
                self.send_header("Content-Type", "audio/mp4")
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self._cors()
                self.end_headers()
                with open(fp, "rb") as f:
                    while True:
                        chunk = f.read(256 * 1024)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:
        if not self._origin_allowed():
            self._json(403, {"ok": False, "error": "forbidden origin"})
            return
        path = self.path.split("?", 1)[0]
        if path not in ("/generate", "/separate"):
            self._json(404, {"ok": False, "error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0 or length > 1024 * 1024:
                raise ValueError("请求体无效")
            raw = self.rfile.read(length)
            req = json.loads(raw.decode("utf-8"))
            if not isinstance(req, dict):
                raise ValueError("请求体无效")
            result = generate(req) if path == "/generate" else separate(req)
            self._json(200, result)
        except Exception as e:
            self._json(400, {"ok": False, "error": str(e)})

    def log_message(self, fmt: str, *args) -> None:
        print(f"[ref-server] {self.address_string()} {fmt % args}", flush=True)


def main() -> int:
    gpu = build_ref.directml_available()
    print("=" * 56, flush=True)
    print("B站跟唱助手 · 本地参考助手已启动", flush=True)
    print(f"监听地址：http://{HOST}:{PORT}", flush=True)
    print(f"人声分离设备：{'GPU (DirectML)' if gpu else 'CPU'}", flush=True)
    print(f"模型目录：{build_ref.default_model_dir()}（已缓存：{'是' if model_ready() else '否，首次生成时自动下载'}）", flush=True)
    print("请保持本窗口打开；关闭窗口即停止服务。", flush=True)
    print("=" * 56, flush=True)
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("已停止", flush=True)
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
