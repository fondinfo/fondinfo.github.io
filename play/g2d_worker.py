#!/usr/bin/env python3
"""
g2d backend for the Fondinfo Pyodide Web Worker playground.
Queues 2D drawing commands and sends them to the browser main thread.
"""

import base64
import js
import math
import time
import traceback
from pyodide.ffi import to_js

type Point = tuple[float, float]
type Color = tuple[float, float, float] | tuple[float, float, float, float]

_size: Point | None = None
_scale: float = 1
_stroke: float = 0
_usr_tick = None
_mouse_pos: Point = (0, 0)
_curr_keys: set[str] = set()
_prev_keys: set[str] = set()
_lclick = False
_rclick = False
_loaded_img: set[str] = set()
_loaded_aud: set[str] = set()
_cmds: list = []
_last_flush: float = 0.0
_BATCH_SIZE = 256
_FLUSH_INTERVAL = 0.016


def _tup(t: tuple, vmin=-math.inf, vmax=math.inf) -> tuple:
    return tuple(min(max(round(v), vmin), vmax) for v in t)


def _rgba(color: Color) -> str:
    c = _tup(color, 0, 255) + (255,)
    return f"rgba({c[0]},{c[1]},{c[2]},{c[3] / 255})"


def _check_canvas() -> None:
    if _size is None:
        raise RuntimeError("Call init_canvas() first")


def _flush() -> None:
    global _last_flush
    if _cmds:
        js._g2d_flush(to_js(_cmds))
        _cmds.clear()
        _last_flush = time.monotonic()


def _emit(cmd: list) -> None:
    _cmds.append(cmd)
    if len(_cmds) >= _BATCH_SIZE or (time.monotonic() - _last_flush) >= _FLUSH_INTERVAL:
        _flush()


def init_canvas(size: Point, scale=1) -> None:
    global _size, _scale, _stroke, _usr_tick, _last_flush
    _size = (size[0], size[1])
    _scale = scale
    _stroke = 0
    _usr_tick = None
    _curr_keys.clear()
    _prev_keys.clear()
    _loaded_img.clear()
    _loaded_aud.clear()
    _cmds.clear()
    _last_flush = time.monotonic()
    _emit(["init", size[0], size[1], scale])
    clear_canvas()
    set_color((127, 127, 127))
    _flush()


def canvas_size() -> Point:
    _check_canvas()
    return _size


def set_color(color: Color, width: float = 0) -> None:
    global _stroke
    _check_canvas()
    _stroke = width
    _emit(["color", _rgba(color), width])


def clear_canvas(background: Color = None) -> None:
    _check_canvas()
    _emit(["clear", _rgba(background) if background else None])


def draw_line(pt1: Point, pt2: Point, width=1) -> None:
    _check_canvas()
    _emit(["line", pt1[0], pt1[1], pt2[0], pt2[1], max(_stroke, width)])


def draw_circle(center: Point, radius: int) -> None:
    _check_canvas()
    _emit(["circle", center[0], center[1], radius, bool(_stroke)])


def draw_rect(pos: Point, size: Point) -> None:
    _check_canvas()
    _emit(["rect", pos[0], pos[1], size[0], size[1], bool(_stroke)])


def draw_text(text: str, center: Point, size: int) -> None:
    _check_canvas()
    _emit(["text", str(text), center[0], center[1], size])


def draw_polygon(points: list[Point]) -> None:
    _check_canvas()
    flat = []
    for x, y in points:
        flat.append(x)
        flat.append(y)
    _emit(["poly", flat, bool(_stroke)])


def load_image(src: str) -> str:
    if src not in _loaded_img:
        url = src
        if not src.startswith("http"):
            try:
                with open(src, "rb") as f:
                    url = "data:image/png;base64," + base64.b64encode(f.read()).decode("ascii")
            except Exception:
                url = "https://fondinfo.github.io/sprites/" + src
        _loaded_img.add(src)
        _emit(["load_img", src, url])
    return src


def draw_image(src: str, pos: Point, clip_pos: Point = None, clip_size: Point = None) -> None:
    _check_canvas()
    load_image(src)
    if clip_pos and clip_size:
        _emit(["img", src, pos[0], pos[1], clip_pos[0], clip_pos[1], clip_size[0], clip_size[1]])
    else:
        _emit(["img", src, pos[0], pos[1]])


def load_audio(src: str) -> str:
    if src not in _loaded_aud:
        url = src
        if not src.startswith("http"):
            with open(src, "rb") as f:
                url = "data:audio/mpeg;base64," + base64.b64encode(f.read()).decode("ascii")
        _loaded_aud.add(src)
        _emit(["load_aud", src, url])
    return src


def play_audio(src: str, loop=False) -> None:
    load_audio(src)
    _emit(["play_aud", src, bool(loop)])


def pause_audio(src: str) -> None:
    load_audio(src)
    _emit(["pause_aud", src])


def mouse_pos() -> Point:
    return _mouse_pos


def update_canvas() -> None:
    global _prev_keys, _lclick, _rclick
    _flush()
    _prev_keys = set(_curr_keys)
    if _lclick:
        _curr_keys.discard("LeftButton")
        _lclick = False
    if _rclick:
        _curr_keys.discard("RightButton")
        _rclick = False


def main_loop(tick=None, fps=30) -> None:
    global _usr_tick
    _usr_tick = tick
    _flush()
    js._g2d_start_loop(float(fps), bool(tick))


def close_canvas() -> None:
    global _size, _usr_tick
    _usr_tick = None
    _size = None
    _cmds.clear()
    js._g2d_close()


def key_pressed(key: str) -> bool:
    return key in _curr_keys - _prev_keys


def key_released(key: str) -> bool:
    return key in _prev_keys - _curr_keys


def current_keys() -> list[str]:
    return list(_curr_keys)


def previous_keys() -> list[str]:
    return list(_prev_keys)


def mouse_clicked() -> bool:
    return key_released("LeftButton")


def mouse_right_clicked() -> bool:
    return key_released("RightButton")


def _run_tick(mx: int, my: int, keys, lclick: bool, rclick: bool) -> None:
    global _mouse_pos, _curr_keys, _lclick, _rclick
    _mouse_pos = (mx, my)
    _curr_keys = set(keys)
    if lclick:
        _curr_keys.add("LeftButton")
        _lclick = True
    if rclick:
        _curr_keys.add("RightButton")
        _rclick = True
    try:
        if _usr_tick:
            _usr_tick()
            update_canvas()
    except Exception:
        traceback.print_exc()
        _flush()


def alert(msg: str = "") -> None:
    _flush()
    js._sync_dialog("alert", str(msg))


def confirm(msg: str = "") -> bool:
    _flush()
    return js._sync_dialog("confirm", str(msg)) == "true"


def prompt(msg: str = "") -> str:
    _flush()
    return js._sync_dialog("prompt", str(msg))
