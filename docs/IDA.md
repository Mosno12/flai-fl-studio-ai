# IDA reverse-engineering: FLEngine_x64.dll 26.1.4.5589

Target copy: `refs/FLEngine_x64.dll`
sha256 `d20a6ee574b10f6fe122eefacb3a64353d655ebcdee9e2b8b6a2af9d40abd8c3` (verified by verifier).
Image base in IDA: `0x400000` (loader default), file offset = IDA EA − 0x400000 − 0xC00 for `.text`.
IDA 9.4 idalib headless, Python 3.10, DB `refs/FLEngine_x64.dll.id0..i64` and snapshot `work/db/`.

Tooling actually used:
```
pip install --target C:\Users\user\idalib-pylib "C:\Program Files\IDA Professional 9.4\idalib\python\idapro-0.0.9-py3-none-any.whl"
"C:\Program Files\Python310\python.exe" "C:\Program Files\IDA Professional 9.4\idalib\python\py-activate-idalib.py" -d "C:\Program Files\IDA Professional 9.4"
PYTHONPATH=C:\Users\user\idalib-pylib python work/ida_open.py   # idapro.open_database(copy, autoanalyse=True)
```
`idat.exe` fallback was not needed.

## 1. PySys_AddAuditHook — registration (verified)

Import is via LoadLibrary("…\Shared\Python\Python312.dll") + GetProcAddress table, names UTF-16 at file `0x840400+`; `PySys_AddAuditHook` name `0x840984`. Resolver stores the pointer to slot RVA `0x12B9398` (file `0x83FC69`):

```
; file 0x83FC69 resolver record
48 89 05 28 8B A7 00   mov [rip+0xA78B28], rax   ; slot PySys_AddAuditHook
48 8B 0D 81 8D A7 00   mov rcx, [g_hPython]
48 8D 15 06 0D 00 00   lea rdx, "PySys_AddAuditHook"
E8 ...                 call GetProcAddress
```
ONLY caller of the slot: file `0x842E69`, inside `sub_843910` (RVA 0x843910 = IDA 0xC43910, RTTI-published method; IDA xref type 3 from `0xC43A69`; thunk `0x1B7FC1A`; sole call site `0xDA2EC1` inside `sub_DA2950` = MCP `tools/call` handler):

```
0xC43A5A  mov rcx, [rbp-0xC8]   ; arg2 = callable resolved from __main__
0xC43A61  mov rdx, [rbp-0x70]   ; userdata (tuple)
0xC43A65  mov r8,  [rbp-0x68]   ; extra register, ignored by 2-arg API
0xC43A69  call qword [PySys_AddAuditHook]
0xC43A6F  mov [rbp-0x80], rax   ; 0 => error path 0xC43AC1
```
Stack is untouched by the 6-byte call; `call [rip]` pushes 8 and the callee `ret`s, so call-site replacement with the same-size `xor eax,eax` + NOPs keeps RSP/RIP balanced and rax = 0 (success).

Hook argument origin (`sub_DA2950`): `params["name"]` (file 0x9A2E23) → `sub_843C00` = `getattr(__main__, name)`:
```
0xC43C16 call cs:qword_16B9420     ; PyImport_GetModuleDict
0xC43C26 call cs:qword_16B9418     ; PyDict_GetItemString(dict,"__main__")
0xC43C4E call cs:qword_16B9410     ; PyObject_GetAttrString(module,name)
0xC43C61 call cs:qword_16B9478     ; PyErr_Clear on NULL
```
The dict/attr is the frozen session module (tools from `System/Tools/MCP/MCPTools.pyc`).

**Confidence:** registration address/arg wiring = high (static + IDA + live MCP works). Deny logic itself is **Python-level**, not a C string table in FLEngine: the binary contains no `socket.socket.__init__` / `_thread.start_new_thread` / `os.mkdir` ASCII/UTF-16 literals (scans returned 0). FL's `python312.dll` contains the only `start_new_thread`/`os.mkdir` strings (stdlib docs). Live probe confirms sandbox exists: `open(path,"w")` returns `SystemError: _io.FileIO returned NULL without setting an exception`, while `import socket/_thread/threading` succeed in this build.

Because filtering by event name needs Python, `sandbox.json` **neutralises the deny for MCP sessions** by no-op'ing the registration call (scoped: editor/main-interpreter scripts unaffected). If a session also needs the hook's other effects, that is the trade-off. Rollback: restore `FF 15 29 59 A7 00`.

