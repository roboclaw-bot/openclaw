import assert from "node:assert/strict";
import test from "node:test";
import { buildConfig, scenario, validatePath, validateProbe, expectWindow } from "./driver.mjs";
import { fingerprint } from "./observe.mjs";
import { parseEndpoint, Parser, Tape, requestLabel, toolReceipts } from "./wire.mjs";
const runId = "test-run";
const ctx = [
  {
    role: "user",
    content:
      '## Recently Completed Subagents\n- run=test-run; delivery=consumed_privately; task_json="delivery=delivered;"\n',
  },
  { role: "user", content: "probe-token" },
];
const receipt = (name, id, value) => [
  { role: "assistant", tool_calls: [{ id, function: { name } }] },
  { role: "tool", tool_call_id: id, content: JSON.stringify(value) },
];
const result = {
  status: "ok",
  action: "list",
  recent: [{ runId, deliveryStatus: "consumed_privately" }],
};

test("loopback only: no DNS, credentials, query or alternate route", () => {
  for (const u of [
    "https://example.test/v1",
    "http://localhost:9999/v1?key=x",
    "http://x@localhost:9999/v1",
    "http://localhost:80/v1",
    "http://127.0.0.1:8888/other",
  ])
    assert.throws(() => parseEndpoint(u));
  assert.equal(parseEndpoint("http://localhost:8080/v1"), 8080);
});
test("runtime token bound to correct run, not a task or response", () => {
  assert.equal(requestLabel(ctx, runId, "probe-token"), "consumed_privately");
  assert.throws(() => requestLabel(ctx, "different", "probe-token"));
  assert.throws(() =>
    requestLabel([{ ...ctx[0], role: "assistant" }, ctx[1]], runId, "probe-token"),
  );
  assert.throws(() => requestLabel(ctx, runId, "wrong-marker"));
});
test("structured receipts require correlated named tool returns and a fresh call", () => {
  assert.deepEqual(toolReceipts(receipt("read", "other", result)), []);
  const tape = new Tape();
  tape.output("parent", [{ name: "sessions_spawn", id: "first", args: "{}" }], "");
  tape.input("parent", {
    messages: receipt("sessions_spawn", "first", {
      status: "accepted",
      runId,
      completionTarget: "parent",
      childSessionKey: "test-child",
    }),
  });
  const p = tape.probe("probe-token");
  tape.input("parent", { messages: [...ctx, ...receipt("subagents", "stale", result)] });
  assert.equal(p.list, undefined);
  tape.output("parent", [{ name: "subagents", id: "new", args: '{"action":"list"}' }], "");
  tape.input("parent", { messages: [...ctx, ...receipt("subagents", "new", result)] });
  assert.equal(validateProbe(p, scenario("D")).structuredList, "consumed_privately");
  assert.throws(() => validateProbe(p, scenario("A")));
});
test("rejects historical runtime sections without a current matching row", () => {
  assert.throws(() =>
    requestLabel([...ctx, { role: "user", content: "second-probe" }], runId, "second-probe"),
  );
  assert.throws(() =>
    requestLabel(
      [
        ...ctx,
        { role: "assistant", content: "previous answer" },
        { role: "user", content: "second-probe" },
      ],
      runId,
      "second-probe",
    ),
  );
});
test("silent completion requires fresh parent receipt of the exact child answer", () => {
  const handoff = () => {
    const tape = new Tape();
    tape.expectChild("CHILD-123", true);
    tape.output("child", [], "CHILD-123");
    return tape;
  };
  const missing = handoff();
  assert.throws(() =>
    missing.input("parent", {
      messages: [
        { role: "user", content: "Reply with exactly CHILD-123." },
        { role: "assistant", content: "START" },
        { role: "user", content: "finished" },
      ],
    }),
  );
  const wrong = new Tape();
  wrong.expectChild("CHILD-123", true);
  assert.throws(() => wrong.output("child", [], "different"));
  const withTool = handoff();
  withTool.input("parent", {
    messages: [
      { role: "user", content: "Child result:\n<prompt-data>\nCHILD-123\n</prompt-data>" },
    ],
  });
  assert.throws(() =>
    withTool.output(
      "parent",
      [{ name: "subagents", id: "bad", args: '{"action":"list"}' }],
      "NO_REPLY",
    ),
  );
  const valid = handoff();
  valid.input("parent", {
    messages: [
      { role: "user", content: "Child result:\n<prompt-data>\nCHILD-123\n</prompt-data>" },
    ],
  });
  valid.output("parent", [], "NO_REPLY");
  assert.equal(valid.handoffVerified, true);
});
test("rejects duplicate, wrong-action and uncorrelated list probes", () => {
  const newProbe = () => {
    const tape = new Tape();
    tape.runId = runId;
    tape.probe("probe-token");
    tape.input("parent", { messages: ctx });
    return tape;
  };
  const list = { name: "subagents", id: "new", args: '{"action":"list"}' };
  for (const calls of [
    [list, { ...list, id: "second" }],
    [{ ...list, args: '{"action":"kill"}' }],
    [{ ...list, name: "message" }],
  ]) {
    assert.throws(() => newProbe().output("parent", calls, ""));
  }
  const tape = newProbe();
  tape.output("parent", [list], "");
  assert.throws(() =>
    tape.input("parent", { messages: [...ctx, ...receipt("subagents", "wrong", result)] }),
  );
  const repeat = newProbe();
  repeat.output("parent", [list], "");
  repeat.input("parent", { messages: [...ctx, ...receipt("subagents", "new", result)] });
  assert.throws(() => repeat.output("parent", [{ ...list, id: "again" }], ""));
});
test("partial streaming unicode and split tool arguments stay intact", () => {
  const parser = new Parser(true);
  const events = [
    { content: "café" },
    { tool_calls: [{ index: 0, id: "one", function: { name: "subagents", arguments: '{"act' } }] },
    { tool_calls: [{ index: 0, function: { arguments: 'ion":"list"}' } }] },
  ];
  const wire = Buffer.from(
    events
      .map(
        (delta, i) =>
          "data: " +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: i === 2 ? "tool_calls" : null }],
          }) +
          "\r\n\r\n",
      )
      .join("") + "data: [DONE]\n\n",
  );
  for (const byte of wire) parser.push(Buffer.from([byte]));
  const parsed = parser.finish();
  assert.equal(parsed.answer, "café");
  assert.equal(parsed.calls[0].args, '{"action":"list"}');
  assert.throws(() => new Parser(true).finish());
});
test("silent completion cannot hide progress, replay, failure or a reaction", () => {
  const post = {
    method: "chat.postMessage",
    text: "FINAL-mark",
    channel: "fixture",
    accepted: true,
    changed: true,
  };
  const slack = { channelId: "fixture", reactions: () => ["white_check_mark"] };
  for (const id of ["D", "Y", "S", "I"]) {
    assert.throws(() => expectWindow(scenario(id), [post], slack));
    assert.deepEqual(expectWindow(scenario(id), [], slack), { count: 0 });
  }
  for (const id of ["A", "V"]) {
    assert.equal(expectWindow(scenario(id), [post], slack, "a", "mark").count, 1);
    assert.throws(() => expectWindow(scenario(id), [post, post], slack, "a", "mark"));
  }
  const rx = { ...post, method: "reactions.add", name: "white_check_mark", ts: "seed" };
  assert.equal(expectWindow(scenario("R"), [rx], slack, "seed").after, 1);
  assert.throws(() => expectWindow(scenario("R"), [rx], { ...slack, reactions: () => [] }, "seed"));
  assert.throws(() => expectWindow(scenario("R"), [{ ...rx, changed: false }], slack, "seed"));
});
test("a wake must be bound to the actual private child, not just a model yield request", () => {
  const tape = {
    runId,
    childRequests: 1,
    childAnswers: 1,
    target: "parent",
    calls: [{ name: "sessions_spawn", native: true, private: true }, { name: "sessions_yield" }],
  };
  const stored = {
    ref: fingerprint(runId),
    type: "published",
    private: true,
    settled: true,
    silent: true,
    terminal: true,
    ok: true,
  };
  const wake = {
    ref: fingerprint(runId),
    type: "wake",
    private: true,
    delivered: true,
    yieldBatch: true,
  };
  assert.throws(() => validatePath(scenario("Y"), tape, [stored]));
  assert.throws(() => validatePath(scenario("Y"), tape, [stored, { ...wake, ref: "test-other" }]));
  assert.equal(validatePath(scenario("Y"), tape, [stored, wake]).resumed, true);
});
test("runtime config pins model, separates child traffic and has no fallback or shell grant", () => {
  const cfg = buildConfig({
    model: "fixture",
    context: 32768,
    sc: scenario("D"),
    wire: { parent: "parent", child: "child" },
    slack: {},
  });
  assert.deepEqual(cfg.agents.defaults.model.fallbacks, []);
  assert.notEqual(cfg.agents.defaults.model.primary, cfg.agents.defaults.subagents.model);
  assert.equal(cfg.tools.allow.includes("exec"), false);
  assert.equal(cfg.tools.allow.includes("message"), false);
  assert.equal(cfg.gateway.bind, "loopback");
});
