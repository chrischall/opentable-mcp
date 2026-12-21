// Reservation tools: list, find-slots, book (two-step lock + make), cancel.
//
// All the GraphQL tools here use Apollo persisted queries — instead of
// sending the full query text, we reference a sha256Hash pre-registered
// on OpenTable's CDN. The hashes are pinned below; if OpenTable
// redeploys we'll see `PersistedQueryNotFound` and need to re-capture
// them via the extension's XHR logger.
//
// Book flow — the same two calls the page makes when the diner clicks
// "Complete reservation" on /booking/details (confirmed 2026-09-02 from the
// tab's Apollo mutationStore + a captured make-reservation body):
//   1. BookDetailsStandardSlotLock — locks the slot for ~90s, returns slotLockId.
//   2. /dapi/booking/make-reservation — consumes slotLockId + user PII + slot tokens.
// Cancel is a single mutation keyed on (restaurantId, confirmationNumber, securityToken).
//
// Every write needs the x-csrf-token header, which the ContextMint Bridge extension
// injects from the relay tab's window.__CSRF_TOKEN__. Which tab relays a
// write is decided in transport-fetchproxy.ts (WRITE_RELAY_TAB_PREFIXES);
// nothing here needs to know.
//
// User PII (name/email/phone) is read from the dining-dashboard SSR
// on every book call — cheaper than a dedicated profile endpoint, and
// the data we need is always there for authenticated users.
import { z } from 'zod';
import {
  PositiveInt,
  confirmTokenParam,
  minifiedResult,
  confirmWrite,
  briefLine,
  messageOf,
  BRIEF_MAX,
  NO_DATE,
} from '@chrischall/mcp-utils';
import { briefKit, NOTE, viewArg, viewResponse } from '../view.js';
import { foodMeta, RESERVATION_ALIASES } from './hints.js';
import type { McpServer } from '@modelcontextprotocol/server';
import { type OpenTableClient, AVAILABILITY_GRAPHQL_OP_NAME } from '../client.js';
import { parseDiningDashboard, type FormattedReservation } from '../parse-dining-dashboard.js';
import { parseRestaurant } from '../parse-restaurant.js';
import { parseAvailabilityResponse } from '../parse-slots.js';
import { parseMobilePhone, parseUserProfile } from '../parse-user-profile.js';
import {
  parseBookingDetailsState,
  sameDayConflicts,
  resolveDiningAreaId,
  type BookingDetailsSummary,
  type SlotPoints,
} from '../parse-booking-details-state.js';
import { extractInitialState } from '../initial-state.js';
import { opentableUrl, restaurantCandidatePaths, restaurantProfilePath } from '../urls.js';
import {
  encodeBookingToken,
  decodeBookingToken,
  type BookingTokenDisplay,
  type BookingTokenPayload,
} from '../booking-token.js';
import {
  lockSlot,
  makeReservation,
  outcomeUnknownError,
  expiryMmYy,
  CC_PROVIDER,
  type BookProfile,
} from './booking-flow.js';

const DINING_DASHBOARD_PATH = '/user/dining-dashboard';

/**
 * OpenTable shards its reservation data by "database region". North-American
 * venues live in the `'NA'` shard; UK/EU/APAC restaurants live in other
 * shards. Slot-lock, availability, and cancel mutations all carry a
 * `databaseRegion` field and route to the wrong shard (or fail opaquely)
 * when it's wrong.
 *
 * We don't yet derive the region from restaurant data: the booking flow
 * works purely from `restaurant_id` + slot tokens and never fetches the
 * restaurant detail page, and neither the `RestaurantsAvailability`
 * response nor the `/booking/details` SSR state surfaces OpenTable's
 * `databaseRegion` enum (the restaurant SSR carries a postal `country`,
 * not the shard id). So the tools take it as an optional input defaulting
 * to `'NA'`. Callers booking/cancelling at a non-NA restaurant pass the
 * venue's region explicitly. See the `database_region` param docs.
 */
const DEFAULT_DATABASE_REGION = 'NA';

/** Optional `database_region` input shared by the region-keyed tools
 *  (find_slots / book_preview / book / modify_preview / modify / cancel). */
const DatabaseRegion = z
  .string()
  .optional()
  .describe(
    "OpenTable's sharded-database region for the restaurant. Defaults to 'NA' (North America). Pass the venue's region (e.g. for UK/EU/APAC restaurants) when booking or cancelling outside North America — slot-lock, availability, and cancel route to the wrong database shard, or fail opaquely, when this is wrong. LIMITATION: not auto-derived from restaurant data (OpenTable's availability/booking responses don't surface the shard id), so non-NA bookings must set it explicitly."
  );

/** `date` input shared by the slot/booking tools: a strict calendar date.
 *  Free text ("May 1") used to flow straight into the /booking/details URL
 *  and the slot-lock body. */
const ReservationDate = (description = 'YYYY-MM-DD') =>
  z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'date must be YYYY-MM-DD')
    .describe(description);

/**
 * One brief line: `<restaurant>, party of <n> — <date>T<time> | no date — <status>`.
 *
 * The shared contract (`briefLine`, `@chrischall/mcp-utils`) does the cutting
 * and escaping: the line is cut to ≤ {@link BRIEF_MAX} chars as a WHOLE,
 * title first — the restaurant name shortens until the line fits, and if the
 * status alone would still overflow once the name is at its floor, the status
 * is cut as well; a name that starts with `-- ` or `\` carries one leading
 * `\`, so a restaurant can never pass its listing off as a note line.
 *
 * `, party of <n>` is this server's own text, so it is kept whole: the line
 * is built with the party's length reserved, then the party goes in right
 * after the (possibly cut) name. The date slot carries the time when the
 * dashboard has one.
 */
export function briefReservationLine(r: FormattedReservation): string {
  const when = r.date ? (r.time ? `${r.date}T${r.time}` : r.date) : NO_DATE;
  const party = `, party of ${r.party_size}`;
  const line = briefLine(
    { title: r.restaurant_name, date: when, status: r.status ? r.status.toLowerCase() : 'unknown' },
    { max: BRIEF_MAX - party.length },
  );
  const at = line.lastIndexOf(` — ${when} — `);
  return `${line.slice(0, at)}${party}${line.slice(at)}`;
}

/** `time` input shared by the slot/booking tools: 24h HH:MM. A free-text
 *  time like "7pm" used to parse as NaN in parse-slots and silently anchor
 *  every slot at midnight. */
const ReservationTime = (description: string) =>
  z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be 24-hour HH:MM (e.g. 19:30)')
    .describe(description);

/** Thrown by the previews when a CC-required slot has no card that can
 *  hold it — none saved, or every saved card expired or inactive. */
const NO_USABLE_CARD_ERROR =
  'No default payment method on your OpenTable account that can hold this reservation (expired or inactive saved cards are skipped). Add or update one at https://www.opentable.com/account/payment-methods and try again.';

/**
 * URL for the SSR /booking/details page. OpenTable shows this page right
 * before the user clicks "Complete Reservation" and it ships the
 * cancellation policy + saved cards + CC-required flag in its
 * __INITIAL_STATE__. See parse-booking-details-state.ts for what we
 * pull out.
 *
 * For Experience-mandatory slots, pass `experience_id` to add the
 * `experienceIds`, `selectedExperience`, `tableCategory`, and
 * `st=Experience` query params — these are what the seating-options
 * and specials intermediate pages would otherwise append for us when
 * the user clicks through them in the browser.
 */
function bookingDetailsPath(input: {
  restaurant_id: number;
  date: string;
  time: string;
  party_size: number;
  slot_hash: string;
  reservation_token: string;
  /** Optional. When omitted, the diningAreaId query param is left off the
   *  URL — OpenTable still returns the page's full diningAreasBySeating
   *  list, which the caller resolves a concrete id from. */
  dining_area_id?: number;
  experience_id?: number;
  /** When set together with `security_token`, marks this URL as a modify
   *  of an existing reservation. OpenTable's /booking/details SSR loads
   *  the modify state (existing CC hold, current slot details, the
   *  modifyReservation block) when both are in the query string + isModify=true.
   *  Required by opentable_modify_preview. */
  confirmation_number?: number;
  /** Required together with `confirmation_number` for the modify flow. */
  security_token?: string;
}): string {
  const params = new URLSearchParams({
    rid: String(input.restaurant_id),
    datetime: `${input.date}T${input.time}`,
    covers: String(input.party_size),
    partySize: String(input.party_size),
    seating: 'default',
    slotHash: input.slot_hash,
    slotAvailabilityToken: input.reservation_token,
  });
  if (typeof input.dining_area_id === 'number') {
    params.set('diningAreaId', String(input.dining_area_id));
  }
  if (typeof input.experience_id === 'number') {
    params.set('experienceIds', String(input.experience_id));
    params.set('selectedExperience', String(input.experience_id));
    params.set('tableCategory', 'default');
    params.set('st', 'Experience');
    params.set('isMandatory', 'true');
  }
  if (typeof input.confirmation_number === 'number' && typeof input.security_token === 'string') {
    params.set('confirmationNumber', String(input.confirmation_number));
    params.set('securityToken', input.security_token);
    params.set('isModify', 'true');
  }
  return `/booking/details?${params.toString()}`;
}

