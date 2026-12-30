import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";

const host = "127.0.0.1";
const webhookPath = "/slack/events";
const channelId = "C0123456789";
const ownerId = "U0123456789";
const botUserId = "U0987654321";
const botId = "B0987654321";
const appId = "A0987654321";
const teamId = "T0123456789";
const scopes = [
  "channels:read",
  "channels:history",
  "users:read",
  "chat:write",
  "reactions:read",
  "reactions:write",
];
const room = {
  id: channelId,
  name: "fixture",
  context_team_id: teamId,
  is_channel: true,
  is_member: true,
  is_archived: false,
  is_private: false,
  is_im: false,
  is_mpim: false,
  is_group: false,
};
const members = [
  { id: ownerId, team_id: teamId, name: "fixture-owner", is_bot: false, deleted: false },
  {
    id: botUserId,
    team_id: teamId,
    name: "fixture-bot",
    is_bot: true,
    deleted: false,
    profile: { bot_id: botId, api_app_id: appId },
  },
];
const reads = new Set([
  "auth.test",
  "auth.scopes",
  "apps.permissions.info",
  "users.info",
  "users.list",
  "bots.info",
  "conversations.info",
  "conversations.list",
  "conversations.members",
  "conversations.history",
  "conversations.replies",
  "reactions.get",
]);
const emptyPage = { response_metadata: { next_cursor: "" } };
const reject = (error) => ({ ok: false, error });
const validText = (text) => typeof text === "string" && Buffer.byteLength(text) <= 40_000;
const validTs = (ts) => typeof ts === "string" && /^\d{10}\.\d{6}$/.test(ts);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function parseRequest(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 65_536) throw new Error("request too large");
    chunks.push(chunk);
  }
  if (!bytes) return {};
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const type = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    const body = JSON.parse(raw);
    if (isRecord(body)) return body;
  }
  if (type === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(raw);
    const body = Object.fromEntries(params);
    if (Object.keys(body).length === params.size) return body;
  }
  throw new Error("invalid Slack request");
}

function submit(port, body, signingSecret, timestamp) {
  const signature = createHmac("sha256", signingSecret)
    .update("v0:" + timestamp + ":" + body)
    .digest("hex");
  return new Promise((resolve, rejectPost) => {
    const fail = () => rejectPost(new Error("Slack event was not acknowledged"));
    const req = request(
      {
        host,
        port,
        path: webhookPath,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(5_000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": "v0=" + signature,
        },
      },
      (res) => {
        let ack = "";
        res.on("error", fail);
        res.on("data", (chunk) => {
          if (ack.length + chunk.length > 1024) {
            fail();
            res.destroy();
          } else {
            ack += chunk;
          }
        });
        res.on("end", () => {
          if (
            res.statusCode !== 200 ||
            !res.complete ||
            !["", "OK", '{"ok":true}'].includes(ack.trim())
          ) {
            fail();
            return;
          }
          resolve();
        });
      },
    );
    req.on("error", fail);
    req.end(body);
  });
}

function visibleMessage(row) {
  const { reactions, streaming, ...fields } = row;
  return {
    ...fields,
    reactions: [...reactions].map((name) => ({ name, users: [botUserId], count: 1 })),
  };
}

