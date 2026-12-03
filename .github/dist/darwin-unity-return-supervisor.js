"use strict";

const { execFile, spawn } = require("node:child_process");

function groupHasNoLiveChildren(output, samplerPID) {
  let sawSupervisor = false;
  for (const row of output.trim().split("\n")) {
    const fields = /^(\d+)\s+(\d+)\s+(\S+)$/.exec(row.trim());
    if (!fields) {
      return false;
    }
    const pid = Number(fields[1]);
    if (Number(fields[2]) !== process.pid) {
      continue;
    }
    if (pid === process.pid) {
      sawSupervisor = true;
    } else if (pid !== samplerPID && !fields[3].startsWith("Z")) {
      return false;
    }
  }
  return sawSupervisor;
}

function terminateGroup() {
  // The live supervisor owns this ID even after the Editor has been reaped.
  try {
    process.kill(-process.pid, "SIGKILL");
  } catch {
    process.exit(1);
  }
}

function supervise() {
  if (typeof process.send !== "function" || !process.connected) {
    process.exitCode = 1;
    return;
  }
  process.once("disconnect", terminateGroup);
  process.once("SIGINT", terminateGroup);
  process.once("SIGTERM", terminateGroup);
  let started = false;
  process.on("message", (message) => {
    if (message === "abort" || started) {
      terminateGroup();
      return;
    }
    started = true;
    const { executable, argumentsList } = message;
    // Refuse to run the Editor unless this process owns its group.
    try {
      process.kill(-process.pid, 0);
    } catch {
      process.exit(1);
    }
    const editor = spawn(executable, argumentsList, {
      shell: false,
      stdio: ["ignore", "inherit", "inherit"]
    });
    editor.once("error", terminateGroup);
    editor.once("exit", (code, signal) => {
      if (signal !== null || !Number.isSafeInteger(code)) {
        terminateGroup();
        return;
      }
      const sample = execFile("/bin/ps", ["-axo", "pid=,pgid=,state="], {
        env: { LC_ALL: "C" },
        maxBuffer: 1024 * 1024,
        timeout: 5_000,
        killSignal: "SIGKILL"
      }, (error, output) => {
        if (error || !groupHasNoLiveChildren(output, sample.pid)) {
          terminateGroup();
          return;
        }
        process.send(code, (sendError) => {
          if (sendError) {
            terminateGroup();
            return;
          }
          process.removeListener("disconnect", terminateGroup);
          process.disconnect();
        });
      });
    });
  });
}

supervise();
