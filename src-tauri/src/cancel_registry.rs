use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

pub const CANCEL_PRE_DISPATCH_PREFIX: &str = "USER_CANCELLED_PRE_DISPATCH:";
pub const CANCEL_POST_DISPATCH_PREFIX: &str = "USER_CANCELLED_POST_DISPATCH:";

const MAX_PENDING_CANCELS: usize = 256;

#[derive(Default)]
struct RegistryInner {
    active: HashMap<String, watch::Sender<bool>>,
    pending_cancels: HashSet<String>,
    pending_order: VecDeque<String>,
}

/// Thread-safe registry mapping active native request/stream IDs to per-request cancellation signals.
/// Uses `tokio::sync::watch` (zero new dependencies) and handles pre-registration cancel races.
#[derive(Clone, Default)]
pub struct ActiveRequests {
    inner: Arc<Mutex<RegistryInner>>,
}

pub struct RequestGuard {
    registry: ActiveRequests,
    request_id: String,
    rx: watch::Receiver<bool>,
}

impl RequestGuard {
    #[allow(dead_code)]
    pub fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    pub fn receiver(&self) -> watch::Receiver<bool> {
        self.rx.clone()
    }

    #[allow(dead_code)]
    pub async fn wait_cancelled(&mut self) {
        if *self.rx.borrow() {
            return;
        }
        while self.rx.changed().await.is_ok() {
            if *self.rx.borrow() {
                return;
            }
        }
    }
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.registry.inner.lock() {
            guard.active.remove(&self.request_id);
        }
    }
}

impl ActiveRequests {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a request ID before dispatch. If `cancel` already arrived for this exact ID
    /// before registration (in-flight IPC race), the returned guard starts already cancelled.
    pub fn register(&self, request_id: impl Into<String>) -> RequestGuard {
        let id = request_id.into();
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let pre_cancelled = inner.pending_cancels.remove(&id);
        let (tx, rx) = watch::channel(pre_cancelled);
        inner.active.insert(id.clone(), tx);
        RequestGuard {
            registry: self.clone(),
            request_id: id,
            rx,
        }
    }

    /// Signal cancellation for a specific request ID. Returns true if an active handle was found.
    pub fn cancel(&self, request_id: &str) -> bool {
        let id = request_id.trim();
        if id.is_empty() {
            return false;
        }
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = inner.active.get(id) {
            let _ = tx.send(true);
            return true;
        }
        if inner.pending_cancels.insert(id.to_string()) {
            inner.pending_order.push_back(id.to_string());
            while inner.pending_order.len() > MAX_PENDING_CANCELS {
                if let Some(evicted) = inner.pending_order.pop_front() {
                    inner.pending_cancels.remove(&evicted);
                }
            }
        }
        false
    }

    #[allow(dead_code)]
    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .map(|g| g.active.len())
            .unwrap_or(0)
    }
}

pub fn format_pre_dispatch_cancel(detail: &str) -> String {
    format!("{CANCEL_PRE_DISPATCH_PREFIX} {detail}")
}

pub fn format_post_dispatch_cancel(detail: &str) -> String {
    format!("{CANCEL_POST_DISPATCH_PREFIX} {detail}")
}

#[tauri::command]
pub fn cancel_request(
    state: tauri::State<'_, ActiveRequests>,
    request_id: String,
) -> Result<bool, String> {
    Ok(state.cancel(&request_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn registry_signals_active_request_and_cleans_up_on_drop() {
        let reg = ActiveRequests::new();
        assert_eq!(reg.active_count(), 0);
        {
            let mut guard = reg.register("req_1");
            assert_eq!(reg.active_count(), 1);
            assert!(!guard.is_cancelled());

            let reg_clone = reg.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                assert!(reg_clone.cancel("req_1"));
            });

            guard.wait_cancelled().await;
            assert!(guard.is_cancelled());
        }
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn cancel_before_register_marks_guard_pre_cancelled() {
        let reg = ActiveRequests::new();
        assert!(!reg.cancel("req_early"));
        {
            let guard = reg.register("req_early");
            assert!(guard.is_cancelled());
            assert_eq!(reg.active_count(), 1);
        }
        assert_eq!(reg.active_count(), 0);
    }
}
