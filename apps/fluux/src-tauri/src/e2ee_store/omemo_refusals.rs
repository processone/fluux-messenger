//! Negative decisions only. The keychain slot survives replacement of the
//! profile at the same path. It must never authorize a device, restore an
//! identity, or bypass authentication of an existing sealed store.

use super::*;
use serde_json::{json, Value};
use std::collections::BTreeSet;

const PREFIX: &str = "e2ee/omemo:2\0device-trust/2/";
const MOBILE: bool = cfg!(any(target_os = "ios", target_os = "android"));

type Fingerprints = BTreeSet<String>;

pub(super) struct Refusals {
    slot: String,
    owners: BTreeMap<String, Fingerprints>,
}

fn digest(bytes: &[u8]) -> Result<String> {
    Ok(store_hex(&Sha256::digest(bytes)))
}

fn slot(account: &Account) -> Result<String> {
    // The marker name contains the canonical account digest. Its parent
    // exists even before the first snapshot is written.
    let parent = account.marker.parent().context("Missing profile path")?;
    let path = parent.canonicalize()?.join(
        account
            .marker
            .file_name()
            .context("Missing account marker name")?,
    );
    Ok(format!(
        "omemo-refusals-v1:{}",
        digest(path.as_os_str().as_encoded_bytes())?
    ))
}

fn fingerprint(fp: &str) -> bool {
    fp.len() == 64
        && fp
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn row(bytes: &[u8]) -> Result<Value> {
    let value: Value = serde_json::from_slice(bytes).context("Invalid OMEMO trust record")?;
    if !value["keys"].is_object() {
        bail!("{TAMPERED}: invalid OMEMO trust record");
    }
    Ok(value)
}

fn refused(value: &Value) -> Result<Fingerprints> {
    let mut result = Fingerprints::new();
    for (fp, record) in value["keys"].as_object().context("Missing OMEMO keys")? {
        if record["decision"] == "untrusted" {
            if !fingerprint(fp) {
                bail!("Invalid refused OMEMO fingerprint");
            }
            result.insert(fp.clone());
        }
    }
    Ok(result)
}

impl Refusals {
    pub(super) fn write(&self, store: &Store, account: &Account) -> Result<()> {
        let result = if self.owners.is_empty() {
            store.secrets.delete_key(&self.slot)
        } else {
            store
                .secrets
                .write_key(&self.slot, &serde_json::to_string(&self.owners)?)
        };
        result.map_err(|e| store.key_read_error(account, e))
    }
}

impl Store {
    fn refusals(
        &self,
        account: &Account,
        namespace: &str,
        key: &str,
    ) -> Result<Option<(Refusals, String)>> {
        // Android and iPhone master-key stores hold one sealed-store key per
        // account, not other keychain slots, so only desktop keeps this copy.
        if MOBILE || namespace != "omemo" || !key.starts_with(PREFIX) {
            return Ok(None);
        }
        let slot = slot(account)?;
        let owners: BTreeMap<String, Fingerprints> = match self.secrets.read_key(&slot) {
            Ok(Some(raw)) => serde_json::from_str(&raw)
                .map_err(|_| anyhow!("{TAMPERED}: invalid OMEMO refusals"))?,
            Ok(None) => BTreeMap::new(),
            Err(_) if self.no_provider.is_some_and(|absent| absent()) => return Ok(None),
            Err(error) => return Err(self.key_read_error(account, error)),
        };
        if owners.iter().any(|(id, keys)| {
            id.len() != 64
                || !id.bytes().all(|b| b.is_ascii_hexdigit())
                || keys.iter().any(|fp| !fingerprint(fp))
        }) {
            bail!("{TAMPERED}: invalid OMEMO refusals");
        }
        Ok(Some((Refusals { slot, owners }, digest(key.as_bytes())?)))
    }

    // The plugin enumerates owners once at startup. Import all pre-upgrade
    // refusals in one keychain write, including contacts never opened again.
    pub(super) fn backfill_refusals(
        &self,
        account: &Account,
        namespace: &str,
        prefix: &str,
        cipher: &Aes256Gcm,
        records: &Records,
    ) -> Result<()> {
        if prefix != PREFIX {
            return Ok(());
        }
        let Some((mut backup, _)) = self.refusals(account, namespace, prefix)? else {
            return Ok(());
        };
        let mut changed = false;
        for (key, sealed) in records.get(namespace).into_iter().flatten() {
            if !key.starts_with(PREFIX) {
                continue;
            }
            let bytes = open(cipher, &record_aad(account, namespace, key)?, sealed)?;
            let local = refused(&row(&bytes)?)?;
            if !local.is_empty() {
                let keys = backup.owners.entry(digest(key.as_bytes())?).or_default();
                if !local.is_subset(keys) {
                    keys.extend(local);
                    changed = true;
                }
            }
        }
        if changed {
            backup.write(self, account)?;
        }
        Ok(())
    }

    pub(super) fn recover_refusals(
        &self,
        account: &Account,
        namespace: &str,
        key: &str,
        stored: Option<Vec<u8>>,
    ) -> Result<Option<Vec<u8>>> {
        let Some((mut backup, owner)) = self.refusals(account, namespace, key)? else {
            return Ok(stored);
        };
        if stored.is_none() && !backup.owners.contains_key(&owner) {
            return Ok(None);
        }
        let mut value = match &stored {
            Some(data) => row(data)?,
            None => json!({"ids":[], "devices":{}, "keys":{}}),
        };
        // Backfill decisions written by builds predating this slot.
        let local = refused(&value)?;
        let keys = backup.owners.entry(owner).or_default();
        let mut changed = false;
        for fp in keys.difference(&local) {
            value["keys"][fp] = json!({"decision":"untrusted", "by":"user"});
            changed = true;
        }
        if !local.is_subset(keys) {
            keys.extend(local);
            backup.write(self, account)?;
        }
        if changed {
            Ok(Some(serde_json::to_vec(&value)?))
        } else {
            Ok(stored)
        }
    }

    // Under the sealed account lock, add refusals before committing the
    // snapshot and lift them afterwards. An interruption can only leave
    // extra refusals. An omitted fingerprint is not an explicit approval.
    pub(super) fn prepare_refusals(
        &self,
        account: &Account,
        namespace: &str,
        key: &str,
        bytes: &[u8],
    ) -> Result<Option<Refusals>> {
        let Some((mut backup, owner)) = self.refusals(account, namespace, key)? else {
            return Ok(None);
        };
        let value = row(bytes)?;
        let additions = refused(&value)?;
        let keys = backup.owners.entry(owner.clone()).or_default();
        if !additions.is_subset(keys) {
            keys.extend(additions);
            backup.write(self, account)?;
        }
        let keys = backup
            .owners
            .get_mut(&owner)
            .context("Missing OMEMO owner")?;
        let before = keys.len();
        keys.retain(|fp| {
            let record = &value["keys"][fp];
            record["by"] != "user"
                || !matches!(record["decision"].as_str(), Some("verified" | "tofu"))
        });
        if before == keys.len() {
            return Ok(None);
        }
        if keys.is_empty() {
            backup.owners.remove(&owner);
        }
        Ok(Some(backup))
    }

    pub(super) fn erase_refusals(&self, account: &Account) -> Result<()> {
        if MOBILE {
            return Ok(());
        }
        self.secrets
            .delete_key(&slot(account)?)
            .map_err(|e| self.key_read_error(account, e))
    }
}
