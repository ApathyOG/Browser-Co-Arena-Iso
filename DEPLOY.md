# Hosting Isometric Arena

The server is one Node process with no dependencies. It serves the game's
files, runs every lobby, and talks to browsers over a WebSocket at `/ws`.
It runs from the included `Dockerfile` on any host that runs containers.

## What the host must support

- **An always-on process with WebSockets.** Serverless hosts (Vercel,
  Netlify, AWS Lambda) won't work. Avoid free tiers that put the app to
  sleep when nobody visits.
- **HTTPS.** Browsers on an `https://` page connect with `wss://`
  automatically, so the host (or a proxy in front) only needs to handle
  the certificate.
- **A region near your players.** Every player's moves go to the server and back.

Good fits:
- **A small VPS** (Hetzner, DigitalOcean, etc.) with Docker and Caddy for
  HTTPS. Cheapest, and you control the stop timeout.
- **Fly.io, Render or Railway:** they build from the Dockerfile and handle HTTPS.

## Settings

Set these as environment variables on the host. The Dockerfile already sets
`HOST=0.0.0.0` and `PORT=8124`.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | 8124 | Port to listen on (some hosts set this for you) |
| `TRUST_PROXY` | off | Number of proxies in front of the server: `1` behind the host's proxy or load balancer, `2` with e.g. Cloudflare in front of that. Per-player limits then use the player's real address |
| `ALLOWED_ORIGINS` | none | Other sites whose pages may connect (comma-separated, e.g. `https://example.com`). The game's own page always can |
| `MAX_LOBBIES` | 50 | Lobbies at once. Past that, people queue and wait in line. At most half can be private (`?lobby=` links), and one address can start at most 2 private lobbies |
| `MAX_CONNECTIONS` | 400 | Open connections at once |
| `MAX_PER_ADDRESS` | 8 | Connections from one IP address |
| `DRAIN_SECONDS` | 300 | On a restart, how long running matches may take to finish |
| `RECONNECT_SECONDS` | 30 | How long a dropped player's place is kept |

Almost every host runs behind a proxy, so `TRUST_PROXY=1` is nearly
always right. Leave it off only when players connect straight to the server.
Set it to the true number of proxies: too high, and players can fake their
address to get around the per-address limits; too low, and everyone seems
to share the proxy's address.

## Health check

`GET /healthz` answers 200 with JSON like:

```json
{"ok":true,"draining":false,"lobbies":3,"maxLobbies":50,"players":7,
 "connections":9,"cpuPercent":4,"loopDelayP99Ms":17,"uptimeSeconds":3600}
```

During a restart it answers 503, so the host stops sending new players to
that server. `cpuPercent` and `loopDelayP99Ms` cover the last 5 seconds.
If `loopDelayP99Ms` stays well above about 30, the server is overloaded.

## Restarts and redeploys

On SIGTERM, the signal a host sends to stop a container, the server:
1. stops taking new players. The menu shows "the server is restarting";
2. closes lobbies that haven't started a match, telling their players why;
3. lets running matches finish, and sends everyone their results;
4. exits once no matches are left, or after `DRAIN_SECONDS`.

A match lasts about 1–3 minutes, so tell the host to wait that long before
force-killing the server:
- `docker run --stop-timeout 300 …` / `docker stop -t 300 …`
- Fly.io: `kill_timeout = 300` in `fly.toml`
- Render, Railway and most others have a fixed or configurable shutdown
  grace period. Where it's short, matches in progress at a deploy are cut off.

## Capacity

Measured on a desktop PC with 2v2 lobbies (2 people and 2 bots each):

| Lobbies | Players | CPU (one core) | Data out |
|---|---|---|---|
| 50 | 100 | ~16% | 3.3 MB/s |
| 100 | 200 | ~27% | 6.7 MB/s |
| 200 | 400 | ~70% | 13.4 MB/s |

- **Bandwidth is the limit to watch:** each player receives about
  33 KB/s (0.27 Mbit/s). 100 players is about 27 Mbit/s, or roughly 9 TB a
  month if busy around the clock. Check the host's included traffic.
- **CPU:** a small VPS core is slower than a desktop's. The default
  `MAX_LOBBIES=50` leaves plenty of headroom on one cheap core. Raise it
  while watching `/healthz`.
- Everything runs on one thread, so extra cores don't help one process.
  To grow past one server, see "More than one server" below.

## Quick start on a VPS

```sh
git clone https://github.com/ApathyOG/Browser-Co-Arena-Iso.git
cd Browser-Co-Arena-Iso
docker build -t isometric-arena .
docker run -d --name arena --restart unless-stopped --stop-timeout 300 \
  -e TRUST_PROXY=1 -p 127.0.0.1:8124:8124 isometric-arena
```

Then put Caddy in front for HTTPS. A `Caddyfile` with
`arena.example.com { reverse_proxy 127.0.0.1:8124 }` is enough; Caddy handles
WebSockets and the certificate.

To update:

```sh
git pull
docker build -t isometric-arena .
docker stop arena && docker rm arena   # waits for running matches
# run the `docker run` line above again
```

## Render

`render.yaml` sets everything up. On render.com, choose New → Blueprint and
pick this repo. It makes a Starter web service built from the Dockerfile, with
the `/healthz` check, a 300-second shutdown grace period so matches finish
during a redeploy, and `TRUST_PROXY=1`. Every push to `master` redeploys.

Change `region` in `render.yaml` to the one nearest your players before the
first deploy; Render can't move a service to another region later.

## More than one server (later)

The matchmaker only reaches lobbies through a small interface: `host` in
`server/server.js`, described at the top of `server/Matchmaker.js`. To run
several game servers, a small shared service (or Redis) would keep the queue
and lobby list, and each player would be sent to one particular server's
address. Fly.io can route a player to a particular machine out of the box.
