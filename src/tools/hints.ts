/**
 * Context-group hints, published on each tool as `_meta.mint` (mcp-host's
 * `mintHintSchema`, spec 2026-11-03 D4). The contract — intents, hint shape,
 * key order — lives in `@chrischall/mcp-utils/mint`; this file only binds it to
 * OpenTable's group.
 *
 * No tool here declares a `subject`: the account is one diner, so there is no
 * listable set of people or places to fan an ask out over.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for an OpenTable tool: every tool here is in the `food` domain. */
export const foodMeta = mintMeta('food');

/** What people call a restaurant booking. */
export const RESERVATION_ALIASES = ['dinner', 'reservations', 'restaurant', 'table', 'eating out', 'dinner plans'];
