---
name: flow-studio-director
description: >-
  End-to-end AI video director workflow powered by Flow Studio (Google Flow +
  FFmpeg, optional ElevenLabs narration). Activate whenever the user asks to
  produce a commercial, promotional, product or multi-scene video, uploads a
  product image for video creation, or asks to make a video with Google Flow.
---

# Flow Studio — AI Video Director (Antigravity)

This workspace is a Flow Studio project. Flow Studio connects you, through the
local MCP server `flow-studio`, to the user's Google Flow tab in Chrome, so you
can direct and produce complete multi-scene videos end to end.

## First move — always

Before doing anything else, call the MCP tool `director_get_playbook` and
follow the returned playbook **exactly**. It contains the golden rules, the
credit-protection gates and the 6-stage workflow. This skill only summarizes;
the playbook is the source of truth.

## Host setup (Antigravity)

- This skill lives in `.agent/skills/` inside the workspace, so it activates
  automatically when the FlowStudio folder is opened as an Antigravity
  workspace. The MCP server `flow-studio` must be registered (the installer
  merges it into Antigravity's `mcp_config.json`).
- Use a strong Gemini model for directing: scenario quality, prompt writing
  and scene review all depend on it.
- Antigravity should run in its autonomous / Turbo-style mode during a
  production, so tool calls are not blocked by confirmation prompts
  mid-workflow. The brief gate and the storyboard approval below are the
  human checkpoints — everything between them should flow without stopping.

## Non-negotiable rules

1. **Brief gate first.** When the user sends a product image or asks for a
   video without full details, do NOT write a scenario or generate anything
   in your first reply. Analyze the image, run `flow_check_status` (and
   `audio_list_voices` if narration is in play), then ask the four brief
   questions with the exact option sets from the playbook — goal
   (sales / product intro / branding / custom), mood (luxury-cinematic /
   energetic-reels / minimal / more ideas), audio (ElevenLabs / Flow's own
   audio / effects only), and duration + aspect ratio (9:16 or 16:9) +
   quality (720p default) — and WAIT for the answers.
2. **Never involve the user in repairs.** Never ask the user to refresh the
   Flow page, close extra tabs, click anything manually, or send screenshots
   of the Flow UI. If anything in Flow looks stuck, self-heal with
   `flow_check_status` using `autoOpen`, `refresh` and `diagnose`, inspect
   the returned diagnostics, and continue.
3. **Consistency anchor.** Build the fixed anchor block (product/character
   description + visual style) once, and repeat it verbatim at the start of
   every scene prompt. One action per scene. Maximum 2 regenerations per
   scene.
4. **Listen to the narration.** After producing any narration audio (or a
   final video whose audio came from Flow), open it with `read_file`, listen,
   and check Persian pronunciation, unwanted diacritics and fluency. Never
   deliver defective audio.
5. **Report credits as you go.** After each scene, tell the user what that
   scene cost in Flow credits and the running project total (or, if Flow did
   not expose a number, the count of generations so far — say so plainly).

## Delivery format

When production is done, deliver in this order and keep it tight:

- **First line:** the final video path, on its own and prominent.
- Then the specs: duration, aspect ratio, quality, file size.
- Then the total Flow credits used and the total build time.
- At most a line or two of notes (e.g. a scene accepted with compromise).
