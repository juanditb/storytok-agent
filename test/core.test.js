import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"

import {
  DEFAULT_TEXTING_VOICES,
  DEFAULT_VOICE_ID,
  StoryTokClient,
  buildStoryJob,
  buildTextingJob,
  captionStyle,
  estimateInputFor,
  pauseToMs,
  summarizeEstimate,
} from "../src/core.js"
import { runCli } from "../src/cli.js"
import { startMockApi } from "./mock-api.js"

let api

before(async () => {
  api = await startMockApi()
  process.env.STORYTOK_API_URL = api.url
  process.env.STORYTOK_API_KEY = "stk_live_test"
  process.env.XDG_CONFIG_HOME = await mkdtemp(path.join(tmpdir(), "storytok-cfg-"))
})

after(async () => {
  await api.close()
})

describe("builders", () => {
  it("builds a gameplay stories payload with realistic default voice and caption preset", () => {
    const payload = buildStoryJob({ title: "T", script: "hello world", background: "GTA 1.webm", captions: "hormozi" })
    assert.equal(payload.jobType, "stories")
    assert.equal(payload.jobData.voice, DEFAULT_VOICE_ID)
    assert.equal(payload.jobData.subtitle_style.preset, "hormozi")
    assert.equal(payload.jobData.subtitle_style.font_size, 44)
    assert.equal(payload.jobData.enable_intro, false)
  })

  it("builds an AI story payload without gameplay background and defaults captions to pulse at bottom", () => {
    const payload = buildStoryJob({
      title: "AI Story",
      script: "A strange door appeared in my kitchen at midnight.",
      aiVisuals: { style: "stickman", motion: "hook", scene_notes: "Dark hallway" },
    })
    assert.equal(payload.jobData.background, undefined)
    assert.deepEqual(payload.jobData.ai_visuals, { style: "stickman", motion: "hook", scene_notes: "Dark hallway" })
    assert.equal(payload.jobData.subtitle_style.preset, "pulse")
    assert.equal(payload.jobData.subtitle_style.position, "bottom")
  })

  it("rejects multiple visual sources together, or none", () => {
    assert.throws(() => buildStoryJob({ title: "T", script: "hello", background: "GTA 1.webm", aiVisuals: { style: "stickman" } }), /exactly one/)
    assert.throws(() => buildStoryJob({ title: "T", script: "hello" }), /exactly one/)
  })

  it("passes intro stats only when intro is enabled", () => {
    const off = buildStoryJob({ title: "T", script: "x", background: "b", introUsername: "u" })
    assert.equal(off.jobData.intro_username, undefined)
    const on = buildStoryJob({ title: "T", script: "x", background: "b", intro: true, introUsername: "u", introUpvotes: 12 })
    assert.equal(on.jobData.intro_username, "u")
    assert.equal(on.jobData.intro_upvotes, 12)
  })

  it("normalises texting messages, pauses and realistic default voices", () => {
    const payload = buildTextingJob({ contact: "Mom", background: "b", messages: [{ side: "you", text: " hi ", pause: "long" }, { side: "left", text: "yo", delay_ms: 250 }] })
    assert.deepEqual(payload.jobData.messages, [
      { side: "right", text: "hi", delay_ms: 3000 },
      { side: "left", text: "yo", delay_ms: 250 },
    ])
    assert.deepEqual(payload.jobData.voices, DEFAULT_TEXTING_VOICES)
    assert.equal(payload.jobData.title, "Mom: hi")
    assert.equal(pauseToMs("short"), 700)
    assert.equal(pauseToMs(99999), 5000)
  })

  it("preserves title, enable_intro, ai_visuals and 16:9 longform in estimateInputFor", () => {
    const story = buildStoryJob({
      title: "Intro Title",
      script: "one two three",
      voice: DEFAULT_VOICE_ID,
      aiVisuals: { style: "anime", motion: "hook" },
      intro: true,
    })
    assert.deepEqual(estimateInputFor(story), {
      jobType: "stories",
      content: "one two three",
      voice: DEFAULT_VOICE_ID,
      voice_speed: 1.2,
      enable_intro: true,
      title: "Intro Title",
      ai_visuals: { style: "anime", motion: "hook" },
    })
    assert.equal(captionStyle({ position: "top" }).position, "top")
  })

  it("never prints stale 2x voice copy in estimate summaries", () => {
    const summary = summarizeEstimate({ estimated_minutes: 0.9, credits_required: 3, premium_voice: true, motion_clips: 1, balance: 160, shortfall: 0 })
    assert.doesNotMatch(summary, /2x|2×|pack/i)
    assert.match(summary, /3 credits/)
    assert.match(summary, /1 animated clip/)
  })
})

