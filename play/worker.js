/* Pyodide Web Worker for the Fondinfo Playground. */
"use strict";

let pyodide = null;
let interruptBuf = null;
let syncInt32 = null;
let syncBytes = null;

let pyconsole = null;
let await_fut = null;
let repr_shorten = null;
let clear_console = null;
let banner = "";
let g2dWorkerCode = "";

function postOut(type, data) {
  self.postMessage({ type, data });
}

function runPy(code, vars = {}) {
  const globals = pyodide.globals.get("dict")();
  try {
    for (const [k, v] of Object.entries(vars)) globals.set(k, v);
    return pyodide.runPython(code, { globals });
  } finally {
    globals.destroy();
  }
}

function syncFs(populate = false) {
  return new Promise(resolve => {
    pyodide.FS.syncfs(populate, err => {
      if (err) console.error("Error syncing IDBFS", err);
      resolve();
    });
  });
}

function flushG2d() {
  if (!pyodide) return;
  try {
    runPy(`
      import sys
      g = sys.modules.get("g2d")
      if g is not None and hasattr(g, "_flush"):
        g._flush()
    `);
  } catch (e) {
    console.error("g2d flush error:", e);
  }
}

// Bridge functions called by Python (g2d_worker.py and builtins.input)
self._g2d_flush = cmds => {
  const arr = Array.isArray(cmds) ? cmds : cmds.toJs();
  self.postMessage({ type: "g2d", cmds: arr });
};

self._g2d_start_loop = (fps, hasTick) => {
  self.postMessage({ type: "g2d_loop", fps, hasTick });
};

self._g2d_close = () => {
  self.postMessage({ type: "g2d_close" });
};

self._sync_dialog = (kind, msg) => {
  if (!syncInt32) {
    postOut(
      "stderr",
      `[Warning: "${kind}()" richiede SharedArrayBuffer / cross-origin isolation]\n`
    );
    return "";
  }
  Atomics.store(syncInt32, 0, 1); // 1 = waiting
  self.postMessage({ type: "sync_req", kind, msg: String(msg ?? "") });
  while (true) {
    const st = Atomics.load(syncInt32, 0);
    if (st === 2) break; // 2 = ready
    if (st === 3 || (interruptBuf && interruptBuf[0] !== 0)) {
      Atomics.store(syncInt32, 0, 0);
      if (interruptBuf && interruptBuf[0] === 0) interruptBuf[0] = 2;
      return "";
    }
    Atomics.wait(syncInt32, 0, 1, 100);
  }
  const len = Atomics.load(syncInt32, 1);
  const text = new TextDecoder().decode(syncBytes.slice(0, len));
  Atomics.store(syncInt32, 0, 0);
  return text;
};

function isTextFile(fn) {
  try {
    if (!pyodide.FS.analyzePath(fn).exists) return true;
    new TextDecoder("utf-8", { fatal: true }).decode(pyodide.FS.readFile(fn));
    return true;
  } catch {
    return false;
  }
}

function listFiles() {
  const cwd = pyodide.FS.cwd();
  const files = pyodide.FS.readdir("./");
  files.sort();
  const excl = cwd === "/fondinfo" ? [".", ".."] : ["."];
  const entries = [];
  for (let fn of files) {
    if (excl.includes(fn)) continue;
    const { mode } = pyodide.FS.lookupPath(fn).node;
    if (pyodide.FS.isDir(mode)) fn += "/";
    entries.push(fn);
  }
  return { cwd, entries };
}

function clearProject() {
  runPy(`
    import os, shutil
    os.chdir("/fondinfo")
    for f in os.listdir("/fondinfo"):
      p = os.path.join("/fondinfo", f)
      if os.path.isdir(p):
        shutil.rmtree(p)
      else:
        os.remove(p)
  `);
}

function setupFondinfo(startFile) {
  runPy(
    `
    import os, sys, zipfile
    os.chdir("/fondinfo")
    keep = ("/", ".", "/fondinfo")
    sys.path = list(keep) + [p for p in sys.path if p not in keep]
    with zipfile.ZipFile("/fondinfo.zip") as zip_ref:
      if not os.listdir():
        zip_ref.extractall()
    with open("/g2d.py", "w", encoding="utf-8") as f:
      f.write(g2d_code)
    `,
    { g2d_code: g2dWorkerCode }
  );
  pyodide.runPython(`
    from sys import modules
    if "__saved_names__" not in dir():
      __saved_names__ = (set(dir()) | set(modules) | {"__saved_names__", "name"}) - {"modules"}
  `);
  const parts = (startFile || "main.py").split("/").filter(s => s && s !== "." && s !== "..");
  const fn = parts.pop() || "main.py";
  if (parts.length) {
    try {
      pyodide.FS.chdir("/fondinfo/" + parts.join("/"));
    } catch (e) {
      console.error(e);
    }
  }
  return fn;
}

