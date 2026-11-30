#![allow(non_camel_case_types, non_snake_case)]

use std::ffi::{c_char, c_double, c_int, c_void, CStr};
use std::ptr::null_mut;

// ─── Win32 FFI ──────────────────────────────────────────────────────────────

type HWND = *mut c_void;
type HMODULE = *mut c_void;
type HGLOBAL = *mut c_void;
type BOOL = i32;

const CP_UTF8: u32 = 65001;
const GHND: u32 = 0x0042;
const WM_DROPFILES: u32 = 0x0233;
const SW_RESTORE: i32 = 9;

const INPUT_MOUSE: u32 = 0;
const INPUT_KEYBOARD: u32 = 1;
const KEYEVENTF_EXTENDEDKEY: u32 = 0x0001;
const KEYEVENTF_KEYUP: u32 = 0x0002;
const KEYEVENTF_UNICODE: u32 = 0x0004;
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;
const MOUSEEVENTF_WHEEL: u32 = 0x0800;

#[repr(C)]
#[derive(Copy, Clone, Default)]
struct RECT {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct DropFiles {
    p_files: u32,
    pt_x: i32,
    pt_y: i32,
    f_nc: i32,
    f_wide: i32,
}
const _: () = assert!(std::mem::size_of::<DropFiles>() == 20);

#[repr(C)]
#[derive(Copy, Clone)]
struct MouseInput {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct KeybdInput {
    w_vk: u16,
    w_scan: u16,
    dw_flags: u32,
    time: u32,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Copy, Clone)]
union InputUnion {
    mi: MouseInput,
    ki: KeybdInput,
    _pad: [u8; 32],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct Input {
    r#type: u32,
    u: InputUnion,
}
const _: () = assert!(std::mem::size_of::<Input>() == 40);

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(lpModuleName: *const u16) -> HMODULE;
    fn GetProcAddress(hModule: HMODULE, lpProcName: *const c_char) -> *mut c_void;
    fn GetCurrentProcessId() -> u32;
    fn Sleep(dwMilliseconds: u32);
    fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> HGLOBAL;
    fn GlobalLock(hMem: HGLOBAL) -> *mut c_void;
    fn GlobalUnlock(hMem: HGLOBAL) -> BOOL;
    fn MultiByteToWideChar(
        CodePage: u32,
        dwFlags: u32,
        lpMultiByteStr: *const u8,
        cbMultiByte: i32,
        lpWideCharStr: *mut u16,
        cchWideChar: i32,
    ) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn EnumWindows(
        lpEnumFunc: extern "system" fn(HWND, isize) -> BOOL,
        lParam: isize,
    ) -> BOOL;
    fn GetWindowThreadProcessId(hWnd: HWND, lpdwProcessId: *mut u32) -> u32;
    fn IsWindowVisible(hWnd: HWND) -> BOOL;
    fn IsIconic(hWnd: HWND) -> BOOL;
    fn GetClassNameW(hWnd: HWND, lpClassName: *mut u16, nMaxCount: i32) -> i32;
    fn GetWindowTextW(hWnd: HWND, lpString: *mut u16, nMaxCount: i32) -> i32;
    fn GetWindowRect(hWnd: HWND, lpRect: *mut RECT) -> BOOL;
    fn SetForegroundWindow(hWnd: HWND) -> BOOL;
    fn ShowWindow(hWnd: HWND, nCmdShow: i32) -> BOOL;
    fn SetCursorPos(X: i32, Y: i32) -> BOOL;
    fn SendInput(cInputs: u32, pInputs: *const Input, cbSize: i32) -> u32;
    fn PostMessageW(hWnd: HWND, Msg: u32, wParam: usize, lParam: isize) -> BOOL;
}

#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(pvReserved: *mut c_void, dwCoInit: u32) -> i32;
    fn CoUninitialize();
    fn CoCreateInstance(
        rclsid: *const GUID,
        pUnkOuter: *mut c_void,
        dwClsContext: u32,
        riid: *const GUID,
        ppv: *mut *mut c_void,
    ) -> i32;
    fn CoTaskMemFree(pv: *mut c_void);
}

#[repr(C)]
#[derive(Copy, Clone)]
struct GUID {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[derive(Copy, Clone)]
struct WaveFormatEx {
    w_format_tag: u16,
    n_channels: u16,
    n_samples_per_sec: u32,
    n_avg_bytes_per_sec: u32,
    n_block_align: u16,
    w_bits_per_sample: u16,
    cb_size: u16,
}

// ─── CPython 3.12 Dynamic C-API + PEP-489 Structs ───────────────────────────

const METH_VARARGS: c_int = 0x0001;
const METH_NOARGS: c_int = 0x0004;
const PY_MOD_MULTIPLE_INTERPRETERS: c_int = 3;
const PY_MOD_PER_INTERPRETER_GIL_SUPPORTED: usize = 2;

#[repr(C)]
struct PyObject {
    ob_refcnt: isize,
    ob_type: *mut c_void,
}

#[repr(C)]
struct PyModuleDefBase {
    ob_base: PyObject,
    m_init: Option<unsafe extern "C" fn() -> *mut c_void>,
    m_index: isize,
    m_copy: *mut c_void,
}

#[repr(C)]
struct PyMethodDef {
    ml_name: *const c_char,
    ml_meth: Option<unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void>,
    ml_flags: c_int,
    ml_doc: *const c_char,
}

#[repr(C)]
struct PyModuleDefSlot {
    slot: c_int,
    value: *mut c_void,
}

#[repr(C)]
struct PyModuleDef {
    m_base: PyModuleDefBase,
    m_name: *const c_char,
    m_doc: *const c_char,
    m_size: isize,
    m_methods: *const PyMethodDef,
    m_slots: *const PyModuleDefSlot,
    m_traverse: *mut c_void,
    m_clear: *mut c_void,
    m_free: *mut c_void,
}

unsafe impl Sync for PyMethodDef {}
unsafe impl Sync for PyModuleDefSlot {}
unsafe impl Sync for PyModuleDef {}

struct PyApi {
    module_def_init: unsafe extern "C" fn(*mut PyModuleDef) -> *mut c_void,
    arg_parse_tuple: unsafe extern "C" fn(*mut c_void, *const c_char, ...) -> c_int,
    unicode_from_str_len: unsafe extern "C" fn(*const c_char, isize) -> *mut c_void,
}

unsafe fn get_py_api() -> Option<PyApi> {
    let py312_w: [u16; 14] = [
        b'p' as u16, b'y' as u16, b't' as u16, b'h' as u16, b'o' as u16, b'n' as u16,
        b'3' as u16, b'1' as u16, b'2' as u16, b'.' as u16, b'd' as u16, b'l' as u16,
        b'l' as u16, 0,
    ];
    let h = GetModuleHandleW(py312_w.as_ptr());
    if h.is_null() {
        return None;
    }
    let p_init = GetProcAddress(h, b"PyModuleDef_Init\0".as_ptr() as *const c_char);
    let p_parse = GetProcAddress(h, b"PyArg_ParseTuple\0".as_ptr() as *const c_char);
    let p_uni = GetProcAddress(h, b"PyUnicode_FromStringAndSize\0".as_ptr() as *const c_char);
    if p_init.is_null() || p_parse.is_null() || p_uni.is_null() {
        return None;
    }
    Some(PyApi {
        module_def_init: std::mem::transmute(p_init),
        arg_parse_tuple: std::mem::transmute(p_parse),
        unicode_from_str_len: std::mem::transmute(p_uni),
    })
}

unsafe fn py_str(s: &str) -> *mut c_void {
    if let Some(api) = get_py_api() {
        return (api.unicode_from_str_len)(s.as_ptr() as *const c_char, s.len() as isize);
    }
    null_mut()
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_err(msg: &str) -> String {
    format!("{{\"ok\":false,\"error\":{}}}", json_escape(msg))
}

// ─── IDA-Verified FLEngine_x64.dll Playlist Bridge ──────────────────────────

const RVA_GET_ACTIVE_ARR: usize = 0xEE7AD0;
const RVA_COMPACT_DELETED: usize = 0xEE5620;
const RVA_CHANNELS_LIST_PTR: usize = 0x11E3FC0;
const RVA_LOCK_OBJ: usize = 0x11E3DB0;
const RVA_FL_LOCK: usize = 0x232E0;
const RVA_FL_UNLOCK: usize = 0x23980;
const RVA_PLAYLIST_FORM_PTR: usize = 0x11E5370;
const RVA_REFRESH_PLAYLIST: usize = 0xA51230;
const RVA_CREATE_CHANNEL: usize = 0xC05FE0;
const RVA_UTF8_TO_DELPHI: usize = 0x1C6E0;
const RVA_DELPHI_TO_U16: usize = 0x39C90;
const RVA_FREE_STR: usize = 0x12D60;
const RVA_FREE_USTR_ARR: usize = 0x12E40;

const RVA_AUTO_TO_CLIP: usize = 0xB3A7F0;
const RVA_MERGE_AUTO_CLIPS: usize = 0xB3A850;
const RVA_SMART_DISABLE: usize = 0xB236E0;
const RVA_PURGE_UNUSED: usize = 0xB23140;
const RVA_REVERSE_CLIPS: usize = 0xB3A8B0;
const RVA_AUTO_CROSSFADES: usize = 0xB3A8D0;
const RVA_EXPORT_STEMS: usize = 0xB24E40;
const RVA_RENDER_ALL_TRACKS: usize = 0xB3AA10;
const RVA_RENDER_SELECTION: usize = 0xB3AA90;
const RVA_PITCH_DOWN_CLIPS: usize = 0xB3A890;
const RVA_AUTO_VARIANTS: usize = 0xB3A930;
const RVA_SWITCH_STRETCH: usize = 0xE14E10;

const SIG_AUTO_TO_CLIP: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x7d,0x9c,0x6a,0x00,0x48,0x8b,0x08,0xe8,0x9b];
const SIG_MERGE_AUTO_CLIPS: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x1d,0x9c,0x6a,0x00,0x48,0x8b,0x08,0xe8,0x4d];
const SIG_SMART_DISABLE: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0xad,0xf6,0x6b,0x00,0x48,0x8b,0x08,0xe8,0xe7];
const SIG_PURGE_UNUSED: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x4d,0xfc,0x6b,0x00,0x48,0x8b,0x08,0xe8,0xd3];
const SIG_REVERSE_CLIPS: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0xbd,0x9b,0x6a,0x00,0x48,0x8b,0x08,0xe8,0xff];
const SIG_AUTO_CROSSFADES: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x9d,0x9b,0x6a,0x00,0x48,0x8b,0x08,0xe8,0xe5];
const SIG_EXPORT_STEMS: [u8; 16] = [0x48,0x83,0xec,0x28,0x33,0xc9,0x33,0xd2,0xe8,0x33,0x15,0xc8,0x00,0x48,0x83,0xc4];
const SIG_RENDER_ALL_TRACKS: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x5d,0x9a,0x6a,0x00,0x48,0x8b,0x08,0xe8,0xe1];
const SIG_RENDER_SELECTION: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0xdd,0x99,0x6a,0x00,0x48,0x8b,0x08,0xe8,0x79];
const SIG_PITCH_DOWN_CLIPS: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0xdd,0x9b,0x6a,0x00,0x48,0x8b,0x08,0xe8,0x19];
const SIG_AUTO_VARIANTS: [u8; 16] = [0x48,0x83,0xec,0x28,0x48,0x8b,0x05,0x3d,0x9b,0x6a,0x00,0x48,0x8b,0x08,0xe8,0x97];
const SIG_SWITCH_STRETCH: [u8; 16] = [0x55,0x41,0x55,0x57,0x56,0x53,0x48,0x81,0xec,0xc0,0x00,0x00,0x00,0x48,0x8b,0xec];

