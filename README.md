<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/header-dark.png">
  <img alt="Claude Code, Codex, Cursor, and any other MCP client connect to AgentDesk over MCP. AgentDesk sends their questions to the AgentDesk phone app, and other clients such as Slack, email, or your own can connect through the HTTP API and webhooks." src=".github/readme/header-light.png">
</picture>

# AgentDesk

AgentDesk is an inbox for your coding agents. Agents can work all day now, but they still wait on you to approve their next step. When an agent reaches a call it shouldn't make alone, it asks in the terminal and waits until you're back at your desk. With AgentDesk, it asks over MCP instead. You answer from the mobile app or another client, wherever you are, and the agent keeps going.

- Agents ask approve-or-reject, multiple-choice, or free-text questions, with a recommendation and an optional deadline and default.
- Live status cards show what each agent is doing and flag agents that have gone quiet.
- Server-side notification rules decide what notifies you right away, what waits for the daily digest, and what stays silent.
- One install per machine covers every repository, and it works across all your machines. You approve each machine from your phone.
- A published HTTP API and webhooks let anyone build another client, such as Slack or email.

AgentDesk is in early development. The iOS app is on the [App Store](https://apps.apple.com/us/app/agentdesk-ai-agent-inbox/id6822604382), and the Android app is on [Google Play](https://play.google.com/store/apps/details?id=sh.kidus.agentdesk). To run a development build on a simulator or emulator, follow [apps/mobile/README.md](apps/mobile/README.md).

## Install

On macOS or Linux:

```sh
curl -fsSL https://agentdesk.kidus.sh/install | sh
```

The script downloads and verifies the `agentdesk` binary, then sets up whichever of Claude Code, Codex, Cursor, and Antigravity it finds, for every repository on the machine. To sign in, it shows a short code that you approve in the AgentDesk app, so it works over SSH too. When it finishes, start a new agent session.

To set up only some of them, pass `--only`:

```sh
curl -fsSL https://agentdesk.kidus.sh/install | sh -s -- --only codex
```

To connect machines that no one is present to approve, such as cloud sandboxes and CI runners, use an install key instead of a short code. Create the key once in the AgentDesk app under Settings → Connections, store it in your sandbox provider's secret store, and pass the file the provider mounts with `--key-file`:

```sh
curl -fsSL https://agentdesk.kidus.sh/install | sh -s -- --yes --key-file /run/secrets/agentdesk-install-key
```

Each machine still gets its own connections, which you can revoke one by one in the app. `--key-file -` reads the key from standard input of the `agentdesk` command itself, for example `printenv AGENTDESK_INSTALL_KEY | agentdesk install --yes --key-file -`. The installer never prints the key or writes it to any file. An unknown, revoked, or expired key, a key at its machine limit, or a harness the key does not allow stops the run with status 1 and connects nothing.

`agentdesk status` checks each connection. `agentdesk uninstall` removes everything the installer wrote.

## Mac app

AgentDesk for Mac sits in the menu bar and answers the same decisions as the phone app. It requires macOS 14 or later. Download `AgentDesk-<version>.dmg` from the [Mac releases](https://github.com/kidus-tiliksew/AgentDesk/releases?q=macos-v&expanded=true), open it, and drag AgentDesk to Applications. The app checks for updates once a day and installs one only after you accept.

## Setup email

AgentDesk emails the install command to each new account, and again when the person asks for it. It sends through [Resend](https://resend.com) when these optional variables are set on the Convex deployment:

- `RESEND_API_KEY`: the Resend API key. When it is unset or blank, AgentDesk sends no email and sign-in still works.
- `RESEND_FROM_EMAIL`: the sender. The default is `AgentDesk <hello@agentdesk.kidus.sh>`. Resend must have verified the sender's domain.

## License

MIT. See [LICENSE](LICENSE).
