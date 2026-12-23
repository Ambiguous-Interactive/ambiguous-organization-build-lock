"use strict";

const assert = require("node:assert/strict");

const env = process.env;
assert.equal(env.PROBE_PARENT, "inherited");
assert.match(env.INPUT_EXPECTED, /^[1-9][0-9]*$/);
assert.equal(env.STATE_probe_cleanup, "enabled");
assert.equal(env.STATE_probe_job, "42");
assert.equal(env.STATE_probe_schema, "5");
console.log("The nested action received the saved cleanup state.");