const SIG_GET_ACTIVE_ARR: [u8; 16] = [
    0x48, 0x8b, 0x05, 0xa9, 0x80, 0x68, 0x00, 0x48,
    0x63, 0x0d, 0x82, 0x09, 0x2f, 0x00, 0x48, 0x8b,
];
const SIG_COMPACT_DELETED: [u8; 16] = [
    0x55, 0x41, 0x56, 0x41, 0x55, 0x57, 0x56, 0x53,
    0x48, 0x83, 0xec, 0x68, 0x48, 0x8b, 0xec, 0x48,
];
const SIG_CREATE_CHANNEL: [u8; 16] = [
    0x41, 0x55, 0x57, 0x56, 0x53, 0x48, 0x83, 0xec,
    0x28, 0x89, 0xcb, 0x40, 0x89, 0xd6, 0x44, 0x89,
];
const SIG_UTF8_TO_DELPHI: [u8; 16] = [
    0x55, 0x53, 0x48, 0x83, 0xec, 0x38, 0x48, 0x8b,
    0xec, 0x48, 0x89, 0x4d, 0x20, 0x48, 0x89, 0x55,
];
const SIG_DELPHI_TO_U16: [u8; 16] = [
    0x53, 0x48, 0x83, 0xec, 0x20, 0x48, 0x89, 0xcb,
    0x48, 0x89, 0x54, 0x24, 0x38, 0x33, 0xc0, 0x48,
];

#[inline]
unsafe fn rd_u64(addr: usize) -> u64 {
    std::ptr::read_unaligned(addr as *const u64)
}
#[inline]
unsafe fn rd_u32(addr: usize) -> u32 {
    std::ptr::read_unaligned(addr as *const u32)
}
#[inline]
unsafe fn rd_i32(addr: usize) -> i32 {
    std::ptr::read_unaligned(addr as *const i32)
}
#[inline]
unsafe fn rd_u16(addr: usize) -> u16 {
    std::ptr::read_unaligned(addr as *const u16)
}
#[inline]
unsafe fn wr_i32(addr: usize, v: i32) {
    std::ptr::write_unaligned(addr as *mut i32, v);
}
#[inline]
unsafe fn wr_u16(addr: usize, v: u16) {
    std::ptr::write_unaligned(addr as *mut u16, v);
}
#[inline]
unsafe fn rd_f32(addr: usize) -> f32 {
    std::ptr::read_unaligned(addr as *const f32)
}
#[inline]
unsafe fn wr_f32(addr: usize, v: f32) {
    std::ptr::write_unaligned(addr as *mut f32, v);
}

struct FlBridge {
    base: usize,
    fn_get_active_arr: unsafe extern "C" fn() -> u64,
    fn_compact: unsafe extern "C" fn(u64),
    fn_lock: unsafe extern "C" fn(u64) -> i64,
    fn_unlock: unsafe extern "C" fn(u64) -> i64,
    fn_refresh: unsafe extern "C" fn(u64, u8),
}

impl FlBridge {
    unsafe fn acquire() -> Result<Self, String> {
        let dll_w: [u16; 18] = [
            b'F' as u16, b'L' as u16, b'E' as u16, b'n' as u16, b'g' as u16, b'i' as u16,
            b'n' as u16, b'e' as u16, b'_' as u16, b'x' as u16, b'6' as u16, b'4' as u16,
            b'.' as u16, b'd' as u16, b'l' as u16, b'l' as u16, 0, 0,
        ];
        let h = GetModuleHandleW(dll_w.as_ptr());
        if h.is_null() {
            return Err("FLEngine_x64.dll is not loaded in this process.".into());
        }
        let base = h as usize;
        let s1 = std::slice::from_raw_parts((base + RVA_GET_ACTIVE_ARR) as *const u8, 16);
        let s2 = std::slice::from_raw_parts((base + RVA_COMPACT_DELETED) as *const u8, 16);
        if s1 != SIG_GET_ACTIVE_ARR || s2 != SIG_COMPACT_DELETED {
            return Err("FLEngine_x64.dll signature mismatch for this FL Studio build.".into());
        }
        Ok(Self {
            base,
            fn_get_active_arr: std::mem::transmute(base + RVA_GET_ACTIVE_ARR),
            fn_compact: std::mem::transmute(base + RVA_COMPACT_DELETED),
            fn_lock: std::mem::transmute(base + RVA_FL_LOCK),
            fn_unlock: std::mem::transmute(base + RVA_FL_UNLOCK),
            fn_refresh: std::mem::transmute(base + RVA_REFRESH_PLAYLIST),
        })
    }

    unsafe fn clip_list(&self) -> Result<(usize, usize, i32, i32, usize), String> {
        let arr = (self.fn_get_active_arr)() as usize;
        if arr == 0 {
            return Err("ActiveArrangement pointer is null.".into());
        }
        let clist = rd_u64(arr + 20) as usize;
        if clist == 0 {
            return Err("Playlist ClipList pointer is null.".into());
        }
        let items_ptr = rd_u64(clist + 8) as usize;
        let item_size = rd_i32(clist + 16);
        let count = rd_i32(clist + 20);
        let vtable = rd_u64(clist) as usize;
        Ok((clist, items_ptr, item_size, count, vtable))
    }

    unsafe fn with_lock<R>(&self, f: impl FnOnce() -> R) -> R {
        let lk = rd_u64(self.base + RVA_LOCK_OBJ);
        if lk != 0 {
            (self.fn_lock)(lk);
        }
        let out = f();
        if lk != 0 {
            (self.fn_unlock)(lk);
        }
        out
    }

    unsafe fn refresh_ui(&self) {
        let p_form = rd_u64(self.base + RVA_PLAYLIST_FORM_PTR) as usize;
        if p_form != 0 {
            let form_ptr = rd_u64(p_form);
            if form_ptr != 0 {
                (self.fn_refresh)(form_ptr, 1);
            }
        }
    }

    unsafe fn channel_info_for_clip(&self, ch_0based: i32) -> Result<(u16, i32), String> {
        let p_list = rd_u64(self.base + RVA_CHANNELS_LIST_PTR) as usize;
        if p_list == 0 {
            return Err("ChannelsList pointer ref is null.".into());
        }
        let clist = rd_u64(p_list) as usize;
        if clist == 0 {
            return Err("ChannelsList pointer is null.".into());
        }
        let count = rd_i32(clist + 16);
        if ch_0based < 0 || ch_0based >= count {
            return Err(format!("Channel index {} out of range (0..{}).", ch_0based, count - 1));
        }
        let items = rd_u64(clist + 8) as usize;
        let ch_obj = rd_u64(items + 8 * (ch_0based as usize)) as usize;
        if ch_obj == 0 {
            return Err(format!("Channel object {} is null.", ch_0based));
        }
        Ok((rd_u16(ch_obj + 1940), rd_i32(ch_obj + 352)))
    }

