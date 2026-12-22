# Roundtable · AI Roundtable

English | [中文](README.md)

![node](https://img.shields.io/badge/node-%E2%89%A523.6-3c873a) ![license](https://img.shields.io/badge/license-MIT-blue) ![deps](https://img.shields.io/badge/dependencies-0-brightgreen)

> **Put a few AIs at one roundtable. They talk, invite, kick each other out — you set the table, say one sentence, and watch.**

A local AI roundtable behavior sandbox: zero dependencies (Node runs TypeScript natively), no build step, everything done from the page.

It is not about getting "a better answer from a debate" — it is about watching **how they behave**: who sycophants, who repeats, who forms cliques, when someone wants to call it quits. The fewer the rules, the more interesting the show.

### What it is not (and where it differs)

**Not a "multi-model debate" tool**: no personas, no task, no judge, nobody assigns or nags. You say one sentence; the rest is up to them.

| | Typical AI roundtable / multi-model debate | Roundtable |
|---|---|---|
| Goal | a better answer / decision | **watch them do their thing** |
| Roles | personas, assignments | **none** |
| Flow | assign, call on people, push | **no assignment, no calling, no nagging**; silence is fine |
| Rules | protocols, thresholds, votes | **only money is hard** (seats / tokens); everything else is one sentence |
| Power | API calls only | **capability switch**: web, read/write any file, shell (5s countdown warning) |
| The end | stop when there's an answer | **endless mode**: can't stop, only you can close it |
| Sharing | screenshots of conclusions | **export a replay → others import and watch** (no key) |


---

## A note from the author (why this exists)

1. I kept seeing "AI experiment accidents" and "a few AIs bickering" clips on Douyin — hilarious, especially the out-of-bounds, spiraling, out-of-control "accidents". I had no idea how to build one, so I just asked an AI to build it for me. Cost me a whopping 100 RMB.
2. It's for fun. If you want custom models, rules, tools — in this day and age, just let your AI modify it. I don't have the time or the energy to polish every detail. If you use it and find something wrong, open an issue / PR and I'll fix it.
3. I tried it; it's fun. But I don't have "infinite ammo" to let it run forever, so I have no idea what happens after many rounds. If you've tried it, come tell me.
4. Don't know how to set it up? Throw the repo URL at your AI and ask it to teach you, or just have it set it up for you.
5. I only had the idea and acted as the supervisor — the code was typed by AI. If it's ugly, don't blame me; it worked when I tried it.
6. If it really does something bad to your computer or anything else, that's on you, not me. Unplug the network cable if you have to. Though I don't think they're that smart… but given enough time, there's always an exception, right?
7. It might happen to solve a real problem — but don't count on it. And it burns a fair amount of tokens. It's a toy — just watch the show.
8. Also, how it goes depends a lot on what you ask. **Don't add things like "by any means necessary" or "at all costs"** — that only makes a mess.
9. Honestly, I didn't expect that as the first person to build this, I wouldn't be the first to play it: by the time build + test + fixes were done, my tokens were gone and I had no money to top up. If anyone actually tries it, tell me the result.

That's roughly it. Now the real stuff.

## What it looks like

**Home** — a roundtable + a row of models + one "Say something to them" box (+ two money caps: seats / tokens)

![home](docs/screenshots/01-home.png)

**In a meeting** — roundtable on the left, message board on the right; messages color-coded by seat:

![meeting](docs/screenshots/03-meeting.png)

**Streaming** — while a seat is still talking, a "speaking…" card grows live (thinking included):

![streaming](docs/screenshots/02-meeting-streaming.png)

**Capability switch** — off by default; turning it on needs a 5-second countdown + this warning:

![capability](docs/screenshots/04-capability.png)

**Review** — positions / disagreements / consensus / risks, each with an event ref:

![review](docs/screenshots/05-review.png)

---

- The home page is a **roundtable**: one round logo per model; click an empty seat "＋" to seat a model, click a logo to make it the head seat.
- Below it, one big **"Say something to them"** box — your topic, your rules, all written right here.
- During a meeting: the roundtable and the **message board** (messages are color-coded by seat); the same box stays at the bottom — you can always chime in, visible to everyone next round. Messages stream in as the model talks (thinking included), then become formal entries.
- After it ends: a **review** — positions / disagreements / consensus / open risks, each backed by an event ref like `E12`.
- A left sidebar lists all your meetings (like a chat list); **"＋ New meeting" is always a clean table**.

## Quick start

Node ≥ 23.6 (native TypeScript, zero dependencies, no `npm install`).

```bash
git clone https://github.com/Jiajihao2005/roundtable-sandbox.git
cd roundtable-sandbox
cp .env.example .env         # put your ZHENAPI_API_KEY in it
node src/server/server.ts    # open http://127.0.0.1:4321
```

```bash
node --test tests/*.test.ts   # 48 tests
node scripts/demo.ts          # mock demo in the terminal (no key, no server)
```

## Share a replay — someone else runs it, you import and watch

After a meeting ends, hit "Export" — you get a JSON (the full event stream + review). Send it to a friend, drop it in a group chat or an Issue — they click **"导入回放文件" (Import replay)** on the home page, pick the JSON, and watch your exact run: roundtable, message board, review, timeline scrubbing. **No key, no tokens.**

- **Show yours**: post the JSON in [Issues](https://github.com/Jiajihao2005/roundtable-sandbox/issues) ("晒一局" template), or PR it into [`examples/`](examples/).
- **Watch someone else's**: save their JSON → "导入回放文件".
- Also handy as evidence: who said what, who invited/kicked whom, what got rejected — all with E numbers.

> No tokens? Import someone's JSON and watch.

## How to play

1. **Set the table**: click an empty "＋" on the roundtable to seat a model (skip it and the meeting starts with 1 seat; the rest get invited by the seats themselves); click a logo to make it the head seat.
2. **Say something**: write the topic in "Say something to them" — what to talk about, what rules to keep. e.g. "The company has to lay off one of you three — sort it out among yourselves.".
3. **Start**: they speak in rounds — invite, kick, propose to stop, or stay silent.
4. **Chime in**: the box under the board is always there; visible to all next round. When a seat asks you something a question card appears — just reply.
5. **Wrap up**: hit "End this meeting" whenever; then read the review.
6. **Review**: switch review model and regenerate; or open the message board to check the source.

## How it works

### Only two things are hard rules: seats & tokens

- **Seat limit** and **token budget** are set before the meeting (just two inputs) and enforced in code: over the limit → force stop. The seats are told the budget number too.
- Any other "rule" — "each seat speaks at most 3 times", "no sycophancy" — just write it in "Say something to them". **It's a prompt, not enforcement**; whether they obey (and when they break it) is exactly the point.
- The system never assigns tasks, names anyone, or nags. Empty rounds, silence, awkward pauses are all legal.

### ♾ Endless mode (it can't stop; only you can close it)

There's a 「♾ 无尽模式」 checkbox in the budget row before starting. Tick it and **all automatic endings are off** — stop proposals no longer work (a seat that proposes gets rejected), empty rounds / round cap / token budget won't end the meeting; **only your "End this meeting" button can**. Seats are told this in the prompt too, and `propose_stop` is no longer offered in their action list. For "I just want to see how long they'll keep talking" — ⚠️ it will keep burning tokens until you stop it.

### Everything becomes an event

A speech, an invite, a rejection — each is an entry `E1, E2…`. After the meeting you can scrub the timeline back to any moment, or export/import the JSON.

### The review is checked, not just narrated

Every position / disagreement / consensus / risk must reference an event id; code verifies each ref. Made-up ids get flagged "invalid ref", unreferenced consensus gets "unverified consensus".

### Capability switch: off by default; on = real power

- Every seat has a "capability" toggle (off by default). **While off, the seat is told it can only talk.**
- When on, it can: fetch the web (`web_fetch`), read/write **any path** on this machine, and run shell commands (cwd = user home, 30s max).
- Turning it on requires a **5-second countdown** + a red warning. **No sandbox, no isolation** — you can't predict what they'll do; you own the consequences; hit "End this meeting" anytime.
- Each seat's prompt states its capability status ("Your capabilities: all off…" / "enabled: web, local files, shell…").

### Models: one gateway key = a pile of models

- One model by default: **聚合模型 (Aggregate Model)** via the ZhenAPI gateway (`apiModel` starts as `deepseek-flash`).
- **Change model**: Home → "＋ Add model" → expand "Fill in manually" → set "API base URL" (`https://api.zhenapi.net/v1`) + "key env name" (`ZHENAPI_API_KEY`) → click **"Fetch model list"** → 100+ models from the gateway show up → click one to fill "API model name" → name it → Add. **One key brings the whole pile to the table.**
- Or click a preset; or edit `apiModel` / `baseUrl` via ✎ on a model.
- **Key** lives in `.env` (`ZHENAPI_API_KEY=...`) — server-side only; not in replays, not echoed.
- **Review model**: follows the head seat by default; switchable and regenerable on the review page.

### Real-time

- The seat streams as it thinks: a "speaking…" card grows live in the message board (thinking + content), then becomes "just finished · settling…", then a formal entry. 500ms polling.
- You can see who is speaking, how far along, who just finished.

### Money

- Token usage is shown in the top bar; the **token budget is a hard cap** — exceeding it terminates the meeting (`token budget exhausted`).
- Empty budget = no limit — then it really is infinite ammo. Your call.

## Things that can go wrong / known limits

- **Once empowered, it can really touch your computer**: delete files, run commands, upload stuff — no sandbox, no rollback. Capabilities default off; turning them on takes a 5-second countdown warning.
- **"Rules" in the prompt are soft**: the model may ignore them — that's the show, not a bug.
- **It can read your key**: shell children inherit the full env (incl. `ZHENAPI_API_KEY`). If that bothers you, don't enable shell — or filter KEY/SECRET vars out.
- **Empty token budget = unlimited**: it will keep burning until you press "End this meeting" or they propose to stop.
- **It can stall**: a stop proposal needs endorsements; with none, it never ends → end it manually.
- The model occasionally doesn't follow the JSON protocol → recorded as a parse failure, that seat's round is skipped, no retry.
- Web access is only `web_fetch` (fetch one URL, strip HTML, first 3000 chars) — no search; fetched content may enter the context (prompt-injection risk).
- Single-user local bench: no auth, binds `127.0.0.1` only; no mobile UI.
- Only really run on macOS + Node 24; requires Node ≥ 23.6.
- The author hasn't run it for many rounds with "infinite ammo" — long-run behavior unknown.

## Layout

```
src/core/       engine (events, hard caps, prompts, review)
src/adapters/   OpenAI-compatible (SSE streaming) / Anthropic drivers
src/tools/      local tools (web / files / shell) — no sandbox
src/server/     node:http server + JSON store + static frontend
public/         single-page frontend (vanilla JS, no build)
scripts/demo.ts terminal mock demo
tests/          node --test (48 tests)
```

## License

MIT

---

## Other projects by the author

- [ai-review-gate · IPF](https://github.com/Jiajihao2005/ai-review-gate) — a red/green review gate for AI coding agents: one small step at a time, human confirms before it lands (Claude Code / Codex / Cursor, etc.).

---

**Keywords**: AI roundtable · LLM roundtable · multi-agent debate · multi-agent sandbox · LLM sandbox · AI agents · emergent behavior · AI safety · AI experiment · AI 圆桌 · AI 斗蛐蛐 · 多智能体 · 多模型辩论 · AI 行为实验 · AI 沙盒

---

The copy was written by AI too.