function discover(method, body, rows) {
  const row = rows.get(body.timestamp);
  switch (method) {
    case "auth.test":
      return {
        ok: true,
        team_id: teamId,
        team: "Fixture",
        url: "https://example.test/",
        user_id: botUserId,
        user: members[1].name,
        bot_id: botId,
        app_id: appId,
        is_enterprise_install: false,
        response_metadata: { scopes },
      };
    case "auth.scopes":
    case "apps.permissions.info":
      return { ok: true, scopes };
    case "users.info": {
      const user = members.find((entry) => entry.id === body.user);
      return user ? { ok: true, user } : reject("user_not_found");
    }
    case "users.list":
      return { ok: true, members, ...emptyPage };
    case "bots.info":
      return body.bot === botId
        ? { ok: true, bot: { id: botId, user_id: botUserId, app_id: appId } }
        : reject("bot_not_found");
    case "conversations.list":
      return { ok: true, channels: [room], ...emptyPage };
  }
  if (body.channel !== channelId) return reject("channel_not_found");
  switch (method) {
    case "conversations.info":
      return { ok: true, channel: room };
    case "conversations.members":
      return { ok: true, members: members.map((entry) => entry.id), ...emptyPage };
    case "reactions.get":
      return row
        ? { ok: true, type: "message", channel: channelId, message: visibleMessage(row) }
        : reject("message_not_found");
    case "conversations.history":
    case "conversations.replies": {
      const thread = method === "conversations.replies";
      if (thread && !rows.has(body.ts)) return reject("thread_not_found");
      const limit = Number(body.limit ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || body.cursor)
        return reject("invalid_arguments");
      const inclusive = String(body.inclusive) === "true";
      const messages = [...rows.values()].filter(
        ({ ts, thread_ts }) =>
          (thread ? ts === body.ts || thread_ts === body.ts : !thread_ts) &&
          (!body.oldest || ts > body.oldest || (inclusive && ts === body.oldest)) &&
          (!body.latest || ts < body.latest || (inclusive && ts === body.latest)),
      );
      if (!thread) messages.reverse();
      return {
        ok: true,
        messages: messages.slice(0, limit).map(visibleMessage),
        has_more: messages.length > limit,
        ...emptyPage,
      };
    }
    default:
      throw new Error("unsupported read");
  }
}

function listField(value) {
  const list = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(list) || !list.every(isRecord)) throw new Error("invalid Slack list");
  return list;
}

function updateMessage(method, body, event, rows, nextTs) {
  const create = method === "chat.postMessage" || method === "chat.startStream";
  const stream = method.endsWith("Stream");
  const prev = rows.get(body.ts);
  if (create) {
    if (body.ts !== undefined || (body.thread_ts !== undefined && !rows.has(body.thread_ts))) {
      return reject("thread_not_found");
    }
  } else {
    if (!prev) return reject("message_not_found");
    if (prev.user !== botUserId) return reject("not_authorized");
    if (method === "chat.delete") {
      rows.delete(body.ts);
      event.changed = true;
      return { ok: true, channel: channelId, ts: body.ts };
    }
    if (stream !== prev.streaming) return reject("message_not_in_streaming_state");
  }
  const row = create
    ? {
        type: "message",
        user: botUserId,
        bot_id: botId,
        app_id: appId,
        channel: channelId,
        ts: nextTs(),
        text: "",
        reactions: new Set(),
        streaming: stream,
        ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}),
      }
    : { ...prev };
  if (stream) {
    if (!row.thread_ts) return reject("thread_not_found");
    const chunks = listField(body.chunks ?? []);
    if (chunks.some((chunk) => chunk.type !== "markdown_text" || !validText(chunk.text))) {
      throw new Error("unsupported stream chunk");
    }
    if (body.markdown_text !== undefined && !validText(body.markdown_text))
      return reject("invalid_arguments");
    const delta = (body.markdown_text ?? "") + chunks.map((item) => item.text).join("");
    row.text += delta;
    event.text = delta;
    row.streaming = method !== "chat.stopStream";
  } else {
    if (body.text !== undefined) row.text = body.text;
    if (body.metadata !== undefined) {
      row.metadata = typeof body.metadata === "string" ? JSON.parse(body.metadata) : body.metadata;
    }
  }
  for (const key of ["blocks", "attachments"]) {
    if (body[key] !== undefined) row[key] = listField(body[key]);
    if (row[key]?.length) event.name = key;
  }
  if (!validText(row.text) || (!stream && !row.text.trim() && !event.name))
    return reject("no_text");
  event.ts = row.ts;
  event.changed = create || JSON.stringify(prev) !== JSON.stringify(row);
  rows.set(row.ts, row);
  return { ok: true, channel: channelId, ts: row.ts, message: visibleMessage(row) };
}