// Apollo persisted-query hashes captured from opentable.com.
// If OpenTable re-deploys and invalidates these, the server returns
// `PersistedQueryNotFound` and we'll need to re-capture them. The
// fastest re-capture path: on a /booking/details page in the bridged
// Chrome tab, run
//   window.__APOLLO_CLIENT__.queryManager.mutationStore['1'].mutation.documentId
// after the page's slot-lock has fired. Apollo's `documentId` IS the
// persisted-query sha256Hash. Same trick works for query documents via
// `queryManager.queries` (a Map iterated with .forEach).
//
// RestaurantsAvailability has NO hash here — find_slots routes through
// fetchproxy's `graphql` capability (client.graphqlQuery), which resolves
// the live DocumentNode the tab's own Apollo client already observed for
// the declared operationName. See transport-fetchproxy.ts.
const BOOK_SLOT_LOCK_HASH =
  '1100bf68905fd7cb1d4fd0f4504a4954aa28ec45fb22913fa977af8b06fd97fa';
// Captured 2026-05-21 from a live Pasqual's Experience slot-lock via the
// __APOLLO_CLIENT__.queryManager.mutationStore inspection technique above.
const BOOK_EXPERIENCE_SLOT_LOCK_HASH =
  '363af9e3bd17efa82ad71c5808c5272603b5f1abe13b535d3beed1e6258ce504';
const CANCEL_RESERVATION_HASH =
  '4ee53a006030f602bdeb1d751fa90ddc4240d9e17d015fb7976f8efcb80a026e';

const SLOT_LOCK_PATH = '/dapi/fe/gql?optype=mutation&opname=BookDetailsStandardSlotLock';
const EXPERIENCE_SLOT_LOCK_PATH =
  '/dapi/fe/gql?optype=mutation&opname=BookDetailsExperienceSlotLock';
const MAKE_RESERVATION_PATH = '/dapi/booking/make-reservation';
const CANCEL_RESERVATION_PATH = '/dapi/fe/gql?optype=mutation&opname=CancelReservation';

/** Endpoint paths + persisted-query hashes the slot-lock helper consumes.
 *  Bundled here (rather than in booking-flow.ts) so the inline
 *  re-capture instructions on the hash constants stay co-located with
 *  the constants themselves. */
const SLOT_LOCK_ENDPOINTS = {
  standardPath: SLOT_LOCK_PATH,
  experiencePath: EXPERIENCE_SLOT_LOCK_PATH,
  standardHash: BOOK_SLOT_LOCK_HASH,
  experienceHash: BOOK_EXPERIENCE_SLOT_LOCK_HASH,
} as const;

/** Build a human-readable error when OpenTable would reject the booking
 *  as a same-day conflict. Called pre-flight from book/book_preview
 *  whenever the /booking/details page reports overlapping reservations
 *  — avoids the opaque HTTP 409 that the server would otherwise return
 *  from make-reservation. */
function sameDayConflictError(
  conflicts: ReturnType<typeof sameDayConflicts>,
  date: string
): Error {
  const lines = conflicts.map((c) => {
    const time = c.date_time.length >= 16 ? c.date_time.slice(11, 16) : '?';
    const party = c.party_size ? ` party ${c.party_size}` : '';
    return `  • ${time} at ${c.restaurant_name} (confirmation ${c.confirmation_number}${party})`;
  });
  return new Error(
    `OpenTable won't let you book two reservations on the same day. You already have ${conflicts.length === 1 ? 'one reservation' : `${conflicts.length} reservations`} on ${date}:\n${lines.join('\n')}\n` +
      'Cancel or modify the existing reservation first (opentable_cancel), then retry.'
  );
}

/**
 * Resolve the `dining_area_id` to book with: the caller's explicit value if
 * given, otherwise the default dining area parsed from the /booking/details
 * page. This is what decouples booking from `opentable_get_restaurant` — the
 * numeric id isn't in find_slots' availability response, only on the
 * booking-details page (which book/book_preview already fetch). Throws an
 * actionable error when neither source yields one.
 */
function requireDiningAreaId(
  explicit: number | undefined,
  summary: BookingDetailsSummary
): number {
  if (typeof explicit === 'number') return explicit;
  const resolved = resolveDiningAreaId(summary.dining_areas);
  if (resolved === null) {
    throw new Error(
      "Couldn't determine a dining area for this slot from OpenTable's booking page. " +
        'Pass dining_area_id explicitly and retry.'
    );
  }
  return resolved;
}

/**
 * `variables` for the RestaurantsAvailability query — the restaurant page's
 * own variable set (captured from its Apollo link 2026-09-02), minus the
 * page-specific `attributionToken` / `correlationId`.
 *
 * `restaurantAvailabilityTokens` is deliberately EMPTY. The page sends `[]`
 * on a fresh search; the old hardcoded `{"v":2,"m":1,…}` entry made
 * OpenTable mint slot tokens of a different shape (`{"m":1,"c":4}` vs the
 * page's `{"m":0,"c":6}`), so the token we handed to book/modify was never
 * the one the page would have used. With `[]` the returned
 * slotAvailabilityToken matches the page's byte for byte (verified live).
 *
 * Exported so the live probes (`scripts/probe-find-slots-raw.ts`,
 * `scripts/probe-experience-slot-lock-hash.ts`) send the same variables as
 * the tool instead of a drifting copy.
 */
/** Most restaurants one opentable_find_slots_many call will ask about. */
export const FIND_SLOTS_MANY_MAX = 20;

export function buildAvailabilityVariables(input: {
  restaurant_ids: number[];
  date: string;
  time: string;
  party_size: number;
  database_region: string;
}): Record<string, unknown> {
  return {
    onlyPop: false,
    forwardDays: 0,
    requireTimes: false,
    requireTypes: ['Standard', 'Experience'],
    privilegedAccess: [
      'UberOneDiningProgram',
      'VisaDiningProgram',
      'VisaEventsProgram',
      'ChaseDiningProgram',
      'VIP',
    ],
    includeAvailableSpaces: false,
    restaurantIds: input.restaurant_ids,
    date: input.date,
    time: input.time,
    partySize: input.party_size,
    databaseRegion: input.database_region,
    restaurantAvailabilityTokens: [],
    loyaltyRedemptionTiers: [],
    forwardMinutes: 325,
    backwardMinutes: 1110,
  };
}

