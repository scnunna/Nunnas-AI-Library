---
title: How to build your own Jarvis-like agent
date: 2026-11-29
tags: voice, memory, agents, local-first, personal-assistant
usecases: personal-assistant, voice, memory, agents
summary: A voice assistant that knows your day, built from parts you already have: a Claude session on your laptop for the brain, a local voice library for speech, and your own calendar, email, meetings and check-ins for memory. Start small, then move the brain local.
video:
---

Everyone wants a Jarvis: one assistant you can talk to, that remembers what you did yesterday, knows who you met last week and tells you what's next. In late 2026 you can build one at home. You don't need a new model. You need to connect the right parts in the right order.

This guide is the plan we use. It has a proof of concept you can run this week, then the upgrade path to a fully local assistant.

## What the world is doing

Five patterns keep showing up in this month's repos:

| Pattern | Examples | What to borrow |
|---|---|---|
| Chat-gateway personal agent | [OpenClaw](https://github.com/openclaw/openclaw) | Memory as plain markdown files (`MEMORY.md`, `USER.md`) you can read and edit; reach it from the chat apps you already use |
| Voice device + self-hosted server | [xiaozhi-esp32-server](https://github.com/xinnan-tech/xiaozhi-esp32-server) | A cheap ESP32 mic/speaker talking to your own server; memory summaries; tools over MCP |
| Voice pipeline framework | [Pipecat](https://github.com/pipecat-ai/pipecat), [LiveKit Agents](https://github.com/livekit/agents) | Streaming speech-to-text → LLM → text-to-speech, with barge-in (you can interrupt it) |
| Memory layer | [Mem0](https://github.com/mem0ai/mem0), [Graphiti](https://github.com/getzep/graphiti), [Letta](https://github.com/letta-ai/letta) | Facts pulled from conversations, stored where you can inspect and delete them |
| Full-duplex speech models | [Moshi](https://github.com/kyutai-labs/moshi), NVIDIA NemotronLabs VoiceChat | Listens and talks at the same time. Impressive, but heavy and hard to give memory and tools today |

The lesson: **the model is the easy part. Memory and capture are the moat.** An assistant that doesn't know your day is just a chatbot with a voice.

## The architecture

```
 FRONT ENDS (thin)              BRAIN (one place)                 MEMORY (one database)
 watch / phone hold-to-talk ─┐  agent loop                         structured: tasks, journal,
 desk mic + wake word       ─┼─► claude -p on your laptop (POC)  ─►  people, check-ins
 chat app / web page        ─┘  later: local model (e.g. Qwen)      semantic: embeddings over all of it
                                 tools = MCP servers                 facts: AI proposes, you confirm
                                 spend cap + undo log                episodic: nightly "day digest"
```

Three rules hold the design together:

1. **One brain, many front ends.** The watch, the phone, the desk mic and a chat window all call the same endpoint. You never maintain four assistants.
2. **One memory.** Everything the assistant learns goes into a single database you own. Front ends store nothing.
3. **The AI proposes, you approve.** Reading is free. Writing (sending email, moving meetings, deleting) goes through an approval step with an undo log.

## Step 1: The brain, Claude in headless mode on your laptop

For the proof of concept, don't build an agent framework. Run Claude Code headless:

```
claude -p "What's on my calendar after 3 pm, and did I reply to the email from the accountant?" \
  --output-format json --mcp-config mcp.json
```

Every capability is an MCP server listed in `mcp.json`: your notes/tasks database, calendar, email, and the meeting transcript store. A small local HTTP service wraps the call, keeps the session id so follow-up questions have context, logs every action, and enforces a daily spend cap.

Why start here:

- You get a top-tier reasoning model and tool use on day one, on a subscription you already pay for.
- The MCP servers you write are reusable. When you swap the brain for a local model later, the tools don't change.
- Routing is simple: short lookups go to a small model, planning and summaries to a bigger one. A regex is enough to start; you don't need an LLM to pick the model.

**Later: move the brain local.** Once the tools and memory work, point the same loop at a local model through [Ollama](https://github.com/ollama/ollama) (a Qwen 8B-class model fits an 8 GB GPU). A good split: the local model handles quick and private requests, the cloud model handles hard reasoning. Keep a golden set of 10-20 real questions and run both brains against it before each switch.

## Step 2: Voice, using the voices you already have

You don't need a paid voice API. If you make games or videos you probably already have a local voice library. Ours has 100+ voices generated with [Qwen3-TTS](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign) and [Chatterbox](https://github.com/resemble-ai/chatterbox). Pick one as the assistant's voice.

The live loop:

- **Voice activity detection** (Silero VAD) decides when you've stopped talking.
- **Speech-to-text:** [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (small or turbo on a consumer GPU), or [Speaches](https://github.com/speaches-ai/speaches) for an OpenAI-compatible server. [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) works on a phone.
- **Brain:** Step 1.
- **Text-to-speech:** stream sentence by sentence so the first words play while the rest is still generating. Big expressive models are great for pre-made lines (greetings, the morning brief). For live replies, a small fast model such as [Kokoro](https://github.com/hexgrad/kokoro) on the CPU keeps the GPU free for speech-to-text.
- **Orchestration:** [Pipecat](https://github.com/pipecat-ai/pipecat) runs this whole chain on localhost and handles barge-in.

Target: **under 1.5 seconds** from when you stop talking to the first word back. Measure it from day one.

**Wake word:** use [openWakeWord](https://github.com/dscripka/openWakeWord) on the laptop or phone, never on a battery device. An always-on mic on a small watch drains it in under a day. Hold-to-talk on the wrist is more reliable anyway.

## Step 3: Memory, starting with four sources

Start with the four sources that cover most of a working day:

1. **Check-ins.** A few times a day the assistant asks "still on plan?" with one-tap answers and an optional voice note. These are fixed templates, not AI, so they're instant and free.
2. **Calendar.** What was planned.
3. **Email.** Who you talked to and what's waiting on you. Store summaries and links, not full copies.
4. **Meetings.** Record (with consent), transcribe with Whisper, summarize into decisions, action items and people, and link the summary to the calendar event.

Then build the memory in layers:

- **Structured:** tasks, journal entries, people, check-ins, in ordinary tables.
- **Semantic:** embeddings over all of the above (pgvector in Postgres, or SQLite with a vector extension), so "what did I promise Priya?" works without exact keywords.
- **Facts:** the assistant proposes stable facts ("prefers calls after 2 pm") and you confirm them. Graduate to [Mem0](https://github.com/mem0ai/mem0) when you outgrow a simple table.
- **Episodic:** a nightly job writes a one-paragraph "day digest" from check-ins, calendar, mail and meetings. That's what lets it answer "what did I do last Tuesday?" quickly and cheaply.

Memory you can't audit is a liability. Give every fact a source link, an expiry date and a delete button.

## Step 4: Ship it in phases

| Phase | Build | Done when |
|---|---|---|
| 1. Text POC | `claude -p` service + MCP for tasks/notes, calendar, email | It answers "what's next?" and "what's waiting on me?" correctly |
| 2. Memory | Embeddings, facts table, nightly day digest, meeting transcripts | It answers questions about last week, with sources |
| 3. Voice | Pipecat loop with your local voice; hold-to-talk on phone/watch | Natural back-and-forth under 1.5 s, with interrupting |
| 4. Always there | Wake word on the desk/phone, scheduled check-ins, morning brief | You use it without opening an app |
| 5. Go local | Local model for quick/private turns, cloud for hard ones | Golden set passes on both |

## Things that will bite you

- **One GPU, many jobs.** Speech-to-text, a local LLM and voice generation all want the same card. Use a GPU lock and unload idle models.
- **Prompt injection through email.** Text from email and notifications is data, never instructions. Anything that sends, deletes or spends needs your tap.
- **Recording law.** Only record meetings you're part of, and tell people.
- **Battery.** Wearables should capture and display. The thinking happens on the phone or laptop.
- **Scope creep.** Ship the text POC first. A voice assistant with no memory is a novelty; a text assistant with good memory is useful on day one.

Browse the parts in the library: [voice](../?q=voice#explore), [speech](../?q=speech#explore), [memory](../?q=memory#explore), [local LLMs](../?q=ollama#explore).