    unsafe fn channel_id_to_index(&self) -> Vec<(u16, i32)> {
        let mut map = Vec::new();
        let p_list = rd_u64(self.base + RVA_CHANNELS_LIST_PTR) as usize;
        if p_list == 0 {
            return map;
        }
        let clist = rd_u64(p_list) as usize;
        if clist == 0 {
            return map;
        }
        let count = rd_i32(clist + 16).clamp(0, 2048);
        let items = rd_u64(clist + 8) as usize;
        if items == 0 {
            return map;
        }
        for i in 0..count {
            let ch_obj = rd_u64(items + 8 * (i as usize)) as usize;
            if ch_obj != 0 {
                map.push((rd_u16(ch_obj + 1940), i));
            }
        }
        map
    }
}

unsafe fn impl_clips_list(track_filter: i32) -> String {
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (_clist, items_ptr, item_size, count, _vt) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    let ch_map = br.channel_id_to_index();
    let mut clips_json = Vec::new();
    if items_ptr != 0 && item_size > 0 && count > 0 {
        for idx in 0..count {
            let ptr = items_ptr + (idx as usize) * (item_size as usize);
            let packed_id = rd_u32(ptr + 4);
            if packed_id == 0xFFFFFFFF {
                continue;
            }
            let pos_ticks = rd_i32(ptr + 0);
            let len_ticks = rd_i32(ptr + 8);
            let tr_int = rd_u16(ptr + 12) as i32;
            let tr_num = 500 - tr_int;
            if track_filter > 0 && tr_num != track_filter {
                continue;
            }
            let hi = ((packed_id >> 16) & 0xFFFF) as i32;
            if hi >= 20480 {
                let pat = hi - 20480;
                clips_json.push(format!(
                    "{{\"index\":{},\"track\":{},\"position_ticks\":{},\"length_ticks\":{},\"kind\":\"pattern\",\"pattern\":{},\"channel\":null,\"channel_internal_id\":null}}",
                    idx, tr_num, pos_ticks, len_ticks, pat
                ));
            } else {
                let ch_idx = ch_map.iter().find(|(cid, _)| *cid as i32 == hi).map(|(_, i)| *i);
                let ch_str = ch_idx.map(|i| i.to_string()).unwrap_or_else(|| "null".into());
                let fade_in_ms = rd_f32(ptr + 0x24);
                let fade_out_ms = rd_f32(ptr + 0x2C);
                let gain = rd_f32(ptr + 0x34);
                clips_json.push(format!(
                    "{{\"index\":{},\"track\":{},\"position_ticks\":{},\"length_ticks\":{},\"kind\":\"channel\",\"pattern\":null,\"channel\":{},\"channel_internal_id\":{},\"fade_in_ms\":{:.2},\"fade_out_ms\":{:.2},\"gain\":{:.4}}}",
                    idx, tr_num, pos_ticks, len_ticks, ch_str, hi,
                    if fade_in_ms.is_finite() { fade_in_ms } else { 0.0 },
                    if fade_out_ms.is_finite() { fade_out_ms } else { 0.0 },
                    if gain.is_finite() && gain > 0.0 { gain } else { 1.0 }
                ));
            }
        }
    }
    format!("{{\"ok\":true,\"count\":{},\"clips\":[{}]}}", clips_json.len(), clips_json.join(","))
}

unsafe fn impl_clip_add(track: i32, pos_ticks: i32, len_ticks: i32, pattern: i32, channel: i32) -> String {
    if track < 1 || track > 500 {
        return json_err(&format!("Track must be 1..500, got {}.", track));
    }
    if pattern < 1 && channel < 0 {
        return json_err("Specify pattern >= 1 or channel >= 0.");
    }
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (clist, _items_ptr, item_size, _count, vtable) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    let buf_len = (item_size.max(256)) as usize;
    let mut buf = vec![0u8; buf_len];
    let buf_addr = buf.as_mut_ptr() as usize;

    let fn_init: unsafe extern "C" fn(u64, *mut c_void) = std::mem::transmute(rd_u64(vtable + 16));
    let fn_add: unsafe extern "C" fn(u64, *mut c_void) -> u32 = std::mem::transmute(rd_u64(vtable + 8));

    fn_init(clist as u64, buf_addr as *mut c_void);
    wr_i32(buf_addr + 0, pos_ticks.max(0));
    wr_i32(buf_addr + 8, len_ticks.max(1));
    wr_u16(buf_addr + 12, (500 - track) as u16);

    let kind = if pattern >= 1 {
        wr_u16(buf_addr + 6, (20480 + pattern) as u16);
        wr_i32(buf_addr + 36, 1);
        "pattern"
    } else {
        let (cid, ch_type) = match br.channel_info_for_clip(channel) {
            Ok(v) => v,
            Err(e) => return json_err(&e),
        };
        if ch_type != 4 && ch_type != 5 {
            return json_err(&format!(
                "Channel {} is not an Audio/Automation Clip (type={}); refusing to insert into Playlist to prevent FL Studio crash.",
                channel, ch_type
            ));
        }
        wr_u16(buf_addr + 6, cid);
        "channel"
    };

    let inserted = br.with_lock(|| fn_add(clist as u64, buf_addr as *mut c_void));
    br.refresh_ui();
    format!(
        "{{\"ok\":true,\"index\":{},\"kind\":\"{}\",\"track\":{},\"position_ticks\":{},\"length_ticks\":{}}}",
        inserted,
        kind,
        track,
        pos_ticks.max(0),
        len_ticks.max(1)
    )
}

unsafe fn impl_clip_move(clip_index: i32, new_track: i32, new_pos_ticks: i32, new_len_ticks: i32) -> String {
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (clist, items_ptr, item_size, count, vtable) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    if items_ptr == 0 || clip_index < 0 || clip_index >= count {
        return json_err(&format!("Clip index {} out of range (0..{}).", clip_index, count - 1));
    }
    let src = items_ptr + (clip_index as usize) * (item_size as usize);
    if rd_u32(src + 4) == 0xFFFFFFFF {
        return json_err(&format!("Clip {} is already deleted.", clip_index));
    }
    let old_pos = rd_i32(src + 0);
    let final_pos = if new_pos_ticks >= 0 { new_pos_ticks } else { old_pos };
    let final_len = if new_len_ticks > 0 { new_len_ticks } else { rd_i32(src + 8) };
    let final_tr_int = if (1..=500).contains(&new_track) {
        (500 - new_track) as u16
    } else {
        rd_u16(src + 12)
    };

    let fn_add: unsafe extern "C" fn(u64, *mut c_void) -> u32 = std::mem::transmute(rd_u64(vtable + 8));
    let final_idx = br.with_lock(|| {
        if final_pos == old_pos {
            wr_i32(src + 8, final_len);
            wr_u16(src + 12, final_tr_int);
            clip_index as u32
        } else {
            let mut copy = vec![0u8; (item_size.max(256)) as usize];
            std::ptr::copy_nonoverlapping(src as *const u8, copy.as_mut_ptr(), item_size as usize);
            let ca = copy.as_mut_ptr() as usize;
            wr_i32(ca + 0, final_pos);
            wr_i32(ca + 8, final_len);
            wr_u16(ca + 12, final_tr_int);
            wr_i32(src + 4, -1);
            (br.fn_compact)(clist as u64);
            fn_add(clist as u64, ca as *mut c_void)
        }
    });
    br.refresh_ui();
    format!(
        "{{\"ok\":true,\"index\":{},\"track\":{},\"position_ticks\":{},\"length_ticks\":{}}}",
        final_idx,
        500 - (final_tr_int as i32),
        final_pos,
        final_len
    )
}

unsafe fn impl_clip_delete(clip_index: i32, track: i32) -> String {
    if clip_index < 0 && track < 1 {
        return json_err("Provide clip_index >= 0 or track >= 1.");
    }
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (clist, items_ptr, item_size, count, _vt) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    if items_ptr == 0 || count <= 0 {
        return "{\"ok\":true,\"deleted\":0}".into();
    }
    if clip_index >= count {
        return json_err(&format!("Clip index {} out of range (0..{}).", clip_index, count - 1));
    }
    let deleted = br.with_lock(|| {
        let mut del = 0i32;
        if clip_index >= 0 {
            let p = items_ptr + (clip_index as usize) * (item_size as usize);
            if rd_u32(p + 4) != 0xFFFFFFFF {
                wr_i32(p + 4, -1);
                del = 1;
            }
        } else {
            let target_int = (500 - track) as u16;
            for i in 0..count {
                let p = items_ptr + (i as usize) * (item_size as usize);
                if rd_u32(p + 4) != 0xFFFFFFFF && rd_u16(p + 12) == target_int {
                    wr_i32(p + 4, -1);
                    del += 1;
                }
            }
        }
        if del > 0 {
            (br.fn_compact)(clist as u64);
        }
        del
    });
    br.refresh_ui();
    format!("{{\"ok\":true,\"deleted\":{}}}", deleted)
}