export function registerReservationTools(
  server: McpServer,
  client: OpenTableClient
): void {
  server.registerTool(
    'opentable_list_reservations',
    {
      description:
        'List the authenticated user\'s OpenTable reservations. Defaults to upcoming; pass scope="past" or scope="all" to broaden. Each entry includes the security_token needed to cancel or modify.',
      annotations: { readOnlyHint: true, openWorldHint: true },
      _meta: foodMeta('whats-on', {
        canonical: true,
        when: { start: 'start_date', end: 'end_date' },
        aliases: RESERVATION_ALIASES,
      }),
      inputSchema: z.object({
        view: briefKit.viewArg(
          `${NOTE} Here a brief line's title is "<restaurant>, party of <n>" and its date carries the time ` +
            '("<date>T<time>") when the reservation has one.',
        ),
        scope: z.enum(['upcoming', 'past', 'all']).optional(),
        start_date: ReservationDate('YYYY-MM-DD; only reservations on or after this date (inclusive)').optional(),
        end_date: ReservationDate('YYYY-MM-DD; only reservations on or before this date (inclusive)').optional(),
      }),
    },
    async ({ scope, view, start_date, end_date }) => {
      const html = await client.fetchHtml(DINING_DASHBOARD_PATH);
      const reservations = parseDiningDashboard(html, scope ?? 'upcoming').filter(
        (r) => (!start_date || r.date >= start_date) && (!end_date || (r.date !== '' && r.date <= end_date))
      );
      if (briefKit.isBrief(view)) return briefKit.briefResult(reservations.map(briefReservationLine));
      return viewResponse(view, reservations);
    }
  );

  server.registerTool(
    'opentable_find_slots',
    {
      _meta: foodMeta('lookup', { aliases: ['table', 'availability', 'open tables'] }),
      description:
        "List available reservation slots at a specific OpenTable restaurant for a date + party size. Returns each slot's reservation_token (use it with opentable_book — tokens expire quickly, book promptly). Slots may be attributes=['default'|'bar'|'highTop'|'outdoor'] and type=Standard|Experience|POP. You can pass a slot's reservation_token + slot_hash straight to opentable_book without a separate opentable_get_restaurant call — book auto-resolves the dining area. (OpenTable's availability response carries only the seating category, not the numeric dining-area id, so that id is resolved at book time from the booking-details page.) If this errors with \"operation ... not yet observed on this tab\", open any OpenTable restaurant page in your browser once (the graphql bridge needs to see the page's own availability query fire first), then retry.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z.object({
        view: viewArg(),
        restaurant_id: PositiveInt,
        date: ReservationDate('YYYY-MM-DD'),
        time: ReservationTime('HH:MM (24h) — anchor time; slots come back relative to this'),
        party_size: PositiveInt,
        database_region: DatabaseRegion,
      }),
    },
    async ({ restaurant_id, date, time, party_size, database_region, view }) => {
      // Routes through fetchproxy's `graphql` capability instead of a raw
      // fetch — OpenTable's Akamai rejects the isolated-world fetch() path
      // for this endpoint at the edge. See transport-fetchproxy.ts.
      const data = await client.graphqlQuery(
        AVAILABILITY_GRAPHQL_OP_NAME,
        buildAvailabilityVariables({
          restaurant_ids: [restaurant_id],
          date,
          time,
          party_size,
          database_region: database_region ?? DEFAULT_DATABASE_REGION,
        })
      );
      let slots: ReturnType<typeof parseAvailabilityResponse>;
      try {
        slots = parseAvailabilityResponse({ data }, date, time, party_size);
      } catch (error) {
        client.recordCapability?.('availability', 'failed', 'parse_error');
        throw error;
      }
      client.recordCapability?.('availability', 'passed');
      return viewResponse(view, slots);
    }
  );

  server.registerTool(
    'opentable_find_slots_many',
    {
      _meta: foodMeta('lookup', { aliases: ['tables', 'availability across restaurants', 'open tables'] }),
      description:
        `Check availability at up to ${FIND_SLOTS_MANY_MAX} OpenTable restaurants in ONE RestaurantsAvailability query (the same query OpenTable's own search results page sends for many restaurants at once), for one date, time and party size. Returns one entry per requested restaurant, in the order given: { restaurant_id, slots } where slots has the same shape as opentable_find_slots (reservation_token + slot_hash usable with opentable_book_preview/opentable_book). An empty slots list means OpenTable answered for that restaurant and has nothing in the window. Restaurants OpenTable did not answer for (not on its booking network, e.g. listing-only venues, or a wrong id) come back in not_returned — unverified, not full. Use opentable_search_restaurants for ids. Same "operation ... not yet observed" caveat as opentable_find_slots.`,
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: z.object({
        view: viewArg(),
        restaurant_ids: z
          .array(PositiveInt)
          .min(1)
          .max(FIND_SLOTS_MANY_MAX)
          .describe(`1-${FIND_SLOTS_MANY_MAX} OpenTable restaurant ids; duplicates are ignored`),
        date: ReservationDate('YYYY-MM-DD'),
        time: ReservationTime('HH:MM (24h) — anchor time; slots come back relative to this'),
        party_size: PositiveInt,
        database_region: DatabaseRegion,
      }),
    },
    async ({ restaurant_ids, date, time, party_size, database_region, view }) => {
      const ids = [...new Set(restaurant_ids)];
      const data = (await client.graphqlQuery(
        AVAILABILITY_GRAPHQL_OP_NAME,
        buildAvailabilityVariables({
          restaurant_ids: ids,
          date,
          time,
          party_size,
          database_region: database_region ?? DEFAULT_DATABASE_REGION,
        })
      )) as { availability?: unknown } | null | undefined;
      // OpenTable answers a non-bookable restaurant with a null entry; drop
      // those before parsing (the single-restaurant parser would throw on
      // them) and report the id as not_returned instead.
      const entries = data?.availability;
      const cleaned = Array.isArray(entries)
        ? entries.filter(
            (e): e is { restaurantId: number } =>
              !!e && typeof (e as { restaurantId?: unknown }).restaurantId === 'number'
          )
        : entries;
      let slots: ReturnType<typeof parseAvailabilityResponse>;
      try {
        slots = parseAvailabilityResponse({ data: { ...(data ?? {}), availability: cleaned } }, date, time, party_size);
      } catch (error) {
        client.recordCapability?.('availability', 'failed', 'parse_error');
        throw error;
      }
      client.recordCapability?.('availability', 'passed');
      const answered = new Set((cleaned as { restaurantId: number }[]).map((e) => e.restaurantId));
      const restaurants = ids
        .filter((id) => answered.has(id))
        .map((id) => ({ restaurant_id: id, slots: slots.filter((s) => s.restaurant_id === id) }));
      const not_returned = ids.filter((id) => !answered.has(id));
      return viewResponse(view, { date, time, party_size, restaurants, not_returned });
    }
  );

  server.registerTool(
    'opentable_book_preview',
    {
      _meta: foodMeta('other'),
      description:
        "Preview an OpenTable booking BEFORE committing. Fetches the /booking/details SSR page and the slot-lock to surface: the cancellation policy (including any credit-card no-show fee), the saved payment card that would be charged/held, and a short-lived `booking_token` that opentable_book consumes. REQUIRED for CC-required slots — opentable_book refuses to commit without the token. Safe to call for standard slots too (the token skips a redundant re-lock in book). Holds the slot for ~60-90s; preview → book should happen within a minute. For Listing-type restaurants (Le Bernardin, etc.) this tool can't fetch a slot at all — callers should check `opentable_get_restaurant.bookable` first and surface the restaurant's phone/URL instead. For Experience-mandatory slots (find_slots returned booking_type=experience_mandatory), pass `experience_id` from the slot's `experience_ids` to route through the Experience slot-lock. Slots that charge the card at booking (a Deposit policy, or a prepaid/priced Experience) are refused with a link to book on opentable.com directly.",
      // Not read-only: POSTs a slot-lock mutation that holds restaurant
      // inventory for ~90s, so clients must not auto-approve it.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: z.object({
        restaurant_id: PositiveInt,
        date: ReservationDate('YYYY-MM-DD'),
        time: ReservationTime('HH:MM (24h) — must match a slot returned by find_slots'),
        party_size: PositiveInt,
        reservation_token: z.string().describe('slot_availability_token from opentable_find_slots'),
        slot_hash: z.string().describe('slot_hash from opentable_find_slots'),
        dining_area_id: z
          .number()
          .int()
          .optional()
          .describe(
            'Optional dining-area (room) id. When omitted, auto-resolved to the default dining area from OpenTable\'s booking-details page — so you can go straight from find_slots to book without calling opentable_get_restaurant. Pass explicitly only to pin a specific room.'
          ),
        experience_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'For Experience-mandatory slots: which experience to book (from slot.experience_ids). Required when find_slots returned an Experience slot.'
          ),
        experience_ids: z
          .array(PositiveInt)
          .optional()
          .describe(
            'Pass-through from find_slots.experience_ids. When non-empty, experience_id must also be set.'
          ),
        database_region: DatabaseRegion,
      }),
    },
    async ({
      restaurant_id,
      date,
      time,
      party_size,
      reservation_token,
      slot_hash,
      dining_area_id,
      experience_id,
      experience_ids,
      database_region,
    }) => {
      const reservationDateTime = `${date}T${time}`;
      const databaseRegion = database_region ?? DEFAULT_DATABASE_REGION;

      // Detect Experience-mandatory: caller passed experience_ids (from
      // find_slots) and/or picked an experience_id. The ambiguous case
      // — experience_ids present but no experience_id — errors out so
      // the agent surfaces the options to the user.
      const isExperience =
        (Array.isArray(experience_ids) && experience_ids.length > 0) ||
        typeof experience_id === 'number';
      if (isExperience && typeof experience_id !== 'number') {
        throw new Error(
          'This slot requires picking an Experience. Options: ' +
            JSON.stringify(experience_ids) +
            '. Re-call opentable_book_preview with experience_id set to one of them.'
        );
      }

      // Step 1 — fetch the /booking/details SSR page (CC flag + policy + cards).
      // For Experience-mandatory slots we add the experience query params so
      // we land on the same page the browser would after the user clicks
      // through the seating-options/specials intermediate pages.
      const detailsHtml = await client.fetchHtml(
        bookingDetailsPath({
          restaurant_id,
          date,
          time,
          party_size,
          slot_hash,
          reservation_token,
          dining_area_id,
          experience_id,
        })
      );
      const state = extractInitialState(detailsHtml);
      const summary = parseBookingDetailsState(state, { experienceId: experience_id });
      if (isExperience) requireSelectedExperience(summary, experience_id!);
      refuseChargeAtBooking(summary, restaurant_id);

      // Step 2a — same-day conflict (OpenTable's "double trouble" check).
      // Fail early with a clear error rather than letting make-reservation
      // come back with an opaque 409.
      const conflicts = sameDayConflicts(summary.conflicts, date);
      if (conflicts.length > 0) {
        throw sameDayConflictError(conflicts, date);
      }

      // Step 2b — CC-required: we must have a default saved card.
      if (summary.cc_required && !summary.default_card) {
        throw new Error(NO_USABLE_CARD_ERROR);
      }

      // Step 2c — resolve the dining area (caller's value, or the default
      // parsed from this page). Drops the hard dependency on get_restaurant.
      const resolvedDiningAreaId = requireDiningAreaId(dining_area_id, summary);

      // Step 3 — slot-lock (reserves the slot for ~90s).
      const slotLockId = await lockSlot(client, {
        restaurantId: restaurant_id,
        reservationDateTime,
        partySize: party_size,
        slotHash: slot_hash,
        diningAreaId: resolvedDiningAreaId,
        reservationToken: reservation_token,
        databaseRegion,
        experience: isExperience
          ? {
              experienceId: experience_id!,
              experienceVersion: summary.experience?.version ?? 1,
            }
          : undefined,
        endpoints: SLOT_LOCK_ENDPOINTS,
      });

      // Step 4 — mint the booking_token. paymentCard carries everything
      // make-reservation needs for a CC-required POST (id, last4, expiry,
      // provider). For no-CC slots we leave it null.
      const paymentCard =
        summary.cc_required && summary.default_card
          ? {
              id: summary.default_card.id,
              last4: summary.default_card.last4,
              expiryMmYy: expiryMmYy(
                summary.default_card.expiry_month,
                summary.default_card.expiry_year
              ),
              provider: CC_PROVIDER,
            }
          : null;
      const booking_token = encodeBookingToken({
        slotLockId,
        restaurantId: restaurant_id,
        diningAreaId: resolvedDiningAreaId,
        partySize: party_size,
        date,
        time,
        reservationToken: reservation_token,
        slotHash: slot_hash,
        paymentCard,
        ccRequired: summary.cc_required,
        issuedAt: new Date().toISOString(),
        bookingType: isExperience ? 'experience' : 'standard',
        ...(isExperience
          ? {
              experienceId: experience_id,
              experienceVersion: summary.experience?.version ?? 1,
            }
          : {}),
        // The page sends tcAccepted:true on make-reservation exactly when
        // its terms checkbox exists; `terms` is surfaced below so the
        // caller sees what confirming opentable_book accepts.
        ...(summary.terms ? { tcAccepted: true } : {}),
        ...(summary.points ? { pointsType: summary.points.type, pointsValue: summary.points.value } : {}),
             display: tokenDisplay(summary),
      });

      const chargesDescription = summary.cc_required
        ? `Nothing charged now — ${summary.default_card!.brand} •••• ${summary.default_card!.last4} held only. ${summary.policy.description}`
        : 'Nothing charged now — no card required.';

      return minifiedResult(
              {
                booking_token,
                // `instant` for standard slots, `experience_mandatory` when
                // the slot required picking an Experience. Out-of-band signal
                // for the agent so it can present the right confirmation
                // copy before calling opentable_book.
                booking_type: isExperience ? 'experience_mandatory' : 'instant',
                restaurant_name: summary.restaurant_name,
                // Populated only for Experience-mandatory bookings. Carries
                // the bookable experience surfaced from the booking-details
                // page's __INITIAL_STATE__ (name, type, description, price).
                experience: summary.experience,
                reservation: {
                  date,
                  time,
                  party_size,
                  restaurant_id,
                  dining_area_id: resolvedDiningAreaId,
                },
                cancellation_policy: summary.policy,
                payment_method:
                  summary.cc_required && summary.default_card
                    ? { brand: summary.default_card.brand, last4: summary.default_card.last4 }
                    : null,
                charges_at_booking: {
                  amount_usd: 0,
                  description: chargesDescription,
                },
                cc_required: summary.cc_required,
                policy_type: summary.policy_type,
                // Restaurant-supplied custom terms (common at UK venues).
                // When non-null, surface to the user before they tell
                // opentable_book to commit.
                terms: summary.terms,
              },
      );
    }
  );

  server.registerTool(
    'opentable_modify_preview',
    {
      _meta: foodMeta('other'),
      description:
        "Preview a MODIFICATION to an existing OpenTable reservation. Takes the existing reservation's identity (restaurant_id + confirmation_number + security_token from opentable_list_reservations or the original opentable_book result) plus the NEW slot args (from a fresh opentable_find_slots call) and returns the new cancellation_policy, CC re-hold details, and a `modify_token` that opentable_modify consumes. Mirrors opentable_book_preview, but the /booking/details URL includes confirmationNumber + securityToken + isModify=true so OpenTable's SSR returns the modify state. dining_area_id is OPTIONAL — omitted, it's auto-resolved from the booking-details page like book_preview does. REQUIRED before opentable_modify — no shortcut path. For Listing-type restaurants the modify can't proceed (no slot picker); check opentable_get_restaurant.bookable first.",
      // Not read-only: POSTs a slot-lock mutation that holds restaurant
      // inventory for ~90s, so clients must not auto-approve it.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: z.object({
        restaurant_id: PositiveInt,
        confirmation_number: PositiveInt,
        security_token: z.string(),
        date: ReservationDate('YYYY-MM-DD (the NEW date)'),
        time: ReservationTime('HH:MM (24h) — the NEW time'),
        party_size: PositiveInt,
        reservation_token: z.string().describe('slot_availability_token from opentable_find_slots for the NEW slot'),
        slot_hash: z.string().describe('slot_hash from opentable_find_slots for the NEW slot'),
        dining_area_id: z
          .number()
          .int()
          .optional()
          .describe(
            "Optional dining-area (room) id for the NEW slot. When omitted, auto-resolved to the default dining area from OpenTable's booking-details page — the same resolution opentable_book_preview uses. Pass explicitly only to pin a specific room."
          ),
        experience_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('For Experience-mandatory slots; required when the new slot has experience_ids.'),
        experience_ids: z
          .array(PositiveInt)
          .optional()
          .describe('Pass-through from find_slots.experience_ids. When non-empty, experience_id must also be set.'),
        database_region: DatabaseRegion,
      }),
    },
    async ({
      restaurant_id,
      confirmation_number,
      security_token,
      date,
      time,
      party_size,
      reservation_token,
      slot_hash,
      dining_area_id,
      experience_id,
      experience_ids,
      database_region,
    }) => {
      const reservationDateTime = `${date}T${time}`;
      const databaseRegion = database_region ?? DEFAULT_DATABASE_REGION;

      const isExperience =
        (Array.isArray(experience_ids) && experience_ids.length > 0) ||
        typeof experience_id === 'number';
      if (isExperience && typeof experience_id !== 'number') {
        throw new Error(
          'This slot requires picking an Experience. Options: ' +
            JSON.stringify(experience_ids) +
            '. Re-call opentable_modify_preview with experience_id set to one of them.'
        );
      }

      // 1) /booking/details SSR with modify markers (confirmationNumber + securityToken + isModify=true).
      const detailsHtml = await client.fetchHtml(
        bookingDetailsPath({
          restaurant_id,
          date,
          time,
          party_size,
          slot_hash,
          reservation_token,
          dining_area_id,
          experience_id,
          confirmation_number,
          security_token,
        })
      );
      const state = extractInitialState(detailsHtml);
      const summary = parseBookingDetailsState(state, { experienceId: experience_id });
      if (isExperience) requireSelectedExperience(summary, experience_id!);
      refuseChargeAtBooking(summary, restaurant_id);

      // 2) Same-day conflicts — exclude the reservation being moved.
      const conflicts = sameDayConflicts(summary.conflicts, date, confirmation_number);
      if (conflicts.length > 0) {
        throw sameDayConflictError(conflicts, date);
      }

      if (summary.cc_required && !summary.default_card) {
        throw new Error(NO_USABLE_CARD_ERROR);
      }

      // 2b) Dining area: caller's value, or the page's default (same helper
      //     as book_preview — the numeric id only exists on this page).
      const resolvedDiningAreaId = requireDiningAreaId(dining_area_id, summary);

      // 3) Slot-lock — same hashes/ops as book_preview.
      const slotLockId = await lockSlot(client, {
        restaurantId: restaurant_id,
        reservationDateTime,
        partySize: party_size,
        slotHash: slot_hash,
        diningAreaId: resolvedDiningAreaId,
        reservationToken: reservation_token,
        databaseRegion,
        experience: isExperience
          ? {
              experienceId: experience_id!,
              experienceVersion: summary.experience?.version ?? 1,
            }
          : undefined,
        endpoints: SLOT_LOCK_ENDPOINTS,
      });

      // 4) Existing-reservation details — read from `modifyReservation` in
      //    the SSR state to power the existing_reservation echo in the
      //    response. Lets the agent phrase "moving your booking from
      //    A → B". Each field is best-effort: if SSR doesn't surface the
      //    block (e.g. fixtures that don't include modifyReservation),
      //    the echo just omits that detail.
      const modifyRecord = (state as {
        modifyReservation?: {
          localDateTime?: string;
          partySize?: number;
          diningArea?: { diningAreaId?: number };
        };
      }).modifyReservation;
      const existingDate = modifyRecord?.localDateTime?.slice(0, 10) ?? null;
      const existingTime =
        modifyRecord?.localDateTime && modifyRecord.localDateTime.length >= 16
          ? modifyRecord.localDateTime.slice(11, 16)
          : null;
      const existingPartySize = modifyRecord?.partySize ?? null;
      const existingDiningAreaId = modifyRecord?.diningArea?.diningAreaId ?? null;

      const paymentCard =
        summary.cc_required && summary.default_card
          ? {
              id: summary.default_card.id,
              last4: summary.default_card.last4,
              expiryMmYy: expiryMmYy(
                summary.default_card.expiry_month,
                summary.default_card.expiry_year
              ),
              provider: CC_PROVIDER,
            }
          : null;

      const modify_token = encodeBookingToken({
        slotLockId,
        restaurantId: restaurant_id,
        diningAreaId: resolvedDiningAreaId,
        partySize: party_size,
        date,
        time,
        reservationToken: reservation_token,
        slotHash: slot_hash,
        paymentCard,
        ccRequired: summary.cc_required,
        issuedAt: new Date().toISOString(),
        bookingType: isExperience ? 'experience' : 'standard',
        ...(isExperience
          ? {
              experienceId: experience_id,
              experienceVersion: summary.experience?.version ?? 1,
            }
          : {}),
        ...(summary.terms ? { tcAccepted: true } : {}),
        ...(summary.points ? { pointsType: summary.points.type, pointsValue: summary.points.value } : {}),
        existingConfirmationNumber: confirmation_number,
        existingSecurityToken: security_token,
        display: {
          ...tokenDisplay(summary),
          ...(existingDate ? { existingDate } : {}),
          ...(existingTime ? { existingTime } : {}),
          ...(typeof existingPartySize === 'number' ? { existingPartySize } : {}),
        },
      });

      const chargesDescription = summary.cc_required
        ? `Nothing charged now — ${summary.default_card!.brand} •••• ${summary.default_card!.last4} re-held only. ${summary.policy.description}`
        : 'Nothing charged now — no card required.';

      return minifiedResult(
              {
                modify_token,
                booking_type: isExperience ? 'experience_mandatory' : 'instant',
                restaurant_name: summary.restaurant_name,
                experience: summary.experience,
                existing_reservation: {
                  confirmation_number,
                  restaurant_id,
                  date: existingDate,
                  time: existingTime,
                  party_size: existingPartySize,
                  dining_area_id: existingDiningAreaId,
                },
                reservation: {
                  date,
                  time,
                  party_size,
                  restaurant_id,
                  dining_area_id: resolvedDiningAreaId,
                },
                cancellation_policy: summary.policy,
                payment_method:
                  summary.cc_required && summary.default_card
                    ? { brand: summary.default_card.brand, last4: summary.default_card.last4 }
                    : null,
                charges_at_booking: { amount_usd: 0, description: chargesDescription },
                cc_required: summary.cc_required,
                policy_type: summary.policy_type,
                terms: summary.terms,
              },
      );
    }
  );

  server.registerTool(
    'opentable_book',
    {
      _meta: foodMeta('change', { aliases: ['book a table', 'reserve', 'dinner'] }),
      description:
        "Book an OpenTable reservation. Requires a fresh slot_hash + reservation_token from opentable_find_slots (tokens expire within minutes — call find_slots just before book). dining_area_id is OPTIONAL: when omitted it's auto-resolved to the default dining area from OpenTable's booking-details page, so find_slots → book works without a separate opentable_get_restaurant call. For CC-required slots (prime-time at busy restaurants), opentable_book refuses without a `booking_token` from opentable_book_preview — the preview step surfaces the cancellation policy and the saved card that would be held. Auto-fetches the user's profile (name/email/phone) from /user/dining-dashboard. Returns confirmation_number + security_token; save both — they're required to cancel. For Listing-type restaurants there's no slot to lock — callers should check `opentable_get_restaurant.bookable` first and surface the restaurant's phone/URL instead. Asks the user to confirm first: a confirmation prompt where the client supports one; otherwise the first call returns a preview and a confirmToken, and only a repeat call with that token proceeds; the prompt names the restaurant, the card that will be held and the cancellation policy (see MCP_CONFIRM_MODE).",
      // Destructive: the booking lands on a real restaurant's books (another
      // party) and may hold a card under a cancellation/no-show fee.
      // opentable_cancel can neither un-notify the restaurant nor waive that
      // fee, so it is not an inverse.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: z.object({
        restaurant_id: PositiveInt,
        date: ReservationDate('YYYY-MM-DD'),
        time: ReservationTime('HH:MM (24h) — must match the slot returned by find_slots'),
        party_size: PositiveInt,
        reservation_token: z.string().describe('slot_availability_token from opentable_find_slots'),
        slot_hash: z.string().describe('slot_hash from opentable_find_slots'),
        dining_area_id: z
          .number()
          .int()
          .optional()
          .describe("Optional dining-area (room) id. When omitted, auto-resolved to the default dining area from the booking-details page — no opentable_get_restaurant call needed. Pass explicitly only to pin a specific room. Ignored on the booking_token path (the token already carries the resolved area)."),
        booking_token: z
          .string()
          .optional()
          .describe(
            'Opaque token from opentable_book_preview. REQUIRED for CC-required slots (book will refuse otherwise). Optional for standard slots — when present, skips a redundant re-lock.'
          ),
        experience_ids: z
          .array(PositiveInt)
          .optional()
          .describe(
            'Pass-through from find_slots.experience_ids. When non-empty, book refuses without a booking_token from opentable_book_preview.'
          ),
        experience_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Tamper-check signal for Experience tokens. When set, must match the experienceId baked into the booking_token by preview — agents that re-state the experience choice here get refused if it drifted from preview.'
          ),
        database_region: DatabaseRegion,
        confirmToken: confirmTokenParam,
      }),
    },
    async ({
      restaurant_id,
      date,
      time,
      party_size,
      reservation_token,
      slot_hash,
      dining_area_id,
      booking_token,
      experience_ids,
      experience_id: callerExperienceId,
      database_region,
      confirmToken,
    }, ctx) => {
      const reservationDateTime = `${date}T${time}`;
      const databaseRegion = database_region ?? DEFAULT_DATABASE_REGION;

      // Caller-declared Experience: signal via experience_ids when there's no token yet.
      const callerDeclaredExperience =
        Array.isArray(experience_ids) && experience_ids.length > 0;

      // Resolve WHAT is being booked before asking the user, so the confirm
      // prompt names the venue, the card that will be held and the policy —
      // not just a numeric restaurant_id. Everything here is read-only: the
      // token path decodes the preview's token (no network unless an old
      // token lacks the venue name), the no-token path GETs /booking/details.
      // Refusals (tampered token, CC-required slot without a token, same-day
      // conflict, charge-at-booking) fire here, before the user is asked.
      let tokenPayload: BookingTokenPayload | undefined;
      let pageSummary: BookingDetailsSummary | undefined;
      let confirm: ConfirmContext;

      if (booking_token) {
        // Token path — preview did the heavy lifting; we trust the payload
        // subject to a tamper check against the caller's own args. The
        // experienceId tamper check is conditional: a caller that passed an
        // explicit experience_id arg should get refused if it doesn't match
        // the token's experienceId. (The Experience-slot find_slots path
        // currently doesn't echo experience_id as a tool arg, so callers
        // who didn't pass it skip the experience tamper check — the token's
        // own bookingType=experience + experienceId still drive routing.)
        const payload = decodeBookingToken(booking_token);
        if (
          payload.restaurantId !== restaurant_id ||
          payload.date !== date ||
          payload.time !== time ||
          payload.partySize !== party_size ||
          // The slot-lock in the token was minted for this exact slot;
          // sending it with a different slot's tokens mixes two slots.
          payload.slotHash !== slot_hash ||
          payload.reservationToken !== reservation_token ||
          // dining_area_id is optional here — only tamper-check it when the
          // caller restated one. Omitted means "trust the token's area".
          (typeof dining_area_id === 'number' && payload.diningAreaId !== dining_area_id) ||
          (typeof callerExperienceId === 'number' &&
            payload.experienceId !== callerExperienceId)
        ) {
          throw new Error(
            'booking_token was issued for a different reservation (some field has changed since opentable_book_preview — party_size, date/time, restaurant, slot_hash/reservation_token, dining area, or experience_id). Call opentable_book_preview again with the current args.'
          );
        }
        tokenPayload = payload;
        confirm = await confirmContextFromToken(client, payload);
      } else {
        if (callerDeclaredExperience) {
          throw new Error(
            'This is an Experience-mandatory slot. Call opentable_book_preview first to review the policy + choose an experience_id, then pass the returned booking_token back to opentable_book.'
          );
        }

        // No token — run the SSR-page CC-required check first, so we
        // can refuse before asking (and before locking the slot for nothing).
        const detailsHtml = await client.fetchHtml(
          bookingDetailsPath({
            restaurant_id,
            date,
            time,
            party_size,
            slot_hash,
            reservation_token,
            dining_area_id,
          })
        );
        const summary = parseBookingDetailsState(extractInitialState(detailsHtml));

        // Same-day conflict — fail early with a clear message instead
        // of letting make-reservation 409 below.
        const conflicts = sameDayConflicts(summary.conflicts, date);
        if (conflicts.length > 0) {
          throw sameDayConflictError(conflicts, date);
        }

        refuseChargeAtBooking(summary, restaurant_id);

        if (summary.cc_required) {
          throw new Error(
            'This slot requires a credit-card guarantee. Call opentable_book_preview first to review the cancellation policy, then pass the returned booking_token back to opentable_book.'
          );
        }
        pageSummary = summary;
        confirm = confirmContextFromSummary(summary);
      }

      // Confirm-gate: booking commits a reservation and holds the saved card
      // per the restaurant's policy. Ask the user (elicitation) or hand back a
      // preview + confirmToken bound to every argument and to what the
      // prompt showed. The (server-signed) booking_token is not an intent check —
      // this gate is.
      const willSend = confirmDetails(confirm, { restaurant_id, date, time, party_size });
      const gate = await confirmWrite(ctx, {
        tool: 'opentable_book',
        action: 'opentable.book',
        summary: `Book a table for ${party_size} at ${venueLabel(confirm, restaurant_id)} on ${date} at ${time} — ${cardClause(confirm)}`,
        message: 'Review and confirm this booking:',
        // One signed-in OpenTable session per server; no account selector.
        account: undefined,
        target: restaurant_id,
        payload: {
          restaurant_id, date, time, party_size, reservation_token, slot_hash,
          dining_area_id, booking_token, experience_ids,
          experience_id: callerExperienceId, database_region,
        },
        willSend,
        preview: {
          note: 'This commits a reservation and holds your saved card (if one is required) per the restaurant\'s cancellation policy shown above.',
        },
        confirmToken,
      });
      if (gate) return gate;

      // Resolved below: from the token (token path) or the booking-details
      // page (no-token path). dining_area_id is optional on this tool.
      let diningAreaId: number;

      let slotLockId: number;
      let paymentCard: { id: string; last4: string; expiryMmYy: string; provider: string } | null = null;
      let ccRequired = false;
      let bookingType: 'standard' | 'experience' = 'standard';
      let experienceId: number | undefined;
      let experienceVersion: number | undefined;
      let tcAccepted: boolean | undefined;
      let points: SlotPoints | undefined;

      if (tokenPayload) {
        // The token is authoritative for the dining area (preview resolved it).
        diningAreaId = tokenPayload.diningAreaId;
        slotLockId = tokenPayload.slotLockId;
        paymentCard = tokenPayload.paymentCard;
        ccRequired = tokenPayload.ccRequired;
        bookingType = tokenPayload.bookingType;
        experienceId = tokenPayload.experienceId;
        experienceVersion = tokenPayload.experienceVersion;
        tcAccepted = tokenPayload.tcAccepted;
        points = tokenPoints(tokenPayload);
      } else {
        const summary = pageSummary!;
        // Resolve the dining area (caller's value, or the default parsed from
        // this same page) before locking.
        diningAreaId = requireDiningAreaId(dining_area_id, summary);
        tcAccepted = summary.terms ? true : undefined;
        points = summary.points ?? undefined;

        // Standard-no-guarantee path: lock the slot ourselves.
        slotLockId = await lockSlot(client, {
          restaurantId: restaurant_id,
          reservationDateTime,
          partySize: party_size,
          slotHash: slot_hash,
          diningAreaId,
          reservationToken: reservation_token,
          databaseRegion,
          endpoints: SLOT_LOCK_ENDPOINTS,
        });
      }

      const profile = await fetchProfile(client);

      const result = await makeReservation(client, {
        restaurantId: restaurant_id,
        reservationDateTime,
        partySize: party_size,
        slotHash: slot_hash,
        reservationToken: reservation_token,
        slotLockId,
        diningAreaId,
        profile,
        bookingType,
        experienceId,
        experienceVersion,
        paymentCard,
        tcAccepted,
        points,
        endpoint: MAKE_RESERVATION_PATH,
      });

      return minifiedResult(
              {
                confirmation_number: result.confirmationNumber,
                reservation_id: result.reservationId,
                security_token: result.securityToken,
                restaurant_id,
                date,
                time,
                party_size,
                points: result.points,
                status: 'Pending',
                cc_required: ccRequired,
                booking_type: bookingType === 'experience' ? 'experience_mandatory' : 'instant',
              },
      );
    }
  );

  server.registerTool(
    'opentable_modify',
    {
      _meta: foodMeta('change', { aliases: ['move my reservation', 'change the time'] }),
      description:
        "Modify an existing OpenTable reservation in place. Requires the existing reservation's identity (restaurant_id + confirmation_number + security_token) plus a fresh modify_token from opentable_modify_preview — preview is mandatory because the new slot's cancellation policy / CC re-hold can differ from the original. Submits /dapi/booking/make-reservation with isModify: true + the existing confirmation_number + security_token; OpenTable preserves confirmation_number across modifies but may regenerate reservation_id and security_token. dining_area_id is OPTIONAL — the modify_token already carries the area opentable_modify_preview resolved; pass it only to restate it (mismatch is refused). Returns the same shape as opentable_book plus was_modified: true so the agent can phrase the user confirmation accurately. For Listing-type restaurants there's no slot to lock — agents should check opentable_get_restaurant.bookable first. Asks the user to confirm first: a confirmation prompt where the client supports one; otherwise the first call returns a preview and a confirmToken, and only a repeat call with that token proceeds; the prompt names the restaurant, the current and new slot, and the card re-hold (see MCP_CONFIRM_MODE).",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: z.object({
        restaurant_id: PositiveInt,
        confirmation_number: PositiveInt,
        security_token: z.string(),
        date: ReservationDate('YYYY-MM-DD (the NEW date)'),
        time: ReservationTime('HH:MM (24h) — the NEW time'),
        party_size: PositiveInt,
        reservation_token: z.string().describe('slot_availability_token from opentable_find_slots for the NEW slot'),
        slot_hash: z.string().describe('slot_hash from opentable_find_slots for the NEW slot'),
        dining_area_id: z
          .number()
          .int()
          .optional()
          .describe('Optional. The modify_token carries the dining area preview resolved; when restated here it must match the token.'),
        modify_token: z
          .string()
          .optional()
          .describe('REQUIRED. From opentable_modify_preview. No no-token path — the new slot\'s policy + CC re-hold can differ from the original.'),
        experience_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional tamper-check signal. When set, must match the experienceId baked into modify_token.'),
        confirmToken: confirmTokenParam,
      }),
    },
    async ({
      restaurant_id,
      confirmation_number,
      security_token,
      date,
      time,
      party_size,
      reservation_token,
      slot_hash,
      dining_area_id,
      modify_token,
      experience_id: callerExperienceId,
      confirmToken,
    }, ctx) => {
      const reservationDateTime = `${date}T${time}`;

      // Validate and read the modify_token BEFORE asking, so the confirm
      // prompt names the venue, the reservation's current slot, the new
      // slot and the card that will be re-held.
      if (!modify_token) {
        throw new Error(
          'opentable_modify requires a modify_token from opentable_modify_preview. The new slot\'s policy and CC re-hold details can differ from the original — preview is mandatory.'
        );
      }

      const payload = decodeBookingToken(modify_token);

      if (typeof payload.existingConfirmationNumber !== 'number') {
        throw new Error(
          'This token was issued by opentable_book_preview (a new-booking token), not opentable_modify_preview. Use opentable_book to commit, or call opentable_modify_preview if you meant to edit an existing reservation.'
        );
      }

      if (
        payload.restaurantId !== restaurant_id ||
        payload.date !== date ||
        payload.time !== time ||
        payload.partySize !== party_size ||
        payload.slotHash !== slot_hash ||
        payload.reservationToken !== reservation_token ||
        // dining_area_id is optional here — only tamper-check it when the
        // caller restated one. Omitted means "trust the token's area".
        (typeof dining_area_id === 'number' && payload.diningAreaId !== dining_area_id) ||
        payload.existingConfirmationNumber !== confirmation_number ||
        payload.existingSecurityToken !== security_token ||
        (typeof callerExperienceId === 'number' && payload.experienceId !== callerExperienceId)
      ) {
        throw new Error(
          'modify_token was issued for a different reservation (party_size, date/time, slot_hash/reservation_token, dining area, experience_id, or the existing reservation identifier has changed since opentable_modify_preview). Call opentable_modify_preview again with the current args.'
        );
      }

      const confirm = await confirmContextFromToken(client, payload);
      const existing = existingSlotFromToken(payload);
      const willSend = {
        ...confirmDetails(confirm, { restaurant_id, date, time, party_size }),
        confirmation_number,
        existing,
      };
      const gate = await confirmWrite(ctx, {
        tool: 'opentable_modify',
        action: 'opentable.modify',
        summary: `Change reservation ${confirmation_number} at ${venueLabel(confirm, restaurant_id)} from ${describeExisting(existing)} to ${date} at ${time} (party of ${party_size}) — ${cardClause(confirm)}`,
        message: 'Review and confirm this reservation change:',
        account: undefined,
        target: confirmation_number,
        payload: {
          restaurant_id, confirmation_number, security_token, date, time, party_size,
          reservation_token, slot_hash, dining_area_id, modify_token,
          experience_id: callerExperienceId,
        },
        willSend,
        preview: {
          note: 'The new slot\'s cancellation policy and card re-hold shown above can differ from the original booking\'s.',
        },
        confirmToken,
      });
      if (gate) return gate;

      // The token is authoritative for the dining area (preview resolved it).
      const diningAreaId = payload.diningAreaId;
      const slotLockId = payload.slotLockId;
      const paymentCard = payload.paymentCard;
      const ccRequired = payload.ccRequired;
      const bookingType = payload.bookingType;
      const experienceId = payload.experienceId;
      const experienceVersion = payload.experienceVersion;

      const profile = await fetchProfile(client);

      const result = await makeReservation(client, {
        restaurantId: restaurant_id,
        reservationDateTime,
        partySize: party_size,
        slotHash: slot_hash,
        reservationToken: reservation_token,
        slotLockId,
        diningAreaId,
        profile,
        bookingType,
        experienceId,
        experienceVersion,
        paymentCard,
        tcAccepted: payload.tcAccepted,
        points: tokenPoints(payload),
        modify: {
          confirmationNumber: payload.existingConfirmationNumber!,
          securityToken: payload.existingSecurityToken!,
        },
        endpoint: MAKE_RESERVATION_PATH,
      });

      return minifiedResult(
              {
                confirmation_number: result.confirmationNumber,
                reservation_id: result.reservationId,
                security_token: result.securityToken,
                restaurant_id,
                date,
                time,
                party_size,
                points: result.points,
                status: 'Pending',
                cc_required: ccRequired,
                booking_type: bookingType === 'experience' ? 'experience_mandatory' : 'instant',
                was_modified: true,
              },
      );
    }
  );

  server.registerTool(
    'opentable_cancel',
    {
      _meta: foodMeta('change', { aliases: ['cancel dinner', 'cancel my reservation'] }),
      description:
        'Cancel an OpenTable reservation. Requires restaurant_id, confirmation_number, and security_token — all three come from opentable_list_reservations or opentable_book. Asks the user to confirm first: a confirmation prompt where the client supports one; otherwise the first call returns a preview and a confirmToken, and only a repeat call with that token proceeds; the prompt names the restaurant, date, time and party size from your dining dashboard (see MCP_CONFIRM_MODE). Refused when the confirmation_number belongs to a different restaurant.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: z.object({
        restaurant_id: PositiveInt,
        confirmation_number: PositiveInt,
        security_token: z.string(),
        database_region: DatabaseRegion,
        confirmToken: confirmTokenParam,
      }),
    },
    async ({ restaurant_id, confirmation_number, security_token, database_region, confirmToken }, ctx) => {
      // Look the reservation up on the dining dashboard so the prompt names
      // the venue, date, time and party — the user approves a reservation
      // they can recognise, not a bare confirmation number.
      const found = await findReservation(client, confirmation_number);
      if (found.row && found.row.restaurant_id !== null && found.row.restaurant_id !== restaurant_id) {
        throw new Error(
          `Confirmation ${confirmation_number} is your reservation at ${found.row.restaurant_name} (restaurant ${found.row.restaurant_id}), not restaurant ${restaurant_id}. Re-check opentable_list_reservations and retry with the matching restaurant_id.`
        );
      }
      const row = found.row;
      const willSend = row
        ? {
            restaurant: row.restaurant_name,
            restaurant_id,
            confirmation_number,
            date: row.date,
            time: row.time,
            party_size: row.party_size,
            status: row.status,
          }
        : { restaurant: `restaurant ${restaurant_id} (name unavailable)`, restaurant_id, confirmation_number };
      const warning = row
        ? undefined
        : `Reservation ${confirmation_number} was not found on your OpenTable dining dashboard${found.error ? ` (lookup failed: ${found.error})` : ''} — its venue, date and time could not be verified.`;
      const gate = await confirmWrite(ctx, {
        tool: 'opentable_cancel',
        action: 'opentable.cancel',
        summary: row
          ? `Cancel reservation ${confirmation_number} at ${row.restaurant_name} on ${row.date} at ${row.time} (party of ${row.party_size})`
          : `Cancel reservation ${confirmation_number} at restaurant ${restaurant_id}`,
        message: 'Review and confirm this cancellation:',
        account: undefined,
        target: confirmation_number,
        payload: { restaurant_id, confirmation_number, security_token, database_region },
        willSend,
        preview: {
          ...(warning ? { warning } : {}),
          note: 'A cancellation may incur a fee per the restaurant\'s policy.',
        },
        confirmToken,
      });
      if (gate) return gate;
      let response: {
        data?: {
          cancelReservation?: {
            statusCode?: number;
            errors?: unknown;
            data?: { reservationState?: string };
          };
        };
      } | null;
      try {
        response = await client.fetchJson(CANCEL_RESERVATION_PATH, {
          method: 'POST',
          headers: { 'ot-page-type': 'network_confirmation', 'ot-page-group': 'booking' },
          body: {
            operationName: 'CancelReservation',
            variables: {
              input: {
                restaurantId: restaurant_id,
                confirmationNumber: confirmation_number,
                securityToken: security_token,
                databaseRegion: database_region ?? DEFAULT_DATABASE_REGION,
                reservationSource: 'Online',
              },
            },
            extensions: {
              persistedQuery: { version: 1, sha256Hash: CANCEL_RESERVATION_HASH },
            },
          },
        });
      } catch (error) {
        throw (
          outcomeUnknownError(error, {
            action: 'cancel',
            check: 'The reservation may already be cancelled.',
          }) ?? error
        );
      }
      const result = response?.data?.cancelReservation;
      const state = result?.data?.reservationState ?? '';
      const cancelled = result?.statusCode === 200 && /cancel/i.test(state) && !result?.errors;
      return minifiedResult({ cancelled, state, raw: response });
    }
  );
}

