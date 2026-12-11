mod cancel_registry;
mod cli_bridge;
mod http_net;
mod process_tree;
mod storage;

use cancel_registry::ActiveRequests;
use std::sync::{Arc, Mutex};
use tauri::{Manager, PhysicalSize, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ActiveRequests::new())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let initial = storage::load_window_state(app.handle()).unwrap_or(
                    storage::WindowState {
                        width: 1200,
                        height: 800,
                        maximized: false,
                    },
                );
                let _ = window.set_size(PhysicalSize::new(initial.width, initial.height));
                if initial.maximized {
                    let _ = window.maximize();
                }

                let tracked = Arc::new(Mutex::new(initial));
                let win_ref = window.clone();
                let app_handle = app.handle().clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::Resized(size) => {
                        let maximized = win_ref.is_maximized().unwrap_or(false);
                        if let Ok(mut guard) = tracked.lock() {
                            if maximized {
                                guard.maximized = true;
                            } else if size.width >= 900 && size.height >= 600 {
                                guard.width = size.width;
                                guard.height = size.height;
                                guard.maximized = false;
                            } else {
                                return;
                            }
                            storage::save_window_state(&app_handle, &guard);
                        }
                    }
                    WindowEvent::CloseRequested { .. } => {
                        let maximized = win_ref.is_maximized().unwrap_or(false);
                        if let Ok(mut guard) = tracked.lock() {
                            if maximized {
                                guard.maximized = true;
                            } else if let Ok(size) = win_ref.inner_size() {
                                if size.width >= 900 && size.height >= 600 {
                                    guard.width = size.width;
                                    guard.height = size.height;
                                    guard.maximized = false;
                                }
                            }
                            storage::save_window_state(&app_handle, &guard);
                        }
                    }
                    _ => {}
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cancel_registry::cancel_request,
            cli_bridge::check_cli_tool,
            cli_bridge::cli_run_process,
            cli_bridge::cli_codex_turn,
            storage::get_app_data_dir,
            storage::load_settings,
            storage::save_settings,
            storage::load_sessions,
            storage::save_sessions,
            storage::load_usage_ledger,
            storage::save_usage_ledger,
            storage::read_import_file,
            storage::write_export_file,
            storage::set_secret,
            storage::has_secret,
            storage::delete_secret,
            storage::clear_ais_cache,
            http_net::http_json_request,
            http_net::http_stream_request,
            http_net::safe_fetch_web_page,
            http_net::brave_web_search,
            http_net::open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Central Hub application");
}
