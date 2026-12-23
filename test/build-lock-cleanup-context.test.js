"use strict";

const test = require("node:test");
const {
  assert, fs, collectPeerTimeline, release, lifecycleReservation, accountHealthState, accountHealthFetchStore,
  semaphoreConfig, semaphoreHolder, semaphoreActionEnv, withRunner, withActionEnv, withTempFile,
  readEnvironmentFile, withMockedFetch, withImmediateTimers, base64Content, jsonResponse, normalizeState
} = require("./build-lock-support.js");

const start = "2026-12-06T19:15:37.200Z";
const cleanupAt = "2026-12-06T19:15:08.468Z";
const older = withRunner(semaphoreHolder("other/project", "200", "first"), "runner-a");
const self = { ...withRunner(semaphoreHolder("owner/repo", "123", "playmode"), "runner-a"), acquiredAt: start };
const cleanup = lifecycleReservation(older, {
  state: "cooldown", reason: "cleanup-confirmed", createdAt: cleanupAt,
  availableAt: "2026-12-06T19:15:09.468Z", workflow: "PRIVATE-WORKFLOW"
});
const observed = { runId: "200", runAttempt: "1", recordedAt: cleanupAt, beforeAdmissionMs: 28732 };
const releaseConfig = semaphoreConfig({ runnerId: "runner-a", resourceSafe: true });
const snapshot = (updatedAt, holders, reservations = []) =>
  ({ ...accountHealthState(holders, [], reservations), updatedAt });
const admission = snapshot(start, [self]);

function history(states, fallback = null, commitDates = []) {
  const fetched = [];
  const fetch = (url, request) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/repos/o/r/commits") {
      return jsonResponse(200, states.map((state, index) => ({
        sha: String(index), commit: { author: { date: commitDates[index] || state?.updatedAt || cleanupAt } }
      })).reverse());
    }
    const ref = searchParams.get("ref");
    if (ref && ref !== "lock-state") {
      fetched.push(ref);
      return states[ref] ? base64Content(states[ref], ref) : jsonResponse(404);
    }
    if (fallback) return fallback(url, request);
    throw new Error("unexpected history read");
  };
  return { fetched, fetch };
}

test("a release shows earlier same-runner cleanup separately from in-session events without extra reads", async () => {
  const { fetch: lockFetch, state } = accountHealthFetchStore(admission, { maxHolders: 2 });
  const before = snapshot(cleanupAt, [], [cleanup]);
  const pruned = snapshot("2026-12-06T19:15:10.000Z", []);
  const { fetch, fetched } = history([before, pruned, admission], lockFetch);
  await withTempFile((output) => withTempFile((summary) =>
    withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      () => withMockedFetch(fetch, async (logs) => {
        await release(releaseConfig);
        const outputs = readEnvironmentFile(output);
        assert.equal(outputs.released, "true");
        assert.equal(outputs["cleanup-result"], "cooldown-started");
        const timeline = JSON.parse(outputs["peer-timeline"]);
        assert.equal(timeline.status, "ok");
        assert.deepEqual(timeline.events, []);
        assert.deepEqual(timeline.priorRunnerCleanup, observed);
        assert.deepEqual(fetched, ["0", "1", "2"]);
        const text = fs.readFileSync(summary, "utf8");
        for (const evidence of [text, logs.join("\n")]) {
          assert.match(evidence, /Earlier same-runner cleanup report.*run 200.*attempt 1.*28732 ms before admission/);
          assert.doesNotMatch(evidence, /PRIVATE-WORKFLOW|other\/project|https:\/\//);
        }
        assert.doesNotMatch(outputs["peer-timeline"], /PRIVATE-WORKFLOW|other\/project|https:\/\//);
      }))));
  assert.deepEqual(state().holders, []);
});

test("an empty history cannot prove the absence of peer activity", async () => {
  await withMockedFetch(history([]).fetch, async () => {
    const result = await collectPeerTimeline(releaseConfig, self, start);
    assert.equal(result.status, "partial");
    assert.equal(result.truncated, true);
    assert.deepEqual(result.events, []);
  });
});

test("a release with no snapshots reports uncertainty and still returns the lock", async () => {
  const store = accountHealthFetchStore(admission, { maxHolders: 2 });
  const { fetch } = history([], store.fetch);
  await withTempFile((output) => withTempFile((summary) =>
    withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      () => withMockedFetch(fetch, async () => {
        await release(releaseConfig);
        const outputs = readEnvironmentFile(output);
        assert.equal(outputs.released, "true");
        assert.equal(outputs["cleanup-result"], "cooldown-started");
        const timeline = JSON.parse(outputs["peer-timeline"]);
        assert.equal(timeline.status, "partial");
        assert.equal(timeline.priorRunnerCleanup, undefined);
        const text = fs.readFileSync(summary, "utf8");
        assert.match(text, /Peer activity is unknown/);
        assert.doesNotMatch(text, /No peer holder/);
      }))));
  assert.deepEqual(store.state().holders, []);
});

