import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import worker from "../src/index.js";

const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;
const originalAbortSignalTimeout = AbortSignal.timeout;
const originalSetTimeout = globalThis.setTimeout;
let logs;
let timeoutDurations;
let retryDelays;

function yesterdayEvent(level = "success", title = "Deploy ok: atlas-notify") {
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  return { ts: `${day}T10:00:00.000Z`, level, dialect: "envelope", event: "deploy", title, message: title };
}

// The feed failing three times is the one path that still raises a failure event.
function feedTimeouts() {
  return [1, 2, 3].map(() => new Error("simulated Notify timeout"));
}

function makeEnv(notifyStatus, recentResults = [], defaultEvents = [yesterdayEvent()]) {
  const notifyCalls = [];
  const recentCalls = [];
  const pendingRecentResults = [...recentResults];
  const env = {
    DIGEST_WEBHOOK_URL: "https://discord.invalid/digest",
    NOTIFY_TOKEN: "test-notify-token",
    OLLAMA_URL: "https://ollama.invalid",
    OLLAMA_MODEL: "test-model",
    ATLAS_NOTIFY: {
      async fetch(input, init = {}) {
        const url = new URL(typeof input === "string" ? input : input.url);
        const method = init.method ?? "GET";
        notifyCalls.push({ path: url.pathname, method });
        if (url.pathname.endsWith("/recent")) {
          recentCalls.push(url.searchParams.get("limit"));
          if (pendingRecentResults.length > 0) {
            const result = pendingRecentResults.shift();
            if (result instanceof Error) throw result;
            return result;
          }
          return Response.json({ events: defaultEvents });
        }
        return new Response(null, { status: notifyStatus });
      },
    },
  };
  return { env, notifyCalls, recentCalls };
}

async function runScheduled(env) {
  const pending = [];
  worker.scheduled({}, env, { waitUntil: (promise) => pending.push(promise) });
  assert.equal(pending.length, 1);
  await pending[0];
}

beforeEach(() => {
  logs = [];
  timeoutDurations = [];
  retryDelays = [];
  AbortSignal.timeout = (duration) => {
    timeoutDurations.push(duration);
    return originalAbortSignalTimeout(duration);
  };
  globalThis.setTimeout = (callback, delay, ...args) => {
    retryDelays.push(delay);
    return originalSetTimeout(callback, 0, ...args);
  };
  console.error = (...parts) => logs.push(parts.join(" "));
  console.warn = (...parts) => logs.push(parts.join(" "));
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      throw new Error("simulated model timeout");
    }
    if (url.hostname === "discord.invalid") {
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  console.warn = originalConsoleWarn;
  AbortSignal.timeout = originalAbortSignalTimeout;
  globalThis.setTimeout = originalSetTimeout;
});

