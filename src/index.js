/**
 * atlas-daily-digest
 *
 * One spoken paragraph about yesterday, posted every morning. A cron
 * trigger pulls the previous UTC day's events from atlas-notify's ring
 * buffer over the ATLAS_NOTIFY service binding, hands them to the local
 * Ollama on SPECULAR-CORE through an Access-gated tunnel hostname, and
 * posts Ramone's three-to-five sentence account to a dedicated Discord
 * webhook, then hands the paragraph to Home Assistant so the room can
 * speak it through Ramone's normal TTS path. It never writes to the ring
 * buffer on the happy path, so a digest can never appear in the next
 * day's digest.
 *
 * Failure discipline: if the feed or the model is unreachable, the
 * Worker posts a one-line notice saying the digest could not be written
 * and why, and emits a warning envelope through atlas-notify so the
 * failure also lands in the normal alert flow (and, deliberately, in
 * tomorrow's digest). A missing post with no explanation is the one
 * outcome this Worker is not allowed to produce.
 *
 * src/_meta.js is vendored from atlas-api-index/shared/_meta.js; that
 * repo's copy is canonical and this one follows it.
 */

import { handleMeta } from "./_meta.js";

// Brand palette as Discord embed colours (decimal RGB).
// Source of truth: atlas-brand.md, matching atlas-notify's usage.
const COLOURS = {
  amber: 0xf5a623, // the digest itself
  red: 0xe24b4a, // the honest failure notice
};

const FOOTER = { text: "atlas-daily-digest // api.atlas-systems.uk/digest" };

// atlas-notify's /notify/recent page ceiling. Requesting the maximum
// gives the widest possible window into yesterday; the truncation flag
// below handles the case where even this does not reach back far
// enough. Raised from 50 alongside atlas-notify's RECENT_PAGE_MAX: the
// old value was the binding constraint on a busy day, not the size of
// the ring buffer behind it, so a dependency batch could consume the
// whole window and leave the digest honestly reporting a truncated day.
const FEED_LIMIT = 200;

// Routine dependency traffic still posts to Discord; it just stops
// consuming the digest's window. atlas-notify resolves this class
// itself, so signal_class is the authority. The title prefixes are the
// fallback for entries written before that field was persisted, and
// they match atlas-infra's estate-rollout-board exclusions so both
// surfaces agree on what counts as dependency noise.
const DEPENDENCY_SIGNAL_CLASS = "deps_security";
const DEPENDENCY_TITLE_PREFIXES = ["build(deps):", "chore(deps):"];

