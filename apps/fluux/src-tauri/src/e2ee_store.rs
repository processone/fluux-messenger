//! The account snapshot is the E2EE persistence commit boundary:
//! namespace membership, names and ciphertexts authenticate and change together.

#[cfg(not(target_os = "android"))]
use crate::credentials::SecretStore;
use aes_gcm::aead::{Aead, Generate, Payload};
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use precis_profiles::{precis_core::profile::PrecisFastInvocation, UsernameCaseMapped};
#[cfg(any(target_os = "linux", target_os = "windows", all(test, unix)))]
use sequoia_openpgp::fmt::hex;
use sha2::{Digest, Sha256};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub mod commands;
mod omemo_refusals;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod profile_lock;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub use profile_lock::ProfileLock;
// OpenPGP is a desktop feature: the Android and iPhone command lists never register its trust commands.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod openpgp_trust;
#[cfg(any(target_os = "linux", test))]
mod storage_mode;
#[cfg(target_os = "linux")]
pub use storage_mode::StorageModes;
#[cfg(all(test, not(target_os = "linux")))]
use storage_mode::StorageModes;

const VERSION: u8 = 1;
const UNRECOGNIZED_PROFILE: &str = "e2ee-store-unrecognized-profile";
const TAMPERED: &str = "e2ee-store-tampered";
#[cfg(any(target_os = "linux", test))]
const BTRFS_SUPER_MAGIC: u32 = 0x9123_683e;
type Records = BTreeMap<String, BTreeMap<String, String>>;

pub(super) trait MasterKeys: Send + Sync {
    fn read_key(&self, account: &str) -> Result<Option<String>, String>;
    fn write_key(&self, account: &str, key: &str) -> Result<(), String>;
    fn delete_key(&self, account: &str) -> Result<(), String>;
    #[cfg(any(target_os = "macos", test))]
    fn refused_access(&self, account: &str) -> Result<crate::keychain_refusal::RefusalState, String>;
    #[cfg(target_os = "macos")]
    fn retry_refused_access(&self, account: &str) -> Result<crate::keychain_refusal::RefusedRetry, String>;
    /// Whether keys this process already cached are still the latest; never asks the OS.
    fn verify_cached_current(&self) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(not(target_os = "android"))]
