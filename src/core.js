// Shared core for the StoryTok CLI and MCP server: HTTP client,
// estimates, job creation with retry-safe idempotency, waiting, downloads,
// and the device-code login. Plain ESM, Node 20+, no build step.

import { createHash, randomUUID } from "node:crypto"
import { createWriteStream, readFileSync } from "node:fs"
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { Readable } from "node:stream"

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
export const DEFAULT_BASE_URL = "https://storytok.ai/api/v1"
export const SITE_URL = "https://storytok.ai"
export const FORMATS = ["stories", "fake_text"]
export const RETIRED_FORMATS = ["subtitles", "splitscreen", "highlights"]

// Default realistic ElevenLabs voices matching the StoryTok studio.
export const DEFAULT_VOICE_ID = "nPczCjzI2devNBz1zQrb" // Brian
export const DEFAULT_TEXTING_VOICES = {
  left: "TX3LPaxmHKxFdv7VOQHJ", // Liam
  right: "cgSgspJ2msm6clMCkdW9", // Jessica
}

/* ------------------------------------------------------------------ *
 * Config: STORYTOK_API_KEY env wins; otherwise ~/.config/storytok/config.json
 * ------------------------------------------------------------------ */

export function configPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config")
  return path.join(base, "storytok", "config.json")
}

export async function readConfig() {
  try {
    return JSON.parse(await readFile(configPath(), "utf8"))
  } catch {
    return {}
  }
}

export async function writeConfig(config) {
  const file = configPath()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
  await chmod(file, 0o600).catch(() => undefined)
}

export async function resolveApiKey() {
  const fromEnv = process.env.STORYTOK_API_KEY?.trim()
  if (fromEnv) return fromEnv
  const config = await readConfig()
  return typeof config.apiKey === "string" ? config.apiKey : null
}

export function baseUrl() {
  const raw = process.env.STORYTOK_API_URL?.trim()
  if (!raw) return DEFAULT_BASE_URL
  const trimmed = raw.replace(/\/+$/, "")
  return trimmed.endsWith("/api/v1") ? trimmed : `${trimmed}/api/v1`
}

export function siteUrl() {
  return baseUrl().replace(/\/api\/v1$/, "")
}

/* ------------------------------------------------------------------ *
 * HTTP & Errors
 * ------------------------------------------------------------------ */

export class StoryTokError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message)
    this.name = "StoryTokError"
    this.status = status
    this.code = code
    this.details = details
  }
}

/** Formats an API or validation error into a concise message with field issues and a next step. */
export function formatErrorForAgent(error) {
  if (!(error instanceof StoryTokError)) {
    return { code: "unexpected", message: String(error?.message ?? error), next: "Check the inputs and try again." }
  }
  const details = error.details && typeof error.details === "object" ? error.details : {}
  const issues = Array.isArray(details.issues)
    ? details.issues.map((issue) => ({
        path: Array.isArray(issue.path) ? issue.path.join(".") : String(issue.path ?? ""),
        message: String(issue.message ?? ""),
      }))
    : undefined

  let next = "Fix the reported issue and try again."
  if (error.code === "no_api_key" || error.code === "unauthorized") {
    next = `Run \`npx -y storytok-agent login\` in your terminal, or set STORYTOK_API_KEY from ${siteUrl()}/settings/developer.`
  } else if (error.code === "plan_required") {
    next = `Upgrade to a plan with API access (Creator, Studio or Scale) at ${details.upgrade_url ?? `${siteUrl()}/pricing`}.`
  } else if (error.code === "insufficient_credits") {
    next = `Add credits or upgrade at ${siteUrl()}/pricing, then retry.`
  } else if (error.code === "daily_cap_reached") {
    next = `Raise this key's daily credit cap at ${siteUrl()}/settings/developer or wait until the 24-hour window rolls over.`
  } else if (error.code === "too_many_active_jobs") {
    next = "Wait for a running video to finish (check list_jobs), then retry with the same inputs."
  } else if (error.code === "format_retired") {
    next = "Use create_story_video (gameplay, AI story, or 16:9) or create_texting_story instead."
  } else if (error.code === "request_in_progress") {
    next = "Wait a few seconds and check list_jobs or retry with the same inputs."
  } else if (error.code === "timeout" || error.code === "network_error") {
    next = `Check connectivity to ${siteUrl()} and retry once.`
  }

  return {
    code: error.code ?? "error",
    message: error.message,
    ...(error.status ? { status: error.status } : {}),
    ...(issues?.length ? { issues } : {}),
    ...(details.upgrade_url ? { upgrade_url: details.upgrade_url } : {}),
    ...(details.daily_cap !== undefined ? { daily_cap: details.daily_cap, reserved_today: details.reserved_today } : {}),
    ...(details.shortfall !== undefined ? { shortfall: details.shortfall } : {}),
    next,
  }
}

