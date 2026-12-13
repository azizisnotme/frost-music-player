//! The floating mini player window: where it sits, keeping it there, and the Windows styles that
//! keep it out of Alt+Tab and the taskbar. It holds no audio: the page sends every action to the
//! main window and draws what the main window reports, so there is one playback engine.

use serde::Deserialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub struct Port(pub u16);

/// The mini player's settings, sent by the main window (it saves them with the other settings).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniCfg {
    /// "tl", "tr", "bl" or "br"
    pub corner: String,
    /// monitor it was last anchored on; empty: the main window's monitor
    pub monitor: String,
    pub on_top: bool,
    /// "standard", "compact" or "artwork"
    pub mode: String,
    pub remember: bool,
}

impl Default for MiniCfg {
    fn default() -> Self {
        Self {
            corner: "br".into(),
            monitor: String::new(),
            on_top: true,
            mode: "standard".into(),
            remember: true,
        }
    }
}

#[derive(Default)]
pub struct Mini {
    cfg: Mutex<MiniCfg>,
    /// when the user last moved the window; moves Frost makes itself don't count
    dragged: Mutex<Option<Instant>>,
    placed: Mutex<Option<PhysicalPosition<i32>>>,
    /// the monitor the main window was last seen on (a minimized window has no position)
    main_monitor: Mutex<Option<String>>,
    /// one anchoring thread per window: a newer window retires the older thread
    generation: AtomicU64,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

const MARGIN: f64 = 16.0;

fn logical_size(mode: &str) -> (f64, f64) {
    match mode {
        "compact" => (340.0, 72.0),
        "artwork" => (264.0, 404.0),
        _ => (400.0, 136.0),
    }
}

/// Top-left position and size for a corner of a work area (the screen without the taskbar).
fn corner_rect(
    area: &tauri::PhysicalRect<i32, u32>,
    scale: f64,
    corner: &str,
    mode: &str,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let (w, h) = logical_size(mode);
    let (pw, ph, m) = (
        (w * scale).round() as i32,
        (h * scale).round() as i32,
        (MARGIN * scale).round() as i32,
    );
    let (ax, ay) = (area.position.x, area.position.y);
    let (aw, ah) = (area.size.width as i32, area.size.height as i32);
    let x = if corner.ends_with('l') {
        ax + m
    } else {
        ax + aw - pw - m
    };
    let y = if corner.starts_with('t') {
        ay + m
    } else {
        ay + ah - ph - m
    };
    // a work area smaller than the window still keeps its top-left corner on screen
    (
        PhysicalPosition::new(x.max(ax), y.max(ay)),
        PhysicalSize::new(pw as u32, ph as u32),
    )
}

/// Where the window belongs now. Monitors are looked up every time, so a resolution change, a moved
/// taskbar or an unplugged monitor puts it back in a visible corner.
fn spot(app: &AppHandle, mini: &Mini) -> Option<(PhysicalPosition<i32>, PhysicalSize<u32>, f64)> {
    let cfg = lock(&mini.cfg).clone();
    let monitors = app.available_monitors().ok()?;
    let named = |n: &str| {
        monitors
            .iter()
            .find(|m| m.name().is_some_and(|x| x == n))
            .cloned()
    };
    let remembered = (cfg.remember && !cfg.monitor.is_empty())
        .then(|| named(&cfg.monitor))
        .flatten();
    let main = lock(&mini.main_monitor).clone();
    let mon = remembered
        .or_else(|| main.as_deref().and_then(named))
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned())?;
    let (pos, size) = corner_rect(mon.work_area(), mon.scale_factor(), &cfg.corner, &cfg.mode);
    Some((pos, size, mon.scale_factor()))
}

/// The corner nearest to the window's centre, on the monitor under it.
fn nearest_corner(
    app: &AppHandle,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> Option<(String, String)> {
    let (cx, cy) = (
        pos.x + size.width as i32 / 2,
        pos.y + size.height as i32 / 2,
    );
    let mon = app
        .monitor_from_point(cx as f64, cy as f64)
        .ok()
        .flatten()?;
    let a = mon.work_area();
    let top = cy < a.position.y + a.size.height as i32 / 2;
    let left = cx < a.position.x + a.size.width as i32 / 2;
    let corner = format!(
        "{}{}",
        if top { 't' } else { 'b' },
        if left { 'l' } else { 'r' }
    );
    Some((corner, mon.name().cloned().unwrap_or_default()))
}

fn place(app: &AppHandle, w: &WebviewWindow) {
    let mini = app.state::<Mini>();
    let Some((pos, size, _)) = spot(app, &mini) else {
        return;
    };
    if w.inner_size().ok() != Some(size) {
        let _ = w.set_size(size);
    }
    // the corner maths is for the visible window; the outer rect also holds Windows' invisible
    // resize border, so offset by the distance from the outer corner to the content
    let off = match (w.inner_position(), w.outer_position()) {
        (Ok(i), Ok(o)) => (i.x - o.x, i.y - o.y),
        _ => (0, 0),
    };
    let target = PhysicalPosition::new(pos.x - off.0, pos.y - off.1);
    if w.outer_position().ok() != Some(target) {
        *lock(&mini.placed) = Some(target);
        let _ = w.set_position(target);
    }
    tool_window(w);
}

/// Once a second: a window the user dropped somewhere snaps to the nearest corner (which becomes
/// its place), and a window pushed off its corner by a display change goes back.
fn keep_anchored(app: &AppHandle, w: &WebviewWindow) {
    let mini = app.state::<Mini>();
    let dropped = {
        let mut d = lock(&mini.dragged);
        match *d {
            Some(t) if t.elapsed() < Duration::from_millis(700) => return, // still being dragged
            Some(_) => d.take().is_some(),
            None => false,
        }
    };
    if dropped {
        if let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) {
            if let Some((corner, monitor)) = nearest_corner(app, p, s) {
                {
                    let mut c = lock(&mini.cfg);
                    c.corner = corner.clone();
                    c.monitor = monitor.clone();
                }
                let _ = app.emit_to("main", "mini-anchor", (corner, monitor));
            }
        }
    }
    place(app, w);
}