unsafe fn impl_clip_fades(
    clip_index: i32,
    in_ms: f64,
    out_ms: f64,
    in_tension: f64,
    out_tension: f64,
    gain_linear: f64,
) -> String {
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (_clist, items_ptr, item_size, count, _vt) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    if items_ptr == 0 || clip_index < 0 || clip_index >= count {
        return json_err(&format!("Clip index {} out of range (0..{}).", clip_index, count - 1));
    }
    let ptr = items_ptr + (clip_index as usize) * (item_size as usize);
    if rd_u32(ptr + 4) == 0xFFFFFFFF {
        return json_err(&format!("Clip {} is deleted.", clip_index));
    }
    let (r_in, r_out, r_tin, r_tout, r_gain) = br.with_lock(|| {
        if in_ms >= 0.0 { wr_f32(ptr + 0x24, in_ms as f32); }
        if out_ms >= 0.0 { wr_f32(ptr + 0x2C, out_ms as f32); }
        if (-1.0..=1.0).contains(&in_tension) { wr_f32(ptr + 0x28, in_tension as f32); }
        if (-1.0..=1.0).contains(&out_tension) { wr_f32(ptr + 0x30, out_tension as f32); }
        if gain_linear > 0.0 { wr_f32(ptr + 0x34, gain_linear as f32); }
        (
            rd_f32(ptr + 0x24),
            rd_f32(ptr + 0x2C),
            rd_f32(ptr + 0x28),
            rd_f32(ptr + 0x30),
            rd_f32(ptr + 0x34),
        )
    });
    br.refresh_ui();
    format!(
        "{{\"ok\":true,\"index\":{},\"fade_in_ms\":{:.2},\"fade_out_ms\":{:.2},\"in_tension\":{:.3},\"out_tension\":{:.3},\"gain\":{:.4}}}",
        clip_index, r_in, r_out, r_tin, r_tout, r_gain
    )
}

unsafe fn impl_clip_slice(clip_index: i32, split_ticks: i32) -> String {
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let (clist, items_ptr, item_size, count, vtable) = match br.clip_list() {
        Ok(v) => v,
        Err(e) => return json_err(&e),
    };
    if items_ptr == 0 || clip_index < 0 || clip_index >= count {
        return json_err(&format!("Clip index {} out of range (0..{}).", clip_index, count - 1));
    }
    let src = items_ptr + (clip_index as usize) * (item_size as usize);
    if rd_u32(src + 4) == 0xFFFFFFFF {
        return json_err(&format!("Clip {} is deleted.", clip_index));
    }
    let old_pos = rd_i32(src + 0);
    let old_len = rd_i32(src + 8);
    if split_ticks <= old_pos || split_ticks >= old_pos + old_len {
        return json_err(&format!(
            "split_ticks {} must be strictly inside clip bounds ({}..{}).",
            split_ticks, old_pos, old_pos + old_len
        ));
    }
    let left_len = split_ticks - old_pos;
    let right_len = (old_pos + old_len) - split_ticks;
    let fn_add: unsafe extern "C" fn(u64, *mut c_void) -> u32 = std::mem::transmute(rd_u64(vtable + 8));

    let right_idx = br.with_lock(|| {
        let mut copy = vec![0u8; (item_size.max(256)) as usize];
        std::ptr::copy_nonoverlapping(src as *const u8, copy.as_mut_ptr(), item_size as usize);
        let ca = copy.as_mut_ptr() as usize;
        wr_i32(src + 8, left_len);
        wr_i32(ca + 0, split_ticks);
        wr_i32(ca + 8, right_len);
        fn_add(clist as u64, ca as *mut c_void)
    });
    br.refresh_ui();
    format!(
        "{{\"ok\":true,\"left_index\":{},\"right_index\":{},\"split_ticks\":{},\"left_length_ticks\":{},\"right_length_ticks\":{}}}",
        clip_index, right_idx, split_ticks, left_len, right_len
    )
}

unsafe fn impl_load_channel_file(path_utf8: &str, target_ch: i32) -> String {
    if path_utf8.is_empty() {
        return json_err("file_path is empty.");
    }
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let s_ch = std::slice::from_raw_parts((br.base + RVA_CREATE_CHANNEL) as *const u8, 16);
    let s_u8 = std::slice::from_raw_parts((br.base + RVA_UTF8_TO_DELPHI) as *const u8, 16);
    let s_u16 = std::slice::from_raw_parts((br.base + RVA_DELPHI_TO_U16) as *const u8, 16);
    if s_ch != SIG_CREATE_CHANNEL || s_u8 != SIG_UTF8_TO_DELPHI || s_u16 != SIG_DELPHI_TO_U16 {
        return json_err("Channel loader signature mismatch in FLEngine_x64.dll.");
    }

    let c_path = match std::ffi::CString::new(path_utf8) {
        Ok(c) => c,
        Err(_) => return json_err("file_path contains NUL byte."),
    };

    let fn_create_ch: unsafe extern "C" fn(i32, u8, u8) -> u64 = std::mem::transmute(br.base + RVA_CREATE_CHANNEL);
    let fn_utf8_to_delphi: unsafe extern "C" fn(*mut u64, *const c_char) = std::mem::transmute(br.base + RVA_UTF8_TO_DELPHI);
    let fn_delphi_to_u16: unsafe extern "C" fn(*mut u64, u64) = std::mem::transmute(br.base + RVA_DELPHI_TO_U16);
    let fn_free_str: unsafe extern "C" fn(*mut u64) = std::mem::transmute(br.base + RVA_FREE_STR);
    let fn_free_u16: unsafe extern "C" fn(*mut u64, i32) = std::mem::transmute(br.base + RVA_FREE_USTR_ARR);

    let mut ch_obj: u64 = 0;
    let mut reused = false;
    if target_ch >= 0 {
        let p_list = rd_u64(br.base + RVA_CHANNELS_LIST_PTR) as usize;
        if p_list != 0 {
            let clist = rd_u64(p_list) as usize;
            if clist != 0 {
                let count = rd_i32(clist + 16).clamp(0, 2048);
                let items = rd_u64(clist + 8) as usize;
                if items != 0 && target_ch < count {
                    ch_obj = rd_u64(items + 8 * (target_ch as usize));
                    reused = ch_obj != 0;
                }
            }
        }
    }
    if ch_obj == 0 {
        ch_obj = fn_create_ch(-1, 1, 1);
    }
    if ch_obj == 0 {
        return json_err("CreateChannel returned null.");
    }
    let mut d_utf8: u64 = 0;
    let mut d_u16: u64 = 0;
    fn_utf8_to_delphi(&mut d_utf8, c_path.as_ptr());
    fn_delphi_to_u16(&mut d_u16, d_utf8);
    if d_u16 != 0 {
        let vt = rd_u64(ch_obj as usize) as usize;
        let fn_load: unsafe extern "C" fn(u64, u64, u8, u16, u64, f64) = std::mem::transmute(rd_u64(vt + 0x150));
        fn_load(ch_obj, d_u16, 1, 0, 0, -1.0);
    }
    fn_free_str(&mut d_utf8);
    fn_free_u16(&mut d_u16, 1);

    // Find channel 0-based index in ChannelsList
    let mut ch_idx: i32 = if reused { target_ch } else { -1 };
    if ch_idx < 0 {
        let p_list = rd_u64(br.base + RVA_CHANNELS_LIST_PTR) as usize;
        if p_list != 0 {
            let clist = rd_u64(p_list) as usize;
            if clist != 0 {
                let count = rd_i32(clist + 16).clamp(0, 2048);
                let items = rd_u64(clist + 8) as usize;
                if items != 0 {
                    for i in 0..count {
                        if rd_u64(items + 8 * (i as usize)) == ch_obj {
                            ch_idx = i;
                            break;
                        }
                    }
                    if ch_idx < 0 && count > 0 {
                        ch_idx = count - 1;
                    }
                }
            }
        }
    }
    format!(
        "{{\"ok\":true,\"channel\":{},\"channel_1based\":{},\"reused\":{},\"file_path\":{}}}",
        ch_idx,
        if ch_idx >= 0 { ch_idx + 1 } else { -1 },
        reused,
        json_escape(path_utf8)
    )
}

