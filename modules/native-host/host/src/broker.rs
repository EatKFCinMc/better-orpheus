//! Named pipe broker: serves `\\.\pipe\<name>` inside the Wine prefix and relays
//! each client connection to the main process, which connects it to the
//! matching Linux Unix socket (Discord's `discord-ipc-N`).
//!
//! The main process says which names to serve (`PipeSet`), only those whose
//! Unix socket exists, so clients see "not running" exactly when Discord is not.
//! Every pipe uses overlapped I/O: a pending read must not block writes on the
//! same handle.

use std::collections::HashMap;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, GetLastError, HANDLE,
    INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::CreateEventW;

use crate::{read_frame, write_frame};

const BUFFER: u32 = 64 * 1024;

/// A pipe handle shared by the reader thread and writers; closed on last drop.
struct Pipe(HANDLE);
unsafe impl Send for Pipe {}
unsafe impl Sync for Pipe {}
impl Drop for Pipe {
    fn drop(&mut self) {
        unsafe {
            DisconnectNamedPipe(self.0);
            CloseHandle(self.0);
        }
    }
}

struct Listener {
    stop: Arc<AtomicBool>,
    /// The instance waiting for a client, to cancel its pending connect.
    pending: Arc<Mutex<usize>>,
}

static LISTENERS: LazyLock<Mutex<HashMap<String, Listener>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static CONNECTIONS: LazyLock<Mutex<HashMap<u32, Arc<Pipe>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Runs one overlapped operation to completion. `start` issues it with the
/// given OVERLAPPED; returns the transferred byte count, or None on failure.
fn overlapped(handle: HANDLE, start: impl FnOnce(*mut OVERLAPPED) -> i32) -> Option<u32> {
    let event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
    let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
    ov.hEvent = event;
    let started = start(&mut ov);
    let result = if started != 0 {
        let mut n = 0u32;
        (unsafe { GetOverlappedResult(handle, &ov, &mut n, 1) } != 0).then_some(n)
    } else {
        match unsafe { GetLastError() } {
            ERROR_IO_PENDING => {
                let mut n = 0u32;
                (unsafe { GetOverlappedResult(handle, &ov, &mut n, 1) } != 0).then_some(n)
            }
            ERROR_PIPE_CONNECTED => Some(0),
            _ => None,
        }
    };
    unsafe { CloseHandle(event) };
    result
}

fn listen(name: String, stop: Arc<AtomicBool>, pending: Arc<Mutex<usize>>) {
    let path = wide(&format!(r"\\.\pipe\{name}"));
    while !stop.load(Ordering::Acquire) {
        let handle = unsafe {
            CreateNamedPipeW(
                path.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                PIPE_UNLIMITED_INSTANCES,
                BUFFER,
                BUFFER,
                0,
                std::ptr::null(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            crate::log("warn", &format!("CreateNamedPipe({name}) failed"));
            return;
        }
        *pending.lock().unwrap() = handle as usize;
        let connected = overlapped(handle, |ov| unsafe { ConnectNamedPipe(handle, ov) });
        *pending.lock().unwrap() = 0;
        let pipe = Arc::new(Pipe(handle));
        if stop.load(Ordering::Acquire) {
            continue;
        }
        if connected.is_none() {
            std::thread::sleep(std::time::Duration::from_millis(200));
            continue;
        }
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        CONNECTIONS.lock().unwrap().insert(id, pipe.clone());
        write_frame(&json!({ "t": "PipeOpen", "pipe": id, "name": name }));
        std::thread::spawn(move || read_pipe(id, pipe));
    }
}

fn read_pipe(id: u32, pipe: Arc<Pipe>) {
    let mut buf = vec![0u8; BUFFER as usize];
    loop {
        let n = overlapped(pipe.0, |ov| unsafe {
            ReadFile(pipe.0, buf.as_mut_ptr(), BUFFER, std::ptr::null_mut(), ov)
        });
        match n {
            Some(n) if n > 0 => write_frame(&json!({
                "t": "PipeData", "pipe": id, "b64": B64.encode(&buf[..n as usize])
            })),
            _ => break,
        }
    }
    // Closed by the client; if the main process closed it, it is already gone.
    if CONNECTIONS.lock().unwrap().remove(&id).is_some() {
        write_frame(&json!({ "t": "PipeClose", "pipe": id }));
    }
}

fn write_pipe(id: u32, bytes: &[u8]) {
    let Some(pipe) = CONNECTIONS.lock().unwrap().get(&id).cloned() else { return };
    let mut offset = 0;
    while offset < bytes.len() {
        let chunk = &bytes[offset..];
        let n = overlapped(pipe.0, |ov| unsafe {
            WriteFile(pipe.0, chunk.as_ptr(), chunk.len() as u32, std::ptr::null_mut(), ov)
        });
        match n {
            Some(n) if n > 0 => offset += n as usize,
            _ => {
                close_pipe(id);
                return;
            }
        }
    }
}

fn close_pipe(id: u32) {
    if let Some(pipe) = CONNECTIONS.lock().unwrap().remove(&id) {
        // Unblocks the reader, which drops the last reference and closes it.
        unsafe { CancelIoEx(pipe.0, std::ptr::null()) };
    }
}

fn set_names(names: &[String]) {
    let mut listeners = LISTENERS.lock().unwrap();
    listeners.retain(|name, listener| {
        let keep = names.contains(name);
        if !keep {
            listener.stop.store(true, Ordering::Release);
            let handle = *listener.pending.lock().unwrap();
            if handle != 0 {
                unsafe { CancelIoEx(handle as HANDLE, std::ptr::null()) };
            }
        }
        keep
    });
    for name in names {
        if listeners.contains_key(name) {
            continue;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let pending = Arc::new(Mutex::new(0usize));
        let (n, s, p) = (name.clone(), stop.clone(), pending.clone());
        std::thread::spawn(move || listen(n, s, p));
        listeners.insert(name.clone(), Listener { stop, pending });
    }
}

/// Serves frames from the main process until it disconnects or says stop.
pub fn run(mut reader: TcpStream, init: &Value) {
    let names = |v: &Value| -> Vec<String> {
        v["names"].as_array().map(|a| a.iter().filter_map(|n| n.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    set_names(&names(init));
    while let Ok(msg) = read_frame(&mut reader) {
        match msg["t"].as_str().unwrap_or("") {
            "PipeSet" => set_names(&names(&msg)),
            "PipeData" => {
                let id = msg["pipe"].as_u64().unwrap_or(0) as u32;
                if let Ok(bytes) = B64.decode(msg["b64"].as_str().unwrap_or("")) {
                    write_pipe(id, &bytes);
                }
            }
            "PipeClose" => close_pipe(msg["pipe"].as_u64().unwrap_or(0) as u32),
            "Shutdown" => break,
            _ => {}
        }
    }
}
