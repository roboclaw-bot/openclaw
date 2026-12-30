import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import test from "node:test";
import { startSlack } from "./slack.mjs";

const host = "127.0.0.1";
const other = "C9999999999";
const emoji = "white_check_mark";

function api(slack, method, data = {}, options = {}) {
  const body =
    options.raw ?? (options.form ? new URLSearchParams(data).toString() : JSON.stringify(data));
  const url = new URL(slack.apiUrl);
  assert.equal(url.hostname, host);
  assert.equal(url.pathname, "/api/");
  const headers = {
    "content-type": options.form
      ? "application/x-www-form-urlencoded; charset=utf-8"
      : "application/json",
    "content-length": Buffer.byteLength(body),
  };
  if (!options.anonymous) headers.authorization = "Bearer " + slack.slackConfig.botToken;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port: url.port,
        method: "POST",
        path: url.pathname + method,
        headers,
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      (response) => {
        let raw = "";
        response.on("data", (chunk) => {
          raw += chunk;
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error("unexpected fixture response"));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function setup(t, { failure, status = 200, response = "", tamper = false } = {}) {
  const received = [];
  const receiver = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const timestamp = req.headers["x-slack-request-timestamp"];
    const signature = req.headers["x-slack-signature"];
    const signed = (value) =>
      "v0=" +
      createHmac("sha256", slack.slackConfig.signingSecret)
        .update(["v0", timestamp, value].join(":"))
        .digest("hex");
    const inbound = JSON.parse(raw);
    const { event } = inbound;
    const valid =
      req.socket.remoteAddress === host &&
      req.url === "/slack/events" &&
      req.method === "POST" &&
      req.headers["content-type"] === "application/json" &&
      Math.abs(Number(timestamp) - Date.now() / 1000) < 30 &&
      inbound.event_time === Number(timestamp) &&
      signature === signed(tamper ? raw + " " : raw) &&
      !req.headers.authorization &&
      !raw.includes(slack.slackConfig.botToken) &&
      !raw.includes(slack.slackConfig.signingSecret) &&
      event?.user === slack.ownerId &&
      event?.channel === slack.channelId &&
      event?.type === "message" &&
      event.channel_type === "channel" &&
      event.ts === event.event_ts &&
      event.team === inbound.team_id &&
      inbound.type === "event_callback" &&
      !event.bot_id &&
      !event.thread_ts &&
      !event.subtype;
    received.push({ inbound, valid, initial: slack.reactions(event.ts).length });
    if (status === 307) res.setHeader("location", "/unexpected");
    res.writeHead(valid ? status : 401);
    res.end(response);
  });
  receiver.listen(0, host);
  await once(receiver, "listening");
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const slack = await startSlack({ gatewayPort: receiver.address().port });
  t.after(async () => {
    const closing = slack.close();
    assert.equal(closing, slack.close());
    if (failure) await assert.rejects(closing, failure);
    else await closing;
  });
  const call = (method, data, opts) => api(slack, method, data, opts);
  const auth = await call("auth.test", {}, { raw: "" });
  assert.equal(auth.ok, true);
  return { slack, auth, call, received, channel: slack.channelId };
}

test("signed owner input, automatic single-room policy and non-enterprise discovery", async (t) => {
  const { slack, received, auth, call, channel } = await setup(t);
  const cfg = slack.slackConfig;
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, "http");
  assert.equal(cfg.webhookPath, "/slack/events");
  assert.equal(cfg.postAs, "bot");
  assert.equal(cfg.groupPolicy, "allowlist");
  assert.equal(cfg.dmPolicy, "disabled");
  assert.deepEqual(cfg.allowFrom, [slack.ownerId]);
  assert.deepEqual(cfg.channels, {
    [channel]: { enabled: true, requireMention: false, users: [slack.ownerId] },
  });
  assert.deepEqual(slack.ownerAllowFrom, ["slack:" + slack.ownerId]);
  assert.equal(cfg.streaming.mode, "off");
  assert.equal(cfg.replyToMode, "off");
  assert.equal(cfg.actions.reactions, true);
  assert.equal(cfg.ackReaction + cfg.typingReaction, "");
  assert.deepEqual(slack.messages.groupChat, {
    visibleReplies: "automatic",
    unmentionedInbound: "user_request",
  });
  assert.equal(slack.messages.ackReactionScope, "off");
  assert.equal(slack.messages.statusReactions.enabled, false);
  assert.ok(auth.is_enterprise_install === false && auth.bot_id && auth.user_id !== slack.ownerId);
  assert.ok(auth.response_metadata.scopes.includes("reactions:write"));
  const info = await call("conversations.info", { channel }, { form: true });
  assert.ok(info.channel.id === channel && info.channel.is_member && info.channel.is_channel);
  assert.equal(info.channel.context_team_id, auth.team_id);
  const owner = await call("users.info", { user: slack.ownerId });
  assert.ok(
    owner.user.id === slack.ownerId && !owner.user.is_bot && owner.user.team_id === auth.team_id,
  );
  assert.equal((await call("users.info", { user: "U9999999999" })).error, "user_not_found");
  assert.equal((await call("conversations.info", { channel: other })).error, "channel_not_found");
  assert.deepEqual((await call("conversations.members", { channel })).members, [
    slack.ownerId,
    auth.user_id,
  ]);
  assert.deepEqual((await call("conversations.list")).channels, [info.channel]);
  assert.equal((await call("bots.info", { bot: auth.bot_id })).bot.user_id, auth.user_id);
  assert.equal(slack.discovery()["conversations.info"], 1);
  const input = randomUUID();
  const ts = await slack.post(input);
  const next = await slack.post(input);
  assert.match(ts, /^\d{10}\.\d{6}$/);
  assert.ok(next > ts);
  assert.equal(received.length, 2);
  assert.ok(received.every(({ valid, initial }) => valid && !initial));
  const [first, second] = received.map(({ inbound }) => inbound);
  assert.ok(first.event.text === input && first.event.ts === ts && second.event.ts === next);
  assert.ok(first.event_id && first.event_id !== second.event_id);
  assert.ok(first.event.client_msg_id && first.event.client_msg_id !== second.event.client_msg_id);
  assert.equal(first.api_app_id, auth.app_id);
  assert.deepEqual(first.authorizations, [
    { team_id: auth.team_id, user_id: auth.user_id, is_bot: true, is_enterprise_install: false },
  ]);
  assert.deepEqual(slack.snapshot(), []);
  slack.assertHealthy();
});

