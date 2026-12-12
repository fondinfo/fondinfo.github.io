/* Fondinfo Playground main-thread controller. */
const _cfg = window.PLAYGROUND_CONFIG || {};
const PYODIDE_URL = new URL(
  _cfg.pyodideUrl || "https://cdn.jsdelivr.net/npm/pyodide@314.0.8/pyodide.mjs",
  location.href
).href;
const PROJECT_URLS = (
  _cfg.projectUrls || [
    "/fondpy/fondinfo.zip",
    "fondinfo.zip",
    "https://fondinfo.github.io/fondpy/fondinfo.zip"
  ]
).map(u => new URL(u, location.href).href);
const G2D_WORKER_URL = new URL(_cfg.g2dWorkerUrl || "g2d_worker.py", location.href).href;

let current_file = "";
let editor = null;
let errorLineHandle = null;
let terminal = null;
let bannerText = "";
let timer = null;  // debounce file save
let ready = false;
let running = false;
let first_load = true;  // keep the terminal banner when the first file is opened

// Worker & SharedArrayBuffer state
let worker = null;
let reqId = 0;
let pending = new Map();
let interruptSab = null;
let interruptBuf = null;
let syncSab = null;
let syncInt32 = null;
let syncBytes = null;
let stopWatchdog = null;
let activeInputCancel = null;

// g2d main-thread canvas & input state
let g2dCanvas = null;
let g2dCtx = null;
let g2dScale = 1;
let g2dStroke = 0;
let g2dLoopActive = false;
let g2dDelay = 1000 / 30;
let g2dLastFrame = 0;
let g2dTickInFlight = false;
let g2dRafId = null;
let g2dMouse = [0, 0];
let g2dKeys = new Set();
let g2dLclick = false;
let g2dRclick = false;
let g2dImages = {};
let g2dAudios = {};
const IS_SAFARI = /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(navigator.userAgent);
const MOUSE_CODES = ["LeftButton", "MiddleButton", "RightButton"];

function set_ready(on) {
  ready = on;
  document.querySelectorAll("h1 button, h1 select, h1 input[type=button]")
    .forEach(el => {
      if (el.id === "clear_button") el.disabled = false;
      else el.disabled = !on;
    });
}
set_ready(false);

function update_run_stop() {
  const active = running || !!g2dCanvas;
  document.getElementById("run_button").style.display = active ? "none" : "inline";
  document.getElementById("clear_button").style.display = active ? "inline" : "none";
}

function clearErrorLine() {
  if (editor && errorLineHandle !== null) {
    editor.removeLineClass(errorLineHandle, "background", "error-line");
    errorLineHandle = null;
  }
}

function markErrorLine(lineNo) {
  if (!editor || !lineNo || lineNo < 1) return;
  clearErrorLine();
  const idx = lineNo - 1;
  if (idx < editor.lineCount()) {
    errorLineHandle = editor.addLineClass(idx, "background", "error-line");
    editor.scrollIntoView({ line: idx, ch: 0 }, 80);
  }
}