test("the same cleanup reservation must agree across the whole replay", async (t) => {
  const before = snapshot(cleanupAt, [], [cleanup]);
  const repeated = snapshot("2026-12-06T19:15:09.000Z", [], [cleanup]);
  const reordered = Object.fromEntries(Object.entries(cleanup).reverse());
  for (const [name, first, expected] of [
    ["identical", cleanup, observed],
    ["different key order", reordered, observed],
    ["changed quarantine", lifecycleReservation(older, { createdAt: cleanupAt })],
    ["changed runner", { ...cleanup, runnerId: "runner-b" }],
    ["changed attempt", { ...cleanup, runAttempt: "2" }],
    ["changed reason", { ...cleanup, reason: "operator confirmed external resource cleanup" }],
    ["changed reason type", { ...cleanup, reason: ["cleanup-confirmed"] }],
    ["changed expiry", { ...cleanup, availableAt: "2026-12-06T19:15:10.468Z" }],
    ["changed holder", { ...cleanup, holderId: older.holderId + "2" }],
    ["padded reservation ID", { ...cleanup, reservationId: cleanup.reservationId + " " }]
  ]) {
    await t.test(name, async () => {
      const initial = snapshot(cleanupAt, [], [first]);
      normalizeState(initial, initial.lock);
      await withMockedFetch(history([initial, repeated, admission]).fetch, async () => {
        const result = await collectPeerTimeline(releaseConfig, self, start, self);
        assert.equal(result.status, "ok");
        assert.deepEqual(result.events, []);
        assert.deepEqual(result.priorRunnerCleanup, expected);
      });
    });
  }
  await t.test("an in-session contradiction keeps its peer event", async () => {
    const concurrent = snapshot(start, [self], [{ ...cleanup, runnerId: "runner-b" }]);
    await withMockedFetch(history([before, concurrent]).fetch, async () => {
      const result = await collectPeerTimeline(releaseConfig, self, start, self);
      assert.deepEqual(result.events.map((event) => event.kind), ["reservation-present"]);
      assert.equal(result.priorRunnerCleanup, undefined);
    });
  });
  await t.test("a repeat cannot fix an observation before its own report time", async () => {
    const impossible = snapshot("2026-12-06T19:15:08.000Z", [], [cleanup]);
    await withMockedFetch(history([impossible, repeated, admission]).fetch, async () => {
      const result = await collectPeerTimeline(releaseConfig, self, start, self);
      assert.equal(result.status, "ok");
      assert.equal(result.priorRunnerCleanup, undefined);
    });
  });
  await t.test("deep extra data in repeated cleanup rows cannot hide a peer", async () => {
    const nested = "[".repeat(20000) + "0" + "]".repeat(20000);
    const extra = (state) => JSON.stringify(state).replace('"reservationId":', `"extra":${nested},"reservationId":`);
    const concurrent = snapshot(start, [self, withRunner(older, "runner-b")]);
    await withMockedFetch(history([extra(before), extra(repeated), concurrent]).fetch, async () => {
      const result = await collectPeerTimeline(releaseConfig, self, start, self);
      assert.equal(result.status, "ok");
      assert.deepEqual(result.events.map((event) => event.kind), ["peer-present"]);
    });
  });
});

