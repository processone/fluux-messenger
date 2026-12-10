use std::{path::Path, process::Command};

fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8(output.stdout).ok()?;
    let value = value.trim_end_matches(['\r', '\n']);
    (!value.is_empty()).then(|| value.to_owned())
}

fn watch(path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
}

pub fn emit() {
    // In a linked worktree, HEAD is private but branch refs are usually shared.
    if let Some(head) = git(&["rev-parse", "--git-path", "HEAD"]) {
        watch(Path::new(&head));
    }
    if let Some(tables) = git(&["rev-parse", "--git-path", "reftable/tables.list"])
        .filter(|path| Path::new(path).is_file())
    {
        watch(Path::new(&tables));
        if let Some(common_dir) = git(&["rev-parse", "--git-common-dir"]) {
            let shared = Path::new(&common_dir).join("reftable/tables.list");
            if shared.is_file() && shared != Path::new(&tables) {
                watch(&shared);
            }
        }
    } else if let Some(reference) = git(&["symbolic-ref", "--quiet", "HEAD"])
        .and_then(|name| git(&["rev-parse", "--git-path", &name]))
    {
        let reference = Path::new(&reference);
        // A missing file leaves Cargo permanently dirty. Watch the containing
        // directory until a packed or unborn branch gets a loose ref again.
        if let Some(existing) = reference.ancestors().find(|path| path.exists()) {
            watch(existing);
        }
        if !reference.is_file() {
            if let Some(packed) = git(&["rev-parse", "--git-path", "packed-refs"])
                .filter(|path| Path::new(path).is_file())
            {
                watch(Path::new(&packed));
            }
        }
    }

    let hash = git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=GIT_HASH={hash}");
}
