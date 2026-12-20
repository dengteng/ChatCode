// The preview toolbar belongs to ChatCode. The site gets its own WKWebView,
// without Tauri's scripts, custom protocols, commands or sidecar credentials.
use tauri::{ipc::Channel, Url, WebviewWindow};

fn local_url(input: &str) -> Option<Url> {
    let u = Url::parse(input).ok()?;
    (matches!(u.scheme(), "http" | "https")
        && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && u.username().is_empty()
        && u.password().is_none())
    .then_some(u)
}

fn same_site(origin: &Url, target: &str) -> bool {
    local_url(target).is_some_and(|url| url.origin() == origin.origin())
}

#[cfg(target_os = "macos")]
mod native {
    use super::*;
    use std::{cell::RefCell, collections::HashMap};
    use wry::{NewWindowResponse, PageLoadEvent, WebView, WebViewBuilder, WebViewBuilderExtDarwin};

    // WebKit objects must be created, resized and released on the main thread.
    thread_local! {
        static VIEWS: RefCell<HashMap<String,WebView>> = RefCell::new(HashMap::new());
    }
    pub(super) fn remove(label: &str) {
        VIEWS.with(|views| {
            views.borrow_mut().remove(label);
        });
    }
    fn bounds([x, y, w, h]: [u32; 4]) -> wry::Rect {
        wry::Rect {
            position: wry::dpi::LogicalPosition::new(x as i32, y as i32).into(),
            size: wry::dpi::LogicalSize::new(w.max(1), h.max(1)).into(),
        }
    }

    pub(super) fn mount(win: WebviewWindow, url: Url, rect: [u32; 4], events: Channel<String>) {
        let origin = url.clone();
        let nav = events.clone();
        let load = events.clone();
        let ipc = events.clone();
        let crash = events.clone();
        let view = WebViewBuilder::new()
            .with_bounds(bounds(rect))
            .with_accept_first_mouse(true)
            .with_data_store_identifier(*b"ChatCodePreview1")
            .with_initialization_script_for_main_only(
                include_str!("../../src/lib/preview-picker.js"),
                true,
            )
            .with_navigation_handler(move |target| {
                let allow = same_site(&origin, &target);
                if !allow && target != "about:blank" {
                    let _ = nav.send("blocked".into());
                }
                allow || target == "about:blank"
            })
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_on_web_content_process_terminate_handler(move || {
                let _ = crash.send("failed".into());
            })
            .with_on_page_load_handler(move |phase, _| {
                let _ = load.send(
                    match phase {
                        PageLoadEvent::Started => "loading",
                        PageLoadEvent::Finished => "ready",
                    }
                    .into(),
                );
            })
            .with_ipc_handler(move |req| {
                // Only untrusted display data, never a command, destination session or script.
                let msg = req.body();
                if msg.len() <= 8192
                    && (msg.starts_with("pick:") || msg.starts_with("route:") || msg == "cancel")
                {
                    let _ = ipc.send(msg.clone());
                }
            })
            .with_url(url.as_str())
            .build_as_child(&win);
        match view {
            Ok(view) => VIEWS.with(|v| {
                v.borrow_mut().insert(win.label().to_owned(), view);
            }),
            Err(_) => {
                let _ = events.send("failed".into());
            }
        }
    }

    pub(super) fn action(label: &str, action: &str, rect: Option<[u32; 4]>) {
        VIEWS.with(|views| {
            let map = views.borrow();
            let Some(view) = map.get(label) else { return };
            let _ = match action {
                "bounds" => view.set_bounds(bounds(rect.unwrap())),
                "back" => view.evaluate_script("history.back()"),
                "forward" => view.evaluate_script("history.forward()"),
                "reload" => view.reload(),
                "pick" => view.evaluate_script("window.__ccSelect?.(true)"),
                "browse" => view.evaluate_script("window.__ccSelect?.(false)"),
                _ => return,
            };
        });
    }
}

pub fn forget(label: &str) {
    #[cfg(target_os = "macos")]
    if label.starts_with("preview-") {
        native::remove(label);
    }
}

#[tauri::command]
pub fn mount_preview(
    window: WebviewWindow,
    url: String,
    rect: [u32; 4],
    events: Channel<String>,
) -> Result<(), String> {
    if !window.label().starts_with("preview-") {
        return Err("Invalid preview host".into());
    }
    let url = local_url(&url).ok_or("Invalid local address")?;
    #[cfg(target_os = "macos")]
    {
        let host = window.clone();
        window
            .run_on_main_thread(move || native::mount(host, url, rect, events))
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    Err("Live preview requires macOS".into())
}

#[tauri::command]
pub fn preview_action(
    window: WebviewWindow,
    action: String,
    rect: Option<[u32; 4]>,
) -> Result<(), String> {
    let label = window.label().to_owned();
    if !label.starts_with("preview-") || (action == "bounds" && rect.is_none()) {
        return Err("Invalid preview request".into());
    }
    #[cfg(target_os = "macos")]
    return window
        .run_on_main_thread(move || native::action(&label, &action, rect))
        .map_err(|e| e.to_string());
    #[cfg(not(target_os = "macos"))]
    Err("Live preview requires macOS".into())
}

#[cfg(test)]
mod tests {
    use super::{local_url, same_site};
    #[test]
    fn navigation_stays_on_original_server() {
        let origin = local_url("http://localhost:3000").unwrap();
        assert!(same_site(
            &origin,
            "http://localhost:3000/path?query=1#/settings"
        ));
        for other in [
            "http://localhost:8976",
            "https://localhost:3000",
            "http://localhost:3000@external.example/",
            "file:///tmp/",
        ] {
            assert!(!same_site(&origin, other));
        }
    }
    #[test]
    fn local_only() {
        for url in [
            "http://localhost:3000/path?a=1",
            "https://127.0.0.1/",
            "http://[::1]:4173/",
        ] {
            assert!(local_url(url).is_some());
        }
        for url in [
            "https://localhost.example.com",
            "file:///tmp/test",
            "tauri://localhost",
            "http://user@localhost:8100",
            "http://localhost@other.test",
            "http://192.168.2.1",
        ] {
            assert!(local_url(url).is_none());
        }
    }
}
