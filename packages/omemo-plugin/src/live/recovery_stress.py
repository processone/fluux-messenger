"""Run replayable OMEMO recovery schedules on fresh loopback ejabberd instances."""

import argparse
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent


def run(bottles, port, seed):
    print(f"OMEMO recovery seed {seed}", flush=True)
    # Other scenarios can enable server hooks or redirect the peer workers.
    env = {k: v for k, v in os.environ.items() if not k.startswith("OMEMO_")}
    env.update(OMEMO_LIVE_CLAIMS="1", OMEMO_STRESS_SEED=str(seed),
               OMEMO_LIVE_WS=f"ws://127.0.0.1:{port}/ws")
    with tempfile.TemporaryDirectory(prefix="fluux-recovery-") as tmp:
        state = Path(tmp) / "server"
        env["OMEMO_LIVE_STATE"] = str(state)
        server = subprocess.Popen(["bash", HERE / "ejabberd-native.sh", "run", state,
                                   str(port), bottles.resolve()], env=env)
        try:
            for _ in range(600):
                if server.poll() is not None:
                    raise RuntimeError("Disposable ejabberd exited before startup")
                if (state / "ready").exists():
                    break
                time.sleep(0.1)
            else:
                raise TimeoutError("Disposable ejabberd startup timed out")
            subprocess.run(["npm", "run", "test:run", "-w", "@fluux/omemo-plugin", "--",
                            "src/live/recoveryStress.live.test.ts", "--reporter=verbose", "--silent"],
                           cwd=HERE.parents[3], env=env, check=True, timeout=200)
        finally:
            if (state / ".omemo-live-fixture").exists():
                (state / "stop.request").touch()
            server.wait(timeout=30)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bottles", type=Path)
    parser.add_argument("--seed", type=int, default=secrets.randbits(32))
    parser.add_argument("--runs", type=int, default=8)
    parser.add_argument("--port", type=int, default=45381)
    args = parser.parse_args()
    if not 0 <= args.seed < 2**32 or args.runs < 1:
        parser.error("Expected an unsigned 32-bit seed and positive run count")
    for index in range(args.runs):
        run(args.bottles, args.port, (args.seed + index) % 2**32)
    print(f"Passed {args.runs} recovery schedules starting at seed {args.seed}")
