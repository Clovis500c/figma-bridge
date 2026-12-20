# Web AI clients without Node: design proposal

Status: **proposal, not implemented.** It needs a decision from the maintainer: it means running a hosted service.

## The problem

Figma Bridge runs as a local MCP server (Node) that the AI client starts over stdio. The plugin talks to it on
`127.0.0.1:3055`. Web clients (claude.ai in a browser, ChatGPT on the web, other hosted agents) can't use it:

- they only take **remote** MCP servers (Streamable HTTP), called **from the vendor's cloud**, not from the
  user's browser. So `127.0.0.1` on the user's machine is out of reach, even when Figma runs on that machine.
- the user may have no Node at all (a designer on a locked-down laptop).

## What stays true today (and must stay true)

- The hub listens on `127.0.0.1` only.
- Agent connections must not come from a browser: a WebSocket with an `Origin` header is refused ("agents must
  not be browsers"). A web page can't drive Figma through the hub, and neither can DNS rebinding.
- Plugin connections must come from Figma (`null` origin or `*.figma.com`) **and** carry the machine's pairing
  token (`~/.figma-bridge/pairing-token`, 0600). A page that opens a sandboxed iframe gets the same `null` origin,
  but it has no token.
- The published plugin has no network access beyond localhost (`allowedDomains: ["none"]`).

Any web mode must keep all of these for the local mode and add nothing that a web page can call.

## Threat model

What an attacker gets by controlling the bridge: `run_script` runs any plugin code in the open file, so they can
read the whole file (designs under NDA), change or delete anything, and post comments as the user. Figma's undo
and version history limit the damage, not the exposure.

| Threat | Local mode today | What a web mode must do |
| --- | --- | --- |
| A web page calls the bridge | Refused (Origin check, localhost) | Endpoint takes only OAuth bearer tokens; no CORS; reject requests with a browser `Origin` |
| Someone else's AI client connects | Needs code on the machine | Every client is approved by the user in the plugin, per file, and can be revoked there |
| A stolen token | n/a | Short-lived access tokens (1 h), refresh bound to the client, revocation in the plugin, expiry after 7 days idle |
| The relay operator reads designs | n/a | Unavoidable: the AI vendor's cloud needs plaintext. Mitigate: no payload logging, open source, self-hostable |
| Prompt injection from file content | Same | Same as local; plus an optional read-only scope |
| A fake plugin connects to the relay | Pairing token | Plugin gets a per-install secret at pairing; relay checks it on every socket |

## Options

1. **Local server over HTTP plus a tunnel** (cloudflared, ngrok). It needs no hosting, but it still needs Node,
   and every user exposes `run_script` on a public URL with home-made auth. **Rejected** as a default. It may be
   documented for advanced users once option 3's auth exists, reusing the same OAuth code.
2. **The plugin as the MCP server.** Plugins can't listen on a port, and their UI iframe can only make outgoing
   connections. **Not possible.**
3. **A hosted relay** (recommended). The plugin opens an outgoing WebSocket to the relay, and the web client adds
   the relay as a remote MCP connector. The relay forwards MCP calls to the plugin and the answers back. It holds
   no Figma data.
4. **A browser extension that bridges a web page to Figma.** It is unsafe by design: it gives a web page a path
   into the file. **Rejected** (rule: never take commands from a web page).

## Recommended design (option 3)

```
claude.ai / ChatGPT cloud ──HTTPS (OAuth bearer)──► relay /mcp ──WebSocket──► Figma plugin (outgoing)
                                                      ▲
user's browser ──OAuth consent page + pairing code────┘
```

**Pairing (once per client and file):**

1. In the plugin, the user turns on **Web clients** (off by default). The plugin opens `wss://relay/plugin` and
   gets a random install id plus a secret, kept in `figma.clientStorage`.
2. The user adds the relay URL as a custom connector in the web client. The client starts OAuth 2.1 (PKCE and
   dynamic client registration, as the MCP authorization spec requires).
3. The relay's consent page asks for the **6-word code the plugin shows** (single use, valid for 5 minutes).
   Nothing is linked without it, so a phished link alone can't pair.
4. The plugin then asks **"Allow <client name> to edit <file>?"** with Allow and Deny. Only then does the relay
   issue tokens, with the scope the user chose: `read` (describe, find, screenshot, get_* and audit) or `edit`
   (everything, `run_script` included).

**Every call:** the relay checks the bearer token (audience = this relay, scope, not revoked) and looks up the
plugin socket for that grant. It forwards the call with a per-grant HMAC, so the plugin can reject a frame the
relay didn't sign for that grant. If the plugin is closed, the call fails with "Figma Bridge is not open in
Figma". The plugin shows a live **"Web client connected"** badge with a Disconnect button, which revokes the
grant at once.

**The relay itself:** stateless forwarding on Cloudflare Workers with one Durable Object per pairing, or any
Node host. It logs no payloads, rate-limits per grant, has no CORS headers, and refuses requests with an
`Origin` header on `/mcp`. It is open source in this repo, so a company can host its own and set the plugin's
relay URL.

**Server code reuse:** the tool definitions in `src/server.ts` would run in the relay as they do locally. Tools
that need the local machine (`export_code` with `projectPath`, `import_web`, writing files, `export_roblox`
uploads) are left out of the web mode or return their files inline.

## What it needs that this repo can't decide

- **Hosting and a domain:** someone runs `relay.<domain>`, pays for it (free tier at first) and answers for its
  uptime and security.
- **Plugin review:** the published plugin must list the relay domain in `networkAccess.allowedDomains`, which
  Figma reviews, and its reasoning text changes.
- **Privacy notice:** designs pass through the relay. The README must say so plainly.
- **Work:** OAuth server, relay, plugin pairing UI and a scope switch. A security review before release.

## What can ship without the relay

Nothing in this proposal weakens local mode. If the relay is approved, it is built behind a plugin toggle that
is off by default, and local mode stays the recommended path.
