# Home Assistant Admin MCP Server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server for **administering Home Assistant's UI-managed configuration** — automations, scripts, scenes, helpers, entity metadata, and dashboards. Ask an AI agent to draft an automation, reorganize areas, audit the error log, or rebuild a dashboard — without ever handing the agent your Home Assistant token.

This is **not** a device-control server. For turning lights on and off, use Home Assistant's built-in [`mcp_server` integration](https://www.home-assistant.io/integrations/mcp_server/). This server covers the other half: the configuration surface that the built-in integration deliberately doesn't expose.

## Table of Contents

- [Security Model](#security-model)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Environment Variables](#environment-variables)
- [Automatic Backups](#automatic-backups)
- [Running with Docker](#running-with-docker)
- [Running with Docker Compose](#running-with-docker-compose)
- [Deploying to Kubernetes](#deploying-to-kubernetes)
- [Connecting to Claude](#connecting-to-claude)
- [Tools Reference](#tools-reference)
- [Versioning](#versioning)
- [Development](#development)
- [Testing](#testing)

---

## Security Model

This server is built around one idea: **the tool list IS the security policy.**

- **Token isolation.** The Home Assistant long-lived admin token lives only in this server's environment (a Kubernetes Secret in practice). The AI agent talks MCP to this server; it never sees, holds, or can exfiltrate the HA token. Compromising the agent's context yields at most the curated tool surface below.
- **Curated verbs, not raw API access.** Every tool maps to one specific, reviewed HA operation. There is no passthrough endpoint, no raw URL parameter, no generic request builder.
- **No generic service calls.** The only service-call surface is `ha_reload` (a fixed enum of reload targets) and `ha_create_backup`. An agent cannot call `homeassistant.restart`, `shell_command.*`, or any other service.
- **Field whitelisting.** `ha_update_entity` accepts exactly six registry fields (`name`, `icon`, `area_id`, `disabled_by`, `hidden_by`, `new_entity_id`); anything else is dropped before it can reach HA.
- **Automatic safety backups.** Before the first mutation in any 6-hour window, the server triggers a HA backup ([details below](#automatic-backups)).
- **Inbound auth.** Set `MCP_AUTH_TOKEN` and every `/mcp` request must present `Authorization: Bearer <token>` or receive a 401. Only `/health` is exempt.

### Deliberately absent

These capabilities are intentionally **not** implemented. Do not "fix" this by adding them:

| Capability | Why it's absent |
|---|---|
| User / auth management | An agent must never create accounts, change passwords, or mint tokens. |
| Adding / removing integrations (config flows) | Config flows can prompt for credentials and onboard new attack surface. |
| Generic `call_service` | Would collapse the entire curated surface into one bypass. |
| Device control (lights, locks, covers, …) | Out of scope — use HA's built-in `mcp_server` integration, which is built for that. |
| Restarting / stopping Home Assistant | Availability protection; reloads (`ha_reload`) cover config changes. |
| Raw file access (`configuration.yaml`, secrets) | The server manages UI-managed (storage) config only; YAML stays human-owned. `ha_check_config` is provided to support the human YAML workflow. |

### Network policy pairing

In Kubernetes, pair this server with a `NetworkPolicy` so the security model holds at the network layer too:

- **Ingress:** only from the namespace/pods where your MCP-consuming agents run, on port 3000.
- **Egress:** only to the Home Assistant service on port 8123 (plus DNS).

That way, even a fully compromised agent can only ever speak MCP to this server, and this server can only ever speak to Home Assistant.

---

## Requirements

- Home Assistant 2024.6 or later (REST + WebSocket APIs, storage-mode config)
- A **long-lived access token for an admin user** (HA Profile → Security → Long-lived access tokens)
- Docker (for container deployment) or Node.js 20+ (for local development)
- An MCP-compatible client (Claude Desktop, Claude Code, etc.) speaking streamable HTTP

---

## Quick Start

```bash
docker run -p 3000:3000 \
  -e HASS_URL=http://homeassistant.local:8123 \
  -e HASS_TOKEN=eyJhbGciOi... \
  -e MCP_AUTH_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/koolsb/ha-admin-mcp:latest
```

The MCP endpoint is `http://localhost:3000/mcp`.

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `HASS_URL` | **Yes** | — | Base URL of the Home Assistant instance, e.g. `http://homeassistant.home-automation.svc.cluster.local:8123`. Used for both REST and the WebSocket API (`ws(s)://…/api/websocket`). |
| `HASS_TOKEN` | **Yes** | — | Long-lived access token for an **admin** user. Helper, registry, and dashboard management require admin. |
| `MCP_AUTH_TOKEN` | No | — | When set, every `/mcp` request must carry `Authorization: Bearer <token>`; otherwise 401. `/health` is always open. Strongly recommended outside a trusted network. |
| `PORT` | No | `3000` | TCP port the HTTP server listens on. |

---

## Automatic Backups

Every mutating tool calls an internal `ensure_backup()` gate before touching Home Assistant:

- Before the **first mutation in any 6-hour window**, the server fires `backup.create` and waits ~2 seconds for it to start.
- The backup is **best effort**: if it fails, the failure is logged and the mutation proceeds anyway — a broken backup integration should not brick config management.
- Every mutating tool result includes `backup_triggered` (`true` if this call fired a backup) and `last_backup_at`.
- The window tracker is in-memory; after a restart the next mutation simply triggers a fresh backup.
- Backups land on the Home Assistant storage volume, exactly like one made from the HA UI.

Use `ha_create_backup` for an explicit, immediate backup before a risky batch of changes.

---

## Running with Docker

```bash
docker run -d \
  --name ha-admin-mcp \
  --restart unless-stopped \
  -p 3000:3000 \
  -e HASS_URL=http://homeassistant.local:8123 \
  -e HASS_TOKEN=eyJhbGciOi... \
  -e MCP_AUTH_TOKEN=change-me \
  ghcr.io/koolsb/ha-admin-mcp:latest

# Health check
curl http://localhost:3000/health
```

---

## Running with Docker Compose

1. Copy [`docker-compose.yml`](docker-compose.yml) and edit the environment variables.
2. Start the server:

```bash
docker compose up -d
```

---

## Deploying to Kubernetes

Reference manifests live in [`k8s/`](k8s/) — a Deployment (with Secret template, probes, non-root security context) and a ClusterIP Service. They are examples: in a GitOps setup, adapt them to your repo's conventions (SealedSecrets, your namespace, a NetworkPolicy as described [above](#network-policy-pairing)).

```bash
kubectl create secret generic ha-admin-mcp \
  --from-literal=HASS_URL=http://homeassistant.home-automation.svc.cluster.local:8123 \
  --from-literal=HASS_TOKEN=<long-lived admin token> \
  --from-literal=MCP_AUTH_TOKEN=<random token>

kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml
```

Inside the cluster the server is reachable at `http://ha-admin-mcp.default.svc.cluster.local:3000/mcp`.

---

## Connecting to Claude

Add the server to Claude Code:

```bash
claude mcp add --transport http ha-admin \
  http://localhost:3000/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

Or in a `.mcp.json` / MCP client config:

```json
{
  "mcpServers": {
    "ha-admin": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

The server is stateless: every JSON-RPC request is handled by a fresh MCP server instance, which is what you want behind a Kubernetes Service.

---

## Tools Reference

### Read tools

| Tool | Arguments | Description |
|---|---|---|
| `ha_get_config` | — | HA version, location, unit system, loaded components |
| `ha_check_config` | — | Validate YAML config (`/api/config/core/check_config`) — supports the manual-YAML workflow |
| `ha_list_automations` | — | All automations with entity_id, unique id, alias, state, last_triggered |
| `ha_get_automation_config` | `id` | Full config (triggers/conditions/actions) of one automation |
| `ha_list_scripts` | — | All scripts with entity_id, object_id, alias, state, last_triggered |
| `ha_get_script_config` | `object_id` | Full config of one script |
| `ha_list_scenes` | — | All scenes with entity_id, unique id, name |
| `ha_get_scene_config` | `id` | Full config of one scene |
| `ha_list_helpers` | — | All helpers across input_boolean, input_number, input_select, input_text, input_datetime, input_button, counter, timer, schedule |
| `ha_list_areas` | — | Area registry (area_id, name, floor, icon, aliases) |
| `ha_list_devices` | `area_id?` | Device registry, trimmed to id/name/manufacturer/model/area |
| `ha_list_entities` | `domain?`, `area_id?` | Entity registry, trimmed; filterable |
| `ha_get_entity` | `entity_id` | Full registry entry for one entity |
| `ha_list_integrations` | — | Config entries (id, domain, title, state) — read-only |
| `ha_get_error_log` | `lines?` (default 100) | Tail of the HA error log |
| `ha_get_states` | `entity_id?`, `domain?` | Live states — single full state or trimmed list |
| `ha_render_template` | `template` | Evaluate a Jinja2 template (read-only; great for drafting automations) |
| `ha_list_dashboards` | — | Lovelace dashboards (url_path, title, mode) |
| `ha_get_dashboard_config` | `url_path?` | Full Lovelace config of a dashboard (omit for default) |

### Write tools

All write tools run the [automatic backup gate](#automatic-backups) first and report `backup_triggered` in their result.

| Tool | Arguments | Description |
|---|---|---|
| `ha_upsert_automation` | `id?`, `config` | Create (timestamp id generated) or replace an automation |
| `ha_delete_automation` | `id` | Delete an automation |
| `ha_upsert_script` | `object_id`, `config` | Create or replace a script |
| `ha_delete_script` | `object_id` | Delete a script |
| `ha_upsert_scene` | `id?`, `config` | Create (timestamp id generated) or replace a scene |
| `ha_delete_scene` | `id` | Delete a scene |
| `ha_create_helper` | `domain`, `name`, `fields?` | Create a helper in any supported helper domain |
| `ha_update_helper` | `domain`, `helper_id`, `fields` | Update a helper |
| `ha_delete_helper` | `domain`, `helper_id` | Delete a helper |
| `ha_update_entity` | `entity_id` + whitelisted fields | Update entity registry metadata (name, icon, area_id, disabled_by, hidden_by, new_entity_id — nothing else) |
| `ha_set_dashboard_config` | `url_path?`, `config` | **Replaces the entire dashboard config** — always `ha_get_dashboard_config` first |
| `ha_reload` | `domain` (enum) | Reload automation/script/scene/input_*/template/core config — the only service-call surface |
| `ha_create_backup` | — | Trigger a HA backup now (fire-and-forget; lands on the HA volume) |

---

## Versioning

Releases are automated with [release-please](https://github.com/googleapis/release-please): conventional commits on `main` accumulate into a release PR; merging it tags a release and publishes `ghcr.io/koolsb/ha-admin-mcp` (multi-arch `linux/amd64` + `linux/arm64`) with semver tags.

---

## Development

```bash
git clone https://github.com/koolsb/ha-admin-mcp.git
cd ha-admin-mcp
npm install

# Point at a real Home Assistant instance
export HASS_URL=http://homeassistant.local:8123
export HASS_TOKEN=eyJhbGciOi...

npm run dev      # tsx watch-free dev run on :3000
npm run build    # compile to dist/
npm start        # run compiled output
```

Then connect any MCP client to `http://localhost:3000/mcp` (no `MCP_AUTH_TOKEN` set = no inbound auth, fine for local dev).

A quick smoke test without an MCP client:

```bash
curl -s http://localhost:3000/health
curl -s -X POST http://localhost:3000/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Testing

```bash
npm test           # vitest, single run
npm run test:watch # watch mode
```

The suite covers the bearer-auth middleware (real HTTP requests against the Express app), REST and WebSocket tools end-to-end through an in-memory MCP client with a mocked HA, the WebSocket client's auth handshake/reconnect behavior against a mock HA WebSocket server, and the 6-hour backup gating logic. No real Home Assistant is contacted.