test("a prior cooldown needs one uninterrupted observation without overlapping ownership", async (t) => {
  const before = snapshot(cleanupAt, [], [cleanup]);
  const during = "2026-12-06T19:15:08.700Z";
  const after = "2026-12-06T19:17:12.400Z";
  const other = withRunner(semaphoreHolder("another/project", "201", "second"), "runner-a");
  const second = lifecycleReservation(other, {
    reservationId: "different-id", state: "cooldown", reason: cleanup.reason,
    createdAt: cleanupAt, availableAt: cleanup.availableAt
  });
  const repeat = snapshot(during, [], [cleanup]);
  const earlier = "2026-12-06T19:15:07.468Z";
  const earlierCooldown = (availableAt) => snapshot(earlier, [], [{ ...second, createdAt: earlier, availableAt }]);
  // Clock skew can bring a third pre-admission state into the existing read budget.
  const delayedCommits = [cleanupAt, during, start, start];
  for (const [name, states, expected, events = [], dates = []] of [
    ["two owners with the same interval", [before, snapshot(during, [], [second]), admission]],
    ["partial overlap", [earlierCooldown(during), before, admission]],
    ["touching intervals", [earlierCooldown(cleanupAt), before, admission], observed],
    ["disjoint intervals", [earlierCooldown("2026-12-06T19:15:08.000Z"), before, admission], observed],
    ["other runner", [before, snapshot(during, [], [cleanup, withRunner(second, "runner-b")]), admission], observed],
    ["holder at cleanup time", [snapshot(cleanupAt, [other]), repeat, admission]],
    ["holder before cleanup", [snapshot(earlier, [older]), before, admission], observed],
    ["identical repeat", [before, repeat, admission], observed],
    ["reappears before admission", [before, snapshot(during, []), snapshot(cleanup.availableAt, [], [cleanup]), admission],
      undefined, [], delayedCommits],
    ["reappears after admission", [before, admission, snapshot(after, [], [cleanup])],
      undefined, ["reservation-present"]],
    ["different ID overlaps from a later snapshot", [before, admission, snapshot(after, [], [second])],
      undefined, ["reservation-present"]],
    ["quarantine claims the same interval", [before, admission, snapshot(after, [], [
      lifecycleReservation(other, { reservationId: "quarantine", createdAt: during })
    ])], undefined, ["reservation-present"]],
    ["later disjoint reservation", [before, admission, snapshot(after, [], [{ ...second, createdAt: after,
      availableAt: "2026-12-06T19:17:13.400Z" }])], observed, ["reservation-created"]],
    ["later holder claims the cooldown interval", [before, admission, snapshot(after, [{ ...other, acquiredAt: during }])],
      undefined, ["peer-present"]],
    ["later disjoint holder", [before, admission, snapshot(after, [{ ...other, acquiredAt: after }])],
      observed, ["peer-acquired"]]
  ]) {
    await t.test(name, async () => {
      for (const state of states) normalizeState(state, state.lock);
      const { fetch, fetched } = history(states, null, dates);
      await withMockedFetch(fetch, async () => {
        const result = await collectPeerTimeline(releaseConfig, self, start, self);
        assert.equal(result.status, "ok");
        assert.deepEqual(fetched, states.map((_, index) => String(index)));
        assert.deepEqual(result.events.map((event) => event.kind), events);
        assert.deepEqual(result.priorRunnerCleanup, expected);
      });
    });
  }
});

