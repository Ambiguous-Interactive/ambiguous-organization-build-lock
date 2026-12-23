"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const env = process.env;
assert.match(env.INPUT_EXPECTED, /^[1-9][0-9]*$/);
assert.equal(env.BUILD_LOCK_JOB_CHECK_RUN_ID, env.INPUT_EXPECTED);
assert.equal(env.PROBE_PARENT, "inherited");
assert.equal(path.relative(path.join(env.GITHUB_WORKSPACE, "test/acquire-context"), env.GITHUB_ACTION_PATH), "");
assert.equal(env.GITHUB_ACTION_REPOSITORY, env.GITHUB_REPOSITORY);
assert.equal(env.GITHUB_ACTION_REF, env.GITHUB_WORKFLOW_SHA);
fs.appendFileSync(env.GITHUB_OUTPUT, "acquired=false\nwait=0\n");
fs.appendFileSync(env.GITHUB_STATE, "probe_cleanup=enabled\nprobe_job=42\nprobe_schema=5\n");
