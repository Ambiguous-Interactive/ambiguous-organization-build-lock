"use strict";

const test = require("node:test");
const {
  assert, fs, collectPeerTimeline, release, lifecycleReservation, accountHealthState, accountHealthFetchStore,
  semaphoreConfig, semaphoreHolder, semaphoreActionEnv, withRunner, withActionEnv, withTempFile,
  readEnvironmentFile, withMockedFetch, withImmediateTimers, base64Content, jsonResponse, normalizeState
} = require("./build-lock-support.js");

const start = "2026-12-06T19:15:37.200Z";
const malformedTime = "Sun, 06 Dec 2026 19:15:38 GMT (PRIVATE-FIELD\n## heading)";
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

function history(states, fallback = null, commitDates = [], order = states.map((_, index) => index)) {
  const refs = states.map((_, index) => String(index + 1).padStart(40, "0"));
  const fetched = [];
  const fetch = (url, request) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/repos/o/r/commits") {
      return jsonResponse(200, order.map((index) => ({
        sha: refs[index], commit: { author: { date: commitDates[index] || states[index]?.updatedAt || cleanupAt } }
      })).reverse());
    }
    const ref = searchParams.get("ref");
    if (ref && ref !== "lock-state") {
      const index = refs.indexOf(ref);
      fetched.push(String(index));
      return states[index] ? base64Content(states[index], ref) : jsonResponse(404);
    }
    if (fallback) return fallback(url, request);
    throw new Error("unexpected history read");
  };
  return { fetched, fetch, refs };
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

test("the timeline never resolves mutable, abbreviated or malformed commit references", async () => {
  for (const sha of ["lock-state", "0badf00d", "A".repeat(40), "g".repeat(40), "a".repeat(41)]) {
    let reads = 0;
    await withMockedFetch((url) => {
      if (new URL(url).pathname.endsWith("/commits")) {
        return jsonResponse(200, [{ sha, commit: { author: { date: start } } }]);
      }
      reads++;
      return base64Content(admission, sha);
    }, async () => {
      const result = await collectPeerTimeline(releaseConfig, self, start, self);
      assert.equal(reads, 0, sha);
      assert.equal(result.status, "partial");
      assert.equal(result.priorRunnerCleanup, undefined);
      assert.deepEqual(result.events, []);
    });
  }
});

test("only an absent snapshot timestamp may use the commit date", async (t) => {
  const seconds = "2026-12-06T19:15:39Z";
  const millis = "2026-12-06T19:15:39.123Z";
  for (const [name, updatedAt, expected] of [
    ["legacy", undefined, start], ["seconds", seconds, seconds], ["milliseconds", millis, millis],
    ["empty", ""], ["false", false], ["zero", 0], ["null", null], ["array", [millis]],
    ["calendar rollover", "2026-12-06T24:00:00Z"],
    ["comment", malformedTime]
  ]) {
    await t.test(name, async () => {
      const { fetch, fetched } = history([{ updatedAt, holders: [{ holderId: "peer" }] }], null, [start]);
      await withMockedFetch(fetch, async () => {
        const result = await collectPeerTimeline(releaseConfig, self, start, self);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE-FIELD|## heading/);
        assert.equal(result.status, expected ? "ok" : "partial");
        assert.deepEqual(result.events.map((event) => event.time), expected ? [expected] : []);
        assert.equal(result.priorRunnerCleanup, undefined);
        assert.deepEqual(fetched, ["0"]);
      });
    });
  }
});

