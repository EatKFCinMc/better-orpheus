//! Wine-side host for one BetterNCM native plugin.
//!
//! The process connects back to Electron's main process over TCP loopback,
//! loads the fake `libcef.dll` next to this executable, loads the plugin DLL,
//! calls `BetterNCMPluginMain` as the renderer process would and then serves
//! the plugin on the main thread, which plays CEF's renderer thread (RT).
//!
//! Scheduling on the RT matches CEF: one top-level unit at a time (a call from
//! the page or a posted task). While a unit waits for the page, only replies
//! and calls the page makes from inside that request are handled; tasks,
//! unrelated calls and Win32 messages wait until the unit is done.
//!
//! Frames are `u32 LE length + JSON`. With `--broker` the process relays
//! named pipes instead (see `broker.rs`).
#![windows_subsystem = "console"]

mod broker;

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{FreeLibrary, HANDLE, HMODULE};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleFileNameW, GetModuleHandleW, GetProcAddress, LOAD_WITH_ALTERED_SEARCH_PATH,
    LoadLibraryExW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentThreadId, INFINITE, SetEvent, WaitForSingleObject,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE,
    PeekMessageW, QS_ALLINPUT, TranslateMessage,
};

const PROTO: u64 = 1;
const PROCESS_RENDERER: i32 = 0x10;
const MAX_FRAME: usize = 256 << 20;

type NativeFn = unsafe extern "C" fn(*mut *mut c_void) -> *mut c_char;
type AddNativeApi = unsafe extern "C" fn(*const i32, c_int, *const c_char, NativeFn) -> c_int;
type PluginMain = unsafe extern "C" fn(*mut PluginApi) -> c_int;
type ShimInit = unsafe extern "C" fn(*const ShimHostApi) -> i32;
type ShimRunTask = unsafe extern "C" fn(*mut c_void);
type ShimFromDesc = unsafe extern "C" fn(*const u8, usize) -> *mut c_void;

/// Upstream `BetterNCMNativePlugin::PluginAPI`.
#[repr(C)]
struct PluginApi {
    add_native_api: AddNativeApi,
    betterncm_version: *const c_char,
    process_type: i32,
    ncm_version: *const [u16; 3],
}

#[repr(C)]
struct ShimHostApi {
    rt_thread_id: u32,
    post_task: unsafe extern "C" fn(*mut c_void, i64),
    log: unsafe extern "C" fn(u32, *const u8, usize),
    request: unsafe extern "C" fn(*const u8, usize, *mut *mut u8, *mut usize) -> i32,
    free_reply: unsafe extern "C" fn(*mut u8, usize),
    release: unsafe extern "C" fn(u32, u32),
    generation: unsafe extern "C" fn() -> u32,
}

struct Shim {
    run_task: ShimRunTask,
    from_desc: ShimFromDesc,
}

struct Api {
    id: String,
    /// Kept as the plugin's pointer and read at call time, like upstream.
    arg_types: usize,
    argc: c_int,
    function: NativeFn,
}

enum RtEvent {
    Frame(Value),
    Task(usize),
    Closed,
}

struct State {
    queue: Mutex<VecDeque<RtEvent>>,
    delayed: Mutex<Vec<(Instant, usize)>>,
    wake: usize,
    writer: Mutex<TcpStream>,
    apis: Mutex<Vec<Api>>,
    shim: OnceLock<Shim>,
    releases: Mutex<Vec<u32>>,
    generation: AtomicU32,
    exiting: AtomicBool,
}

static STATE: OnceLock<State> = OnceLock::new();

/// What the RT is doing, innermost last. Only touched on the RT.
#[derive(Clone, Copy)]
enum Unit {
    Call(u64),
    Task,
    Wait,
}

thread_local! {
    static STACK: RefCell<Vec<Unit>> = const { RefCell::new(Vec::new()) };
    /// Replies that arrived for a request deeper in the stack.
    static STASH: RefCell<HashMap<u64, Value>> = RefCell::new(HashMap::new());
}

