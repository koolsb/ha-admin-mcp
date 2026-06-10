import { createApp } from './app.js';
import { BASE_URL } from './client.js';

// Validate required env vars before starting
if (!process.env.HASS_URL) {
  console.error(
    'ERROR: HASS_URL environment variable is required (base URL of your Home Assistant instance, e.g. http://homeassistant.local:8123)',
  );
  process.exit(1);
}
if (!process.env.HASS_TOKEN) {
  console.error(
    'ERROR: HASS_TOKEN environment variable is required (long-lived access token for an admin user)',
  );
  process.exit(1);
}

const PORT = parseInt(process.env.PORT ?? '3000', 10);
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;

const app = createApp({ authToken: AUTH_TOKEN });

app.listen(PORT, () => {
  console.log(`ha-admin-mcp server listening on port ${PORT}`);
  console.log(`Connected to Home Assistant at: ${BASE_URL}`);
  console.log(`Inbound auth: ${AUTH_TOKEN ? 'bearer token required on /mcp' : 'DISABLED (set MCP_AUTH_TOKEN to enable)'}`);
  console.log('Endpoints:');
  console.log(`  POST http://localhost:${PORT}/mcp    — MCP JSON-RPC`);
  console.log(`  GET  http://localhost:${PORT}/health — Health check (no auth)`);
});
