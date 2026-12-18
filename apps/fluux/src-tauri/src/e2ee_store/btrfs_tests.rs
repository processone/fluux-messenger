use super::{assert_unrecognized_profile, private_dir, Fixture, ALICE, DECISION, NS, REFUSAL};
use std::{path::PathBuf, process::Command};

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        for name in ["snapshot", "original"] {
            let path = self.0.join(name);
            if path.exists() {
                let _ = Command::new("btrfs")
                    .args(["subvolume", "delete"])
                    .arg(path)
                    .status();
            }
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

// The approved copy-isolation choice applies even when Btrfs preserves the original inode metadata.
#[test]
#[ignore = "requires a disposable writable Btrfs directory and btrfs-progs"]
fn writable_btrfs_snapshot_has_an_independent_sealed_store() {
    let base = std::env::var_os("FLUUX_TEST_BTRFS_DIR").expect("set a disposable Btrfs directory");
    let path = PathBuf::from(base).join(format!("fluux-e2ee-{}", uuid::Uuid::new_v4()));
    private_dir(&path).unwrap();
    let scratch = Scratch(path);
    let original = scratch.0.join("original");
    let snapshot = scratch.0.join("snapshot");
    let btrfs = |operation, paths: &[&PathBuf]| {
        let status = Command::new("btrfs")
            .args(["subvolume", operation])
            .args(paths)
            .status()
            .unwrap();
        assert!(status.success(), "btrfs subvolume {operation}: {status}");
    };
    btrfs("create", &[&original]);
    let fixture = Fixture::new();
    let mut store = fixture.store(None);
    store.root = original.join("e2ee-store-v1");
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    btrfs("snapshot", &[&original, &snapshot]);
    let mut copy = fixture.store(None);
    copy.root = snapshot.join("e2ee-store-v1");
    assert_unrecognized_profile(copy.get(ALICE, NS, REFUSAL));
    assert_unrecognized_profile(copy.erase_account(ALICE, true));
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    assert_eq!(fixture.secrets.0.lock().unwrap().values.len(), 1);
    println!("The writable snapshot rejected reads and erasure; the original refusal and master key remained.");
}

// The approved cloned-drive choice blocks either side before opening or erasing an account.
#[test]
#[ignore = "requires two disposable mounted Btrfs volumes with the same metadata UUID"]
fn detected_btrfs_duplicate_blocks_both_volumes() {
    let fixture = Fixture::new();
    for variable in ["FLUUX_TEST_BTRFS_ORIGINAL", "FLUUX_TEST_BTRFS_DUPLICATE"] {
        let directory =
            PathBuf::from(std::env::var_os(variable).expect("set the disposable mount directory"));
        let path = directory.join(format!("fluux-e2ee-{}", uuid::Uuid::new_v4()));
        private_dir(&path).unwrap();
        let scratch = Scratch(path);
        let mut store = fixture.store(None);
        store.root = scratch.0.join("e2ee-store-v1");
        let rejected = |result: anyhow::Error| {
            assert!(
                result
                    .to_string()
                    .starts_with(super::DUPLICATE_BTRFS_PROFILE),
                "{result}"
            );
        };
        rejected(store.get(ALICE, NS, REFUSAL).unwrap_err());
        rejected(store.erase_account(ALICE, true).unwrap_err());
        std::fs::remove_dir(&store.root).unwrap();
        println!("{variable}: read and confirmed erase refused before opening the account");
    }
}