static NEXT_SEQ: AtomicU32 = AtomicU32::new(1);

fn state() -> &'static State {
    STATE.get().expect("host state")
}

pub(crate) fn write_frame(msg: &Value) {
    let body = serde_json::to_vec(msg).expect("json");
    let mut frame = Vec::with_capacity(body.len() + 4);
    frame.extend_from_slice(&(body.len() as u32).to_le_bytes());
    frame.extend_from_slice(&body);
    if let Ok(mut w) = state().writer.lock() {
        let _ = w.write_all(&frame);
    }
}

fn flush_releases() {
    let handles: Vec<u32> = std::mem::take(&mut *state().releases.lock().unwrap());
    if !handles.is_empty() {
        let generation = state().generation.load(Ordering::Acquire);
        write_frame(&json!({ "t": "Release", "handles": handles, "gen": generation }));
    }
}

/// Sends a frame after any pending releases, so the page sees them in order.
fn send(msg: &Value) {
    flush_releases();
    write_frame(msg);
}

pub(crate) fn log(level: &str, msg: &str) {
    match STATE.get() {
        Some(_) => write_frame(&json!({ "t": "Log", "level": level, "msg": msg })),
        None => eprintln!("[bncm-host] {level}: {msg}"),
    }
}

fn push(event: RtEvent) {
    let s = state();
    s.queue.lock().unwrap().push_back(event);
    unsafe { SetEvent(s.wake as HANDLE) };
}

unsafe extern "C" fn host_post_task(task: *mut c_void, delay_ms: i64) {
    if delay_ms > 0 {
        let due = Instant::now() + Duration::from_millis(delay_ms as u64);
        state().delayed.lock().unwrap().push((due, task as usize));
        unsafe { SetEvent(state().wake as HANDLE) };
    } else {
        push(RtEvent::Task(task as usize));
    }
}

unsafe extern "C" fn host_log(level: u32, msg: *const u8, len: usize) {
    let text = unsafe { std::slice::from_raw_parts(msg, len) };
    let level = ["error", "warn", "info", "debug"].get(level as usize).copied().unwrap_or("info");
    log(level, &format!("libcef: {}", String::from_utf8_lossy(text)));
}

unsafe extern "C" fn host_release(handle: u32, generation: u32) {
    if generation == state().generation.load(Ordering::Acquire) {
        state().releases.lock().unwrap().push(handle);
    }
}

unsafe extern "C" fn host_generation() -> u32 {
    state().generation.load(Ordering::Acquire)
}

unsafe extern "C" fn host_free_reply(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(unsafe { Vec::from_raw_parts(ptr, len, len) });
    }
}

/// Sends an `invoke`/`op` request and waits for its reply on the RT.
unsafe extern "C" fn host_request(
    json: *const u8,
    len: usize,
    out: *mut *mut u8,
    out_len: *mut usize,
) -> i32 {
    let Ok(mut req) = serde_json::from_slice::<Value>(unsafe { std::slice::from_raw_parts(json, len) })
    else {
        return 0;
    };
    if state().exiting.load(Ordering::Acquire) {
        return 0;
    }
    let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed) as u64;
    let kind = req["kind"].as_str().unwrap_or("invoke").to_string();
    let obj = req.as_object_mut().expect("request object");
    obj.remove("kind");
    obj.insert("t".into(), json!(if kind == "op" { "Op" } else { "Invoke" }));
    obj.insert("seq".into(), json!(seq));
    obj.insert("gen".into(), json!(state().generation.load(Ordering::Acquire)));
    // A request made while serving a page call is nested in that call.
    let nested_of = STACK.with_borrow(|s| match s.last() {
        Some(Unit::Call(c)) => Some(*c),
        _ => None,
    });
    if let Some(c) = nested_of {
        obj.insert("nested_of".into(), json!(c));
    }
    send(&req);

    let Some(reply) = wait_for(seq) else { return 0 };
    let mut bytes = serde_json::to_vec(&reply).unwrap_or_default().into_boxed_slice().into_vec();
    bytes.shrink_to_fit();
    let mut bytes = std::mem::ManuallyDrop::new(bytes);
    unsafe {
        *out = bytes.as_mut_ptr();
        *out_len = bytes.len();
    }
    1
}