test("a held session without a valid admission time reports unavailable after release", async (t) => {
  for (const [name, acquiredAt, retry] of [
    ["missing", undefined], ["null", null], ["empty", ""], ["array", []],
    ["unparseable", "not a date"], ["comment", malformedTime], ["conflict then valid time", "", "conflict"],
    ["accepted write then conflict", null, "ambiguous"]
  ]) {
    await t.test(name, async () => {
      const store = accountHealthFetchStore(snapshot(start, [{ ...self, acquiredAt }]), {
        rejectWrites(_state, count) {
          if (retry !== "conflict" || count !== 1) return false;
          Object.assign(store.state(), admission);
          return true;
        }
      });
      let writes = 0;
      let historyReads = 0;
      await withTempFile((output) => withTempFile((summary) =>
        withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
          () => withImmediateTimers(() => withMockedFetch(async (url, request) => {
            if (new URL(url).pathname.endsWith("/commits")) historyReads++;
            if (request.method === "PUT") writes++;
            if (request.method === "PUT" && retry === "ambiguous") {
              if (writes === 1) {
                await store.fetch(url, request);
                return jsonResponse(500, { message: "response lost" });
              }
              return jsonResponse(409, { message: "revision changed" });
            }
            return store.fetch(url, request);
          }, async (logs) => {
            await release(releaseConfig);
            const outputs = readEnvironmentFile(output);
            assert.equal(outputs.released, "true");
            assert.equal(outputs["cleanup-result"], "cooldown-started");
            assert.deepEqual(JSON.parse(outputs["peer-timeline"]), {
              status: "unavailable", reason: "session admission time is not a valid timestamp", events: []
            });
            const text = fs.readFileSync(summary, "utf8");
            assert.match(text, /Status: unavailable .*session admission time/);
            assert.doesNotMatch(text + logs.join("\n") + outputs["peer-timeline"], /PRIVATE-FIELD|## heading/);
          })))));
      assert.equal(historyReads, 0);
      assert.equal(writes, retry ? 2 : 1);
      assert.deepEqual(store.state().holders, []);
    });
  }
});

test("an absent session still needs no timeline", async () => {
  for (const absent of [null, undefined]) {
    assert.deepEqual(await collectPeerTimeline(releaseConfig, self, absent), { status: "not-applicable", events: [] });
  }
});

test("unreadable peer rows leave a gap without breaking the release or other observations", async (t) => {
  const time = "2026-12-06T19:15:40.000Z";
  const bad = { toString: "PRIVATE-FIELD" };
  const peer = withRunner(older, "runner-b");
  const later = snapshot("2026-12-06T19:15:42.000Z", [self, peer]);
  for (const [name, invalid] of [
    ["runner", snapshot(time, [self, { ...peer, runnerId: bad }])],
    ["reason", snapshot(time, [self], [{ ...cleanup, reason: bad }])],
    ["incident reason", { ...snapshot(time, [self]), activeIncident: { incidentId: "i1", reason: bad } }],
    ["holder admission", snapshot(time, [self, { ...peer, acquiredAt: malformedTime }])],
    ["reservation creation", snapshot(time, [self], [{ ...cleanup, createdAt: malformedTime }])],
    ["reservation expiry", snapshot(time, [self], [{ ...cleanup, availableAt: malformedTime }])],
    ["incident report", { ...snapshot(time, [self]), activeIncident: { incidentId: "i1", reportedAt: malformedTime } }],
    ["missing schema 4 time", { ...admission, schemaVersion: 4, updatedAt: undefined }],
    ["missing schema 5 time", { ...admission, updatedAt: undefined }],
    ["empty object", {}],
    ["timestamp alone", { updatedAt: time }],
    ["invalid holder list", { updatedAt: time, holders: [null] }],
    ["contradictory mirror", { ...snapshot(time, []), holder: peer }],
    ["invalid mirror", { ...snapshot(time, []), holder: {} }],
    ["invalid reservation list", { updatedAt: time, holders: [], reservations: [{}] }],
    ["invalid incident", { updatedAt: time, holders: [], activeIncident: {} }]
  ]) {
    await t.test(name, async () => {
      const store = accountHealthFetchStore(admission, { maxHolders: 2 });
      const { fetch } = history([admission, invalid, later], store.fetch, [start, time]);
      await withTempFile((output) => withTempFile((summary) =>
        withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
          () => withMockedFetch(fetch, async () => {
            await release(releaseConfig);
            const outputs = readEnvironmentFile(output);
            assert.equal(outputs.released, "true");
            assert.equal(outputs["cleanup-result"], "cooldown-started");
            const timeline = JSON.parse(outputs["peer-timeline"]);
            assert.equal(timeline.status, "partial");
            assert.deepEqual(timeline.events.map((row) => row.kind), ["peer-present"]);
            assert.doesNotMatch(outputs["peer-timeline"] + fs.readFileSync(summary, "utf8"), /PRIVATE-FIELD/);
          }))));
      assert.equal(store.writes(), 1);
    });
  }
});

