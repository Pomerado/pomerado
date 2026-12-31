import os
from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep


def send(group, sig):
    try:
        os.killpg(group, sig)
    except ProcessLookupError:
        pass


def wait_until(predicate, seconds):
    deadline = monotonic() + seconds
    while not (result := predicate()) and monotonic() < deadline:
        sleep(0.05)
    return result


def stopped(session):
    states = subprocess.check_output(["ps", "-s", str(session), "-o", "stat="], text=True)
    return all(state[0] in "XZ" for state in states.split())


def run(command, seconds, env):
    process = subprocess.Popen(command, env=env, start_new_session=True)
    group = process.pid
    try:
        status = wait_until(
            lambda: os.waitid(os.P_PID, group, os.WEXITED | os.WNOHANG | os.WNOWAIT),
            seconds,
        )
        return status is not None and status.si_code == os.CLD_EXITED and status.si_status == 0
    finally:
        # Keep the session leader unreaped so its ID cannot be reused during cleanup.
        send(group, signal.SIGTERM)
        if not wait_until(lambda: stopped(group), 2):
            send(group, signal.SIGKILL)
            if not wait_until(lambda: stopped(group), 3):
                raise SystemExit("Chromium package processes did not exit; refusing to retry")
        process.wait()


def interrupted(sig, _frame):
    raise SystemExit(128 + sig)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    seconds, node = float(sys.argv[1]), sys.argv[2]
    with TemporaryDirectory(prefix="chromium-apt-") as directory:
        config = Path(directory) / "apt.conf"
        config.write_text('DPkg::Lock::Timeout "15";\nDPkg::Use-Pty "false";\n')
        env = dict(os.environ, APT_CONFIG=str(config))
        install = [node, "node_modules/playwright/cli.js", "install-deps", "chromium"]
        if not run(install, seconds, env):
            print("Retrying Chromium system dependencies", flush=True)
            retry = ["bash", "-ec", 'dpkg --configure --pending; exec "$@"', "bash", *install]
            if not run(retry, seconds, env):
                raise SystemExit("Chromium system dependencies failed on the second try")
