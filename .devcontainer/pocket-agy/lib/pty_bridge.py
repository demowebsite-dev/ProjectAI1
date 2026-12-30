#!/usr/bin/env python3
"""Lightweight JSON-framed PTY bridge for xterm.js with real TIOCSWINSZ resize."""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import threading

def set_winsize(fd, rows, cols):
    rows = max(4, min(300, int(rows or 24)))
    cols = max(20, min(500, int(cols or 80)))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def main():
    shell_cmd = sys.argv[1:] if len(sys.argv) > 1 else ["/bin/bash", "-i"]
    init_rows = int(os.environ.get("PTY_ROWS", "24"))
    init_cols = int(os.environ.get("PTY_COLS", "80"))

    pid, master_fd = pty.fork()
    if pid == 0:
        os.environ.setdefault("TERM", "xterm-256color")
        os.environ.setdefault("COLORTERM", "truecolor")
        os.execvp(shell_cmd[0], shell_cmd)
        os._exit(127)

    set_winsize(master_fd, init_rows, init_cols)
    stop = threading.Event()
    out_lock = threading.Lock()

    def write_stdout(obj):
        line = (json.dumps(obj) + "\n").encode("utf-8")
        with out_lock:
            try:
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()
            except BrokenPipeError:
                stop.set()

    def read_stdin():
        buf = b""
        while not stop.is_set():
            try:
                chunk = sys.stdin.buffer.read1(4096) if hasattr(sys.stdin.buffer, "read1") else os.read(0, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                    mtype = msg.get("t")
                    if mtype == "i":
                        os.write(master_fd, msg.get("d", "").encode("utf-8"))
                    elif mtype == "r":
                        set_winsize(master_fd, msg.get("r", 24), msg.get("c", 80))
                except Exception:
                    pass
        stop.set()
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    t = threading.Thread(target=read_stdin, daemon=True)
    t.start()

    exit_code = 0
    try:
        while not stop.is_set():
            rlist, _, _ = select.select([master_fd], [], [], 0.2)
            if master_fd in rlist:
                try:
                    data = os.read(master_fd, 8192)
                except OSError:
                    break
                if not data:
                    break
                write_stdout({"t": "d", "d": data.decode("utf-8", errors="replace")})
            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                exit_code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
                # Drain any remaining bytes
                while True:
                    rr, _, _ = select.select([master_fd], [], [], 0.05)
                    if not rr:
                        break
                    try:
                        rem = os.read(master_fd, 8192)
                        if not rem:
                            break
                        write_stdout({"t": "d", "d": rem.decode("utf-8", errors="replace")})
                    except OSError:
                        break
                break
    finally:
        stop.set()
        try:
            os.close(master_fd)
        except OSError:
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        write_stdout({"t": "e", "c": exit_code})

if __name__ == "__main__":
    main()
