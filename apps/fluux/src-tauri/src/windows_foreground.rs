use std::{cell::Cell, rc::Rc};

use tauri::{Emitter, WebviewWindow};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetForegroundWindow, IsIconic, IsWindowVisible, WM_ACTIVATE, WM_NCDESTROY,
            WM_WINDOWPOSCHANGED,
        },
    },
};

const FOREGROUND_CHANGED: &str = "windows-foreground-changed";
const SUBCLASS_ID: usize = 0;

fn is_foreground(hwnd: HWND) -> bool {
    unsafe {
        IsWindowVisible(hwnd).as_bool()
            && !IsIconic(hwnd).as_bool()
            && GetForegroundWindow() == hwnd
    }
}

#[tauri::command]
pub fn get_windows_foreground(window: WebviewWindow) -> Result<bool, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    Ok(is_foreground(HWND(hwnd.0)))
}

struct Observer {
    window: WebviewWindow,
    foreground: Cell<bool>,
}

pub fn observe(window: &WebviewWindow) -> Result<(), String> {
    let hwnd = HWND(window.hwnd().map_err(|error| error.to_string())?.0);
    let observer = Rc::into_raw(Rc::new(Observer {
        window: window.clone(),
        foreground: Cell::new(is_foreground(hwnd)),
    }));
    // Setup and the subclass callbacks run on the HWND's owning thread. The subclass owns
    // this reference until WM_NCDESTROY, unless registration fails here.
    if !unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, observer as usize) }.as_bool()
    {
        drop(unsafe { Rc::from_raw(observer) });
        return Err("could not observe the Windows foreground window".into());
    }
    Ok(())
}

unsafe extern "system" fn subclass(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let observer = data as *const Observer;
    match message {
        WM_NCDESTROY => unsafe {
            let _ = RemoveWindowSubclass(hwnd, Some(subclass), id);
            drop(Rc::from_raw(observer));
            DefSubclassProc(hwnd, message, wparam, lparam)
        },
        // Tauri's WebView2 focus event can follow the controller, not the top-level HWND.
        // Window positioning also covers native minimize/restore and hide/show.
        WM_ACTIVATE | WM_WINDOWPOSCHANGED => unsafe {
            // Default processing can reenter this subclass, including destroying the HWND.
            Rc::increment_strong_count(observer);
            let observer = Rc::from_raw(observer);
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            let foreground = is_foreground(hwnd);
            if observer.foreground.replace(foreground) != foreground {
                if foreground {
                    let _ = observer.window.request_user_attention(None);
                }
                let _ = observer.window.emit_to(
                    tauri::EventTarget::webview_window(observer.window.label()),
                    FOREGROUND_CHANGED,
                    foreground,
                );
            }
            result
        },
        _ => unsafe { DefSubclassProc(hwnd, message, wparam, lparam) },
    }
}