/// Waits for the reply to `seq`, serving only the page's calls made from inside
/// that request. Returns `None` when the host is shutting down.
fn wait_for(seq: u64) -> Option<Value> {
    STACK.with_borrow_mut(|s| s.push(Unit::Wait));
    let s = state();
    let result = loop {
        if let Some(reply) = STASH.with_borrow_mut(|stash| stash.remove(&seq)) {
            break Some(reply);
        }
        if s.exiting.load(Ordering::Acquire) {
            break None;
        }
        let next = {
            let mut queue = s.queue.lock().unwrap();
            let pos = queue.iter().position(|event| match event {
                RtEvent::Closed => true,
                RtEvent::Task(_) => false,
                RtEvent::Frame(f) => match f["t"].as_str().unwrap_or("") {
                    "InvokeResult" | "OpResult" | "Generation" | "Shutdown" => true,
                    "Call" => !f["parent"].is_null(),
                    _ => false,
                },
            });
            pos.and_then(|pos| queue.remove(pos))
        };
        match next {
            None => {
                unsafe { WaitForSingleObject(s.wake as HANDLE, INFINITE) };
            }
            Some(RtEvent::Closed) => {
                s.exiting.store(true, Ordering::Release);
                push(RtEvent::Closed);
                break None;
            }
            Some(RtEvent::Frame(f)) => match f["t"].as_str().unwrap_or("") {
                "InvokeResult" | "OpResult" => {
                    let id = f["seq"].as_u64().unwrap_or(0);
                    if id == seq {
                        break Some(f);
                    }
                    STASH.with_borrow_mut(|stash| stash.insert(id, f));
                }
                "Generation" => apply_generation(&f),
                "Shutdown" => {
                    s.exiting.store(true, Ordering::Release);
                    break None;
                }
                "Call" if f["parent"].as_u64() == Some(seq) => handle_call(&f),
                "Call" => send(&json!({
                    "t": "CallError", "seq": f["seq"], "message": "invalid nesting"
                })),
                _ => {}
            },
            Some(RtEvent::Task(_)) => unreachable!(),
        }
    };
    STACK.with_borrow_mut(|s| s.pop());
    result
}

fn apply_generation(frame: &Value) {
    if let Some(generation) = frame["gen"].as_u64() {
        state().generation.store(generation as u32, Ordering::Release);
        state().releases.lock().unwrap().clear();
    }
}

unsafe extern "C" fn add_native_api(
    args: *const i32,
    argc: c_int,
    identifier: *const c_char,
    function: NativeFn,
) -> c_int {
    if identifier.is_null() {
        return 0;
    }
    let id = unsafe { CStr::from_ptr(identifier) }.to_string_lossy().into_owned();
    let mut apis = state().apis.lock().unwrap();
    apis.retain(|api| api.id != id);
    apis.push(Api { id, arg_types: args as usize, argc: argc.max(0), function });
    1
}