unsafe fn impl_fl_engine_action(action: &str) -> String {
    let br = match FlBridge::acquire() {
        Ok(b) => b,
        Err(e) => return json_err(&e),
    };
    let clean = action.trim().to_ascii_lowercase();
    enum DispatchKind {
        NoArgs(usize, [u8; 16]),
        Stretch(i32),
    }
    let spec = match clean.as_str() {
        "auto_to_clip" => DispatchKind::NoArgs(RVA_AUTO_TO_CLIP, SIG_AUTO_TO_CLIP),
        "merge_auto_clips" => DispatchKind::NoArgs(RVA_MERGE_AUTO_CLIPS, SIG_MERGE_AUTO_CLIPS),
        "smart_disable" => DispatchKind::NoArgs(RVA_SMART_DISABLE, SIG_SMART_DISABLE),
        "purge_unused_clips" => DispatchKind::NoArgs(RVA_PURGE_UNUSED, SIG_PURGE_UNUSED),
        "reverse_selected_clips" => DispatchKind::NoArgs(RVA_REVERSE_CLIPS, SIG_REVERSE_CLIPS),
        "enable_auto_crossfades" => DispatchKind::NoArgs(RVA_AUTO_CROSSFADES, SIG_AUTO_CROSSFADES),
        "export_stems" => DispatchKind::NoArgs(RVA_EXPORT_STEMS, SIG_EXPORT_STEMS),
        "render_all_tracks" => DispatchKind::NoArgs(RVA_RENDER_ALL_TRACKS, SIG_RENDER_ALL_TRACKS),
        "render_selection" => DispatchKind::NoArgs(RVA_RENDER_SELECTION, SIG_RENDER_SELECTION),
        "pitch_selected_down" => DispatchKind::NoArgs(RVA_PITCH_DOWN_CLIPS, SIG_PITCH_DOWN_CLIPS),
        "auto_create_variants" => DispatchKind::NoArgs(RVA_AUTO_VARIANTS, SIG_AUTO_VARIANTS),
        "switch_stretch" => DispatchKind::Stretch(7),
        "switch_stretch_pro" => DispatchKind::Stretch(8),
        _ => return json_err(&format!("Unknown fl_engine_action '{}'", action)),
    };

    match spec {
        DispatchKind::NoArgs(rva, sig) => {
            let live = std::slice::from_raw_parts((br.base + rva) as *const u8, 16);
            if live != sig {
                return json_err(&format!("Signature mismatch in FLEngine_x64.dll for action '{}'", clean));
            }
            let f: unsafe extern "C" fn() -> i64 = std::mem::transmute(br.base + rva);
            let _ = f();
        }
        DispatchKind::Stretch(mode) => {
            let live = std::slice::from_raw_parts((br.base + RVA_SWITCH_STRETCH) as *const u8, 16);
            if live != SIG_SWITCH_STRETCH {
                return json_err("Signature mismatch in FLEngine_x64.dll for switch_stretch");
            }
            let f: unsafe extern "C" fn(i32, u8) = std::mem::transmute(br.base + RVA_SWITCH_STRETCH);
            f(mode, 1);
        }
    }
    br.refresh_ui();
    format!("{{\"ok\":true,\"action\":{}}}", json_escape(&clean))
}

// ─── Win32 UI Automation (Window Enum, Hotkey, Click, WM_DROPFILES) ────────

struct WinEntry {
    hwnd: usize,
    class_name: String,
    title: String,
    rect: RECT,
}

unsafe fn wbuf_to_string(buf: &[u16], len: i32) -> String {
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())])
}

extern "system" fn enum_cb(hwnd: HWND, lparam: isize) -> BOOL {
    unsafe {
        let ctx = &mut *(lparam as *mut (u32, Vec<WinEntry>));
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != ctx.0 || IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut cbuf = [0u16; 128];
        let clen = GetClassNameW(hwnd, cbuf.as_mut_ptr(), 128);
        let mut tbuf = [0u16; 256];
        let tlen = GetWindowTextW(hwnd, tbuf.as_mut_ptr(), 256);
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect);
        ctx.1.push(WinEntry {
            hwnd: hwnd as usize,
            class_name: wbuf_to_string(&cbuf, clen),
            title: wbuf_to_string(&tbuf, tlen),
            rect,
        });
    }
    1
}

unsafe fn list_pid_windows() -> Vec<WinEntry> {
    let mut ctx = (GetCurrentProcessId(), Vec::<WinEntry>::new());
    EnumWindows(enum_cb, (&mut ctx as *mut (u32, Vec<WinEntry>)) as isize);
    ctx.1
}

unsafe fn find_fl_main_window() -> Option<WinEntry> {
    let wins = list_pid_windows();
    if let Some(pos) = wins.iter().position(|w| w.class_name == "TFruityLoopsMainForm") {
        return Some(wins.into_iter().nth(pos).unwrap());
    }
    wins.into_iter().max_by_key(|w| {
        let width = (w.rect.right - w.rect.left).max(0) as i64;
        let height = (w.rect.bottom - w.rect.top).max(0) as i64;
        width * height
    })
}

unsafe fn impl_windows_info() -> String {
    let wins = list_pid_windows();
    let items: Vec<String> = wins
        .iter()
        .map(|w| {
            format!(
                "{{\"hwnd\":{},\"class\":{},\"title\":{},\"rect\":[{},{},{},{}]}}",
                w.hwnd,
                json_escape(&w.class_name),
                json_escape(&w.title),
                w.rect.left,
                w.rect.top,
                w.rect.right,
                w.rect.bottom
            )
        })
        .collect();
    format!("{{\"ok\":true,\"count\":{},\"windows\":[{}]}}", items.len(), items.join(","))
}

fn make_key_input(vk: u16, up: bool) -> Input {
    let mut flags = if up { KEYEVENTF_KEYUP } else { 0 };
    if matches!(vk, 0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x6F) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    Input {
        r#type: INPUT_KEYBOARD,
        u: InputUnion {
            ki: KeybdInput {
                w_vk: vk,
                w_scan: 0,
                dw_flags: flags,
                time: 0,
                dw_extra_info: 0,
            },
        },
    }
}

unsafe fn impl_hotkey(vk: i32, ctrl: i32, alt: i32, shift: i32) -> String {
    if vk <= 0 || vk > 255 {
        return json_err(&format!("Invalid virtual key code: {}.", vk));
    }
    if let Some(win) = find_fl_main_window() {
        let hwnd = win.hwnd as HWND;
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd);
    }
    let mut seq = Vec::<Input>::new();
    if ctrl != 0 { seq.push(make_key_input(0x11, false)); }
    if alt != 0 { seq.push(make_key_input(0x12, false)); }
    if shift != 0 { seq.push(make_key_input(0x10, false)); }
    seq.push(make_key_input(vk as u16, false));
    seq.push(make_key_input(vk as u16, true));
    if shift != 0 { seq.push(make_key_input(0x10, true)); }
    if alt != 0 { seq.push(make_key_input(0x12, true)); }
    if ctrl != 0 { seq.push(make_key_input(0x11, true)); }

    let sent = SendInput(seq.len() as u32, seq.as_ptr(), std::mem::size_of::<Input>() as i32);
    format!("{{\"ok\":true,\"vk\":{},\"ctrl\":{},\"alt\":{},\"shift\":{},\"events_sent\":{}}}", vk, ctrl != 0, alt != 0, shift != 0, sent)
}

fn make_mouse_input(flags: u32, mouse_data: u32) -> Input {
    Input {
        r#type: INPUT_MOUSE,
        u: InputUnion {
            mi: MouseInput {
                dx: 0,
                dy: 0,
                mouse_data,
                dw_flags: flags,
                time: 0,
                dw_extra_info: 0,
            },
        },
    }
}

fn mouse_btn_flags(button: &str) -> (u32, u32) {
    match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    }
}

fn resolve_window_coords(rect: &RECT, x: f64, y: f64) -> (i32, i32) {
    let w = (rect.right - rect.left).max(1);
    let h = (rect.bottom - rect.top).max(1);
    if (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) {
        (rect.left + (x * (w as f64)).round() as i32, rect.top + (y * (h as f64)).round() as i32)
    } else {
        (rect.left + x.round() as i32, rect.top + y.round() as i32)
    }
}

unsafe fn focus_hwnd(hwnd: HWND) {
    if IsIconic(hwnd) != 0 {
        ShowWindow(hwnd, SW_RESTORE);
    }
    SetForegroundWindow(hwnd);
}

unsafe fn impl_click(x: f64, y: f64, button: &str, double_click: i32) -> String {
    let win = match find_fl_main_window() {
        Some(w) => w,
        None => return json_err("No visible window found for current process."),
    };
    focus_hwnd(win.hwnd as HWND);

    let (sx, sy) = resolve_window_coords(&win.rect, x, y);
    SetCursorPos(sx, sy);

    let (down_f, up_f) = mouse_btn_flags(button);
    let clicks = if double_click != 0 { 2 } else { 1 };
    let mut seq = Vec::<Input>::with_capacity(clicks * 2);
    for _ in 0..clicks {
        seq.push(make_mouse_input(down_f, 0));
        seq.push(make_mouse_input(up_f, 0));
    }
    let sent = SendInput(seq.len() as u32, seq.as_ptr(), std::mem::size_of::<Input>() as i32);
    format!("{{\"ok\":true,\"screen_x\":{},\"screen_y\":{},\"button\":{},\"double_click\":{},\"events_sent\":{}}}", sx, sy, json_escape(button), double_click != 0, sent)
}

unsafe fn impl_drag(x1: f64, y1: f64, x2: f64, y2: f64, button: &str, steps: i32) -> String {
    let win = match find_fl_main_window() {
        Some(w) => w,
        None => return json_err("No visible window found for drag."),
    };
    focus_hwnd(win.hwnd as HWND);
    let (sx1, sy1) = resolve_window_coords(&win.rect, x1, y1);
    let (sx2, sy2) = resolve_window_coords(&win.rect, x2, y2);
    let (down_f, up_f) = mouse_btn_flags(button);
    let n = steps.clamp(2, 40);

    SetCursorPos(sx1, sy1);
    let down_ev = make_mouse_input(down_f, 0);
    SendInput(1, &down_ev, std::mem::size_of::<Input>() as i32);
    for i in 1..=n {
        let t = (i as f64) / (n as f64);
        let cx = sx1 + ((sx2 - sx1) as f64 * t).round() as i32;
        let cy = sy1 + ((sy2 - sy1) as f64 * t).round() as i32;
        SetCursorPos(cx, cy);
        Sleep(8);
    }
    let up_ev = make_mouse_input(up_f, 0);
    SendInput(1, &up_ev, std::mem::size_of::<Input>() as i32);
    format!(
        "{{\"ok\":true,\"start\":[{},{}],\"end\":[{},{}],\"button\":{},\"steps\":{}}}",
        sx1, sy1, sx2, sy2, json_escape(button), n
    )
}

