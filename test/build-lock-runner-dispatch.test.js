"use strict";

const test = require("node:test");
const {
  assert, acquire, reap, createGitHubAppAuth, testAppPrivateKey,
  withActionEnv, withMockedFetch, withTempFile, readEnvironmentFile,
  withImmediateTimers, semaphoreActionEnv, semaphoreConfig, semaphoreHolder, semaphoreQueueEntry,
  accountHealthFetchStore, accountHealthState, accountIncident, lifecycleReservation, withRunner, jsonResponse
} = require("./build-lock-support.js");

const lockRepository = "Ambiguous-Interactive/ambiguous-organization-build-lock";
const lockRepo = { owner: "Ambiguous-Interactive", repo: "ambiguous-organization-build-lock" };
const lock = "/repos/" + lockRepository;
const holderA = withRunner(semaphoreHolder("first/project", "201", "work"), "runner-a");
const holderB = withRunner(semaphoreHolder("second/project", "202", "work"), "runner-b");
const queued = withRunner(semaphoreQueueEntry("owner/repo", "123", "playmode"), "runner-a");

const api = process.env.GITHUB_API_URL || "https://api.github.com";
const stateUrl = api + lock + "/contents/locks/wallstop-organization-builds.json";
const readConfig = "GET " + api + lock + "/contents/locks/wallstop-organization-builds.config.json";
const dispatch = "POST " + api + lock + "/dispatches";
const runReads = [
  "GET " + api + "/repos/first/project/actions/runs/201",
  "GET " + api + "/repos/second/project/actions/runs/202"
];

async function withLockFetch(extraRequests, fetch, run) {
  const allowed = new Set([
    "GET " + api + lock + "/git/ref/heads/lock-state",
    "GET " + stateUrl + "?ref=lock-state",
    "PUT " + stateUrl,
    ...extraRequests
  ]);
  const unexpected = [];
  await withMockedFetch((url, request) => {
    const key = request.method + " " + url;
    if (!allowed.has(key)) {
      unexpected.push(key);
      return jsonResponse(422, { message: "Unexpected request" });
    }
    if (runReads.includes(key) && request.headers.Authorization !== "Bearer reader") {
      unexpected.push(key + " without the reader token");
    }
    return fetch(url, request);
  }, run);
  // Dispatch and retry handlers can catch an assertion thrown inside fetch.
  assert.deepEqual(unexpected, []);
}

function setup(state, overrides = {}) {
  const store = accountHealthFetchStore(state, { maxHolders: 2, ...overrides });
  const config = semaphoreConfig({ lockRepository, lockRepo, runnerId: "runner-a" });
  const fetchState = (url, request) => {
    return store.fetch(url.replace(lock + "/", "/repos/o/r/"), request);
  };
  return { store, config, fetchState };
}

