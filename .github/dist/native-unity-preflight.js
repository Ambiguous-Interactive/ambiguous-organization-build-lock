"use strict";

const { appendFileSync } = require("node:fs");
const { preflightNativeCanary } = require("./native-unity-license-canary");
const { workflowCommandData } = require("./return-unity-license");

async function run() {
  const expected = process.env.INPUT_PLATFORM;
  const platforms = { macos: "darwin", linux: "linux" };
  if ((expected !== "macos" && expected !== "linux") || platforms[expected] !== process.platform) {
    throw new Error("The expected platform does not match the native canary runner.");
  }
  if (!process.env.GITHUB_OUTPUT) {
    throw new Error("GITHUB_OUTPUT is required.");
  }
  await preflightNativeCanary();
  appendFileSync(process.env.GITHUB_OUTPUT, "ready=true\n", "utf8");
}

run().catch((error) => {
  console.error(`::error::${workflowCommandData(error.message)}`);
  process.exitCode = 1;
});