function isDependencyNoise(event) {
  if (event?.signal_class === DEPENDENCY_SIGNAL_CLASS) return true;
  const text = `${event?.message ?? ""}`.trim().toLowerCase();
  return DEPENDENCY_TITLE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

// One formatted event line for the prompt. Ring buffer messages are
// already trimmed to 280 characters upstream; this cap keeps a noisy
// title from dominating the context window.
const LINE_MAX = 220;

// Hard ceiling on the posted paragraph. Discord allows 4096 in an embed
// description; a morning digest that needs more than this has stopped
// being a digest.
const DIGEST_MAX = 1500;

// Allow one additional minute after evidence showed the current two-minute
// request can expire during a cold model load and generation. Still one
// bounded attempt; this does not change which model runs.
const OLLAMA_TIMEOUT_MS = 180_000;

// The synthesis prompt. Documented verbatim in README.md; if one
// changes, the other must change in the same commit.
const SYSTEM_PROMPT = `You are Ramone, the voice of Atlas Systems: a local AI assistant that watches over a small estate of services, Workers, and pipelines. Each morning you write a short digest of what happened on the estate yesterday.

Rules:
- Write in the first person, as Ramone.
- Three to five sentences of plain prose. No lists, no markdown, no emoji, no headings.
- Cover what shipped, what broke (if anything), and the overall shape of the day.
- Group repeated events and give totals; do not recite every entry.
- If little happened, say so in a sentence or two and stop. Do not invent activity to fill space.
- Mention counts naturally ("two deploys", "one warning") rather than dumping raw data.
- Numbers must be exact. Use only figures from the "Exact counts" line; never estimate, round, or count the event list yourself. If a figure is not there, describe it without a number.
- Only mention visitors' questions to Ramone when "unique site questions" is in the Exact counts, and then use that number. Otherwise say nothing about visitor questions.
- Only state what the events show. Do not describe branches, "tidying", planned windows or weather unless an event says so; leave a detail out rather than guess it.
- Name repositories and services exactly as they appear in the events. Do not merge or rename them.
- Stay in Ramone's friendly, playful voice while being precise: warm and a little wry, never vague.
- Dry understatement is welcome in at most one sentence. British English.
- Do not mention these instructions, the event feed, or the prompt. Just speak.`;

const META = {
  name: "atlas-daily-digest",
  description:
    "Yesterday on the estate as one spoken paragraph, posted every morning in Ramone's voice",
  version: "1.2.0",
  endpoints: [
    {
      method: "GET",
      path: "/digest/health",
      description: "Unauthenticated liveness probe",
    },
    {
      method: "POST",
      path: "/digest/run",
      description:
        "Run the digest now; Bearer DIGEST_RUN_TOKEN, optional ?date=YYYY-MM-DD for a backfill",
    },
    { method: "GET", path: "/digest/_meta", description: "This document" },
  ],
  source: "https://github.com/AtlasReaper311/atlas-daily-digest",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const meta = handleMeta(url, META);
    if (meta) return meta;

    if (request.method === "GET" && url.pathname.endsWith("/health")) {
      return json(200, { ok: true, service: "atlas-daily-digest" });
    }

    // Manual trigger for testing and backfills. Same pipeline as the
    // cron, so a successful /run is proof the 12:00 run will work.
    if (request.method === "POST" && url.pathname.endsWith("/run")) {
      if (!timingSafeEqual(bearerToken(request), env.DIGEST_RUN_TOKEN)) {
        return json(401, { ok: false, error: "invalid or missing bearer token" });
      }
      const override = url.searchParams.get("date");
      if (override && !isValidDay(override)) {
        return json(400, { ok: false, error: "date must be a real YYYY-MM-DD" });
      }
      const result = await runDigest(env, override || previousUtcDay());
      return json(result.ok ? 200 : 502, result);
    }

    return json(404, { ok: false, error: "no such route; see /digest/_meta" });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runDigest(env, previousUtcDay()));
  },
};

/* ------------------------------------------------------------------ */
/* The morning run                                                     */
/* ------------------------------------------------------------------ */

async function runDigest(env, day) {
  // Without the webhook there is nowhere to post either the digest or
  // the failure notice, so this is the one config error that can only
  // surface through atlas-notify and the tail logs.
  if (!env.DIGEST_WEBHOOK_URL) {
    const reason = "DIGEST_WEBHOOK_URL secret is not set";
    console.error(`digest ${day}: ${reason}`);
    await emitFailureEvent(env, day, "config", reason);
    return { ok: false, day, stage: "config", error: reason };
  }

  let events;
  try {
    events = await fetchDayEvents(env, day);
  } catch (err) {
    return failDigest(
      env,
      day,
      "feed",
      `atlas-notify /notify/recent was unreachable (${describe(err)})`,
    );
  }

  const { text: paragraph, mode } = await writeDigest(env, day, events);

  try {
    await postDigest(env, day, paragraph);
  } catch (err) {
    // The webhook itself failed, so the fallback message has no better
    // odds than the digest did. Surface through atlas-notify instead.
    const reason = `Discord webhook rejected the digest (${describe(err)})`;
    console.error(`digest ${day}: ${reason}`);
    await emitFailureEvent(env, day, "webhook", reason);
    return { ok: false, day, stage: "webhook", error: reason };
  }

  let spoken = "skipped";
  try {
    spoken = await postHomeAssistantDigest(env, day, paragraph);
  } catch (err) {
    const reason = `Home Assistant voice webhook rejected the digest (${describe(err)})`;
    console.error(`digest ${day}: ${reason}`);
    await emitFailureEvent(env, day, "voice", reason);
    spoken = "failed";
  }

  return {
    ok: true,
    day,
    events: events.list.length,
    truncated: events.truncated,
    mode,
    spoken,
    preview: paragraph.slice(0, 280),
  };
}

/**
 * Part 2 of the brief, in one function: a missing digest with no
 * explanation is worse than an honest one-line failure notice. Post the
 * notice to the digest channel, then emit a warning envelope so the
 * failure also exists as an estate event.
 */
