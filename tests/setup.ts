// Set env vars before any src/ module is loaded so BASE_URL and the WS client
// are computed with non-empty values in every test file.
process.env.HASS_URL = 'http://homeassistant.test:8123';
process.env.HASS_TOKEN = 'test-hass-token';
// Skip the post-backup settle delay in tests.
process.env.BACKUP_SETTLE_MS = '0';