test("only the central reaper decides if a previous job on this runner has finished", async (t) => {
  const scenarios = ["accepted", "conflict", "existing queue", "lost response",
    "denied", "unauthorized", "rate limited", "unavailable", "stalled", "renewable"];
  for (const scenario of scenarios) {
    await t.test(scenario, async (st) => {
      const initialQueue = scenario === "existing queue" ? [queued] : [];
      const { config, store, fetchState } = setup(accountHealthState([holderA, holderB], initialQueue), {
        rejectWrites: (_, count) => scenario === "conflict" && count === 1
      });
      if (scenario === "renewable") {
        config.token = { getToken: async () => "writer", getCachedToken: () => "writer" };
      }
      let central = false;
      let polls = 0;
      let beforeScan;
      let afterScan;
      const timeout = new AbortController();
      if (scenario === "stalled") {
        st.mock.method(AbortSignal, "timeout", () => timeout.signal, { times: 1 });
      }
      const requests = [];
      const peerReads = [];
      const snapshots = [];
      const fetch = async (url, request) => {
        const { pathname } = new URL(url);
        if (pathname.includes("/actions/runs/")) {
          peerReads.push([central, request.headers.Authorization, pathname]);
          const id = Number(pathname.split("/").at(-1));
          return jsonResponse(200, { id, status: id === 201 ? "completed" : "in_progress", run_attempt: 1 });
        }
        if (pathname === lock + "/dispatches") {
          requests.push({
            method: request.method, payload: request.body,
            auth: request.headers.Authorization, redirect: request.redirect
          });
          snapshots.push(structuredClone(store.state()));
          if (scenario === "lost response") throw new Error("sensitive response");
          if (scenario === "denied") return jsonResponse(403, { message: "sensitive response" });
          if (scenario === "unauthorized") return jsonResponse(401, { message: "sensitive response" });
          if (scenario === "rate limited") return jsonResponse(429, { message: "sensitive response" });
          if (scenario === "unavailable") return jsonResponse(503, { message: "sensitive response" });
          if (scenario === "stalled") {
            return new Promise((_resolve, reject) => {
              request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
              queueMicrotask(() => timeout.abort(new Error("sensitive response")));
            });
          }
          return new Response(null, { status: 204 });
        }
        if (!central && request.method === "GET" && pathname.endsWith("organization-builds.json") &&
            store.state().queue.length && ++polls === 3) {
          // Give the caller time to poll more than once. A scheduled scan
          // still runs if GitHub did not receive or act on the request.
          beforeScan = structuredClone(store.state());
          central = true;
          try {
            await withActionEnv({}, () => reap({ ...config, readerToken: "reader" }));
          } catch (error) {
            // Fail the state read immediately if the simulated reaper failed.
            return jsonResponse(422, { message: error.message });
          } finally {
            central = false;
          }
          afterScan = structuredClone(store.state());
        }
        return fetchState(url, request);
      };
      await withTempFile(async (file) => {
        const run = () => withActionEnv({ ...semaphoreActionEnv, GITHUB_OUTPUT: file },
          () => withLockFetch([readConfig, dispatch, ...runReads], fetch, async (logs) => {
            await acquire(config);
            assert.doesNotMatch(logs.join("\n"), /sensitive response/);
          }));
        await withImmediateTimers(run);
        const result = readEnvironmentFile(file);
        assert.equal(result.acquired, "true");
        assert.equal(result["quarantine-recovered"], "true");
        assert.equal(result["queue-position"], "1");
      });
      assert.deepEqual(beforeScan.holders, [holderA, holderB]);
      assert.deepEqual(afterScan.holders, [holderB]);
      assert.equal(afterScan.reservations[0].state, "quarantine");
      assert.match(afterScan.reservations[0].reason, /^central stale reaping: /);
      assert.deepEqual(requests, [{
        method: "POST", redirect: "error", payload: JSON.stringify({ event_type: "build-lock-runner-blocked" }),
        auth: scenario === "renewable" ? "Bearer writer" : "Bearer token"
      }]);
      assert.deepEqual(snapshots[0].queue.map((entry) => entry.holderId), [queued.holderId]);
      assert.deepEqual(snapshots[0].holders, [holderA, holderB]);
      assert.deepEqual(peerReads, [
        [true, "Bearer reader", "/repos/first/project/actions/runs/201"],
        [true, "Bearer reader", "/repos/second/project/actions/runs/202"]
      ]);
      assert.deepEqual(store.state().queue, []);
      assert.deepEqual(store.state().reservations, []);
      assert.deepEqual(store.state().holders.map((h) => h.holderId), [holderB.holderId, queued.holderId]);
    });
  }
});

test("normal admission, a different runner, quarantine and incidents never request an earlier scan", async () => {
  for (const state of [
    accountHealthState(), accountHealthState([holderB]),
    accountHealthState([holderB], [], [lifecycleReservation(holderA)]),
    accountHealthState([holderA, holderB], [], [], accountIncident())
  ]) {
    const { config, fetchState } = setup(state);
    await withActionEnv(semaphoreActionEnv, () => withLockFetch([readConfig], fetchState, async () => {
      if (state.activeIncident) {
        await assert.rejects(() => acquire(config), /incident .* blocks new/);
      } else {
        await acquire(config);
      }
    }));
  }
});

