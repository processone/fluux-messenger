"""Exercise a production Flatpak on the private X11 display created by run.sh."""
from contextlib import suppress
import os
from pathlib import Path
import subprocess as sp
import sys
import time

APP = "net.process_one.fluux"


def login_visible(text):
    words = " ".join(text.lower().split())
    return "password" in words and any(
        label in words for label in ("jabber", "remember me", "advanced mode", "example.com")
    )


def window():
    result = sp.run(["xdotool", "search", "--onlyvisible", "--name", "Fluux"],
                    capture_output=True, text=True, timeout=5)
    return result.stdout.splitlines()[-1] if result.returncode == 0 else None


def capture(path, xid):
    sp.run(["import", "-window", xid, str(path)], timeout=8, check=True)
    pixels = sp.check_output(["convert", str(path), "-resize", "200%", "-colorspace",
                              "Gray", "png:-"], timeout=8)
    text = sp.check_output(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "11"],
                           input=pixels, timeout=12).decode()
    path.with_suffix(".txt").write_text(text)
    return text


def launch(out, name):
    print(f"Starting {name}", flush=True)
    instance = out / f"{name}.instance"
    with (out / f"{name}.log").open("w") as log, instance.open("w") as handle:
        fd = handle.fileno()
        proc = sp.Popen(["flatpak", "run", "--user", f"--instance-id-fd={fd}", APP],
                        pass_fds=(fd,), stdout=log, stderr=sp.STDOUT)
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise RuntimeError(f"{name} exited prematurely ({proc.returncode})")
                xid = window()
                if xid and login_visible(capture(out / f"{name}.png", xid)):
                    time.sleep(2)
                    if proc.poll() is None and window() == xid:
                        print(f"{name}: login form visible in window {xid}")
                        return
                time.sleep(1)
            raise RuntimeError(f"{name}: no rendered login form within 60 seconds")
        finally:
            if sys.exc_info()[0]:
                with suppress(OSError, sp.TimeoutExpired):
                    sp.run(["import", "-window", "root", str(out / f"{name}-failure.png")], timeout=8)
            if proc.poll() is None:
                ident = instance.read_text().strip()
                if ident.isdecimal():
                    sp.run(["flatpak", "kill", ident], timeout=10, check=True)
                else:
                    proc.terminate()
                proc.wait(timeout=15)
            if window():
                raise RuntimeError(f"{name}: window remained after shutdown")


def main(bundle, out):
    if not os.environ.get("FLATPAK_USER_DIR") or not os.environ.get("DISPLAY"):
        raise SystemExit("Run via run.sh")
    sp.run(["flatpak", "--user", "remote-add", "flathub",
            "https://dl.flathub.org/repo/flathub.flatpakrepo"], check=True)
    sp.run(["flatpak", "--user", "install", "-y", "--noninteractive", "--bundle", bundle], check=True)
    sp.run(["flatpak", "--user", "info", APP], check=True)
    launch(out, "startup")
    launch(out, "restart")
    print("Flatpak smoke test passed")


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