function applyEffect(method, body, event, rows, nextTs) {
  if (body.channel !== channelId) return reject("channel_not_found");
  if (
    (body.channel_id !== undefined && body.channel_id !== channelId) ||
    (body.recipient_user_id !== undefined && body.recipient_user_id !== ownerId) ||
    (body.recipient_team_id !== undefined && body.recipient_team_id !== teamId) ||
    body.user !== undefined ||
    body.as_user === true ||
    body.as_user === "true"
  ) {
    return reject("invalid_target");
  }
  if (method === "reactions.add" || method === "reactions.remove") {
    const row = rows.get(body.timestamp);
    if (!row) return reject("message_not_found");
    if (
      !event.name ||
      body.ts !== undefined ||
      body.thread_ts !== undefined ||
      body.file !== undefined ||
      body.file_comment !== undefined
    ) {
      return reject("invalid_arguments");
    }
    if (method === "reactions.add") {
      if (row.reactions.has(event.name)) return reject("already_reacted");
      row.reactions.add(event.name);
    } else if (!row.reactions.delete(event.name)) {
      return reject("no_reaction");
    }
    event.changed = true;
    return { ok: true };
  }
  if (
    body.timestamp !== undefined ||
    (body.ts !== undefined &&
      body.thread_ts !== undefined &&
      rows.get(body.ts)?.thread_ts !== body.thread_ts)
  ) {
    return reject("invalid_arguments");
  }
  return updateMessage(method, body, event, rows, nextTs);
}

const writes = new Set([
  "chat.postMessage",
  "chat.update",
  "chat.delete",
  "chat.startStream",
  "chat.appendStream",
  "chat.stopStream",
  "reactions.add",
  "reactions.remove",
]);