// ─── helpers (module-private) ─────────────────────────────────────

/** The preview models only a card HOLD — `charges_at_booking` is always $0.
 *  A Deposit policy or a priced (prepaid) Experience charges the card at
 *  booking, so refuse those before locking rather than tell the user
 *  nothing will be charged. Lift this once deposits/prepayment are modelled
 *  (docs/superpowers/roadmap.md → v2). */
function refuseChargeAtBooking(
  summary: BookingDetailsSummary,
  restaurantId: number
): void {
  const url = opentableUrl(restaurantProfilePath(restaurantId));
  if (summary.policy_type === 'deposit') {
    throw new Error(
      `This slot charges a deposit to your card at booking, which this server can't preview or book yet. Book it on OpenTable directly: ${url}` +
        (summary.policy.raw_text ? ` Restaurant policy: ${summary.policy.raw_text}` : '')
    );
  }
  const price = summary.experience?.price_per_cover;
  if (typeof price === 'number' && price > 0) {
    throw new Error(
      `The "${summary.experience!.name}" experience is prepaid ($${price} per person, charged at booking), which this server can't preview or book yet. Book it on OpenTable directly: ${url}`
    );
  }
}

/** Refuse an Experience booking whose experience_id the /booking/details
 *  page doesn't list — otherwise the preview would describe (and version-
 *  stamp) something other than what gets booked. */
