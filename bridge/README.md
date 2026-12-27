# conductor-bridge

Lets the Android app work in the **local** Conductor workspaces on your Mac.

```
Android app ──HTTPS, pinned certificate──► conductor-bridge (Mac)
                                             ├─ workspaces: git worktrees in ~/conductor/workspaces
                                             ├─ chats:      Claude Code transcripts in ~/.claude/projects
                                             └─ prompts:    claude --print --resume <chat>
```

It answers the same `/v0` calls as the public Conductor Cloud API, so the app has one set of screens for both. It does not use Conductor's own remote control, relay, database or private interfaces.

## Set up

Needs Node 20 or later and a signed-in `claude` command.

```bash
npm install -g --install-links ./bridge
conductor-bridge doctor     # what does it find on this Mac?
conductor-bridge install    # run in the background, also after login
conductor-bridge pair       # show the QR code
```

In the app: **Settings > Pair a Mac**, and scan. Outside your home network, use [Tailscale](https://tailscale.com) on the Mac and the phone. Start Tailscale before you pair, because the QR code holds the addresses of the Mac.

## What works

| | Chats from Conductor | Chats from the phone |
|---|---|---|
| Read, with live updates | yes | yes |
| Send a prompt | when the chat is idle | yes, also queued |
| Stop | no, stop it on the Mac | yes |

- **New workspace** makes a worktree in `~/conductor-bridge/workspaces`. Conductor does not show it, and its setup scripts do not run.
- **Archive** only hides a workspace on the phone. It deletes nothing, and new work brings the workspace back.
- Only Claude Code chats show. Codex, Cursor and the other agents keep their chats elsewhere.

## Know this first

- **Conductor does not show prompts from the phone.** They go into the Claude Code chat itself. A chat that is still open in Conductor may continue from its own older copy. Use one device at a time for a chat, or open a new chat on the phone.
- **Agents cannot ask for permission on the phone.** The default mode, `acceptEdits`, lets them edit files. Anything else that needs approval is denied, unless your Claude Code settings allow it. Set `CONDUCTOR_BRIDGE_PERMISSION_MODE` to change that. With `bypassPermissions`, a phone prompt can run any command on the Mac.
- "Working" for a chat in Conductor is derived from its transcript. A silent step of more than 10 minutes shows as idle, and then the phone can send a prompt.
- The Mac must be awake. During a turn from the phone, the bridge keeps it awake.

## Security

- The QR code holds a code that works once, for 10 minutes. The phone exchanges it for its own token. The Mac stores only hashes of both.
- The QR code also holds the fingerprint of the certificate. The app talks to that certificate only, so another device on the network cannot pose as your Mac.
- By default, the bridge listens on all networks of the Mac. For Tailscale only: `CONDUCTOR_BRIDGE_TAILSCALE_ONLY=1 conductor-bridge install`.
- Lost phone: `conductor-bridge devices`, then `conductor-bridge revoke <id>`.

Tests: `cd bridge && npm install && npm test`.
