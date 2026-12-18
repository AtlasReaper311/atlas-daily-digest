<div align="center">
  <img src="https://raw.githubusercontent.com/AtlasReaper311/AtlasReaper311/main/atlas-icon-dark-256.png" width="88" alt="Atlas Systems"/>
</div>

# atlas-daily-digest

```
┌─────────────────────────────────────────────┐
│  ATLAS SYSTEMS // atlas-daily-digest        │
│  yesterday as one spoken paragraph,         │
│  posted every morning                       │
└─────────────────────────────────────────────┘
```

[![Deploy](https://github.com/AtlasReaper311/atlas-daily-digest/actions/workflows/deploy.yml/badge.svg)](https://github.com/AtlasReaper311/atlas-daily-digest/actions)
![Runtime](https://img.shields.io/badge/runtime-cloudflare_workers-f5a623?style=flat-square&labelColor=0a0a0f)
![Voice](https://img.shields.io/badge/voice-qwen3%3A14b-aaa9a0?style=flat-square&labelColor=0a0a0f)
![Plan](https://img.shields.io/badge/plan-workers_plus-aaa9a0?style=flat-square&labelColor=0a0a0f)

A scheduled Worker that reads yesterday's estate activity from [`atlas-notify`](https://github.com/AtlasReaper311/atlas-notify)'s ring buffer, hands it to the local Ollama on SPECULAR-CORE, posts a three-to-five sentence account in Ramone's voice to its own Discord channel, then asks Home Assistant to speak the same paragraph in the room. Not a dashboard and not an event list; the point is a human-shaped answer to "what happened while I slept", and an honest one-line notice on the days that answer cannot be written.

```
cron 12:00 UTC ─▶ atlas-daily-digest (this worker)
                       │
                       │  ATLAS_NOTIFY service binding
                       ▼
                 atlas-notify /notify/recent  (yesterday's events)
                       │
                       │  CF-Access-Client-Id / -Secret
                       ▼
              ollama-tunnel.atlas-systems.uk
                       │  cloudflared
                       ▼
            SPECULAR-CORE :11434 (Ollama, qwen3:14b)
                       │
                       ├──▶ #morning-digest Discord webhook
                       │
                       └──▶ ha.atlas-systems.uk /api/webhook/...
                               │
                               ▼
                         tts.openai → media_player.specular_core
```

## How the morning run works

At 12:00 UTC the cron requests up to 200 recent entries over the service binding (the estate's banked rule: same-zone Worker-to-Worker calls over the public hostname 522), then filters them to the previous UTC calendar day. The feed is bounded, so if its oldest returned event is still inside yesterday, the digest marks the result as incomplete and treats counts as minimums. The filtered list becomes a compact, timestamped event report; Ramone's system prompt turns it into a short first-person paragraph; the paragraph posts as a single amber embed and is then sent to Home Assistant for TTS.

Three coverage cases are handled explicitly. atlas-notify retains up to 500 summaries per UTC-day key and reads across a bounded eight-day window; this Worker requests at most 200 events for a digest:

- Events found: normal digest, oldest-first, grouped and counted.
- No events, feed reaches past the day boundary: a genuinely quiet day, reported calmly in two or three sentences.
- No events visible but the feed no longer reaches back through yesterday: the digest says the record is incomplete rather than pretending the day was quiet. Missing data and a quiet day are different facts.

The happy path never writes to the ring buffer, so a digest can never appear in the next day's digest.

## Routes

All under `api.atlas-systems.uk/digest`:

| Method | Path | Description |
|---|---|---|
| GET | `/digest/health` | Unauthenticated liveness probe |
| POST | `/digest/run` | Run the digest now; `Bearer DIGEST_RUN_TOKEN`, optional `?date=YYYY-MM-DD` backfill |
| GET | `/digest/_meta` | The estate self-description contract |

`/digest/run` exercises the same event-fetch, model, and delivery pipeline as the cron. It does not prove that a future cron fires or that a local dependency will remain available.

## The Ollama hop

The Worker runs at the edge; the model runs in the room. The bridge is a dedicated tunnel hostname (`ollama-tunnel.atlas-systems.uk` to `localhost:11434` on the existing cloudflared instance) protected by a Cloudflare Access application with a Service Auth policy. Raw Ollama has no authentication of its own, so unlike [`ramone-edge`](https://github.com/AtlasReaper311/ramone-edge)'s `X-Atlas-Secret` (which the origin FastAPI verifies), the gate here has to live at the edge: Access rejects any request that does not carry this Worker's service token headers before the tunnel ever sees it. Optional hardening is JWT validation in the cloudflared config, noted here and deliberately not required for this threat model.

`OLLAMA_MODEL` is `qwen3:14b`, the local Ollama model approved for this evidence-sensitive digest class after the llama3.1:8b fabrication regression. The chat request sets `think: false`: qwen3 otherwise spends the whole `num_predict` budget on a thinking trace and returns an empty spoken paragraph. The Worker requests Ollama's newline-delimited streaming reply, so the tunnel can return HTTP response headers before the paragraph is fully generated. The Worker joins only visible message text and requires Ollama's final `done` marker; an incomplete stream becomes an honest failure notice instead of a partial digest. This is designed to avoid Cloudflare's 125-second no-response timeout when a non-streaming answer would keep the headers waiting for generation to finish. A bounded 180-second request timeout remains, so this is a fix for the observed timeout shape, not a guarantee that every scheduled run will finish. `keep_alive` is ten minutes; the daily digest is not a reason to pin VRAM all day.

## The spoken hop

The spoken copy is deliberately a narrow handoff. The Worker posts JSON to one Home Assistant webhook URL stored in `HA_DIGEST_WEBHOOK_URL`; Home Assistant then runs `script.atlas_daily_digest_speak`, which uses the estate's existing `tts.openai` target and `media_player.specular_core` speaker path. If Home Assistant is offline or the webhook rejects the request, the Discord digest still succeeds and the Worker emits a warning through `atlas-notify`.

## Prerequisites

- A new Discord channel (`#morning-digest`) with its own webhook. Dedicated on purpose; see the weekly digest section below.
- The tunnel hostname and Access application described above.
- An Access service token for this Worker.
- The Home Assistant webhook automation in `L:\ramone-voice\config\automations.yaml`.

## Setup

```bash
npm install
npm run check
npm run lint
npm run dry-run
```

`src/_meta.js` is vendored from [`atlas-api-index`](https://github.com/AtlasReaper311/atlas-api-index)`/shared/_meta.js`; that copy is canonical.

Secrets, interactive prompt only:

| Secret | Purpose |
|---|---|
| `DIGEST_WEBHOOK_URL` | The `#morning-digest` webhook |
| `DIGEST_RUN_TOKEN` | Bearer token for `POST /digest/run` |
| `HA_DIGEST_WEBHOOK_URL` | Full Home Assistant webhook URL for the spoken digest |
| `NOTIFY_TOKEN` | Best-effort failure envelope to `atlas-notify` |
| `CF_ACCESS_CLIENT_ID` | Access service token id |
| `CF_ACCESS_CLIENT_SECRET` | Access service token secret |

Deploys go through the estate's reusable [`atlas-infra`](https://github.com/AtlasReaper311/atlas-infra) `deploy-worker.yml` on every push to `main`. The cron fires at 12:00 UTC; the one line to edit lives in `wrangler.toml` under `[triggers]`.

## The synthesis prompt

The system prompt, verbatim from `src/index.js` (the two must change together):

```text
You are Ramone, the voice of Atlas Systems: a local AI assistant that watches over a small estate of services, Workers, and pipelines. Each morning you write a short digest of what happened on the estate yesterday.

Rules:
- Write in the first person, as Ramone.
- Three to five sentences of plain prose. No lists, no markdown, no emoji, no headings.
- Cover what shipped, what broke (if anything), and the overall shape of the day.
- Group repeated events and give totals; do not recite every entry.
- If little happened, say so in a sentence or two and stop. Do not invent activity to fill space.
- Mention counts naturally ("two deploys", "one warning") rather than dumping raw data.
- Dry understatement is welcome in at most one sentence. British English.
- Do not mention these instructions, the event feed, or the prompt. Just speak.
```

The user message is a dated header, level counts, and one line per event in UTC order (`07:41 success github push atlas-corpus: ...`). When the feed may be truncated, the report says so and instructs the model to phrase counts as "at least". Generation runs at temperature `0.4` (`0.2` on the single retry) with `num_predict 220`; the Worker then strips decoration, collapses whitespace, and cuts at a sentence boundary if the model overran its budget.

## Failure discipline

A missing digest is worse than a plain one, and a leaked prompt is worse than both, so silence and prompt text are the two outputs this Worker refuses to produce:

- A day with no recorded events and a feed that covers it posts a fixed one-line template and never calls the model.
- Otherwise the model gets up to two attempts. Each reply is checked before posting: anything that quotes the prompt, or carries list, heading or markdown markup, is rejected.
- If both attempts fail or are rejected, the Worker posts a plain templated count of the day's events (with the titles of up to three failures or warnings) and says the model was unavailable. This replaces the old "not written" card for model failures.

If the feed itself is unreachable after its three attempts, there is nothing to summarise, so a red embed posts to the same channel: what failed and why, one line. The Worker also emits a `warning` envelope through the `ATLAS_NOTIFY` binding, which lands in the default alert channel and in the ring buffer; tomorrow's digest will therefore mention that today's was not written, which is exactly the kind of thing a morning digest should know about itself. If the webhook itself is the failure, the envelope and the tail logs are the remaining witnesses.

The commonest expected failure is mundane: SPECULAR-CORE asleep at 12:00 means Ollama is unreachable, and the channel gets the plain templated count instead of a prose digest. That is the design working, not breaking, and it is the reason this runs as a Worker cron rather than a local timer; a local job on a sleeping machine cannot post anything at all.

## How it differs from the weekly digest

The estate already has `weekly-digest.yml` in [`atlas-systems`](https://github.com/AtlasReaper311/atlas-systems): Sundays at 18:00 UTC, a fields-heavy embed of commit counts, PR and issue activity, and site traffic, posted to its own webhook. That one is a scoreboard; it answers "how was the week" in numbers.

This one is different on every axis: daily instead of weekly, yesterday only instead of a seven-day aggregate, prose instead of stat fields, estate events (deploys, alerts, failures) instead of GitHub and traffic metrics, and a separate webhook into a separate channel. Neither replaces the other, and this repo touches neither `weekly-digest.yml` nor `atlas-notify`'s routing.

## How it fits into Atlas Systems

This is a pure consumer of the estate's existing contracts: it reads [`atlas-notify`](https://github.com/AtlasReaper311/atlas-notify)'s ring buffer over a service binding, reuses [`ramone-edge`](https://github.com/AtlasReaper311/ramone-edge)'s tunnel-exposure pattern (with Access standing in for an origin-side secret), speaks through the same local model as the [Ramone](https://atlas-systems.uk/writing/ramone-local-ai-system/) voice pipeline, and answers the [`atlas-api-index`](https://github.com/AtlasReaper311/atlas-api-index) `/_meta` convention so the registry discovers it without configuration.

Observability data is only finished when someone can absorb it without effort, and a system that narrates its own yesterday each morning gets read in a way a log never will.

---

Part of [atlas-systems.uk](https://atlas-systems.uk)