function requireSelectedExperience(
  summary: BookingDetailsSummary,
  experienceId: number
): void {
  if (summary.experience?.experience_id !== experienceId) {
    throw new Error(
      `Experience ${experienceId} is not offered on this slot's booking page. Re-run opentable_find_slots and pick an experience_id from that slot's experience_ids.`
    );
  }
}

// ─── confirm-prompt context (SEC-1) ───────────────────────────────
//
// The confirm gates on book / modify / cancel show the user the venue name,
// the card that will be held and the policy text — never only numeric ids.

/** What the confirm prompt for a book/modify shows. */
interface ConfirmContext {
  restaurantName: string | null;
  ccRequired: boolean;
  cardBrand: string | null;
  cardLast4: string | null;
  policy: string | null;
  experienceName: string | null;
  termsAccepted: boolean;
}

/** Non-empty string or undefined — display fields come from a token
 *  (signed, but possibly minted by an older build), so each one is
 *  type-checked before it is shown. */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** The slot's points a preview baked into its token, when both fields are
 *  present and well-typed; undefined otherwise (make-reservation then sends
 *  the historical default). */
function tokenPoints(payload: BookingTokenPayload): SlotPoints | undefined {
  return typeof payload.pointsType === 'string' && payload.pointsType !== '' &&
    typeof payload.pointsValue === 'number'
    ? { type: payload.pointsType, value: payload.pointsValue }
    : undefined;
}

