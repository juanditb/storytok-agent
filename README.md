# storytok-agent

Make [StoryTok](https://storytok.ai) videos from any coding agent or shell: AI stories, narrated Reddit story videos, texting stories, and 16:9 YouTube documentaries. One package, three ways in. The npm package is `storytok-agent`; the installed command is `storytok`.

- **CLI**: `npx -y storytok-agent story --title "My story" --script-file story.txt --ai-style stickman --wait --out .`
- **MCP server (local stdio)**: `npx -y storytok-agent mcp` for Claude Code, Claude Desktop, Cursor, Windsurf, Codex and any local MCP host.
- **Skill**: `skill/SKILL.md` teaches agents without MCP how to use the CLI.

API and MCP access is included on Creator, Studio and Scale plans (see `storytok account` or [storytok.ai/pricing](https://storytok.ai/pricing) for live credit rates and limits). Failed renders refund automatically.

## Install

Needs Node 20 or newer (`node -v`). Restart your agent after adding the server.

**Claude Code**

```sh
claude mcp add storytok -e STORYTOK_API_KEY=stk_live_... -- npx -y storytok-agent mcp
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.storytok]
command = "npx"
args = ["-y", "storytok-agent", "mcp"]
env = { STORYTOK_API_KEY = "stk_live_..." }
```

**Cursor / Windsurf / Claude Desktop** (`mcp.json`)

```json
{ "mcpServers": { "storytok": { "command": "npx", "args": ["-y", "storytok-agent", "mcp"], "env": { "STORYTOK_API_KEY": "stk_live_..." } } } }
```

Create a key at [storytok.ai/settings/developer](https://storytok.ai/settings/developer), or run `npx -y storytok-agent login` in your terminal, approve the code in your browser, and restart the MCP server.

## MCP Tools

| Tool | What it does |
|---|---|
| `get_account` | Live balance, active plan, concurrent render limit, daily cap and current rates |
| `browse_catalog` | Searchable voices, AI looks, caption designs and presets, motion options, chat themes, backgrounds, music and 16:9 limits |
| `import_reddit_post` | Reddit URL to title, script and intro-card stats |
| `create_story_video` | AI story (optional motion and cast), gameplay Reddit story, or 16:9 documentary |
| `create_texting_story` | Phone chat revealed bubble by bubble over gameplay, one voice per side |
| `get_job` | Status, progress, studio link, signed download URL, inline cover preview, optional `wait_seconds` (up to 45 s) |
| `list_jobs` | Recent renders with status and studio links |
| `download_job` | Saves the finished MP4 to a local folder |

Creating tools are two-phase: called without `confirm` they return a live estimate from StoryTok; render only after the user agrees (`confirm=true`). Job creation sends an `Idempotency-Key`, and every key has an editable rolling 24-hour credit cap (check `get_account`).

## CLI

```
storytok login | logout | account | catalog | estimate | reddit
storytok story | text
storytok job <id> | wait <id> | download <id> | jobs
storytok mcp
```

`storytok --help` lists every flag. Set `STORYTOK_API_URL` to point at another deployment.

## Development

```sh
npm install
npm test
node bin/storytok.js --help
```

MIT licensed. Issues and pull requests welcome.
