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

struct DuplicateMount {
    controller: PathBuf,
    active: bool,
}

impl DuplicateMount {
    fn call(&self, action: &str) -> std::io::Result<std::process::ExitStatus> {
        Command::new(&self.controller).arg(action).status()
    }
}

impl Drop for DuplicateMount {
    fn drop(&mut self) {
        if self.active {
            let _ = self.call("detach");
        }
    }
}

// The approved cloned-drive choice protects a populated store even when both mounts have the same durable locator.
#[test]
#[ignore = "requires dedicated disposable Btrfs mounts and an attach/detach controller"]
fn detected_btrfs_duplicate_blocks_both_volumes() {
    use super::{btrfs_profile_ids, unix_profile_inode, DUPLICATE_BTRFS_PROFILE};
    use std::fs::{self, File};

    let mount =
        |var| PathBuf::from(std::env::var_os(var).expect("set the disposable mount directory"));
    let original = mount("FLUUX_TEST_BTRFS_ORIGINAL");
    let duplicate = mount("FLUUX_TEST_BTRFS_DUPLICATE");
    assert_ne!(
        original.canonicalize().unwrap(),
        duplicate.canonicalize().unwrap()
    );
    let mut controller = DuplicateMount {
        controller: mount("FLUUX_TEST_BTRFS_CONTROL"),
        active: false,
    };
    let relative_root = PathBuf::from(format!("fluux-e2ee-{}", uuid::Uuid::new_v4()));
    let fixture = Fixture::new();
    let mut store = fixture.store(None);
    store.root = original.join(&relative_root);
    store.put(ALICE, NS, REFUSAL.into(), DECISION).unwrap();
    let account = store.account(ALICE).unwrap();
    let snapshot = account
        .snapshot()
        .strip_prefix(&store.root)
        .unwrap()
        .to_path_buf();
    drop(account);
    let saved = fs::read(store.root.join(&snapshot)).unwrap();
    let keys = fixture.secrets.0.lock().unwrap().values.clone();
    assert_eq!(keys.len(), 1);

    let inspect = |path: &std::path::Path| {
        let dir = File::open(path).unwrap();
        let ids = btrfs_profile_ids(&dir).unwrap();
        let locator = ids.locator(&unix_profile_inode(&dir).unwrap());
        let stat = rustix::fs::fstatfs(&dir).unwrap();
        // Linux fsid_t contains two 32-bit words. Its value is evidence only.
        let statfs_id = unsafe { std::mem::transmute::<_, [u32; 2]>(stat.f_fsid) };
        (ids.mount, statfs_id, locator)
    };
    let (mount_before, statfs_before, locator_before) = inspect(&store.root);
    controller.active = true;
    assert!(controller.call("attach").unwrap().success());
    let mut copy = fixture.store(None);
    copy.root = duplicate.join(&relative_root);
    let (mount_duplicate, statfs_duplicate, locator_duplicate) = inspect(&copy.root);
    assert_ne!(
        mount_before, mount_duplicate,
        "fixture did not change the ioctl mount UUID"
    );
    assert_ne!(
        statfs_before, statfs_duplicate,
        "fixture did not change the statfs ID"
    );
    assert_eq!(locator_before, locator_duplicate);
    for mounted in [&store, &copy] {
        for error in [
            mounted.get(ALICE, NS, REFUSAL).unwrap_err(),
            mounted.erase_account(ALICE, true).unwrap_err(),
        ] {
            assert!(
                error.to_string().starts_with(DUPLICATE_BTRFS_PROFILE),
                "{error}"
            );
        }
        assert!(fs::read(mounted.root.join(&snapshot)).unwrap() == saved);
    }
    assert!(fixture.secrets.0.lock().unwrap().values == keys);
    assert!(controller.call("detach").unwrap().success());
    controller.active = false;
    assert_eq!(
        store.get(ALICE, NS, REFUSAL).unwrap().as_deref(),
        Some(DECISION)
    );
    assert!(fixture.secrets.0.lock().unwrap().values == keys);
    store.erase_account(ALICE, true).unwrap();
    fs::remove_dir_all(&store.root).unwrap();
    println!("Both transient IDs changed without changing the locator; both erases were refused and the original reopened with the same key.");
}