/** The display block book_preview / modify_preview bake into their token. */
function tokenDisplay(summary: BookingDetailsSummary): BookingTokenDisplay {
  return {
    ...(summary.restaurant_name ? { restaurantName: summary.restaurant_name } : {}),
    ...(summary.cc_required && summary.default_card ? { cardBrand: summary.default_card.brand } : {}),
    ...(summary.policy.description ? { policy: summary.policy.description } : {}),
    ...(summary.experience?.name ? { experienceName: summary.experience.name } : {}),
  };
}

function confirmContextFromSummary(summary: BookingDetailsSummary): ConfirmContext {
  const card = summary.cc_required ? summary.default_card : null;
  return {
    restaurantName: summary.restaurant_name,
    ccRequired: summary.cc_required,
    cardBrand: card?.brand ?? null,
    cardLast4: card?.last4 ?? null,
    policy: summary.policy.description || null,
    experienceName: summary.experience?.name ?? null,
    termsAccepted: summary.terms !== null,
  };
}

/** Confirm context from a preview-minted token. No network, unless the
 *  token predates the display block and so lacks the venue name — then the
 *  restaurant page is read (GET) for it, best-effort. */
async function confirmContextFromToken(
  client: OpenTableClient,
  payload: BookingTokenPayload
): Promise<ConfirmContext> {
  const display: Record<string, unknown> =
    payload.display && typeof payload.display === 'object' ? { ...payload.display } : {};
  const restaurantName =
    str(display.restaurantName) ?? (await lookupRestaurantName(client, payload.restaurantId));
  const card = payload.ccRequired ? payload.paymentCard : null;
  return {
    restaurantName,
    ccRequired: payload.ccRequired,
    cardBrand: str(display.cardBrand) ?? null,
    cardLast4: str(card?.last4) ?? null,
    policy: str(display.policy) ?? null,
    experienceName: str(display.experienceName) ?? null,
    termsAccepted: payload.tcAccepted === true,
  };
}

