import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { haGet, haPost, haDelete, HaApiError } from './client.js';
import { wsCall, HaWsError } from './ws.js';
import { ensureBackup, recordBackup, type BackupStatus } from './backup.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

// ── Helpers ───────────────────────────────────────────────────────────────────

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  let text: string;
  if (err instanceof HaApiError) {
    text = `Home Assistant API error (HTTP ${err.status}): ${err.body || '(empty body)'}`;
  } else if (err instanceof HaWsError) {
    text = `Home Assistant WebSocket error (${err.code}): ${err.message}`;
  } else {
    text = `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
  return {
    content: [{ type: 'text' as const, text }],
    isError: true as const,
  };
}

function backupFields(backup: BackupStatus) {
  return {
    backup_triggered: backup.backupTriggered,
    last_backup_at: backup.lastBackupAt,
  };
}

/** Cap oversized attribute values so state dumps stay LLM-context friendly. */
function trimAttributes(attributes: AnyRecord, maxValueChars = 600): AnyRecord {
  const trimmed: AnyRecord = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    const serialized = JSON.stringify(value);
    trimmed[key] =
      serialized && serialized.length > maxValueChars
        ? `[truncated: ${serialized.length} chars]`
        : value;
  }
  return trimmed;
}

/** HA convention for new UI-managed automation/scene ids: epoch milliseconds as a string. */
function newTimestampId(): string {
  return Date.now().toString();
}

// Helper domains managed via the WebSocket API ({domain}/list|create|update|delete).
const HELPER_DOMAINS = [
  'input_boolean',
  'input_number',
  'input_select',
  'input_text',
  'input_datetime',
  'input_button',
  'counter',
  'timer',
  'schedule',
] as const;

// The ONLY service-call surface this server exposes (by design — no generic call_service).
const RELOAD_DOMAINS = [
  'automation',
  'script',
  'scene',
  'input_boolean',
  'input_number',
  'input_select',
  'input_text',
  'input_datetime',
  'template',
  'core',
] as const;

// Whitelisted entity-registry fields ha_update_entity may touch. Anything else
// (e.g. options, capabilities, device_id) is deliberately not reachable.
const ENTITY_UPDATE_FIELDS = [
  'name',
  'icon',
  'area_id',
  'disabled_by',
  'hidden_by',
  'new_entity_id',
] as const;

// ── Server ────────────────────────────────────────────────────────────────────

export function createMcpServer(): McpServer {
  const require = createRequire(import.meta.url);
  const { version } = require('../package.json') as { version: string };

  const server = new McpServer({
    name: 'ha-admin-mcp',
    version,
  });

  // ════════════════════════════════════════════════════════════════════════════
  // READ TOOLS
  // ════════════════════════════════════════════════════════════════════════════

  server.registerTool(
    'ha_get_config',
    {
      description:
        'Get core Home Assistant instance info: version, location (name, lat/long, elevation, time zone), unit system, and the list of loaded components. Use this first to learn what the instance supports.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const config = (await haGet('/api/config')) as AnyRecord;
        return jsonResult(config);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_check_config',
    {
      description:
        'Validate the Home Assistant YAML configuration (equivalent to Developer Tools > Check Configuration). Returns {result: "valid"|"invalid", errors, warnings}. Run this after editing configuration and BEFORE calling ha_reload with domain "core", or any time the user asks whether their config is valid.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const result = await haPost('/api/config/core/check_config');
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_automations',
    {
      description:
        'List all automations with entity_id, the numeric unique id (needed for ha_get_automation_config / ha_upsert_automation / ha_delete_automation), alias, current state (on/off), and last_triggered. Automations without an id are YAML-managed and cannot be edited through this server.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const states = (await haGet('/api/states')) as AnyRecord[];
        const automations = states
          .filter((s) => typeof s.entity_id === 'string' && s.entity_id.startsWith('automation.'))
          .map((s) => ({
            entity_id: s.entity_id,
            id: s.attributes?.id ?? null,
            alias: s.attributes?.friendly_name ?? null,
            state: s.state,
            last_triggered: s.attributes?.last_triggered ?? null,
          }));
        return jsonResult({ count: automations.length, automations });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_automation_config',
    {
      description:
        'Get the full configuration (alias, triggers, conditions, actions, mode) of one UI-managed automation by its unique id (from ha_list_automations, NOT the entity_id). Always fetch this before modifying an automation with ha_upsert_automation.',
      inputSchema: {
        id: z.string().describe('Unique automation id from ha_list_automations (e.g. "1718401521123")'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const config = await haGet(`/api/config/automation/config/${encodeURIComponent(id)}`);
        return jsonResult(config);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_scripts',
    {
      description:
        'List all scripts with entity_id, object_id (the part after "script." — needed for ha_get_script_config / ha_upsert_script / ha_delete_script), alias, current state, and last_triggered.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const states = (await haGet('/api/states')) as AnyRecord[];
        const scripts = states
          .filter((s) => typeof s.entity_id === 'string' && s.entity_id.startsWith('script.'))
          .map((s) => ({
            entity_id: s.entity_id,
            object_id: (s.entity_id as string).split('.')[1],
            alias: s.attributes?.friendly_name ?? null,
            state: s.state,
            last_triggered: s.attributes?.last_triggered ?? null,
          }));
        return jsonResult({ count: scripts.length, scripts });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_script_config',
    {
      description:
        'Get the full configuration (alias, sequence, mode, fields) of one UI-managed script by its object_id (from ha_list_scripts). Always fetch this before modifying a script with ha_upsert_script.',
      inputSchema: {
        object_id: z.string().describe('Script object_id, e.g. "morning_routine" for script.morning_routine'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ object_id }) => {
      try {
        const config = await haGet(`/api/config/script/config/${encodeURIComponent(object_id)}`);
        return jsonResult(config);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_scenes',
    {
      description:
        'List all scenes with entity_id, the unique id (needed for ha_get_scene_config / ha_upsert_scene / ha_delete_scene), name, and state (timestamp of last activation). Scenes without an id are YAML-managed and cannot be edited through this server.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const states = (await haGet('/api/states')) as AnyRecord[];
        const scenes = states
          .filter((s) => typeof s.entity_id === 'string' && s.entity_id.startsWith('scene.'))
          .map((s) => ({
            entity_id: s.entity_id,
            id: s.attributes?.id ?? null,
            name: s.attributes?.friendly_name ?? null,
            state: s.state,
          }));
        return jsonResult({ count: scenes.length, scenes });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_scene_config',
    {
      description:
        'Get the full configuration (name, entities and their target states) of one UI-managed scene by its unique id (from ha_list_scenes). Always fetch this before modifying a scene with ha_upsert_scene.',
      inputSchema: {
        id: z.string().describe('Unique scene id from ha_list_scenes (e.g. "1718401521123")'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const config = await haGet(`/api/config/scene/config/${encodeURIComponent(id)}`);
        return jsonResult(config);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_helpers',
    {
      description:
        `List all UI-managed helpers across every helper domain (${HELPER_DOMAINS.join(', ')}). Each entry is labeled with its domain and includes its id (needed for ha_update_helper / ha_delete_helper). Domains whose listing fails are reported under "errors" without failing the whole call.`,
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const settled = await Promise.allSettled(
          HELPER_DOMAINS.map((domain) => wsCall(`${domain}/list`)),
        );
        const helpers: AnyRecord[] = [];
        const errors: Record<string, string> = {};
        settled.forEach((res, i) => {
          const domain = HELPER_DOMAINS[i];
          if (res.status === 'fulfilled') {
            for (const item of res.value as AnyRecord[]) {
              helpers.push({ domain, ...item });
            }
          } else {
            errors[domain] = res.reason instanceof Error ? res.reason.message : String(res.reason);
          }
        });
        return jsonResult({
          count: helpers.length,
          helpers,
          ...(Object.keys(errors).length > 0 ? { errors } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_areas',
    {
      description:
        'List all areas from the area registry (area_id, name, floor_id, icon, aliases). Use area_id values to filter ha_list_devices / ha_list_entities or to assign entities to areas with ha_update_entity.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const areas = (await wsCall('config/area_registry/list')) as AnyRecord[];
        const trimmed = areas.map((a) => ({
          area_id: a.area_id,
          name: a.name,
          floor_id: a.floor_id ?? null,
          icon: a.icon ?? null,
          aliases: a.aliases ?? [],
        }));
        return jsonResult({ count: trimmed.length, areas: trimmed });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_devices',
    {
      description:
        'List devices from the device registry, trimmed to id, name, manufacturer, model, and area_id. Optionally filter by area_id (from ha_list_areas).',
      inputSchema: {
        area_id: z.string().optional().describe('Only return devices assigned to this area'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ area_id }) => {
      try {
        let devices = (await wsCall('config/device_registry/list')) as AnyRecord[];
        if (area_id) {
          devices = devices.filter((d) => d.area_id === area_id);
        }
        const trimmed = devices.map((d) => ({
          id: d.id,
          name: d.name_by_user ?? d.name ?? null,
          manufacturer: d.manufacturer ?? null,
          model: d.model ?? null,
          area_id: d.area_id ?? null,
        }));
        return jsonResult({ count: trimmed.length, devices: trimmed });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_entities',
    {
      description:
        'List entities from the entity registry, trimmed to entity_id, name, platform, device_id, area_id, disabled_by, and hidden_by. Optionally filter by domain (e.g. "light") and/or area_id. For live state values use ha_get_states instead; for full registry detail on one entity use ha_get_entity.',
      inputSchema: {
        domain: z.string().optional().describe('Only return entities in this domain (e.g. "light", "sensor")'),
        area_id: z.string().optional().describe('Only return entities assigned to this area'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ domain, area_id }) => {
      try {
        let entities = (await wsCall('config/entity_registry/list')) as AnyRecord[];
        if (domain) {
          entities = entities.filter(
            (e) => typeof e.entity_id === 'string' && e.entity_id.startsWith(`${domain}.`),
          );
        }
        if (area_id) {
          entities = entities.filter((e) => e.area_id === area_id);
        }
        const trimmed = entities.map((e) => ({
          entity_id: e.entity_id,
          name: e.name ?? e.original_name ?? null,
          platform: e.platform ?? null,
          device_id: e.device_id ?? null,
          area_id: e.area_id ?? null,
          disabled_by: e.disabled_by ?? null,
          hidden_by: e.hidden_by ?? null,
        }));
        return jsonResult({ count: trimmed.length, entities: trimmed });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_entity',
    {
      description:
        'Get the full entity-registry entry for a single entity (name, icon, area, device, platform, disabled/hidden status, capabilities). Use before ha_update_entity to see current values.',
      inputSchema: {
        entity_id: z.string().describe('Full entity id, e.g. "light.kitchen_ceiling"'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id }) => {
      try {
        const entry = await wsCall('config/entity_registry/get', { entity_id });
        return jsonResult(entry);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_integrations',
    {
      description:
        'List configured integrations (config entries) with id, domain, title, and state (loaded, setup_error, etc.). Read-only: this server deliberately cannot add, remove, or reconfigure integrations.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const entries = (await wsCall('config_entries/get')) as AnyRecord[];
        const trimmed = entries.map((e) => ({
          id: e.entry_id,
          domain: e.domain,
          title: e.title,
          state: e.state,
        }));
        return jsonResult({ count: trimmed.length, integrations: trimmed });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_error_log',
    {
      description:
        'Get the tail of the Home Assistant error/warning log as plain text. Use to diagnose failing automations, integration errors, or after a reload/config change. Defaults to the last 100 lines.',
      inputSchema: {
        lines: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(100)
          .describe('Number of trailing log lines to return (default 100)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ lines }) => {
      try {
        const log = await haGet('/api/error_log');
        const text = typeof log === 'string' ? log : JSON.stringify(log);
        const allLines = text.split('\n');
        const tail = allLines.slice(-lines).join('\n');
        return {
          content: [{ type: 'text' as const, text: tail || '(error log is empty)' }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_states',
    {
      description:
        'Get live entity states. With entity_id: full state of that one entity (oversized attributes truncated). Without: a trimmed list of {entity_id, state, friendly_name, last_changed}, optionally filtered by domain. Prefer passing entity_id or domain — the full state list on a large install is big.',
      inputSchema: {
        entity_id: z.string().optional().describe('Get full state for this single entity (e.g. "sensor.kitchen_temperature")'),
        domain: z.string().optional().describe('Without entity_id: only list states for this domain (e.g. "climate")'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, domain }) => {
      try {
        if (entity_id) {
          const state = (await haGet(`/api/states/${encodeURIComponent(entity_id)}`)) as AnyRecord;
          return jsonResult({ ...state, attributes: trimAttributes(state.attributes) });
        }
        let states = (await haGet('/api/states')) as AnyRecord[];
        if (domain) {
          states = states.filter(
            (s) => typeof s.entity_id === 'string' && s.entity_id.startsWith(`${domain}.`),
          );
        }
        const trimmed = states.map((s) => ({
          entity_id: s.entity_id,
          state: s.state,
          friendly_name: s.attributes?.friendly_name ?? null,
          last_changed: s.last_changed,
        }));
        return jsonResult({ count: trimmed.length, states: trimmed });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_render_template',
    {
      description:
        'Render a Home Assistant Jinja2 template server-side and return the result. Read-only evaluation — perfect for testing template triggers/conditions while drafting automations (e.g. "{{ states(\'sun.sun\') }}"). Invalid templates return the HA error message.',
      inputSchema: {
        template: z.string().describe('Jinja2 template to evaluate, e.g. "{{ now().hour }}"'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ template }) => {
      try {
        const rendered = await haPost('/api/template', { template });
        return jsonResult({ result: rendered });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_list_dashboards',
    {
      description:
        'List Lovelace dashboards (id, url_path, title, mode). Dashboards with mode "storage" are UI-managed and editable via ha_get_dashboard_config / ha_set_dashboard_config; "yaml" dashboards are not. The default dashboard is not listed — address it with a null/omitted url_path.',
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const dashboards = await wsCall('lovelace/dashboards/list');
        return jsonResult({ dashboards });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_get_dashboard_config',
    {
      description:
        'Get the full Lovelace configuration (views, cards) of one dashboard. Omit url_path for the default dashboard, or pass a url_path from ha_list_dashboards. ALWAYS call this before ha_set_dashboard_config so you can modify the existing config rather than build a replacement from scratch.',
      inputSchema: {
        url_path: z
          .string()
          .nullable()
          .optional()
          .describe('Dashboard url_path from ha_list_dashboards; omit or null for the default dashboard'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ url_path }) => {
      try {
        const config = await wsCall('lovelace/config', { url_path: url_path ?? null });
        return jsonResult(config);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ════════════════════════════════════════════════════════════════════════════
  // WRITE TOOLS — every mutation first runs ensureBackup() (max one HA backup
  // per 6h window) and reports backup_triggered in its result.
  // ════════════════════════════════════════════════════════════════════════════

  server.registerTool(
    'ha_upsert_automation',
    {
      description:
        'Create or update a UI-managed automation. Omit id to create (a timestamp id is generated, per HA convention); pass an existing id (from ha_list_automations) to update — updates REPLACE the whole config, so fetch it with ha_get_automation_config first and send the complete modified object. Returns the id. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        id: z
          .string()
          .optional()
          .describe('Existing automation id to update; omit to create a new automation'),
        config: z
          .object({
            alias: z.string().describe('Human-readable automation name'),
          })
          .passthrough()
          .describe(
            'Full automation config: alias, description?, triggers (or trigger), conditions (or condition), actions (or action), mode ("single"|"restart"|"queued"|"parallel"). This object fully replaces any existing config.',
          ),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ id, config }) => {
      try {
        const backup = await ensureBackup();
        const automationId = id ?? newTimestampId();
        const result = await haPost(
          `/api/config/automation/config/${encodeURIComponent(automationId)}`,
          config,
        );
        return jsonResult({
          id: automationId,
          created: id === undefined,
          result,
          ...backupFields(backup),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_delete_automation',
    {
      description:
        'Permanently delete a UI-managed automation by its unique id (from ha_list_automations). This cannot be undone except by restoring a backup. Consider disabling it instead (ha_update_entity with disabled_by: "user" on the automation entity) if the user may want it back. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        id: z.string().describe('Unique automation id from ha_list_automations'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      try {
        const backup = await ensureBackup();
        const result = await haDelete(`/api/config/automation/config/${encodeURIComponent(id)}`);
        return jsonResult({ id, deleted: true, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_upsert_script',
    {
      description:
        'Create or update a UI-managed script under the given object_id (becomes entity script.{object_id}). Updates REPLACE the whole config — fetch with ha_get_script_config first and send the complete modified object. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        object_id: z
          .string()
          .regex(/^[a-z0-9_]+$/, 'lowercase letters, digits and underscores only')
          .describe('Script object_id (slug), e.g. "morning_routine"'),
        config: z
          .object({
            alias: z.string().describe('Human-readable script name'),
          })
          .passthrough()
          .describe(
            'Full script config: alias, sequence (list of actions), mode?, icon?, description?, fields?. This object fully replaces any existing config.',
          ),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ object_id, config }) => {
      try {
        const backup = await ensureBackup();
        const result = await haPost(
          `/api/config/script/config/${encodeURIComponent(object_id)}`,
          config,
        );
        return jsonResult({ object_id, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_delete_script',
    {
      description:
        'Permanently delete a UI-managed script by its object_id (from ha_list_scripts). This cannot be undone except by restoring a backup. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        object_id: z.string().describe('Script object_id, e.g. "morning_routine"'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ object_id }) => {
      try {
        const backup = await ensureBackup();
        const result = await haDelete(`/api/config/script/config/${encodeURIComponent(object_id)}`);
        return jsonResult({ object_id, deleted: true, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_upsert_scene',
    {
      description:
        'Create or update a UI-managed scene. Omit id to create (a timestamp id is generated); pass an existing id (from ha_list_scenes) to update — updates REPLACE the whole config, so fetch it with ha_get_scene_config first. Returns the id. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        id: z.string().optional().describe('Existing scene id to update; omit to create a new scene'),
        config: z
          .object({
            name: z.string().describe('Human-readable scene name'),
          })
          .passthrough()
          .describe(
            'Full scene config: name, entities (map of entity_id -> target state or attribute object), icon?. This object fully replaces any existing config.',
          ),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ id, config }) => {
      try {
        const backup = await ensureBackup();
        const sceneId = id ?? newTimestampId();
        const result = await haPost(
          `/api/config/scene/config/${encodeURIComponent(sceneId)}`,
          config,
        );
        return jsonResult({
          id: sceneId,
          created: id === undefined,
          result,
          ...backupFields(backup),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_delete_scene',
    {
      description:
        'Permanently delete a UI-managed scene by its unique id (from ha_list_scenes). This cannot be undone except by restoring a backup. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        id: z.string().describe('Unique scene id from ha_list_scenes'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      try {
        const backup = await ensureBackup();
        const result = await haDelete(`/api/config/scene/config/${encodeURIComponent(id)}`);
        return jsonResult({ id, deleted: true, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_create_helper',
    {
      description:
        'Create a UI-managed helper. Domain-specific fields go in "fields": input_number needs {min, max, step?, unit_of_measurement?}; input_select needs {options: string[]}; input_datetime needs {has_date and/or has_time}; input_text takes {min?, max?, pattern?, mode?}; counter takes {initial?, step?, minimum?, maximum?}; timer takes {duration?}; schedule takes per-weekday arrays of {from, to}. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        domain: z.enum(HELPER_DOMAINS).describe('Helper type to create'),
        name: z.string().describe('Human-readable helper name'),
        fields: z
          .record(z.unknown())
          .optional()
          .describe('Domain-specific fields (see tool description); icon? is accepted by all domains'),
      },
      annotations: { destructiveHint: false },
    },
    async ({ domain, name, fields }) => {
      try {
        const backup = await ensureBackup();
        const result = await wsCall(`${domain}/create`, { name, ...(fields ?? {}) });
        return jsonResult({ domain, created: result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_update_helper',
    {
      description:
        'Update a UI-managed helper by domain + id (the "id" field from ha_list_helpers). Only the provided fields change. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        domain: z.enum(HELPER_DOMAINS).describe('Helper type to update'),
        helper_id: z.string().describe('Helper id from ha_list_helpers (the "id" field, not the entity_id)'),
        fields: z
          .record(z.unknown())
          .describe('Fields to change, e.g. {"name": "New name"} or domain-specific fields'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ domain, helper_id, fields }) => {
      try {
        const backup = await ensureBackup();
        const result = await wsCall(`${domain}/update`, {
          [`${domain}_id`]: helper_id,
          ...fields,
        });
        return jsonResult({ domain, updated: result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_delete_helper',
    {
      description:
        'Permanently delete a UI-managed helper by domain + id (the "id" field from ha_list_helpers). Automations referencing the helper will break — check usage first. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        domain: z.enum(HELPER_DOMAINS).describe('Helper type to delete'),
        helper_id: z.string().describe('Helper id from ha_list_helpers (the "id" field, not the entity_id)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ domain, helper_id }) => {
      try {
        const backup = await ensureBackup();
        const result = await wsCall(`${domain}/delete`, { [`${domain}_id`]: helper_id });
        return jsonResult({ domain, helper_id, deleted: true, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_update_entity',
    {
      description:
        'Update entity-registry metadata for one entity. ONLY these fields are allowed: name, icon, area_id, disabled_by (null to enable, "user" to disable), hidden_by (null or "user"), new_entity_id (rename — references in automations/dashboards are NOT rewritten automatically). Pass null to clear a nullable field. Any other registry field is deliberately not reachable through this server. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        entity_id: z.string().describe('Entity to update, e.g. "light.kitchen_ceiling"'),
        name: z.string().nullable().optional().describe('Friendly name override (null clears it)'),
        icon: z.string().nullable().optional().describe('Icon override, e.g. "mdi:lightbulb" (null clears it)'),
        area_id: z.string().nullable().optional().describe('Area to assign (from ha_list_areas; null unassigns)'),
        disabled_by: z
          .union([z.literal('user'), z.null()])
          .optional()
          .describe('"user" disables the entity; null re-enables it'),
        hidden_by: z
          .union([z.literal('user'), z.null()])
          .optional()
          .describe('"user" hides the entity from UIs; null unhides it'),
        new_entity_id: z
          .string()
          .optional()
          .describe('Rename the entity to this id (must keep the same domain prefix)'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const backup = await ensureBackup();
        // Whitelist enforcement: only the allowed registry fields are ever
        // forwarded to HA, and only when explicitly provided.
        const updates: AnyRecord = {};
        for (const field of ENTITY_UPDATE_FIELDS) {
          if (field in args && args[field as keyof typeof args] !== undefined) {
            updates[field] = args[field as keyof typeof args];
          }
        }
        if (Object.keys(updates).length === 0) {
          return errorResult(
            new Error(
              `No updatable fields provided. Allowed fields: ${ENTITY_UPDATE_FIELDS.join(', ')}.`,
            ),
          );
        }
        const result = await wsCall('config/entity_registry/update', {
          entity_id: args.entity_id,
          ...updates,
        });
        return jsonResult({ entity_id: args.entity_id, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_set_dashboard_config',
    {
      description:
        'DANGER: REPLACES THE ENTIRE Lovelace configuration of a dashboard — every view and card not present in "config" is lost. ALWAYS call ha_get_dashboard_config first, modify that object, and submit the complete result; never submit a partial config. Only works on storage-mode dashboards. Omit/null url_path for the default dashboard. Triggers a safety backup if none was made in the last 6 hours.',
      inputSchema: {
        url_path: z
          .string()
          .nullable()
          .optional()
          .describe('Dashboard url_path from ha_list_dashboards; omit or null for the default dashboard'),
        config: z
          .record(z.unknown())
          .describe('The COMPLETE dashboard config object (typically {"views": [...]}) — replaces everything'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ url_path, config }) => {
      try {
        const backup = await ensureBackup();
        const result = await wsCall('lovelace/config/save', {
          url_path: url_path ?? null,
          config,
        });
        return jsonResult({
          url_path: url_path ?? null,
          saved: true,
          result,
          ...backupFields(backup),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_reload',
    {
      description:
        `Reload a configuration domain so manual YAML edits take effect without restarting HA. Allowed domains: ${RELOAD_DOMAINS.join(', ')} ("core" reloads the core YAML config via homeassistant.reload_core_config). Run ha_check_config FIRST when reloading after YAML edits — reloading an invalid config can leave entities broken. This is the only service-call surface this server exposes. Triggers a safety backup if none was made in the last 6 hours.`,
      inputSchema: {
        domain: z.enum(RELOAD_DOMAINS).describe('Configuration domain to reload'),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ domain }) => {
      try {
        const backup = await ensureBackup();
        const result =
          domain === 'core'
            ? await haPost('/api/services/homeassistant/reload_core_config')
            : await haPost(`/api/services/${domain}/reload`);
        return jsonResult({ domain, reloaded: true, result, ...backupFields(backup) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'ha_create_backup',
    {
      description:
        'Trigger a Home Assistant backup now (backup.create). Fire-and-forget: returns immediately while HA creates the backup in the background; the backup lands on the HA storage volume. Use before risky multi-step changes. Mutating tools already auto-trigger a backup at most once per 6 hours, so this is only needed for an explicit, fresh backup.',
      annotations: { destructiveHint: false },
    },
    async () => {
      try {
        // The one write tool that does not call ensureBackup() first — it IS the backup.
        const result = await haPost('/api/services/backup/create');
        recordBackup();
        return jsonResult({
          backup_triggered: true,
          note: 'Backup started in the background; it will appear on the Home Assistant storage volume.',
          result,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
