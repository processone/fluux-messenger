//! OpenPGP has its own profile key and lifetime. Erasing an OMEMO device
//! must never remove OpenPGP refusals or pending verification updates.
use super::*;

const NS: &str = "openpgp";
const KEY: &str = "trust-v1";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrustSnapshot {
    pub(super) revision: u64,
    pub(super) entries: BTreeMap<String, String>,
}

fn read(account: &Account, cipher: &Aes256Gcm, records: &Records) -> Result<Option<TrustSnapshot>> {
    let Some(value) = records.get(NS).and_then(|values| values.get(KEY)) else {
        if records.is_empty() {
            // A confirmed reset must never reimport a leftover WebKit copy.
            if read_optional(&account.marker)?.as_deref() == Some(b"reset") {
                return Ok(Some(TrustSnapshot { revision: 0, entries: BTreeMap::new() }));
            }
            return Ok(None);
        }
        bail!("Invalid OpenPGP trust store");
    };
    let bytes = open(cipher, &record_aad(account, NS, KEY)?, value)?;
    Ok(Some(serde_json::from_slice(&bytes)?))
}

impl Store {
    fn trust_store(&self) -> Self {
        Self {
            root: self.root.with_file_name("openpgp-trust-v1"),
            secrets: self.secrets.clone(),
            no_provider: self.no_provider,
            #[cfg(any(target_os = "linux", test))]
            storage_modes: StorageModes::default(),
        }
    }

    pub(super) fn reset_missing_trust(&self, jid: &str, confirmed: bool) -> Result<()> {
        if !confirmed {
            bail!("e2ee-store-reset-not-confirmed");
        }
        let store = self.trust_store();
        let account = store.account(jid)?;
        // Recheck under the account lock in case the original was restored
        // while the confirmation was open. Never touch the OpenPGP private key.
        if !account.marker.try_exists()? || account.snapshot().try_exists()? {
            bail!("e2ee-store-reset-not-applicable");
        }
        store.erase_files(&account)?;
        atomic_write(&account.marker, b"reset")?;
        store.load_snapshot(&account, true)?.context("Initialize OpenPGP trust store")?;
        Ok(())
    }

    pub(super) fn read_trust(&self, jid: &str) -> Result<Option<TrustSnapshot>> {
        let store = self.trust_store();
        let account = store.account(jid)?;
        let Some((cipher, records)) = store.load(&account, false)? else {
            return Ok(None);
        };
        read(&account, &cipher, &records)
    }

    pub(super) fn commit_trust(
        &self,
        jid: &str,
        expected: u64,
        entries: BTreeMap<String, String>,
    ) -> Result<u64> {
        for (key, value) in &entries {
            if !matches!(
                key.as_str(),
                "trust-records"
                    | "trust-seal"
                    | "trust-seal-next"
                    | "trust-seal-written"
                    | "legacy-seal-check"
                    | "deferred-holds"
            ) || value.len() > 32 * 1024 * 1024
                || B64.decode(value).is_err()
            {
                bail!("Invalid OpenPGP trust entry");
            }
        }
        let store = self.trust_store();
        // Hold the account lock from the revision check through the durable rename.
        let account = store.account(jid)?;
        let (cipher, mut records) = store
            .load(&account, expected == 0)?
            .context("Missing OpenPGP trust store")?;
        let revision = read(&account, &cipher, &records)?.map_or(0, |s| s.revision);
        if revision != expected {
            bail!("Stale OpenPGP trust revision");
        }
        let revision = revision
            .checked_add(1)
            .context("OpenPGP trust revision overflow")?;
        let bytes = serde_json::to_vec(&TrustSnapshot { revision, entries })?;
        let value = seal(&cipher, &record_aad(&account, NS, KEY)?, &bytes)?;
        records
            .entry(NS.into())
            .or_default()
            .insert(KEY.into(), value);
        save(&account, &cipher, &records)?;
        Ok(revision)
    }
}
