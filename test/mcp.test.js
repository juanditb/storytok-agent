import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, before, describe, it } from "node:test"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

import { clientIdFromHost } from "../src/mcp.js"
import { startMockApi } from "./mock-api.js"

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "storytok.js")

let api
let client

before(async () => {
  api = await startMockApi()
  client = new Client({ name: "test", version: "0" })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp", "--client", "test-suite/1"],
      env: { ...process.env, STORYTOK_API_URL: api.url, STORYTOK_API_KEY: "stk_live_test" },
    }),
  )
})

after(async () => {
  await client.close()
  await api.close()
})

describe("mcp server", () => {
  it("lists only active tools with no retired formats and no stale pricing copy", async () => {
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      "browse_catalog",
      "create_story_video",
      "create_texting_story",
      "download_job",
      "get_account",
      "get_job",
      "import_reddit_post",
      "list_jobs",
    ])
    const retired = ["create_captions_video", "create_splitscreen_video", "create_highlights"]
    for (const dead of retired) assert.ok(!names.includes(dead), `retired tool ${dead} must not be registered`)

    const allText = `${client.getInstructions() ?? ""}\n${JSON.stringify(tools)}`
    assert.doesNotMatch(allText, /2×|2x per minute|packs that never expire|3 free minutes|no subscription/i)
    assert.equal(tools.find((t) => t.name === "browse_catalog").annotations.readOnlyHint, true)
  })

  it("hides legacy voices by default in browse_catalog and supports search", async () => {
    const res = await client.callTool({ name: "browse_catalog", arguments: { section: "voices" } })
    const parsed = JSON.parse(res.content[0].text)
    assert.ok(parsed.items.every((v) => !v.legacy))
    const all = await client.callTool({ name: "browse_catalog", arguments: { section: "voices", include_legacy: true } })
    assert.ok(JSON.parse(all.content[0].text).items.some((v) => v.id === "Joanna"))

    const styles = await client.callTool({ name: "browse_catalog", arguments: { section: "ai_visual_styles", query: "stick" } })
    assert.equal(JSON.parse(styles.content[0].text).items[0].id, "stickman")

    const summary = await client.callTool({ name: "browse_catalog", arguments: {} })
    const summaryParsed = JSON.parse(summary.content[0].text)
    assert.deepEqual(summaryParsed.formats, ["stories", "ai_story", "longform_16x9", "fake_text"])
    assert.deepEqual(summaryParsed.motion_clip_credits, { first: 2, further: 1 })
    assert.deepEqual(summaryParsed.default_texting_voices, { left: "TX3LPaxmHKxFdv7VOQHJ", right: "cgSgspJ2msm6clMCkdW9" })
  })

  it("estimates and renders an AI story, then returns status and inline thumbnail image on get_job", async () => {
    const args = {
      title: "MCP AI story",
      script: "A strange glowing door appeared in my hallway at 2 AM and whispered my name.",
      ai_visuals: { style: "stickman", motion: "hook" },
    }
    const estimate = await client.callTool({ name: "create_story_video", arguments: args })
    const estParsed = JSON.parse(estimate.content[0].text)
    assert.equal(estParsed.estimate.credits_required, 5)
    assert.doesNotMatch(estParsed.summary, /2x|2×/)
    assert.equal([...api.state.jobs.values()].length, 0)

    const created = await client.callTool({ name: "create_story_video", arguments: { ...args, confirm: true } })
    const createdParsed = JSON.parse(created.content[0].text)
    assert.equal(createdParsed.job.status, "queued")
    assert.equal(createdParsed.job.client, "test-suite/1")

    // Poll twice so mock advances queued -> processing -> completed with thumbnail_url
    await client.callTool({ name: "get_job", arguments: { job_id: createdParsed.job.id, wait_seconds: 5 } })
    const done = await client.callTool({ name: "get_job", arguments: { job_id: createdParsed.job.id, wait_seconds: 5 } })
    assert.equal(JSON.parse(done.content[0].text).job.status, "completed")
    const img = done.content.find((c) => c.type === "image")
    assert.ok(img, "completed job with thumbnail_url should include inline image block")
    assert.equal(img.mimeType, "image/png")
  })

  it("preserves validation issues and upgrade_url in structured errors", async () => {
    const bad = await client.callTool({
      name: "create_story_video",
      arguments: { title: "Short", script: "hi", background: "GTA 1.webm", confirm: false },
    })
    assert.equal(bad.isError, true)
    const parsedBad = JSON.parse(bad.content[0].text)
    assert.equal(parsedBad.code, "invalid_request")
    assert.equal(parsedBad.issues[0].path, "content")
    assert.ok(parsedBad.next)

    const planErr = await client.callTool({
      name: "create_story_video",
      arguments: { title: "TRIGGER_PLAN", script: "A longer script that passes estimate easily.", background: "GTA 1.webm", confirm: true },
    })
    assert.equal(planErr.isError, true)
    const parsedPlan = JSON.parse(planErr.content[0].text)
    assert.equal(parsedPlan.code, "plan_required")
    assert.equal(parsedPlan.upgrade_url, "https://storytok.ai/pricing")
    assert.match(parsedPlan.next, /storytok\.ai\/pricing/)
  })

  it("exposes catalog resource and active prompts including ai-story", async () => {
    const { resources } = await client.listResources()
    assert.equal(resources[0].uri, "storytok://catalog")
    const { prompts } = await client.listPrompts()
    assert.deepEqual(prompts.map((p) => p.name).sort(), ["ai-story", "reddit-story", "texting-story"])
  })

  it("derives the dashboard client id from host clientInfo", () => {
    assert.equal(clientIdFromHost({ name: "claude-code", version: "2.1.0" }), "claude-code/2.1.0")
    assert.equal(clientIdFromHost({ name: "Claude Desktop", version: "1.0" }), "claude-desktop/1.0")
    assert.equal(clientIdFromHost({ name: "cursor-vscode", version: "" }), "cursor")
    assert.equal(clientIdFromHost({ name: "codex-mcp-client" }), "codex")
    assert.equal(clientIdFromHost({ name: "ChatGPT", version: "1.0" }), "chatgpt/1.0")
  })
})
