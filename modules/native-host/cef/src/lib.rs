//! Fake `libcef.dll` for BetterNCM native plugins running under Wine.
//!
//! Exports the CEF 91.1.23 C API functions the plugin market's native plugins
//! import and builds CEF-compatible structs (base ref-counted header followed by
//! the vtable slots, in header order). Page values are handles; calling or
//! reading them goes through the host to the page and back.
#![allow(non_camel_case_types, clippy::missing_safety_doc)]

use std::ffi::c_void;
use std::ptr::{self, null_mut};
use std::sync::{Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value as Json, json};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;

/// `cef_thread_id_t::TID_RENDERER` in CEF 91.
pub const TID_RENDERER: i32 = 6;

type Fp = *const c_void;

// ---------------------------------------------------------------------------
// Host interface
// ---------------------------------------------------------------------------

/// Callbacks the host passes to [`bncm_shim_init`] before loading the plugin.
#[repr(C)]
pub struct ShimHostApi {
    /// Thread that plays CEF's renderer thread.
    pub rt_thread_id: u32,
    /// Queue a `cef_task_t*` on the RT thread. Ownership of one reference moves
    /// to the host, which releases it after running the task.
    pub post_task: unsafe extern "C" fn(task: *mut c_void, delay_ms: i64),
    /// level: 0 error, 1 warn, 2 info, 3 debug.
    pub log: unsafe extern "C" fn(level: u32, msg: *const u8, len: usize),
    /// Send an `invoke`/`op` request to the page and wait for its reply (JSON
    /// in, JSON out). Returns 0 when no reply will come (page gone, shutdown).
    pub request: unsafe extern "C" fn(
        json: *const u8,
        len: usize,
        out: *mut *mut u8,
        out_len: *mut usize,
    ) -> i32,
    /// Frees a reply buffer returned by `request`.
    pub free_reply: unsafe extern "C" fn(ptr: *mut u8, len: usize),
    /// The plugin dropped its last reference to a page handle.
    pub release: unsafe extern "C" fn(handle: u32, generation: u32),
    /// Current page generation; handles from older generations are dead.
    pub generation: unsafe extern "C" fn() -> u32,
}

static HOST: OnceLock<ShimHostApi> = OnceLock::new();

fn log(level: u32, msg: &str) {
    if let Some(host) = HOST.get() {
        unsafe { (host.log)(level, msg.as_ptr(), msg.len()) }
    }
}

fn on_rt() -> bool {
    HOST.get().is_some_and(|h| h.rt_thread_id == unsafe { GetCurrentThreadId() })
}

fn require_rt(what: &str) -> bool {
    let ok = on_rt();
    if !ok {
        log(1, &format!("{what} called off the renderer thread"));
    }
    ok
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn bncm_shim_init(api: *const ShimHostApi) -> i32 {
    let Some(api) = (unsafe { api.as_ref() }) else { return 0 };
    let copy = ShimHostApi {
        rt_thread_id: api.rt_thread_id,
        post_task: api.post_task,
        log: api.log,
        request: api.request,
        free_reply: api.free_reply,
        release: api.release,
        generation: api.generation,
    };
    HOST.set(copy).is_ok() as i32
}

fn generation() -> u32 {
    HOST.get().map_or(0, |h| unsafe { (h.generation)() })
}

/// Round trip to the page. `None` when the page or the host is going away.
fn request(req: &Json) -> Option<Json> {
    let host = HOST.get()?;
    let body = serde_json::to_vec(req).ok()?;
    let mut out: *mut u8 = null_mut();
    let mut out_len = 0usize;
    let ok = unsafe { (host.request)(body.as_ptr(), body.len(), &mut out, &mut out_len) };
    if ok == 0 || out.is_null() {
        return None;
    }
    let reply = serde_json::from_slice(unsafe { std::slice::from_raw_parts(out, out_len) }).ok();
    unsafe { (host.free_reply)(out, out_len) };
    reply
}

// ---------------------------------------------------------------------------
// Base ref-counted header (cef_base_ref_counted_t)
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct BaseRefCounted {
    pub size: usize,
    pub add_ref: Option<unsafe extern "system" fn(*mut BaseRefCounted)>,
    pub release: Option<unsafe extern "system" fn(*mut BaseRefCounted) -> i32>,
    pub has_one_ref: Option<unsafe extern "system" fn(*mut BaseRefCounted) -> i32>,
    pub has_at_least_one_ref: Option<unsafe extern "system" fn(*mut BaseRefCounted) -> i32>,
}

/// `cef_task_t`, provided by plugins. Its base callbacks may be NULL (upstream
/// chromatic's `JSFunction` only sets `size`).
#[repr(C)]
pub struct CefTask {
    pub base: BaseRefCounted,
    pub execute: Option<unsafe extern "system" fn(*mut CefTask)>,
}

/// Run a task the plugin posted and drop the reference the post consumed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bncm_shim_run_task(task: *mut c_void) {
    let task = task as *mut CefTask;
    if task.is_null() {
        return;
    }
    unsafe {
        if let Some(execute) = (*task).execute {
            execute(task);
        }
        if let Some(release) = (*task).base.release {
            release(&mut (*task).base);
        }
    }
}

unsafe extern "system" fn static_add_ref(_: *mut BaseRefCounted) {}
unsafe extern "system" fn static_release(_: *mut BaseRefCounted) -> i32 {
    0
}
unsafe extern "system" fn static_true(_: *mut BaseRefCounted) -> i32 {
    1
}

fn static_base(size: usize) -> BaseRefCounted {
    BaseRefCounted {
        size,
        add_ref: Some(static_add_ref),
        release: Some(static_release),
        has_one_ref: Some(static_true),
        has_at_least_one_ref: Some(static_true),
    }
}

/// Unimplemented vtable methods. Each takes its real parameter count: on x86
/// these are stdcall, and the callee pops the arguments.
macro_rules! stubs {
    ($($name:ident / $n:tt),* $(,)?) => {$( stub!($name, $n); )*};
}

macro_rules! stub {
    ($name:ident, $($arg:ident),+) => {
        unsafe extern "system" fn $name($($arg: usize),+) -> usize {
            $(let _ = $arg;)+
            log(1, concat!("unimplemented CEF method: ", stringify!($name)));
            0
        }
    };
    ($name:ident, 1) => { stub!($name, a); };
    ($name:ident, 2) => { stub!($name, a, b); };
    ($name:ident, 3) => { stub!($name, a, b, c); };
    ($name:ident, 4) => { stub!($name, a, b, c, d); };
    ($name:ident, 6) => { stub!($name, a, b, c, d, e, f); };
}