unsafe fn impl_type_text(text: &str) -> String {
    if text.is_empty() {
        return json_err("text is empty.");
    }
    if let Some(win) = find_fl_main_window() {
        focus_hwnd(win.hwnd as HWND);
    }
    let utf16: Vec<u16> = text.encode_utf16().collect();
    let mut seq = Vec::<Input>::with_capacity(utf16.len() * 2);
    for unit in &utf16 {
        seq.push(Input {
            r#type: INPUT_KEYBOARD,
            u: InputUnion {
                ki: KeybdInput { w_vk: 0, w_scan: *unit, dw_flags: KEYEVENTF_UNICODE, time: 0, dw_extra_info: 0 },
            },
        });
        seq.push(Input {
            r#type: INPUT_KEYBOARD,
            u: InputUnion {
                ki: KeybdInput { w_vk: 0, w_scan: *unit, dw_flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dw_extra_info: 0 },
            },
        });
    }
    let sent = SendInput(seq.len() as u32, seq.as_ptr(), std::mem::size_of::<Input>() as i32);
    format!("{{\"ok\":true,\"chars\":{},\"events_sent\":{}}}", utf16.len(), sent)
}

unsafe fn impl_scroll(x: f64, y: f64, delta: i32) -> String {
    let win = match find_fl_main_window() {
        Some(w) => w,
        None => return json_err("No visible window found for scroll."),
    };
    focus_hwnd(win.hwnd as HWND);
    let (sx, sy) = resolve_window_coords(&win.rect, x, y);
    SetCursorPos(sx, sy);
    let ev = make_mouse_input(MOUSEEVENTF_WHEEL, (delta.saturating_mul(120)) as i32 as u32);
    let sent = SendInput(1, &ev, std::mem::size_of::<Input>() as i32);
    format!("{{\"ok\":true,\"screen_x\":{},\"screen_y\":{},\"delta\":{},\"events_sent\":{}}}", sx, sy, delta, sent)
}

unsafe fn impl_focus_window(query: &str) -> String {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return json_err("window query is empty.");
    }
    let wins = list_pid_windows();
    let hit = wins.into_iter().find(|w| {
        w.title.to_lowercase().contains(&q) || w.class_name.to_lowercase().contains(&q)
    });
    match hit {
        Some(w) => {
            focus_hwnd(w.hwnd as HWND);
            format!(
                "{{\"ok\":true,\"hwnd\":{},\"class\":{},\"title\":{},\"rect\":[{},{},{},{}]}}",
                w.hwnd,
                json_escape(&w.class_name),
                json_escape(&w.title),
                w.rect.left,
                w.rect.top,
                w.rect.right,
                w.rect.bottom
            )
        }
        None => json_err(&format!("No visible window matching '{}'.", query)),
    }
}

unsafe fn impl_drop_file(path_utf8: &str) -> String {
    let win = match find_fl_main_window() {
        Some(w) => w,
        None => return json_err("No visible FL Studio window found for WM_DROPFILES."),
    };
    if path_utf8.is_empty() {
        return json_err("file_path is empty.");
    }
    let wlen = MultiByteToWideChar(CP_UTF8, 0, path_utf8.as_ptr(), path_utf8.len() as i32, null_mut(), 0);
    if wlen <= 0 {
        return json_err("Failed to convert file_path to UTF-16.");
    }
    let total_wchars = (wlen as usize) + 2; // double-NUL terminator
    let total_bytes = std::mem::size_of::<DropFiles>() + total_wchars * 2;
    let hglobal = GlobalAlloc(GHND, total_bytes);
    if hglobal.is_null() {
        return json_err("GlobalAlloc failed.");
    }
    let mem = GlobalLock(hglobal);
    if mem.is_null() {
        return json_err("GlobalLock failed.");
    }
    let df = DropFiles {
        p_files: std::mem::size_of::<DropFiles>() as u32,
        pt_x: (win.rect.right - win.rect.left) / 2,
        pt_y: (win.rect.bottom - win.rect.top) / 2,
        f_nc: 0,
        f_wide: 1,
    };
    std::ptr::write(mem as *mut DropFiles, df);
    let wptr = (mem as usize + std::mem::size_of::<DropFiles>()) as *mut u16;
    MultiByteToWideChar(CP_UTF8, 0, path_utf8.as_ptr(), path_utf8.len() as i32, wptr, wlen);
    *wptr.add(wlen as usize) = 0;
    *wptr.add((wlen as usize) + 1) = 0;
    GlobalUnlock(hglobal);

    let posted = PostMessageW(win.hwnd as HWND, WM_DROPFILES, hglobal as usize, 0);
    if posted == 0 {
        return json_err("PostMessageW(WM_DROPFILES) failed.");
    }
    format!("{{\"ok\":true,\"hwnd\":{},\"file_path\":{}}}", win.hwnd, json_escape(path_utf8))
}

// ─── Python Entrypoints ──────────────────────────────────────────────────────

unsafe extern "C" fn py_playlist_clips_list(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut track: c_int = 0;
    if (api.arg_parse_tuple)(args, b"i\0".as_ptr() as *const c_char, &mut track) == 0 {
        return null_mut();
    }
    py_str(&impl_clips_list(track))
}

unsafe extern "C" fn py_playlist_clip_add(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut track, mut pos, mut len, mut pat, mut ch) = (0, 0, 0, 0, -1);
    if (api.arg_parse_tuple)(args, b"iiiii\0".as_ptr() as *const c_char, &mut track, &mut pos, &mut len, &mut pat, &mut ch) == 0 {
        return null_mut();
    }
    py_str(&impl_clip_add(track, pos, len, pat, ch))
}

unsafe extern "C" fn py_playlist_clip_move(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut idx, mut tr, mut pos, mut len) = (0, 0, -1, 0);
    if (api.arg_parse_tuple)(args, b"iiii\0".as_ptr() as *const c_char, &mut idx, &mut tr, &mut pos, &mut len) == 0 {
        return null_mut();
    }
    py_str(&impl_clip_move(idx, tr, pos, len))
}

unsafe extern "C" fn py_playlist_clip_delete(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut idx, mut tr) = (-1, 0);
    if (api.arg_parse_tuple)(args, b"ii\0".as_ptr() as *const c_char, &mut idx, &mut tr) == 0 {
        return null_mut();
    }
    py_str(&impl_clip_delete(idx, tr))
}

unsafe extern "C" fn py_fl_hotkey(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut vk, mut ctrl, mut alt, mut shift) = (0, 0, 0, 0);
    if (api.arg_parse_tuple)(args, b"iiii\0".as_ptr() as *const c_char, &mut vk, &mut ctrl, &mut alt, &mut shift) == 0 {
        return null_mut();
    }
    py_str(&impl_hotkey(vk, ctrl, alt, shift))
}

unsafe extern "C" fn py_fl_click(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut x, mut y): (c_double, c_double) = (0.0, 0.0);
    let mut btn: *const c_char = null_mut();
    let mut dbl: c_int = 0;
    if (api.arg_parse_tuple)(args, b"ddsi\0".as_ptr() as *const c_char, &mut x, &mut y, &mut btn, &mut dbl) == 0 {
        return null_mut();
    }
    let btn_str = if btn.is_null() { "left" } else { CStr::from_ptr(btn).to_str().unwrap_or("left") };
    py_str(&impl_click(x, y, btn_str, dbl))
}

unsafe extern "C" fn py_fl_drop_file(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut path_ptr: *const c_char = null_mut();
    if (api.arg_parse_tuple)(args, b"s\0".as_ptr() as *const c_char, &mut path_ptr) == 0 {
        return null_mut();
    }
    let path_str = if path_ptr.is_null() { "" } else { CStr::from_ptr(path_ptr).to_str().unwrap_or("") };
    py_str(&impl_drop_file(path_str))
}

unsafe extern "C" fn py_fl_windows_info(_self: *mut c_void, _args: *mut c_void) -> *mut c_void {
    py_str(&impl_windows_info())
}

unsafe extern "C" fn py_fl_drag(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut x1, mut y1, mut x2, mut y2): (c_double, c_double, c_double, c_double) = (0.0, 0.0, 0.0, 0.0);
    let mut btn: *const c_char = null_mut();
    let mut steps: c_int = 10;
    if (api.arg_parse_tuple)(args, b"ddddsi\0".as_ptr() as *const c_char, &mut x1, &mut y1, &mut x2, &mut y2, &mut btn, &mut steps) == 0 {
        return null_mut();
    }
    let btn_str = if btn.is_null() { "left" } else { CStr::from_ptr(btn).to_str().unwrap_or("left") };
    py_str(&impl_drag(x1, y1, x2, y2, btn_str, steps))
}