test("historical singleton and array records remain readable without lifecycle metadata", async () => {
  const peer = { holderId: "legacy" };
  for (const opening of [{ holder: peer }, { schemaVersion: 1, holders: [], holder: peer }, { holders: [peer] },
    { schemaVersion: 2, holders: [peer] }, { schemaVersion: 3, holders: [peer] }]) {
    const { fetch } = history([opening, { holder: null }, { holders: [] }], null, [start, start, start]);
    await withMockedFetch(fetch, async () => {
      const timeline = await collectPeerTimeline(releaseConfig, self, start);
      assert.equal(timeline.status, "ok");
      assert.deepEqual(timeline.events.map((row) => row.kind), ["peer-present", "peer-returned"]);
    });
  }
});

test("a bad event time preserves earlier observations without optional legacy timestamps", async () => {
  const opening = {
    holders: [{ holderId: "peer" }], reservations: [{ reservationId: "r", state: "quarantine" }],
    activeIncident: { incidentId: "i" }
  };
  const damaged = { holders: [{ holderId: "later", acquiredAt: 0 }] };
  const seconds = "2026-12-06T19:15:38Z";
  const { fetch } = history([opening, damaged], null, [seconds, "2026-12-06T19:15:39Z"]);
  await withMockedFetch(fetch, async () => {
    const result = await collectPeerTimeline(releaseConfig, self, seconds);
    assert.equal(result.status, "partial");
    assert.equal(result.windowFrom, seconds);
    assert.deepEqual(result.events.map((event) => event.kind), ["peer-present", "reservation-present", "incident-created"]);
    assert.ok(result.events.every((event) => event.time === seconds));
  });
});

