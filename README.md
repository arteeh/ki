<img width="1200" height="750" alt="Ki on a desktop and a phone" src=".github/hero.png" />

Ki is an AI agent with one chat that never ends. There is no "new chat" button: you talk to the same agent for days, weeks, years, and it remembers. Ki is a fork of [Victor Taelin's UniiChat](https://github.com/VictorTaelin/uniichat).

Features
--------

- **One chat, forever.** Forget about sessions or context engineering. Just talk to your agent, from any device.
- **A memory system that keeps everything.** Messages are summarized into a tree that the agent sees every turn: recent messages in detail, older ones more broadly. It can zoom into any line, down to the original message.
- **All your computers.** Run `ki device` on a machine and the agent can run commands and edit files there.
- **Claude, ChatGPT and Google AI plans** (`claude-sub`, `openai-sub`, `google-sub`), plus **OpenRouter** and any **OpenAI-compatible API provider** (LM Studio, Ollama, Hugging Face, OpenAI API, etc.) for Responses API chat and voice dictation; profiles that fall back to the next model when one is out; auto-resume after hitting usage limits.
- **Agent hierarchy** so agents can specialize, organize into a drag-and-drop tree, create permanent or temporary descendants (`agent` tool; temporary agents auto-report back and archive when done), and inspect any agent's memory (`zoom(agent)`).
- **Scheduling** (the `schedule` tool) to give your agent future or repeating tasks.
- **Memory tree viewer** to browse what your agent knows.
- **Web search** by the subscription providers' own hosted tools (`claude-sub`, `openai-sub`, `google-sub`; on `openai-sub`, page reading too).
- **Media viewing and native attachments:** `view_media` lets the agent inspect images (and video, audio, and PDF on supported models), and models with the required modalities natively receive audio, video, and PDF attachments.
- **Images, video, audio, HTML pages and 3D models inline** for the agent to show you things, or for you to show the agent.
- **Conversation mode** for when you want a short continuous back-and-forth without the agent forgetting anything you said (shout out to /grill-me!).
- **MCP servers** per device. Ask your agent to set them up on your preferred device.
- **Skills** read from the ~/.agents/skills folder of each device; type `/` to start one.
- **An installable web app (PWA)** on phones and desktops: icons, an offline shell that opens on your chats as you last saw them, Web Push for replies, a nav bar that shows on Android; the composer stays above a phone's keyboard.
- **Don't start from scratch.** Import past conversations from Claude Code or Codex into an agent's memory tree, from its settings.

Install
-------

Linux, macOS or WSL:

```sh
curl -fsSL https://github.com/arteeh/ki/releases/latest/download/install.sh | sh
```

Windows (PowerShell, no admin needed):

```powershell
irm https://github.com/arteeh/ki/releases/latest/download/install.ps1 | iex
```

Either way you get one `ki` program (in `~/.local/bin`, or `%LOCALAPPDATA%\Programs\ki` on Windows). `ki update` installs the newest release and restarts the background services on it.

Set up
------

1. **Start the server** on the computer (preferably one that's reachable and on 24/7) that keeps your chat: `ki serve -d`. It runs in the background from then on, at http://127.0.0.1:8788, with its data in `~/.ki` (or `$KI_DIR`). See the Q&A if you want to set up a client on another device right away.
2. **Sign in.** Open the server's address in your browser and type the code that `ki serve login` prints on that computer. Devices sign in with a link and a code you confirm in that browser.
3. **Pick a model.** In the web app, Settings (the cogwheel): configure OpenRouter or add any OpenAI-compatible API provider, or use your Claude, ChatGPT or Google AI plan by running `ki serve claude login`, `ki serve chatgpt login` or `ki serve google login` on the server's computer, then enabling `claude-sub`, `openai-sub` or `google-sub`. A plan runs its provider's own program, which Ki downloads into `~/.ki/harnesses` the first time.
4. **Add your computers.** On each one Ki may work on: `ki device -d https://your-server`. Agents run in per-agent scratch folders under `~/.ki/scratch` there. Want it working on the server's computer too? Run a device there as well.

**In the background**, `-d` runs the server or a device as a service as your user (systemd on Linux, a Scheduled Task on Windows, a LaunchAgent on macOS): it starts at login and restarts if it crashes. `ki serve stop` / `ki device stop` removes it, `logs -f` follows its output. On Linux, `loginctl enable-linger` keeps it running while you're logged out. On Windows, `sudo ki device -d` offers to run it as administrator, so Ki can control apps that run as admin; then `sudo ki device stop` removes it.

Use
---

- **Web UI:** open the server's address. Install it as an app from your browser to get notifications when Ki replies.
- **Agents:** **+** in the chat list makes another agent, with its own chat, memory and **Instructions**. Drag agents in the chat list to arrange managers and reports; managers can create or stop descendants (including temporary agents that auto-report and archive when done) with the `agent` tool, and check any agent's memory overview with `zoom(agent)`.
- **Conversation mode:** the mode menu left of the model picker. From then on, your and the agent's messages stay word for word in its context, for a real back-and-forth. It costs more per turn and turns itself off when the model's context window fills up.
- **API & other Ki servers:** add an **API key** under **API** in Settings to let external tools or another Ki server message selected agents via `POST /api/message/<agent>`, and add servers under **Other Ki servers** (with **Test connection** and automatic remote agent discovery) to let agents message `agent@server`:

```sh
curl -X POST https://your-server/api/message/ops \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d "Security updates installed; reboot required."
```
- `ki help` lists every command.

From source (Bun): `bun install`, `bun run web`, `bun Cli.ts <command>`, `bun run build` for a single `ki` program.

Uninstall
---------

Back up `~/.ki` first if you may want your chat back. Run `ki device stop` and `ki serve stop` where you used `-d`, then:

- **Linux, macOS:** `rm ~/.local/bin/ki` and `rm -rf ~/.ki ~/.config/ki`.
- **Windows:** `Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Programs\ki", "$HOME\.ki", "$HOME\.config\ki"`, and take `%LOCALAPPDATA%\Programs\ki` out of your user Path.

Q&A
---

**How can I let Ki use my screen?**

Not by itself: ask Ki to install a computer-use tool (and skill), such as [cua-driver](https://cua.ai/cua-driver), to the device whose screen it should use.

**How can I let Ki browse the internet?**

Web search is built in. To let it really view and interact with websites, install [playwright-cli](https://github.com/microsoft/playwright-cli) on a device:

```
npm install -g @playwright/cli@latest
playwright-cli install-browser chromium
playwright-cli install --skills agents --global
```

Then add this line to the agent's Instructions (click the agent's name in the header): `Use playwright-cli (open --browser=chromium) to view and interact with websites.`

**How can I reach Ki from outside my home network?**

With Tailscale: ask your agent to set up Tailscale Serve on HTTPS port 443, pointing at `http://127.0.0.1:8788`. Only your own Tailscale devices can reach it, not the whole internet.

**I don't trust its unlimited tool calling. Can I sandbox Ki?**

Yes, with [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/). Run `ki device` inside the sandbox and on no other computer, pointed at your server outside it (`http://host.docker.internal:8788` if it runs on the same PC), and let the sandbox reach it: `sbx policy allow network localhost:8788`. That device's MCP servers run in the sandbox too.

**I don't trust its unlimited tool calling. Can I make it ask for permission on tool calls?**

You enjoy pressing enter?

**How can I give Ki administrator rights?**

- Linux: set up passwordless sudo (run `sudo visudo` and then add the line `your_username ALL=(ALL) NOPASSWD: ALL`).
- Windows: run `sudo ki device -d` and be sure to enable the sudo option in settings when it prompts you.

Be aware of the risks. Your agent will have the power to break your computer, and potential vulnerabilities in Ki will leave your devices more exposed.

**Can others use my server?**

No: a server has one owner. Anthropic and OpenAI don't allow sharing a subscription.

**Coming from UniiChat?**

We've accounted for some migrations from other versions (especially older versions of this fork), but too much has changed under the hood for it to be a simple `unii update`. Ask your agent to do the migration for you.

License
-------

Apache-2.0 (LICENSE).

Copyright 2026 Higher Order Company.

Copyright 2026 Maarten de Jong.