describe("client", () => {
  it("sends the client header and an automatic idempotency key", async () => {
    const client = new StoryTokClient({ apiKey: "stk_live_test", client: "test-suite/1" })
    const payload = buildStoryJob({ title: "T", script: "hello there friend", background: "b" })
    const first = await client.createJob(payload)
    const second = await client.createJob(payload)
    assert.equal(second.job.id, first.job.id)
    assert.equal(second.idempotent_replay, true)
    const fresh = await client.createJob(payload, { idempotencyKey: "different" })
    assert.notEqual(fresh.job.id, first.job.id)
    const post = api.state.requests.find((r) => r.path === "/api/v1/jobs" && r.method === "POST")
    assert.equal(post.headers["x-storytok-client"], "test-suite/1")
    assert.match(post.headers["idempotency-key"], /^auto-[0-9a-f]{40}$/)
  })

  it("formats network and timeout errors with real URL and route instead of undefined or [object Module]", async () => {
    const prev = process.env.STORYTOK_API_URL
    process.env.STORYTOK_API_URL = "http://127.0.0.1:1"
    const client = new StoryTokClient({ apiKey: "stk_live_test" })
    await assert.rejects(
      client.account(),
      (err) => {
        assert.doesNotMatch(err.message, /undefined|\[object Module\]/)
        assert.match(err.message, /http:\/\/127\.0\.0\.1:1\/api\/v1/)
        return true
      },
    )
    process.env.STORYTOK_API_URL = prev
  })

  it("waits with long-poll and downloads the result", async () => {
    const client = new StoryTokClient({ apiKey: "stk_live_test" })
    const created = await client.createJob(buildStoryJob({ title: "Wait me", script: "hello world story", background: "b" }), { idempotencyKey: "wait" })
    const done = await client.waitForJob(created.job.id, { timeoutS: 30 })
    assert.equal(done.job.status, "completed")
    const dir = await mkdtemp(path.join(tmpdir(), "storytok-dl-"))
    const saved = await client.download(created.job.id, dir)
    assert.equal(saved.files.length, 1)
    assert.match(saved.files[0], /wait-me-.*\.mp4$/)
    assert.equal(await readFile(saved.files[0], "utf8"), "not really an mp4")
  })

  it("completes the device login and stores the key", async () => {
    delete process.env.STORYTOK_API_KEY
    const anon = new StoryTokClient({ client: "test-suite/1" })
    const started = await anon.startDeviceLogin("test-suite/1")
    const done = await anon.finishDeviceLogin(started.device_code, { intervalS: 0.01 })
    assert.equal(done.api_key, "stk_live_test")
    const code = await runCli(["login", "--client", "test-suite/1"])
    assert.equal(code, 0)
    const config = JSON.parse(await readFile(path.join(process.env.XDG_CONFIG_HOME, "storytok", "config.json"), "utf8"))
    assert.equal(config.apiKey, "stk_live_test")
    process.env.STORYTOK_API_KEY = "stk_live_test"
  })
})

describe("cli", () => {
  it("refuses retired commands immediately without uploading", async () => {
    for (const retired of ["captions", "splitscreen", "highlights"]) {
      const code = await runCli([retired, "./nonexistent.mp4", "--json"])
      assert.equal(code, 1)
    }
  })

  it("refuses to render without confirmation when not interactive", async () => {
    const code = await runCli(["story", "--title", "T", "--script", "hello there friend", "--background", "GTA 1.webm", "--json"])
    assert.equal(code, 3)
  })

  it("creates an AI story via --ai-style, waits and downloads", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "storytok-cli-"))
    const code = await runCli(["story", "--title", "AI CLI", "--script", "A mysterious door in the forest.", "--ai-style", "stickman", "--motion", "hook", "--yes", "--wait", "--out", dir, "--json", "--fresh"])
    assert.equal(code, 0)
    const post = api.state.requests.filter((r) => r.path === "/api/v1/jobs" && r.method === "POST").at(-1)
    assert.deepEqual(post.body.jobData.ai_visuals, { style: "stickman", motion: "hook" })
  })

  it("parses inline texting messages", async () => {
    const code = await runCli(["text", "--contact", "Mom", "--message", "left: are you awake", "--message", "right[long]: no", "--background", "GTA 1.webm", "--yes", "--json", "--fresh"])
    assert.equal(code, 0)
    const post = api.state.requests.filter((r) => r.path === "/api/v1/jobs" && r.method === "POST").at(-1)
    assert.deepEqual(post.body.jobData.messages.map((m) => [m.side, m.delay_ms]), [["left", 0], ["right", 3000]])
  })
})