impl<T: SecretStore + Send + Sync> MasterKeys for T {
    fn read_key(&self, account: &str) -> Result<Option<String>, String> {
        self.get(account)
    }
    fn write_key(&self, account: &str, key: &str) -> Result<(), String> {
        self.set(account, key)
    }
    fn delete_key(&self, account: &str) -> Result<(), String> {
        self.delete(account)
    }
    #[cfg(any(target_os = "macos", test))]
    fn refused_access(&self, account: &str) -> Result<crate::keychain_refusal::RefusalState, String> {
        SecretStore::refused_access(self, account)
    }
    #[cfg(target_os = "macos")]
    fn retry_refused_access(&self, account: &str) -> Result<crate::keychain_refusal::RefusedRetry, String> {
        SecretStore::retry_refused_access(self, account)
    }
    fn verify_cached_current(&self) -> Result<(), String> {
        SecretStore::verify_cached_current(self)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot<T = Records> {
    version: u8,
    records: T,
    tag: String,
}

#[cfg_attr(test, derive(Clone))]
struct Store {
    root: PathBuf,
    secrets: std::sync::Arc<dyn MasterKeys>,
    // A provider that fails to answer may still hold the authoritative key.
    // Only positive absence allows fallback after an unsuccessful lookup.
    no_provider: Option<fn() -> bool>,
    #[cfg(any(target_os = "linux", test))]
    storage_modes: StorageModes,
}

struct Account {
    stem: PathBuf,
    marker: PathBuf,
    secret: String,
    #[cfg(any(target_os = "linux", test))]
    jid: String,
    _lock: File,
}

impl Account {
    // Stored beside the protocol directory. Its name must survive replacement
    // of that directory, unlike the credential identifier bound to its inode.
    fn mark_initialized(&self) -> Result<()> {
        if !self.marker.try_exists()? {
            atomic_write(&self.marker, b"1")?;
        }
        Ok(())
    }

    fn snapshot(&self) -> PathBuf {
        self.stem.with_extension("json")
    }

    fn pending_init(&self) -> PathBuf {
        self.stem.with_extension("init")
    }

    fn fallback(&self) -> PathBuf {
        self.stem.with_extension("key")
    }
}

impl Store {
    #[cfg(all(not(test), not(any(target_os = "ios", target_os = "android"))))]
    fn system(profile: PathBuf) -> Self {
        Self {
            root: profile.join("e2ee-store-v1"),
            secrets: std::sync::Arc::new(SystemSecrets),
            #[cfg(target_os = "linux")]
            no_provider: Some(no_linux_secret_service),
            #[cfg(not(target_os = "linux"))]
            no_provider: None,
            #[cfg(target_os = "linux")]
            storage_modes: StorageModes::default(),
        }
    }

    #[cfg(all(not(test), any(target_os = "ios", target_os = "android")))]
    fn mobile(profile: PathBuf, secrets: impl MasterKeys + 'static) -> Self {
        Self {
            root: profile.join("e2ee-store-v1"),
            secrets: std::sync::Arc::new(secrets),
            no_provider: None,
        }
    }

    fn account(&self, jid: &str) -> Result<Account> {
        let jid = canonical_account(jid)?;
        let opened = self.open_account(&jid);
        #[cfg(any(target_os = "linux", test))]
        if opened.is_err() {
            self.storage_modes.forget(&jid);
        }
        opened
    }

    fn open_account(&self, jid: &str) -> Result<Account> {
        let (root, profile) = scoped_profile(&self.root)?;
        let mut hash = Sha256::new();
        hash.update(profile.as_bytes());
        hash.update(b"\0");
        hash.update(jid.as_bytes());
        let id = store_hex(&hash.finalize());
        let digest = store_hex(&Sha256::digest(jid.as_bytes()));
        let stem = root.join(&digest);
        let mut marker = self.root.as_os_str().to_owned();
        marker.push(format!(".{digest}.initialized"));
        // All namespaces share the key and erase boundary. Keep this inode
        // even after erasure so old waiters cannot lock a different file.
        let lock = private_file()
            .read(true)
            .create(true)
            .truncate(false)
            .open(stem.with_extension("lock"))
            .context("Open sealed store lock")?;
        lock.lock().context("Lock sealed store account")?;
        Ok(Account {
            stem,
            marker: PathBuf::from(marker),
            secret: format!("e2ee-store-v1:{id}"),
            #[cfg(any(target_os = "linux", test))]
            jid: jid.to_owned(),
            _lock: lock,
        })
    }

    fn load(&self, account: &Account, create: bool) -> Result<Option<(Aes256Gcm, Records)>> {
        let loaded = self.load_guarded(account, create);
        #[cfg(any(target_os = "linux", test))]
        if !matches!(&loaded, Ok(Some(_))) {
            self.storage_modes.forget(&account.jid);
        }
        loaded
    }

    fn load_guarded(&self, account: &Account, create: bool) -> Result<Option<(Aes256Gcm, Records)>> {
        if account.marker.try_exists()? && !account.snapshot().try_exists()? {
            bail!("{TAMPERED}: missing-initialized-store");
        }
        let loaded = self.load_snapshot(account, create)?;
        // Adopt existing installations after a successful authenticated read.
        if loaded.as_ref().is_some_and(|(_, records)| !records.is_empty()) {
            account.mark_initialized()?;
        }
        Ok(loaded)
    }

    fn load_snapshot(&self, account: &Account, create: bool) -> Result<Option<(Aes256Gcm, Records)>> {
        let snapshot = read_optional(&account.snapshot())?;
        let fallback = if self.no_provider.is_some() {
            read_optional(&account.fallback())?
        } else {
            None
        };
        #[cfg(any(target_os = "linux", test))]
        let had_fallback = fallback.is_some();
        let (encoded, create_fallback) = match (self.secrets.read_key(&account.secret), fallback) {
            (Ok(Some(_)), Some(_)) => bail!("{TAMPERED}: conflicting master-key backings"),
            (Ok(Some(key)), None) => (Some(key.into_bytes()), false),
            (Ok(None), None) => (None, false),
            (Ok(None), Some(key)) if self.no_provider.is_some_and(|absent| absent()) => (Some(key), false),
            (Ok(None), Some(_)) => bail!("e2ee-keychain-unavailable: filesystem fallback requires no Secret Service provider"),
            (Err(_), key)
                if (key.is_some() || snapshot.is_none())
                    && self.no_provider.is_some_and(|absent| absent()) =>
            {
                (key, true)
            }
            (Err(error), _) => return Err(self.key_read_error(account, error)),
        };
        match (encoded, snapshot) {
            (Some(key), bytes) => {
                let initializing = bytes.is_none();
                let bytes = match bytes {
                    Some(bytes) => bytes,
                    None => read_optional(&account.pending_init())?
                        .with_context(|| format!("{TAMPERED}: account snapshot is missing"))?,
                };
                let raw = B64
                    .decode(key)
                    .map_err(|_| anyhow!("{TAMPERED}: invalid master key"))?;
                let cipher = Aes256Gcm::new_from_slice(&raw)
                    .map_err(|_| anyhow!("{TAMPERED}: invalid master key length"))?;
                let snapshot: Snapshot = serde_json::from_slice(&bytes)
                    .map_err(|_| anyhow!("{TAMPERED}: invalid snapshot"))?;
                if snapshot.version != VERSION || serde_json::to_vec(&snapshot)? != bytes {
                    bail!("{TAMPERED}: invalid snapshot encoding or version");
                }
                let aad = manifest_aad(account, &snapshot.records)?;
                if !open(&cipher, &aad, &snapshot.tag)?.is_empty()
                    || (initializing && !snapshot.records.is_empty())
                {
                    bail!("{TAMPERED}: invalid snapshot tag");
                }
                if initializing {
                    finish_init(account)?;
                }
                #[cfg(any(target_os = "linux", test))]
                self.storage_modes.confirm(account, had_fallback);
                Ok(Some((cipher, snapshot.records)))
            }
            (None, None) if create => {
                let key =
                    Key::<Aes256Gcm>::try_generate().map_err(|_| anyhow!("No OS randomness"))?;
                let cipher = Aes256Gcm::new(&key);
                let records = Records::new();
                // An interrupted first write can finish only from an authenticated
                // empty stage. Never use a regular snapshot as an initialization stage.
                let tag = seal(&cipher, &manifest_aad(account, &records)?, &[])?;
                atomic_write(
                    &account.pending_init(),
                    &serde_json::to_vec(&Snapshot {
                        version: VERSION,
                        records: &records,
                        tag,
                    })?,
                )?;
                let encoded = B64.encode(key);
                if create_fallback {
                    atomic_write(&account.fallback(), encoded.as_bytes())?;
                } else {
                    self.secrets
                        .write_key(&account.secret, &encoded)
                        .map_err(|error| self.key_read_error(account, error))?;
                }
                finish_init(account)?;
                #[cfg(any(target_os = "linux", test))]
                self.storage_modes.confirm(account, create_fallback);
                Ok(Some((cipher, records)))
            }
            (None, None) => Ok(None),
            (None, Some(_)) => {
                bail!("{TAMPERED}: missing master key; reopen Fluux before retrying")
            }
        }
    }

    fn key_read_error(&self, account: &Account, error: String) -> anyhow::Error {
        #[cfg(any(target_os = "macos", test))]
        if matches!(
            self.secrets.refused_access(&account.secret),
            Ok(crate::keychain_refusal::RefusalState::Held)
        ) {
            return anyhow!("e2ee-keychain-refused: access to protected items was refused");
        }
        let _ = account;
        anyhow!("e2ee-keychain-unavailable: {error}")
    }

    fn get(&self, jid: &str, namespace: &str, key: &str) -> Result<Option<Vec<u8>>> {
        validate_namespace(namespace)?;
        let account = self.account(jid)?;
        let stored = match self.load(&account, false)? {
            Some((cipher, records)) => records
                .get(namespace)
                .and_then(|values| values.get(key))
                .map(|value| open(&cipher, &record_aad(&account, namespace, key)?, value))
                .transpose()?,
            None => None,
        };
        self.recover_refusals(&account, namespace, key, stored)
    }

    fn put(&self, jid: &str, namespace: &str, key: String, value: &[u8]) -> Result<()> {
        validate_namespace(namespace)?;
        let account = self.account(jid)?;
        let (cipher, mut records) = self
            .load(&account, true)?
            .context("Missing initialized store")?;
        let sealed = seal(&cipher, &record_aad(&account, namespace, &key)?, value)?;
        let update = self.prepare_refusals(&account, namespace, &key, value)?;
        records
            .entry(namespace.into())
            .or_default()
            .insert(key, sealed);
        save(&account, &cipher, &records)?;
        if let Some(update) = update {
            update.write(self, &account)?;
        }
        Ok(())
    }

    fn delete(&self, jid: &str, namespace: &str, key: &str) -> Result<()> {
        validate_namespace(namespace)?;
        let account = self.account(jid)?;
        if let Some((cipher, mut records)) = self.load(&account, false)? {
            if let Some(values) = records.get_mut(namespace) {
                if values.remove(key).is_some() {
                    if values.is_empty() {
                        records.remove(namespace);
                    }
                    save(&account, &cipher, &records)?;
                }
            }
        }
        Ok(())
    }

    fn list(&self, jid: &str, namespace: &str, prefix: &str) -> Result<Vec<String>> {
        validate_namespace(namespace)?;
        let account = self.account(jid)?;
        let Some((cipher, records)) = self.load(&account, false)? else {
            return Ok(Vec::new());
        };
        self.backfill_refusals(&account, namespace, prefix, &cipher, &records)?;
        Ok(records
            .get(namespace)
            .into_iter()
            .flat_map(|values| values.keys())
            .filter(|name| name.starts_with(prefix))
            .cloned()
            .collect())
    }

    #[cfg(any(target_os = "ios", target_os = "android", test))]
    fn mobile_opt_in(&self, jid: &str) -> Result<bool> {
        let account = self.account(jid)?;
        let stored = read_optional(&account.stem.with_extension("omemo-opt-in"))?;
        match stored.as_deref() {
            Some(b"1") => Ok(true),
            Some(b"0") => Ok(false),
            None if !account.snapshot().try_exists()? && !account.pending_init().try_exists()? => Ok(false),
            _ => bail!("Invalid mobile OMEMO opt-in state"),
        }
    }

    #[cfg(any(target_os = "ios", target_os = "android", test))]
    fn set_mobile_opt_in(&self, jid: &str, enabled: bool) -> Result<()> {
        let account = self.account(jid)?;
        atomic_write(&account.stem.with_extension("omemo-opt-in"), if enabled { b"1" } else { b"0" })
    }

    fn erase_account(&self, jid: &str, confirmed: bool) -> Result<()> {
        if !confirmed {
            bail!("e2ee-store-erase-not-confirmed");
        }
        let account = self.account(jid)?;
        #[cfg(any(target_os = "linux", test))]
        self.storage_modes.forget(&account.jid);
        let fallback = self.no_provider.is_some() && account.fallback().try_exists()?;
        self.erase_files(&account)?;
        if let Err(error) = self.erase_refusals(&account) {
            if !fallback || !self.no_provider.is_some_and(|absent| absent()) {
                return Err(error);
            }
        }
        remove_optional(&account.marker)?;
        sync_dir(account.marker.parent().context("No sealed store parent")?)
    }

    fn erase_files(&self, account: &Account) -> Result<()> {
        // Keep evidence of the initialized account if key removal fails. A
        // retry can finish an interrupted erase without needing to decrypt it.
        if let Err(error) = self.secrets.delete_key(&account.secret) {
            let known_fallback = self.no_provider.is_some() && account.fallback().try_exists()?;
            if !known_fallback || !self.no_provider.is_some_and(|absent| absent()) {
                return Err(anyhow!(error));
            }
        }
        for path in [
            account.pending_init(),
            account.fallback(),
            account.snapshot(),
        ] {
            remove_optional(&temporary_path(&path))?;
            remove_optional(&path)?;
        }
        #[cfg(any(target_os = "ios", target_os = "android", test))]
        {
            let opt_in = account.stem.with_extension("omemo-opt-in");
            remove_optional(&temporary_path(&opt_in))?;
            remove_optional(&opt_in)?;
        }
        sync_dir(account.stem.parent().context("No sealed store directory")?)
    }
}

#[cfg(target_os = "ios")]
fn exclude_from_ios_backup(root: &Path) -> Result<()> {
    use core_foundation::{
        base::TCFType,
        boolean::CFBoolean,
        string::CFStringRef,
        url::{CFURLSetResourcePropertyForKey, CFURL},
    };
    // The Rust binding gates this constant on a macOS feature, but iOS exports it too.
    unsafe extern "C" {
        static kCFURLIsExcludedFromBackupKey: CFStringRef;
    }
    let url = CFURL::from_path(root, true).context("No URL for the iOS sealed store")?;
    // A backup cannot carry the device-only Keychain key. Keep the profile, snapshots,
    // and opt-in marker out of backups together, before writing any account data.
    let excluded = unsafe {
        CFURLSetResourcePropertyForKey(
            url.as_concrete_TypeRef(),
            kCFURLIsExcludedFromBackupKey,
            CFBoolean::true_value().as_CFTypeRef(),
            std::ptr::null_mut(),
        )
    };
    anyhow::ensure!(
        excluded != 0,
        "Could not exclude the iOS sealed store from backups"
    );
    Ok(())
}

fn private_dir(path: &Path) -> Result<()> {
    let mut dir = fs::DirBuilder::new();
    dir.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(path).context("Create sealed store directory")
}

fn scoped_profile(root: &Path) -> Result<(PathBuf, String)> {
    private_dir(root)?;
    #[cfg(target_os = "ios")]
    exclude_from_ios_backup(root)?;
    // A rename keeps the directory's file identity; a copy has a different
    // one even if it includes every byte of the original profile directory.
    let identity = profile_file_identity(root)?;
    for entry in fs::read_dir(root).context("Inspect sealed store profile")? {
        let entry = entry?;
        if entry.file_name() == std::ffi::OsStr::new(&identity) {
            continue;
        }
        if !entry.file_type()?.is_dir() {
            bail!("{UNRECOGNIZED_PROFILE}: sealed data does not belong to this profile");
        }
        for file in fs::read_dir(entry.path())? {
            // Erasure retains lock files so waiters cannot lock a new inode.
            let file = file?;
            if !file.file_type()?.is_file()
                || file.path().extension() != Some(std::ffi::OsStr::new("lock"))
            {
                bail!("{UNRECOGNIZED_PROFILE}: sealed data does not belong to this profile");
            }
        }
    }
    let root = root.join(&identity);
    private_dir(&root)?;
    Ok((root, identity))
}

#[cfg(target_os = "android")]
fn profile_file_identity(_root: &Path) -> Result<String> {
    // Android supplies a non-backed-up app directory and a wrapping key that cannot leave the install.
    Ok("android-install".into())
}

#[cfg(all(unix, not(target_os = "android")))]
fn profile_file_identity(root: &Path) -> Result<String> {
    let directory = File::open(root)?;
    let inode = unix_profile_inode(&directory)?;
    #[cfg(target_os = "linux")]
    {
        let stat = rustix::fs::fstatfs(&directory).context("Identify sealed store filesystem")?;
        if stat.f_type as u32 == BTRFS_SUPER_MAGIC {
            let ids = btrfs_profile_ids(&directory)?;
            return ids.authorized_locator(&inode, Path::new("/sys/fs/btrfs"));
        }
    }
    Ok(inode)
}

#[cfg(all(unix, not(target_os = "android")))]
fn unix_profile_inode(directory: &File) -> Result<String> {
    use std::{os::unix::fs::MetadataExt, time::UNIX_EPOCH};
    let metadata = directory.metadata()?;
    // Device numbers can change across reboots. Birth time and inode together
    // distinguish a copied directory without relying on its current path.
    let birth = metadata
        .created()
        .context("Sealed storage requires a filesystem with directory creation times")?
        .duration_since(UNIX_EPOCH)?;
    Ok(format!(
        "profile-{:x}-{:x}-{:x}",
        metadata.ino(),
        birth.as_secs(),
        birth.subsec_nanos()
    ))
}

#[cfg(any(target_os = "linux", all(test, unix)))]
struct BtrfsProfileIds {
    mount: [u8; 16],
    metadata: [u8; 16],
    subvolume: u64,
}

#[cfg(any(target_os = "linux", all(test, unix)))]
impl BtrfsProfileIds {
    fn authorized_locator(&self, inode: &str, mounts: &Path) -> Result<String> {
        reject_duplicate_btrfs_mount(mounts, self.mount, self.metadata)?;
        Ok(self.locator(inode))
    }

    fn locator(&self, inode: &str) -> String {
        format!(
            "{inode}-btrfs-{}-{:x}",
            hex::encode(self.metadata),
            self.subvolume
        )
    }
}

#[cfg(target_os = "linux")]
fn btrfs_profile_ids(directory: &File) -> Result<BtrfsProfileIds> {
    use rustix::ioctl::{ioctl, opcode, Opcode, Updater};

    #[repr(C)]
    struct FsInfo {
        max_id: u64,
        num_devices: u64,
        mount_fsid: [u8; 16],
        geometry_and_checksum: [u8; 16],
        flags: u64,
        generation: u64,
        metadata_uuid: [u8; 16],
        reserved: [u8; 944],
    }

    #[repr(C)]
    struct InoLookup {
        treeid: u64,
        objectid: u64,
        name: [u8; 4080],
    }

    const MAGIC: u8 = 0x94;
    const FS_INFO: Opcode = opcode::read::<FsInfo>(MAGIC, 31);
    const INO_LOOKUP: Opcode = opcode::read_write::<InoLookup>(MAGIC, 18);
    const FIRST_FREE_OBJECTID: u64 = 256;
    const METADATA_UUID: u64 = 1 << 2;
    let mut fs = FsInfo {
        max_id: 0,
        num_devices: 0,
        mount_fsid: [0; 16],
        geometry_and_checksum: [0; 16],
        flags: METADATA_UUID,
        generation: 0,
        metadata_uuid: [0; 16],
        reserved: [0; 944],
    };
    let mut subvolume = InoLookup {
        treeid: 0,
        objectid: FIRST_FREE_OBJECTID,
        name: [0; 4080],
    };
    // These UAPI buffers have the kernel's 1 KiB and 4 KiB layouts. Looking
    // up object 256 with tree ID zero returns the directory's containing
    // subvolume without privileges. The statfs ID may include a mount device.
    unsafe {
        ioctl(directory, Updater::<FS_INFO, _>::new(&mut fs))
            .context("Read Btrfs metadata UUID")?;
        ioctl(directory, Updater::<INO_LOOKUP, _>::new(&mut subvolume))
            .context("Read Btrfs subvolume ID")?;
    }
    // Mounting a duplicate filesystem can change mount_fsid even without
    // changes to the on-disk metadata. Never use it as a fallback.
    if fs.flags & METADATA_UUID == 0 || fs.metadata_uuid == [0; 16] || subvolume.treeid == 0 {
        bail!("Incomplete Btrfs profile identity");
    }
    Ok(BtrfsProfileIds {
        mount: fs.mount_fsid,
        metadata: fs.metadata_uuid,
        subvolume: subvolume.treeid,
    })
}

#[cfg(any(target_os = "linux", all(test, unix)))]
const DUPLICATE_BTRFS_PROFILE: &str = "e2ee-store-duplicate-btrfs-profile";

#[cfg(any(target_os = "linux", all(test, unix)))]
fn reject_duplicate_btrfs_mount(mounts: &Path, mount: [u8; 16], metadata: [u8; 16]) -> Result<()> {
    let mount = uuid::Uuid::from_bytes(mount);
    let metadata = uuid::Uuid::from_bytes(metadata);
    let current = mounts.join(mount.to_string());
    let duplicate =
        || anyhow!("{DUPLICATE_BTRFS_PROFILE}: multiple Btrfs volumes identify this sealed store");

    // A temporary mount UUID marks a duplicate, even if its sibling was
    // unmounted after the kernel assigned it. Older kernels omit this field.
    if read_optional(&current.join("temp_fsid"))?.is_some_and(|flag| flag.starts_with(b"1")) {
        return Err(duplicate());
    }
    let mount_metadata = |path: &Path| -> Result<Option<uuid::Uuid>> {
        read_optional(&path.join("metadata_uuid"))?
            .map(|bytes| {
                uuid::Uuid::try_parse_ascii(bytes.trim_ascii())
                    .context("Invalid Btrfs mount metadata UUID")
            })
            .transpose()
    };
    if mount_metadata(&current)? != Some(metadata) {
        bail!("e2ee-store-btrfs-mount-unavailable: cannot verify the Btrfs mount");
    }
    for entry in fs::read_dir(mounts).context("Inspect mounted Btrfs volumes")? {
        let entry = entry?;
        let Some(other) = entry
            .file_name()
            .to_str()
            .and_then(|name| uuid::Uuid::parse_str(name).ok())
        else {
            continue;
        };
        if other != mount && mount_metadata(&entry.path())? == Some(metadata) {
            return Err(duplicate());
        }
    }
    Ok(())
}

#[cfg(windows)]
fn profile_file_identity(root: &Path) -> Result<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileIdInfo, GetFileInformationByHandleEx, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO,
        },
    };
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(root)?;
    let mut info = FILE_ID_INFO::default();
    // Windows fills the file-ID structure for this live directory handle.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )?;
    }
    let birth = file
        .metadata()?
        .created()?
        .duration_since(std::time::UNIX_EPOCH)?;
    Ok(format!(
        "profile-{:x}-{}-{:x}-{:x}",
        info.VolumeSerialNumber,
        hex::encode(info.FileId.Identifier),
        birth.as_secs(),
        birth.subsec_nanos()
    ))
}