function setupConsole() {
  const namespace = pyodide.globals.get("dict")();
  pyodide.runPython(
    `
    import sys
    from pyodide.ffi import to_js
    from pyodide.console import PyodideConsole, repr_shorten, BANNER
    import __main__
    import builtins
    sys.set_int_max_str_digits(0)
    BANNER = "Welcome to the Pyodide terminal emulator 🐍\\n" + BANNER
    pyconsole = PyodideConsole(__main__.__dict__)
    async def await_fut(fut):
      res = await fut
      if res is not None:
        builtins._ = res
      return to_js([res], depth=1)
    def clear_console():
      pyconsole.buffer = []
    `,
    { globals: namespace }
  );
  repr_shorten = namespace.get("repr_shorten");
  banner = namespace.get("BANNER");
  await_fut = namespace.get("await_fut");
  pyconsole = namespace.get("pyconsole");
  clear_console = namespace.get("clear_console");
  namespace.destroy();

  pyconsole.stdout_callback = s => postOut("repl_stdout", s);
  pyconsole.stderr_callback = s => postOut("repl_stderr", s);
}

async function handleInit(args) {
  if (args.interruptSab) {
    interruptBuf = new Uint8Array(args.interruptSab);
  }
  if (args.syncSab) {
    syncInt32 = new Int32Array(args.syncSab, 0, 2);
    syncBytes = new Uint8Array(args.syncSab, 8);
  }

  const { loadPyodide } = await import(args.pyodideUrl);
  pyodide = await loadPyodide({
    stdout: data => postOut("stdout", data),
    stderr: data => postOut("stderr", data),
  });

  if (interruptBuf) {
    pyodide.setInterruptBuffer(interruptBuf);
  }

  if (pyodide._api) {
    pyodide._api.on_fatal = e => {
      postOut("fatal", String(e));
    };
  }

  // Synchronous input() via SharedArrayBuffer, flushing g2d first
  pyodide.runPython(`
    def _worker_input(msg=""):
      import sys, js
      g = sys.modules.get("g2d")
      if g is not None and hasattr(g, "_flush"):
        g._flush()
      return js._sync_dialog("input", "" if msg is None else str(msg))
    __builtins__.input = _worker_input
    del _worker_input
  `);

  pyodide.FS.mkdir("/fondinfo");
  pyodide.FS.mount(pyodide.FS.filesystems.IDBFS, { root: "." }, "/fondinfo");
  setupConsole();

  const [g2dRes, projectBytes] = await Promise.all([
    fetch(args.g2dWorkerUrl).then(r => {
      if (!r.ok) throw new Error("Cannot download g2d_worker.py");
      return r.text();
    }),
    (async () => {
      for (const url of args.projectUrls) {
        try {
          const r = await fetch(url);
          if (r.ok) {
            return new Uint8Array(await r.arrayBuffer());
          }
        } catch {
          /* try next fallback */
        }
      }
      throw new Error("Cannot download fondinfo.zip");
    })(),
  ]);

  g2dWorkerCode = g2dRes;
  pyodide.FS.writeFile("/fondinfo.zip", projectBytes);
  await syncFs(true);

  if (args.clean) {
    clearProject();
    await syncFs(false);
  }

  const fn = setupFondinfo(args.startFile);
  return { banner, startFile: fn, ...listFiles() };
}

function handleRunScript({ code }) {
  if (interruptBuf) interruptBuf[0] = 0;
  let errorLine = null;
  try {
    pyodide.runPython(`
      name = None
      from sys import modules
      for name in set(modules) - __saved_names__:
        del modules[name]
      for name in set(dir()) - __saved_names__:
        del globals()[name]
      del name
    `);
    pyodide.runPython(code);
  } catch (err) {
    let msg = err && err.message ? err.message : String(err);
    const exit = msg.trimEnd().split("\n").at(-1).match(/^SystemExit(?::\s*(.*))?$/);
    if (!(exit && ["", "0", "None"].includes((exit[1] || "").trim()))) {
      const i = msg.indexOf('File "<exec>"');
      if (i >= 0) msg = "Traceback (most recent call last):\n  " + msg.substring(i);
      const matches = [...msg.matchAll(/File "<exec>", line (\d+)/g)];
      if (matches.length) errorLine = parseInt(matches.at(-1)[1], 10);
      postOut("stdout", msg);
    }
  } finally {
    flushG2d();
    if (interruptBuf) interruptBuf[0] = 0;
  }
  return { ok: true, errorLine };
}

