use std::{collections::HashSet, path::Path, process::Command};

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

fn watch_file_refs() {
    let mut name = "HEAD".to_owned();
    let mut seen = HashSet::new();
    // Recursive symbolic-ref skips aliases, which can move without touching
    // either HEAD or the previously resolved branch.
    while seen.insert(name.clone()) {
        let Some(reference) = git(&["rev-parse", "--git-path", &name]) else {
            break;
        };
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
        let Some(target) = git(&["symbolic-ref", "--quiet", "--no-recurse", &name]) else {
            break;
        };
        name = target;
    }
}

fn watch_metadata() {
    // In a linked worktree, HEAD is private but branch refs are usually shared.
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
    } else {
        watch_file_refs();
    }
}

pub fn emit(track_changes: bool) {
    if track_changes {
        watch_metadata();
    }
    let hash = git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=GIT_HASH={hash}");
}