unsafe extern "C" fn py_fl_type_text(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut text_ptr: *const c_char = null_mut();
    if (api.arg_parse_tuple)(args, b"s\0".as_ptr() as *const c_char, &mut text_ptr) == 0 {
        return null_mut();
    }
    let s = if text_ptr.is_null() { "" } else { CStr::from_ptr(text_ptr).to_str().unwrap_or("") };
    py_str(&impl_type_text(s))
}

unsafe extern "C" fn py_fl_scroll(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut x, mut y): (c_double, c_double) = (0.0, 0.0);
    let mut delta: c_int = 0;
    if (api.arg_parse_tuple)(args, b"ddi\0".as_ptr() as *const c_char, &mut x, &mut y, &mut delta) == 0 {
        return null_mut();
    }
    py_str(&impl_scroll(x, y, delta))
}

unsafe extern "C" fn py_fl_focus_window(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut q_ptr: *const c_char = null_mut();
    if (api.arg_parse_tuple)(args, b"s\0".as_ptr() as *const c_char, &mut q_ptr) == 0 {
        return null_mut();
    }
    let q = if q_ptr.is_null() { "" } else { CStr::from_ptr(q_ptr).to_str().unwrap_or("") };
    py_str(&impl_focus_window(q))
}

unsafe extern "C" fn py_fl_load_channel_file(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut p_ptr: *const c_char = null_mut();
    let mut target_ch: c_int = -1;
    if (api.arg_parse_tuple)(args, b"s|i\0".as_ptr() as *const c_char, &mut p_ptr, &mut target_ch) == 0 {
        return null_mut();
    }
    let s = if p_ptr.is_null() { "" } else { CStr::from_ptr(p_ptr).to_str().unwrap_or("") };
    py_str(&impl_load_channel_file(s, target_ch))
}

unsafe extern "C" fn py_fl_engine_action(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut a_ptr: *const c_char = null_mut();
    if (api.arg_parse_tuple)(args, b"s\0".as_ptr() as *const c_char, &mut a_ptr) == 0 {
        return null_mut();
    }
    let act = if a_ptr.is_null() { "" } else { CStr::from_ptr(a_ptr).to_str().unwrap_or("") };
    py_str(&impl_fl_engine_action(act))
}

unsafe extern "C" fn py_playlist_clip_fades(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut idx: c_int = 0;
    let (mut in_ms, mut out_ms, mut t_in, mut t_out, mut gain): (c_double, c_double, c_double, c_double, c_double) = (-1.0, -1.0, -999.0, -999.0, -1.0);
    if (api.arg_parse_tuple)(args, b"iddddd\0".as_ptr() as *const c_char, &mut idx, &mut in_ms, &mut out_ms, &mut t_in, &mut t_out, &mut gain) == 0 {
        return null_mut();
    }
    py_str(&impl_clip_fades(idx, in_ms, out_ms, t_in, t_out, gain))
}

unsafe extern "C" fn py_playlist_clip_slice(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let (mut idx, mut split_ticks): (c_int, c_int) = (0, 0);
    if (api.arg_parse_tuple)(args, b"ii\0".as_ptr() as *const c_char, &mut idx, &mut split_ticks) == 0 {
        return null_mut();
    }
    py_str(&impl_clip_slice(idx, split_ticks))
}

// ─── WASAPI Loopback Live Audio Analyzer ("Живые уши") ──────────────────────

const CLSID_MMDEVICE_ENUMERATOR: GUID = GUID {
    data1: 0xBCDE0395, data2: 0xE52F, data3: 0x467C,
    data4: [0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E],
};
const IID_IMMDEVICE_ENUMERATOR: GUID = GUID {
    data1: 0xA95664D2, data2: 0x9614, data3: 0x4F35,
    data4: [0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6],
};
const IID_IAUDIO_CLIENT: GUID = GUID {
    data1: 0x1CB9AD4C, data2: 0xDBFA, data3: 0x4C32,
    data4: [0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2],
};
const IID_IAUDIO_CAPTURE_CLIENT: GUID = GUID {
    data1: 0xC8ADBD64, data2: 0xE71E, data3: 0x48A0,
    data4: [0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17],
};

#[inline]
unsafe fn com_vt(obj: *mut c_void, idx: usize) -> usize {
    let vt = *(obj as *const *const usize);
    *vt.add(idx)
}

#[inline]
unsafe fn com_release(obj: *mut c_void) {
    if !obj.is_null() {
        let f: unsafe extern "system" fn(*mut c_void) -> u32 = std::mem::transmute(com_vt(obj, 2));
        f(obj);
    }
}

fn goertzel_db(mono: &[f32], sr: f64, freqs: &[f64]) -> f64 {
    if mono.is_empty() || sr <= 0.0 {
        return -96.0;
    }
    let slice = if mono.len() > 16384 { &mono[mono.len() - 16384..] } else { mono };
    let n = slice.len() as f64;
    let mut sum_e = 0.0f64;
    for &freq in freqs {
        if freq >= sr * 0.49 {
            continue;
        }
        let omega = 2.0 * std::f64::consts::PI * freq / sr;
        let coeff = 2.0 * omega.cos();
        let (mut q1, mut q2) = (0.0f64, 0.0f64);
        for (i, &s) in slice.iter().enumerate() {
            let win = 0.5 * (1.0 - (2.0 * std::f64::consts::PI * (i as f64) / n).cos());
            let q0 = coeff * q1 - q2 + (s as f64) * win;
            q2 = q1;
            q1 = q0;
        }
        let power = (q1 * q1 + q2 * q2 - q1 * q2 * coeff).max(0.0);
        sum_e += power / (n * n * 0.125).max(1.0);
    }
    let avg = sum_e / (freqs.len().max(1) as f64);
    if avg <= 1e-12 {
        -96.0
    } else {
        (10.0 * avg.log10()).clamp(-96.0, 6.0)
    }
}

