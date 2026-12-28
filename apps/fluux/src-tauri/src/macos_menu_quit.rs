use std::sync::atomic::{AtomicBool, Ordering};

pub(super) const MENU_ID: &str = "quit_fluux";

#[derive(Default)]
pub(super) struct QuitRequest(AtomicBool);

impl QuitRequest {
    pub(super) fn handle(&self, menu_id: &str, request_exit: impl FnOnce()) -> bool {
        if menu_id != MENU_ID {
            return false;
        }
        // A second exit request lets Tauri exit while the XMPP stream is still closing.
        if !self.0.swap(true, Ordering::Relaxed) {
            request_exit();
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_quit_requests_graceful_exit_only_once() {
        let quit = QuitRequest::default();
        let mut exit_requests = 0;
        // Window > Close is not Quit and must not consume the one exit request.
        assert!(!quit.handle("close_window", || exit_requests += 1));
        assert_eq!(exit_requests, 0);

        assert!(quit.handle(MENU_ID, || exit_requests += 1));
        assert_eq!(exit_requests, 1);
        assert!(quit.handle(MENU_ID, || exit_requests += 1));
        assert_eq!(exit_requests, 1);
    }
}
