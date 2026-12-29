// MCP server over stdio. Creating tools are two-phase: call without confirm
// first to get a live cost estimate from StoryTok, show the user the credits,
// and only call again with confirm=true after they agree.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import path from "node:path"
import { z } from "zod"

import {
  DEFAULT_TEXTING_VOICES,
  DEFAULT_VOICE_ID,
  StoryTokClient,
  StoryTokError,
  VERSION,
  buildStoryJob,
  buildTextingJob,
  defaultDownloadDir,
  estimateInputFor,
  fetchInlineImage,
  formatErrorForAgent,
  newIdempotencyKey,
  resolveApiKey,
  siteUrl,
  summarizeEstimate,
} from "./core.js"

const CONFIRM_RULE =
  "Two-phase: call without confirm first to get a live credit estimate from StoryTok, show the user the credits and length, and only call again with confirm=true after they agree. Repeating confirm=true with identical inputs replays the same job without a second charge; pass fresh=true only for a deliberate re-render."

function text(value, extraContent = []) {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
      ...extraContent,
    ],
  }
}

function errorResult(error) {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(formatErrorForAgent(error), null, 2) }] }
}

const captionsSchema = z
  .union([
    z.string().describe("A caption design or preset id from browse_catalog, e.g. 'pulse', 'ribbon', 'hormozi', 'classic'."),
    z.object({
      preset: z.string().optional(),
      font_size: z.number().int().min(16).max(72).optional(),
      text_color: z.string().optional(),
      border_color: z.string().optional(),
      border_width: z.number().int().min(0).max(12).optional(),
      position: z.enum(["top", "center", "bottom"]).optional(),
      highlight_color: z.string().optional(),
    }),
  ])
  .optional()

const musicSchema = z
  .union([
    z.string().describe("A music key from browse_catalog (stock, 'auto' for mood-matched music, or 'custom:<id>')."),
    z.object({ key: z.string(), volume: z.number().int().min(0).max(100).default(18) }).describe("Music key plus volume 0-100."),
  ])
  .optional()
  .describe("Background music. Omit for none.")

const aiVisualsSchema = z
  .object({
    style: z.string().min(1).describe("An AI visual look id from browse_catalog(section='ai_visual_styles')."),
    motion: z.string().optional().describe("Optional paid moving clips option from browse_catalog(section='story_motions')."),
    cast: z
      .array(z.object({ name: z.string().min(1).max(40), description: z.string().min(1).max(240) }))
      .max(6)
      .optional()
      .describe("Recurring characters so people stay consistent across scenes."),
    scene_notes: z.string().max(1000).optional().describe("Visual direction notes applied across scenes."),
  })
  .optional()

const stage3dSchema = z
  .object({
    look: z.string().min(1).describe("A 3D look id from browse_catalog(section='stage3d'), when enabled on the account."),
    template: z.string().min(1).optional(),
    cast: z.array(z.object({ name: z.string().min(1).max(40), description: z.string().min(1).max(240) })).max(6).optional(),
    notes: z.string().max(1000).optional(),
  })
  .optional()

const longformChapterSchema = z.object({
  title: z.string().min(1).max(120),
  text: z.string().min(1),
})

const longformMetaSchema = z.object({
  niche: z.string().min(1).describe("Documentary niche id from browse_catalog(section='longform')."),
  minutes: z.number().int().positive().describe("Documentary length in minutes from browse_catalog(section='longform')."),
  title_options: z.array(z.string().min(1).max(100)).min(1).max(3),
  description: z.string().max(5000).default(""),
  thumbnail_variants: z.array(z.object({ id: z.enum(["A", "B", "C"]), text: z.string().min(1).max(22) })).length(3),
})

export function clientIdFromHost(info) {
  const name = String(info?.name ?? "").toLowerCase()
  const version = String(info?.version ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 20)
  if (!name) return `mcp/${VERSION}`
  let id
  if (name.includes("claude-code") || name.includes("claude_code")) id = "claude-code"
  else if (name.includes("claude")) id = "claude-desktop"
  else if (name.includes("codex")) id = "codex"
  else if (name.includes("cursor")) id = "cursor"
  else if (name.includes("windsurf")) id = "windsurf"
  else if (name.includes("chatgpt")) id = "chatgpt"
  else id = `mcp-${name.replace(/[^a-z0-9._-]/g, "").slice(0, 30) || "host"}`
  return version ? `${id}/${version}` : id
}

