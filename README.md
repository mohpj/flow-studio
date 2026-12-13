# Flow Studio

**Direct Google Flow video generation from Google Antigravity.**

Flow Studio turns an AI agent in [Google Antigravity](https://antigravity.google) into a video director for [Google Flow](https://labs.google/fx/tools/flow). You provide a product photo and a few short answers; the agent writes the script, builds a storyboard, generates and reviews each scene in Flow, and stitches the result into a final video.

> راهنمای کامل نصب و استفاده به فارسی: [راهنمای-نصب.md](راهنمای-نصب.md)

## How it works

Flow Studio has three parts:

| Part | Location | Role |
| --- | --- | --- |
| **MCP server** | `server/` | Exposes directing tools to Antigravity over MCP (stdio, JSON-RPC 2.0) and runs a local HTTP bridge on `127.0.0.1`. Zero npm dependencies — Node.js standard library only. |
| **Chrome extension** | `extension/` | Connects the bridge to your Google Flow tab and performs in-page actions: writing prompts, uploading ingredient images, starting generation, and downloading clips. It deliberately does **not** request the heavy `debugger` permission. |
| **Director skill** | `.agent/skills/flow-studio-director/` | The directing playbook that guides the agent's behaviour: brief intake, storyboard approval, scene generation, review, and final assembly. |

```
Antigravity agent ──MCP──▶ Flow Studio server ──local bridge──▶ Chrome extension ──▶ Google Flow tab
```

## Requirements

- Windows 10 or 11
- [Node.js](https://nodejs.org) 18 or newer
- Google Chrome
- Google Antigravity installed
- A Google account with access to Google Flow and active credits (for example a Google AI Pro subscription). Video generation credits are consumed from **your own** Google account — Flow Studio has no credits of its own.
- Optional: an [ElevenLabs](https://elevenlabs.io) account for professional voice-over narration. Without it, video generation still works with Flow's own audio or effects only.

## Installation

1. **Pick a permanent home.** Put the whole `FlowStudio` folder somewhere stable, e.g. `C:\FlowStudio`. Do not move it after installing — the server path is registered in Antigravity's MCP settings.
2. **Run the installer.** Double-click `install.bat`. It checks for Node.js, registers the Flow Studio MCP server in Antigravity's `mcp_config.json` (backing up any existing file to `mcp_config.json.bak` first, leaving your other entries untouched), and copies the director skill into Antigravity's skills folder.
3. **Load the Chrome extension (once).** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension` folder. Click the extension icon — the bridge indicator should turn green while Antigravity has the project open.

Manual MCP registration, if you prefer to do it yourself:

```json
{
  "mcpServers": {
    "flow-studio": {
      "command": "node",
      "args": ["C:\\FlowStudio\\server\\mcp-server.js"]
    }
  }
}
```

### Optional: ElevenLabs narration

Copy `.env.example` to `.env` and fill in your ElevenLabs API key. Without it everything still works; only the voice tools stay disabled. Never commit your real `.env` — it is covered by `.gitignore`.

## Usage

1. Open the `FlowStudio` folder as a workspace in Antigravity. The director skill loads automatically from `.agent/skills`.
2. Pick a strong Gemini model — script quality, prompting, and scene review all depend on it.
3. Use Antigravity's automatic (Turbo-style) execution mode so tools don't wait for manual approval mid-generation. Human checkpoints remain: the agent takes a brief first and shows the storyboard for approval before generating.
4. Start a new chat, send a product photo, and ask: *"Make a video for this product with Flow Studio."*
5. Answer the four brief questions (goal, mood, voice, technical specs) and approve the storyboard. Scene generation, review, and stitching then run automatically, and you receive the path to the final file.

Each project gets its own folder under `projects\<project-name>\` with its scenes and final output. Defaults such as aspect ratio, quality, and scene length live in `config.json`; Flow page selectors live in `selectors.json` and are re-read from disk, so they can be updated without restarting the server.

## Notes

- The bridge listens only on `127.0.0.1`; nothing is exposed to your network.
- Ingredient images are uploaded through Flow's "Add ingredients to the prompt box" flow, and the director verifies both thumbnails before generating.
- To uninstall, run `uninstall.bat`.

## License

No license has been chosen yet. All rights reserved by the author unless a license file is added.