test("timeline headings escape history failures", async () => {
  const store = accountHealthFetchStore(admission);
  await withTempFile((summary) => withActionEnv({ ...semaphoreActionEnv, GITHUB_STEP_SUMMARY: summary },
    () => withMockedFetch((url, request) => {
      if (new URL(url).pathname.endsWith("/commits")) {
        return jsonResponse(403, { message: "failure \u0060|\n## heading" });
      }
      return store.fetch(url, request);
    }, async () => {
      await release(releaseConfig);
      const text = fs.readFileSync(summary, "utf8");
      assert.ok(text.includes("failure '\\| ## heading"));
      assert.doesNotMatch(text, /\n## heading/);
    })));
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
  const source = { ...older, workflow: cleanup.workflow };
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
    ["holder before cleanup", [snapshot(earlier, [source]), before, admission], observed],
    ["wrong source attempt", [snapshot(earlier, [{ ...source, runAttempt: "2" }]), before, admission]],
    ["wrong source workflow", [snapshot(earlier, [older]), before, admission]],
    ["wrong source runner", [snapshot(earlier, [withRunner(source, "runner-b")]), before, admission]],
    ["wrong source run", [snapshot(earlier, [other]), before, admission]],
    ["vanishes before expiry", [before, snapshot(during, []), admission]],
    ["vanishes at expiry", [before, snapshot(cleanup.availableAt, []), admission], observed],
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

test("invalid or reordered times leave the selected history partial", async (t) => {
  const before = snapshot(cleanupAt, [], [cleanup]);
  const removed = snapshot("2026-12-06T19:15:43.000Z", []);
  for (const [name, states, dates] of [
    ["reversed admission", [admission, before]],
    ["cleanup after removal", [admission, removed, before]],
    ["reversed inside the session", [admission, removed], [removed.updatedAt, start]],
    ["state moved back within the session", [removed, admission], [start, removed.updatedAt]],
    ["state moved back across admission", [admission, before], [start, removed.updatedAt]],
    ["invalid opening date", [admission, removed], ["not-a-date", removed.updatedAt]],
    ["rolled over calendar date", [admission, removed], ["2026-11-31T19:15:37Z", removed.updatedAt]],
    ["invalid author date", [before, admission], ["invalid", start]],
    ["non-scalar author date", [before, admission], [[cleanupAt], start]]
  ]) {
    await t.test(name, async () => {
      await withMockedFetch(history(states, null, dates).fetch, async () => {
        const result = await collectPeerTimeline(releaseConfig, self, start, self);
        assert.equal(result.status, "partial");
        assert.equal(result.truncated, true);
        assert.deepEqual(result.events, []);
        assert.equal(result.priorRunnerCleanup, undefined);
      });
    });
  }
});

test("a malformed author date cannot supply a legacy timestamp or hide readable peers", async () => {
  const peer = withRunner(older, "runner-b");
  const later = snapshot("2026-12-06T19:15:43.000Z", [self, peer]);
  // Date.parse accepts a comment after this date. It cannot establish a
  // snapshot time or become an event field when the state has no timestamp.
  const date = "Sun, 06 Dec 2026 19:15:38 GMT (PRIVATE-FIELD\n## heading)";
  const { fetch, fetched } = history([{ holders: [{ holderId: "unknown-time" }] }, later], null, [date]);
  await withMockedFetch(fetch, async () => {
    const timeline = await collectPeerTimeline(releaseConfig, self, start, self);
    assert.deepEqual(timeline.events.map((event) => event.holderId), [peer.holderId]);
    assert.equal(timeline.status, "partial");
    assert.equal(timeline.priorRunnerCleanup, undefined);
    assert.doesNotMatch(JSON.stringify(timeline), /PRIVATE-FIELD|## heading/);
    assert.deepEqual(fetched, ["0", "1"]);
  });
});

test("a damaged opening date cannot turn a release into evidence of inactivity", async () => {
  const store = accountHealthFetchStore(admission, { maxHolders: 2 });
  const later = snapshot("2026-12-06T19:15:43.000Z", [self]);
  const { fetch, fetched } = history([admission, later], store.fetch, ["PRIVATE-FIELD\n## heading"]);
  await withTempFile((output) => withTempFile((summary) =>
    withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      () => withMockedFetch(fetch, async (logs) => {
        await release(releaseConfig);
        const outputs = readEnvironmentFile(output);
        assert.equal(outputs.released, "true");
        assert.equal(outputs["cleanup-result"], "cooldown-started");
        const timeline = JSON.parse(outputs["peer-timeline"]);
        assert.equal(timeline.status, "partial");
        assert.equal(timeline.priorRunnerCleanup, undefined);
        const text = fs.readFileSync(summary, "utf8");
        assert.match(text, /Peer activity is unknown/);
        assert.doesNotMatch(text + logs.join("\n") + outputs["peer-timeline"], /No peer holder|PRIVATE-FIELD|## heading/);
      }))));
  assert.deepEqual(fetched, ["0", "1"]);
  assert.equal(store.writes(), 1);
  assert.deepEqual(store.state().holders, []);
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

const at = (seconds) => new Date(Date.parse(start) + seconds * 1000).toISOString();

function receiptFor(commit, state) {
  const input = Buffer.from(JSON.stringify(state));
  const blob = require("node:child_process").execFileSync("git", ["hash-object", "--stdin"], {
    input, encoding: "utf8"
  }).trim();
  return {
    commit, content: input.toString("base64"),
    file: { type: "file", path: releaseConfig.statePath, sha: blob }
  };
}

test("a partial replay follows the listed commits without inventing a peer return", async (t) => {
  const peer = { ...withRunner(older, "runner-b"), acquiredAt: at(2) };
  const joined = snapshot(at(2), [self, peer]);
  const released = snapshot(at(60), [peer]);
  for (const [name, dates, order, extra = 0] of [
    ["invalid middle date", [start, "invalid", at(60)]],
    ["release date before admission", [start, at(2), at(-1)]],
    ["duplicate with an invalid date", [start, "invalid", at(60)], [0, 1, 1, 2]],
    ["oldest 25 session reads and a buffer read", [start, "invalid"], undefined, 26]
  ]) {
    await t.test(name, async () => {
      const later = Array.from({ length: extra }, (_, index) => snapshot(at(index + 3), [self, peer]));
      const { fetch, fetched, refs } = history([admission, joined, ...later, released], null, dates, order);
      const receipt = receiptFor(refs.at(-1), released);
      const result = await withMockedFetch(fetch, () => collectPeerTimeline(releaseConfig, self, start, self, receipt));
      assert.equal(result.status, "partial");
      assert.deepEqual(result.events.map((event) => event.kind), ["peer-acquired"]);
      assert.equal(result.priorRunnerCleanup, undefined);
      assert.deepEqual(fetched, Array.from({ length: extra ? 26 : 2 }, (_, index) => String(index)));
    });
  }
});

test("a verified release cannot establish coverage without the observed admission", async (t) => {
  const opening = snapshot(start, [self, withRunner(older, "runner-b")]);
  const released = snapshot(at(60), []);
  const rounded = "2026-12-06T19:15:37Z";
  for (const [name, first, expected = "partial"] of [
    ["release alone", null],
    ["schema 4 without state time", { ...opening, schemaVersion: 4, updatedAt: undefined }],
    ["schema 5 without state time", { ...opening, updatedAt: undefined }],
    ["another attempt", snapshot(start, [{ ...self, runAttempt: "2" }])],
    ["before admission only", snapshot(at(-1), [self])],
    ["matching holder", admission, "ok"]
  ]) {
    await t.test(name, async () => {
      const states = first ? [first, released] : [released];
      const { fetch, fetched, refs } = history(states, null, first ? [rounded] : []);
      const receipt = receiptFor(refs.at(-1), released);
      const result = await withMockedFetch(fetch, () => collectPeerTimeline(releaseConfig, self, start, self, receipt));
      assert.equal(result.status, expected);
      assert.equal(result.priorRunnerCleanup, undefined);
      assert.deepEqual(result.events, []);
      assert.deepEqual(fetched, first ? ["0"] : []);
    });
  }
});

test("a later observation cannot repair an admission seen before its own start", async (t) => {
  const peer = withRunner(older, "runner-b");
  const early = snapshot(at(-0.001), [self, peer]);
  const held = snapshot(at(13), [self]);
  const released = snapshot(at(24), []);
  for (const [name, buffer, status, reads, prior] of [
    ["slow clock hides the peer", [early], "partial", ["0", "1"]],
    ["two slow writes displace the opening", [
      snapshot(at(0.001), [self, peer]), snapshot(at(-0.002), [self]), snapshot(at(-0.001), [self])
    ], "partial", ["1", "2", "3"]],
    ["different admission", [snapshot(at(-0.001), [{ ...self, acquiredAt: at(-5) }])], "ok", ["0", "1"]],
    ["unrelated clock conflict", [snapshot(at(-0.001), [{ ...peer, acquiredAt: start }])], "ok", ["0", "1"]],
    ["confirmed prior cleanup", [snapshot(cleanupAt, [], [cleanup])], "ok", ["0", "1"], observed],
    ["optional row does not change coverage", [
      early, snapshot(at(-0.001), []), snapshot(at(-0.001), [])
    ], "ok", ["1", "2", "3", "0"]]
  ]) {
    await t.test(name, async () => {
      const dates = buffer.map(() => "2026-12-06T19:15:37Z");
      const { fetch, fetched, refs } = history([...buffer, held, released], null, dates);
      const receipt = receiptFor(refs.at(-1), released);
      const result = await withMockedFetch(fetch, () => collectPeerTimeline(releaseConfig, self, start, self, receipt));
      assert.equal(result.status, status);
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.priorRunnerCleanup, prior);
      assert.deepEqual(fetched, reads);
    });
  }
});

test("a dropped opening leaves a partial window with or without an exact release receipt", async () => {
  const states = [
    snapshot(start, [self, withRunner(older, "runner-b")]),
    snapshot(at(1), [self]), snapshot(at(2), [self]), snapshot(at(60), [])
  ];
  const commits = [-3, -2, -1, 57].map((seconds, index) => ({
    sha: String(index + 1).repeat(40), commit: { author: { date: at(seconds) } }
  }));
  const receipt = receiptFor(commits[3].sha, states[3]);
  for (const write of [receipt, undefined]) {
    const reads = [];
    await withMockedFetch((url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/commits")) return jsonResponse(200, [...commits].reverse());
      const ref = searchParams.get("ref");
      const index = commits.findIndex((row) => row.sha === ref);
      reads.push(index);
      return base64Content(states[index], ref);
    }, async () => {
      const timeline = await collectPeerTimeline(releaseConfig, self, start, self, write);
      assert.equal(timeline.status, "partial");
      assert.equal(timeline.truncated, true);
      assert.deepEqual(timeline.events, []);
      assert.equal(timeline.priorRunnerCleanup, undefined);
      assert.deepEqual(reads, write ? [1, 2] : [1, 2, 3]);
    });
  }
});

test("a verified release write saves a read for earlier cleanup without changing peer events", async (t) => {
  const commit = "a".repeat(40);
  const earlier = "b".repeat(40);
  const near = "c".repeat(40);
  const latest = "d".repeat(40);
  const opening = "e".repeat(40);
  const third = snapshot(cleanupAt, [], [cleanup]);
  const first = snapshot("2026-12-06T19:15:17.000Z", []);
  const second = snapshot("2026-12-06T19:15:12.000Z", []);
  const baseline = [near, latest, opening, commit];
  const reused = [near, latest, opening];
  for (const [name, change, reads, expected] of [
    ["use the successful write", {}, [...reused, earlier], observed],
    ["another runner updates the lock after release", { later: true }, [...reused, earlier], observed],
    ["history starts after the verified release", { drift: true, gap: true }, []],
    ["measure UTF-8 bytes in the write", { unicode: true }, [...reused, earlier], observed],
    ["third commit has no time", { missingTime: true }, reused],
    ["third commit has duplicate identity", { repeatedEarlier: true }, reused],
    ["earlier commit is outside the buffer", { tooOld: true }, reused],
    ["third commit has malformed time", { malformedTime: true }, reused],
    ["third date newer than the buffer", { extraTime: "2026-12-06T19:15:13.000Z" }, reused],
    ["equal second counts as ordered", { extraTime: second.updatedAt }, [...reused, earlier], observed],
    ["predecessor is already visible", { visible: true }, reused, observed],
    ["the third read fails", { failed: true }, [...reused, earlier]],
    ["one attempt on overload", { error: 503 }, [...reused, earlier]],
    ["optional response after abort", { late: true }, [...reused, earlier]],
    ["no token renewal after rejection", { error: 401 }, [...reused, earlier]],
    ["no cached credential", { expired: true }, reused],
    ["an incomplete session needs no extra read", { partial: true }, reused],
    ["the third read has invalid history", { invalid: true }, [...reused, earlier]],
    ["receipt names another blob", { blob: "f".repeat(40) }, baseline],
    ["receipt omits commit", { absent: true }, baseline],
    ["receipt has invalid commit", { malformed: true }, baseline],
    ["receipt names another path", { path: "other.json" }, baseline],
    ["receipt names a directory", { type: "dir" }, baseline],
    ["new commit is not in the list", { other: true, gap: true }, []],
    ["duplicate release history", { repeated: true, gap: true }, []],
    ["duplicate across the admission boundary", { repeatedOpening: true, gap: true }, [near, opening]],
    ["missing opening time", { missingOpeningTime: true, gap: true }, [latest, opening]],
    ["missing opening reference", { missingRef: true, gap: true }, [near, latest]],
    ["non-string opening reference", { malformedRef: true, gap: true }, [near, latest]]
  ]) {
    await t.test(name, async (t) => {
      const deadline = new AbortController();
      if (change.late) {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        t.mock.method(AbortSignal, "timeout", (ms) => ms === 1000 ? deadline.signal : timeout(ms));
      }
      const held = change.unicode ? { ...self, workflow: "測試 🧪" } : self;
      const open = snapshot(start, [held]);
      const store = accountHealthFetchStore(open, { maxHolders: 2 });
      const states = new Map([
        [earlier, third], [near, change.visible ? third : second], [latest, first], [opening, open]
      ]);
      const fetched = [];
      let historyRef;
      let renewed = 0;
      const token = {
        renewable: true,
        getToken: async () => "token",
        getCachedToken: () => change.expired ? null : "cached",
        invalidateToken: () => { renewed++; }
      };
      const extraCalls = [];
      const fetch = async (url, request) => {
        const { pathname, searchParams } = new URL(url);
        if (request.method === "PUT") {
          await store.fetch(url, request);
          const input = Buffer.from(JSON.parse(request.body).content, "base64");
          const blob = require("node:child_process").execFileSync("git", ["hash-object", "--stdin"], {
            input, encoding: "utf8"
          }).trim();
          if (change.unicode) assert.ok(input.includes("測試 🧪"));
          states.set(commit, JSON.parse(input));
          return jsonResponse(200, {
            commit: change.absent ? undefined : { sha: change.other ? "9".repeat(40) : change.malformed ? "bad" : commit },
            content: {
              path: change.path || releaseConfig.statePath, type: change.type || "file", sha: change.blob || blob
            }
          });
        }
        if (pathname === "/repos/o/r/commits") {
          historyRef = searchParams.get("sha");
          if (change.drift || (change.later && historyRef === releaseConfig.stateBranch)) {
            const time = new Date(Date.parse(states.get(commit).updatedAt) + 1000).toISOString();
            states.set("f".repeat(40), snapshot(time, [{ ...withRunner(older, "runner-b"), acquiredAt: time }]));
          }
          const rows = [...states].reverse().map(([sha, row]) => ({ sha, commit: { author: { date: row.updatedAt } } }));
          if (change.repeated) rows.unshift(rows[0]);
          if (change.repeatedOpening) rows[2].sha = opening;
          if (change.missingOpeningTime) delete rows[1].commit.author.date;
          if (change.missingRef) delete rows[1].sha;
          if (change.malformedRef) rows[1].sha = [opening];
          if (change.repeatedEarlier) rows.push(rows.at(-1));
          if (change.missingTime) delete rows.at(-1).commit.author.date;
          if (change.malformedTime) rows.at(-1).commit.author.date = [cleanupAt];
          if (change.extraTime) rows.at(-1).commit.author.date = change.extraTime;
          if (change.tooOld) rows.at(-1).commit.author.date = "2026-12-06T18:00:00Z";
          return jsonResponse(200, rows);
        }
        const ref = searchParams.get("ref");
        if (!ref || ref === "lock-state") return store.fetch(url, request);
        fetched.push(ref);
        if (ref === earlier) {
          extraCalls.push([request.headers.Authorization === "Bearer cached", request.redirect]);
          if (change.error) return jsonResponse(change.error, { message: "PRIVATE-WORKFLOW" });
          if (change.late) deadline.abort();
        }
        if (ref === opening && change.partial) return jsonResponse(404);
        if (ref === earlier && change.failed) return jsonResponse(404);
        if (ref === earlier && change.invalid) return base64Content("not JSON", ref);
        return base64Content(states.get(ref), ref);
      };
      await withTempFile((output) => withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: output },
        () => withMockedFetch(fetch, async (logs) => {
          await release({ ...releaseConfig, token });
          const outputs = readEnvironmentFile(output);
          assert.equal(store.writes(), 1);
          assert.equal(outputs.released, "true");
          assert.equal(outputs["cleanup-result"], "cooldown-started");
          const timeline = JSON.parse(outputs["peer-timeline"]);
          assert.equal(timeline.status, change.partial || change.gap ? "partial" : "ok");
          assert.deepEqual(timeline.events, []);
          assert.deepEqual(fetched, reads);
          const unverified = change.absent || change.blob || change.path || change.type || change.malformed;
          assert.equal(historyRef, unverified ? releaseConfig.stateBranch : change.other ? "9".repeat(40) : commit);
          assert.equal(renewed, 0);
          assert.deepEqual(extraCalls, reads.includes(earlier) ? [[true, "error"]] : []);
          if (change.late) assert.deepEqual(AbortSignal.timeout.mock.calls.at(-1).arguments, [1000]);
          assert.deepEqual(timeline.priorRunnerCleanup, expected);
          assert.doesNotMatch(logs.join("\n") + outputs["peer-timeline"], /PRIVATE-WORKFLOW|other\/project/);
        })));
    });
  }
});