fn arg_types(api: &Api) -> Vec<i32> {
    // With no arguments upstream may hand over NULL or a dangling pointer.
    if api.argc == 0 || api.arg_types < 0x1000 {
        return Vec::new();
    }
    let ptr = api.arg_types as *const i32;
    (0..api.argc as usize).map(|i| unsafe { *ptr.add(i) }).collect()
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn exe_dir() -> String {
    let mut buf = [0u16; 1024];
    let len =
        unsafe { GetModuleFileNameW(std::ptr::null_mut(), buf.as_mut_ptr(), buf.len() as u32) };
    let path = String::from_utf16_lossy(&buf[..len as usize]);
    path.rsplit_once('\\').map(|(dir, _)| dir.to_string()).unwrap_or_default()
}

fn wine_version() -> Value {
    unsafe {
        let ntdll = GetModuleHandleW(wide("ntdll.dll").as_ptr());
        match GetProcAddress(ntdll, c"wine_get_version".as_ptr().cast()) {
            Some(f) => {
                let f: unsafe extern "C" fn() -> *const c_char = std::mem::transmute(f);
                Value::String(CStr::from_ptr(f()).to_string_lossy().into_owned())
            }
            None => Value::Null,
        }
    }
}

unsafe fn symbol<T>(module: HMODULE, name: &CStr) -> Option<T> {
    unsafe { GetProcAddress(module, name.as_ptr().cast()).map(|f| std::mem::transmute_copy(&f)) }
}

fn load_library(path: &str) -> Result<HMODULE, String> {
    let module = unsafe {
        LoadLibraryExW(wide(path).as_ptr(), std::ptr::null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH)
    };
    if module.is_null() {
        let code = std::io::Error::last_os_error();
        return Err(format!("LoadLibrary({path}) failed: {code}"));
    }
    Ok(module)
}

/// Loads our `libcef.dll` before the plugin so its imports bind to it.
fn load_shim() -> Result<(), String> {
    let module = load_library(&format!("{}\\libcef.dll", exe_dir()))?;
    let shim = unsafe {
        let init: ShimInit = symbol(module, c"bncm_shim_init").ok_or("bncm_shim_init missing")?;
        let api = Box::leak(Box::new(ShimHostApi {
            rt_thread_id: GetCurrentThreadId(),
            post_task: host_post_task,
            log: host_log,
            request: host_request,
            free_reply: host_free_reply,
            release: host_release,
            generation: host_generation,
        }));
        if init(api) == 0 {
            return Err("bncm_shim_init failed".into());
        }
        Shim {
            run_task: symbol(module, c"bncm_shim_run_task").ok_or("bncm_shim_run_task missing")?,
            from_desc: symbol(module, c"bncm_shim_from_desc").ok_or("from_desc missing")?,
        }
    };
    let _ = state().shim.set(shim);
    Ok(())
}

fn load_plugin(init: &Value) -> Result<(), (String, String)> {
    let dll = init["dll"].as_str().ok_or(("load".into(), "Init.dll missing".into()))?;
    load_shim().map_err(|e| ("load".into(), e))?;
    let module = load_library(dll).map_err(|e| ("load".to_string(), e))?;
    let main: PluginMain = unsafe { symbol(module, c"BetterNCMPluginMain") }.ok_or_else(|| {
        unsafe { FreeLibrary(module) };
        ("entry".to_string(), "dll is not a betterncm plugin dll".to_string())
    })?;

    let version = init["betterncm_version"].as_str().unwrap_or("1.3.4");
    let ncm: Vec<u16> = init["ncm_version"]
        .as_array()
        .map(|v| v.iter().map(|n| n.as_u64().unwrap_or(0) as u16).collect())
        .unwrap_or_default();
    let ncm_version: &'static [u16; 3] = Box::leak(Box::new([
        ncm.first().copied().unwrap_or(2),
        ncm.get(1).copied().unwrap_or(10),
        ncm.get(2).copied().unwrap_or(13),
    ]));
    // Leaked like upstream: plugins may keep the pointer.
    let api = Box::leak(Box::new(PluginApi {
        add_native_api,
        betterncm_version: CString::new(version).unwrap_or_default().into_raw(),
        process_type: PROCESS_RENDERER,
        ncm_version,
    }));
    let code = unsafe { main(api) };
    log("info", &format!("BetterNCMPluginMain returned {code}"));
    Ok(())
}

fn api_list() -> Value {
    let apis = state().apis.lock().unwrap();
    Value::Array(
        apis.iter().map(|api| json!({ "id": api.id, "arg_types": arg_types(api) })).collect(),
    )
}

