import assert from "node:assert/strict";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { attachObserver, fingerprint } from "./observe.mjs";

const fixture =
  "(()=>{function resolvePrivateCompletionDeliveryResult(a){const status=a.status;return status}function resolveRequesterDeliveryOutcome(a,b){return a.length&&b.delivered}function direct(d,v){const t=resolveRequesterDeliveryOutcome([d],v);return t}function wake(w,v){const dispatchPrepared=true;const e=resolveRequesterDeliveryOutcome(w,v);return e&&dispatchPrepared}function publishSubagentRunsAfterAtomicStore(map){const n=map.size;return n}function rememberRestoredSubagentRunNotification(row){const s=row.runId;return s}return {direct,wake,resolvePrivateCompletionDeliveryResult,publishSubagentRunsAfterAtomicStore,rememberRestoredSubagentRunNotification}})()";

test("isolated frame records decision inputs, never transcript or raw identities", () => {
  let stops = 0;
  const events = [];
  const end = attachObserver({
    matches: (x) => x === "observer-fixture.js",
    emit: (e) => events.push(e),
    stop: () => {
      stops++;
    },
  });
  try {
    const f = runInThisContext(fixture, { filename: "observer-fixture.js" });
    const item = {
      runId: "synthetic-child",
      completionTarget: "parent",
      requesterSettleWake: { requesterYieldBatch: true },
      delivery: { status: "pending", requesterDelivery: { state: "consumed" } },
    };
    const out = { delivered: true, requesterVisibleFinalDelivered: false };
    const input = {
      status: "ok",
      inputProcessingCompleted: false,
      result: {
        meta: {
          agentMeta: { agentHarnessId: "openclaw" },
          toolSummary: { tools: ["exec", "message", "synthetic-secret"] },
        },
      },
    };
    f.resolvePrivateCompletionDeliveryResult(input);
    assert.equal(f.direct(item, out), true);
    assert.equal(stops, 0);
    input.inputProcessingCompleted = true;
    f.resolvePrivateCompletionDeliveryResult(input);
    f.direct(item, out);
    f.wake([item], out);
    item.delivery.status = "delivered";
    f.direct(item, out);
    assert.deepEqual(
      events.filter((x) => x.type === "private").map((x) => x.completed),
      [false, true],
    );
    assert.equal(events.find((x) => x.type === "wake")?.yieldBatch, true);
    assert.equal(events.find((x) => x.type === "before")?.ref, fingerprint(item.runId));
    f.publishSubagentRunsAfterAtomicStore(new Map([[item.runId, item]]));
    f.rememberRestoredSubagentRunNotification(item);
    assert.equal(events.find((x) => x.type === "restored")?.settled, true);
    assert.equal(events.find((x) => x.type === "published")?.settled, true, JSON.stringify(events));
    assert.equal(stops, 1);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-/);
  } finally {
    end();
  }
});
