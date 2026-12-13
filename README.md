# tailnet-artifacts

Self-hosted, versioned artifact links for AI agents. An agent publishes an HTML
mockup, built site, screenshot, PDF or Markdown note; you get a link you can open
on any device in your [Tailscale](https://tailscale.com) tailnet. When the agent
publishes a new version, the open page updates by itself.

Think "Claude Artifacts", for any agent or tool, on your own hardware — no domain,
certificate or login provider to set up.

![Gallery and viewer on a phone](docs/images/overview.png)

<details>
<summary>On a desktop</summary>

![Gallery on a desktop browser](docs/images/desktop-gallery.png)

![Viewer on a desktop browser](docs/images/desktop-viewer.png)

</details>

> **Status: early (0.x).** Runs a real homelab day to day, but expect breaking
> changes before 1.0. Everyone on your tailnet can view every artifact (see
> [Security](#security)).

- **One small Node.js process.** No database. One runtime dependency (`marked`).
- **Thumbnails (optional).** Automatic 16:10 gallery previews for HTML, sites,
  Markdown and text (headless Chromium) and PDFs (`pdftoppm`), falling back to
  icons when absent.
- **Versions & live reload.** Every publish is immutable; `/a/<id>/` follows new
  versions and reloads open viewers automatically.
- **Expiry & sharing.** Artifacts expire after 7 days unless pinned. Owners can
  also create anonymous 72-hour public links via [ShipStatic](https://shipstatic.com).
- **Works with any agent.** CLI prints JSON; `artifacts skill install` teaches
  Claude Code, Codex, Antigravity and Cursor to publish visual work automatically.

## Quick setup

Paste this into Claude Code, Codex, T3 Code, Antigravity or Cursor:

```text
Set up tailnet-artifacts from https://github.com/vladgurovich/tailnet-artifacts
```

<details>
<summary>Manual setup</summary>

**1. Server** — Enable HTTPS certificates in the [Tailscale admin console](https://login.tailscale.com/admin), then follow your platform guide in [docs/platforms.md](docs/platforms.md) (Proxmox LXC script, Synology DSM, Docker Compose, or [systemd](docs/deploy.md)).

**2. Publishing machine** (Node.js 22+, git, Tailscale):

```sh
npm install -g git+https://github.com/vladgurovich/tailnet-artifacts.git#v0.6.0
artifacts login https://artifacts.<tailnet>.ts.net   # paste the publish token
artifacts skill install                              # optional: teach your AI agents
artifacts doctor                                     # verify server, token, skill, browser
```

For `artifacts screenshot`, install Playwright's Chromium once with `npx -y playwright@1.65.0 install --with-deps chromium` (or pass `--skip-browser` to `doctor`). See [docs/agents.md](docs/agents.md).

</details>

## How it works

![How tailnet-artifacts works](docs/images/how-it-works.png)

| Route | Shows |
| --- | --- |
| `/` | Gallery, newest first |
| `/a/<id>/` | Latest version in the viewer (version picker + live reload) |
| `/a/<id>/?v=3` | Version 3 in the viewer |
| `/a/<id>/v/3/` | Version 3 raw, without the toolbar |
| `/a/<id>/latest/` | Latest version raw (redirects to `/v/<n>/`) |
| `/a/<id>/thumb/<n>.png` | Generated PNG gallery thumbnail (when enabled) |
| `/a/<id>/info` | Version history with notes, sources and sizes |

## Publish & share

```sh
artifacts publish ./mockup.html --name "Login redesign" --by codex
artifacts publish ./dist --to login-redesign-k3f9x2m8q1 --note "tighter spacing"
artifacts publish ./screenshot.png --name "Checkout bug" --ttl 30d
artifacts publish ./notes.md --keep
artifacts screenshot http://localhost:5173 --mobile --name "Home (mobile)"
artifacts share login-redesign-k3f9x2m8q1            # optional 72h public link (ShipStatic)
```

Accepts HTML files, built site directories (use relative asset paths, e.g. `vite build --base ./`), images, PDFs, Markdown, text/code, or any downloadable file. Run `artifacts <command> --help` for all flags, or see [docs/configuration.md](docs/configuration.md) for server settings, tokens, expiry rules, and the HTTP API.

## Security

Full model in [docs/security.md](docs/security.md). In short:

- Tailnet-only behind `tailscale serve` (never enable Funnel). Restrict access with tailnet ACLs/grants.
- Scoped tokens (`publish` tokens only modify their own artifacts; `admin` tokens manage all).
- Artifact content runs in a sandboxed opaque origin (`localStorage`/cookies are blocked).
- Optional ShipStatic public shares expire after 72h and cannot be revoked early — never share secrets.

## Development

```sh
npm install
npm test                          # unit, HTTP and CLI tests (node:test)
npx playwright install chromium   # once, for browser tests
npm run test:browser              # gallery, viewer and screenshot tests
npm start                         # serve with ./data
```

Playwright is a dev dependency only. Code map: `src/store.js`, `src/server.js`, `src/render.js`, `src/thumbnails.js`, `src/shipstatic.js`, `src/cli/`, `src/identity.js`, `src/urls.js`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Security reports: [SECURITY.md](SECURITY.md). Not affiliated with or endorsed by Tailscale Inc.