/// Window events Frost needs: the main window's monitor, and the user dragging the mini player.
pub fn on_event(w: &tauri::Window, e: &tauri::WindowEvent) {
    let app = w.app_handle();
    let mini = app.state::<Mini>();
    match (w.label(), e) {
        ("main", tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_))
            if !w.is_minimized().unwrap_or(false) =>
        {
            if let Ok(Some(m)) = w.current_monitor() {
                *lock(&mini.main_monitor) = m.name().cloned();
            }
        }
        ("mini", tauri::WindowEvent::Moved(p)) if lock(&mini.placed).is_none_or(|q| q != *p) => {
            *lock(&mini.dragged) = Some(Instant::now());
        }
        _ => {}
    }
}

#[tauri::command]
/// async: building a window inside a synchronous command deadlocks on Windows.
pub async fn mini_open(
    app: AppHandle,
    port: State<'_, Port>,
    mini: State<'_, Mini>,
    cfg: MiniCfg,
) -> Result<(), String> {
    *lock(&mini.cfg) = cfg.clone();
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_always_on_top(cfg.on_top);
        place(&app, &w);
        return Ok(());
    }
    let url = format!("http://localhost:{}/mini.html", port.0)
        .parse::<tauri::Url>()
        .map_err(|e| e.to_string())?;
    let (lw, lh) = logical_size(&cfg.mode);
    let (x, y) = spot(&app, &mini)
        .map(|(p, _, sf)| (p.x as f64 / sf, p.y as f64 / sf))
        .unwrap_or((0.0, 0.0));
    // opened in its corner and shown without focus (tao shows a focused(false) window with
    // SW_SHOWNOACTIVATE), so the app in use keeps the keyboard
    let w = WebviewWindowBuilder::new(&app, "mini", WebviewUrl::External(url))
        .title("Frost mini player")
        .inner_size(lw, lh)
        .position(x, y)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .skip_taskbar(true)
        .always_on_top(cfg.on_top)
        .shadow(true)
        .focused(false)
        .build()
        .map_err(|e| e.to_string())?;
    place(&app, &w);
    let gen = mini.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let app2 = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        if app2.state::<Mini>().generation.load(Ordering::SeqCst) != gen {
            break;
        }
        match app2.get_webview_window("mini") {
            Some(w) => keep_anchored(&app2, &w),
            None => break,
        }
    });
    Ok(())
}

/// Settings changed in the main window while the mini player may be open.
#[tauri::command]
pub fn mini_config(app: AppHandle, mini: State<'_, Mini>, cfg: MiniCfg) {
    *lock(&mini.cfg) = cfg.clone();
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_always_on_top(cfg.on_top);
        place(&app, &w);
    }
}

#[cfg(windows)]
fn hwnd(w: &WebviewWindow) -> Option<windows_sys::Win32::Foundation::HWND> {
    w.hwnd().ok().map(|h| h.0 as _)
}

/// A tool window has no taskbar button and is left out of Alt+Tab. Checked on every placement,
/// because tao rewrites the extended style when some window settings change.
#[cfg(windows)]
fn tool_window(w: &WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };
    let Some(h) = hwnd(w) else { return };
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let want = (ex | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize);
        if want == ex {
            return;
        }
        SetWindowLongPtrW(h, GWL_EXSTYLE, want);
        SetWindowPos(
            h,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
        // Windows 11: rounded corners and a quiet navy border instead of the system accent
        let round = DWMWCP_ROUND;
        DwmSetWindowAttribute(
            h,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &round as *const _ as _,
            4,
        );
        let border: u32 = 0x005a_3a26; // COLORREF is 0x00BBGGRR: rgb(38, 58, 90)
        DwmSetWindowAttribute(h, DWMWA_BORDER_COLOR as u32, &border as *const _ as _, 4);
    }
}

#[cfg(not(windows))]
fn tool_window(_: &WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corners_keep_the_margin_and_stay_on_screen() {
        let area = tauri::PhysicalRect {
            position: PhysicalPosition::new(1920, 0),
            size: PhysicalSize::new(2560, 1392),
        };
        let (p, s) = corner_rect(&area, 1.5, "br", "standard");
        assert_eq!(s, PhysicalSize::new(600, 204));
        assert_eq!(
            p,
            PhysicalPosition::new(1920 + 2560 - 600 - 24, 1392 - 204 - 24)
        );
        let (p, _) = corner_rect(&area, 1.0, "tl", "compact");
        assert_eq!(p, PhysicalPosition::new(1936, 16));
        let tiny = tauri::PhysicalRect {
            position: PhysicalPosition::new(0, 0),
            size: PhysicalSize::new(200, 100),
        };
        let (p, _) = corner_rect(&tiny, 1.0, "br", "artwork");
        assert_eq!(p, PhysicalPosition::new(0, 0));
    }
}