test("cancellation during the request removes just this waiter and keeps earlier work", async (t) => {
  const earlier = withRunner(semaphoreQueueEntry("old/work", "987", "waiting"), "runner-b");
  const { config, store, fetchState } = setup(accountHealthState([holderA, holderB], [earlier]));
  const attempts = [];
  t.mock.method(process, "exit", (code) => { throw new Error("exit " + code); });
  await withActionEnv(semaphoreActionEnv, () => withLockFetch([readConfig, dispatch], async (url, request) => {
    if (request.method === "POST") {
      attempts.push({ signal: request.signal, queue: store.state().queue.map((entry) => entry.holderId) });
      process.emit("SIGTERM", "SIGTERM");
      throw request.signal.reason;
    }
    return fetchState(url, request);
  }, async () => {
    await assert.rejects(() => acquire(config), /exit 143/);
  }));
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].queue, [earlier.holderId, queued.holderId]);
  assert.equal(attempts[0].signal.aborted, true);
  assert.deepEqual(store.state().holders, [holderA, holderB]);
  assert.deepEqual(store.state().queue, [earlier]);
  assert.deepEqual(store.state().reservations, []);
});

for (const expired of [false, true]) {
  test(`both cancellation cleanup passes survive a writer token ${expired ? "at expiry" : "due for refresh"}`, async (t) => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const { config, store, fetchState } = setup(accountHealthState([holderA, holderB]), {
      afterWrite(state, count) {
        // The writer crosses the five-minute refresh threshold during the queue write.
        if (count === 1) now += expired ? 300001 : 2;
        return state;
      }
    });
    config.timeoutMinutes = 10;
    config.token = createGitHubAppAuth({
      appId: "12345", privateKey: testAppPrivateKey, owner: lockRepo.owner, repository: lockRepo.repo
    });
    const dispatches = [];
    const cleanupReads = [];
    const mints = [];
    let queueAtSignal;
    function cancel() {
      queueAtSignal = store.state().queue.map((entry) => entry.holderId);
      process.emit("SIGTERM", "SIGTERM");
    }
    t.mock.method(Date, "now", () => now);
    t.mock.method(process, "exit", (code) => { throw new Error("exit " + code); });
    const schedule = global.setTimeout;
    t.mock.method(global, "setTimeout", (fn, delay) => {
      if (!queueAtSignal && delay >= config.pollSeconds * 1000) return queueMicrotask(cancel);
      if (delay === 250) return queueMicrotask(fn);
      return schedule(fn, delay);
    });
    const appRequests = [
      readConfig, dispatch, "GET " + api + lock + "/installation", "POST " + api + "/app/installations/42/access_tokens"
    ];
    await withActionEnv(semaphoreActionEnv, () => withLockFetch(appRequests, async (url, request) => {
      const { pathname } = new URL(url);
      if (pathname === lock + "/installation") return jsonResponse(200, { id: 42 });
      if (pathname === "/app/installations/42/access_tokens") {
        mints.push(queueAtSignal ? "cleanup" : "acquire");
        if (!queueAtSignal && mints.length > 1) {
          // If dispatch starts a refresh, cancel during that mint instead of the poll.
          return new Promise((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
            queueMicrotask(cancel);
          });
        }
        return jsonResponse(201, {
          token: queueAtSignal ? "fresh" : "original",
          expires_at: new Date(now + (queueAtSignal ? 3600000 : 300001)).toISOString()
        });
      }
      if (pathname === lock + "/dispatches") {
        dispatches.push(request.headers.Authorization);
        return jsonResponse(401, { message: "Bad credentials" });
      }
      if (queueAtSignal && request.method === "GET" && pathname.endsWith("organization-builds.json")) {
        cleanupReads.push(request.headers.Authorization);
        if (cleanupReads.length === 1) return jsonResponse(503, { message: "unavailable" });
      }
      return fetchState(url, request);
    }, async () => {
      await assert.rejects(() => acquire(config), /exit 143/);
    }));
    assert.deepEqual(queueAtSignal, [queued.holderId]);
    assert.deepEqual({ cleanupReads, queue: store.state().queue.map((entry) => entry.holderId) },
      { cleanupReads: ["Bearer fresh", "Bearer fresh"], queue: [] });
    assert.deepEqual(mints, ["acquire", "cleanup"]);
    assert.deepEqual(dispatches, expired ? [] : ["Bearer original"]);
    assert.deepEqual(store.state().holders, [holderA, holderB]);
  });
}

