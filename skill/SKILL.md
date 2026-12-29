---
name: storytok
description: Make StoryTok videos from the terminal (AI stories, Reddit gameplay stories, texting stories, 16:9 documentaries) and download the MP4. Use when the user asks for a TikTok, Reels, Shorts or faceless YouTube video.
---

# StoryTok

StoryTok renders narrated, captioned videos (1080x1920 vertical or 16:9 YouTube documentaries). Run everything through `npx -y storytok-agent <command>` (Node 20+). API and CLI access requires a Creator, Studio or Scale plan. Failed renders refund automatically.

## Before anything else

1. **Auth.** If `STORYTOK_API_KEY` is not set and `npx -y storytok-agent account` fails with `no_api_key`, ask the user to run `npx -y storytok-agent login` in their own terminal or set `STORYTOK_API_KEY` from https://storytok.ai/settings/developer.
2. **Account & Catalog.** Run `npx -y storytok-agent account` for live balances, limits and pricing, and `npx -y storytok-agent catalog` for valid voice, AI style, caption, theme, background and music ids. Never invent ids or guess prices.
3. **Cost rule.** Every create command prints a live estimate and asks for confirmation. Never pass `--yes` until the user has seen the credits and agreed. Non-interactive runs exit with code 3 and print the estimate.

## Commands

| Task | Command |
|---|---|
| AI story | `npx -y storytok-agent story --title "..." --script-file story.txt --ai-style stickman --captions pulse --wait --out .` |
| Reddit story from script | `npx -y storytok-agent story --title "..." --script-file story.txt --background "Minecraft 4.mp4" --captions hormozi --intro --wait --out .` |
| Reddit story from URL | `npx -y storytok-agent story --reddit https://www.reddit.com/r/... --background "GTA 1.webm" --wait --out .` |
| Texting story | `npx -y storytok-agent text --contact Mom --messages convo.json --theme imessage_dark --background "Subway Surfers 2.mp4" --wait --out .` |
| Cost only | `npx -y storytok-agent estimate story --script-file story.txt --ai-style stickman` |
| Status / wait / download | `npx -y storytok-agent job <id>`, `npx -y storytok-agent wait <id>`, `npx -y storytok-agent download <id> --out .` |

`convo.json` is `[{"side":"left","text":"are you awake","pause":"none"}, {"side":"right","text":"it is 3am. what","pause":"short"}]`. Left is the contact, right is "you".

## Errors you may see

- `plan_required` / `403`: API access requires Creator, Studio or Scale at `https://storytok.ai/pricing`.
- `insufficient_credits` / `402`: tell the user the shortfall and link `https://storytok.ai/pricing`.
- `too_many_active_jobs` / `429`: concurrent render limit reached; check `jobs` and retry when one finishes.
- `daily_cap_reached` / `429`: key daily cap reached; raise it at `https://storytok.ai/settings/developer`.
- `format_retired` / `410`: auto captions, split screen and highlights are retired; use `story` or `text`.
- `idempotent_replay`: identical inputs rendered recently and returned the original job. Pass `--fresh` to render again.

Docs: https://storytok.ai/developers/agents