test("one accepted reaction, not two successes; readback is independent per seed", async (t) => {
  const { slack, channel, call, auth } = await setup(t);
  const ts = await slack.post(randomUUID());
  const next = await slack.post(randomUUID());
  const target = { channel, timestamp: ts, name: emoji };
  const get = async () =>
    (await call("reactions.get", { channel, timestamp: ts, full: true })).message.reactions;
  assert.deepEqual(await get(), []);
  const add = (args) => call("reactions.add", args, { form: true });
  const result = await Promise.all([add(target), add(target)]);
  assert.equal(result.filter((x) => x.ok).length, 1);
  assert.equal(result.filter((x) => x.error === "already_reacted").length, 1);
  assert.deepEqual(await get(), [{ name: emoji, count: 1, users: [auth.user_id] }]);
  assert.deepEqual(slack.reactions(next), []);
  slack.reactions(ts).pop();
  assert.deepEqual(slack.reactions(ts), [emoji]);
  const event = { method: "reactions.add", channel, ts, name: emoji };
  const copied = slack.snapshot();
  copied[0].changed = false;
  copied.pop();
  assert.deepEqual(slack.snapshot(), [
    { ...event, accepted: true, changed: true },
    { ...event, accepted: false, changed: false },
  ]);
  assert.equal((await add({ ...target, channel: other })).error, "channel_not_found");
  assert.equal(
    (await add({ ...target, timestamp: "1800000000.999999" })).error,
    "message_not_found",
  );
  assert.equal((await add({ channel, ts, name: emoji })).error, "message_not_found");
  assert.equal((await add({ ...target, name: ":bad:" })).error, "invalid_arguments");
  assert.deepEqual(slack.reactions(ts), [emoji]);
  assert.equal((await call("reactions.remove", target)).ok, true);
  assert.equal((await call("reactions.remove", target)).error, "no_reaction");
  assert.deepEqual(slack.reactions(ts), []);
  assert.deepEqual(await get(), []);
  assert.equal(slack.snapshot().length, 8);
  assert.deepEqual(
    slack
      .snapshot()
      .filter((item) => item.accepted || item.changed)
      .map((item) => item.method),
    ["reactions.add", "reactions.remove"],
  );
});