if (typeof CodeMirror !== "undefined") {
  CodeMirror.registerHelper("hint", "python", async function (cm) {
    const cur = cm.getCursor();
    const line = cm.getLine(cur.line).slice(0, cur.ch);
    const m = line.match(/([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\.?)$/);
    const expr = m ? m[1] : "";
    const dotIdx = expr.lastIndexOf(".");
    const prefix = dotIdx >= 0 ? expr.slice(dotIdx + 1) : expr;
    const from = CodeMirror.Pos(cur.line, cur.ch - prefix.length);
    const to = cur;

    const candidates = new Set();
    if (ready && !running) {
      try {
        const pyMatches = await rpc("editor_complete", { expr });
        for (const item of pyMatches || []) candidates.add(item);
      } catch {}
    }
    if (dotIdx < 0) {
      const text = cm.getValue();
      const words = text.match(/\b[A-Za-z_]\w*\b/g) || [];
      for (const w of words) {
        if (w !== prefix && w.startsWith(prefix)) candidates.add(w);
      }
    }
    return { list: Array.from(candidates).sort(), from, to };
  });
}

let calltipEl = null;
let calltipTimer = null;
let calltipSeq = 0;
const CALLTIP_DELAY = 400;

function hideCalltip() {
  if (calltipTimer) { clearTimeout(calltipTimer); calltipTimer = null; }
  calltipSeq++;
  if (calltipEl) calltipEl.style.display = "none";
}

function showCalltip(text, left, top) {
  if (!text) { hideCalltip(); return; }
  if (!calltipEl) {
    calltipEl = document.createElement("div");
    calltipEl.id = "calltip";
    document.body.appendChild(calltipEl);
  }
  calltipEl.textContent = text;
  calltipEl.style.left = Math.max(8, Math.min(left, window.innerWidth - 260)) + "px";
  calltipEl.style.top = top + "px";
  calltipEl.style.display = "block";
}

function findOpenCall(textBefore) {
  let depth = 0;
  for (let i = textBefore.length - 1; i >= 0; i--) {
    const ch = textBefore[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) {
        const m = textBefore.slice(0, i).match(/([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*$/);
        return m ? m[1] : null;
      }
      depth--;
    }
  }
  return null;
}

function scheduleCalltip(textBefore, getCoords) {
  if (calltipTimer) { clearTimeout(calltipTimer); calltipTimer = null; }
  const expr = findOpenCall(textBefore);
  if (!expr || !ready || running) {
    hideCalltip();
    return;
  }
  const seq = ++calltipSeq;
  calltipTimer = setTimeout(async () => {
    try {
      const tip = await rpc("calltip", { expr });
      if (seq !== calltipSeq || !tip) return;
      const coords = getCoords();
      if (coords) showCalltip(tip, coords.left, coords.top);
    } catch {}
  }, CALLTIP_DELAY);
}

try {
  editor = CodeMirror(document.getElementById("stdedit"), {
    lineNumbers: true,
    mode: "python",
    indentUnit: 4,
    tabSize: 4,
    matchBrackets: true,
    extraKeys: {
      "Ctrl-Space": "autocomplete",
      "Ctrl-Enter": () => call_script(),
      "Cmd-Enter": () => call_script(),
      "Tab": cm => {
        if (cm.somethingSelected()) {
          cm.execCommand("indentMore");
          return;
        }
        const cur = cm.getCursor();
        const before = cm.getLine(cur.line).slice(0, cur.ch);
        if (/[A-Za-z_]\w*\.?$/.test(before)) {
          cm.execCommand("autocomplete");
        } else {
          cm.execCommand("insertSoftTab");
        }
      },
      "Shift-Tab": "indentLess"
    }
  });
  editor.on("change", (cm, change) => {
    clearErrorLine();
    if (change.origin === "setValue") return;
    if (!timer) timer = setTimeout(save_file, 500);
  });
  editor.on("cursorActivity", cm => {
    const cur = cm.getCursor();
    const before = cm.getLine(cur.line).slice(0, cur.ch);
    scheduleCalltip(before, () => {
      const pos = cm.cursorCoords(true, "page");
      return { left: pos.left, top: pos.bottom + 4 };
    });
  });
  editor.on("focus", () => { if (terminal) terminal.focus(false); });
  editor.on("blur", hideCalltip);
  editor.on("keydown", (cm, e) => { if (e.key === "Escape") hideCalltip(); });
} catch (e) { console.error(e); }

window.addEventListener("pagehide", () => { if (timer) save_file(); });
document.addEventListener("visibilitychange", () => { if (document.hidden && timer) save_file(); });

function editor_text() {
  return editor.getValue().replaceAll("\t", "    ").replaceAll("\u00A0", " ");
}

function echo_term(msg, ...opts) {
  if (!terminal) return;
  terminal.echo(
    String(msg)
      .replaceAll("]]", "&rsqb;&rsqb;")
      .replaceAll("[[", "&lsqb;&lsqb;"),
    ...opts
  );
}

function write(data) {
  const s = String(data);
  console.log(s);
  if (g2dCanvas) {
    const matches = [...s.matchAll(/File "<exec>", line (\d+)/g)];
    if (matches.length) markErrorLine(parseInt(matches.at(-1)[1], 10));
  }
  if (terminal) {
    terminal.echo($.terminal.escape_formatting(s));
  }
}

function fatal_error(e) {
  console.error(e);
  document.getElementById("loading").style.display = "none";
  const msg = "Error: " + (e && e.message ? e.message : e);
  if (terminal) terminal.error($.terminal.escape_formatting(msg));
  else alert(msg);
}

function download_blob(array, name, type) {
  const url = URL.createObjectURL(new Blob([array], { type }));
  const elem = document.createElement("A");
  elem.href = url;
  elem.download = name;
  document.body.appendChild(elem);
  elem.click();
  document.body.removeChild(elem);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function share() {
  if (!current_file) return;
  const text = editor_text();
  try {
    if (navigator.canShare && navigator.canShare({ text })) {
      await navigator.share({ text });
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      alert("Source copied to clipboard");
    }
  } catch (e) {
    if (e.name !== "AbortError") console.error(e);
  }
}

// ---- Worker RPC ----

function rpc(type, args = {}) {
  return new Promise((resolve, reject) => {
    if (!worker) return reject(new Error("Worker not ready"));
    const id = ++reqId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, args });
  });
}

function respondSync(text, cancelled = false) {
  if (!syncInt32 || !syncBytes) return;
  if (cancelled) {
    Atomics.store(syncInt32, 0, 3);
    Atomics.notify(syncInt32, 0);
    return;
  }
  const encoded = new TextEncoder().encode(String(text ?? ""));
  const len = Math.min(encoded.length, syncBytes.length);
  syncBytes.set(encoded.subarray(0, len), 0);
  Atomics.store(syncInt32, 1, len);
  Atomics.store(syncInt32, 0, 2);
  Atomics.notify(syncInt32, 0);
}

function readTerminalInput(msg) {
  return new Promise(resolve => {
    if (!terminal) return resolve({ value: prompt(msg) || "", cancelled: false });
    let done = false;
    const finish = (value, cancelled = false) => {
      if (done) return;
      done = true;
      activeInputCancel = null;
      resolve({ value, cancelled });
    };
    activeInputCancel = () => {
      if (done) return;
      try { terminal.pop(); } catch {}
      finish("", true);
    };
    terminal.resume();
    terminal.read($.terminal.escape_formatting(msg || ""), text => {
      finish(text ?? "", false);
    });
  });
}

async function handleSyncReq(kind, msg) {
  if (kind === "input") {
    const { value, cancelled } = await readTerminalInput(msg);
    respondSync(value, cancelled);
    return;
  }
  // Let the browser paint any flushed g2d drawing before opening a modal dialog
  await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  if (kind === "alert") {
    alert(msg);
    respondSync("");
  } else if (kind === "confirm") {
    respondSync(confirm(msg) ? "true" : "false");
  } else if (kind === "prompt") {
    respondSync(prompt(msg) ?? "");
  } else {
    respondSync("");
  }
}

// ---- g2d main-thread canvas renderer ----

function onG2dKeydown(e) {
  if (e.repeat) return;
  if (activeInputCancel) return;
  if (g2dLoopActive) {
    e.preventDefault();
    e.stopPropagation();
  }
  const key = e.key === " " ? "Spacebar" : e.key;
  g2dKeys.add(key);
  if (key === "Pause") {
    stop_execution();
  }
}

function onG2dKeyup(e) {
  if (activeInputCancel) return;
  if (g2dLoopActive) {
    e.preventDefault();
    e.stopPropagation();
  }
  const key = e.key === " " ? "Spacebar" : e.key;
  g2dKeys.delete(key);
}

function onG2dMousemove(e) {
  if (!g2dCanvas) return;
  const rect = g2dCanvas.getBoundingClientRect();
  g2dMouse = [
    Math.floor((e.clientX - rect.left) / g2dScale),
    Math.floor((e.clientY - rect.top) / g2dScale),
  ];
}

function onG2dMousedown(e) {
  g2dKeys.add(MOUSE_CODES[Math.min(e.button, 2)]);
}

function onG2dMouseup(e) {
  g2dKeys.delete(MOUSE_CODES[Math.min(e.button, 2)]);
}

function onG2dLclick(e) {
  g2dLclick = true;
  e.stopPropagation();
}

function onG2dRclick(e) {
  g2dRclick = true;
  e.preventDefault();
  e.stopPropagation();
}

function closeG2dCanvasUI() {
  g2dLoopActive = false;
  g2dTickInFlight = false;
  if (g2dRafId !== null) {
    cancelAnimationFrame(g2dRafId);
    g2dRafId = null;
  }
  if (g2dCanvas) {
    g2dCanvas.remove();
    g2dCanvas = null;
    g2dCtx = null;
  }
  document.body.removeEventListener("keydown", onG2dKeydown);
  document.body.removeEventListener("keyup", onG2dKeyup);
  g2dKeys.clear();
  g2dLclick = false;
  g2dRclick = false;
  for (const aud of Object.values(g2dAudios)) {
    try { aud.pause(); } catch {}
  }
  g2dImages = {};
  g2dAudios = {};
  update_run_stop();
}

function g2dRafTick(now) {
  if (!g2dLoopActive || !g2dCanvas) return;
  if (!g2dTickInFlight && now - g2dLastFrame >= g2dDelay) {
    g2dLastFrame = now;
    g2dTickInFlight = true;
    const lclick = g2dLclick;
    const rclick = g2dRclick;
    g2dLclick = false;
    g2dRclick = false;
    if (worker) {
      worker.postMessage({
        type: "g2d_tick",
        mx: g2dMouse[0],
        my: g2dMouse[1],
        keys: Array.from(g2dKeys),
        lclick,
        rclick,
      });
    }
  }
  g2dRafId = requestAnimationFrame(g2dRafTick);
}

function drawImageCmd(cmd) {
  const img = g2dImages[cmd[1]];
  if (!img || !g2dCtx) return;
  const doDraw = () => {
    if (!g2dCtx) return;
    if (cmd.length === 8) {
      g2dCtx.drawImage(img, cmd[4], cmd[5], cmd[6], cmd[7], cmd[2], cmd[3], cmd[6], cmd[7]);
    } else {
      g2dCtx.drawImage(img, cmd[2], cmd[3]);
    }
  };
  if (img.complete && img.naturalWidth > 0) {
    doDraw();
  } else if (!g2dLoopActive) {
    img.addEventListener("load", doDraw, { once: true });
  }
}

function applyG2dCmds(cmds) {
  for (const cmd of cmds) {
    switch (cmd[0]) {
      case "init": {
        const [, w, h, scale] = cmd;
        if (!g2dCanvas) {
          g2dCanvas = document.createElement("canvas");
          g2dCanvas.id = "g2d-canvas";
          g2dCanvas.setAttribute(
            "style",
            "background:white; border:1px solid silver; position:absolute; z-index:100; right:40px; top:40px"
          );
          document.body.prepend(g2dCanvas);
          document.body.addEventListener("keydown", onG2dKeydown);
          document.body.addEventListener("keyup", onG2dKeyup);
          g2dCanvas.addEventListener("mousemove", onG2dMousemove);
          g2dCanvas.addEventListener("mousedown", onG2dMousedown);
          g2dCanvas.addEventListener("mouseup", onG2dMouseup);
          g2dCanvas.addEventListener("click", onG2dLclick);
          g2dCanvas.addEventListener("contextmenu", onG2dRclick);
        }
        g2dScale = scale || 1;
        g2dStroke = 0;
        g2dCanvas.width = w * g2dScale;
        g2dCanvas.height = h * g2dScale;
        g2dCtx = g2dCanvas.getContext("2d");
        g2dCtx.setTransform(g2dScale, 0, 0, g2dScale, 0, 0);
        update_run_stop();
        break;
      }
      case "color": {
        if (!g2dCtx) break;
        g2dStroke = g2dCtx.lineWidth = cmd[2];
        g2dCtx.strokeStyle = g2dCtx.fillStyle = cmd[1];
        break;
      }
      case "clear": {
        if (!g2dCtx || !g2dCanvas) break;
        g2dCtx.clearRect(0, 0, g2dCanvas.width / g2dScale, g2dCanvas.height / g2dScale);
        if (cmd[1]) {
          g2dCanvas.style.background = cmd[1];
        }
        break;
      }
      case "line": {
        if (!g2dCtx) break;
        g2dCtx.lineWidth = cmd[5];
        g2dCtx.beginPath();
        g2dCtx.moveTo(cmd[1], cmd[2]);
        g2dCtx.lineTo(cmd[3], cmd[4]);
        g2dCtx.closePath();
        g2dCtx.stroke();
        g2dCtx.lineWidth = g2dStroke;
        break;
      }
      case "circle": {
        if (!g2dCtx) break;
        g2dCtx.beginPath();
        g2dCtx.arc(cmd[1], cmd[2], cmd[3], 0, 2 * Math.PI);
        g2dCtx.closePath();
        if (cmd[4]) g2dCtx.stroke();
        else g2dCtx.fill();
        break;
      }
      case "rect": {
        if (!g2dCtx) break;
        if (cmd[5]) g2dCtx.strokeRect(cmd[1], cmd[2], cmd[3], cmd[4]);
        else g2dCtx.fillRect(cmd[1], cmd[2], cmd[3], cmd[4]);
        break;
      }
      case "text": {
        if (!g2dCtx) break;
        g2dCtx.font = cmd[4] + "px sans-serif";
        g2dCtx.textBaseline = "middle";
        g2dCtx.textAlign = "center";
        g2dCtx.fillText(cmd[1], cmd[2], cmd[3]);
        break;
      }
      case "poly": {
        if (!g2dCtx) break;
        const pts = cmd[1];
        g2dCtx.beginPath();
        for (let i = 0; i < pts.length; i += 2) {
          g2dCtx.lineTo(pts[i], pts[i + 1]);
        }
        g2dCtx.closePath();
        if (cmd[2]) g2dCtx.stroke();
        else g2dCtx.fill();
        break;
      }
      case "load_img": {
        const [, src, url] = cmd;
        if (!g2dImages[src]) {
          const img = new Image();
          if (IS_SAFARI && url.startsWith("http")) img.crossOrigin = "anonymous";
          img.src = url;
          g2dImages[src] = img;
        }
        break;
      }
      case "img": {
        drawImageCmd(cmd);
        break;
      }
      case "load_aud": {
        const [, src, url] = cmd;
        if (!g2dAudios[src]) {
          const aud = new Audio();
          if (IS_SAFARI && url.startsWith("http")) aud.crossOrigin = "anonymous";
          aud.src = url;
          g2dAudios[src] = aud;
        }
        break;
      }
      case "play_aud": {
        const aud = g2dAudios[cmd[1]];
        if (aud) {
          aud.loop = !!cmd[2];
          aud.play().catch(() => {});
        }
        break;
      }
      case "pause_aud": {
        const aud = g2dAudios[cmd[1]];
        if (aud) aud.pause();
        break;
      }
    }
  }
}

// ---- Worker spawn & message handling ----

function handleWorkerMessage(event) {
  const msg = event.data;
  if (msg.id !== undefined) {
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    }
    return;
  }
  switch (msg.type) {
    case "stdout":
    case "stderr":
      write(msg.data);
      break;
    case "repl_stdout":
      echo_term(msg.data, { newline: false });
      break;
    case "repl_repr":
      echo_term(msg.data);
      break;
    case "repl_stderr":
      if (terminal) terminal.error($.terminal.escape_formatting(String(msg.data)));
      break;
    case "sync_req":
      handleSyncReq(msg.kind, msg.msg);
      break;
    case "g2d":
      applyG2dCmds(msg.cmds);
      break;
    case "g2d_loop":
      g2dDelay = 1000 / (msg.fps || 30);
      g2dLastFrame = 0;
      g2dTickInFlight = false;
      g2dLoopActive = !!msg.hasTick;
      if (g2dLoopActive && g2dRafId === null) {
        g2dRafId = requestAnimationFrame(g2dRafTick);
      }
      break;
    case "g2d_tick_done":
      g2dTickInFlight = false;
      if (!running && stopWatchdog) {
        clearTimeout(stopWatchdog);
        stopWatchdog = null;
      }
      break;
    case "g2d_close":
      closeG2dCanvasUI();
      break;
    case "fatal":
      if (terminal) {
        terminal.error("Pyodide has suffered a fatal error: " + msg.data);
      }
      break;
  }
}

