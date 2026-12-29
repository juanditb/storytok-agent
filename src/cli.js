// `storytok` command line. Plain argv parsing, no dependencies. Every
// creating command estimates first and asks before spending; `--yes` skips
// the question for scripts and agents that already confirmed with the user.

import { readFile } from "node:fs/promises"
import { createInterface } from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"

import {
  StoryTokClient,
  StoryTokError,
  VERSION,
  buildStoryJob,
  buildTextingJob,
  defaultDownloadDir,
  estimateInputFor,
  formatCredits,
  newIdempotencyKey,
  readConfig,
  resolveApiKey,
  siteUrl,
  summarizeEstimate,
  writeConfig,
} from "./core.js"

const HELP = `storytok ${VERSION} - make StoryTok videos from the terminal or any coding agent

Usage: storytok <command> [options]

  login [--client <name>]         Connect this machine to your StoryTok account (prints a code + link to approve; --timeout S)
  logout                          Forget the stored key
  account                         Balance, plan, live pricing and daily cap
  catalog [--voices|--ai-styles|--presets|--themes|--backgrounds|--music|--longform] [--legacy-voices]
  estimate <story|text> [inputs]  Credits a render would reserve (same inputs as the create commands)

  story      --title T --script S | --script-file F | --script - (stdin) | --reddit URL
             (--background B | --ai-style S [--motion off|hook|key|all] [--scene-notes TEXT])
             [--voice V --speed 1.2 --captions P --intro --intro-username U --intro-upvotes N --intro-comments N --music K]
  text       --contact NAME --messages FILE.json | --message "left: hi" --message "right: hey"
             [--theme T --left-voice V --right-voice V --no-narration --no-sfx --background B --music K]

  job <id> [--wait]               Status, or block until finished
  wait <id> [--timeout 240]       Block until finished, then print the result
  download <id> [--out DIR]       Save the finished MP4
  jobs [--limit 20 --status S --type stories|fake_text]
  reddit <url>                    Read a Reddit post into title + script
  mcp                             Run the MCP server over stdio (for Claude Code, Cursor, Codex ...)

Common flags: --yes (skip cost prompt), --wait (block until rendered), --out DIR (download when done), --json (machine output), --fresh (force a new render)
Keys: STORYTOK_API_KEY env var or \`storytok login\`. Docs: ${siteUrl()}/developers/agents`

const BOOLEAN_FLAGS = new Set(["yes", "wait", "json", "fresh", "intro", "help", "version", "narration", "sfx", "legacyVoices", "hookTitle"])
const LIST_FLAGS = new Set(["message"])

export function parseArgs(argv) {
  const args = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--") {
      args._.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith("--")) {
      const [rawKey, inlineValue] = token.slice(2).split(/=(.*)/s)
      const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      if (inlineValue !== undefined) {
        push(args.flags, key, inlineValue)
      } else if (rawKey.startsWith("no-")) {
        args.flags[rawKey.slice(3).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = false
      } else if (BOOLEAN_FLAGS.has(key)) {
        args.flags[key] = true
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        push(args.flags, key, argv[i + 1])
        i += 1
      } else {
        args.flags[key] = true
      }
    } else {
      args._.push(token)
    }
  }
  return args
}

function push(flags, key, value) {
  if (key in flags && !LIST_FLAGS.has(key)) {
    throw new StoryTokError(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} was given more than once.`, { code: "invalid_input" })
  }
  if (key in flags) {
    flags[key] = Array.isArray(flags[key]) ? [...flags[key], value] : [flags[key], value]
  } else {
    flags[key] = value
  }
}

function asNumber(value, fallback) {
  if (value === undefined || value === true) return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function print(value) {
  output.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`)
}

async function confirm(question) {
  if (!input.isTTY) return false
  const rl = createInterface({ input, output })
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase()
    return answer === "y" || answer === "yes"
  } finally {
    rl.close()
  }
}