test("post, attachment, edit, no-op and delete track bot ownership and message state", async (t) => {
  const { slack, channel, call } = await setup(t);
  const seed = await slack.post(randomUUID());
  const marker = randomUUID();
  const post = await call(
    "chat.postMessage",
    { channel, text: marker, token: slack.slackConfig.botToken },
    { form: true, anonymous: true },
  );
  assert.ok(post.ok && post.ts !== seed && post.message.text === marker);
  assert.ok(slack.snapshot()[0].text === marker);
  const target = { channel, ts: post.ts };
  const change = { ...target, text: randomUUID(), attachments: [{ text: randomUUID() }] };
  assert.equal((await call("chat.update", change)).ok, true);
  assert.equal((await call("chat.update", change)).ok, true);
  const history = await call("conversations.history", { channel, oldest: seed });
  assert.equal(history.messages.length, 1);
  assert.ok(
    history.messages[0].text === change.text && history.messages[0].attachments.length === 1,
  );
  assert.equal((await call("chat.delete", { channel, ts: seed })).error, "not_authorized");
  assert.equal((await call("chat.update", { ...change, ts: seed })).error, "not_authorized");
  assert.equal(
    (await call("chat.delete", { ...target, channel: other })).error,
    "channel_not_found",
  );
  assert.equal((await call("chat.delete", target)).ok, true);
  assert.equal((await call("chat.delete", target)).error, "message_not_found");
  assert.throws(() => slack.reactions(post.ts), /unknown Slack message/);
  const events = slack.snapshot();
  assert.equal(events[1].name, "attachments");
  assert.deepEqual(
    events.map(({ method, accepted, changed }) => [method, accepted, changed]),
    [
      ["chat.postMessage", true, true],
      ["chat.update", true, true],
      ["chat.update", true, false],
      ["chat.delete", false, false],
      ["chat.update", false, false],
      ["chat.delete", false, false],
      ["chat.delete", true, true],
      ["chat.delete", false, false],
    ],
  );
});

test("stream writes cannot hide as discovery or continue after stop", async (t) => {
  const { slack, channel, call, auth } = await setup(t);
  const seed = await slack.post(randomUUID());
  const a = randomUUID();
  const b = randomUUID();
  const start = {
    channel,
    thread_ts: seed,
    markdown_text: a,
    recipient_team_id: auth.team_id,
    recipient_user_id: slack.ownerId,
  };
  const stream = await call("chat.startStream", start);
  const target = { channel, ts: stream.ts };
  const append = { ...target, chunks: JSON.stringify([{ type: "markdown_text", text: b }]) };
  assert.equal((await call("chat.appendStream", append, { form: true })).ok, true);
  assert.equal((await call("chat.stopStream", target)).ok, true);
  assert.equal((await call("chat.appendStream", append)).error, "message_not_in_streaming_state");
  const history = await call("conversations.replies", { channel, ts: seed });
  assert.ok(history.messages.length === 2 && history.messages[1].text === a + b);
  assert.deepEqual(
    slack.snapshot().map(({ method, accepted, ts }) => [method, accepted, ts]),
    [
      ["chat.startStream", true, stream.ts],
      ["chat.appendStream", true, stream.ts],
      ["chat.stopStream", true, stream.ts],
      ["chat.appendStream", false, stream.ts],
    ],
  );
});

test("conflicting channel, workspace, user and timestamp never mutate the requested target", async (t) => {
  const { slack, channel, call } = await setup(t);
  const ts = await slack.post(randomUUID());
  const start = { channel, thread_ts: ts, markdown_text: randomUUID() };
  for (const override of [
    { recipient_user_id: "U9999999999" },
    { recipient_team_id: "T9999999999" },
    { channel_id: other },
    { user: slack.ownerId },
  ]) {
    assert.equal(
      (await call("chat.startStream", { ...start, ...override })).error,
      "invalid_target",
    );
  }
  const reaction = { channel, timestamp: ts, ts, name: emoji };
  assert.equal((await call("reactions.add", reaction)).error, "invalid_arguments");
  assert.deepEqual(slack.reactions(ts), []);
  assert.ok(
    slack.snapshot().length === 5 && slack.snapshot().every((e) => !e.changed && !e.accepted),
  );
});