test("fallback release binds history to the licensed holder across cleanup reads", async (t) => {
  const before = snapshot(cleanupAt, [], [cleanup]);
  const otherRunner = { ...self, runnerId: "runner-b" };
  const withJob = { ...self, jobId: "800" };
  const changedJob = { ...self, jobId: "801" };
  const rerun = { ...self, runAttempt: "2" };
  for (const { name, held, replay = self, retry, attempt = "1", expected } of [
    { name: "same licensed runner", held: self, expected: observed },
    { name: "other licensed runner", held: otherRunner },
    { name: "job ID mismatch", held: withJob, replay: changedJob },
    { name: "job ID backfilled", held: withJob, expected: observed },
    { name: "later attempt cleans earlier holder", held: self, replay: rerun, attempt: "2" },
    { name: "retry confirms holder", held: self, retry: self, expected: observed },
    { name: "retry changes runner", held: self, retry: otherRunner },
    { name: "first read disagrees with replay", held: otherRunner, retry: self },
    { name: "retry changes job ID", held: withJob, retry: changedJob, replay: changedJob },
    { name: "retry backfills job ID", held: self, retry: withJob, replay: withJob, expected: observed },
    { name: "retry changes attempt", held: self, retry: rerun, replay: rerun, attempt: "2" }
  ]) {
    await t.test(name, async () => {
      const store = accountHealthFetchStore(snapshot(start, [held]), {
        rejectWrites(_proposal, count) {
          if (!retry || count > 1) return false;
          Object.assign(store.state(), snapshot(start, [retry]));
          return true;
        }
      });
      const { fetch, fetched } = history([before, snapshot(start, [replay])], store.fetch);
      await withTempFile((output) => withActionEnv({
        ...semaphoreActionEnv, GITHUB_JOB: "fallback", GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: output
      }, () => withImmediateTimers(() => withMockedFetch(fetch, async (logs) => {
        await release({ ...releaseConfig, targetHolderId: self.holderId, runnerId: "fallback-runner" });
        const outputs = readEnvironmentFile(output);
        assert.equal(outputs.released, "true");
        assert.equal(outputs["cleanup-result"], "cooldown-started");
        assert.equal(store.writes(), retry ? 2 : 1);
        assert.deepEqual(store.state().holders, []);
        assert.equal(store.state().reservations[0].runnerId, (retry || held).runnerId);
        assert.deepEqual(fetched, ["0", "1"]);
        const timeline = JSON.parse(outputs["peer-timeline"]);
        assert.equal(timeline.status, "ok");
        assert.deepEqual(timeline.events, []);
        assert.deepEqual(timeline.priorRunnerCleanup, expected);
        if (!expected) assert.doesNotMatch(logs.join("\n"), /Earlier same-runner cleanup/);
      }))));
    });
  }
});

test("history alone cannot prove which runner the cleanup read observed", async () => {
  const states = [snapshot(cleanupAt, [], [cleanup]), admission];
  await withMockedFetch(history(states).fetch, async () => {
    const result = await collectPeerTimeline(releaseConfig, self, start);
    assert.equal(result.status, "ok");
    assert.equal(result.priorRunnerCleanup, undefined);
  });
});