function spawnWorker() {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const [, entry] of pending) {
    entry.reject(new Error("Execution stopped"));
  }
  pending.clear();
  if (stopWatchdog) {
    clearTimeout(stopWatchdog);
    stopWatchdog = null;
  }

  if (typeof SharedArrayBuffer !== "undefined" && window.crossOriginIsolated) {
    interruptSab = new SharedArrayBuffer(1);
    interruptBuf = new Uint8Array(interruptSab);
    syncSab = new SharedArrayBuffer(65536);
    syncInt32 = new Int32Array(syncSab, 0, 2);
    syncBytes = new Uint8Array(syncSab, 8);
  } else {
    interruptSab = interruptBuf = syncSab = syncInt32 = syncBytes = null;
  }

  worker = new Worker("worker.js", { type: "module" });
  worker.onmessage = handleWorkerMessage;
  worker.onerror = err => fatal_error(err);
}

async function restartWorker(preserveEditor = true) {
  const savedFile = current_file;
  const savedText = preserveEditor && editor ? editor_text() : null;
  closeG2dCanvasUI();
  if (activeInputCancel) activeInputCancel();
  running = false;
  set_ready(false);
  update_run_stop();
  document.getElementById("loading").style.display = "inline-block";
  spawnWorker();
  try {
    const info = await rpc("init", {
      pyodideUrl: PYODIDE_URL,
      projectUrls: PROJECT_URLS,
      g2dWorkerUrl: G2D_WORKER_URL,
      clean: false,
      startFile: savedFile || start_file(),
      interruptSab,
      syncSab,
    });
    render_file_list(info.entries, savedFile || info.startFile);
    if (preserveEditor && savedFile && savedText !== null) {
      current_file = savedFile;
      await rpc("fs_write_text", { name: savedFile, text: savedText });
    }
    set_ready(true);
    document.getElementById("loading").style.display = "none";
    write("KeyboardInterrupt (worker restarted)");
  } catch (e) {
    fatal_error(e);
  }
}

