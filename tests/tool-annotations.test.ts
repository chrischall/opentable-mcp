import { describe, it, expect } from 'vitest';
import { annotationProblems, listRegisteredTools } from '@chrischall/mcp-utils/test';
import type { OpenTableClient } from '../src/client.js';
import type { OpenTableTransport } from '../src/transport.js';
import { registerReservationTools } from '../src/tools/reservations.js';
import { registerUserTools } from '../src/tools/user.js';
import { registerFavoriteTools } from '../src/tools/favorites.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerRestaurantTools } from '../src/tools/restaurants.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';

/**
 * Fleet meta-test: every tool says whether it is a read, every write CHOOSES
 * its destructiveHint (the spec defaults it to true, so a forgotten one
 * publishes as destructive and nothing fails), no read claims to be
 * destructive, and every tool declares openWorldHint — all of them reach
 * opentable.com through the browser bridge. The rules live in
 * `@chrischall/mcp-utils/test`'s `annotationProblems`.
 *
 * Reads the REGISTERED tools/list rather than a hand-kept list, so a new tool
 * is covered the moment it is registered.
 */
const client = {} as OpenTableClient;
// A transport WITH a bridge, so the healthcheck registers too.
const transport = {
  runProbe: async () => undefined,
  bridgeStatus: () => undefined,
} as unknown as OpenTableTransport;

const registered = () =>
  listRegisteredTools((server) => {
    registerReservationTools(server, client);
    registerUserTools(server, client);
    registerFavoriteTools(server, client);
    registerSearchTools(server, client);
    registerRestaurantTools(server, client);
    registerHealthcheckTools(server, client, transport);
  });

describe('every tool declares its annotations', () => {
  it('registers the full surface (guards against a registrar being dropped here)', async () => {
    expect(await registered()).toHaveLength(15);
  });

  it('meets the fleet annotation rules', async () => {
    expect(annotationProblems(await registered())).toEqual([]);
  });

  it('marks every tool openWorld (all of them reach opentable.com)', async () => {
    const notOpen = (await registered()).filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name);
    expect(notOpen).toEqual([]);
  });

  it('holds the destructive set at book / modify / cancel', async () => {
    const destructive = (await registered())
      .filter((t) => t.annotations?.readOnlyHint === false && t.annotations?.destructiveHint === true)
      .map((t) => t.name)
      .sort();
    expect(destructive).toEqual(['opentable_book', 'opentable_cancel', 'opentable_modify']);
  });
});
