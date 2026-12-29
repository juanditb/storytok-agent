// In-process StoryTok API mock for CLI and MCP tests.

import { createServer } from "node:http"

// Tiny 1x1 valid PNG bytes for thumbnail preview testing.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
)

export async function startMockApi({ apiKey = "stk_live_test" } = {}) {
  const state = { jobs: new Map(), idempotency: new Map(), requests: [], device: new Map() }
  let counter = 0
  const nextId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`

  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBuffer = Buffer.concat(chunks)
    const isJson = (req.headers["content-type"] ?? "").includes("json")
    const raw = rawBuffer.toString("utf8")
    const body = isJson && raw ? JSON.parse(raw) : null
    const url = new URL(req.url, "http://localhost")
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body })

    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(payload))
    }
    const fail = (status, code, message, extra = {}) => send(status, { success: false, error: { code, message, ...extra } })

    const publicPath = url.pathname.startsWith("/api/v1/device/") || url.pathname.startsWith("/file/") || url.pathname.startsWith("/thumb/")
    if (!publicPath && req.headers.authorization !== `Bearer ${apiKey}`) {
      return fail(401, "unauthorized", "Missing or invalid API key")
    }

    if (url.pathname === "/api/v1/account") {
      return send(200, {
        success: true,
        account: {
          credits: { minute_credit: 160, subscription_credit: 160, permanent_credit: 0, trial_credit: 0, legacy_render: 0 },
          subscription: { plan: "creator", status: "active", interval: "month", monthly_credits: 160 },
          entitlements: { api: true, teams: false, top_ups: true },
          pricing: {
            unit: "1 credit per rendered minute, rounded up with a 5-second grace period at each minute boundary, minimum 1",
            premium_voice_multiplier: 1,
            footage_credits_per_minute: 1,
            texting_credits_per_minute: 1,
            ai_visuals_credits_per_minute: 2,
            ai_story_credits_per_minute: 3,
            longform_credits_per_minute: 3,
            motion_clips: { first: 2, further: 1 },
            trial_renders_watermarked: true,
          },
          key: { daily_credit_cap: 30, reserved_today: 0, remaining_today: 30 },
          limits: { active_jobs: 0, max_active_jobs: 4, max_story_chars: 12000, max_longform_minutes: 8, max_longform_chars: 65000, max_conversation_messages: 60 },
        },
      })
    }
    if (url.pathname === "/api/v1/catalog") {
      return send(200, {
        success: true,
        formats: ["stories", "ai_story", "longform_16x9", "fake_text"],
        default_voice: "nPczCjzI2devNBz1zQrb",
        default_texting_voices: { left: "TX3LPaxmHKxFdv7VOQHJ", right: "cgSgspJ2msm6clMCkdW9" },
        voices: [
          { id: "nPczCjzI2devNBz1zQrb", name: "Brian", language: "US English", gender: "male", accent: "American", description: "Deep storyteller", provider: "elevenlabs", premium: true, legacy: false },
          { id: "TX3LPaxmHKxFdv7VOQHJ", name: "Liam", language: "US English", gender: "male", accent: "American", description: "Lively narrator", provider: "elevenlabs", premium: true, legacy: false },
          { id: "Joanna", name: "Joanna", language: "US English", gender: "female", accent: "US", description: "Legacy voice", provider: "polly", premium: false, legacy: true },
        ],
        ai_visual_styles: [
          { id: "stickman", label: "Stickman", description: "Simple figures in a painted world", group: "Stickman" },
          { id: "anime", label: "Anime", description: "Hand-painted anime look", group: "Drama" },
        ],
        caption_presets: [
          { id: "pulse", label: "Pulse", description: "Big phrases with gold active word", kind: "design" },
          { id: "classic", label: "Classic", description: "One word pop", kind: "preset" },
          { id: "hormozi", label: "Hormozi", description: "Three-word yellow highlight", kind: "preset" },
        ],
        story_motions: ["off", "hook", "key", "all"],
        motion_clip_credits: { first: 2, further: 1 },
        chat_themes: [{ id: "imessage_dark", label: "iMessage Dark" }],
        backgrounds: ["GTA 1.webm", "Minecraft 4.mp4"],
        music: ["lofi-1.mp3"],
        longform: { aspect_ratio: "16:9", credits_per_minute: 3, durations_minutes: [5, 8, 12, 15, 20, 30, 45], niches: ["business_history", "stickman_explainer"] },
      })
    }
    if (url.pathname === "/api/v1/estimate") {
      if (["subtitles", "splitscreen", "highlights"].includes(body.jobType)) {
        return fail(410, "format_retired", "This format has been retired.")
      }
      if (body.jobType === "stories" && String(body.content ?? "").length < 5) {
        return fail(400, "invalid_request", "Invalid estimate request", {
          issues: [{ path: ["content"], message: "Write at least 50 characters" }],
        })
      }
      let credits = 1
      let motionClips = 0
      if (body.jobType === "stories") {
        if (body.aspect_ratio === "16:9" && body.longform?.minutes) {
          credits = body.longform.minutes * 3
        } else {
          const words = `${body.enable_intro && body.title ? `${body.title} ` : ""}${body.content}`.trim().split(/\s+/).length
          const mins = Math.max(1, Math.ceil(words / 150))
          const rate = body.ai_visuals ? 3 : 1
          motionClips = body.ai_visuals?.motion === "hook" ? 1 : 0
          credits = mins * rate + (motionClips > 0 ? 2 : 0)
        }
      }
      return send(200, {
        success: true,
        estimate: {
          credits_required: credits,
          credits_per_minute: body.aspect_ratio === "16:9" ? 3 : body.ai_visuals ? 3 : 1,
          estimated_minutes: body.longform?.minutes ?? credits * 0.5,
          premium_voice: true,
          animated_hook: motionClips > 0,
          motion_clips: motionClips,
          motion_credits: motionClips > 0 ? 2 : 0,
          details: "mock",
          balance: 160,
          shortfall: Math.max(0, credits - 160),
        },
      })
    }
    if (url.pathname === "/api/v1/reddit/import") {
      return send(200, {
        success: true,
        post: {
          title: "Imported title",
          content: "Imported body text with enough characters to narrate properly.",
          metadata: { subreddit: "r/test", author: "someone", score: 1234, num_comments: 56, original_url: body.url },
        },
      })
    }
    if (url.pathname === "/api/v1/jobs" && req.method === "POST") {
      if (body.jobData?.title === "TRIGGER_PLAN") {
        return fail(403, "plan_required", "API access requires Creator, Studio or Scale.", { upgrade_url: "https://storytok.ai/pricing" })
      }
      const key = req.headers["idempotency-key"]
      if (key && state.idempotency.has(key)) {
        return send(200, { success: true, job: state.jobs.get(state.idempotency.get(key)), idempotent_replay: true })
      }
      const id = nextId()
      const job = {
        id,
        job_type: body.jobType,
        title: body.jobData.title,
        status: "queued",
        progress: 0,
        stage: null,
        credits_reserved: body.jobData.ai_visuals ? 3 : 1,
        credits_charged: 0,
        created_at: new Date().toISOString(),
        client: req.headers["x-storytok-client"] ?? null,
      }
      state.jobs.set(id, job)
      if (key) state.idempotency.set(key, id)
      return send(202, { success: true, job, daily_cap: { cap: 30, remaining: 29 } })
    }
    if (url.pathname === "/api/v1/jobs" && req.method === "GET") {
      return send(200, { success: true, jobs: [...state.jobs.values()] })
    }
    const jobMatch = /^\/api\/v1\/jobs\/([^/]+)$/.exec(url.pathname)
    if (jobMatch) {
      const job = state.jobs.get(jobMatch[1])
      if (!job) return fail(404, "not_found", "Job not found")
      if (job.status === "queued") job.status = "processing"
      else if (job.status === "processing") {
        job.status = "completed"
        job.credits_charged = job.credits_reserved
        job.completed_at = new Date().toISOString()
      }
      const payload = {
        success: true,
        job,
        studio_url: `http://127.0.0.1:${server.address().port}/job/${job.id}`,
      }
      if (job.status === "completed") {
        payload.download_url = `http://127.0.0.1:${server.address().port}/file/${job.id}.mp4`
        payload.thumbnail_url = `http://127.0.0.1:${server.address().port}/thumb/${job.id}.png`
      }
      return send(200, payload)
    }
    if (url.pathname.startsWith("/file/")) {
      res.writeHead(200, { "content-type": "video/mp4" })
      return res.end(Buffer.from("not really an mp4"))
    }
    if (url.pathname.startsWith("/thumb/")) {
      res.writeHead(200, { "content-type": "image/png" })
      return res.end(TINY_PNG)
    }
    if (url.pathname === "/api/v1/device/code") {
      const deviceCode = `device-${nextId()}`
      state.device.set(deviceCode, { polls: 0, client: body.client })
      return send(200, {
        success: true,
        device_code: deviceCode,
        user_code: "ABCD-2345",
        verification_uri: "http://localhost/connect",
        verification_uri_complete: "http://localhost/connect?code=ABCD2345",
        expires_in: 600,
        interval: 0.01,
      })
    }
    if (url.pathname === "/api/v1/device/token") {
      const entry = state.device.get(body.device_code)
      if (!entry) return fail(404, "not_found", "Unknown device code.")
      entry.polls += 1
      if (entry.polls < 3) return fail(428, "authorization_pending", "Waiting for approval.")
      return send(200, { success: true, api_key: apiKey, key_name: `${entry.client} (test)` })
    }
    return fail(404, "not_found", `No mock for ${req.method} ${url.pathname}`)
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