function filterItems(items, query, limit) {
  if (!Array.isArray(items)) return []
  const q = query?.trim().toLowerCase()
  const matched = q
    ? items.filter((item) => JSON.stringify(item).toLowerCase().includes(q))
    : items
  return limit ? matched.slice(0, limit) : matched
}

export async function createServer({ client } = {}) {
  const apiKey = await resolveApiKey()
  if (!apiKey) {
    console.error("storytok mcp: no API key found. Set STORYTOK_API_KEY in the MCP config or run `npx -y storytok-agent login`, then restart the MCP server.")
  }
  const api = new StoryTokClient({ apiKey, client: client ?? `mcp/${VERSION}` })
  const server = new McpServer(
    { name: "storytok", version: VERSION },
    {
      instructions:
        `StoryTok renders narrated, captioned videos: AI stories, Reddit gameplay stories, texting stories and 16:9 YouTube documentaries. Call get_account for live balances, limits and pricing, and browse_catalog for valid voice, style, caption, background and music ids. ${CONFIRM_RULE} After creating, poll with get_job(wait_seconds=30) until completed, then download_job if the user wants a local file. Site: ${siteUrl()}`,
    },
  )

  /* --------------------------- read tools --------------------------- */

  server.registerTool(
    "get_account",
    {
      title: "Account, balance and live pricing",
      description: "Live credit balances, active plan, concurrent render limit, daily key cap remaining, and current credit rates from StoryTok.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return text(await api.account())
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    "browse_catalog",
    {
      title: "Browse voices, AI styles, captions, backgrounds and music",
      description:
        "Returns valid StoryTok catalog ids directly from the live API. Filter by section, query and limit to keep responses compact. Realistic voices are returned by default; pass include_legacy=true for legacy voices.",
      inputSchema: {
        section: z
          .enum(["voices", "ai_visual_styles", "caption_presets", "story_motions", "chat_themes", "backgrounds", "music", "longform", "stage3d"])
          .optional(),
        query: z.string().max(80).optional().describe("Case-insensitive search term, e.g. 'stickman', 'minecraft', 'british'."),
        limit: z.number().int().min(1).max(100).default(25),
        include_legacy: z.boolean().default(false).describe("Include legacy Polly voices when listing voices."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ section, query, limit, include_legacy }) => {
      try {
        const data = await api.catalog()
        const voices = (data.voices ?? []).filter((v) => include_legacy || !v.legacy)
        if (section === "voices") {
          const filtered = filterItems(voices, query, limit).map((v) => ({
            id: v.id,
            name: v.name ?? v.id,
            language: v.language,
            gender: v.gender,
            accent: v.accent,
            description: v.description,
            ...(v.legacy ? { legacy: true } : {}),
          }))
          return text({ section: "voices", total: voices.length, items: filtered })
        }
        if (section === "longform") {
          return text({ section: "longform", longform: data.longform ?? null })
        }
        if (section === "stage3d") {
          return text({ section: "stage3d", stage3d: data.stage3d ?? null })
        }
        if (section) {
          const raw = data[section] ?? []
          return text({ section, total: Array.isArray(raw) ? raw.length : 1, items: Array.isArray(raw) ? filterItems(raw, query, limit) : raw })
        }
        return text({
          formats: data.formats ?? [],
          default_voice: data.default_voice ?? DEFAULT_VOICE_ID,
          ...(data.default_texting_voices ? { default_texting_voices: data.default_texting_voices } : {}),
          voices: filterItems(voices, query, Math.min(limit, 12)).map((v) => `${v.id} (${v.name ?? v.id}) · ${v.language} · ${v.description ?? ""}`),
          ai_visual_styles: filterItems(data.ai_visual_styles ?? [], query, limit).map((s) => `${s.id}: ${s.label} - ${s.description ?? ""}`),
          caption_presets: filterItems(data.caption_presets ?? [], query, limit).map((p) => `${p.id}: ${p.description ?? p.label ?? ""}`),
          story_motions: data.story_motions ?? [],
          ...(data.motion_clip_credits ? { motion_clip_credits: data.motion_clip_credits } : {}),
          chat_themes: (data.chat_themes ?? []).map((t) => t.id),
          backgrounds: filterItems(data.backgrounds ?? [], query, Math.min(limit, 15)),
          music: filterItems(data.music ?? [], query, Math.min(limit, 15)),
          ...(data.longform ? { longform: data.longform } : {}),
          ...(data.stage3d ? { stage3d: data.stage3d } : {}),
          note: "Pass section + query to browse the full list for any category.",
        })
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    "import_reddit_post",
    {
      title: "Read a Reddit post",
      description: "Fetches a Reddit post URL into a title, a narratable script and intro-card stats (author, upvotes, comments). Free. Pass the returned title and script to create_story_video.",
      inputSchema: { url: z.string().url() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ url }) => {
      try {
        return text((await api.importReddit(url)).post)
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  /* -------------------------- create tools -------------------------- */

  async function createOrEstimate(payload, confirm, { fresh } = {}) {
    const estimateInput = estimateInputFor(payload)
    const estimate = estimateInput ? (await api.estimate(estimateInput)).estimate : null
    if (!confirm) {
      return text({
        estimate,
        summary: estimate ? summarizeEstimate(estimate) : "Cost settles on rendered length.",
        next: estimate?.shortfall > 0
          ? `Do not confirm: short by ${estimate.shortfall} credit(s). Ask the user to upgrade or top up at ${siteUrl()}/pricing.`
          : "Show the user the credits and estimated length, and call again with confirm=true only after they agree.",
      })
    }
    if (estimate?.shortfall > 0) {
      throw new StoryTokError(
        `Not enough credits: need ${estimate.credits_required}, have ${estimate.balance}.`,
        { code: "insufficient_credits", details: { shortfall: estimate.shortfall, upgrade_url: `${siteUrl()}/pricing` } },
      )
    }
    const created = await api.createJob(payload, { idempotencyKey: fresh ? newIdempotencyKey() : undefined })
    return text({
      job: created.job,
      idempotent_replay: Boolean(created.idempotent_replay),
      daily_cap: created.daily_cap,
      studio_url: `${siteUrl()}/job/${created.job.id}`,
      next: "Call get_job with wait_seconds=30 until status is completed, then download_job if a local copy is needed.",
    })
  }

  const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }

  server.registerTool(
    "create_story_video",
    {
      title: "AI story, Reddit story, or 16:9 documentary",
      description: `Creates a narrated, captioned story video. Pass either background (gameplay footage) or ai_visuals (AI-drawn scenes, optional motion and cast; see browse_catalog). For 16:9 YouTube documentaries, pass aspect_ratio='16:9', ai_visuals, chapters and longform. ${CONFIRM_RULE}`,
      inputSchema: {
        title: z.string().min(1).max(300).optional().describe("Video title (under 80 chars reads best). Filled from reddit_url if omitted."),
        script: z.string().min(1).max(50000).optional().describe("Narration script. Omit when passing reddit_url."),
        reddit_url: z.string().url().optional().describe("Import title, script and intro stats from a Reddit URL."),
        voice: z.string().default(DEFAULT_VOICE_ID).describe("Voice id from browse_catalog(section='voices'). Defaults to Brian."),
        speed: z.number().min(0.8).max(1.5).default(1.2),
        background: z.string().optional().describe("Gameplay background key from browse_catalog, e.g. 'Minecraft 4.mp4'. Mutually exclusive with ai_visuals and stage3d."),
        ai_visuals: aiVisualsSchema.describe("AI-drawn story scenes. Mutually exclusive with background and stage3d."),
        stage3d: stage3dSchema.describe("3D story settings (only when enabled on the account; check browse_catalog)."),
        captions: captionsSchema,
        intro: z.boolean().default(false).describe("Open with a Reddit-style intro card (9:16 only)."),
        intro_username: z.string().max(40).optional(),
        hook_title: z.union([z.boolean(), z.object({ text: z.string().min(1).max(90) })]).optional().describe("Opening label over the first 2 seconds."),
        sound_effects: z.boolean().optional().describe("AI stories include synthesized sound effects by default; false disables them."),
        aspect_ratio: z.enum(["9:16", "16:9"]).optional(),
        chapters: z.array(longformChapterSchema).min(2).max(40).optional().describe("16:9 documentary chapters."),
        longform: longformMetaSchema.optional().describe("16:9 documentary metadata."),
        music: musicSchema,
        confirm: z.boolean().default(false),
        fresh: z.boolean().default(false).describe("Force a new render even if identical inputs rendered recently."),
      },
      annotations: createAnnotations,
    },
    async (args) => {
      try {
        let { title, script } = args
        let introUsername = args.intro_username
        let introUpvotes
        let introComments
        if (args.reddit_url) {
          const { post } = await api.importReddit(args.reddit_url)
          title = title || post.title
          script = script || post.content
          introUsername = introUsername || post.metadata.author || undefined
          introUpvotes = post.metadata.score || undefined
          introComments = post.metadata.num_comments || undefined
        }
        const payload = buildStoryJob({
          title,
          script,
          voice: args.voice,
          speed: args.speed,
          background: args.background,
          aiVisuals: args.ai_visuals,
          stage3d: args.stage3d,
          captions: args.captions,
          intro: args.intro,
          introUsername,
          introUpvotes,
          introComments,
          hookTitle: args.hook_title,
          soundEffects: args.sound_effects,
          aspectRatio: args.aspect_ratio,
          chapters: args.chapters,
          longform: args.longform,
          music: args.music,
        })
        return await createOrEstimate(payload, args.confirm, { fresh: args.fresh })
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    "create_texting_story",
    {
      title: "Texting story video",
      description: `Phone chat revealed bubble by bubble over gameplay, one voice per side. Write 10-30 short messages with a reveal; put pause 'short' or 'long' before twists. ${CONFIRM_RULE}`,
      inputSchema: {
        contact: z.string().min(1).max(40).describe("The other person's name in the chat header (left side)."),
        messages: z
          .array(
            z.object({
              side: z.enum(["left", "right"]).describe("left = the contact, right = you"),
              text: z.string().min(1).max(240),
              pause: z.enum(["none", "short", "medium", "long"]).default("none"),
            }),
          )
          .min(1)
          .max(60),
        title: z.string().max(300).optional(),
        theme: z.string().default("imessage_dark").describe("Chat theme id from browse_catalog(section='chat_themes')."),
        left_voice: z.string().default(DEFAULT_TEXTING_VOICES.left),
        right_voice: z.string().default(DEFAULT_TEXTING_VOICES.right),
        narration: z.enum(["both", "none"]).default("both"),
        speed: z.number().min(0.8).max(1.5).default(1.2),
        sfx: z.boolean().default(true).describe("Sent/received pop as each bubble lands."),
        background: z.string().describe("Background key from browse_catalog(section='backgrounds')."),
        music: musicSchema,
        confirm: z.boolean().default(false),
        fresh: z.boolean().default(false),
      },
      annotations: createAnnotations,
    },
    async (args) => {
      try {
        const payload = buildTextingJob({
          title: args.title,
          contact: args.contact,
          messages: args.messages,
          theme: args.theme,
          voices: { left: args.left_voice, right: args.right_voice },
          narration: args.narration,
          speed: args.speed,
          sfx: args.sfx,
          background: args.background,
          music: args.music,
        })
        return await createOrEstimate(payload, args.confirm, { fresh: args.fresh })
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  /* ---------------------------- job tools --------------------------- */

  server.registerTool(
    "get_job",
    {
      title: "Job status and wait",
      description:
        "Returns status, stage, progress, studio_url, credits charged, and once completed a signed download_url plus an inline preview image when available. Pass wait_seconds (up to 45) to long-poll without tight loops.",
      inputSchema: {
        job_id: z.string().uuid(),
        wait_seconds: z.number().int().min(0).max(45).default(0).describe("Hold up to 45 s until the job finishes or changes."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ job_id, wait_seconds }, extra) => {
      try {
        const result = await api.getJob(job_id, { wait: wait_seconds })
        const progressToken = extra?._meta?.progressToken
        if (progressToken !== undefined && extra?.sendNotification && result.job) {
          await extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: Number(result.job.progress ?? 0),
                total: 100,
                message: `${result.job.status}${result.job.stage ? ` | ${result.job.stage}` : ""}`,
              },
            })
            .catch(() => undefined)
        }
        const terminal = ["completed", "failed", "canceled"].includes(result.job?.status)
        const image = await fetchInlineImage(result.thumbnail_url)
        return text(
          {
            ...result,
            studio_url: result.studio_url ?? `${siteUrl()}/job/${job_id}`,
            ...(!terminal && wait_seconds > 0
              ? { timed_out: true, next: "Still rendering. Call get_job again with wait_seconds=30." }
              : {}),
          },
          image ? [image] : [],
        )
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    "download_job",
    {
      title: "Download the finished video",
      description: "Saves the finished MP4 into dest_dir on this machine and returns the saved file path(s). Use after get_job reports completed.",
      inputSchema: {
        job_id: z.string().uuid(),
        dest_dir: z.string().optional().describe(`Absolute directory to save into. Defaults to ${defaultDownloadDir()}.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ job_id, dest_dir }) => {
      try {
        const saved = await api.download(job_id, dest_dir && path.isAbsolute(dest_dir) ? dest_dir : path.resolve(defaultDownloadDir(), dest_dir ?? "."))
        return text({ files: saved.files, job: saved.job, studio_url: `${siteUrl()}/job/${job_id}` })
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  server.registerTool(
    "list_jobs",
    {
      title: "Recent videos",
      description: "The user's recent jobs, newest first. Filter by status or type.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
        status: z.enum(["queued", "starting", "processing", "completed", "failed", "canceled"]).optional(),
        job_type: z.enum(["stories", "fake_text"]).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit, status, job_type }) => {
      try {
        const jobs = (await api.listJobs({ limit, status, jobType: job_type })).jobs ?? []
        return text(jobs.map((job) => ({ ...job, studio_url: `${siteUrl()}/job/${job.id}` })))
      } catch (error) {
        return errorResult(error)
      }
    },
  )

  /* --------------------------- resources ---------------------------- */

  server.registerResource(
    "catalog",
    "storytok://catalog",
    { title: "StoryTok catalog", description: "Live voices, AI looks, caption designs and presets, chat themes, backgrounds and music.", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await api.catalog(), null, 2) }] }),
  )

  /* ----------------------------- prompts ---------------------------- */

  server.registerPrompt(
    "ai-story",
    {
      title: "Write and render an AI story",
      description: "Writes an illustrated story script, picks a look and voice, quotes credits, and renders after approval.",
      argsSchema: { idea: z.string().describe("Story premise"), style: z.string().optional(), voice: z.string().optional() },
    },
    ({ idea, style, voice }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Make a StoryTok AI story video from this idea: ${idea}

Call get_account and browse_catalog first${style ? ` (prefer style ${style})` : ""}${voice ? ` (prefer voice ${voice})` : ""}. Write a punchy first-person script (110-180 words, hook in the first sentence, clear visual beats). Call create_story_video with ai_visuals and confirm=false first, show me the script and live credit quote, and render only after I agree.`,
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    "reddit-story",
    {
      title: "Write and render a Reddit story",
      description: "Turns an idea or a Reddit post into a StoryTok script over gameplay, quotes credits, and renders after approval.",
      argsSchema: { idea: z.string().describe("A premise or a Reddit post URL"), voice: z.string().optional(), background: z.string().optional() },
    },
    ({ idea, voice, background }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Make a StoryTok Reddit story video from this: ${idea}

Write a first-person story (90-220 words, hook in the first sentence, one twist, title under 80 chars). Call browse_catalog if you need voice or background ids${voice ? ` (use voice ${voice})` : ""}${background ? ` (use background ${background})` : ""}, call create_story_video without confirm to get the live quote, show me the script and cost, and render only after I say yes.`,
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    "texting-story",
    {
      title: "Write and render a texting story",
      description: "Turns a premise into a 15-30 message chat with reveals, quotes credits, and renders after approval.",
      argsSchema: { premise: z.string(), contact: z.string().optional() },
    },
    ({ premise, contact }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Write a texting story for StoryTok: ${premise}${contact ? ` The other person is "${contact}".` : ""}

15-30 messages, each under 120 characters, lowercase texting voice, pause "long" before the two biggest reveals. Call create_texting_story without confirm, show me the conversation and live credit quote, and render only after I agree.`,
          },
        },
      ],
    }),
  )

  server.api = api
  return server
}

export async function runMcp(options = {}) {
  const server = await createServer(options)
  if (!options.client) {
    server.server.oninitialized = () => {
      server.api.client = clientIdFromHost(server.server.getClientVersion())
    }
  }
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
