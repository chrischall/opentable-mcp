#!/usr/bin/env node
// opentable-mcp entrypoint.
//
// Boot sequence:
//   1. Pick a transport based on $OT_BRIDGE (default: 'websocket').
//      - websocket: wrap @fetchproxy/server's FetchproxyServer (listening
//        on 127.0.0.1:$OT_WS_PORT, else $FETCHPROXY_WS_PORT, else 37149).
//        The shared ContextMint Bridge
//        extension — installed separately, not in this repo — connects
//        here. See https://github.com/nullnet-app/contextmint-bridge.
//      - mcp-chrome: open an MCP-over-HTTP connection to hangwin/mcp-chrome
//        at http://127.0.0.1:12306/mcp. Requires mcp-chrome's
//        `chrome_network_request` tool to support tabUrl pinning (PR
//        hangwin/mcp-chrome#348). Pre-PR versions are active-tab-only and
//        will misbehave for cross-origin fetches.
//   2. OpenTableClient.start() — brings the chosen transport up.
//   3. Register tool handlers against the MCP server.
//   4. Connect the MCP server to stdio for the host client.
//
// The transport outlives the MCP session. On SIGINT/SIGTERM we close it
// so ports/connections don't leak between client restarts.
import { runMcp, readEnvVar, readPortEnv } from '@chrischall/mcp-utils';
import { FETCHPROXY_DEFAULT_PORT } from '@chrischall/mcp-utils/fetchproxy';
import { OpenTableClient } from './client.js';
import { McpChromeTransport } from './transport-mcp-chrome.js';
import { FetchproxyTransport } from './transport-fetchproxy.js';
import { registerReservationTools } from './tools/reservations.js';
import { registerUserTools } from './tools/user.js';
import { registerHealthcheckTools } from './tools/healthcheck.js';
import { registerFavoriteTools } from './tools/favorites.js';
import { registerSearchTools } from './tools/search.js';
import { registerRestaurantTools } from './tools/restaurants.js';

const VERSION = '1.4.1'; // x-release-please-version

type BridgeKind = 'websocket' | 'mcp-chrome';

const bridgeKindRaw = (readEnvVar('OT_BRIDGE') ?? 'websocket').toLowerCase();
const bridgeKind: BridgeKind =
  bridgeKindRaw === 'mcp-chrome' ? 'mcp-chrome' : 'websocket';

const mcpChromeUrl = readEnvVar('OT_MCP_CHROME_URL');
// Unset → undefined, so @fetchproxy/server applies FETCHPROXY_WS_PORT ?? 37149.
const wsPort = readPortEnv('OT_WS_PORT');

const transport =
  bridgeKind === 'mcp-chrome'
    ? new McpChromeTransport({ url: mcpChromeUrl })
    : new FetchproxyTransport({
        port: wsPort,
        version: VERSION,
      });

// Build + start the client BEFORE the server so the deferred-config-error
// pattern holds: tools/list always succeeds and the first tool call surfaces
// any auth/bridge error. runMcp() then registers tools, prints the banner,
// wires SIGINT/SIGTERM → client.close(), and connects stdio.
const client = new OpenTableClient({ transport });
await client.start();

const banner =
  bridgeKind === 'mcp-chrome'
    ? `[opentable-mcp] v${VERSION} — bridging via hangwin/mcp-chrome at ` +
      (mcpChromeUrl ?? 'http://127.0.0.1:12306/mcp') +
      '. Requires mcp-chrome ≥ the release containing PR #348 (tabUrl support).'
    : `[opentable-mcp] v${VERSION} — WebSocket bridge via @fetchproxy/server on 127.0.0.1:` +
      `${wsPort ?? readPortEnv('FETCHPROXY_WS_PORT') ?? FETCHPROXY_DEFAULT_PORT}. ` +
      'Install the ContextMint Bridge extension (see https://github.com/nullnet-app/contextmint-bridge/releases) ' +
      'and sign in at opentable.com. ' +
      '(To use hangwin/mcp-chrome as the bridge instead, set OT_BRIDGE=mcp-chrome.)';

await runMcp({
  name: 'opentable-mcp',
  version: VERSION,
  banner,
  deps: client,
  tools: [
    registerReservationTools,
    registerUserTools,
    registerFavoriteTools,
    registerSearchTools,
    registerRestaurantTools,
    (server) => registerHealthcheckTools(server, client, transport),
  ],
  shutdown: { onSignal: () => client.close() },
});