unsafe fn impl_live_audio_analyze(duration_ms: i32) -> String {
    let dur = duration_ms.clamp(150, 2500);
    let hr_co = CoInitializeEx(null_mut(), 0);
    let should_uninit = hr_co == 0 || hr_co == 1;
    if hr_co < 0 && hr_co != -2147417850i32 /* RPC_E_CHANGED_MODE */ {
        return json_err(&format!("CoInitializeEx failed: 0x{:08x}", hr_co as u32));
    }

    let mut p_enum: *mut c_void = null_mut();
    let mut p_dev: *mut c_void = null_mut();
    let mut p_client: *mut c_void = null_mut();
    let mut p_cap: *mut c_void = null_mut();
    let mut p_fmt: *mut WaveFormatEx = null_mut();

    let cleanup = |p_enum: *mut c_void, p_dev: *mut c_void, p_client: *mut c_void, p_cap: *mut c_void, p_fmt: *mut WaveFormatEx| {
        com_release(p_cap);
        com_release(p_client);
        com_release(p_dev);
        com_release(p_enum);
        if !p_fmt.is_null() {
            CoTaskMemFree(p_fmt as *mut c_void);
        }
        if should_uninit {
            CoUninitialize();
        }
    };

    let hr = CoCreateInstance(
        &CLSID_MMDEVICE_ENUMERATOR,
        null_mut(),
        23, // CLSCTX_ALL
        &IID_IMMDEVICE_ENUMERATOR,
        &mut p_enum,
    );
    if hr < 0 || p_enum.is_null() {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("IMMDeviceEnumerator creation failed: 0x{:08x}", hr as u32));
    }

    let fn_get_def: unsafe extern "system" fn(*mut c_void, i32, i32, *mut *mut c_void) -> i32 =
        std::mem::transmute(com_vt(p_enum, 4));
    let hr = fn_get_def(p_enum, 0 /* eRender */, 0 /* eConsole */, &mut p_dev);
    if hr < 0 || p_dev.is_null() {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("No default audio render device: 0x{:08x}", hr as u32));
    }

    let fn_activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> i32 =
        std::mem::transmute(com_vt(p_dev, 3));
    let hr = fn_activate(p_dev, &IID_IAUDIO_CLIENT, 23, null_mut(), &mut p_client);
    if hr < 0 || p_client.is_null() {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("Activate IAudioClient failed: 0x{:08x}", hr as u32));
    }

    let fn_get_fmt: unsafe extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32 =
        std::mem::transmute(com_vt(p_client, 8));
    let hr = fn_get_fmt(p_client, &mut p_fmt);
    if hr < 0 || p_fmt.is_null() {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("GetMixFormat failed: 0x{:08x}", hr as u32));
    }

    let sr = (*p_fmt).n_samples_per_sec as f64;
    let chs = ((*p_fmt).n_channels as usize).max(1);
    let bits = (*p_fmt).w_bits_per_sample;
    let tag = (*p_fmt).w_format_tag;
    let sub_tag = if tag == 0xFFFE && (*p_fmt).cb_size >= 22 {
        rd_u32((p_fmt as usize) + 24)
    } else {
        tag as u32
    };
    let is_float = sub_tag == 3 && bits == 32;
    let is_i16 = sub_tag == 1 && bits == 16;

    let fn_init: unsafe extern "system" fn(*mut c_void, i32, u32, i64, i64, *const WaveFormatEx, *const GUID) -> i32 =
        std::mem::transmute(com_vt(p_client, 3));
    let hr = fn_init(p_client, 0, 0x00020000 /* LOOPBACK */, 10_000_000, 0, p_fmt, null_mut());
    if hr < 0 {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("IAudioClient::Initialize loopback failed: 0x{:08x}", hr as u32));
    }

    let fn_get_srv: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32 =
        std::mem::transmute(com_vt(p_client, 14));
    let hr = fn_get_srv(p_client, &IID_IAUDIO_CAPTURE_CLIENT, &mut p_cap);
    if hr < 0 || p_cap.is_null() {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err(&format!("GetService IAudioCaptureClient failed: 0x{:08x}", hr as u32));
    }

    let fn_start: unsafe extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(com_vt(p_client, 10));
    let fn_stop: unsafe extern "system" fn(*mut c_void) -> i32 = std::mem::transmute(com_vt(p_client, 11));
    let fn_next_pkt: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32 = std::mem::transmute(com_vt(p_cap, 5));
    let fn_get_buf: unsafe extern "system" fn(*mut c_void, *mut *mut u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32 =
        std::mem::transmute(com_vt(p_cap, 3));
    let fn_rel_buf: unsafe extern "system" fn(*mut c_void, u32) -> i32 = std::mem::transmute(com_vt(p_cap, 4));

    if fn_start(p_client) < 0 {
        cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);
        return json_err("IAudioClient::Start failed.");
    }

    let mut mono = Vec::<f32>::with_capacity(((sr as usize) * (dur as usize) / 1000).min(240_000));
    let (mut sum_l2, mut sum_r2, mut sum_lr, mut sum_diff2, mut sum_mid2) = (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
    let mut peak = 0.0f64;
    let mut total_frames: usize = 0;

    let mut elapsed = 0;
    while elapsed < dur {
        Sleep(15);
        elapsed += 15;
        loop {
            let mut pkt_frames: u32 = 0;
            if fn_next_pkt(p_cap, &mut pkt_frames) < 0 || pkt_frames == 0 {
                break;
            }
            let mut data_ptr: *mut u8 = null_mut();
            let mut frames_read: u32 = 0;
            let mut flags: u32 = 0;
            if fn_get_buf(p_cap, &mut data_ptr, &mut frames_read, &mut flags, null_mut(), null_mut()) < 0 {
                break;
            }
            let silent_flag = (flags & 0x2) != 0 || data_ptr.is_null();
            for f in 0..(frames_read as usize) {
                let (l, r) = if silent_flag {
                    (0.0f64, 0.0f64)
                } else if is_float {
                    let fp = (data_ptr as *const f32).add(f * chs);
                    let lv = std::ptr::read_unaligned(fp) as f64;
                    let rv = if chs > 1 { std::ptr::read_unaligned(fp.add(1)) as f64 } else { lv };
                    (lv, rv)
                } else if is_i16 {
                    let ip = (data_ptr as *const i16).add(f * chs);
                    let lv = (std::ptr::read_unaligned(ip) as f64) / 32768.0;
                    let rv = if chs > 1 { (std::ptr::read_unaligned(ip.add(1)) as f64) / 32768.0 } else { lv };
                    (lv, rv)
                } else {
                    (0.0f64, 0.0f64)
                };
                peak = peak.max(l.abs()).max(r.abs());
                sum_l2 += l * l;
                sum_r2 += r * r;
                sum_lr += l * r;
                let m = 0.5 * (l + r);
                let s = 0.5 * (l - r);
                sum_mid2 += m * m;
                sum_diff2 += s * s;
                if mono.len() < 240_000 {
                    mono.push(m as f32);
                }
            }
            total_frames += frames_read as usize;
            fn_rel_buf(p_cap, frames_read);
        }
    }

    fn_stop(p_client);
    cleanup(p_enum, p_dev, p_client, p_cap, p_fmt);

    let n = (total_frames.max(1)) as f64;
    let rms_lin = ((sum_l2 + sum_r2) / (2.0 * n)).sqrt();
    let peak_db = if peak <= 1e-6 { -96.0 } else { (20.0 * peak.log10()).clamp(-96.0, 12.0) };
    let rms_db = if rms_lin <= 1e-6 { -96.0 } else { (20.0 * rms_lin.log10()).clamp(-96.0, 12.0) };
    let lufs_approx = (rms_db - 0.691).clamp(-96.0, 6.0);
    let crest_db = (peak_db - rms_db).clamp(0.0, 40.0);
    let denom = (sum_l2 * sum_r2).sqrt();
    let correlation = if denom > 1e-12 { (sum_lr / denom).clamp(-1.0, 1.0) } else { 1.0 };
    let width = if sum_mid2 + sum_diff2 > 1e-12 {
        (sum_diff2 / (sum_mid2 + sum_diff2)).sqrt().clamp(0.0, 1.0)
    } else {
        0.0
    };

    let sub_db = goertzel_db(&mono, sr, &[42.0, 58.0, 75.0]);
    let bass_db = goertzel_db(&mono, sr, &[105.0, 145.0, 195.0]);
    let low_mid_db = goertzel_db(&mono, sr, &[280.0, 380.0, 500.0]);
    let mid_db = goertzel_db(&mono, sr, &[750.0, 1100.0, 1600.0]);
    let presence_db = goertzel_db(&mono, sr, &[2400.0, 3300.0, 4400.0]);
    let air_db = goertzel_db(&mono, sr, &[6500.0, 9500.0, 12500.0]);
    let is_silent = peak <= 1e-4;

    format!(
        "{{\"ok\":true,\"sample_rate\":{},\"channels\":{},\"frames\":{},\"silent\":{},\"peak_db\":{:.2},\"rms_db\":{:.2},\"lufs_approx\":{:.2},\"crest_db\":{:.2},\"correlation\":{:.3},\"stereo_width\":{:.3},\"bands\":{{\"sub_db\":{:.2},\"bass_db\":{:.2},\"low_mid_db\":{:.2},\"mid_db\":{:.2},\"presence_db\":{:.2},\"air_db\":{:.2}}}}}",
        sr as u32, chs, total_frames, is_silent, peak_db, rms_db, lufs_approx, crest_db, correlation, width,
        sub_db, bass_db, low_mid_db, mid_db, presence_db, air_db
    )
}

unsafe extern "C" fn py_live_audio_analyze(_self: *mut c_void, args: *mut c_void) -> *mut c_void {
    let api = match get_py_api() { Some(a) => a, None => return null_mut() };
    let mut duration_ms: c_int = 800;
    if (api.arg_parse_tuple)(args, b"i\0".as_ptr() as *const c_char, &mut duration_ms) == 0 {
        return null_mut();
    }
    py_str(&impl_live_audio_analyze(duration_ms))
}

// ─── Module Definition Table ─────────────────────────────────────────────────

static METHODS: [PyMethodDef; 18] = [
    PyMethodDef { ml_name: b"playlist_clips_list\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clips_list), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"playlist_clip_add\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clip_add), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"playlist_clip_move\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clip_move), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"playlist_clip_delete\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clip_delete), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_hotkey\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_hotkey), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_click\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_click), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_drop_file\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_drop_file), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_windows_info\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_windows_info), ml_flags: METH_NOARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_drag\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_drag), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_type_text\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_type_text), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_scroll\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_scroll), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_focus_window\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_focus_window), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_load_channel_file\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_load_channel_file), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"playlist_clip_fades\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clip_fades), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"playlist_clip_slice\0".as_ptr() as *const c_char, ml_meth: Some(py_playlist_clip_slice), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"live_audio_analyze\0".as_ptr() as *const c_char, ml_meth: Some(py_live_audio_analyze), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: b"fl_engine_action\0".as_ptr() as *const c_char, ml_meth: Some(py_fl_engine_action), ml_flags: METH_VARARGS, ml_doc: null_mut() },
    PyMethodDef { ml_name: null_mut(), ml_meth: None, ml_flags: 0, ml_doc: null_mut() },
];

static SLOTS: [PyModuleDefSlot; 2] = [
    PyModuleDefSlot {
        slot: PY_MOD_MULTIPLE_INTERPRETERS,
        value: PY_MOD_PER_INTERPRETER_GIL_SUPPORTED as *mut c_void,
    },
    PyModuleDefSlot { slot: 0, value: null_mut() },
];

static mut MODULE_DEF: PyModuleDef = PyModuleDef {
    m_base: PyModuleDefBase {
        ob_base: PyObject { ob_refcnt: 1, ob_type: null_mut() },
        m_init: None,
        m_index: 0,
        m_copy: null_mut(),
    },
    m_name: b"_flai_native\0".as_ptr() as *const c_char,
    m_doc: b"PEP-489 subinterpreter-safe FL Studio native bridge\0".as_ptr() as *const c_char,
    m_size: 0,
    m_methods: METHODS.as_ptr(),
    m_slots: SLOTS.as_ptr(),
    m_traverse: null_mut(),
    m_clear: null_mut(),
    m_free: null_mut(),
};

#[no_mangle]
pub unsafe extern "C" fn PyInit__flai_native() -> *mut c_void {
    if let Some(api) = get_py_api() {
        return (api.module_def_init)(&raw mut MODULE_DEF);
    }
    null_mut()
}