async function handleReplPush({ command }) {
  if (interruptBuf) interruptBuf[0] = 0;
  let prompt = ">>> ";
  for (const c of command.split("\n")) {
    const fut = pyconsole.push(c);
    prompt = fut.syntax_check === "incomplete" ? "... " : ">>> ";
    switch (fut.syntax_check) {
      case "syntax-error":
        postOut("repl_stderr", fut.formatted_error.trimEnd());
        fut.destroy();
        continue;
      case "incomplete":
        fut.destroy();
        continue;
      case "complete":
        break;
      default:
        fut.destroy();
        throw new Error(`Unexpected type ${fut.syntax_check}`);
    }
    const wrapped = await_fut(fut);
    try {
      const [value] = await wrapped;
      if (value !== undefined) {
        postOut(
          "repl_repr",
          repr_shorten.callKwargs(value, {
            separator: "\n<long output truncated>\n",
          })
        );
      }
      if (pyodide.isPyProxy && pyodide.isPyProxy(value)) {
        value.destroy();
      }
    } catch (e) {
      if (e.constructor && e.constructor.name === "PythonError") {
        const message = fut.formatted_error || e.message;
        postOut("repl_stderr", message.trimEnd());
      } else {
        throw e;
      }
    } finally {
      flushG2d();
      fut.destroy();
      wrapped.destroy();
    }
  }
  if (interruptBuf) interruptBuf[0] = 0;
  return { prompt };
}

function handleG2dTick({ mx, my, keys, lclick, rclick }) {
  try {
    runPy(
      `
      import sys
      g = sys.modules.get("g2d")
      if g is not None and hasattr(g, "_run_tick"):
        g._run_tick(mx, my, keys, lclick, rclick)
      `,
      { mx, my, keys, lclick, rclick }
    );
  } catch (e) {
    postOut("stdout", String(e && e.message ? e.message : e));
  } finally {
    flushG2d();
    if (interruptBuf) interruptBuf[0] = 0;
    self.postMessage({ type: "g2d_tick_done" });
  }
}

