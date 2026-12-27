// Only the disposable macOS probe enters this loop. Each process owns a cold
// Secrets cache and routes the TypeScript backend through Tauri IPC.
use super::*;
use crate::macos_secrets::{Backend, Secrets};
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};

static INTERRUPT: AtomicBool = AtomicBool::new(false);

pub(crate) fn interrupt_rotation_write() {
    if INTERRUPT.swap(false, Ordering::SeqCst) {
        println!("rotation:staged");
        io::stdout().flush().unwrap();
        // Keep the lock and staged snapshot until the driver kills this host.
        std::thread::sleep(std::time::Duration::from_secs(30));
        std::process::exit(1);
    }
}

// Same bundle operations as SystemSecrets, scoped to the fixture keychain.
struct Scratch<S>(Secrets<S>);
impl<S: Backend> SecretStore for Scratch<S> {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.0.get_bundled_slot(account)
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.0.set_bundled_slot(account, secret)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.0.erase_bundled_slot(account)
    }
    fn retry_refused_access(
        &self,
        _: &str,
    ) -> Result<crate::keychain_refusal::RefusedRetry, String> {
        self.0.retry_bundled_refusal()
    }
    fn refused_access(&self, _: &str) -> Result<RefusalState, String> {
        self.0.bundled_refusal()
    }
}

pub(crate) fn rotation_probe<S: Backend + Send + Sync + 'static>(
    home: PathBuf,
    secrets: Secrets<S>,
) {
    let store = Store {
        root: home.join("e2ee-store-v1"),
        secrets: Arc::new(Scratch(secrets)),
        no_provider: None,
        storage_modes: StorageModes::default(),
    };
    with_desktop_ipc(store, |invoke, _| {
        for line in io::stdin().lock().lines() {
            let (command, args, interrupt): (String, Value, bool) =
                serde_json::from_str(&line.unwrap()).unwrap();
            if interrupt {
                assert_eq!(command, "e2ee_store_put");
                assert_eq!(args["key"], "e2ee/omemo:2\0legacy/signed-prekeys");
                INTERRUPT.store(true, Ordering::SeqCst);
            }
            let response = invoke(&command, args);
            println!("rotation:{}", serde_json::to_string(&response).unwrap());
            io::stdout().flush().unwrap();
        }
    });
}
