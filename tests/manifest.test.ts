import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  listRegisteredTools,
} from '@chrischall/mcp-utils/test';
import type { OpenTableClient } from '../src/client.js';
import type { OpenTableTransport } from '../src/transport.js';
import { registerReservationTools } from '../src/tools/reservations.js';
import { registerUserTools } from '../src/tools/user.js';
import { registerFavoriteTools } from '../src/tools/favorites.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerRestaurantTools } from '../src/tools/restaurants.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';

const root = join(import.meta.dirname, '..');
const readJson = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));

const served = () => {
  const client = {} as OpenTableClient;
  const transport = { runProbe: async () => undefined, bridgeStatus: () => undefined } as unknown as OpenTableTransport;
  return listRegisteredTools((server) => {
    registerReservationTools(server, client);
    registerUserTools(server, client);
    registerFavoriteTools(server, client);
    registerSearchTools(server, client);
    registerRestaurantTools(server, client);
    registerHealthcheckTools(server, client, transport);
  });
};

// The env keys the server declares: the three OT_* knobs (src/index.ts) plus
// the two @fetchproxy/server reads we never override (host, identityDir).
// FETCHPROXY_WS_PORT is honoured too (when OT_WS_PORT is unset), but it is the
// fleet-wide override rather than this server's knob, so it is not declared.
const ENV_KEYS = ['FETCHPROXY_IDENTITY_DIR', 'FETCHPROXY_WS_HOST', 'OT_BRIDGE', 'OT_MCP_CHROME_URL', 'OT_WS_PORT'];

describe('packaging (fleet contract: package.json, manifest.json, server.json, plugin, .mcp.json)', () => {
  it('passes checkPackaging', () => {
    expect(checkPackaging({ root })).toEqual([]);
  });

  it('manifest tools[] is exactly the served roster', async () => {
    expect(checkManifestRoster({ root, registered: await served() })).toEqual([]);
  });

  it('every version-bearing file is registered with release-please', () => {
    expect(checkReleaseFiles({ root, versionFiles: ['src/index.ts'] })).toEqual([]);
  });
});

describe('declared env keys', () => {
  it('manifest declares every declared env key, all optional', () => {
    const manifest = readJson('manifest.json');
    expect(Object.keys(manifest.server.mcp_config.env).sort()).toEqual(ENV_KEYS);
    for (const [k, v] of Object.entries(manifest.user_config as Record<string, { required: boolean }>)) {
      expect(v.required, k).toBe(false);
    }
  });

  it('server.json declares every declared env key, all optional', () => {
    const server = readJson('server.json');
    const vars = server.packages[0].environmentVariables as { name: string; isRequired: boolean }[];
    expect(vars.map((v) => v.name).sort()).toEqual(ENV_KEYS);
    expect(vars.every((v) => v.isRequired === false)).toBe(true);
  });
});