// ---- File & project operations ----

function start_file() {
  const raw = location.search.substring(1).split("&")
    .find(p => p && !/^noblink(=|$)/.test(p));
  if (!raw) return "main.py";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function render_file_list(entries, selected) {
  const fl = document.querySelector("#file_list");
  fl.innerHTML = "";
  for (const fn of entries) {
    const elem = document.createElement("OPTION");
    elem.value = fn;
    elem.textContent = fn;
    fl.appendChild(elem);
  }
  fl.value = selected !== undefined ? selected : current_file;
}

async function update_file_list() {
  if (!ready) return;
  try {
    const { entries } = await rpc("fs_list");
    render_file_list(entries, current_file);
  } catch (e) {
    console.error(e);
  }
}

async function save_file() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!current_file || !ready) return;
  try {
    await rpc("fs_write_text", { name: current_file, text: editor_text() });
  } catch (e) {
    console.error(e);
  }
}

async function load_file(fn) {
  if (!fn) return;
  try {
    clearErrorLine();
    await save_file();
    const res = await rpc("fs_open", { name: fn });
    if (res.kind === "dir") {
      current_file = "";
      editor.setValue("");
      render_file_list(res.entries, "");
    } else if (res.kind === "binary") {
      download_blob(res.data, fn, "application/octet-stream");
      await update_file_list();
    } else {
      current_file = fn;
      editor.setValue(res.text);
      if (terminal && !first_load) terminal.clear();
      let cwd = res.cwd.substring(10);
      if (cwd.length) cwd += "/";
      if (history && history.replaceState) {
        const path = (cwd + fn).split("/").map(encodeURIComponent).join("/");
        history.replaceState(null, "", `${location.pathname}?${path}`);
      }
      render_file_list(res.entries, current_file);
    }
  } catch (e) {
    console.error(e);
  }
}