fn store_hex(bytes: &[u8]) -> String {
    // Profile bindings used Sequoia's uppercase hex; keep existing snapshots and slots addressable.
    bytes.iter().map(|byte| format!("{byte:02X}")).collect()
}

fn canonical_account(jid: &str) -> Result<String> {
    let (local, domain) = jid.split_once('@').context("Expected a bare account JID")?;
    if jid.len() > 3071 || jid.contains('/') || domain.contains('@') {
        bail!("Expected a bare account JID");
    }
    let local =
        UsernameCaseMapped::enforce(local).map_err(|_| anyhow!("Invalid account localpart"))?;
    // XMPP excludes additional ASCII characters after PRECIS width mapping.
    if local.len() > 1023 || local.contains(['"', '&', '\'', '/', ':', '<', '>', '@']) {
        bail!("Invalid account localpart");
    }
    let ascii = idna::domain_to_ascii(domain).map_err(|_| anyhow!("Invalid account domain"))?;
    let domain = ascii.strip_suffix('.').unwrap_or(&ascii);
    if domain.is_empty()
        || domain.len() > 1023
        || domain
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '@' | '/'))
    {
        bail!("Invalid account domain");
    }
    Ok(format!("{local}@{}", domain.to_ascii_lowercase()))
}

fn validate_namespace(namespace: &str) -> Result<()> {
    if !(1..=64).contains(&namespace.len())
        || !namespace
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        bail!("Invalid sealed store namespace");
    }
    Ok(())
}

