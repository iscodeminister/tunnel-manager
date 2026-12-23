# Tunnel Manager

A small self-hosted web dashboard for publishing local services through a
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/).
Pick a hostname, point it at a service on your LAN, and Tunnel Manager updates
the tunnel's routes and creates the DNS record for you.

```
app.example.com  ──►  Cloudflare Tunnel  ──►  http://192.168.50.205:8080
```

## Features

- **Routes dashboard:** every public hostname in the tunnel, with search, sorting and a filter per origin host.
- **Origin health:** shows whether each local service answers, with HTTP status and response time.
- **Add, edit, duplicate and delete routes.** Adding creates a proxied CNAME (optional). Deleting removes the route and only the DNS records that point at this tunnel.
- **Live checks while you type:** warns if a hostname is already taken, and shows a preview of the route.
- **Activity log:** every change with time, user, client IP and result. It is stored in a volume, so it survives updates.
- **Optional login:** none, a built-in password, or your existing Cloudflare Access (Zero Trust) login.
- **Interface:** light and dark themes, keyboard shortcuts, CSV export, and a layout that works on phones.
- **Small footprint:** two dependencies (Express and node-fetch), no database, no build step.

## Requirements

- A domain on Cloudflare.
- A **remotely-managed** Cloudflare Tunnel, meaning one configured from the dashboard rather than a local `config.yml`, with `cloudflared` running on your network.
- Docker with Compose, or Node.js 20 or newer.

## Quick start

```bash
git clone https://github.com/iscodeminister/tunnel-manager.git
cd tunnel-manager
cp .env.example .env      # then fill in the four CF_* values
docker compose up -d --build
```

Open `http://<server-ip>:3333`.

To publish the manager itself on a hostname, add a route to it in your tunnel, and protect that route with Cloudflare Access (see [Security](#security)).

### Updating

```bash
git pull
docker compose up -d --build
```

The activity history is kept in `./data` on the host, so updates don't erase it.

### Without Docker

```bash
npm ci --omit=dev
cp .env.example .env
set -a; . ./.env; set +a
node server.js
```

## Cloudflare setup

You need four values in `.env`:

| Variable | Where to find it |
|---|---|
| `CF_ACCOUNT_ID` | Cloudflare dashboard → your domain → Overview → right sidebar |
| `CF_ZONE_ID` | Same page, "Zone ID" |
| `CF_TUNNEL_ID` | Zero Trust → Networks → Tunnels → your tunnel (UUID) |
| `CF_API_TOKEN` | My Profile → API Tokens → Create Token → Custom token |

Give the API token only these permissions:

- **Account → Cloudflare Tunnel → Edit**
- **Zone → DNS → Edit**, limited to your domain

## Configuration

All settings live in `.env`. [`.env.example`](.env.example) documents each one.

| Variable | Default | Purpose |
|---|---|---|
| `CF_ACCOUNT_ID`, `CF_ZONE_ID`, `CF_TUNNEL_ID`, `CF_API_TOKEN` | – | Cloudflare access (required) |
| `ZONE_NAME` | `itxman.us.kg` | Only hostnames under this domain can be created, edited or deleted |
| `AUTH_MODE` | `none` | `none`, `password` or `cloudflare-access` |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | – | For `cloudflare-access` mode |
| `ADMIN_PASSWORD`, `SESSION_SECRET` | – | For `password` mode |
| `SESSION_HOURS` | `12` | How long a password session lasts |
| `COOKIE_SECURE` | `auto` | `auto`, `true` or `false` |
| `ALLOWED_HOSTS` | (any) | Comma-separated host names the server answers to |
| `PORT` | `3333` | Listen port |
| `DATA_DIR` | `/app/data` in Docker, `./data` otherwise | Where `activity.log` is stored |

### Adapting it to your network

Some values are not settings yet. Change them in the code:

- **Domain shown in the UI:** the `zoneName` element in [`public/index.html`](public/index.html). Keep it the same as `ZONE_NAME`.
- **Allowed origin range** (default `localhost` and `192.168.50.1`–`254`):
  - `LAN_HOST` in [`server.js`](server.js)
  - `LAN_PREFIX` and `DEFAULT_HOST` in [`public/app.js`](public/app.js)

## Security

The manager can change your tunnel and DNS, so think about who can reach it.

**Recommended: Cloudflare Access.** Protect the manager's public hostname with a Zero Trust Access application, then set:

```env
AUTH_MODE=cloudflare-access
CF_ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
CF_ACCESS_AUD=<Application Audience (AUD) tag>
ALLOWED_HOSTS=tunnel.example.com
```

The server then checks the signed Access token on every request. This also blocks anyone who connects to port 3333 directly on the LAN, bypassing Zero Trust. Your Access email is shown in the header and recorded in the activity log.

**Without Zero Trust**, use `AUTH_MODE=password` with:

- an `ADMIN_PASSWORD` of 12 or more characters;
- a `SESSION_SECRET`, which you can generate with `openssl rand -hex 32`.

Sessions use a signed cookie that scripts can't read and other sites can't send. After 8 failed logins from one address in 15 minutes, that address is locked out for the rest of the window.

**Protections that are always on:**

- Strict Content-Security-Policy, and the page can't be embedded in other sites.
- Changes are refused when another website triggers them (cross-site requests).
- `ALLOWED_HOSTS` blocks DNS-rebinding attacks.
- Hostnames must be inside `ZONE_NAME`.
- Origins must be `localhost` or on your LAN, without embedded credentials.
- Health checks only contact services that are already routed by the tunnel.
- Changes are applied one at a time, so two quick edits can't overwrite each other.
- The full tunnel configuration is preserved on every write.

With `AUTH_MODE=none`, anyone who can reach the port can change your tunnel. Only use it if the port is reachable solely through Cloudflare Access.

Never commit `.env`; it is already in `.gitignore`.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `N` | New route |
| `/` | Search |
| `R` | Refresh |
| `G` then `R` / `A` | Go to Routes / Activity |
| `T` | Toggle theme |
| `?` | Show shortcuts |

## API

The dashboard uses a small JSON API, which you can also script against. When a login mode is enabled, requests need the same session or Access token. `POST` requests must send `Content-Type: application/json`.

| Method | Path | Body / query | Description |
|---|---|---|---|
| `GET` | `/routes` | `?fresh=1` skips the 5-second cache | List all routes |
| `POST` | `/add-host` | `{ hostname, serviceUrl, skipDns? }` | Add a route and a CNAME |
| `POST` | `/update-host` | `{ hostname, serviceUrl }` | Point a route at a new origin |
| `POST` | `/delete-host` | `{ hostname }` | Remove a route and its tunnel CNAMEs |
| `GET` | `/check` | `?hostname=` | Check whether a route's origin answers |
| `GET` | `/history` | `?limit=1-200` | Recent activity, newest first |
| `GET` | `/tunnels` | `?serviceHost=` | Routes for one origin host |
| `GET` | `/session` | – | Login mode and current user |
| `GET` | `/healthz` | – | Liveness check, always public |

## Project layout

```
server.js            API, Cloudflare calls, activity log
auth.js              login modes, sessions, security headers and guards
public/              dashboard (plain HTML, CSS and ES modules, no build step)
Dockerfile           production image with healthcheck
docker-compose.yml   runs the image with .env and a ./data volume
.env.example         documented configuration template
```