async function call_script() {
  if (!ready || running || g2dCanvas) return;
  const scroll = editor.getScrollInfo();
  editor.getInputField().blur();
  const text = editor_text();
  if (text !== editor.getValue()) editor.setValue(text);
  await save_file();
  editor.scrollTo(scroll.left, scroll.top);
  if (!current_file.endsWith(".py")) return;

  if (terminal) {
    terminal.clear();
    terminal.set_prompt(">>> ");
    if (bannerText) echo_term(bannerText);
  }
  write(">>> ## run " + current_file + "\n");

  clearErrorLine();
  running = true;
  update_run_stop();
  try {
    await rpc("repl_clear");
    const res = await rpc("run_script", { code: text, filename: current_file });
    if (res && res.errorLine) markErrorLine(res.errorLine);
  } catch (e) {
    if (e.message !== "Execution stopped") write("Error: " + e.message);
  } finally {
    running = false;
    if (stopWatchdog) {
      clearTimeout(stopWatchdog);
      stopWatchdog = null;
    }
    update_run_stop();
  }
}

function stop_execution() {
  const hadCanvas = !!g2dCanvas;
  const busy = running || g2dTickInFlight;
  if (activeInputCancel) activeInputCancel();

  if (busy) {
    if (!interruptBuf || stopWatchdog) {
      // No SAB, or second STOP click while watchdog is waiting -> hard terminate
      restartWorker(true);
      return;
    }
    interruptBuf[0] = 2;
    if (syncInt32 && Atomics.load(syncInt32, 0) === 1) {
      Atomics.store(syncInt32, 0, 3);
      Atomics.notify(syncInt32, 0);
    }
    if (hadCanvas) closeG2dCanvasUI();
    stopWatchdog = setTimeout(() => {
      if (running || g2dTickInFlight) restartWorker(true);
    }, 1200);
  } else if (hadCanvas) {
    closeG2dCanvasUI();
    rpc("g2d_close").catch(() => {});
  }
}