// ---------------------------------------------------------------------------
// Strings (cef_string_utf16_t)
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct CefString {
    pub str: *mut u16,
    pub length: usize,
    pub dtor: Option<unsafe extern "C" fn(*mut u16)>,
}

unsafe extern "C" {
    fn malloc(size: usize) -> *mut c_void;
    fn free(ptr: *mut c_void);
}

unsafe extern "C" fn free_utf16(ptr: *mut u16) {
    unsafe { free(ptr.cast()) }
}

unsafe fn alloc_utf16(src: *const u16, len: usize) -> *mut u16 {
    unsafe {
        let buf = malloc((len + 1) * 2) as *mut u16;
        if !buf.is_null() {
            if len > 0 {
                ptr::copy_nonoverlapping(src, buf, len);
            }
            *buf.add(len) = 0;
        }
        buf
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_utf16_clear(s: *mut CefString) {
    let Some(s) = (unsafe { s.as_mut() }) else { return };
    if let (Some(dtor), false) = (s.dtor, s.str.is_null()) {
        unsafe { dtor(s.str) }
    }
    s.str = null_mut();
    s.length = 0;
    s.dtor = None;
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_utf16_set(
    src: *const u16,
    len: usize,
    output: *mut CefString,
    copy: i32,
) -> i32 {
    if output.is_null() {
        return 0;
    }
    unsafe {
        cef_string_utf16_clear(output);
        if src.is_null() || len == 0 {
            return 1;
        }
        let out = &mut *output;
        if copy != 0 {
            out.str = alloc_utf16(src, len);
            if out.str.is_null() {
                return 0;
            }
            out.dtor = Some(free_utf16);
        } else {
            out.str = src as *mut u16;
        }
        out.length = len;
    }
    1
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_userfree_utf16_alloc() -> *mut CefString {
    unsafe {
        let s = malloc(size_of::<CefString>()) as *mut CefString;
        if !s.is_null() {
            s.write(CefString { str: null_mut(), length: 0, dtor: None });
        }
        s
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_userfree_utf16_free(s: *mut CefString) {
    if s.is_null() {
        return;
    }
    unsafe {
        cef_string_utf16_clear(s);
        free(s.cast());
    }
}

/// Copy UTF-16 into a fresh userfree string; NULL for empty input (CEF returns
/// NULL for empty strings, see ABI review).
unsafe fn userfree_from(units: &[u16]) -> *mut CefString {
    if units.is_empty() {
        return null_mut();
    }
    unsafe {
        let s = cef_string_userfree_utf16_alloc();
        if !s.is_null() {
            cef_string_utf16_set(units.as_ptr(), units.len(), s, 1);
        }
        s
    }
}

// ---------------------------------------------------------------------------
// Task runner (cef_task_runner_t): is_same, belongs_to_current_thread,
// belongs_to_thread, post_task, post_delayed_task
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct TaskRunner {
    base: BaseRefCounted,
    slots: [Fp; 5],
}
unsafe impl Send for TaskRunner {}
unsafe impl Sync for TaskRunner {}

unsafe extern "system" fn runner_is_same(this: *mut TaskRunner, that: *mut TaskRunner) -> i32 {
    (this == that) as i32
}
unsafe extern "system" fn runner_belongs_current(_: *mut TaskRunner) -> i32 {
    on_rt() as i32
}
unsafe extern "system" fn runner_belongs_thread(_: *mut TaskRunner, tid: i32) -> i32 {
    (tid == TID_RENDERER) as i32
}
unsafe extern "system" fn runner_post(_: *mut TaskRunner, task: *mut CefTask) -> i32 {
    post(task, 0)
}
unsafe extern "system" fn runner_post_delayed(_: *mut TaskRunner, task: *mut CefTask, ms: i64) -> i32 {
    post(task, ms)
}

fn post(task: *mut CefTask, delay_ms: i64) -> i32 {
    match HOST.get() {
        Some(host) if !task.is_null() => {
            unsafe { (host.post_task)(task.cast(), delay_ms.max(0)) };
            1
        }
        _ => 0,
    }
}

fn runner() -> *mut TaskRunner {
    static RUNNER: OnceLock<Box<TaskRunner>> = OnceLock::new();
    let r = RUNNER.get_or_init(|| {
        Box::new(TaskRunner {
            base: static_base(size_of::<TaskRunner>()),
            slots: [
                runner_is_same as Fp,
                runner_belongs_current as Fp,
                runner_belongs_thread as Fp,
                runner_post as Fp,
                runner_post_delayed as Fp,
            ],
        })
    });
    &**r as *const TaskRunner as *mut TaskRunner
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_task_runner_get_for_thread(tid: i32) -> *mut TaskRunner {
    if tid == TID_RENDERER { runner() } else { null_mut() }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_task_runner_get_for_current_thread() -> *mut TaskRunner {
    if on_rt() { runner() } else { null_mut() }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_currently_on(tid: i32) -> i32 {
    (tid == TID_RENDERER && on_rt()) as i32
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_post_task(tid: i32, task: *mut CefTask) -> i32 {
    if tid == TID_RENDERER { post(task, 0) } else { 0 }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_post_delayed_task(tid: i32, task: *mut CefTask, ms: i64) -> i32 {
    if tid == TID_RENDERER { post(task, ms) } else { 0 }
}

// ---------------------------------------------------------------------------
// V8 context (cef_v8context_t): get_task_runner, is_valid, get_browser,
// get_frame, get_global, enter, exit, is_same, eval
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct V8Context {
    base: BaseRefCounted,
    slots: [Fp; 9],
}
unsafe impl Send for V8Context {}
unsafe impl Sync for V8Context {}

unsafe extern "system" fn ctx_runner(_: *mut V8Context) -> *mut TaskRunner {
    runner()
}
unsafe extern "system" fn ctx_true(_: *mut V8Context) -> i32 {
    1
}
unsafe extern "system" fn ctx_is_same(this: *mut V8Context, that: *mut V8Context) -> i32 {
    (this == that) as i32
}
stubs!(ctx_eval / 6);

unsafe extern "system" fn ctx_get_browser(_: *mut V8Context) -> *mut Browser {
    browser()
}
unsafe extern "system" fn ctx_get_frame(_: *mut V8Context) -> *mut Frame {
    frame()
}

// ---------------------------------------------------------------------------
// Browser and main frame (cef_browser_t, 20 slots; cef_frame_t, 25 slots).
// Upstream's `JSFunction` helper reaches the page context through
// `get_browser()->get_main_frame()->get_v8context()`.
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct Browser {
    base: BaseRefCounted,
    slots: [Fp; 20],
}
unsafe impl Send for Browser {}
unsafe impl Sync for Browser {}

#[repr(C)]
pub struct Frame {
    base: BaseRefCounted,
    slots: [Fp; 25],
}
unsafe impl Send for Frame {}
unsafe impl Sync for Frame {}

unsafe extern "system" fn obj_true(_: usize) -> i32 {
    1
}
unsafe extern "system" fn obj_false(_: usize) -> i32 {
    0
}
unsafe extern "system" fn obj_is_same(a: usize, b: usize) -> i32 {
    (a == b) as i32
}
unsafe extern "system" fn browser_main_frame(_: usize) -> *mut Frame {
    frame()
}
unsafe extern "system" fn browser_frame_by(_: usize, _: usize) -> *mut Frame {
    frame()
}
unsafe extern "system" fn browser_frame_count(_: usize) -> usize {
    1
}
unsafe extern "system" fn frame_identifier(_: usize) -> i64 {
    1
}
unsafe extern "system" fn frame_url(_: usize) -> *mut CefString {
    let url: Vec<u16> = "orpheus://orpheus/pub/app.html".encode_utf16().collect();
    unsafe { userfree_from(&url) }
}
unsafe extern "system" fn frame_browser(_: usize) -> *mut Browser {
    browser()
}
unsafe extern "system" fn frame_context(_: usize) -> *mut V8Context {
    context()
}
stubs!(
    browser_get_host / 1,
    browser_go_back / 1,
    browser_go_forward / 1,
    browser_reload / 1,
    browser_reload_ignore_cache / 1,
    browser_stop_load / 1,
    browser_get_frame_identifiers / 3,
    browser_get_frame_names / 2,
    frame_undo / 1,
    frame_redo / 1,
    frame_cut / 1,
    frame_copy / 1,
    frame_paste / 1,
    frame_del / 1,
    frame_select_all / 1,
    frame_view_source / 1,
    frame_get_source / 2,
    frame_get_text / 2,
    frame_load_request / 2,
    frame_load_url / 2,
    frame_execute_java_script / 4,
    frame_get_name / 1,
    frame_get_parent / 1,
    frame_visit_dom / 2,
    frame_create_urlrequest / 3,
    frame_send_process_message / 3,
);

fn browser() -> *mut Browser {
    static BROWSER: OnceLock<Box<Browser>> = OnceLock::new();
    let b = BROWSER.get_or_init(|| {
        Box::new(Browser {
            base: static_base(size_of::<Browser>()),
            slots: [
                browser_get_host as Fp,              // get_host
                obj_false as Fp,                     // can_go_back
                browser_go_back as Fp,               // go_back
                obj_false as Fp,                     // can_go_forward
                browser_go_forward as Fp,            // go_forward
                obj_false as Fp,                     // is_loading
                browser_reload as Fp,                // reload
                browser_reload_ignore_cache as Fp,   // reload_ignore_cache
                browser_stop_load as Fp,             // stop_load
                obj_true as Fp,                      // get_identifier
                obj_is_same as Fp,                   // is_same
                obj_false as Fp,                     // is_popup
                obj_true as Fp,                      // has_document
                browser_main_frame as Fp,            // get_main_frame
                browser_main_frame as Fp,            // get_focused_frame
                browser_frame_by as Fp,              // get_frame_byident
                browser_frame_by as Fp,              // get_frame
                browser_frame_count as Fp,           // get_frame_count
                browser_get_frame_identifiers as Fp, // get_frame_identifiers
                browser_get_frame_names as Fp,       // get_frame_names
            ],
        })
    });
    &**b as *const Browser as *mut Browser
}

fn frame() -> *mut Frame {
    static FRAME: OnceLock<Box<Frame>> = OnceLock::new();
    let f = FRAME.get_or_init(|| {
        Box::new(Frame {
            base: static_base(size_of::<Frame>()),
            slots: [
                obj_true as Fp,                   // is_valid
                frame_undo as Fp,                 // undo
                frame_redo as Fp,                 // redo
                frame_cut as Fp,                  // cut
                frame_copy as Fp,                 // copy
                frame_paste as Fp,                // paste
                frame_del as Fp,                  // del
                frame_select_all as Fp,           // select_all
                frame_view_source as Fp,          // view_source
                frame_get_source as Fp,           // get_source
                frame_get_text as Fp,             // get_text
                frame_load_request as Fp,         // load_request
                frame_load_url as Fp,             // load_url
                frame_execute_java_script as Fp,  // execute_java_script
                obj_true as Fp,                   // is_main
                obj_true as Fp,                   // is_focused
                frame_get_name as Fp,             // get_name
                frame_identifier as Fp,           // get_identifier
                frame_get_parent as Fp,           // get_parent
                frame_url as Fp,                  // get_url
                frame_browser as Fp,              // get_browser
                frame_context as Fp,              // get_v8context
                frame_visit_dom as Fp,            // visit_dom
                frame_create_urlrequest as Fp,    // create_urlrequest
                frame_send_process_message as Fp, // send_process_message
            ],
        })
    });
    &**f as *const Frame as *mut Frame
}

fn context() -> *mut V8Context {
    static CONTEXT: OnceLock<Box<V8Context>> = OnceLock::new();
    let c = CONTEXT.get_or_init(|| {
        Box::new(V8Context {
            base: static_base(size_of::<V8Context>()),
            slots: [
                ctx_runner as Fp,
                ctx_true as Fp,
                ctx_get_browser as Fp,
                ctx_get_frame as Fp,
                ctx_get_global as Fp,
                ctx_true as Fp,
                ctx_true as Fp,
                ctx_is_same as Fp,
                ctx_eval as Fp,
            ],
        })
    });
    &**c as *const V8Context as *mut V8Context
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8context_get_current_context() -> *mut V8Context {
    if require_rt("cef_v8context_get_current_context") { context() } else { null_mut() }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8context_get_entered_context() -> *mut V8Context {
    if require_rt("cef_v8context_get_entered_context") { context() } else { null_mut() }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8context_in_context() -> i32 {
    on_rt() as i32
}

// ---------------------------------------------------------------------------
// V8 values (cef_v8value_t, 47 slots in CEF 91)
// ---------------------------------------------------------------------------


/// `cef_v8array_buffer_release_callback_t`
#[repr(C)]
pub struct ReleaseCallback {
    pub base: BaseRefCounted,
    pub release_buffer: Option<unsafe extern "system" fn(*mut ReleaseCallback, *mut c_void)>,
}

/// Kinds of page-side values.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RemoteKind {
    Other,
    Function,
    Object,
    Array,
    ArrayBuffer,
}

impl RemoteKind {
    fn parse(kind: &str) -> Self {
        match kind {
            "fn" => Self::Function,
            "obj" => Self::Object,
            "arr" => Self::Array,
            "ab" => Self::ArrayBuffer,
            _ => Self::Other,
        }
    }
    fn code(self) -> &'static str {
        match self {
            Self::Function => "fn",
            Self::Object => "obj",
            Self::Array => "arr",
            Self::ArrayBuffer => "ab",
            Self::Other => "other",
        }
    }
}

enum Val {
    Undefined,
    Null,
    Bool(bool),
    Int(i32),
    UInt(u32),
    Double(f64),
    Str(Vec<u16>),
    /// Plugin-owned memory, copied to the page for each call and copied back.
    ArrayBuffer { buffer: *mut c_void, len: usize, cb: *mut ReleaseCallback, neutered: AtomicBool },
    /// Arrays and objects held here: built by the plugin, or small page values
    /// passed by value. Null entries are `undefined`.
    Array(Mutex<Vec<*mut V8Value>>),
    Object(Mutex<Vec<(Vec<u16>, *mut V8Value)>>),
    /// A value that lives in the page.
    Remote { handle: u32, kind: RemoteKind, len: u32, generation: u32 },
}

#[repr(C)]
pub struct V8Value {
    base: BaseRefCounted,
    slots: [Fp; 47],
    refs: AtomicUsize,
    val: Val,
    exception: Mutex<Option<String>>,
}

fn add_ref(v: *mut V8Value) {
    if !v.is_null() {
        unsafe { (*v).refs.fetch_add(1, Ordering::Relaxed) };
    }
}

fn release(v: *mut V8Value) {
    if !v.is_null() {
        unsafe { value_release(v.cast()) };
    }
}

unsafe extern "system" fn value_add_ref(base: *mut BaseRefCounted) {
    add_ref(base.cast());
}

unsafe extern "system" fn value_release(base: *mut BaseRefCounted) -> i32 {
    let value = base as *mut V8Value;
    unsafe {
        if (*value).refs.fetch_sub(1, Ordering::AcqRel) != 1 {
            return 0;
        }
        let value = Box::from_raw(value);
        match value.val {
            Val::ArrayBuffer { buffer, cb, .. } if !cb.is_null() => {
                if let Some(release_buffer) = (*cb).release_buffer {
                    release_buffer(cb, buffer);
                }
                if let Some(release) = (*cb).base.release {
                    release(&mut (*cb).base);
                }
            }
            Val::Array(items) => items.into_inner().unwrap_or_default().into_iter().for_each(release),
            Val::Object(items) => {
                items.into_inner().unwrap_or_default().into_iter().for_each(|(_, v)| release(v))
            }
            Val::Remote { handle, generation, .. } if handle != 0 => {
                if let Some(host) = HOST.get() {
                    (host.release)(handle, generation);
                }
            }
            _ => {}
        }
    }
    1
}

unsafe extern "system" fn value_has_one_ref(base: *mut BaseRefCounted) -> i32 {
    unsafe { ((*(base as *mut V8Value)).refs.load(Ordering::Acquire) == 1) as i32 }
}

unsafe extern "system" fn value_has_at_least_one_ref(base: *mut BaseRefCounted) -> i32 {
    unsafe { ((*(base as *mut V8Value)).refs.load(Ordering::Acquire) >= 1) as i32 }
}

fn val<'a>(v: *mut V8Value) -> &'a Val {
    unsafe { &(*v).val }
}

fn units_of(s: *const CefString) -> Vec<u16> {
    match unsafe { s.as_ref() } {
        Some(s) if !s.str.is_null() && s.length > 0 => {
            unsafe { std::slice::from_raw_parts(s.str, s.length) }.to_vec()
        }
        _ => Vec::new(),
    }
}

// --- page descriptors ------------------------------------------------------

/// Describes a value for the page. Does not consume `v`.
fn to_desc(v: *mut V8Value) -> Json {
    if v.is_null() {
        return json!({ "u": 0 });
    }
    match val(v) {
        Val::Undefined => json!({ "u": 0 }),
        Val::Null => Json::Null,
        Val::Bool(b) => json!(b),
        Val::Int(i) => json!(i),
        Val::UInt(u) => json!(u),
        Val::Double(d) if d.is_finite() => json!(d),
        Val::Double(d) => json!({ "num": d.to_string() }),
        Val::Str(units) => json!(String::from_utf16_lossy(units)),
        Val::ArrayBuffer { buffer, len, neutered, .. } => {
            let bytes = if neutered.load(Ordering::Acquire) || buffer.is_null() {
                &[][..]
            } else {
                unsafe { std::slice::from_raw_parts(*buffer as *const u8, *len) }
            };
            json!({ "ab": { "id": v as usize as u64, "b64": B64.encode(bytes) } })
        }
        Val::Array(items) => {
            json!({ "arr": items.lock().unwrap().iter().map(|&item| to_desc(item)).collect::<Vec<_>>() })
        }
        Val::Object(items) => json!({
            "obj": items
                .lock()
                .unwrap()
                .iter()
                .map(|(k, item)| json!([String::from_utf16_lossy(k), to_desc(*item)]))
                .collect::<Vec<_>>()
        }),
        Val::Remote { handle, kind, len, .. } => json!({ "h": handle, "k": kind.code(), "len": len }),
    }
}

/// Builds a value from a page descriptor (new reference).
fn from_desc(d: &Json, generation: u32) -> *mut V8Value {
    new_value(match d {
        Json::Null => Val::Null,
        Json::Bool(b) => Val::Bool(*b),
        Json::Number(n) => match n.as_i64() {
            Some(i) if i32::try_from(i).is_ok() => Val::Int(i as i32),
            _ => Val::Double(n.as_f64().unwrap_or(0.0)),
        },
        Json::String(s) => Val::Str(s.encode_utf16().collect()),
        Json::Array(_) => Val::Undefined,
        Json::Object(o) => {
            if let Some(h) = o.get("h") {
                Val::Remote {
                    handle: h.as_u64().unwrap_or(0) as u32,
                    kind: RemoteKind::parse(o.get("k").and_then(Json::as_str).unwrap_or("")),
                    len: o.get("len").and_then(Json::as_u64).unwrap_or(0) as u32,
                    generation,
                }
            } else if let Some(Json::Array(items)) = o.get("arr") {
                Val::Array(Mutex::new(items.iter().map(|i| from_desc(i, generation)).collect()))
            } else if let Some(Json::Array(items)) = o.get("obj") {
                Val::Object(Mutex::new(
                    items
                        .iter()
                        .filter_map(|pair| {
                            let key = pair.get(0)?.as_str()?;
                            Some((key.encode_utf16().collect(), from_desc(pair.get(1)?, generation)))
                        })
                        .collect(),
                ))
            } else if let Some(n) = o.get("num").and_then(Json::as_str) {
                Val::Double(n.parse().unwrap_or(f64::NAN))
            } else {
                Val::Undefined
            }
        }
    })
}

/// Host-only: build a call argument from its page descriptor.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bncm_shim_from_desc(json: *const u8, len: usize) -> *mut V8Value {
    let d = serde_json::from_slice(unsafe { std::slice::from_raw_parts(json, len) })
        .unwrap_or(Json::Null);
    from_desc(&d, generation())
}

/// Plugin array buffers reachable from `v`, to copy page writes back.
fn collect_buffers(v: *mut V8Value, out: &mut Vec<*mut V8Value>) {
    if v.is_null() {
        return;
    }
    match val(v) {
        Val::ArrayBuffer { .. } => {
            add_ref(v);
            out.push(v);
        }
        Val::Array(items) => items.lock().unwrap().iter().for_each(|&i| collect_buffers(i, out)),
        Val::Object(items) => items.lock().unwrap().iter().for_each(|(_, i)| collect_buffers(*i, out)),
        _ => {}
    }
}

fn write_back(buffers: &[*mut V8Value], reply: &Json) {
    let Some(Json::Array(updates)) = reply.get("buffers") else { return };
    for update in updates {
        let id = update.get("id").and_then(Json::as_u64).unwrap_or(0) as usize;
        let Some(&v) = buffers.iter().find(|&&b| b as usize == id) else { continue };
        let Val::ArrayBuffer { buffer, len, neutered, .. } = val(v) else { continue };
        if neutered.load(Ordering::Acquire) || buffer.is_null() {
            continue;
        }
        if let Ok(bytes) = B64.decode(update.get("b64").and_then(Json::as_str).unwrap_or("")) {
            let n = bytes.len().min(*len);
            unsafe { ptr::copy_nonoverlapping(bytes.as_ptr(), *buffer as *mut u8, n) };
        }
    }
}

fn live_remote(v: *mut V8Value) -> Option<u32> {
    match val(v) {
        Val::Remote { handle, generation: g, .. } if *g == generation() => Some(*handle),
        _ => None,
    }
}

fn set_exception(v: *mut V8Value, message: String) {
    unsafe { *(*v).exception.lock().unwrap() = Some(message) };
}

/// Runs an `op` on a page value; returns the `ok` descriptor.
fn remote_op(v: *mut V8Value, op: Json) -> Option<Json> {
    if !require_rt("V8 value access") {
        return None;
    }
    let handle = live_remote(v)?;
    let mut req = op;
    req["kind"] = json!("op");
    req["target"] = json!(handle);
    let reply = request(&req)?;
    if let Some(error) = reply.get("error").and_then(Json::as_str) {
        set_exception(v, error.to_string());
        return None;
    }
    reply.get("ok").cloned()
}

fn key_string(key: *const CefString) -> String {
    String::from_utf16_lossy(&units_of(key))
}

// --- slots -----------------------------------------------------------------

macro_rules! predicate {
    ($name:ident, $pat:pat) => {
        unsafe extern "system" fn $name(v: *mut V8Value) -> i32 {
            matches!(val(v), $pat) as i32
        }
    };
}

unsafe extern "system" fn v_is_valid(v: *mut V8Value) -> i32 {
    match val(v) {
        Val::Remote { generation: g, .. } => (*g == generation()) as i32,
        _ => 1,
    }
}
predicate!(v_is_undefined, Val::Undefined);
predicate!(v_is_null, Val::Null);
predicate!(v_is_bool, Val::Bool(_));
// CEF 91: is_int/is_uint are true for both integer kinds; is_double for every number.
predicate!(v_is_int, Val::Int(_) | Val::UInt(_));
predicate!(v_is_uint, Val::Int(_) | Val::UInt(_));
predicate!(v_is_double, Val::Int(_) | Val::UInt(_) | Val::Double(_));
predicate!(v_is_string, Val::Str(_));
predicate!(
    v_is_object,
    Val::ArrayBuffer { .. }
        | Val::Array(_)
        | Val::Object(_)
        | Val::Remote {
            kind: RemoteKind::Object
                | RemoteKind::Array
                | RemoteKind::Function
                | RemoteKind::ArrayBuffer,
            ..
        }
);
predicate!(v_is_array, Val::Array(_) | Val::Remote { kind: RemoteKind::Array, .. });
predicate!(
    v_is_array_buffer,
    Val::ArrayBuffer { .. } | Val::Remote { kind: RemoteKind::ArrayBuffer, .. }
);
predicate!(v_is_function, Val::Remote { kind: RemoteKind::Function, .. });

unsafe extern "system" fn v_false(_: *mut V8Value) -> i32 {
    0
}

unsafe extern "system" fn v_is_same(a: *mut V8Value, b: *mut V8Value) -> i32 {
    if a == b {
        return 1;
    }
    if b.is_null() {
        return 0;
    }
    match (val(a), val(b)) {
        (Val::Remote { handle: x, .. }, Val::Remote { handle: y, .. }) => (x == y) as i32,
        _ => 0,
    }
}

unsafe extern "system" fn v_get_bool(v: *mut V8Value) -> i32 {
    matches!(val(v), Val::Bool(true)) as i32
}

fn as_f64(v: &Val) -> Option<f64> {
    match *v {
        Val::Int(i) => Some(i as f64),
        Val::UInt(u) => Some(u as f64),
        Val::Double(d) => Some(d),
        _ => None,
    }
}

unsafe extern "system" fn v_get_int(v: *mut V8Value) -> i32 {
    match as_f64(val(v)) {
        Some(d) if d.fract() == 0.0 && d >= i32::MIN as f64 && d <= i32::MAX as f64 => d as i32,
        _ => 0,
    }
}

unsafe extern "system" fn v_get_uint(v: *mut V8Value) -> u32 {
    match as_f64(val(v)) {
        Some(d) if d.fract() == 0.0 && d >= 0.0 && d <= u32::MAX as f64 => d as u32,
        _ => 0,
    }
}

unsafe extern "system" fn v_get_double(v: *mut V8Value) -> f64 {
    as_f64(val(v)).unwrap_or(0.0)
}

unsafe extern "system" fn v_get_string(v: *mut V8Value) -> *mut CefString {
    match val(v) {
        Val::Str(units) => unsafe { userfree_from(units) },
        _ => null_mut(),
    }
}

unsafe extern "system" fn v_has_exception(v: *mut V8Value) -> i32 {
    unsafe { (*v).exception.lock().unwrap().is_some() as i32 }
}

unsafe extern "system" fn v_get_exception(v: *mut V8Value) -> *mut V8Exception {
    match unsafe { (*v).exception.lock().unwrap().clone() } {
        Some(message) => new_exception(message),
        None => null_mut(),
    }
}

unsafe extern "system" fn v_clear_exception(v: *mut V8Value) -> i32 {
    unsafe { *(*v).exception.lock().unwrap() = None };
    1
}

unsafe extern "system" fn v_has_value_bykey(v: *mut V8Value, key: *const CefString) -> i32 {
    match val(v) {
        Val::Object(items) => {
            let key = units_of(key);
            items.lock().unwrap().iter().any(|(k, _)| *k == key) as i32
        }
        Val::Remote { .. } => {
            remote_op(v, json!({ "op": "has_key", "key": key_string(key) }))
                .is_some_and(|ok| ok == Json::Bool(true)) as i32
        }
        _ => 0,
    }
}

unsafe extern "system" fn v_has_value_byindex(v: *mut V8Value, index: i32) -> i32 {
    match val(v) {
        Val::Array(items) => (index >= 0 && (index as usize) < items.lock().unwrap().len()) as i32,
        Val::Remote { .. } => remote_op(v, json!({ "op": "has_index", "index": index }))
            .is_some_and(|ok| ok == Json::Bool(true)) as i32,
        _ => 0,
    }
}

unsafe extern "system" fn v_delete_value_bykey(v: *mut V8Value, key: *const CefString) -> i32 {
    match val(v) {
        Val::Object(items) => {
            let key = units_of(key);
            let mut items = items.lock().unwrap();
            if let Some(pos) = items.iter().position(|(k, _)| *k == key) {
                release(items.remove(pos).1);
            }
            1
        }
        Val::Remote { .. } => {
            remote_op(v, json!({ "op": "del_key", "key": key_string(key) })).is_some() as i32
        }
        _ => 0,
    }
}

unsafe extern "system" fn v_delete_value_byindex(v: *mut V8Value, index: i32) -> i32 {
    match val(v) {
        Val::Array(items) => {
            let mut items = items.lock().unwrap();
            if let Some(slot) = items.get_mut(index.max(0) as usize) {
                release(std::mem::replace(slot, null_mut()));
            }
            1
        }
        Val::Remote { .. } => {
            remote_op(v, json!({ "op": "del_index", "index": index })).is_some() as i32
        }
        _ => 0,
    }
}

fn undefined_if_null(v: *mut V8Value) -> *mut V8Value {
    if v.is_null() { new_value(Val::Undefined) } else { v }
}

unsafe extern "system" fn v_get_value_bykey(v: *mut V8Value, key: *const CefString) -> *mut V8Value {
    match val(v) {
        Val::Object(items) => {
            let key = units_of(key);
            let items = items.lock().unwrap();
            let found = items.iter().find(|(k, _)| *k == key).map(|(_, item)| *item);
            match found {
                Some(item) if !item.is_null() => {
                    add_ref(item);
                    item
                }
                _ => new_value(Val::Undefined),
            }
        }
        Val::Remote { .. } => remote_op(v, json!({ "op": "get_key", "key": key_string(key) }))
            .map_or(null_mut(), |d| from_desc(&d, generation())),
        _ => null_mut(),
    }
}

unsafe extern "system" fn v_get_value_byindex(v: *mut V8Value, index: i32) -> *mut V8Value {
    match val(v) {
        Val::Array(items) => {
            let items = items.lock().unwrap();
            match items.get(index.max(0) as usize).copied() {
                Some(item) if index >= 0 && !item.is_null() => {
                    add_ref(item);
                    item
                }
                _ => undefined_if_null(null_mut()),
            }
        }
        Val::Remote { .. } => remote_op(v, json!({ "op": "get_index", "index": index }))
            .map_or(null_mut(), |d| from_desc(&d, generation())),
        _ => null_mut(),
    }
}

unsafe extern "system" fn v_set_value_bykey(
    v: *mut V8Value,
    key: *const CefString,
    value: *mut V8Value,
    _attribute: i32,
) -> i32 {
    // `value` is consumed.
    let ok = match val(v) {
        Val::Object(items) => {
            let key = units_of(key);
            let mut items = items.lock().unwrap();
            add_ref(value);
            match items.iter_mut().find(|(k, _)| *k == key) {
                Some((_, slot)) => release(std::mem::replace(slot, value)),
                None => items.push((key, value)),
            }
            1
        }
        Val::Remote { .. } => remote_op(
            v,
            json!({ "op": "set_key", "key": key_string(key), "value": to_desc(value) }),
        )
        .is_some() as i32,
        _ => 0,
    };
    release(value);
    ok
}

unsafe extern "system" fn v_set_value_byindex(v: *mut V8Value, index: i32, value: *mut V8Value) -> i32 {
    let ok = match val(v) {
        Val::Array(items) if index >= 0 => {
            let mut items = items.lock().unwrap();
            let index = index as usize;
            if items.len() <= index {
                items.resize(index + 1, null_mut());
            }
            add_ref(value);
            release(std::mem::replace(&mut items[index], value));
            1
        }
        Val::Remote { .. } => {
            remote_op(v, json!({ "op": "set_index", "index": index, "value": to_desc(value) }))
                .is_some() as i32
        }
        _ => 0,
    };
    release(value);
    ok
}

unsafe extern "system" fn v_get_keys(v: *mut V8Value, list: *mut StringList) -> i32 {
    let keys: Vec<Vec<u16>> = match val(v) {
        Val::Object(items) => items.lock().unwrap().iter().map(|(k, _)| k.clone()).collect(),
        Val::Array(items) => (0..items.lock().unwrap().len())
            .map(|i| i.to_string().encode_utf16().collect())
            .collect(),
        Val::Remote { .. } => match remote_op(v, json!({ "op": "keys" })) {
            Some(Json::Array(keys)) => keys
                .iter()
                .filter_map(Json::as_str)
                .map(|k| k.encode_utf16().collect())
                .collect(),
            _ => return 0,
        },
        _ => return 0,
    };
    if let Some(list) = unsafe { list.as_mut() } {
        list.items.extend(keys);
    }
    1
}

unsafe extern "system" fn v_get_array_length(v: *mut V8Value) -> i32 {
    match val(v) {
        Val::Array(items) => items.lock().unwrap().len() as i32,
        Val::Remote { kind: RemoteKind::Array, len, .. } => *len as i32,
        _ => 0,
    }
}

unsafe extern "system" fn v_get_release_callback(v: *mut V8Value) -> *mut ReleaseCallback {
    match val(v) {
        Val::ArrayBuffer { cb, .. } if !cb.is_null() => unsafe {
            // Returned as a new reference.
            if let Some(add_ref) = (**cb).base.add_ref {
                add_ref(&mut (**cb).base);
            }
            *cb
        },
        _ => null_mut(),
    }
}

unsafe extern "system" fn v_neuter(v: *mut V8Value) -> i32 {
    match val(v) {
        Val::ArrayBuffer { neutered, .. } => {
            neutered.store(true, Ordering::Release);
            1
        }
        _ => 0,
    }
}

unsafe extern "system" fn v_execute_function(
    v: *mut V8Value,
    this: *mut V8Value,
    argc: usize,
    argv: *const *mut V8Value,
) -> *mut V8Value {
    let args: Vec<*mut V8Value> = if argv.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(argv, argc) }.to_vec()
    };
    // `this` and the arguments are consumed whatever happens.
    let consume = |args: &[*mut V8Value]| {
        release(this);
        args.iter().copied().for_each(release);
    };
    let handle = match val(v) {
        Val::Remote { kind: RemoteKind::Function, .. } => live_remote(v),
        _ => None,
    };
    let Some(handle) = handle.filter(|_| require_rt("execute_function")) else {
        consume(&args);
        set_exception(v, "context invalid".into());
        return null_mut();
    };

    let mut buffers = Vec::new();
    collect_buffers(this, &mut buffers);
    args.iter().for_each(|&a| collect_buffers(a, &mut buffers));
    let req = json!({
        "kind": "invoke",
        "fn": handle,
        "this": if this.is_null() { Json::Null } else { to_desc(this) },
        "args": args.iter().map(|&a| to_desc(a)).collect::<Vec<_>>(),
    });
    consume(&args);
    let reply = request(&req);
    if let Some(reply) = &reply {
        write_back(&buffers, reply);
    }
    buffers.into_iter().for_each(release);

    match reply {
        None => {
            set_exception(v, "context invalid".into());
            null_mut()
        }
        Some(reply) => {
            if let Some(message) = reply.get("exception").and_then(Json::as_str) {
                set_exception(v, message.to_string());
                null_mut()
            } else {
                from_desc(reply.get("ok").unwrap_or(&json!({ "u": 0 })), generation())
            }
        }
    }
}

unsafe extern "system" fn v_execute_function_with_context(
    v: *mut V8Value,
    _ctx: *mut V8Context,
    this: *mut V8Value,
    argc: usize,
    argv: *const *mut V8Value,
) -> *mut V8Value {
    unsafe { v_execute_function(v, this, argc, argv) }
}

stubs!(
    v_set_rethrow_exceptions / 2,
    v_set_value_byaccessor / 4,
    v_set_user_data / 2,
    v_get_user_data / 1,
    v_get_externally_allocated_memory / 1,
    v_adjust_externally_allocated_memory / 2,
    v_get_function_name / 1,
    v_get_function_handler / 1,
);

/// `cef_time_t`, returned by value.
#[repr(C)]
#[derive(Default)]
pub struct CefTime {
    fields: [i32; 8],
}

unsafe extern "system" fn v_get_date_value(_: *mut V8Value) -> CefTime {
    CefTime::default()
}

/// Slot table in CEF 91 header order (`_cef_v8value_t`).
fn value_slots() -> [Fp; 47] {
    [
        v_is_valid as Fp,                           // 0 is_valid
        v_is_undefined as Fp,                       // 1 is_undefined
        v_is_null as Fp,                            // 2 is_null
        v_is_bool as Fp,                            // 3 is_bool
        v_is_int as Fp,                             // 4 is_int
        v_is_uint as Fp,                            // 5 is_uint
        v_is_double as Fp,                          // 6 is_double
        v_false as Fp,                              // 7 is_date
        v_is_string as Fp,                          // 8 is_string
        v_is_object as Fp,                          // 9 is_object
        v_is_array as Fp,                           // 10 is_array
        v_is_array_buffer as Fp,                    // 11 is_array_buffer
        v_is_function as Fp,                        // 12 is_function
        v_is_same as Fp,                            // 13 is_same
        v_get_bool as Fp,                           // 14 get_bool_value
        v_get_int as Fp,                            // 15 get_int_value
        v_get_uint as Fp,                           // 16 get_uint_value
        v_get_double as Fp,                         // 17 get_double_value
        v_get_date_value as Fp,                     // 18 get_date_value
        v_get_string as Fp,                         // 19 get_string_value
        v_false as Fp,                              // 20 is_user_created
        v_has_exception as Fp,                      // 21 has_exception
        v_get_exception as Fp,                      // 22 get_exception
        v_clear_exception as Fp,                    // 23 clear_exception
        v_false as Fp,                              // 24 will_rethrow_exceptions
        v_set_rethrow_exceptions as Fp,             // 25 set_rethrow_exceptions
        v_has_value_bykey as Fp,                    // 26 has_value_bykey
        v_has_value_byindex as Fp,                  // 27 has_value_byindex
        v_delete_value_bykey as Fp,                 // 28 delete_value_bykey
        v_delete_value_byindex as Fp,               // 29 delete_value_byindex
        v_get_value_bykey as Fp,                    // 30 get_value_bykey
        v_get_value_byindex as Fp,                  // 31 get_value_byindex
        v_set_value_bykey as Fp,                    // 32 set_value_bykey
        v_set_value_byindex as Fp,                  // 33 set_value_byindex
        v_set_value_byaccessor as Fp,               // 34 set_value_byaccessor
        v_get_keys as Fp,                           // 35 get_keys
        v_set_user_data as Fp,                      // 36 set_user_data
        v_get_user_data as Fp,                      // 37 get_user_data
        v_get_externally_allocated_memory as Fp,    // 38
        v_adjust_externally_allocated_memory as Fp, // 39
        v_get_array_length as Fp,                   // 40 get_array_length
        v_get_release_callback as Fp,               // 41 get_array_buffer_release_callback
        v_neuter as Fp,                             // 42 neuter_array_buffer
        v_get_function_name as Fp,                  // 43 get_function_name
        v_get_function_handler as Fp,               // 44 get_function_handler
        v_execute_function as Fp,                   // 45 execute_function
        v_execute_function_with_context as Fp,      // 46 execute_function_with_context
    ]
}

fn new_value(val: Val) -> *mut V8Value {
    Box::into_raw(Box::new(V8Value {
        base: BaseRefCounted {
            size: size_of::<V8Value>(),
            add_ref: Some(value_add_ref),
            release: Some(value_release),
            has_one_ref: Some(value_has_one_ref),
            has_at_least_one_ref: Some(value_has_at_least_one_ref),
        },
        slots: value_slots(),
        refs: AtomicUsize::new(1),
        val,
        exception: Mutex::new(None),
    }))
}

fn create(what: &str, val: Val) -> *mut V8Value {
    if require_rt(what) { new_value(val) } else { null_mut() }
}

unsafe extern "system" fn ctx_get_global(_: *mut V8Context) -> *mut V8Value {
    new_value(Val::Remote { handle: 0, kind: RemoteKind::Object, len: 0, generation: generation() })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_undefined() -> *mut V8Value {
    create("cef_v8value_create_undefined", Val::Undefined)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_null() -> *mut V8Value {
    create("cef_v8value_create_null", Val::Null)
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_bool(v: i32) -> *mut V8Value {
    create("cef_v8value_create_bool", Val::Bool(v != 0))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_int(v: i32) -> *mut V8Value {
    create("cef_v8value_create_int", Val::Int(v))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_uint(v: u32) -> *mut V8Value {
    create("cef_v8value_create_uint", Val::UInt(v))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_double(v: f64) -> *mut V8Value {
    create("cef_v8value_create_double", Val::Double(v))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_string(s: *const CefString) -> *mut V8Value {
    create("cef_v8value_create_string", Val::Str(units_of(s)))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_array(len: i32) -> *mut V8Value {
    create("cef_v8value_create_array", Val::Array(Mutex::new(vec![null_mut(); len.max(0) as usize])))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_object(
    accessor: *mut BaseRefCounted,
    interceptor: *mut BaseRefCounted,
) -> *mut V8Value {
    // Accessors and interceptors are not supported; their references are consumed.
    for handler in [accessor, interceptor] {
        if let Some(release) = unsafe { handler.as_ref() }.and_then(|h| h.release) {
            unsafe { release(handler) };
        }
    }
    create("cef_v8value_create_object", Val::Object(Mutex::new(Vec::new())))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_v8value_create_array_buffer(
    buffer: *mut c_void,
    len: usize,
    cb: *mut ReleaseCallback,
) -> *mut V8Value {
    // `cb` is consumed by the callee; released with the value.
    create(
        "cef_v8value_create_array_buffer",
        Val::ArrayBuffer { buffer, len, cb, neutered: AtomicBool::new(false) },
    )
}

// ---------------------------------------------------------------------------
// V8 exceptions (cef_v8exception_t, 8 slots): get_message, get_source_line,
// get_script_resource_name, get_line_number, get_start_position,
// get_end_position, get_start_column, get_end_column
// ---------------------------------------------------------------------------

#[repr(C)]
pub struct V8Exception {
    base: BaseRefCounted,
    slots: [Fp; 8],
    refs: AtomicUsize,
    message: Vec<u16>,
}

unsafe extern "system" fn exc_add_ref(base: *mut BaseRefCounted) {
    unsafe { (*(base as *mut V8Exception)).refs.fetch_add(1, Ordering::Relaxed) };
}
unsafe extern "system" fn exc_release(base: *mut BaseRefCounted) -> i32 {
    let e = base as *mut V8Exception;
    unsafe {
        if (*e).refs.fetch_sub(1, Ordering::AcqRel) != 1 {
            return 0;
        }
        drop(Box::from_raw(e));
    }
    1
}
unsafe extern "system" fn exc_one(base: *mut BaseRefCounted) -> i32 {
    unsafe { ((*(base as *mut V8Exception)).refs.load(Ordering::Acquire) == 1) as i32 }
}
unsafe extern "system" fn exc_message(e: *mut V8Exception) -> *mut CefString {
    unsafe { userfree_from(&(*e).message) }
}
unsafe extern "system" fn exc_none(_: *mut V8Exception) -> usize {
    0
}

fn new_exception(message: String) -> *mut V8Exception {
    Box::into_raw(Box::new(V8Exception {
        base: BaseRefCounted {
            size: size_of::<V8Exception>(),
            add_ref: Some(exc_add_ref),
            release: Some(exc_release),
            has_one_ref: Some(exc_one),
            has_at_least_one_ref: Some(static_true),
        },
        slots: [
            exc_message as Fp,
            exc_none as Fp,
            exc_none as Fp,
            exc_none as Fp,
            exc_none as Fp,
            exc_none as Fp,
            exc_none as Fp,
            exc_none as Fp,
        ],
        refs: AtomicUsize::new(1),
        message: message.encode_utf16().collect(),
    }))
}

// ---------------------------------------------------------------------------
// String lists (cef_string_list_t)
// ---------------------------------------------------------------------------

pub struct StringList {
    items: Vec<Vec<u16>>,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_alloc() -> *mut StringList {
    Box::into_raw(Box::new(StringList { items: Vec::new() }))
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_size(list: *mut StringList) -> usize {
    unsafe { list.as_ref() }.map_or(0, |l| l.items.len())
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_value(
    list: *mut StringList,
    index: usize,
    value: *mut CefString,
) -> i32 {
    match unsafe { list.as_ref() }.and_then(|l| l.items.get(index)) {
        Some(item) => unsafe { cef_string_utf16_set(item.as_ptr(), item.len(), value, 1) },
        None => 0,
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_append(list: *mut StringList, value: *const CefString) {
    if let Some(list) = unsafe { list.as_mut() } {
        list.items.push(units_of(value));
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_clear(list: *mut StringList) {
    if let Some(list) = unsafe { list.as_mut() } {
        list.items.clear();
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_free(list: *mut StringList) {
    if !list.is_null() {
        drop(unsafe { Box::from_raw(list) });
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn cef_string_list_copy(list: *mut StringList) -> *mut StringList {
    match unsafe { list.as_ref() } {
        Some(list) => Box::into_raw(Box::new(StringList { items: list.items.clone() })),
        None => null_mut(),
    }
}