export class StoryTokClient {
  constructor({ apiKey, client } = {}) {
    this.apiKey = apiKey ?? null
    this.client = client ?? `cli/${VERSION}`
    this.base = baseUrl()
  }

  async request(method, route, { body, headers, auth = true, timeoutMs = 120_000 } = {}) {
    const url = `${this.base}${route}`
    const requestHeaders = {
      accept: "application/json",
      "x-storytok-client": this.client,
      ...(headers ?? {}),
    }
    if (auth) {
      if (!this.apiKey) {
        throw new StoryTokError(
          `No API key. Run \`npx -y storytok-agent login\`, or set STORYTOK_API_KEY (create one at ${siteUrl()}/settings/developer).`,
          { code: "no_api_key" },
        )
      }
      requestHeaders.authorization = `Bearer ${this.apiKey}`
    }
    let payload
    if (body !== undefined) {
      requestHeaders["content-type"] = "application/json"
      payload = JSON.stringify(body)
    }
    let response
    try {
      response = await fetch(url, {
        method,
        headers: requestHeaders,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (cause) {
      const timedOut = cause?.name === "TimeoutError" || cause?.name === "AbortError"
      throw new StoryTokError(
        timedOut
          ? `StoryTok did not answer within ${Math.round(timeoutMs / 1000)} s (${method} ${route}).`
          : `Could not reach StoryTok at ${this.base}: ${cause?.cause?.message ?? cause?.message ?? cause}`,
        { code: timedOut ? "timeout" : "network_error" },
      )
    }
    const text = await response.text()
    let data
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { raw: text }
    }
    if (!response.ok) {
      const error = data?.error ?? {}
      throw new StoryTokError(error.message ?? `HTTP ${response.status}`, {
        status: response.status,
        code: error.code ?? "http_error",
        details: error,
      })
    }
    return data
  }

  get(route, options) {
    return this.request("GET", route, options)
  }

  post(route, body, options) {
    return this.request("POST", route, { ...options, body })
  }

  /* ---------------------------- read ---------------------------- */

  async account() {
    return this.get("/account")
  }

  async catalog() {
    return this.get("/catalog")
  }

  async listJobs({ limit = 20, status, jobType, versions } = {}) {
    const params = new URLSearchParams({ limit: String(limit) })
    if (status) params.set("status", status)
    if (jobType) params.set("job_type", jobType)
    if (versions) params.set("versions", versions)
    return this.get(`/jobs?${params}`)
  }

  async getJob(jobId, { wait = 0 } = {}) {
    if (!UUID_RE.test(String(jobId))) throw new StoryTokError("Job id must be a UUID.", { code: "invalid_input" })
    const suffix = wait > 0 ? `?wait=${Math.min(60, Math.floor(wait))}` : ""
    return this.get(`/jobs/${encodeURIComponent(jobId)}${suffix}`, { timeoutMs: 90_000 })
  }

  async waitForJob(jobId, { timeoutS = 240, onProgress } = {}) {
    const deadline = Date.now() + timeoutS * 1000
    let last
    while (true) {
      const remaining = Math.max(0, Math.floor((deadline - Date.now()) / 1000))
      const startedAt = Date.now()
      last = await this.getJob(jobId, { wait: Math.min(45, remaining) })
      await onProgress?.(last.job)
      if (["completed", "failed", "canceled"].includes(last.job.status)) return last
      if (Date.now() >= deadline) return { ...last, timed_out: true }
      if (Date.now() - startedAt < 1000) await sleep(2000)
    }
  }

  async estimate(input) {
    return this.post("/estimate", input)
  }

  async importReddit(url) {
    return this.post("/reddit/import", { url }, { timeoutMs: 125_000 })
  }

  /* ---------------------------- write --------------------------- */

  async createJob(payload, { idempotencyKey } = {}) {
    const key = idempotencyKey ?? `auto-${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 40)}`
    return this.post("/jobs", payload, { headers: { "idempotency-key": key } })
  }

  /** Saves the finished MP4 (or historical highlight clips + zip) into destDir. */
  async download(jobId, destDir = process.cwd()) {
    if (!UUID_RE.test(String(jobId))) throw new StoryTokError("Job id must be a UUID.", { code: "invalid_input" })
    const result = await this.getJob(jobId)
    const job = result.job
    if (job.status !== "completed") {
      throw new StoryTokError(`Job is ${job.status}, nothing to download yet.`, { code: "not_ready" })
    }
    await mkdir(destDir, { recursive: true })
    const files = []
    const slug = slugify(job.title || job.job_type)
    if (Array.isArray(result.clips) && result.clips.length > 0) {
      for (const [index, clip] of result.clips.entries()) {
        if (!clip.download_url) continue
        const file = path.join(destDir, `${slug}-clip-${index + 1}-${slugify(clip.title || "clip")}.mp4`)
        await downloadTo(clip.download_url, file)
        files.push(file)
      }
      if (result.download_url) {
        const file = path.join(destDir, `${slug}-clips.zip`)
        await downloadTo(result.download_url, file)
        files.push(file)
      }
    } else if (result.download_url) {
      const file = path.join(destDir, `${slug}-${jobId.slice(0, 8)}.mp4`)
      await downloadTo(result.download_url, file)
      files.push(file)
    }
    return { job, files }
  }

  /* ---------------------------- login --------------------------- */

  async startDeviceLogin(client) {
    const safe = String(client).replace(/\s+/g, "-").replace(/[^A-Za-z0-9._\/-]/g, "").slice(0, 60) || `cli/${VERSION}`
    return this.post("/device/code", { client: safe }, { auth: false })
  }

  async finishDeviceLogin(deviceCode, { intervalS = 3, timeoutS = 600, onTick } = {}) {
    const deadline = Date.now() + timeoutS * 1000
    while (Date.now() < deadline) {
      try {
        return await this.post("/device/token", { device_code: deviceCode }, { auth: false })
      } catch (error) {
        if (error instanceof StoryTokError && error.status === 428) {
          onTick?.()
          await sleep(intervalS * 1000)
          continue
        }
        throw error
      }
    }
    throw new StoryTokError("Timed out waiting for approval. Run `storytok login` again.", { code: "login_timeout" })
  }
}

/* ------------------------------------------------------------------ *
 * Format builders: friendly inputs -> API payloads
 * ------------------------------------------------------------------ */

const DEFAULT_CAPTIONS = {
  font_size: 44,
  text_color: "#FFFFFF",
  border_color: "#000000",
  border_width: 6,
  position: "center",
}

const AI_STORY_DEFAULT_CAPTIONS = {
  ...DEFAULT_CAPTIONS,
  text_color: "#ffffff",
  border_color: "#0b0b12",
  position: "bottom",
  preset: "pulse",
}

export function captionStyle(input, { aiVisuals = false } = {}) {
  const base = aiVisuals ? AI_STORY_DEFAULT_CAPTIONS : { ...DEFAULT_CAPTIONS, preset: "classic" }
  if (!input) return { ...base }
  if (typeof input === "string") return { ...base, preset: input }
  return { ...base, ...input }
}

export function buildStoryJob({
  title,
  script,
  voice = DEFAULT_VOICE_ID,
  speed = 1.2,
  background,
  aiVisuals,
  stage3d,
  captions,
  intro = false,
  introUsername,
  introUpvotes,
  introComments,
  hookTitle,
  soundEffects,
  niche,
  aspectRatio,
  chapters,
  longform,
  music,
}) {
  if (!title) throw new StoryTokError("A title is required.", { code: "invalid_input" })
  if (!script) throw new StoryTokError("A script is required.", { code: "invalid_input" })
  const sources = Number(Boolean(background)) + Number(Boolean(aiVisuals)) + Number(Boolean(stage3d))
  if (sources !== 1) {
    throw new StoryTokError("Pick exactly one visual source: background, ai_visuals, or stage3d.", { code: "invalid_input" })
  }
  const jobData = {
    title,
    content: script,
    voice,
    voice_speed: speed,
    subtitle_style: captionStyle(captions, { aiVisuals: Boolean(aiVisuals) }),
    enable_intro: Boolean(intro),
  }
  if (background) jobData.background = background
  if (aiVisuals) {
    jobData.ai_visuals = {
      style: aiVisuals.style,
      ...(aiVisuals.motion ? { motion: aiVisuals.motion } : {}),
      ...(aiVisuals.cast?.length ? { cast: aiVisuals.cast } : {}),
      ...(aiVisuals.scene_notes ? { scene_notes: aiVisuals.scene_notes } : {}),
    }
  }
  if (stage3d) {
    jobData.stage3d = {
      look: stage3d.look,
      ...(stage3d.template ? { template: stage3d.template } : {}),
      ...(stage3d.cast?.length ? { cast: stage3d.cast } : {}),
      ...(stage3d.notes ? { notes: stage3d.notes } : {}),
    }
  }
  if (intro) {
    if (introUsername) jobData.intro_username = introUsername
    if (Number.isFinite(introUpvotes)) jobData.intro_upvotes = introUpvotes
    if (Number.isFinite(introComments)) jobData.intro_comments = introComments
  }
  if (hookTitle !== undefined) jobData.hook_title = hookTitle
  if (soundEffects !== undefined) jobData.sound_effects = Boolean(soundEffects)
  if (niche) jobData.niche = niche
  if (aspectRatio) jobData.aspect_ratio = aspectRatio
  if (chapters) jobData.chapters = chapters
  if (longform) jobData.longform = longform
  if (music) jobData.music = musicFor(music)
  return { jobType: "stories", preset: "modern", jobData }
}

export function buildTextingJob({
  title,
  contact,
  messages,
  theme = "imessage_dark",
  voices,
  narration = "both",
  speed = 1.2,
  sfx = true,
  background,
  music,
}) {
  if (!contact) throw new StoryTokError("A contact name is required.", { code: "invalid_input" })
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new StoryTokError("At least one message is required.", { code: "invalid_input" })
  }
  if (!background) throw new StoryTokError("Pick a background from the catalog.", { code: "invalid_input" })
  const normalized = messages.map((message) => ({
    side: message.side === "right" || message.side === "you" ? "right" : "left",
    text: String(message.text ?? "").trim(),
    delay_ms: pauseToMs(message.pause ?? message.delay_ms),
  }))
  const resolvedVoices = {
    left: voices?.left ?? DEFAULT_TEXTING_VOICES.left,
    right: voices?.right ?? DEFAULT_TEXTING_VOICES.right,
  }
  const jobData = {
    title: title || `${contact}: ${normalized[0].text.slice(0, 40)}`,
    contact_name: contact,
    messages: normalized,
    theme,
    narration,
    voices: resolvedVoices,
    voice_speed: speed,
    sfx: Boolean(sfx),
    background,
  }
  if (music) jobData.music = musicFor(music)
  return { jobType: "fake_text", preset: "modern", jobData }
}

/** Converts a job payload into the matching /estimate request without dropping intro, AI visuals or 16:9 fields. */
export function estimateInputFor(payload) {
  const { jobType, jobData } = payload
  if (jobType === "stories") {
    return {
      jobType,
      content: jobData.content,
      voice: jobData.voice,
      voice_speed: jobData.voice_speed,
      enable_intro: Boolean(jobData.enable_intro),
      ...(jobData.enable_intro && jobData.title ? { title: jobData.title } : {}),
      ...(jobData.ai_visuals ? { ai_visuals: jobData.ai_visuals } : {}),
      ...(jobData.stage3d ? { stage3d: jobData.stage3d } : {}),
      ...(jobData.aspect_ratio ? { aspect_ratio: jobData.aspect_ratio } : {}),
      ...(jobData.longform ? { longform: jobData.longform } : {}),
      ...(jobData.chapters ? { chapters: jobData.chapters } : {}),
    }
  }
  if (jobType === "fake_text") {
    return { jobType, messages: jobData.messages, voices: jobData.voices, narration: jobData.narration, voice_speed: jobData.voice_speed }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

const PAUSES = { none: 0, short: 700, medium: 1500, long: 3000 }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"])
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024

export function pauseToMs(value) {
  if (value === undefined || value === null || value === "") return 0
  if (typeof value === "number") return Math.max(0, Math.min(5000, Math.round(value)))
  if (value in PAUSES) return PAUSES[value]
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.min(5000, Math.round(n))) : 0
}

export function musicFor(music) {
  if (typeof music === "string") return { key: music, volume: 18 }
  const volume = music.volume === undefined ? 18 : Math.round(Number(music.volume))
  if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw new StoryTokError("music.volume must be 0-100.", { code: "invalid_input" })
  return { key: music.key, volume }
}

export function defaultDownloadDir() {
  const cwd = process.cwd()
  if (cwd === path.parse(cwd).root) return path.join(homedir(), "Downloads", "storytok")
  return cwd
}

export function slugify(value, max = 48) {
  const full = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (full.length <= max) return full || "video"
  const cut = full.slice(0, max + 1)
  const boundary = cut.lastIndexOf("-")
  return (boundary > max / 2 ? cut.slice(0, boundary) : cut.slice(0, max)) || "video"
}

export function formatCredits(n) {
  return `${n} credit${n === 1 ? "" : "s"}`
}

export function formatMinutes(minutes) {
  const total = Math.max(0, Math.round(minutes * 60))
  const m = Math.floor(total / 60)
  const s = total % 60
  if (m === 0) return `${s} s`
  return s === 0 ? `${m} min` : `${m} min ${s} s`
}

export function summarizeEstimate(estimate) {
  const parts = [`~${formatMinutes(estimate.estimated_minutes)}`, formatCredits(estimate.credits_required)]
  if (estimate.motion_clips > 0) parts.push(`includes ${estimate.motion_clips} animated clip${estimate.motion_clips === 1 ? "" : "s"}`)
  parts.push(`balance ${estimate.balance}`)
  if (estimate.shortfall > 0) parts.push(`short by ${estimate.shortfall} (upgrade or top up at ${siteUrl()}/pricing)`)
  return parts.join(" | ")
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function newIdempotencyKey() {
  return randomUUID()
}

/** Fetches a small preview thumbnail as base64 for inline MCP image blocks. Returns null on any failure. */
export async function fetchInlineImage(url) {
  if (!url) return null
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
    if (!response.ok) return null
    const mimeType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    if (!ALLOWED_IMAGE_MIME.has(mimeType)) return null
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length === 0 || buf.length > MAX_INLINE_IMAGE_BYTES) return null
    return { type: "image", data: buf.toString("base64"), mimeType }
  } catch {
    return null
  }
}

async function downloadTo(url, file) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) })
  if (!response.ok || !response.body) throw new StoryTokError(`Download failed (${response.status})`, { status: response.status, code: "download_failed" })
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
}