async function new_file() {
  if (!ready) return;
  let fn = prompt("New file name (trailing “/” for a folder)");
  if (!fn) return;
  try {
    if (fn.endsWith("/")) {
      const { entries } = await rpc("fs_mkdir", { name: fn });
      render_file_list(entries, current_file);
    } else {
      if (!fn.includes(".")) fn += ".py";
      if (await rpc("fs_exists", { name: fn })) {
        alert(`"${fn}" already exists`);
        return;
      }
      await save_file();
      await rpc("fs_write_text", { name: fn, text: "" });
      await load_file(fn);
    }
  } catch (e) {
    console.error(e);
    alert("Cannot create " + fn);
  }
}

async function download_project() {
  if (!ready) return;
  await save_file();
  try {
    const zipData = await rpc("fs_zip_project");
    download_blob(zipData, "project.zip", "application/zip");
  } catch (e) {
    console.error(e);
  }
}

async function load_project(zipBytes) {
  if (!ready) return;
  if (!confirm("Delete *all files* in current project?")) return;
  try {
    closeG2dCanvasUI();
    const info = await rpc("fs_load_project", { zipBytes });
    current_file = "";
    if (history && history.replaceState) history.replaceState(null, "", location.pathname);
    render_file_list(info.entries, info.startFile);
    await load_file(info.startFile);
  } catch (e) {
    console.error(e);
    alert("Invalid project file");
  }
}