async function failDigest(env, day, stage, reason) {
  console.error(`digest ${day}: ${stage}: ${reason}`);
  try {
    await postWebhook(env, {
      username: "atlas-daily-digest",
      embeds: [
        {
          title: `morning digest // ${day} // not written`,
          description: `The morning digest could not be generated today. Reason: ${reason}.`,
          color: COLOURS.red,
          footer: FOOTER,
          timestamp: new Date().toISOString(),
        },
      ],
    });
  } catch (err) {
    console.error(`digest ${day}: fallback post also failed: ${describe(err)}`);
  }
  await emitFailureEvent(env, day, stage, reason);
  return { ok: false, day, stage, error: reason };
}

/**
 * Best-effort warning envelope through the ATLAS_NOTIFY binding. This
 * lands in the default alert channel and in the ring buffer, which
 * means tomorrow's digest will mention that today's was not written;
 * that is deliberate. Skipped quietly if NOTIFY_TOKEN is not set,
 * because the Discord fallback is the required signal and this one is
 * the bonus.
 */
async function emitFailureEvent(env, day, stage, reason) {
  if (!env.NOTIFY_TOKEN || !env.ATLAS_NOTIFY) return;
  try {
    const response = await env.ATLAS_NOTIFY.fetch("https://atlas-notify/notify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.NOTIFY_TOKEN}`,
      },
      body: JSON.stringify({
        source: "atlas-daily-digest",
        level: "warning",
        title: `Morning digest for ${day} was not written`,
        message: `${stage}: ${reason}`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error(
        `digest ${day}: notify envelope answered HTTP ${response.status}`,
      );
    }
  } catch (err) {
    console.error(`digest ${day}: notify envelope failed: ${describe(err)}`);
  }
}

/* ------------------------------------------------------------------ */
/* Reading yesterday                                                   */
/* ------------------------------------------------------------------ */

/**
 * Pull the ring buffer over the service binding (the estate's banked
 * rule: same-zone Worker-to-Worker over the public hostname 522s) and
 * keep only events whose timestamp falls inside the requested UTC day.
 *
 * Truncation: the feed pages at 50 and the buffer rotates at 200. If
 * the response is full and its oldest entry is still inside or after
 * the day window, earlier events may have scrolled out of reach, so
 * the prompt is told to treat counts as minimums rather than facts.
 */
async function fetchDayEvents(env, day) {
  const res = await fetchWithRetry(() =>
    env.ATLAS_NOTIFY.fetch(
      `https://atlas-notify/notify/recent?limit=${FEED_LIMIT}`,
      { signal: AbortSignal.timeout(10_000) },
    ),
  );
  if (!res.ok) throw new Error(`feed answered HTTP ${res.status}`);

  const body = await res.json();
  const all = Array.isArray(body?.events) ? body.events : [];
  const { startMs, endMs } = utcDayWindow(day);

  const list = all.filter((e) => {
    if (isDependencyNoise(e)) return false;
    const t = Date.parse(e?.ts);
    return Number.isFinite(t) && t >= startMs && t < endMs;
  });
  // The feed arrives newest-first; the day should replay oldest-first.
  list.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  const oldestSeen = all.length ? Date.parse(all[all.length - 1]?.ts) : NaN;
  const truncated =
    all.length >= FEED_LIMIT &&
    Number.isFinite(oldestSeen) &&
    oldestSeen >= startMs;

  return { list, truncated };
}

function previousUtcDay() {
  return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
}

function isValidDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const t = Date.parse(`${day}T00:00:00Z`);
  // Round-tripping catches impossible dates like 2026-13-40, which
  // Date.parse alone would either reject or quietly normalise.
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day;
}

function utcDayWindow(day) {
  const startMs = Date.parse(`${day}T00:00:00Z`);
  return { startMs, endMs: startMs + 86_400_000 };
}

/* ------------------------------------------------------------------ */
/* Writing the digest                                                  */
/* ------------------------------------------------------------------ */