async function lookupRestaurantName(
  client: OpenTableClient,
  restaurantId: number
): Promise<string | null> {
  for (const path of restaurantCandidatePaths(restaurantId)) {
    try {
      const name = parseRestaurant(await client.fetchHtml(path)).name;
      if (name && name !== 'Unknown') return name;
    } catch {
      // Best-effort: try the next candidate; the prompt says "name unavailable".
    }
  }
  return null;
}

function venueLabel(c: ConfirmContext, restaurantId: number): string {
  return c.restaurantName ?? `restaurant ${restaurantId} (name unavailable)`;
}

function cardLabel(c: ConfirmContext): string | null {
  if (!c.ccRequired) return null;
  return `${c.cardBrand ?? 'Card'} •••• ${c.cardLast4 ?? '????'}`;
}

function cardClause(c: ConfirmContext): string {
  const card = cardLabel(c);
  return card ? `holds ${card}` : 'no card required';
}

function confirmDetails(
  c: ConfirmContext,
  args: { restaurant_id: number; date: string; time: string; party_size: number }
): Record<string, unknown> {
  return {
    restaurant: venueLabel(c, args.restaurant_id),
    restaurant_id: args.restaurant_id,
    date: args.date,
    time: args.time,
    party_size: args.party_size,
    card_hold: cardLabel(c) ?? 'none — no card required',
    cc_required: c.ccRequired,
    cancellation_policy: c.policy ?? (c.ccRequired ? 'unknown — call opentable_book_preview to see it' : 'none'),
    ...(c.experienceName ? { experience: c.experienceName } : {}),
    ...(c.termsAccepted ? { restaurant_terms: 'accepted on your behalf (see the preview\'s terms)' } : {}),
  };
}