/// Builds the `void*` array for one call. Value buffers are never freed, as
/// upstream never frees them; only the pointer array is temporary.
fn build_args(api: &Api, args: &[Value]) -> Result<Vec<*mut c_void>, String> {
    if args.len() != api.argc as usize {
        return Err("Wrong args count.".into());
    }
    let shim = state().shim.get().ok_or("shim not loaded")?;
    let mut out = Vec::with_capacity(args.len().max(1));
    for arg in args {
        let ptr: *mut c_void = if let Some(i) = arg.get("i") {
            Box::into_raw(Box::new(i.as_i64().unwrap_or(0) as i32)).cast()
        } else if let Some(b) = arg.get("b") {
            Box::into_raw(Box::new(b.as_bool().unwrap_or(false))).cast()
        } else if let Some(d) = arg.get("d") {
            Box::into_raw(Box::new(d.as_f64().unwrap_or(0.0))).cast()
        } else if let Some(s) = arg.get("s") {
            let s = s.as_str().unwrap_or("");
            // Upstream copies with strcpy, which stops at the first NUL.
            let s = s.split('\0').next().unwrap_or("");
            CString::new(s).unwrap_or_default().into_raw().cast()
        } else if let Some(v) = arg.get("v") {
            let body = serde_json::to_vec(v).unwrap_or_default();
            unsafe { (shim.from_desc)(body.as_ptr(), body.len()) }
        } else {
            return Err("Unsupported argument value!".into());
        };
        out.push(ptr);
    }
    if out.is_empty() {
        out.push(std::ptr::null_mut());
    }
    Ok(out)
}

fn handle_call(msg: &Value) {
    let seq = msg["seq"].as_u64().unwrap_or(0);
    let id = msg["id"].as_str().unwrap_or("");
    let args = msg["args"].as_array().cloned().unwrap_or_default();
    let found = {
        let apis = state().apis.lock().unwrap();
        apis.iter().find(|api| api.id == id).map(|api| (api.function, build_args(api, &args)))
    };
    let reply = match found {
        None => json!({ "t": "CallError", "seq": seq, "message": "Invalid api id" }),
        Some((_, Err(message))) => json!({ "t": "CallError", "seq": seq, "message": message }),
        Some((function, Ok(mut argv))) => {
            STACK.with_borrow_mut(|s| s.push(Unit::Call(seq)));
            let ret = unsafe { function(argv.as_mut_ptr()) };
            STACK.with_borrow_mut(|s| s.pop());
            let value = if ret.is_null() {
                Value::Null
            } else {
                Value::String(unsafe { CStr::from_ptr(ret) }.to_string_lossy().into_owned())
            };
            json!({ "t": "Return", "seq": seq, "value": value })
        }
    };
    send(&reply);
}

fn run_task(task: usize) {
    if let Some(shim) = state().shim.get() {
        STACK.with_borrow_mut(|s| s.push(Unit::Task));
        unsafe { (shim.run_task)(task as *mut c_void) };
        STACK.with_borrow_mut(|s| s.pop());
    }
}

/// Handles one top-level RT event. Returns false when the host should exit.
fn handle(event: RtEvent) -> bool {
    match event {
        RtEvent::Task(task) => run_task(task),
        RtEvent::Closed => return false,
        RtEvent::Frame(msg) => match msg["t"].as_str().unwrap_or("") {
            "Call" if msg["parent"].is_null() => handle_call(&msg),
            "Call" => send(&json!({
                "t": "CallError", "seq": msg["seq"], "message": "invalid nesting"
            })),
            "Shutdown" => return false,
            "Generation" => apply_generation(&msg),
            "InvokeResult" | "OpResult" => log("warn", "reply for a request that is not waiting"),
            other => log("warn", &format!("unexpected frame {other}")),
        },
    }
    flush_releases();
    true
}