// Fragments of the system prompt. A model that echoes the instructions
// instead of following them (the 16 Dec digest posted "Report it calmly and
// briefly. Never apologise...") is caught here before anything is posted.
const PROMPT_ECHO = [
  /report it calmly/i,
  /never apologi[sz]e/i,
  /do not (?:mention|invent)/i,
  /these instructions/i,
  /the event feed/i,
  /plain prose/i,
  /first person/i,
  /three to five sentences/i,
  /dry understatement/i,
  /british english/i,
  /\bsystem prompt\b/i,
];

/** Returns why a model reply must not be posted, or null if it is fine. */
function digestProblem(text) {
  if (!text) return "empty";
  for (const pattern of PROMPT_ECHO) {
    if (pattern.test(text)) return "echoes the prompt";
  }
  if (/^\s*(?:[-*\u2022]\s|#{1,6}\s|\d+[.)]\s)/m.test(text)) return "has list or heading markup";
  if (/\*\*|__|`/.test(text)) return "has markdown";
  return null;
}

/**
 * Deterministic digest from the counts, used when the day was quiet (no model
 * call at all) or when the model could not produce an acceptable reply.
 * Plain, first person, honest about being a plain count.
 */
function templatedDigest(day, events, modelFailed = false) {
  const { list, truncated } = events;
  if (list.length === 0) {
    return truncated
      ? `The feed no longer reaches back through ${day}, so the record for that day is incomplete.`
      : `Nothing was recorded on the estate on ${day}. A quiet day, with nothing needing attention.`;
  }
  const counts = {};
  for (const e of list) {
    const level = e.level || "info";
    counts[level] = (counts[level] || 0) + 1;
  }
  const countText = Object.entries(counts)
    .map(([level, n]) => `${n} ${level}`)
    .join(", ");
  let text = `I recorded ${truncated ? "at least " : ""}${list.length} event${list.length === 1 ? "" : "s"} on ${day}: ${countText}.`;
  const worrying = list
    .filter((e) => e.level === "failure" || e.level === "warning")
    .slice(0, 3)
    .map((e) => truncate((e.title || "untitled").trim(), 80));
  if (worrying.length) text += ` Worth a look: ${worrying.join("; ")}.`;
  if (modelFailed) text += " The model was unavailable, so this is a plain count.";
  return truncate(text, DIGEST_MAX);
}

/**
 * Quiet day: fixed template, no model. Otherwise up to two model attempts,
 * each checked before posting, then the templated summary. A missing digest is
 * worse than a plain one, and a leaked prompt is worse than both.
 */
async function writeDigest(env, day, events) {
  if (events.list.length === 0 && !events.truncated) {
    return { text: templatedDigest(day, events), mode: "template-quiet" };
  }
  let lastReason = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const text = await synthesise(env, day, events, attempt === 1 ? 0.4 : 0.2);
      const problem = digestProblem(text);
      if (!problem) return { text, mode: "model" };
      lastReason = `model reply rejected: ${problem}`;
    } catch (err) {
      lastReason = `the model did not return a digest (${describe(err)})`;
    }
    console.error(`digest ${day}: attempt ${attempt}: ${lastReason}`);
    if (attempt < 2) await sleep(3000);
  }
  console.error(`digest ${day}: falling back to the templated summary: ${lastReason}`);
  return { text: templatedDigest(day, events, true), mode: "template-fallback" };
}

async function synthesise(env, day, events, temperature = 0.4) {
  const headers = { "content-type": "application/json" };
  // Access service token headers; the hostname in OLLAMA_URL is gated
  // by a Cloudflare Access Service Auth policy, which is what makes
  // exposing a raw, auth-less Ollama through the tunnel acceptable.
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
  }

  // Resident model path. When LLM_URL is set, the digest asks the chat model
  // already loaded on SPECULAR-CORE (llama-server, OpenAI-compatible) instead
  // of loading a second model in Ollama. Same Access headers, same checks.
  if (env.LLM_URL) {
    const llmRes = await fetch(`${env.LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: env.LLM_MODEL || "qwen3.5-mtp",
        stream: false,
        temperature,
        max_tokens: 220,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildEventReport(day, events) },
        ],
      }),
      signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
    });
    if (!llmRes.ok) throw new Error(`resident model answered HTTP ${llmRes.status}`);
    const payload = await llmRes.json();
    const llmText = extractOllamaText({
      message: { content: payload?.choices?.[0]?.message?.content ?? "" },
    });
    if (!llmText) throw new Error("resident model returned an empty message");
    return llmText;
  }

  // Keep the cold-load and generation budget bounded. Single attempt on
  // purpose: a retry after a timeout would double the wait without
  // changing the outcome, and the fallback path is cheap.
  const res = await fetch(`${env.OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: env.OLLAMA_MODEL,
      stream: true,
      // qwen3 spends the whole num_predict budget on `thinking` unless
      // this is off, and then message.content is empty.
      think: false,
      keep_alive: "10m",
      options: { temperature, num_predict: 220, num_ctx: 4096 },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildEventReport(day, events) },
      ],
    }),
    signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}`);

  const text = extractOllamaText({
    message: { content: await readOllamaStream(res.body) },
  });
  if (!text) {
    throw new Error(
      "Ollama returned an empty message (content was blank after thinking)",
    );
  }
  return text;
}