fn manifest_aad(account: &Account, records: &Records) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        VERSION,
        "manifest",
        &account.secret,
        records,
    ))?)
}

fn record_aad(account: &Account, namespace: &str, key: &str) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        VERSION,
        "record",
        &account.secret,
        namespace,
        key,
    ))?)
}

fn seal(cipher: &Aes256Gcm, aad: &[u8], msg: &[u8]) -> Result<String> {
    let nonce = Nonce::try_generate().map_err(|_| anyhow!("No OS randomness"))?;
    let encrypted = cipher
        .encrypt(&nonce, Payload { msg, aad })
        .map_err(|_| anyhow!("Seal failed"))?;
    let mut bytes = nonce.to_vec();
    bytes.extend(encrypted);
    Ok(B64.encode(bytes))
}

fn open(cipher: &Aes256Gcm, aad: &[u8], sealed: &str) -> Result<Vec<u8>> {
    let bytes = B64
        .decode(sealed)
        .map_err(|_| anyhow!("{TAMPERED}: invalid ciphertext"))?;
    let (nonce, msg) = bytes
        .split_at_checked(12)
        .context("e2ee-store-tampered: truncated ciphertext")?;
    cipher
        .decrypt(
            &Nonce::try_from(nonce).map_err(|_| anyhow!("{TAMPERED}: invalid nonce"))?,
            Payload { msg, aad },
        )
        .map_err(|_| anyhow!("{TAMPERED}: authentication failed"))
}