interface ExistingSlot {
  date: string | null;
  time: string | null;
  party_size: number | null;
}

function existingSlotFromToken(payload: BookingTokenPayload): ExistingSlot {
  const d: Record<string, unknown> =
    payload.display && typeof payload.display === 'object' ? { ...payload.display } : {};
  return {
    date: str(d.existingDate) ?? null,
    time: str(d.existingTime) ?? null,
    party_size: typeof d.existingPartySize === 'number' ? d.existingPartySize : null,
  };
}

function describeExisting(e: ExistingSlot): string {
  if (!e.date) return 'its current slot (details unavailable)';
  const when = e.time ? `${e.date} at ${e.time}` : e.date;
  return e.party_size !== null ? `${when} (party of ${e.party_size})` : when;
}

/** Find a reservation on the dining dashboard (upcoming + past) by
 *  confirmation number. Never throws: a failed lookup is reported so the
 *  cancel prompt can warn that the details couldn't be verified. */
async function findReservation(
  client: OpenTableClient,
  confirmationNumber: number
): Promise<{ row: FormattedReservation | null; error?: string }> {
  try {
    const rows = parseDiningDashboard(await client.fetchHtml(DINING_DASHBOARD_PATH), 'all');
    return { row: rows.find((r) => r.confirmation_number === confirmationNumber) ?? null };
  } catch (e) {
    return { row: null, error: messageOf(e) };
  }
}

async function fetchProfile(client: OpenTableClient): Promise<BookProfile> {
  const html = await client.fetchHtml(DINING_DASHBOARD_PATH);
  const profile = parseUserProfile(html);
  if (!profile.first_name || !profile.email) {
    throw new Error(
      'Could not resolve the signed-in user from the dining dashboard. Re-sign in and retry.'
    );
  }
  // `profile.mobile_phone` is a display string ("+<countryId> <number>");
  // read the raw number from the underlying state instead of un-formatting it.
  const phone = parseMobilePhone(html);
  return {
    first_name: profile.first_name,
    last_name: profile.last_name,
    email: profile.email,
    mobile_phone_number: phone?.number ?? '',
    ...(phone?.country_id ? { phone_country_id: phone.country_id } : {}),
    country_id: profile.country_id || 'US',
  };
}