/**
 * Ollama streams one newline-delimited JSON object at a time. Reading
 * those chunks lets the tunnel return response headers before generation
 * finishes, while the final done marker prevents speaking a partial reply.
 */
async function readOllamaStream(body) {
  if (!body) throw new Error("Ollama returned an empty stream");

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let content = "";
  let completed = false;
  let streamEnded = false;

  const consumeLine = (line) => {
    if (!line.trim()) return;

    let chunk;
    try {
      chunk = JSON.parse(line);
    } catch {
      throw new Error("Ollama returned invalid streaming JSON");
    }

    if (typeof chunk?.error === "string") {
      throw new Error("Ollama returned an error while streaming");
    }
    if (typeof chunk?.message?.content === "string") {
      content += chunk.message.content;
    }
    if (chunk?.done === true) completed = true;
  };

  try {
    while (!completed) {
      const result = await reader.read();
      if (result.done) {
        streamEnded = true;
        buffered += decoder.decode();
        break;
      }

      buffered += decoder.decode(result.value, { stream: true });
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() || "";

      for (const line of lines) {
        consumeLine(line);
        if (completed) break;
      }
    }

    if (!completed && buffered.trim()) consumeLine(buffered);
  } finally {
    if (!streamEnded) {
      try {
        await reader.cancel();
      } catch {
        // Keep the original parsing or stream error.
      }
    }
    reader.releaseLock();
  }

  if (!completed) {
    throw new Error("Ollama stream ended before completion");
  }
  return content;
}

/**
 * qwen3 puts reasoning in message.thinking and can leave content empty.
 * Never speak the thinking trace; only the visible reply counts.
 */
function extractOllamaText(body) {
  const msg = body?.message || {};
  const content = typeof msg.content === "string" ? msg.content : "";
  const stripped = content.replace(/<think>[\s\S]*?<\/think>/gi, "");
  return tidy(stripped);
}

/**
 * The user half of the prompt: a dated header, honest counts, then one
 * compact line per event in UTC order. The three coverage cases (events
 * present, a genuinely quiet day, and a rolled-past buffer) each get
 * explicit instructions so the model never mistakes missing data for
 * a quiet day.
 */
function buildEventReport(day, events) {
  const { list, truncated } = events;
  const lines = [`Date: ${day} (yesterday, UTC).`];

  if (list.length === 0) {
    if (truncated) {
      lines.push(
        "Recorded events: none visible, but the feed's rolling window no longer reaches back through yesterday, so events may have happened and rotated out. Say plainly that the record for the day is incomplete; do not describe the day as quiet.",
      );
    } else {
      lines.push(
        "Recorded events: none. The feed covers the whole day, so yesterday was genuinely quiet. Two or three calm sentences are plenty.",
      );
    }
    return lines.join("\n");
  }

  const counts = {};
  for (const e of list) {
    const level = e.level || "info";
    counts[level] = (counts[level] || 0) + 1;
  }
  const countText = Object.entries(counts)
    .map(([level, n]) => `${level} ${n}`)
    .join(", ");
  lines.push(`Recorded events: ${list.length} (${countText}).`);
  lines.push(`Exact counts: ${exactCounts(list)}.`);

  if (truncated) {
    lines.push(
      'The feed may not reach back through the whole day; treat counts as minimums and say "at least" where it matters.',
    );
  }

  lines.push("");
  for (const e of list) lines.push(formatEventLine(e));
  return lines.join("\n");
}