fn finish_init(account: &Account) -> Result<()> {
    let path = account.snapshot();
    fs::rename(account.pending_init(), &path).context("Publish initial sealed store")?;
    sync_dir(path.parent().context("No sealed store directory")?)
}

fn save(account: &Account, cipher: &Aes256Gcm, records: &Records) -> Result<()> {
    let tag = seal(cipher, &manifest_aad(account, records)?, &[])?;
    let bytes = serde_json::to_vec(&Snapshot {
        version: VERSION,
        records,
        tag,
    })?;
    account.mark_initialized()?;
    atomic_write(&account.snapshot(), &bytes)
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("Read sealed store file"),
    }
}

fn remove_optional(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("Remove sealed store file"),
    }
}

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".tmp");
    PathBuf::from(name)
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    let temporary = temporary_path(path);
    remove_optional(&temporary)?;
    let result = (|| {
        let mut file = private_file().create_new(true).open(&temporary)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        #[cfg(all(test, target_os = "macos"))]
        tests::interrupt_rotation_write();
        fs::rename(&temporary, path)?;
        sync_dir(path.parent().context("No sealed store directory")?)
    })();
    if result.is_err() {
        let _ = remove_optional(&temporary);
    }
    result.context("Commit sealed store file")
}

fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    let _ = dir;
    Ok(())
}