async function createFlow(client, payload, { flags, json }) {
  const estimateInput = estimateInputFor(payload)
  let estimate = null
  if (estimateInput) {
    estimate = (await client.estimate(estimateInput)).estimate
    if (!json) print(`Estimate: ${summarizeEstimate(estimate)}`)
    if (estimate.shortfall > 0) {
      throw new StoryTokError(
        `Not enough credits: need ${estimate.credits_required}, have ${estimate.balance}. Upgrade or top up at ${siteUrl()}/pricing`,
        { code: "insufficient_credits" },
      )
    }
  }

  if (!flags.yes) {
    const ok = await confirm(`Render it${estimate ? ` for ${formatCredits(estimate.credits_required)}` : ""}?`)
    if (!ok) {
      throw new StoryTokError("Not rendered. Re-run with --yes once the user has agreed to the cost.", { code: "not_confirmed" })
    }
  }

  const created = await client.createJob(payload, { idempotencyKey: flags.fresh ? newIdempotencyKey() : undefined })
  if (created.idempotent_replay && !json) print("Same inputs as a recent render; returning that job instead of rendering again (use --fresh to force).")
  let result = created
  if (flags.wait || flags.out) {
    if (!json) print(`Queued ${created.job.id}. Waiting...`)
    result = await client.waitForJob(created.job.id, {
      timeoutS: asNumber(flags.timeout, 240),
      onProgress: (job) => {
        if (!json) output.write(`  ${job.status} ${job.progress ?? 0}% ${job.stage ?? ""}\n`)
      },
    })
    if (result.job.status !== "completed") {
      throw new StoryTokError(`Job ${result.job.status}: ${result.job.failure_message ?? "no details"}`, { code: "job_failed" })
    }
    if (flags.out) {
      const saved = await client.download(created.job.id, flags.out === true ? defaultDownloadDir() : flags.out)
      result.files = saved.files
      if (!json) for (const file of saved.files) print(`Saved ${file}`)
    }
  }
  return result
}

async function readScript(flags) {
  if (flags.script === "-") {
    const chunks = []
    for await (const chunk of input) chunks.push(chunk)
    return Buffer.concat(chunks).toString("utf8").trim() || null
  }
  if (flags.script && flags.script !== true) return String(flags.script)
  if (flags.scriptFile && flags.scriptFile !== true) {
    try {
      return (await readFile(flags.scriptFile, "utf8")).trim()
    } catch (cause) {
      throw new StoryTokError(`Could not read --script-file ${flags.scriptFile}: ${cause.code ?? cause.message}`, { code: "invalid_input" })
    }
  }
  return null
}

async function readMessages(flags) {
  if (flags.messages && flags.messages !== true) {
    let raw
    try {
      raw = JSON.parse(await readFile(flags.messages, "utf8"))
    } catch (cause) {
      throw new StoryTokError(`Could not read --messages ${flags.messages}: ${cause.code ?? cause.message}`, { code: "invalid_input" })
    }
    return Array.isArray(raw) ? raw : raw.messages
  }
  const inline = flags.message === undefined ? [] : [].concat(flags.message)
  return inline.map((line) => {
    const match = /^\s*(left|right|them|you)\s*(?:\[(\w+)\])?\s*:\s*(.+)$/i.exec(String(line))
    if (!match) throw new StoryTokError(`Message must look like "left: text" or "right[short]: text", got: ${line}`, { code: "invalid_input" })
    const side = /^(right|you)$/i.test(match[1]) ? "right" : "left"
    return { side, text: match[3].trim(), pause: match[2] ?? "none" }
  })
}

function storyAiVisualsFromFlags(flags) {
  if (!flags.aiStyle) return undefined
  return {
    style: String(flags.aiStyle),
    ...(flags.motion ? { motion: String(flags.motion) } : {}),
    ...(flags.sceneNotes ? { scene_notes: String(flags.sceneNotes) } : {}),
  }
}