function upload_file() {
  const elem = document.getElementById("file");
  const file = elem.files && elem.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const fn = file.name;
    const array = new Uint8Array(reader.result);
    elem.value = "";
    if (fn.toLowerCase().endsWith(".zip")) {
      await load_project(array);
    } else {
      if ((await rpc("fs_exists", { name: fn })) && !confirm(`Replace existing file "${fn}"?`)) return;
      const { entries } = await rpc("fs_write_bytes", { name: fn, bytes: array });
      render_file_list(entries, current_file);
    }
  };
  reader.readAsArrayBuffer(file);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- Terminal (REPL) ----

function create_console(banner) {
  bannerText = banner;
  let term;
  const ps1 = ">>> ";

  async function lock() {
    let resolve;
    const prev = term.ready;
    term.ready = new Promise(res => (resolve = res));
    await prev;
    return resolve;
  }

  async function interpreter(command) {
    const unlock = await lock();
    term.pause();
    try {
      const { prompt } = await rpc("repl_push", { command });
      term.set_prompt(prompt || ps1);
    } catch (e) {
      if (e.message !== "Execution stopped") {
        term.error($.terminal.escape_formatting(String(e.message || e)));
      }
    } finally {
      term.resume();
      await sleep(10);
      unlock();
    }
  }

  term = $("#stdterm").terminal(interpreter, {
    greetings: banner,
    prompt: ps1,
    tabs: 8,
    completionEscape: false,
    height: 200,
    completion: function (command, callback) {
      if (!ready || running) return callback([]);
      rpc("repl_complete", { command })
        .then(res => callback(res || []))
        .catch(() => callback([]));
    },
    keymap: {
      "CTRL+C": async function () {
        if (running || activeInputCancel) {
          stop_execution();
        } else {
          await rpc("repl_clear").catch(() => {});
          term.enter();
          echo_term("KeyboardInterrupt");
          term.set_command("");
          term.set_prompt(ps1);
        }
      },
      TAB: (event, original) => {
        const command = term.before_cursor();
        if (command.trim() === "") {
          term.insert("\t");
          return false;
        }
        return original(event);
      },
    },
  });
  term.resizable({ grid: [10000, 1] });
  term.ready = Promise.resolve();
  terminal = term;
  window.term = term;

  $("#stdterm").on("keyup", e => {
    if (e.key === "Escape" || e.key === "Enter") { hideCalltip(); return; }
    const before = term.before_cursor() || "";
    scheduleCalltip(before, () => {
      const curEl = document.querySelector("#stdterm .cmd-cursor");
      if (!curEl) return null;
      const r = curEl.getBoundingClientRect();
      return { left: r.left + window.scrollX, top: r.bottom + window.scrollY + 4 };
    });
  }).on("focusout", hideCalltip);

  const searchParams = new URLSearchParams(window.location.search);
  if (searchParams.has("noblink")) {
    $(".cmd-cursor").addClass("noblink");
  }
}

// ---- Startup ----

async function main() {
  try {
    const clean = location.href.endsWith("#clean");
    if (clean) {
      history.replaceState(null, "", location.href.substring(0, location.href.length - 6));
    }
    spawnWorker();
    const info = await rpc("init", {
      pyodideUrl: PYODIDE_URL,
      projectUrls: PROJECT_URLS,
      g2dWorkerUrl: G2D_WORKER_URL,
      clean,
      startFile: start_file(),
      interruptSab,
      syncSab,
    });
    create_console(info.banner);
    set_ready(true);
    render_file_list(info.entries, info.startFile);
    await load_file(info.startFile);
    first_load = false;
    document.querySelector("#loading").style.display = "none";
  } catch (e) {
    fatal_error(e);
  }
}

window.console_ready = main();