#[cfg(all(not(test), not(any(target_os = "ios", target_os = "android"))))]
struct SystemSecrets;

#[cfg(all(not(test), target_os = "macos"))]
impl SecretStore for SystemSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        crate::macos_secrets::secrets().get_bundled_slot(account)
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        crate::macos_secrets::secrets().set_bundled_slot(account, secret)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        crate::macos_secrets::secrets().erase_bundled_slot(account)
    }
    fn refused_access(
        &self,
        _account: &str,
    ) -> Result<crate::keychain_refusal::RefusalState, String> {
        crate::macos_secrets::secrets().bundled_refusal()
    }
    fn retry_refused_access(
        &self,
        _account: &str,
    ) -> Result<crate::keychain_refusal::RefusedRetry, String> {
        crate::macos_secrets::secrets().retry_bundled_refusal()
    }
    fn verify_cached_current(&self) -> Result<(), String> {
        crate::macos_secrets::secrets().verify_cached_bundle()
    }
}

#[cfg(all(not(test), not(any(target_os = "macos", target_os = "ios", target_os = "android"))))]
fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.processone.fluux", account).map_err(|error| error.to_string())
}

#[cfg(all(not(test), not(any(target_os = "macos", target_os = "ios", target_os = "android"))))]
impl SecretStore for SystemSecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match entry(account)?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        entry(account)?
            .set_password(secret)
            .map_err(|error| error.to_string())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(all(not(test), target_os = "linux"))]
fn no_linux_secret_service() -> bool {
    secret_service_absent(zbus::blocking::Connection::session())
}

#[cfg(target_os = "linux")]
const SECRET_SERVICE: &str = "org.freedesktop.secrets";

#[cfg(target_os = "linux")]
fn secret_service_absent(connection: zbus::Result<zbus::blocking::Connection>) -> bool {
    use zbus::{blocking::fdo::DBusProxy, names::BusName};
    let probe = || -> zbus::Result<bool> {
        let connection = connection?;
        let bus = DBusProxy::new(&connection)?;
        Ok(
            !bus.name_has_owner(BusName::from_static_str(SECRET_SERVICE)?)?
                && !bus
                    .list_activatable_names()?
                    .iter()
                    .any(|name| name.as_str() == SECRET_SERVICE),
        )
    };
    probe().unwrap_or(false)
}

#[cfg(test)]
pub(crate) mod tests;