export async function runCli(argv) {
  const { _: positional, flags } = parseArgs(argv)
  const command = positional[0]
  const json = Boolean(flags.json)

  if (flags.version || command === "version") {
    print(VERSION)
    return 0
  }
  if (!command || flags.help || command === "help") {
    print(HELP)
    return 0
  }

  const clientName = typeof flags.client === "string" ? flags.client : `cli/${VERSION}`

  try {
    if (command === "login") {
      const anon = new StoryTokClient({ client: clientName })
      const started = await anon.startDeviceLogin(clientName)
      print(`Open ${started.verification_uri_complete}`)
      print(`and approve code ${started.user_code} (expires in ${Math.round(started.expires_in / 60)} min). Waiting...`)
      const done = await anon.finishDeviceLogin(started.device_code, {
        intervalS: started.interval ?? 3,
        timeoutS: asNumber(flags.timeout, Math.min(600, started.expires_in ?? 600)),
        onTick: () => output.write("."),
      })
      output.write("\n")
      const config = await readConfig()
      await writeConfig({ ...config, apiKey: done.api_key, keyName: done.key_name, connectedAt: new Date().toISOString() })
      print(`Connected as "${done.key_name}". Key saved to your config; STORYTOK_API_KEY overrides it if set.`)
      return 0
    }
    if (command === "logout") {
      const config = await readConfig()
      delete config.apiKey
      delete config.keyName
      await writeConfig(config)
      print("Forgot the stored key. Revoke it at any time in Settings -> Developer.")
      return 0
    }

    if (command === "captions" || command === "splitscreen" || command === "highlights") {
      throw new StoryTokError(
        `The "${command}" format has been retired. Use "storytok story" (AI story or gameplay) or "storytok text" instead.`,
        { code: "format_retired" },
      )
    }

    const client = new StoryTokClient({ apiKey: await resolveApiKey(), client: clientName })

    switch (command) {
      case "account": {
        const data = await client.account()
        print(data)
        return 0
      }
      case "catalog": {
        const data = await client.catalog()
        const only = ["voices", "aiStyles", "backgrounds", "presets", "themes", "music", "longform"].find((k) => flags[k])
        const voices = (data.voices ?? []).filter((v) => flags.legacyVoices || !v.legacy)
        if (!only) {
          print(json ? data : {
            voices: voices.map((v) => `${v.id} (${v.name ?? v.id}) · ${v.language}`),
            ai_visual_styles: (data.ai_visual_styles ?? []).map((s) => `${s.id}: ${s.label}`),
            caption_presets: (data.caption_presets ?? []).map((p) => p.id),
            chat_themes: (data.chat_themes ?? []).map((t) => t.id),
            backgrounds: data.backgrounds ?? [],
            music: data.music ?? [],
          })
        } else if (only === "voices") {
          print(voices)
        } else {
          const key = { aiStyles: "ai_visual_styles", presets: "caption_presets", themes: "chat_themes" }[only] ?? only
          print(data[key])
        }
        return 0
      }
      case "reddit": {
        const url = positional[1]
        if (!url) throw new StoryTokError("Usage: storytok reddit <url>", { code: "invalid_input" })
        const data = await client.importReddit(url)
        print(json ? data : `# ${data.post.title}\n\n${data.post.content}\n\n(${data.post.metadata.subreddit} · ${data.post.metadata.score} upvotes · ${data.post.metadata.num_comments} comments)`)
        return 0
      }
      case "story": {
        let title = flags.title
        let script = await readScript(flags)
        let introUsername
        let introUpvotes
        let introComments
        if (flags.reddit) {
          const { post } = await client.importReddit(String(flags.reddit))
          title = title && title !== true ? title : post.title
          script = script ?? post.content
          introUsername = post.metadata.author || undefined
          introUpvotes = post.metadata.score || undefined
          introComments = post.metadata.num_comments || undefined
        }
        const payload = buildStoryJob({
          title,
          script,
          voice: flags.voice,
          speed: asNumber(flags.speed, 1.2),
          background: flags.background,
          aiVisuals: storyAiVisualsFromFlags(flags),
          captions: flags.captions,
          intro: Boolean(flags.intro),
          introUsername: flags.introUsername ?? introUsername,
          introUpvotes: asNumber(flags.introUpvotes, introUpvotes),
          introComments: asNumber(flags.introComments, introComments),
          hookTitle: flags.hookTitle,
          soundEffects: flags.sfx,
          music: flags.music,
        })
        const result = await createFlow(client, payload, { flags, json })
        print(json ? result : `Job ${result.job.id} is ${result.job.status}. ${siteUrl()}/job/${result.job.id}`)
        return 0
      }
      case "text": {
        const payload = buildTextingJob({
          title: flags.title,
          contact: flags.contact,
          messages: await readMessages(flags),
          theme: flags.theme,
          voices: { left: flags.leftVoice, right: flags.rightVoice },
          narration: flags.narration === false ? "none" : "both",
          speed: asNumber(flags.speed, 1.2),
          sfx: flags.sfx !== false,
          background: flags.background,
          music: flags.music,
        })
        const result = await createFlow(client, payload, { flags, json })
        print(json ? result : `Job ${result.job.id} is ${result.job.status}. ${siteUrl()}/job/${result.job.id}`)
        return 0
      }
      case "estimate": {
        const format = positional[1]
        if (["captions", "subtitles", "splitscreen", "highlights"].includes(format)) {
          throw new StoryTokError(`The "${format}" format has been retired. Estimate "story" or "text" instead.`, { code: "format_retired" })
        }
        let estimateInput
        if (format === "stories" || format === "story") {
          const aiVisuals = storyAiVisualsFromFlags(flags)
          const payload = buildStoryJob({
            title: flags.title ?? "Estimate",
            script: await readScript(flags),
            voice: flags.voice,
            speed: asNumber(flags.speed, 1.2),
            background: aiVisuals ? undefined : (flags.background ?? "GTA 1.webm"),
            aiVisuals,
            intro: Boolean(flags.intro),
          })
          estimateInput = estimateInputFor(payload)
        } else if (format === "fake_text" || format === "text") {
          const payload = buildTextingJob({
            contact: flags.contact ?? "Them",
            messages: await readMessages(flags),
            voices: { left: flags.leftVoice, right: flags.rightVoice },
            narration: flags.narration === false ? "none" : "both",
            speed: asNumber(flags.speed, 1.2),
            background: flags.background ?? "GTA 1.webm",
          })
          estimateInput = estimateInputFor(payload)
        } else {
          throw new StoryTokError("Usage: storytok estimate <story|text> ...", { code: "invalid_input" })
        }
        const { estimate } = await client.estimate(estimateInput)
        print(json ? estimate : summarizeEstimate(estimate))
        return 0
      }
      case "job":
      case "wait": {
        const id = positional[1]
        if (!id) throw new StoryTokError(`Usage: storytok ${command} <job id>`, { code: "invalid_input" })
        const result =
          command === "wait" || flags.wait
            ? await client.waitForJob(id, { timeoutS: asNumber(flags.timeout, 240), onProgress: (job) => { if (!json) output.write(`  ${job.status} ${job.progress ?? 0}% ${job.stage ?? ""}\n`) } })
            : await client.getJob(id)
        print(json ? result : `${result.job.status} | ${result.job.progress ?? 0}% | ${result.job.stage ?? ""}${result.download_url ? `\nDownload: ${result.download_url}` : ""}`)
        return 0
      }
      case "download": {
        const id = positional[1]
        if (!id) throw new StoryTokError("Usage: storytok download <job id> [--out DIR]", { code: "invalid_input" })
        const saved = await client.download(id, flags.out === true || !flags.out ? defaultDownloadDir() : flags.out)
        print(json ? saved : saved.files.map((f) => `Saved ${f}`).join("\n"))
        return 0
      }
      case "jobs": {
        const data = await client.listJobs({ limit: asNumber(flags.limit, 20), status: flags.status, jobType: flags.type })
        print(json ? data : data.jobs.map((j) => `${j.id}  ${j.status.padEnd(10)} ${j.job_type.padEnd(11)} ${j.title}`).join("\n") || "No jobs yet.")
        return 0
      }
      default:
        if (json) print({ error: { code: "unknown_command", message: `Unknown command "${command}". Run storytok --help.` } })
        else process.stderr.write(`Unknown command "${command}".\n\n${HELP}\n`)
        return 2
    }
  } catch (error) {
    if (error instanceof StoryTokError) {
      if (json) print({ error: { code: error.code, message: error.message, details: error.details } })
      else process.stderr.write(`Error: ${error.message}\n`)
      return error.code === "not_confirmed" ? 3 : 1
    }
    if (json) {
      print({ error: { code: "unexpected", message: String(error?.message ?? error) } })
      return 1
    }
    throw error
  }
}