test("request, cooldown and CAS conflicts stay inside the existing wait budget", async (t) => {
  for (const scenario of ["short deadline", "long poll", "lost queue write", "cooldown only", "other runner only"]) {
    await t.test(scenario, async (st) => {
      let now = Date.parse("2026-12-01T12:00:00Z");
      const holders = scenario === "cooldown only" ? [] : scenario === "other runner only" ? [holderB] : [holderA];
      const reserved = scenario === "cooldown only" ? [lifecycleReservation(holderA, {
        state: "cooldown", createdAt: new Date(now).toISOString(), availableAt: new Date(now + 10000).toISOString()
      })] : [];
      const { config, store, fetchState } = setup(accountHealthState(holders, [], reserved), {
        maxHolders: 1, rejectWrites: scenario === "lost queue write"
      });
      const budget = scenario === "long poll" ? 10000 : 600;
      config.timeoutMinutes = budget / 60000;
      config.pollSeconds = 10;
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const deadlines = [];
      const posts = [];
      const waits = [];
      st.mock.method(Date, "now", () => now);
      st.mock.method(Math, "random", () => 0);
      st.mock.method(AbortSignal, "timeout", (delay) => {
        deadlines.push(delay);
        return timeout(delay);
      });
      st.mock.method(global, "setTimeout", (fn, delay) => {
        waits.push(delay);
        now += delay;
        queueMicrotask(fn);
        return {};
      });
      await withActionEnv(semaphoreActionEnv, () => withLockFetch([readConfig, dispatch], async (url, request) => {
        if (request.method === "POST") {
          posts.push(url);
          now += 400;
          return new Response(null, { status: 204 });
        }
        return fetchState(url, request);
      }, async () => {
        await assert.rejects(() => acquire(config), /Timed out waiting/);
      }));
      const requested = ["short deadline", "long poll"].includes(scenario);
      assert.deepEqual(deadlines, requested ? [Math.min(budget, 3000)] : []);
      assert.equal(posts.length, requested ? 1 : 0);
      assert.deepEqual(waits, [budget - (requested ? 400 : 0)]);
      assert.deepEqual(store.state().holders, holders);
      assert.deepEqual(store.state().queue, []);
      assert.deepEqual(store.state().reservations, reserved);
    });
  }
});

test("overlapping scheduled and requested scans quarantine each terminal job once", async () => {
  let state = accountHealthState([holderA, holderB], [queued]);
  let writes = 0;
  let conflicts = 0;
  let scans = 0;
  let unblock;
  const bothReading = new Promise((resolve) => { unblock = resolve; });
  const fetch = async (url, request) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/heads/lock-state")) return jsonResponse(200, { object: { sha: "branch" } });
    if (pathname.includes("/actions/runs/")) {
      const id = Number(pathname.split("/").at(-1));
      if (id === 201) {
        if (++scans === 2) unblock();
        await bothReading;
      }
      return jsonResponse(200, { id, status: "completed", run_attempt: 1 });
    }
    const sha = "version-" + writes;
    if (request.method === "GET") {
      return jsonResponse(200, { sha, content: Buffer.from(JSON.stringify(state)).toString("base64") });
    }
    const body = JSON.parse(request.body);
    if (body.sha !== sha) {
      conflicts++;
      return jsonResponse(409, { message: "conflict" });
    }
    state = JSON.parse(Buffer.from(body.content, "base64").toString("utf8"));
    writes++;
    return jsonResponse(200, { content: { sha: "version-" + writes } });
  };
  const config = semaphoreConfig({ lockRepository, lockRepo, readerToken: "reader" });
  await withActionEnv({}, () => withLockFetch(runReads, fetch, () =>
    withImmediateTimers(() => Promise.all([reap(config), reap(config)]))));
  assert.ok(conflicts > 0);
  assert.equal(writes, 2);
  assert.deepEqual(state.holders, []);
  assert.deepEqual(state.queue, [queued]);
  assert.deepEqual(state.reservations.map((entry) => [entry.runnerId, entry.state]), [
    ["runner-a", "quarantine"], ["runner-b", "quarantine"]
  ]);
});
