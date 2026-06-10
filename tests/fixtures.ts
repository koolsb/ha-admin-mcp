// Realistic Home Assistant API response fixtures for use across test files.

/** GET /api/states — a small mixed install */
export const STATES = [
  {
    entity_id: 'automation.morning_lights',
    state: 'on',
    last_changed: '2026-06-10T06:00:00.000000+00:00',
    last_updated: '2026-06-10T06:00:00.000000+00:00',
    attributes: {
      id: '1718401521123',
      friendly_name: 'Morning lights',
      last_triggered: '2026-06-10T06:00:00+00:00',
      mode: 'single',
    },
  },
  {
    entity_id: 'automation.yaml_managed',
    state: 'off',
    last_changed: '2026-06-09T00:00:00.000000+00:00',
    last_updated: '2026-06-09T00:00:00.000000+00:00',
    // YAML automations have no attributes.id — not editable via the config API
    attributes: {
      friendly_name: 'YAML managed automation',
      last_triggered: null,
      mode: 'single',
    },
  },
  {
    entity_id: 'script.goodnight',
    state: 'off',
    last_changed: '2026-06-09T22:00:00.000000+00:00',
    last_updated: '2026-06-09T22:00:00.000000+00:00',
    attributes: {
      friendly_name: 'Goodnight',
      last_triggered: '2026-06-09T22:00:00+00:00',
      mode: 'single',
    },
  },
  {
    entity_id: 'scene.movie_time',
    state: '2026-06-08T20:00:00.000000+00:00',
    last_changed: '2026-06-08T20:00:00.000000+00:00',
    last_updated: '2026-06-08T20:00:00.000000+00:00',
    attributes: {
      id: '1690000000000',
      friendly_name: 'Movie time',
    },
  },
  {
    entity_id: 'light.kitchen_ceiling',
    state: 'on',
    last_changed: '2026-06-10T07:15:00.000000+00:00',
    last_updated: '2026-06-10T07:15:00.000000+00:00',
    attributes: {
      friendly_name: 'Kitchen ceiling',
      brightness: 254,
    },
  },
];

/** GET /api/states/sensor.weather_forecast — entity with one oversized attribute */
export const STATE_WITH_BIG_ATTRIBUTE = {
  entity_id: 'sensor.weather_forecast',
  state: 'sunny',
  last_changed: '2026-06-10T07:00:00.000000+00:00',
  last_updated: '2026-06-10T07:00:00.000000+00:00',
  attributes: {
    friendly_name: 'Weather forecast',
    forecast: Array.from({ length: 48 }, (_, i) => ({
      datetime: `2026-06-10T${String(i % 24).padStart(2, '0')}:00:00+00:00`,
      condition: 'sunny',
      temperature: 21.5,
      humidity: 40,
    })),
  },
};

/** WS config/area_registry/list */
export const AREAS = [
  {
    area_id: 'kitchen',
    name: 'Kitchen',
    floor_id: 'ground_floor',
    icon: 'mdi:fridge',
    aliases: [],
    picture: null,
    labels: [],
    created_at: 0,
    modified_at: 0,
  },
  {
    area_id: 'office',
    name: 'Office',
    floor_id: null,
    icon: null,
    aliases: ['study'],
    picture: null,
    labels: [],
    created_at: 0,
    modified_at: 0,
  },
];

/** WS config/device_registry/list */
export const DEVICES = [
  {
    id: 'dev-1',
    name: 'Hue Bridge',
    name_by_user: null,
    manufacturer: 'Signify',
    model: 'BSB002',
    area_id: 'kitchen',
    config_entries: ['entry-1'],
    sw_version: '1.60',
  },
  {
    id: 'dev-2',
    name: 'Motion Sensor',
    name_by_user: 'Office motion',
    manufacturer: 'Aqara',
    model: 'RTCGQ11LM',
    area_id: 'office',
    config_entries: ['entry-2'],
    sw_version: null,
  },
];

/** GET /api/config/automation/config/{id} */
export const AUTOMATION_CONFIG = {
  id: '1718401521123',
  alias: 'Morning lights',
  description: '',
  triggers: [{ trigger: 'time', at: '06:00:00' }],
  conditions: [],
  actions: [{ action: 'light.turn_on', target: { entity_id: 'light.kitchen_ceiling' } }],
  mode: 'single',
};