## 2. OnIdle gating (verified)

Lifecycle name table (UTF-16) at file `0x98AE00+`; `OnIdle` RVA `0x98BB64`. Registration helper `sub_D8AA10` stores the callback at object `+0x370` from `lea rdx,"OnIdle"` (file 0x98AA2D) / index 0xD, and `sub_D8B1B0` sets bit `1<<13` = `0x2000` in `[obj+0x303]` only when the attribute is a function.

Idle pump `sub_D8B0D0` (file 0x98A4D0):
```
0xD8B131  mov eax, [rbx+303h]
0xD8B137  test eax, 2000h        ; callback registered?
0xD8B13C  jz  skip
0xD8B13E  call sub_D8AEA0        ; state gate: [300]==0, [3E0]==0, [302]!=0, ([301]!=0 || [438]!=0)
0xD8B146  test al, al
0xD8B148  jz  skip               ; <-- patch site, 74 1C -> 90 90
0xD8B151  mov rdx, [rbx+370h]    ; OnIdle callback
0xD8B161  call sub_D8B1B0-based invoker
```
`[302]` is set to 1 only by the main-interpreter activation path `sub_D8AA10` (`0xD8AA62`) and cleared by teardown `sub_D8AEF0` (`0xD8AF2C/0xD8AF37`); `[301]` is set by `sub_D8B290` (`0xD8B809`). A fresh subinterpreter that never runs that activation path fails the gate, so OnIdle is dead there. Patch makes only the OnIdle branch unconditional; the registration bit still guards NULL. Rollback: `90 90 -> 74 1C`.

**Confidence:** pump/gate/flag addresses = high; the exact subinterpreter state combination = medium (derived from `sub_D8AEA0` semantics, not observed with a debugger).

## 3. Dispatcher / verbs

* `TGopherDispatcher` RTTI file `0x9A2DAF`; host-object setter strings `dispatcherReady` 0x9A2E32, `runJson` 0x9A2E6C, `MCPTools` 0x9A2E9E (research offset `0x9A1362` is `ilmcp`).
* JSON-RPC handler `sub_9A2950` (RVA 0x9A2950): parses `params.name`/`params.arguments`, resolves the tool from `__main__`, runs `sub_843910` (session) -> registers hook -> executes scripts; errors `"tool not found: "` (0x9A2E4E path).
* Catalog names are snake_case and materialise in `__main__` from `System/Tools/MCP/MCPTools.pyc` (48 tools, enumerated by unmarshalling the pyc with the shipped CPython 3.12). The native surface behind them is 388 NUL-terminated `module + verb` registry strings (`playlist`, `channels`, `mixer`, `patterns`, `transport`, `general`, `ui`, `device`, `arrangement`, `screen`, `plugins`, `ilmcp`); 649 identifiers total.
* `patches/verbs.json` lists 70: all 61 used by the catalog wrapper plus hidden ones. Hidden (in engine, absent from catalog): `general.undo/undoUp/undoDown/saveUndo/restoreUndo`, `mixer.automateEvent`, `patterns.movePattern`, `playlist.triggerLiveClip/refreshLiveClips`, `channels.storeUndo/updateUi`, `ui.cut/copy/paste/insert/delete`. `render`/`saveAs` have no native registry entry in this build -> likely Gopher/Python-side only (see UNKNOWNS).

## 4. Clips / playlist (candidate)

UI commands exist as first-class verbs in the `ui` registry (file offsets): `cut 0x97495E`, `copy 0x974966`, `paste 0x974970`, `insert 0x97497C`, `delete 0x97498A` — these are the command ids the UI handles. Playlist clip-level verbs (playlist live mode): `triggerLiveClip 0x95DEDC`, `refreshLiveClips 0x95DEFF`, plus `playlist.scrollTo 0x95E0A1`.

Recommended exposure, in order: `ui.paste` (clipboard paste after a clip insert) and `playlist.triggerLiveClip` (state {track, block, mode}) — both are published methods reachable through the same `__main__`/`ilmcp` namespace as catalog tools, and both are absent from the 48-tool catalog. No native "insert playlist track" verb exists in this build.

## 5. Rollback

Do not touch the install. Copy `refs/FLEngine_x64.dll`, apply `scripts/verify-patterns.py patches/*.json --apply-copy <new>`, keep the original copy for restore. Each manifest touches one 2–6 byte call/branch; restoring the `orig` bytes returns the exact binary (verified by sha256 + `reverse` apply).
