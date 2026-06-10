/**
 * Tool handler tests.
 *
 * The REST client (haGet/haPost/haDelete), the WebSocket client (wsCall), and
 * the backup gate (ensureBackup) are mocked so no network calls are made. Each
 * test exercises a tool's full request/response path through the real MCP
 * InMemoryTransport + Client.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// vi.mock is hoisted — runs before imports, so createMcpServer gets the mocks
vi.mock('../src/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client.js')>();
  return { ...actual, haGet: vi.fn(), haPost: vi.fn(), haDelete: vi.fn() };
});
vi.mock('../src/ws.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ws.js')>();
  return { ...actual, wsCall: vi.fn() };
});
vi.mock('../src/backup.js', () => ({
  ensureBackup: vi.fn(async () => ({
    backupTriggered: true,
    lastBackupAt: '2026-06-10T12:00:00.000Z',
  })),
  recordBackup: vi.fn(),
}));

import { haGet, haPost, haDelete, HaApiError } from '../src/client.js';
import { wsCall } from '../src/ws.js';
import { ensureBackup, recordBackup } from '../src/backup.js';
import { createMcpServer } from '../src/server.js';
import { STATES, STATE_WITH_BIG_ATTRIBUTE, AREAS, DEVICES, AUTOMATION_CONFIG } from './fixtures.js';

const mockHaGet = vi.mocked(haGet);
const mockHaPost = vi.mocked(haPost);
const mockHaDelete = vi.mocked(haDelete);
const mockWsCall = vi.mocked(wsCall);
const mockEnsureBackup = vi.mocked(ensureBackup);
const mockRecordBackup = vi.mocked(recordBackup);

// ── Helpers ───────────────────────────────────────────────────────────────────

async function createTestClient() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const { client, cleanup } = await createTestClient();
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await cleanup();
  }
}

function getText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  const first = content[0];
  if (!first || first.type !== 'text') throw new Error('Expected text content');
  return first.text as string;
}

function getJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse(getText(result)) as Record<string, unknown>;
}

beforeEach(() => {
  mockHaGet.mockReset();
  mockHaPost.mockReset();
  mockHaDelete.mockReset();
  mockWsCall.mockReset();
  mockEnsureBackup.mockClear();
  mockRecordBackup.mockClear();
});

// ── Tool surface ──────────────────────────────────────────────────────────────

describe('tool surface', () => {
  it('registers exactly the curated 32 tools', async () => {
    const { client, cleanup } = await createTestClient();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(
        [
          'ha_get_config',
          'ha_check_config',
          'ha_list_automations',
          'ha_get_automation_config',
          'ha_list_scripts',
          'ha_get_script_config',
          'ha_list_scenes',
          'ha_get_scene_config',
          'ha_list_helpers',
          'ha_list_areas',
          'ha_list_devices',
          'ha_list_entities',
          'ha_get_entity',
          'ha_list_integrations',
          'ha_get_error_log',
          'ha_get_states',
          'ha_render_template',
          'ha_list_dashboards',
          'ha_get_dashboard_config',
          'ha_upsert_automation',
          'ha_delete_automation',
          'ha_upsert_script',
          'ha_delete_script',
          'ha_upsert_scene',
          'ha_delete_scene',
          'ha_create_helper',
          'ha_update_helper',
          'ha_delete_helper',
          'ha_update_entity',
          'ha_set_dashboard_config',
          'ha_reload',
          'ha_create_backup',
        ].sort(),
      );
    } finally {
      await cleanup();
    }
  });

  it('does not expose a generic service-call or user-management tool', async () => {
    const { client, cleanup } = await createTestClient();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).not.toContain('ha_call_service');
      expect(names.some((n) => n.includes('user'))).toBe(false);
      expect(names.some((n) => n.includes('restart'))).toBe(false);
    } finally {
      await cleanup();
    }
  });
});

// ── REST tools ────────────────────────────────────────────────────────────────

describe('ha_list_automations (REST)', () => {
  it('filters states to automations and extracts the config id', async () => {
    mockHaGet.mockResolvedValueOnce(STATES);

    const data = getJson(await callTool('ha_list_automations'));

    expect(mockHaGet).toHaveBeenCalledWith('/api/states');
    expect(data.count).toBe(2);
    const automations = data.automations as Array<Record<string, unknown>>;
    expect(automations[0]).toEqual({
      entity_id: 'automation.morning_lights',
      id: '1718401521123',
      alias: 'Morning lights',
      state: 'on',
      last_triggered: '2026-06-10T06:00:00+00:00',
    });
    // YAML-managed automation has no id
    expect(automations[1].id).toBeNull();
  });

  it('does not trigger a backup for reads', async () => {
    mockHaGet.mockResolvedValueOnce(STATES);
    await callTool('ha_list_automations');
    expect(mockEnsureBackup).not.toHaveBeenCalled();
  });

  it('surfaces the HA status code and body on failure', async () => {
    mockHaGet.mockRejectedValueOnce(new HaApiError(401, '401: Unauthorized', 'GET', '/api/states'));

    const result = await callTool('ha_list_automations');

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain('HTTP 401');
    expect(getText(result)).toContain('401: Unauthorized');
  });
});

describe('ha_get_automation_config (REST)', () => {
  it('fetches the config for the given id', async () => {
    mockHaGet.mockResolvedValueOnce(AUTOMATION_CONFIG);

    const data = getJson(await callTool('ha_get_automation_config', { id: '1718401521123' }));

    expect(mockHaGet).toHaveBeenCalledWith('/api/config/automation/config/1718401521123');
    expect(data.alias).toBe('Morning lights');
  });
});

describe('ha_get_error_log (REST)', () => {
  it('tails the log to the requested number of lines', async () => {
    const log = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    mockHaGet.mockResolvedValueOnce(log);

    const text = getText(await callTool('ha_get_error_log', { lines: 5 }));

    expect(text.split('\n')).toEqual(['line 196', 'line 197', 'line 198', 'line 199', 'line 200']);
  });

  it('defaults to 100 lines', async () => {
    const log = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n');
    mockHaGet.mockResolvedValueOnce(log);

    const text = getText(await callTool('ha_get_error_log'));

    expect(text.split('\n')).toHaveLength(100);
    expect(text.split('\n')[0]).toBe('line 101');
  });
});

describe('ha_get_states (REST)', () => {
  it('returns a trimmed list filtered by domain', async () => {
    mockHaGet.mockResolvedValueOnce(STATES);

    const data = getJson(await callTool('ha_get_states', { domain: 'light' }));

    expect(data.count).toBe(1);
    const states = data.states as Array<Record<string, unknown>>;
    expect(states[0]).toEqual({
      entity_id: 'light.kitchen_ceiling',
      state: 'on',
      friendly_name: 'Kitchen ceiling',
      last_changed: '2026-06-10T07:15:00.000000+00:00',
    });
  });

  it('truncates oversized attributes on a single entity', async () => {
    mockHaGet.mockResolvedValueOnce(STATE_WITH_BIG_ATTRIBUTE);

    const data = getJson(await callTool('ha_get_states', { entity_id: 'sensor.weather_forecast' }));

    expect(mockHaGet).toHaveBeenCalledWith('/api/states/sensor.weather_forecast');
    const attributes = data.attributes as Record<string, unknown>;
    expect(attributes.friendly_name).toBe('Weather forecast');
    expect(String(attributes.forecast)).toMatch(/^\[truncated: \d+ chars\]$/);
  });
});

// ── WebSocket tools ───────────────────────────────────────────────────────────

describe('ha_list_areas (WS)', () => {
  it('lists areas via config/area_registry/list', async () => {
    mockWsCall.mockResolvedValueOnce(AREAS);

    const data = getJson(await callTool('ha_list_areas'));

    expect(mockWsCall).toHaveBeenCalledWith('config/area_registry/list');
    expect(data.count).toBe(2);
    const areas = data.areas as Array<Record<string, unknown>>;
    expect(areas[0]).toEqual({
      area_id: 'kitchen',
      name: 'Kitchen',
      floor_id: 'ground_floor',
      icon: 'mdi:fridge',
      aliases: [],
    });
  });

  it('surfaces WS errors as tool errors', async () => {
    mockWsCall.mockRejectedValueOnce(new Error('WebSocket auth rejected'));

    const result = await callTool('ha_list_areas');

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain('WebSocket auth rejected');
  });
});

describe('ha_list_devices (WS)', () => {
  it('trims device fields and filters by area_id', async () => {
    mockWsCall.mockResolvedValueOnce(DEVICES);

    const data = getJson(await callTool('ha_list_devices', { area_id: 'office' }));

    expect(mockWsCall).toHaveBeenCalledWith('config/device_registry/list');
    expect(data.count).toBe(1);
    const devices = data.devices as Array<Record<string, unknown>>;
    // name_by_user wins over name; extraneous fields are dropped
    expect(devices[0]).toEqual({
      id: 'dev-2',
      name: 'Office motion',
      manufacturer: 'Aqara',
      model: 'RTCGQ11LM',
      area_id: 'office',
    });
  });
});

// ── Write tools: backup gating + payload shape ────────────────────────────────

describe('ha_upsert_automation (write)', () => {
  it('calls ensureBackup, generates a timestamp id, and POSTs the config', async () => {
    mockHaPost.mockResolvedValueOnce({ result: 'ok' });
    const config = { alias: 'New automation', triggers: [], actions: [] };

    const data = getJson(await callTool('ha_upsert_automation', { config }));

    expect(mockEnsureBackup).toHaveBeenCalledTimes(1);
    expect(String(data.id)).toMatch(/^\d{13,}$/); // epoch-ms string, HA convention
    expect(data.created).toBe(true);
    expect(data.backup_triggered).toBe(true);
    expect(mockHaPost).toHaveBeenCalledWith(`/api/config/automation/config/${data.id}`, config);
  });

  it('uses the provided id when updating', async () => {
    mockHaPost.mockResolvedValueOnce({ result: 'ok' });
    const config = { alias: 'Morning lights', triggers: [], actions: [] };

    const data = getJson(
      await callTool('ha_upsert_automation', { id: '1718401521123', config }),
    );

    expect(data.id).toBe('1718401521123');
    expect(data.created).toBe(false);
    expect(mockHaPost).toHaveBeenCalledWith('/api/config/automation/config/1718401521123', config);
  });

  it('reports backup_triggered=false when the backup was skipped or failed', async () => {
    mockEnsureBackup.mockResolvedValueOnce({ backupTriggered: false, lastBackupAt: null });
    mockHaPost.mockResolvedValueOnce({ result: 'ok' });

    const data = getJson(
      await callTool('ha_upsert_automation', { config: { alias: 'x' } }),
    );

    expect(data.backup_triggered).toBe(false);
    // The mutation itself still went through
    expect(mockHaPost).toHaveBeenCalledTimes(1);
  });
});

describe('ha_delete_automation (write)', () => {
  it('calls ensureBackup then DELETEs by id', async () => {
    mockHaDelete.mockResolvedValueOnce({ result: 'ok' });

    const data = getJson(await callTool('ha_delete_automation', { id: '1718401521123' }));

    expect(mockEnsureBackup).toHaveBeenCalledTimes(1);
    expect(mockHaDelete).toHaveBeenCalledWith('/api/config/automation/config/1718401521123');
    expect(data.deleted).toBe(true);
  });
});

describe('ha_update_helper (write, WS)', () => {
  it('sends {domain}/update with the {domain}_id key', async () => {
    mockWsCall.mockResolvedValueOnce({ id: 'abc123', name: 'Vacation mode' });

    await callTool('ha_update_helper', {
      domain: 'input_boolean',
      helper_id: 'abc123',
      fields: { name: 'Vacation mode' },
    });

    expect(mockEnsureBackup).toHaveBeenCalledTimes(1);
    expect(mockWsCall).toHaveBeenCalledWith('input_boolean/update', {
      input_boolean_id: 'abc123',
      name: 'Vacation mode',
    });
  });
});

describe('ha_update_entity (write, WS)', () => {
  it('forwards only whitelisted fields', async () => {
    mockWsCall.mockResolvedValueOnce({ entity_entry: {} });

    await callTool('ha_update_entity', {
      entity_id: 'light.kitchen_ceiling',
      name: 'Kitchen main light',
      area_id: 'kitchen',
    });

    expect(mockWsCall).toHaveBeenCalledWith('config/entity_registry/update', {
      entity_id: 'light.kitchen_ceiling',
      name: 'Kitchen main light',
      area_id: 'kitchen',
    });
  });

  it('never forwards non-whitelisted registry fields', async () => {
    mockWsCall.mockResolvedValueOnce({ entity_entry: {} });

    await callTool('ha_update_entity', {
      entity_id: 'light.kitchen_ceiling',
      name: 'Renamed',
      // Not in the schema — must never reach HA even if the SDK lets it through
      device_id: 'sneaky-device-move',
      options: { hacked: true },
    });

    const payload = mockWsCall.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload).toBeDefined();
    expect(payload.device_id).toBeUndefined();
    expect(payload.options).toBeUndefined();
    expect(payload.name).toBe('Renamed');
  });

  it('rejects a disabled_by value other than "user" or null', async () => {
    const result = await callTool('ha_update_entity', {
      entity_id: 'light.kitchen_ceiling',
      disabled_by: 'integration',
    });

    expect(result.isError).toBe(true);
    expect(mockWsCall).not.toHaveBeenCalled();
  });

  it('errors when no updatable fields are provided', async () => {
    const result = await callTool('ha_update_entity', { entity_id: 'light.kitchen_ceiling' });

    expect(result.isError).toBe(true);
    expect(getText(result)).toContain('No updatable fields');
    expect(mockWsCall).not.toHaveBeenCalled();
  });
});

describe('ha_reload (write)', () => {
  it('POSTs to the domain reload service', async () => {
    mockHaPost.mockResolvedValueOnce([]);

    await callTool('ha_reload', { domain: 'automation' });

    expect(mockEnsureBackup).toHaveBeenCalledTimes(1);
    expect(mockHaPost).toHaveBeenCalledWith('/api/services/automation/reload');
  });

  it('special-cases core to homeassistant.reload_core_config', async () => {
    mockHaPost.mockResolvedValueOnce([]);

    await callTool('ha_reload', { domain: 'core' });

    expect(mockHaPost).toHaveBeenCalledWith('/api/services/homeassistant/reload_core_config');
  });

  it('rejects domains outside the enum', async () => {
    const result = await callTool('ha_reload', { domain: 'homeassistant' });

    expect(result.isError).toBe(true);
    expect(mockHaPost).not.toHaveBeenCalled();
  });
});

describe('ha_create_backup (write)', () => {
  it('fires backup.create, records it, and skips the ensureBackup pre-step', async () => {
    mockHaPost.mockResolvedValueOnce([]);

    const data = getJson(await callTool('ha_create_backup'));

    expect(mockHaPost).toHaveBeenCalledWith('/api/services/backup/create');
    expect(mockEnsureBackup).not.toHaveBeenCalled();
    expect(mockRecordBackup).toHaveBeenCalledTimes(1);
    expect(data.backup_triggered).toBe(true);
  });
});
