mod cancel_registry;
mod cli_bridge;
mod http_net;
mod process_tree;
mod storage;

use cancel_registry::ActiveRequests;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{Manager, PhysicalSize, WindowEvent};

const WINDOW_STATE_SAVE_DEBOUNCE: Duration = Duration::from_millis(400);

struct WindowStateShared {
    latest: storage::WindowState,
    dirty_gen: u64,
    saved_gen: u64,
    deadline: Option<Instant>,
    closed: bool,
}

struct WindowStatePersister {
    shared: Arc<(Mutex<WindowStateShared>, Condvar)>,
    io_lock: Arc<Mutex<()>>,
    debounce: Duration,
    save_fn: Arc<dyn Fn(&storage::WindowState) + Send + Sync>,
    worker: Option<JoinHandle<()>>,
}

impl WindowStatePersister {
    fn new(
        initial: storage::WindowState,
        debounce: Duration,
        save_fn: Arc<dyn Fn(&storage::WindowState) + Send + Sync>,
    ) -> Self {
        let shared = Arc::new((
            Mutex::new(WindowStateShared {
                latest: initial,
                dirty_gen: 0,
                saved_gen: 0,
                deadline: None,
                closed: false,
            }),
            Condvar::new(),
        ));
        let io_lock = Arc::new(Mutex::new(()));
        let worker = Self::spawn_worker(
            Arc::clone(&shared),
            Arc::clone(&io_lock),
            Arc::clone(&save_fn),
        );
        Self {
            shared,
            io_lock,
            debounce,
            save_fn,
            worker: Some(worker),
        }
    }

    fn spawn_worker(
        shared: Arc<(Mutex<WindowStateShared>, Condvar)>,
        io_lock: Arc<Mutex<()>>,
        save_fn: Arc<dyn Fn(&storage::WindowState) + Send + Sync>,
    ) -> JoinHandle<()> {
        thread::spawn(move || {
            let (lock, cv) = &*shared;
            loop {
                let should_write = {
                    let mut guard = match lock.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    loop {
                        if guard.closed {
                            return;
                        }
                        match guard.deadline {
                            None => {
                                guard = match cv.wait(guard) {
                                    Ok(g) => g,
                                    Err(_) => return,
                                };
                            }
                            Some(dl) => {
                                let now = Instant::now();
                                if now >= dl {
                                    guard.deadline = None;
                                    break true;
                                }
                                let (next_guard, _) = match cv.wait_timeout(guard, dl - now) {
                                    Ok(r) => r,
                                    Err(_) => return,
                                };
                                guard = next_guard;
                            }
                        }
                    }
                };
                if !should_write {
                    continue;
                }
                let _io = match io_lock.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                let snapshot = {
                    let guard = match lock.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    if guard.saved_gen < guard.dirty_gen {
                        Some((guard.latest.clone(), guard.dirty_gen))
                    } else {
                        None
                    }
                };
                if let Some((state_to_save, gen)) = snapshot {
                    (save_fn)(&state_to_save);
                    if let Ok(mut guard) = lock.lock() {
                        guard.saved_gen = guard.saved_gen.max(gen);
                    }
                }
            }
        })
    }

    #[cfg(test)]
    fn latest(&self) -> storage::WindowState {
        self.shared.0.lock().unwrap().latest.clone()
    }

    fn record_resize(&self, width: u32, height: u32, maximized: bool) {
        let (lock, cv) = &*self.shared;
        let Ok(mut guard) = lock.lock() else {
            return;
        };
        let mut next = guard.latest.clone();
        if maximized {
            next.maximized = true;
        } else if width >= 900 && height >= 600 {
            next.width = width;
            next.height = height;
            next.maximized = false;
        } else {
            return;
        }
        if next == guard.latest {
            return;
        }
        guard.latest = next;
        guard.dirty_gen += 1;
        guard.deadline = Some(Instant::now() + self.debounce);
        cv.notify_one();
    }

    fn flush_now(&self, size: Option<(u32, u32)>, maximized: bool) {
        let (lock, cv) = &*self.shared;
        let snapshot = {
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            if maximized {
                guard.latest.maximized = true;
            } else if let Some((w, h)) = size {
                if w >= 900 && h >= 600 {
                    guard.latest.width = w;
                    guard.latest.height = h;
                    guard.latest.maximized = false;
                }
            }
            guard.dirty_gen += 1;
            guard.deadline = None;
            cv.notify_one();
            (guard.latest.clone(), guard.dirty_gen)
        };
        let Ok(_io) = self.io_lock.lock() else {
            return;
        };
        let (final_state, final_gen) = snapshot;
        (self.save_fn)(&final_state);
        if let Ok(mut guard) = lock.lock() {
            guard.saved_gen = guard.saved_gen.max(final_gen);
        }
    }
}