for (const [method, extra, opts, reason] of [
  ["files.getUploadURLExternal", {}, {}, "unsupported_effect"],
  ["assistant.threads.setStatus", {}, {}, "unsupported_effect"],
  ["unknown.write", {}, {}, "unsupported_effect"],
  ["chat.postMessage", { files: [] }, {}, "unsupported_effect"],
  ["reactions.add", {}, { anonymous: true }, "invalid_auth"],
  ["reactions.add", { token: randomUUID() }, {}, "invalid_auth"],
  ["reactions.add", { team_id: "T9999999999" }, {}, "team_not_found"],
  ["reactions.add", {}, { form: true, raw: "channel=X&channel=Y" }, "invalid_payload"],
  ["chat.postMessage", {}, { raw: "x".repeat(65537) }, "invalid_payload"],
]) {
  test(
    "fatal, observable rejection: " + method + " / " + reason + (opts.anonymous ? " missing" : ""),
    async (t) => {
      const failure = new RegExp(reason);
      const { slack, channel, call } = await setup(t, { failure });
      const ts = await slack.post(randomUUID());
      const result = await call(method, { channel, timestamp: ts, name: emoji, ...extra }, opts);
      assert.equal(result.error, reason);
      assert.throws(slack.assertHealthy, failure);
      assert.deepEqual(slack.reactions(ts), []);
      const snapshot = slack.snapshot();
      assert.equal(snapshot.length, 1);
      assert.ok(snapshot[0].method === method && !snapshot[0].accepted && !snapshot[0].changed);
      assert.equal(
        (await call("reactions.add", { channel, timestamp: ts, name: emoji })).ok,
        false,
      );
      assert.deepEqual(slack.reactions(ts), []);
      await assert.rejects(slack.post(randomUUID()), failure);
    },
  );
}

test("one changed byte invalidates the inbound signature; a rejected seed cannot be reused", async (t) => {
  const failure = /inbound_not_acknowledged/;
  const { slack, received } = await setup(t, { failure, tamper: true });
  await assert.rejects(slack.post(randomUUID()), failure);
  assert.ok(received.length === 1 && !received[0].valid);
  assert.throws(() => slack.reactions(received[0].inbound.event.ts), /unknown Slack message/);
});

test("request overflow invalidates evidence instead of truncating the effect history", async (t) => {
  const failure = /request_limit/;
  const { slack, call, channel } = await setup(t, { failure });
  const ts = await slack.post(randomUUID());
  for (let i = 0; i < 511; i++) {
    assert.ok((await call("auth.test")).ok);
  }
  assert.deepEqual(slack.snapshot(), []);
  const result = await call("reactions.add", { channel, timestamp: ts, name: emoji });
  assert.equal(result.error, "request_limit");
  assert.throws(slack.snapshot, failure);
  assert.deepEqual(slack.reactions(ts), []);
});

for (const [status, response] of [
  [307, ""],
  [401, ""],
  [200, '{"ok":false}'],
  [200, "x".repeat(1025)],
]) {
  test(
    "no false ingress acknowledgment or redirect: " + status + " / " + response.length,
    async (t) => {
      const failure = /inbound_not_acknowledged/;
      const { slack, received } = await setup(t, { failure, status, response });
      await assert.rejects(slack.post(randomUUID()), failure);
      assert.equal(received.length, 1);
      assert.throws(() => slack.reactions(received[0].inbound.event.ts), /unknown Slack message/);
      assert.deepEqual(slack.snapshot(), []);
    },
  );
}

test("reject unsafe destinations, startup without discovery, blank/oversized inputs and calls after close", async (t) => {
  for (const gatewayPort of [0, 80, -1, 65536, 1000.1, "8080", null, undefined]) {
    await assert.rejects(startSlack({ gatewayPort }), /invalid loopback gateway port/);
  }
  const { slack, received } = await setup(t);
  const another = await startSlack({ gatewayPort: Number(new URL(slack.apiUrl).port) });
  try {
    assert.ok(slack.slackConfig.botToken !== another.slackConfig.botToken);
    assert.ok(slack.slackConfig.signingSecret !== another.slackConfig.signingSecret);
    await assert.rejects(another.post(randomUUID()), /bot not discovered/);
  } finally {
    await another.close();
  }
  for (const value of ["", " ", {}, "x".repeat(40001)]) {
    await assert.rejects(slack.post(value), /invalid synthetic Slack input/);
  }
  assert.equal(received.length, 0);
  await slack.close();
  await assert.rejects(slack.post(randomUUID()), /closed/);
});