const handlers = {
  init: handleInit,
  run_script: handleRunScript,
  repl_push: handleReplPush,
  repl_complete: ({ command }) => pyconsole.complete(command).toJs()[0],
  editor_complete: ({ expr }) => {
    const out = runPy(
      `
      import __main__, builtins, importlib, keyword, sys
      pyconsole_ns = __main__.__dict__
      SAFE_MODS = {
        "g2d", "math", "random", "os", "sys", "json", "csv", "re",
        "itertools", "functools", "collections", "unittest", "time",
        "datetime", "string", "statistics", "copy"
      }
      res = set()
      if "." in expr:
        head, prefix = expr.rsplit(".", 1)
        obj = None
        parts = head.split(".")
        if parts[0] in pyconsole_ns:
          obj = pyconsole_ns[parts[0]]
          for p in parts[1:]:
            obj = getattr(obj, p, None)
        elif len(parts) == 1 and parts[0] in sys.modules:
          obj = sys.modules[parts[0]]
        elif len(parts) == 1 and parts[0] in SAFE_MODS:
          try:
            obj = importlib.import_module(parts[0])
          except Exception:
            obj = None
        if obj is not None:
          for name in dir(obj):
            if name.startswith(prefix) and (prefix.startswith("_") or not name.startswith("_")):
              res.add(name)
      else:
        for name in keyword.kwlist:
          if name.startswith(expr):
            res.add(name)
        for name in dir(builtins):
          if name.startswith(expr) and (expr.startswith("_") or not name.startswith("_")):
            res.add(name)
        for name in pyconsole_ns:
          if name.startswith(expr) and (expr.startswith("_") or not name.startswith("_")):
            res.add(name)
      sorted(res)
      `,
      { expr: String(expr || "") }
    );
    const arr = out.toJs ? out.toJs() : out;
    if (out.destroy) out.destroy();
    return arr;
  },
  calltip: ({ expr }) => {
    return runPy(
      `
      import __main__, builtins, importlib, inspect, sys
      SAFE_MODS = {
        "g2d", "math", "random", "os", "sys", "json", "csv", "re",
        "itertools", "functools", "collections", "unittest", "time",
        "datetime", "string", "statistics", "copy"
      }
      ns = __main__.__dict__
      parts = [p for p in expr.split(".") if p]
      obj = None
      if parts:
        first = parts[0]
        if first in ns:
          obj = ns[first]
        elif hasattr(builtins, first):
          obj = getattr(builtins, first)
        elif first in sys.modules:
          obj = sys.modules[first]
        elif first in SAFE_MODS:
          try:
            obj = importlib.import_module(first)
          except Exception:
            obj = None
        for p in parts[1:]:
          if obj is None:
            break
          obj = getattr(obj, p, None)
      tip = ""
      if callable(obj):
        try:
          sig = str(inspect.signature(obj))
          tip = f"{parts[-1]}{sig}"
        except Exception:
          tip = ""
        doc = inspect.getdoc(obj) or ""
        first_line = doc.splitlines()[0].strip() if doc else ""
        if first_line and not first_line.startswith(parts[-1] + "("):
          tip = f"{tip}\\n{first_line}" if tip else first_line
        elif first_line and not tip:
          tip = first_line
      tip
      `,
      { expr: String(expr || "") }
    );
  },
  repl_clear: () => {
    if (clear_console) clear_console();
  },
  g2d_close: () => {
    try {
      runPy(`
        import sys
        g = sys.modules.get("g2d")
        if g is not None and hasattr(g, "close_canvas"):
          g.close_canvas()
      `);
    } catch (e) {
      console.error(e);
    }
  },
  fs_list: () => listFiles(),
  fs_exists: ({ name }) => pyodide.FS.analyzePath(name).exists,
  fs_open: ({ name }) => {
    if (name.endsWith("/")) {
      pyodide.FS.chdir(name);
      return { kind: "dir", ...listFiles() };
    }
    if (!isTextFile(name)) {
      const data = pyodide.FS.readFile(name);
      return { kind: "binary", data };
    }
    let text = "";
    if (pyodide.FS.analyzePath(name).exists) {
      text = pyodide.FS.readFile(name, { encoding: "utf8" });
    }
    return { kind: "text", text, ...listFiles() };
  },
  fs_write_text: async ({ name, text }) => {
    pyodide.FS.writeFile(name, text, { encoding: "utf8" });
    await syncFs(false);
    return { ok: true };
  },
  fs_write_bytes: async ({ name, bytes }) => {
    pyodide.FS.writeFile(name, new Uint8Array(bytes));
    await syncFs(false);
    return listFiles();
  },
  fs_mkdir: async ({ name }) => {
    if (!pyodide.FS.analyzePath(name).exists) pyodide.FS.mkdir(name);
    await syncFs(false);
    return listFiles();
  },
  fs_zip_project: () => {
    runPy(`import shutil; shutil.make_archive("/project", "zip", "/fondinfo")`);
    return pyodide.FS.readFile("/project.zip");
  },
  fs_load_project: async ({ zipBytes }) => {
    const project = zipBytes ? "/upload.zip" : "/fondinfo.zip";
    if (zipBytes) pyodide.FS.writeFile(project, new Uint8Array(zipBytes));
    try {
      runPy(
        `
        import zipfile
        with zipfile.ZipFile(project) as zip_ref:
          bad = zip_ref.testzip()
          if bad:
            raise ValueError("Corrupted file in zip: " + bad)
        `,
        { project }
      );
      clearProject();
      runPy(
        `
        import zipfile
        with zipfile.ZipFile(project, "r") as zip_ref:
          zip_ref.extractall("/fondinfo")
        `,
        { project }
      );
      await syncFs(false);
      const fn = setupFondinfo("main.py");
      return { startFile: fn, ...listFiles() };
    } finally {
      if (zipBytes) {
        try {
          pyodide.FS.unlink("/upload.zip");
        } catch {}
      }
    }
  },
};

self.onmessage = async event => {
  const msg = event.data;
  if (msg.type === "g2d_tick") {
    handleG2dTick(msg);
    return;
  }
  const { id, type, args } = msg;
  const fn = handlers[type];
  if (!fn) {
    self.postMessage({ id, ok: false, error: `Unknown message type: ${type}` });
    return;
  }
  try {
    const result = await fn(args || {});
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