export async function startSlack({ gatewayPort }) {
  if (!Number.isInteger(gatewayPort) || gatewayPort < 1024 || gatewayPort > 65535) {
    throw new RangeError("invalid loopback gateway port");
  }
  const botToken = "xoxb-fixture-" + randomBytes(24).toString("hex");
  const signingSecret = randomBytes(24).toString("hex");
  const events = [];
  const counts = new Map();
  const rows = new Map();
  let lastMicros = 0;
  let inputs = 0;
  let calls = 0;
  let pending = 0;
  let failure;
  let closing;
  const nextTs = () => {
    lastMicros = Math.max(lastMicros + 1, Date.now() * 1000);
    return Math.floor(lastMicros / 1e6) + "." + String(lastMicros % 1e6).padStart(6, "0");
  };
  function fatal(code) {
    failure ??= new Error("Slack fixture invalid: " + code);
    return reject(code);
  }
  function assertHealthy() {
    if (failure) throw failure;
    if (pending) throw new Error("Slack fixture has unfinished requests");
  }
  async function handle(req) {
    if (++calls > 512) return fatal("request_limit");
    const method = /^\/api\/([A-Za-z][A-Za-z0-9.]{0,63})$/.exec(req.url)?.[1] ?? "invalid_route";
    const event = { method, accepted: false, changed: false, channel: "", ts: "" };
    if (!reads.has(method)) events.push(event);
    if (
      req.method !== "POST" ||
      req.headers.host !== host + ":" + server.address()?.port ||
      req.socket.remoteAddress !== host ||
      req.headers["content-encoding"]
    )
      return fatal("invalid_request");
    const body = await parseRequest(req);
    const channel = body.channel ?? body.channel_id;
    const ts = body.timestamp ?? body.ts ?? body.thread_ts;
    if (typeof channel === "string" && /^[CDG][A-Z0-9]{1,20}$/.test(channel))
      event.channel = channel;
    if (validTs(ts)) event.ts = ts;
    if (
      method.startsWith("reactions.") &&
      typeof body.name === "string" &&
      /^[a-z0-9_+-]{1,100}$/.test(body.name)
    )
      event.name = body.name;
    if (validText(body.text)) event.text = body.text;
    const auth = req.headers.authorization;
    if (
      (auth === undefined && body.token === undefined) ||
      (auth !== undefined && auth !== "Bearer " + botToken) ||
      (body.token !== undefined && body.token !== botToken)
    )
      return fatal("invalid_auth");
    if (body.team_id !== undefined && body.team_id !== teamId) return fatal("team_not_found");
    if (failure || closing) return reject("fixture_stopped");
    if (reads.has(method)) {
      const result = discover(method, body, rows);
      if (result.ok) counts.set(method, (counts.get(method) ?? 0) + 1);
      return result;
    }
    if (
      !writes.has(method) ||
      body.files !== undefined ||
      body.file_ids !== undefined ||
      String(body.reply_broadcast) === "true"
    )
      return fatal("unsupported_effect");
    if (!rows.size) return fatal("unseeded_effect");
    const result = applyEffect(method, body, event, rows, nextTs);
    event.accepted = result.ok;
    return result;
  }
  const server = createServer(
    { requestTimeout: 5_000, headersTimeout: 5_000 },
    async (req, res) => {
      pending++;
      try {
        const result = await handle(req);
        res.writeHead(200, {
          "content-type": "application/json",
          "x-oauth-scopes": scopes.join(","),
        });
        res.end(JSON.stringify(result));
      } catch {
        res.writeHead(400, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(fatal("invalid_payload")));
      } finally {
        pending--;
        req.resume();
      }
    },
  );
  server.on("clientError", (_error, socket) => {
    fatal("invalid_http");
    socket.destroy();
  });
  server.listen(0, host);
  await once(server, "listening");
  const port = server.address().port;
  if (port === gatewayPort) {
    await new Promise((resolve) => server.close(resolve));
    throw new Error("Slack fixture port collision");
  }
  async function post(text) {
    if (closing) throw new Error("Slack fixture closed");
    if (failure) throw failure;
    if (!counts.has("auth.test")) throw new Error("Slack bot not discovered");
    if (!validText(text) || !text.trim()) throw new Error("invalid synthetic Slack input");
    if (++inputs > 64) throw new Error("Slack input limit");
    const ts = nextTs();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const event = {
      type: "message",
      channel: channelId,
      channel_type: "channel",
      user: ownerId,
      team: teamId,
      text,
      ts,
      event_ts: ts,
      client_msg_id: randomUUID(),
    };
    const body = JSON.stringify({
      type: "event_callback",
      team_id: teamId,
      api_app_id: appId,
      event_id: "Ev" + randomBytes(12).toString("hex").toUpperCase(),
      event_time: Number(timestamp),
      authorizations: [
        { team_id: teamId, user_id: botUserId, is_bot: true, is_enterprise_install: false },
      ],
      is_ext_shared_channel: false,
      event,
    });
    rows.set(ts, { ...event, reactions: new Set() });
    pending++;
    try {
      await submit(gatewayPort, body, signingSecret, timestamp);
      if (failure) throw failure;
      return ts;
    } catch {
      rows.delete(ts);
      fatal("inbound_not_acknowledged");
      throw failure;
    } finally {
      pending--;
    }
  }
  return {
    apiUrl: "http://" + host + ":" + port + "/api/",
    slackConfig: {
      enabled: true,
      mode: "http",
      postAs: "bot",
      webhookPath,
      botToken,
      signingSecret,
      configWrites: false,
      joinIntro: false,
      dmPolicy: "disabled",
      allowFrom: [ownerId],
      groupPolicy: "allowlist",
      channels: { [channelId]: { enabled: true, users: [ownerId], requireMention: false } },
      actions: { reactions: true },
      replyToMode: "off",
      historyLimit: 0,
      streaming: { mode: "off", nativeTransport: false },
      ackReaction: "",
      typingReaction: "",
      presenceEvents: { mode: "off" },
      reactionNotifications: "off",
    },
    messages: {
      groupChat: { visibleReplies: "automatic", unmentionedInbound: "user_request" },
      ackReaction: "",
      ackReactionScope: "off",
      statusReactions: { enabled: false },
    },
    ownerAllowFrom: ["slack:" + ownerId],
    channelId,
    ownerId,
    post,
    assertHealthy,
    discovery: () => Object.fromEntries(counts),
    snapshot() {
      if (calls > 512) throw failure;
      return events.map((event) => ({ ...event }));
    },
    reactions(ts) {
      const row = rows.get(ts);
      if (!row) throw new Error("unknown Slack message");
      return [...row.reactions];
    },
    close() {
      closing ??= new Promise((resolve) => {
        if (pending) fatal("unfinished_requests");
        server.close(resolve);
        server.closeAllConnections();
      }).then(assertHealthy);
      return closing;
    },
  };
}