test("prior cleanup evidence requires a recent, exact and unambiguous observation", async (t) => {
  const prior = (values) => snapshot(cleanupAt, [], [{ ...cleanup, ...values }]);
  const fallback = { ...self, runnerId: "fallback" };
  const changedHolder = (values) => snapshot(start, [{ ...self, ...values }]);
  const copiedSelf = lifecycleReservation(self, {
    state: "cooldown", reason: cleanup.reason, createdAt: cleanupAt, availableAt: cleanup.availableAt
  });
  for (const [name, states, expected, held = self] of [
    ["actual held runner, even from a fallback", [prior({}), admission], observed],
    ["other runner", [prior({ runnerId: "runner-b" }), admission]],
    ["quarantine", [prior({ state: "quarantine" }), admission]],
    ["manual recovery", [prior({ reason: "operator confirmed external resource cleanup" }), admission]],
    ["same holder", [prior({ holderId: self.holderId }), admission]],
    ["padded self alias", [prior({ ...copiedSelf, holderId: self.holderId + " " }), admission]],
    ["leading suffix space", [prior({ holderId: "other/project:200:perf-benchmarks: first" }), admission]],
    ["trailing suffix tab", [prior({ holderId: older.holderId + "\t" }), admission]],
    ["suffix newline", [prior({ holderId: older.holderId + "\nsecond" }), admission]],
    ["internal suffix spaces and colons", [prior({ holderId: older.holderId + " : second" }), admission], observed],
    ["different run", [prior({ runId: "201" }), admission]],
    ["untrusted lock", [{ ...prior({}), lock: "another-lock" }, admission]],
    ["untrusted version", [{ ...prior({}), schemaVersion: 6 }, admission]],
    ["malformed reservation", [prior({ reservationId: ["id"] }), admission]],
    ["no holder mirror", [{ ...prior({}), holder: undefined }, admission]],
    ["conflicting holder mirror", [{ ...prior({}), holder: older }, admission]],
    ["missing account state", [{ ...prior({}), activeIncident: undefined }, admission]],
    ["missing workflow", [prior({ workflow: "" }), admission]],
    ["missing run URL", [prior({ runUrl: undefined }), admission]],
    ["wrong run URL", [prior({ runUrl: "PRIVATE-URL" }), admission]],
    ["unbound attempt", [prior({ runAttempt: "9".repeat(21) }), admission]],
    ["non-scalar workflow", [prior({ workflow: ["private"] }), admission]],
    ["missing holder suffix", [prior({ holderId: "other/project:200:perf-benchmarks:" }), admission]],
    ["invalid job key", [prior({ job: "x:y", holderId: "other/project:200:x:y:other" }), admission]],
    ["invalid repository", [prior({ repository: "bad", holderId: "bad:200:perf-benchmarks:other" }), admission]],
    ["wrong runner shape", [prior({ runnerId: ["runner-a"] }), admission]],
    ["padded runner identity", [prior({ runnerId: " runner-a " }), changedHolder({ runnerId: " runner-a " })]],
    ["repeated admission after removal", [prior({}), admission, snapshot("2026-12-06T19:15:43.000Z", []),
      snapshot("2026-12-06T19:15:45.000Z", [self])]],
    ["reversed buffer observations", [prior({}), snapshot("2026-12-06T19:15:01.000Z", []), admission]],
    ["noncanonical state timestamp", [{ ...prior({}), updatedAt: "Sun, 06 Dec 2026 19:15:11 GMT" }, admission]],
    ["invalid state before admission", [prior({}), snapshot("2026-12-06T19:15:15.000Z", [{ ...self, runnerId: "" }]), admission]],
    ["missing job", [prior({ job: "", holderId: "other/project:200::first" }), admission]],
    ["missing snapshot timestamp", [{ ...prior({}), updatedAt: "" }, admission]],
    ["no real cooldown expiry", [prior({ availableAt: ["2026-12-06T19:15:10.000Z"] }), admission]],
    ["impossible cooldown interval", [prior({ availableAt: "2026-12-06T19:15:37.300Z" }), admission]],
    ["duplicate license owner", [prior({}), snapshot(start, [self, older])]],
    ["malformed run", [prior({ runId: ["200"] }), admission]],
    ["malformed attempt", [prior({ runAttempt: "2\n::warning::fake" }), admission]],
    ["malformed timestamp", [prior({ createdAt: "0" }), admission]],
    ["unusable cooldown", [prior({ availableAt: cleanupAt }), admission]],
    ["after admission", [prior({ createdAt: "2026-12-06T19:16:10.000Z" }), admission]],
    ["outside the buffer", [prior({ createdAt: "2026-12-06T18:56:01.000Z" }), admission]],
    ["read gap", [prior({}), null, admission]],
    ["no admission proof", [prior({}), snapshot(start, [])]],
    ["different attempt", [prior({}), changedHolder({ runAttempt: "2" })]],
    ["different admission", [prior({}), changedHolder({ acquiredAt: cleanupAt })]],
    ["duplicate reservation", [snapshot(cleanupAt, [], [cleanup, cleanup]), admission]],
    ["multiple runners for this admission", [prior({}), admission, changedHolder({ runnerId: "runner-b" })]],
    ["conflicting job IDs", [prior({}), changedHolder({ jobId: "800" }), changedHolder({ jobId: 801 })],
      undefined, { ...self, jobId: "801" }],
    ["lost job ID", [prior({}), changedHolder({ jobId: "800" }), admission]],
    ["matching backfilled job IDs", [prior({}), admission, changedHolder({ jobId: "800" }),
      changedHolder({ jobId: 800 })], observed, { ...self, jobId: "800" }],
    ["intervening holder", [prior({}), snapshot("2026-12-06T19:15:13.000Z", [older]), admission]]
  ]) {
    await t.test(name, async () => {
      await withMockedFetch(history(states).fetch, async () => {
        const result = await collectPeerTimeline(releaseConfig, fallback, start, held);
        assert.deepEqual(result.priorRunnerCleanup, expected);
        assert.deepEqual(result.events.map((event) => event.kind),
          name === "duplicate license owner" ? ["peer-present"] : []);
      });
    });
  }
});