fn pump_messages() {
    let mut msg: MSG = unsafe { std::mem::zeroed() };
    while unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) } != 0 {
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

fn rt_loop() {
    let s = state();
    loop {
        if s.exiting.load(Ordering::Acquire) {
            return;
        }
        let timeout = {
            let delayed = s.delayed.lock().unwrap();
            delayed
                .iter()
                .map(|(due, _)| due.saturating_duration_since(Instant::now()).as_millis() as u32)
                .min()
                .unwrap_or(INFINITE)
        };
        let wake = s.wake as HANDLE;
        unsafe { MsgWaitForMultipleObjectsEx(1, &wake, timeout, QS_ALLINPUT, MWMO_INPUTAVAILABLE) };
        pump_messages();

        let now = Instant::now();
        let due: Vec<usize> = {
            let mut delayed = s.delayed.lock().unwrap();
            let (ready, pending): (Vec<_>, Vec<_>) =
                delayed.drain(..).partition(|(at, _)| *at <= now);
            *delayed = pending;
            ready.into_iter().map(|(_, task)| task).collect()
        };
        for task in due {
            push(RtEvent::Task(task));
        }
        loop {
            let next = s.queue.lock().unwrap().pop_front();
            let Some(event) = next else { break };
            if !handle(event) || s.exiting.load(Ordering::Acquire) {
                return;
            }
        }
    }
}

pub(crate) fn read_frame(stream: &mut TcpStream) -> std::io::Result<Value> {
    let mut len = [0u8; 4];
    stream.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::other("frame too large"));
    }
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body)?;
    serde_json::from_slice(&body).map_err(std::io::Error::other)
}

fn take_env(name: &str) -> Option<String> {
    let value = std::env::var(name).ok();
    // The token must not leak to processes the plugin starts.
    unsafe { std::env::remove_var(name) };
    value
}

fn main() {
    let (Some(addr), Some(token)) = (take_env("BNCM_HOST_ADDR"), take_env("BNCM_HOST_TOKEN"))
    else {
        eprintln!("[bncm-host] BNCM_HOST_ADDR / BNCM_HOST_TOKEN not set");
        std::process::exit(2);
    };
    let stream = match TcpStream::connect(&addr) {
        Ok(stream) => stream,
        Err(e) => {
            eprintln!("[bncm-host] connect {addr} failed: {e}");
            std::process::exit(2);
        }
    };
    let _ = stream.set_nodelay(true);
    let mut reader = stream.try_clone().expect("clone socket");
    let wake = unsafe { CreateEventW(std::ptr::null(), 0, 0, std::ptr::null()) };
    let _ = STATE.set(State {
        queue: Mutex::new(VecDeque::new()),
        delayed: Mutex::new(Vec::new()),
        wake: wake as usize,
        writer: Mutex::new(stream),
        apis: Mutex::new(Vec::new()),
        shim: OnceLock::new(),
        releases: Mutex::new(Vec::new()),
        generation: AtomicU32::new(0),
        exiting: AtomicBool::new(false),
    });

    write_frame(&json!({
        "t": "Hello",
        "proto": PROTO,
        "token": token,
        "arch": if cfg!(target_pointer_width = "64") { "x64" } else { "x86" },
        "pid": std::process::id(),
        "wine_version": wine_version(),
    }));

    let init = match read_frame(&mut reader) {
        Ok(msg) if msg["t"] == "Init" => msg,
        Ok(msg) => {
            eprintln!("[bncm-host] expected Init, got {}", msg["t"]);
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("[bncm-host] handshake failed: {e}");
            std::process::exit(2);
        }
    };
    apply_generation(&init);

    // `bncm-host.exe --broker`: relay named pipes instead of hosting a plugin.
    if std::env::args().any(|a| a == "--broker") {
        broker::run(reader, &init);
        std::process::exit(0);
    }

    std::thread::spawn(move || {
        while let Ok(msg) = read_frame(&mut reader) {
            push(RtEvent::Frame(msg));
        }
        push(RtEvent::Closed);
    });

    match load_plugin(&init) {
        Ok(()) => send(&json!({ "t": "Loaded", "apis": api_list() })),
        Err((stage, message)) => {
            send(&json!({ "t": "LoadFailed", "stage": stage, "message": message }));
            std::process::exit(1);
        }
    }

    rt_loop();
    std::process::exit(0);
}