impl Drop for WindowStatePersister {
    fn drop(&mut self) {
        let (lock, cv) = &*self.shared;
        if let Ok(mut guard) = lock.lock() {
            guard.closed = true;
            cv.notify_all();
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    // Two processes on the same data directory would overwrite each other's history. An overridden
    // directory is a separate profile, so it may run next to the normal application.
    if !storage::has_app_data_dir_override() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }
    builder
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

                let app_handle = app.handle().clone();
                let persister = Arc::new(WindowStatePersister::new(
                    initial,
                    WINDOW_STATE_SAVE_DEBOUNCE,
                    Arc::new(move |state| {
                        storage::save_window_state(&app_handle, state);
                    }),
                ));
                let win_ref = window.clone();
                window.on_window_event(move |event| match event {
                    WindowEvent::Resized(size) => {
                        let maximized = win_ref.is_maximized().unwrap_or(false);
                        persister.record_resize(size.width, size.height, maximized);
                    }
                    WindowEvent::CloseRequested { .. } => {
                        let maximized = win_ref.is_maximized().unwrap_or(false);
                        let size = win_ref.inner_size().ok().map(|s| (s.width, s.height));
                        persister.flush_now(size, maximized);
                        storage::wait_for_running_save();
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
            storage::preserve_sessions_copy,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static M3A_SEQ: AtomicU64 = AtomicU64::new(1);

    fn default_win() -> storage::WindowState {
        storage::WindowState {
            width: 1200,
            height: 800,
            maximized: false,
        }
    }

    fn recorder() -> (
        Arc<Mutex<Vec<storage::WindowState>>>,
        Arc<dyn Fn(&storage::WindowState) + Send + Sync>,
    ) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_clone = Arc::clone(&log);
        let fn_arc = Arc::new(move |s: &storage::WindowState| {
            log_clone.lock().unwrap().push(s.clone());
        });
        (log, fn_arc)
    }

    #[test]
    fn m3a_a_burst_resize_coalesces_to_single_latest_save() {
        let (log, save_fn) = recorder();
        let persister = WindowStatePersister::new(default_win(), Duration::from_millis(60), save_fn);
        for i in 0..40 {
            let w = 1000 + i * 10;
            let h = 700 + i * 5;
            persister.record_resize(w, h, false);
            assert_eq!(
                persister.latest(),
                storage::WindowState {
                    width: w,
                    height: h,
                    maximized: false,
                }
            );
        }
        assert_eq!(log.lock().unwrap().len(), 0);
        thread::sleep(Duration::from_millis(180));
        let recorded = log.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0],
            storage::WindowState {
                width: 1390,
                height: 895,
                maximized: false,
            }
        );
    }

    #[test]
    fn m3a_b_continued_resize_postpones_save_without_stale_writes() {
        let (log, save_fn) = recorder();
        let debounce = Duration::from_millis(90);
        let persister = WindowStatePersister::new(default_win(), debounce, save_fn);
        for i in 1..=5 {
            persister.record_resize(1100 + i * 25, 750 + i * 15, false);
            if i < 5 {
                thread::sleep(Duration::from_millis(25));
                assert_eq!(
                    log.lock().unwrap().len(),
                    0,
                    "stale write happened while still resizing"
                );
            }
        }
        thread::sleep(Duration::from_millis(200));
        let recorded = log.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0],
            storage::WindowState {
                width: 1225,
                height: 825,
                maximized: false,
            }
        );
    }

    #[test]
    fn m3a_c_close_before_debounce_persists_final_geometry_once() {
        let (log, save_fn) = recorder();
        let debounce = Duration::from_millis(120);
        let persister = WindowStatePersister::new(default_win(), debounce, save_fn);
        persister.record_resize(1400, 900, false);
        assert_eq!(log.lock().unwrap().len(), 0);

        // Maximizing at close preserves pre-maximized restore size while setting maximized = true.
        persister.flush_now(Some((1920, 1080)), true);
        {
            let recorded = log.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            assert_eq!(
                recorded[0],
                storage::WindowState {
                    width: 1400,
                    height: 900,
                    maximized: true,
                }
            );
        }

        // Waiting past debounce must not duplicate or write older geometry.
        thread::sleep(Duration::from_millis(200));
        assert_eq!(log.lock().unwrap().len(), 1);
    }

    #[test]
    fn m3a_d_single_resize_persists_disk_roundtrip_and_ignores_undersized() {
        let dir = std::env::temp_dir().join(format!(
            "central_hub_m3a_{}_{}",
            std::process::id(),
            M3A_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let dir_clone = dir.clone();
        let save_count = Arc::new(AtomicU64::new(0));
        let count_clone = Arc::clone(&save_count);

        let persister = WindowStatePersister::new(
            default_win(),
            Duration::from_millis(50),
            Arc::new(move |s| {
                count_clone.fetch_add(1, Ordering::SeqCst);
                storage::save_window_state_inner(&dir_clone, s).unwrap();
            }),
        );

        // Undersized (<900x600) must be ignored
        persister.record_resize(500, 400, false);
        thread::sleep(Duration::from_millis(110));
        assert_eq!(save_count.load(Ordering::SeqCst), 0);
        assert_eq!(persister.latest(), default_win());

        // Single valid resize persists after quiet period
        persister.record_resize(1366, 768, false);
        thread::sleep(Duration::from_millis(150));
        assert_eq!(save_count.load(Ordering::SeqCst), 1);
        assert_eq!(
            storage::load_window_state_inner(&dir),
            Some(storage::WindowState {
                width: 1366,
                height: 768,
                maximized: false,
            })
        );

        drop(persister);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