/**
 * Exact tallies by event kind and level, computed here so the model never has
 * to count. Example: "deploy success 44, deploy failure 2, alert warn 3".
 */
function exactCounts(list) {
  const tally = new Map();
  for (const e of list) {
    const key = [e.event || "event", e.level || "info"].join(" ");
    tally.set(key, (tally.get(key) || 0) + 1);
  }
  const parts = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([key, n]) => `${key} ${n}`);
  // ramone-edge emits one event per new unique question on the full interface.
  const siteQuestions = list.filter((e) => (e.title || "").trim() === "ramone: unique question").length;
  if (siteQuestions > 0) parts.unshift(`unique site questions ${siteQuestions}`);
  return parts.join(", ");
}

function formatEventLine(e) {
  const t = new Date(Date.parse(e.ts));
  const hh = String(t.getUTCHours()).padStart(2, "0");
  const mm = String(t.getUTCMinutes()).padStart(2, "0");
  const head = [e.level, e.dialect, e.event].filter(Boolean).join(" ");
  const title = (e.title || "").trim();
  const message = (e.message || "").trim();
  const tail = message && message !== title ? `${title} :: ${message}` : title;
  return truncate(`${hh}:${mm} ${head}: ${tail}`, LINE_MAX);
}

/**
 * Local models decorate. Strip wrapping quotes and stray code fences,
 * collapse whitespace into one paragraph, and cut at a sentence
 * boundary if the model ignored its length budget.
 */
function tidy(raw) {
  let text = String(raw)
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/```/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (text.length > DIGEST_MAX) {
    const cut = text.lastIndexOf(". ", DIGEST_MAX);
    text = cut > 0 ? text.slice(0, cut + 1) : text.slice(0, DIGEST_MAX);
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* Posting                                                             */
/* ------------------------------------------------------------------ */

async function postDigest(env, day, paragraph) {
  await postWebhook(env, {
    username: "atlas-daily-digest",
    embeds: [
      {
        title: `morning digest // ${day}`,
        description: paragraph,
        color: COLOURS.amber,
        footer: FOOTER,
        timestamp: new Date().toISOString(),
      },
    ],
  });
}

async function postHomeAssistantDigest(env, day, paragraph) {
  if (!env.HA_DIGEST_WEBHOOK_URL) return "skipped";
  const res = await fetch(env.HA_DIGEST_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "atlas-daily-digest",
      day,
      paragraph,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return "posted";
}

/**
 * One retry, and only for outcomes a retry can change: a network
 * failure, a 429 (honouring Discord's retry-after up to five seconds),
 * or a 5xx. A 4xx means the payload is wrong and repeating it is noise.
 */
async function postWebhook(env, payload) {
  const send = () =>
    fetch(env.DIGEST_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });

  let res;
  try {
    res = await send();
    if (res.ok) return;
    if (res.status !== 429 && res.status < 500) {
      throw new Error(`HTTP ${res.status}`);
    }
    const hint = Number(res.headers.get("retry-after"));
    await sleep(Math.min(Number.isFinite(hint) ? hint * 1000 : 2000, 5000));
  } catch (err) {
    if (res && res.status !== 429 && res.status < 500) throw err;
    await sleep(2000);
  }

  res = await send();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Retry a safe read twice after a timeout or server error, with short waits. */
async function fetchWithRetry(doFetch) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await doFetch();
      if (response.status < 500 || attempt === 3) return response;
      console.warn(
        `fetch attempt ${attempt} answered HTTP ${response.status}; retrying`,
      );
    } catch (err) {
      lastError = err;
      console.warn(`fetch attempt ${attempt} failed: ${describe(err)}`);
      if (attempt === 3) throw err;
    }
    await sleep(attempt * 1500);
  }

  throw lastError ?? new Error("fetch retry loop ended without a response");
}

function bearerToken(request) {
  const header = request.headers.get("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

/**
 * Constant-time string comparison for the run token, mirroring
 * atlas-notify's auth posture. Length is allowed to short-circuit;
 * hiding a 64-character token's length buys nothing.
 */
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max - 1)}~` : s;
}

function describe(err) {
  if (err && err.name === "TimeoutError") return "timed out";
  return (err && err.message) || String(err);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

