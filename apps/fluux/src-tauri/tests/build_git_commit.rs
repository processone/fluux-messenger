use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
};

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        loop {
            let path = std::env::temp_dir().join(format!(
                "fluux-build-commit-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&path) {
                Ok(()) => return Self(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("create test directory: {error}"),
            }
        }
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(command: &mut Command) -> String {
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{command:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

struct BuildFixture {
    scratch: Scratch,
    repo: PathBuf,
}

impl BuildFixture {
    fn new() -> Self {
        let scratch = Scratch::new();
        let repo = scratch.0.join("checkout");
        fs::create_dir_all(repo.join("native/src")).unwrap();
        let fixture = Self { scratch, repo };
        fixture.git(&fixture.repo, &["init", "-b", "main"]);
        let native = fixture.repo.join("native");
        for (path, contents) in [
            (
                "Cargo.toml",
                "[package]\nname = \"commit-probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
            ),
            (
                "build.rs",
                r#"mod build_git_commit;
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    build_git_commit::emit();
}
"#,
            ),
            (
                "src/main.rs",
                "fn main() { println!(\"{}\", env!(\"GIT_HASH\")); }\n",
            ),
            (
                "build_git_commit.rs",
                include_str!("../build_git_commit.rs"),
            ),
        ] {
            fs::write(native.join(path), contents).unwrap();
        }
        fixture.git(&fixture.repo, &["add", "native"]);
        fixture.commit(&fixture.repo, "Initial build inputs");
        fixture
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("GIT_") {
                command.env_remove(name);
            }
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.scratch.0.join("gitconfig"));
        command
    }

    fn git(&self, checkout: &Path, args: &[&str]) -> String {
        run(self
            .command("git")
            .current_dir(checkout)
            .args([
                "-c",
                "user.name=Build Fixture",
                "-c",
                "user.email=build@example.invalid",
            ])
            .args(args))
    }

    fn commit(&self, checkout: &Path, message: &str) {
        self.git(checkout, &["commit", "--allow-empty", "-m", message]);
    }

    fn cargo_commit(&self, checkout: &Path) -> String {
        let target = self.scratch.0.join("target");
        run(self
            .command(env!("CARGO"))
            .current_dir(checkout.join("native"))
            .args(["run", "--quiet", "--offline", "--target-dir"])
            .arg(target))
    }

    fn assert_build_matches_head(&self, checkout: &Path) {
        let expected = self.git(checkout, &["rev-parse", "--short", "HEAD"]);
        assert_eq!(self.cargo_commit(checkout), expected, "compiled commit");
    }
}

// Follow-up: an incremental desktop build must not report the preceding commit.
#[test]
fn refreshes_the_commit_in_a_linked_worktree() {
    let fixture = BuildFixture::new();
    let checkout = fixture.scratch.0.join("linked checkout");
    fixture.git(
        &fixture.repo,
        &[
            "worktree",
            "add",
            "-b",
            "test/build",
            checkout.to_str().unwrap(),
        ],
    );
    fixture.assert_build_matches_head(&checkout);

    fixture.commit(&checkout, "Advance the shared branch");
    fixture.assert_build_matches_head(&checkout);

    fixture.git(&checkout, &["checkout", "--detach", "HEAD^"]);
    fixture.assert_build_matches_head(&checkout);
    fixture.commit(&checkout, "Advance the private HEAD");
    fixture.assert_build_matches_head(&checkout);
}

#[test]
fn refreshes_the_commit_when_a_branch_moves_between_packed_and_loose() {
    let fixture = BuildFixture::new();
    let checkout = &fixture.repo;
    fixture.git(checkout, &["pack-refs", "--all"]);
    fixture.assert_build_matches_head(checkout);

    fixture.commit(checkout, "Advance and repack the branch");
    fixture.git(checkout, &["pack-refs", "--all"]);
    fixture.assert_build_matches_head(checkout);

    fixture.commit(checkout, "Advance the branch without repacking");
    fixture.assert_build_matches_head(checkout);
}