test("recovers when the Notify feed times out twice and succeeds on the third try", async () => {
  const { env, recentCalls } = makeEnv(200, [
    new Error("simulated Notify timeout"),
    new Error("simulated Notify timeout"),
  ]);
  let postedDigest;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      const body = [
        JSON.stringify({ message: { content: "A quiet day." }, done: false }),
        JSON.stringify({ message: { content: "" }, done: true }),
        "",
      ].join("\n");
      return new Response(body, {
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    if (url.hostname === "discord.invalid") {
      postedDigest = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.deepEqual(recentCalls, ["200", "200", "200"]);
  assert.deepEqual(retryDelays, [1500, 3000]);
  assert.equal(postedDigest.embeds[0].description, "A quiet day.");
});

test("reports the failure honestly after all three Notify feed attempts time out", async () => {
  const { env, recentCalls } = makeEnv(200, [
    new Error("simulated Notify timeout"),
    new Error("simulated Notify timeout"),
    new Error("simulated Notify timeout"),
  ]);
  let postedNotice;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "discord.invalid") {
      postedNotice = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.deepEqual(recentCalls, ["200", "200", "200"]);
  assert.deepEqual(retryDelays, [1500, 3000]);
  assert.match(postedNotice.embeds[0].title, /not written/);
  assert.match(
    postedNotice.embeds[0].description,
    /atlas-notify \/notify\/recent was unreachable \(simulated Notify timeout\)/,
  );
});

test("logs when Atlas Notify rejects a digest failure event", async () => {
  const { env, notifyCalls } = makeEnv(503, feedTimeouts());
  await runScheduled(env);
  assert.ok(notifyCalls.some((call) => call.method === "POST"));
  assert.ok(logs.some((line) => line.includes("notify envelope answered HTTP 503")));
});

test("does not report an error when Atlas Notify accepts a digest failure event", async () => {
  const { env, notifyCalls } = makeEnv(200, feedTimeouts());
  await runScheduled(env);
  assert.ok(notifyCalls.some((call) => call.method === "POST"));
  assert.ok(!logs.some((line) => line.includes("notify envelope answered HTTP")));
});


test("streams Ollama text and posts only a completed reply", async () => {
  const { env } = makeEnv(200);
  let chatRequest;
  let postedDigest;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      chatRequest = JSON.parse(init.body);
      const body = [
        JSON.stringify({ message: { content: "A quiet" }, done: false }),
        JSON.stringify({ message: { content: " day." }, done: false }),
        JSON.stringify({ message: { content: "" }, done: true }),
        "",
      ].join("\n");
      const splitAt = Math.floor(body.length / 2);
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(body.slice(0, splitAt)));
            controller.enqueue(encoder.encode(body.slice(splitAt)));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    }
    if (url.hostname === "discord.invalid") {
      postedDigest = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.equal(chatRequest.stream, true);
  assert.equal(postedDigest.embeds[0].description, "A quiet day.");
});

test("does not post partial text when Ollama ends without its done marker", async () => {
  const { env } = makeEnv(200);
  let posted;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      const body =
        JSON.stringify({
          message: { content: "Partial words that must not be spoken." },
          done: false,
        }) + "\n";
      return new Response(body, {
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    if (url.hostname === "discord.invalid") {
      posted = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.doesNotMatch(
    posted.embeds[0].description,
    /Partial words that must not be spoken/,
  );
  assert.match(posted.embeds[0].description, /plain count/);
  assert.ok(logs.some((line) => line.includes("stream ended before completion")));
});

function ollamaReplying(...replies) {
  const queue = [...replies];
  const calls = [];
  const posts = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      const request = JSON.parse(init.body);
      calls.push(request);
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      if (reply instanceof Error) throw reply;
      const body = [
        JSON.stringify({ message: { content: reply }, done: false }),
        JSON.stringify({ message: { content: "" }, done: true }),
        "",
      ].join("\n");
      return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    }
    if (url.hostname === "discord.invalid") {
      posts.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };
  return { calls, posts };
}

test("a quiet day posts the fixed template and never calls the model", async () => {
  const { env } = makeEnv(200, [], []);
  const { calls, posts } = ollamaReplying("should never be used");

  await runScheduled(env);

  assert.equal(calls.length, 0);
  assert.match(posts[0].embeds[0].description, /^Nothing was recorded on the estate on \d{4}-\d{2}-\d{2}\./);
  assert.doesNotMatch(posts[0].embeds[0].title, /not written/);
});

test("rejects a reply that echoes the prompt and retries once at a lower temperature", async () => {
  const { env } = makeEnv(200);
  const { calls, posts } = ollamaReplying(
    "Report it calmly and briefly. Never apologise for having little to say.",
    "I saw one deploy go out cleanly and nothing break.",
  );

  await runScheduled(env);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.temperature, 0.4);
  assert.equal(calls[1].options.temperature, 0.2);
  assert.equal(posts[0].embeds[0].description, "I saw one deploy go out cleanly and nothing break.");
  assert.ok(logs.some((line) => line.includes("echoes the prompt")));
});

test("falls back to a plain count when both replies are unusable", async () => {
  const { env } = makeEnv(200, [], [yesterdayEvent("failure", "Deploy failed: atlas-notify"), yesterdayEvent()]);
  const { calls, posts } = ollamaReplying("- one\n- two", "**bold** reply");

  await runScheduled(env);

  assert.equal(calls.length, 2);
  const text = posts[0].embeds[0].description;
  assert.match(text, /I recorded 2 events/);
  assert.match(text, /Worth a look: Deploy failed: atlas-notify/);
  assert.match(text, /plain count/);
  assert.doesNotMatch(posts[0].embeds[0].title, /not written/);
});

test("gives one Ollama request a bounded three-minute timeout", async () => {
  const { env } = makeEnv(200);
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "ollama.invalid") {
      const body = [
        JSON.stringify({ message: { content: "A quiet day." }, done: false }),
        JSON.stringify({ message: { content: "" }, done: true }),
        "",
      ].join("\n");
      return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    }
    if (url.hostname === "discord.invalid") {
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.ok(timeoutDurations.includes(180_000));
  assert.ok(!timeoutDurations.includes(120_000));
});


test("uses the resident model when LLM_URL is set and never touches Ollama", async () => {
  const { env } = makeEnv(200);
  env.LLM_URL = "https://llm.invalid";
  env.LLM_MODEL = "resident-test";
  let postedDigest;
  let llmBody;
  let ollamaCalls = 0;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "llm.invalid") {
      assert.equal(url.pathname, "/v1/chat/completions");
      llmBody = JSON.parse(init.body);
      return Response.json({
        choices: [{ message: { content: "<think>hidden</think>A steady day on the estate." } }],
      });
    }
    if (url.hostname === "ollama.invalid") {
      ollamaCalls += 1;
      throw new Error("Ollama must not be called");
    }
    if (url.hostname === "discord.invalid") {
      postedDigest = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.equal(ollamaCalls, 0);
  assert.equal(llmBody.model, "resident-test");
  assert.equal(llmBody.stream, false);
  assert.equal(postedDigest.embeds[0].description, "A steady day on the estate.");
});

test("hands the model exact event counts so it never has to count", async () => {
  const { env } = makeEnv(200, [], [
    yesterdayEvent("success", "Deploy ok: a"),
    yesterdayEvent("success", "Deploy ok: b"),
    yesterdayEvent("failure", "Deploy failed: c"),
  ]);
  env.LLM_URL = "https://llm.invalid";
  let userPrompt = "";

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "llm.invalid") {
      userPrompt = JSON.parse(init.body).messages[1].content;
      return Response.json({ choices: [{ message: { content: "Two deploys landed and one failed." } }] });
    }
    if (url.hostname === "discord.invalid") return new Response(null, { status: 204 });
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.match(userPrompt, /Exact counts: deploy success 2, deploy failure 1\./);
});

test("counts unique site questions from ramone-edge events in the exact counts", async () => {
  const q = () => ({ ...yesterdayEvent("info", "ramone: unique question"), dialect: "ramone", event: "ask" });
  const { env } = makeEnv(200, [], [q(), q(), yesterdayEvent("success", "Deploy ok: a")]);
  env.LLM_URL = "https://llm.invalid";
  let userPrompt = "";

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "llm.invalid") {
      userPrompt = JSON.parse(init.body).messages[1].content;
      return Response.json({ choices: [{ message: { content: "Two visitors asked Ramone things." } }] });
    }
    if (url.hostname === "discord.invalid") return new Response(null, { status: 204 });
    throw new Error("unexpected outbound host");
  };

  await runScheduled(env);

  assert.match(userPrompt, /Exact counts: unique site questions 2, /);
});
