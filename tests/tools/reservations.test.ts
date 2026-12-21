import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { OpenTableClient } from '../../src/client.js';
import {
  registerReservationTools,
  buildAvailabilityVariables,
} from '../../src/tools/reservations.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';
import { decodeBookingToken, encodeBookingToken } from '../../src/booking-token.js';
import { FetchproxyBridgeDownError, FetchproxyTimeoutError } from '@fetchproxy/server';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(here, '..', 'fixtures', name), 'utf8'));

const mockFetchHtml = vi.fn();
const mockFetchJson = vi.fn();
const mockGraphqlQuery = vi.fn();
const mockClient = {
  fetchHtml: mockFetchHtml,
  fetchJson: mockFetchJson,
  graphqlQuery: mockGraphqlQuery,
} as unknown as OpenTableClient;

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  if (harness) await harness.close();
});

function htmlWith(state: unknown): string {
  return `<!DOCTYPE html><html><head></head><body><script>{"__INITIAL_STATE__":${JSON.stringify(
    state
  )}}</script></body></html>`;
}

type GateResult = {
  status?: string;
  confirmToken?: string;
  error?: string;
  reason?: string;
  dispatched?: boolean;
  preview?: Record<string, unknown>;
};

/**
 * The two-step confirm-token flow a client without elicitation (the default
 * harness) goes through: phase 1 returns a preview + confirmToken and does
 * nothing; phase 2 repeats the call with that token and performs the write.
 * A tool that refuses in phase 1 (a guard that fires before the prompt) has
 * its refusal returned as-is.
 */
async function callConfirmed(name: string, args: Record<string, unknown>) {
  const first = await harness.callTool(name, args);
  // Guards (tampered token, CC-required slot without a token, same-day
  // conflict, …) refuse BEFORE the user is asked — nothing to confirm.
  if (first.isError) return first;
  const phaseOne = parseToolResult(first) as GateResult;
  if (phaseOne.status !== 'confirmation-required' || !phaseOne.confirmToken) {
    throw new Error(`expected a confirmation-required preview from ${name}, got ${JSON.stringify(phaseOne)}`);
  }
  return harness.callTool(name, { ...args, confirmToken: phaseOne.confirmToken });
}

describe('reservation tools', () => {
  it('setup', async () => {
    harness = await createTestHarness((server) =>
      registerReservationTools(server, mockClient)
    );
  });

  describe('opentable_list_reservations', () => {
    it('fetches /user/dining-dashboard and returns upcoming reservations by default', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          diningDashboard: {
            upcomingReservations: [
              {
                confirmationNumber: 999,
                dateTime: '2026-05-01T19:00:00',
                partySize: 2,
                reservationState: 'CONFIRMED',
                reservationType: 'Standard',
                restaurantId: 42,
                restaurantName: 'Testeria',
                securityToken: 't',
              },
            ],
            pastReservations: [],
          },
        })
      );

      const result = await harness.callTool('opentable_list_reservations');

      expect(mockFetchHtml).toHaveBeenCalledWith('/user/dining-dashboard');
      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(
        (result.content[0] as { text: string }).text
      ) as Array<{ date: string; time: string; restaurant_name: string }>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        date: '2026-05-01',
        time: '19:00',
        restaurant_name: 'Testeria',
      });
    });

    it('passes scope=past through to the parser', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [
              {
                confirmationNumber: 1,
                dateTime: '2025-11-01T20:00:00',
                partySize: 4,
                reservationState: 'COMPLETED',
                restaurantName: 'Old Spot',
              },
            ],
          },
        })
      );

      const result = await harness.callTool('opentable_list_reservations', {
        scope: 'past',
      });
      const parsed = JSON.parse(
        (result.content[0] as { text: string }).text
      ) as Array<{ status: string }>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0].status).toBe('COMPLETED');
    });

    it('returns an empty array when the dashboard has no reservations', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [],
          },
        })
      );
      const result = await harness.callTool('opentable_list_reservations');
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(
        []
      );
    });

    describe('view', () => {
      function dashboardHtml(): string {
        return htmlWith({
          diningDashboard: {
            upcomingReservations: [
              {
                confirmationNumber: 999,
                dateTime: '2026-05-01T19:00:00',
                partySize: 2,
                reservationState: 'CONFIRMED',
                restaurantId: 42,
                restaurantName: 'Testeria',
                securityToken: 't',
              },
            ],
            pastReservations: [],
          },
        });
      }

      // A reservation record is the one payload in this server where dropping a
      // field would be actively dangerous — `security_token` is what a later
      // cancel or modify needs, and it is exactly the kind of opaque string a
      // guessed field list forgets. Compact is subtractive, so it survives, and
      // the default rung is asserted to equal `full` here rather than merely to
      // "contain the important bits".
      it('keeps every reservation field, security_token included, on the default rung', async () => {
        mockFetchHtml.mockResolvedValue(dashboardHtml());
        const bare = await harness.callTool('opentable_list_reservations');
        mockFetchHtml.mockResolvedValue(dashboardHtml());
        const full = await harness.callTool('opentable_list_reservations', { view: 'full' });

        const bareText = (bare.content[0] as { text: string }).text;
        expect(bareText).toBe((full.content[0] as { text: string }).text);
        expect(bareText).not.toMatch(/\n/);
        expect(JSON.parse(bareText)[0]).toMatchObject({
          security_token: 't',
          restaurant_name: 'Testeria',
        });
      });

      // `scope` is an UPSTREAM filter and `view` is a response-shape knob; the
      // handler destructures both, and passing one must not disturb the other.
      it('still honours scope when view is also passed', async () => {
        mockFetchHtml.mockResolvedValue(
          htmlWith({
            diningDashboard: {
              upcomingReservations: [],
              pastReservations: [
                {
                  confirmationNumber: 1,
                  dateTime: '2025-11-01T20:00:00',
                  partySize: 4,
                  reservationState: 'COMPLETED',
                  restaurantName: 'Old Spot',
                },
              ],
            },
          })
        );
        const result = await harness.callTool('opentable_list_reservations', {
          scope: 'past',
          view: 'full',
        });
        const parsed = JSON.parse((result.content[0] as { text: string }).text) as Array<{
          status: string;
        }>;
        expect(parsed).toHaveLength(1);
        expect(parsed[0].status).toBe('COMPLETED');
      });
    });
  });

  describe('buildAvailabilityVariables (shared with the probe scripts)', () => {
    it('produces the restaurant page\'s own RestaurantsAvailability variables', () => {
      expect(
        buildAvailabilityVariables({
          restaurant_ids: [985138],
          date: '2026-09-24',
          time: '19:00',
          party_size: 2,
          database_region: 'NA',
        })
      ).toEqual({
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
        restaurantIds: [985138],
        date: '2026-09-24',
        time: '19:00',
        partySize: 2,
        databaseRegion: 'NA',
        restaurantAvailabilityTokens: [],
        loyaltyRedemptionTiers: [],
        forwardMinutes: 325,
        backwardMinutes: 1110,
      });
    });
  });

  describe('opentable_find_slots_many', () => {
    const slot = (tok: string, offset: number) => ({
      isAvailable: true,
      timeOffsetMinutes: offset,
      slotAvailabilityToken: tok,
      slotHash: `h-${tok}`,
      type: 'Standard',
      attributes: ['default'],
      pointsValue: 100,
      __typename: 'AvailableSlot',
    });

    it('sends every id in one query and groups slots per restaurant in request order', async () => {
      mockGraphqlQuery.mockResolvedValue({
        availability: [
          { restaurantId: 7, availabilityDays: [{ slots: [slot('b', 30)] }] },
          { restaurantId: 42, availabilityDays: [{ slots: [slot('a', 0), { isAvailable: false }] }] },
          { restaurantId: 9, availabilityDays: [{ slots: [] }] },
        ],
      });
      const result = await harness.callTool('opentable_find_slots_many', {
        restaurant_ids: [42, 7, 9, 42],
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });
      expect(mockGraphqlQuery).toHaveBeenCalledTimes(1);
      expect(mockGraphqlQuery).toHaveBeenCalledWith(
        'availability',
        expect.objectContaining({ restaurantIds: [42, 7, 9], partySize: 2, databaseRegion: 'NA' })
      );
      const body = parseToolResult(result) as {
        restaurants: { restaurant_id: number; slots: { reservation_token: string; time: string }[] }[];
        not_returned: number[];
      };
      expect(body.restaurants.map((r) => r.restaurant_id)).toEqual([42, 7, 9]);
      expect(body.restaurants[0].slots.map((s) => s.reservation_token)).toEqual(['a']);
      expect(body.restaurants[1].slots[0].time).toBe('19:30');
      expect(body.restaurants[2].slots).toEqual([]);
      expect(body.not_returned).toEqual([]);
    });

    it('reports null entries and missing ids as not_returned instead of throwing', async () => {
      mockGraphqlQuery.mockResolvedValue({
        availability: [null, { restaurantId: 5, availabilityDays: [{ slots: [slot('c', 0)] }] }],
      });
      const result = await harness.callTool('opentable_find_slots_many', {
        restaurant_ids: [104293, 5, 77],
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });
      const body = parseToolResult(result) as {
        restaurants: { restaurant_id: number }[];
        not_returned: number[];
      };
      expect(body.restaurants.map((r) => r.restaurant_id)).toEqual([5]);
      expect(body.not_returned).toEqual([104293, 77]);
    });

    it('refuses more than 20 ids', async () => {
      const result = await harness.callTool('opentable_find_slots_many', {
        restaurant_ids: Array.from({ length: 21 }, (_, i) => i + 1),
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });
      expect(result.isError).toBe(true);
      expect(mockGraphqlQuery).not.toHaveBeenCalled();
    });
  });

  describe('opentable_find_slots', () => {
    it('calls client.graphqlQuery with the availability op + variables, returns formatted slots', async () => {
      // client.graphqlQuery resolves to the GraphQL response's `data`
      // object directly (not wrapped in {data: ...} — that's the raw
      // fetchJson shape the old raw-fetch path used, before the switch to
      // fetchproxy's `graphql` capability).
      mockGraphqlQuery.mockResolvedValue({
        availability: [
          {
            restaurantId: 42,
            availabilityDays: [
              {
                slots: [
                  {
                    isAvailable: true,
                    timeOffsetMinutes: 0,
                    slotAvailabilityToken: 'tok-19',
                    slotHash: 'h-19',
                    type: 'Standard',
                    attributes: ['default'],
                    pointsValue: 100,
                    __typename: 'AvailableSlot',
                  },
                  {
                    isAvailable: true,
                    timeOffsetMinutes: 30,
                    slotAvailabilityToken: 'tok-1930',
                    type: 'Standard',
                    attributes: ['default'],
                    pointsValue: 100,
                    __typename: 'AvailableSlot',
                  },
                ],
              },
            ],
          },
        ],
      });

      const result = await harness.callTool('opentable_find_slots', {
        restaurant_id: 42,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });

      expect(mockGraphqlQuery).toHaveBeenCalledWith(
        'availability',
        expect.objectContaining({
          restaurantIds: [42],
          date: '2026-05-01',
          time: '19:00',
          partySize: 2,
          // Mirrors the restaurant page's own RestaurantsAvailability
          // variables (captured 2026-09-02). The old hardcoded
          // restaurantAvailabilityTokens entry made OpenTable mint slot
          // tokens ({"m":1,"c":4}) that differed from the page's
          // ({"m":0,"c":6}); an empty list yields the page's tokens.
          restaurantAvailabilityTokens: [],
          requireTypes: ['Standard', 'Experience'],
          privilegedAccess: expect.arrayContaining(['VIP']),
          forwardMinutes: 325,
          backwardMinutes: 1110,
        })
      );
      // No more persisted-query hash or raw fetchJson call for this op.
      expect(mockFetchJson).not.toHaveBeenCalled();
      const parsed = JSON.parse(
        (result.content[0] as { text: string }).text
      ) as Array<{ time: string; reservation_token: string }>;
      expect(parsed).toHaveLength(2);
      expect(parsed[0].time).toBe('19:00');
      expect(parsed[1].time).toBe('19:30');
    });

    it('returns [] when the restaurant has no available slots', async () => {
      mockGraphqlQuery.mockResolvedValue({
        availability: [
          {
            restaurantId: 42,
            availabilityDays: [{ slots: [{ isAvailable: false, __typename: 'UnavailableSlot' }] }],
          },
        ],
      });
      const result = await harness.callTool('opentable_find_slots', {
        restaurant_id: 42,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual([]);
    });

    describe('view', () => {
      // `view` is ours, and this tool's upstream call is a GraphQL query whose
      // variables OpenTable mints slot tokens from. A stray `view` in that
      // variables object is not cosmetic — it changes the request we send for
      // availability. The handler destructures every upstream field by name, and
      // this pins that: the variables must be byte-identical whether or not a
      // caller named a rung.
      it('never leaks view into the availability GraphQL variables', async () => {
        mockGraphqlQuery.mockResolvedValue({
          availability: [
            {
              restaurantId: 42,
              availabilityDays: [{ slots: [{ isAvailable: false, __typename: 'UnavailableSlot' }] }],
            },
          ],
        });
        const args = { restaurant_id: 42, date: '2026-05-01', time: '19:00', party_size: 2 };

        await harness.callTool('opentable_find_slots', args);
        const withoutView = mockGraphqlQuery.mock.calls[0][1];

        mockGraphqlQuery.mockClear();
        await harness.callTool('opentable_find_slots', { ...args, view: 'full' });
        const withView = mockGraphqlQuery.mock.calls[0][1];

        expect(withView).toEqual(withoutView);
        expect(JSON.stringify(withView)).not.toContain('view');
        expect(JSON.stringify(withView)).not.toContain('full');
      });

      // Slots are the payload a caller acts on immediately — `reservation_token`
      // expires quickly and `slot_hash` is required to book — so the default rung
      // must not thin them. Nothing here is media, so compact returns the lot.
      it('returns every slot field on the default rung', async () => {
        mockGraphqlQuery.mockResolvedValue({
          availability: [
            {
              restaurantId: 42,
              availabilityDays: [
                {
                  slots: [
                    {
                      isAvailable: true,
                      dateTime: '2026-05-01T19:00',
                      slotHash: 'h1',
                      slotAvailabilityToken: 'tok-1',
                      attributes: ['default'],
                      pointsValue: 100,
                      __typename: 'AvailableSlot',
                    },
                  ],
                },
              ],
            },
          ],
        });
        const result = await harness.callTool('opentable_find_slots', {
          restaurant_id: 42,
          date: '2026-05-01',
          time: '19:00',
          party_size: 2,
        });
        const text = (result.content[0] as { text: string }).text;
        expect(text).not.toMatch(/\n/);
        expect(JSON.parse(text)[0]).toMatchObject({
          reservation_token: 'tok-1',
          slot_hash: 'h1',
          time: '19:00',
        });
      });
    });
  });

  describe('opentable_book_preview', () => {
    it('fetches /booking/details + slot-lock and returns the CC policy + token', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 902203460 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt_xxx',
        slot_hash: '1663920856',
        dining_area_id: 1,
      });

      // Called the SSR page
      expect(mockFetchHtml).toHaveBeenCalledWith(
        expect.stringMatching(/^\/booking\/details\?.*rid=2827/)
      );
      // And the slot-lock mutation
      expect(mockFetchJson).toHaveBeenCalledWith(
        '/dapi/fe/gql?optype=mutation&opname=BookDetailsStandardSlotLock',
        expect.objectContaining({ method: 'POST' })
      );

      expect(result.isError).toBeFalsy();
      const body = JSON.parse((result.content[0] as { text: string }).text) as {
        booking_token: string;
        cancellation_policy: { type: string; amount_usd: number; per_person: boolean };
        payment_method: { brand: string; last4: string } | null;
        charges_at_booking: { amount_usd: number; description: string };
      };
      expect(body.cancellation_policy.type).toBe('no_show_fee');
      expect(body.cancellation_policy.amount_usd).toBe(50);
      expect(body.cancellation_policy.per_person).toBe(true);
      expect(body.payment_method).toEqual({ brand: 'Mastercard', last4: '4242' });
      expect(body.charges_at_booking.amount_usd).toBe(0);
      expect(body.charges_at_booking.description).toMatch(/held only/i);
      expect(body.charges_at_booking.description).toContain('4242');

      const decoded = decodeBookingToken(body.booking_token);
      expect(decoded.ccRequired).toBe(true);
      expect(decoded.slotLockId).toBe(902203460);
      expect(decoded.partySize).toBe(5);
      expect(decoded.paymentCard).toEqual({
        id: 'card_REDACTED_DEFAULT',
        last4: '4242',
        // Fixture has expiryMonth: 10, expiryYear: 2028
        expiryMmYy: '1028',
        provider: 'spreedly',
      });
    });

    it('surfaces messages.termsAndConditions in preview output as a top-level `terms` field', async () => {
      const state = {
        ...fixture('booking-details-state-no-cc.json'),
        messages: {
          termsAndConditions: {
            message:
              'Please note that we work with a 24 hour cancellation policy and a £10pp charge should you cancel within this time frame.',
            language: { code: 'en', ietf: 'en-GB', region: 'GB' },
          },
        },
      };
      mockFetchHtml.mockResolvedValue(htmlWith(state));
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 141537,
        date: '2026-05-09',
        time: '19:30',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
      });

      expect(result.isError).toBeFalsy();
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.terms).toEqual({
        text: expect.stringContaining('£10pp'),
        language: 'en-GB',
      });
      // The page sends tcAccepted:true on make-reservation whenever its
      // terms checkbox exists; preview records that on the token.
      expect(decodeBookingToken(body.booking_token).tcAccepted).toBe(true);
    });

    it('leaves tcAccepted off the token when the venue has no terms', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });
      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 141537,
        date: '2026-05-09',
        time: '19:30',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
      });
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(decodeBookingToken(body.booking_token)).not.toHaveProperty('tcAccepted');
    });

    it('returns terms=null when the venue has no custom policy', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-no-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 48750,
      });

      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.terms).toBeNull();
    });

    it('on a no-CC slot returns policy.type=none, payment_method=null, still issues a token', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-no-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 48750,
      });

      expect(result.isError).toBeFalsy();
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.cancellation_policy.type).toBe('none');
      expect(body.payment_method).toBeNull();
      expect(body.cc_required).toBe(false);
      expect(typeof body.booking_token).toBe('string');
      const decoded = decodeBookingToken(body.booking_token);
      expect(decoded.ccRequired).toBe(false);
      expect(decoded.paymentCard).toBeNull();
    });

    it('throws a same-day conflict error before touching slot-lock', async () => {
      const conflictState = {
        ...fixture('booking-details-state-no-cc.json'),
        upcomingReservationConflicts: [
          {
            dateTime: '2026-05-01T20:00',
            confirmationNumber: 2110515622,
            partySize: 5,
            restaurant: { restaurantId: 2827, name: 'Rowes Wharf Sea Grille' },
          },
        ],
      };
      mockFetchHtml.mockResolvedValue(htmlWith(conflictState));
      mockFetchJson.mockRejectedValue(new Error('should not be called'));

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 48750,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/same day/i);
      expect(text).toContain('Rowes Wharf Sea Grille');
      expect(text).toContain('2110515622');
      expect(text).toMatch(/opentable_cancel/);
      // slot-lock must not have fired — we refused pre-flight.
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('throws when CC-required and no default card on file', async () => {
      const noCardState = {
        ...fixture('booking-details-state-cc.json'),
        wallet: { savedCards: [], selectedPaymentCardId: null },
      };
      mockFetchHtml.mockResolvedValue(htmlWith(noCardState));
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 1 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/default payment method/i);
      expect(text).toContain('opentable.com/account/payment-methods');
    });
  });

  describe('charge-at-booking slots (deposit / prepaid experience) are refused', () => {
    // The preview models only a card HOLD ("nothing charged now"). A Deposit
    // policy or a priced Experience charges the card at booking, so rather
    // than mis-describe it as $0 we refuse before locking the slot.
    function depositState() {
      const base = fixture('booking-details-state-cc.json') as {
        timeSlot: Record<string, unknown>;
      };
      return {
        ...base,
        timeSlot: { ...base.timeSlot, creditCardPolicyType: 'Deposit' },
      };
    }
    function prepaidExperienceState() {
      const base = fixture('booking-details-state-experience.json') as {
        experiences: { experiences: Array<Record<string, unknown>> };
      };
      return {
        ...base,
        experiences: {
          ...base.experiences,
          experiences: base.experiences.experiences.map((e) =>
            e.experienceId === 514735 ? { ...e, pricePerCover: 125 } : e
          ),
        },
      };
    }
    const standardArgs = {
      restaurant_id: 2827,
      date: '2026-05-01',
      time: '20:45',
      party_size: 5,
      reservation_token: 'rt',
      slot_hash: 'sh',
      dining_area_id: 1,
    };

    it('book_preview refuses a Deposit slot instead of reporting $0 charged', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(depositState()));
      mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

      const result = await harness.callTool('opentable_book_preview', standardArgs);

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/deposit/i);
      expect(text).not.toMatch(/nothing charged/i);
      expect(text).toContain('https://www.opentable.com/restaurant/profile/2827');
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('modify_preview refuses a Deposit slot', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(depositState()));
      mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

      const result = await harness.callTool('opentable_modify_preview', {
        ...standardArgs,
        confirmation_number: 111,
        security_token: 'st',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/deposit/i);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('book (no token) refuses a Deposit slot before locking', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(depositState()));
      mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

      const result = await callConfirmed('opentable_book', { ...standardArgs });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/deposit/i);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('book_preview refuses a prepaid (priced) Experience', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(prepaidExperienceState()));
      mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_id: 514735,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/prepa/i);
      expect(text).toContain('125');
      expect(mockFetchJson).not.toHaveBeenCalled();
    });
  });

  describe('dining_area_id auto-resolution (decouples booking from get_restaurant)', () => {
    const userState = {
      header: {
        userProfile: {
          firstName: 'Test',
          lastName: 'User',
          email: 'test@example.com',
          mobilePhoneNumber: { number: '5551234567', countryId: 'US' },
          countryId: 'US',
        },
      },
      diningDashboard: { upcomingReservations: [], pastReservations: [] },
    };

    it('book_preview resolves dining_area_id from /booking/details when omitted', async () => {
      // no-cc fixture's diningAreasBySeating = [{ diningAreaId: 48750, default }]
      mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        // dining_area_id omitted
      });

      expect(result.isError).toBeFalsy();
      // The /booking/details URL must NOT pin a diningAreaId we don't have yet.
      const url = mockFetchHtml.mock.calls[0][0] as string;
      expect(url).not.toContain('diningAreaId=');
      // The slot-lock carries the resolved id.
      const lockBody = (mockFetchJson.mock.calls[0][1] as { body: { variables: { input: { diningAreaId: number } } } }).body;
      expect(lockBody.variables.input.diningAreaId).toBe(48750);

      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.reservation.dining_area_id).toBe(48750);
      expect(decodeBookingToken(body.booking_token).diningAreaId).toBe(48750);
    });

    it('book_preview still pins diningAreaId in the URL when one is provided', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 999,
      });

      const url = mockFetchHtml.mock.calls[0][0] as string;
      expect(url).toContain('diningAreaId=999');
      const lockBody = (mockFetchJson.mock.calls[0][1] as { body: { variables: { input: { diningAreaId: number } } } }).body;
      expect(lockBody.variables.input.diningAreaId).toBe(999);
    });

    it('book_preview errors clearly when omitted and the page has no dining areas', async () => {
      const noAreas = {
        ...fixture('booking-details-state-no-cc.json'),
        timeSlot: { creditCardRequired: false },
      };
      mockFetchHtml.mockResolvedValue(htmlWith(noAreas));
      mockFetchJson.mockRejectedValue(new Error('should not slot-lock'));

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/dining area/i);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('book (no token, no CC) resolves dining_area_id from /booking/details when omitted', async () => {
      // Phase 1 reads /booking/details to build the prompt; phase 2 re-reads
      // it, then reads the profile.
      mockFetchHtml
        .mockResolvedValueOnce(htmlWith(fixture('booking-details-state-no-cc.json')))
        .mockResolvedValueOnce(htmlWith(fixture('booking-details-state-no-cc.json')))
        .mockResolvedValueOnce(htmlWith(userState));
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: Record<string, unknown> }) => {
        if (path.includes('SlotLock')) {
          return { data: { lockSlot: { success: true, slotLock: { slotLockId: 5555 } } } };
        }
        if (path.includes('make-reservation')) {
          expect((init?.body as { diningAreaId: number }).diningAreaId).toBe(48750);
          return {
            success: true,
            reservationId: 1,
            confirmationNumber: 222,
            securityToken: 'st',
            points: 100,
            partnerScaRequired: false,
          };
        }
        throw new Error(`unexpected fetchJson path: ${path}`);
      });

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        // dining_area_id omitted
      });

      expect(result.isError).toBeFalsy();
      expect(JSON.parse((result.content[0] as { text: string }).text).confirmation_number).toBe(222);
      expect(mockFetchHtml.mock.calls[0][0] as string).not.toContain('diningAreaId=');
    });

    it('book (token path) uses the token dining area when dining_area_id is omitted', async () => {
      const token = encodeBookingToken({
        bookingType: 'standard',
        slotLockId: 12345,
        restaurantId: 2827,
        diningAreaId: 48750,
        partySize: 5,
        date: '2026-05-01',
        time: '20:45',
        reservationToken: 'rt',
        slotHash: 'sh',
        paymentCard: null,
        ccRequired: false,
        issuedAt: '2026-04-21T00:00:00Z',
      });
      mockFetchHtml.mockResolvedValue(htmlWith(userState));
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: Record<string, unknown> }) => {
        if (path.includes('make-reservation')) {
          expect((init?.body as { diningAreaId: number }).diningAreaId).toBe(48750);
          return {
            success: true,
            reservationId: 1,
            confirmationNumber: 333,
            securityToken: 'st',
            points: 0,
            partnerScaRequired: false,
          };
        }
        throw new Error(`unexpected fetchJson path: ${path}`);
      });

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt',
        slot_hash: 'sh',
        booking_token: token,
        // dining_area_id omitted — comes from the token
      });

      expect(result.isError).toBeFalsy();
      expect(JSON.parse((result.content[0] as { text: string }).text).confirmation_number).toBe(333);
    });
  });

  describe('opentable_book_preview — Experience-mandatory slot', () => {
    it('builds the /booking/details URL with experience query params and calls Experience slot-lock', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-experience.json'))
      );
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path.includes('opname=BookDetailsExperienceSlotLock')) {
          // Experience slot-lock wraps the result in `lockExperienceSlot`
          // rather than `lockSlot` (Standard's field). Verified live
          // 2026-05-21 — see commits on capture branch.
          return {
            data: {
              lockExperienceSlot: { success: true, slotLock: { slotLockId: 9999 } },
            },
            __observed: init?.body,
          };
        }
        throw new Error(`unexpected POST: ${path}`);
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_id: 514735,
      });

      // URL contains experience params
      expect(mockFetchHtml).toHaveBeenCalledTimes(1);
      const htmlUrl = mockFetchHtml.mock.calls[0][0] as string;
      expect(htmlUrl).toContain('selectedExperience=514735');
      expect(htmlUrl).toContain('experienceIds=514735');
      expect(htmlUrl).toContain('st=Experience');

      // SlotLock invoked with Experience op + body
      expect(mockFetchJson).toHaveBeenCalledTimes(1);
      const [lockPath, lockInit] = mockFetchJson.mock.calls[0] as [
        string,
        { body?: { operationName?: string; variables?: { input?: Record<string, unknown> } } }
      ];
      expect(lockPath).toBe(
        '/dapi/fe/gql?optype=mutation&opname=BookDetailsExperienceSlotLock'
      );
      expect(lockInit.body?.operationName).toBe('BookDetailsExperienceSlotLock');
      expect(lockInit.body?.variables?.input?.experienceId).toBe(514735);
      // ExperienceSlotLockInput differs from Standard SlotLockInput:
      // bookingType: "Table" (not reservationType: "EXPERIENCE"),
      // experienceVersion from the parsed experience record,
      // slotAvailabilityToken on the input itself, no tableCategory.
      expect(lockInit.body?.variables?.input?.bookingType).toBe('Table');
      expect(lockInit.body?.variables?.input?.experienceVersion).toBe(7);
      expect(lockInit.body?.variables?.input?.slotAvailabilityToken).toBe('tok');
      expect(lockInit.body?.variables?.input?.reservationType).toBeUndefined();
      expect(lockInit.body?.variables?.input?.tableCategory).toBeUndefined();

      // Token + result fields
      expect(result.isError).toBeFalsy();
      const json = JSON.parse((result.content[0] as { text: string }).text);
      expect(json.booking_type).toBe('experience_mandatory');
      expect(json.experience.experience_id).toBe(514735);
      const decoded = decodeBookingToken(json.booking_token);
      expect(decoded.bookingType).toBe('experience');
      expect(decoded.experienceId).toBe(514735);
    });

    it('refuses an Experience slot when experience_id is missing', async () => {
      // The handler should reject before any fetch fires — we trigger
      // Experience-mode by passing experience_ids (the agent passes them
      // through from find_slots) without picking one via experience_id.
      mockFetchHtml.mockRejectedValue(new Error('should not be called'));
      mockFetchJson.mockRejectedValue(new Error('should not be called'));

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_ids: [514735, 627696],
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/experience_id/);
      expect(text).toContain('514735');
      expect(text).toContain('627696');
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('describes and version-stamps the experience the caller picked, not the first bookable one', async () => {
      // Fixture lists 514735 (version 7) and 627696 (no version).
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-experience.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockExperienceSlot: { success: true, slotLock: { slotLockId: 9999 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_id: 627696,
        experience_ids: [514735, 627696],
      });

      expect(result.isError).toBeFalsy();
      const json = JSON.parse((result.content[0] as { text: string }).text);
      expect(json.experience.experience_id).toBe(627696);
      expect(json.experience.name).toBe("Cafe Pasqual's Dinner");
      const [, lockInit] = mockFetchJson.mock.calls[0] as [
        string,
        { body?: { variables?: { input?: Record<string, unknown> } } }
      ];
      expect(lockInit.body?.variables?.input?.experienceId).toBe(627696);
      // 7 is 514735's version — must never be sent for 627696.
      expect(lockInit.body?.variables?.input?.experienceVersion).not.toBe(7);
    });

    it('refuses an experience_id the booking-details page does not list, before slot-lock', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-experience.json'))
      );
      mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_id: 999999,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('999999');
      expect(text).toMatch(/not offered/i);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('the Standard path still includes booking_type=instant and experience=null', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-no-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      const result = await harness.callTool('opentable_book_preview', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 48750,
      });

      expect(result.isError).toBeFalsy();
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.booking_type).toBe('instant');
      expect(body.experience).toBeNull();
      // The /booking/details URL must NOT include Experience query params.
      const htmlUrl = mockFetchHtml.mock.calls[0][0] as string;
      expect(htmlUrl).not.toContain('selectedExperience');
      expect(htmlUrl).not.toContain('experienceIds');
      expect(htmlUrl).not.toContain('st=Experience');
      // And the lock should still be the Standard one.
      const [lockPath, lockInit] = mockFetchJson.mock.calls[0] as [
        string,
        { body?: { operationName?: string; variables?: { input?: Record<string, unknown> } } }
      ];
      expect(lockPath).toBe(
        '/dapi/fe/gql?optype=mutation&opname=BookDetailsStandardSlotLock'
      );
      expect(lockInit.body?.operationName).toBe('BookDetailsStandardSlotLock');
      expect(lockInit.body?.variables?.input?.reservationType).toBe('STANDARD');
      expect(lockInit.body?.variables?.input).not.toHaveProperty('experienceId');
    });
  });

  describe('opentable_book — CC-required gating + booking_token path', () => {
    it('refuses to commit a CC-required slot without a booking_token', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-cc.json'))
      );

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/credit-card guarantee/i);
      expect(text).toMatch(/opentable_book_preview/);
    });

    it('on a standard slot without a booking_token, refuses with a same-day-conflict error', async () => {
      const conflictState = {
        ...fixture('booking-details-state-no-cc.json'),
        upcomingReservationConflicts: [
          {
            dateTime: '2026-05-01T20:00',
            confirmationNumber: 2110515622,
            partySize: 5,
            restaurant: { restaurantId: 2827, name: 'Rowes Wharf Sea Grille' },
          },
        ],
      };
      mockFetchHtml.mockResolvedValue(htmlWith(conflictState));
      mockFetchJson.mockRejectedValue(new Error('should not be called'));

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 1272781,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 48750,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/same day/i);
      expect(text).toContain('Rowes Wharf Sea Grille');
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('commits cleanly when called with a valid booking_token (skips re-lock)', async () => {
      const token = encodeBookingToken({
        bookingType: 'standard',
        slotLockId: 12345,
        restaurantId: 2827,
        diningAreaId: 1,
        partySize: 5,
        date: '2026-05-01',
        time: '20:45',
        reservationToken: 'rt',
        slotHash: 'sh',
        paymentCard: { id: 'card_real', last4: '4242', expiryMmYy: '1028', provider: 'spreedly' },
        ccRequired: true,
        issuedAt: '2026-04-21T00:00:00Z',
      });

      // Only the make-reservation JSON call should fire — no slot-lock, no booking-details SSR.
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path.includes('make-reservation')) {
          const body = init?.body as Record<string, unknown>;
          expect(body.slotLockId).toBe(12345);
          // paymentMethodId MUST NOT appear — OpenTable's validator rejects it.
          expect(body).not.toHaveProperty('paymentMethodId');
          // But the five CC fields SHOULD be present for a CC-required book.
          expect(body.creditCardToken).toBe('card_real');
          expect(body.creditCardLast4).toBe('4242');
          expect(body.creditCardMMYY).toBe('1028');
          expect(body.creditCardProvider).toBe('spreedly');
          expect(body.scaRedirectUrl).toBe('https://www.opentable.com/booking/payments-sca');
          // And correlationId should be a UUID.
          expect(body.correlationId).toMatch(/^[0-9a-f]{8}-/);
          return {
            success: true,
            reservationId: 424242,
            confirmationNumber: 8675309,
            securityToken: 'st_real',
            points: 100,
            partnerScaRequired: false,
          };
        }
        throw new Error(`unexpected fetchJson path: ${path}`);
      });
      // fetchHtml is still called by fetchProfile for PII.
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          header: {
            userProfile: {
              firstName: 'Test',
              lastName: 'User',
              email: 'test@example.com',
              mobilePhoneNumber: { number: '5551234567', countryId: 'US' },
              countryId: 'US',
            },
          },
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [],
          },
        })
      );

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
        booking_token: token,
      });

      expect(result.isError).toBeFalsy();
      const body = JSON.parse((result.content[0] as { text: string }).text);
      expect(body.confirmation_number).toBe(8675309);
      expect(body.cc_required).toBe(true);
    });

    describe('contact phone on the make-reservation wire body', () => {
      async function bookWithPhone(
        mobilePhoneNumber: { number: string; countryId?: string },
        countryId = 'US'
      ): Promise<Record<string, unknown>> {
        const token = encodeBookingToken({
          bookingType: 'standard',
          slotLockId: 1,
          restaurantId: 2827,
          diningAreaId: 1,
          partySize: 2,
          date: '2026-05-01',
          time: '20:45',
          reservationToken: 'rt',
          slotHash: 'sh',
          paymentCard: null,
          ccRequired: false,
          issuedAt: '2026-04-21T00:00:00Z',
        });
        let sent: Record<string, unknown> | undefined;
        mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
          if (path.includes('make-reservation')) {
            sent = init?.body as Record<string, unknown>;
            return { success: true, reservationId: 1, confirmationNumber: 2, securityToken: 's' };
          }
          throw new Error(`unexpected fetchJson path: ${path}`);
        });
        mockFetchHtml.mockResolvedValue(
          htmlWith({
            header: {
              userProfile: {
                firstName: 'Test',
                lastName: 'User',
                email: 'test@example.com',
                mobilePhoneNumber,
                countryId,
              },
            },
          })
        );
        const result = await callConfirmed('opentable_book', {
          restaurant_id: 2827,
          date: '2026-05-01',
          time: '20:45',
          party_size: 2,
          reservation_token: 'rt',
          slot_hash: 'sh',
          booking_token: token,
        });
        expect(result.isError).toBeFalsy();
        return sent!;
      }

      it('sends the raw number when the phone countryId is alphabetic (no "+US " prefix)', async () => {
        const body = await bookWithPhone({ number: '5551234567', countryId: 'US' });
        expect(body.phoneNumber).toBe('5551234567');
        expect(body.phoneNumberCountryId).toBe('US');
      });

      it('sends the raw number when the phone countryId is a dialling code', async () => {
        const body = await bookWithPhone({ number: '5551234567', countryId: '1' });
        expect(body.phoneNumber).toBe('5551234567');
        expect(body.phoneNumberCountryId).toBe('US');
      });

      it("uses the phone's own country, not the profile's, for phoneNumberCountryId", async () => {
        const body = await bookWithPhone({ number: '7700900123', countryId: 'GB' }, 'US');
        expect(body.phoneNumber).toBe('7700900123');
        expect(body.phoneNumberCountryId).toBe('GB');
        expect(body.country).toBe('US');
      });
    });

    it('rejects a booking_token whose fields do not match the call args', async () => {
      const token = encodeBookingToken({
        bookingType: 'standard',
        slotLockId: 12345,
        restaurantId: 2827,
        diningAreaId: 1,
        partySize: 5,
        date: '2026-05-01',
        time: '20:45',
        reservationToken: 'rt',
        slotHash: 'sh',
        paymentCard: { id: 'card_real', last4: '4242', expiryMmYy: '1028', provider: 'spreedly' },
        ccRequired: true,
        issuedAt: '2026-04-21T00:00:00Z',
      });

      // fetchJson / fetchHtml must never fire — rejection must be synchronous.
      mockFetchJson.mockRejectedValue(new Error('should not be called'));
      mockFetchHtml.mockRejectedValue(new Error('should not be called'));

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 4, // changed from 5
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
        booking_token: token,
      });

      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/i);
      expect(mockFetchJson).not.toHaveBeenCalled();
      expect(mockFetchHtml).not.toHaveBeenCalled();
    });

    it('maps a SLOT_LOCK_EXPIRED failure to an actionable message', async () => {
      const token = encodeBookingToken({
        bookingType: 'standard',
        slotLockId: 12345,
        restaurantId: 2827,
        diningAreaId: 1,
        partySize: 5,
        date: '2026-05-01',
        time: '20:45',
        reservationToken: 'rt',
        slotHash: 'sh',
        paymentCard: { id: 'card_real', last4: '4242', expiryMmYy: '1028', provider: 'spreedly' },
        ccRequired: true,
        issuedAt: '2026-04-21T00:00:00Z',
      });

      mockFetchHtml.mockResolvedValue(
        htmlWith({
          header: {
            userProfile: {
              firstName: 'Test',
              lastName: 'User',
              email: 'test@example.com',
              mobilePhoneNumber: { number: '5551234567', countryId: 'US' },
              countryId: 'US',
            },
          },
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [],
          },
        })
      );
      mockFetchJson.mockResolvedValue({
        success: false,
        errorCode: 'SLOT_LOCK_EXPIRED',
        errorMessage: 'slot lock expired',
      });

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 5,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
        booking_token: token,
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/slot lock expired/i);
      expect(text).toMatch(/opentable_find_slots/);
    });
  });

  describe('opentable_book — Experience-mandatory slot', () => {
    it('with a token: skips slot-lock, submits make-reservation with experience fields', async () => {
      const token = encodeBookingToken({
        slotLockId: 9999,
        restaurantId: 278896,
        diningAreaId: 21881,
        partySize: 5,
        date: '2026-06-25',
        time: '18:00',
        reservationToken: 'tok',
        slotHash: '431673495',
        paymentCard: null,
        ccRequired: false,
        issuedAt: new Date().toISOString(),
        bookingType: 'experience',
        experienceId: 514735,
      });

      // fetchProfile reads dining-dashboard via fetchHtml — wire that up.
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          header: {
            userProfile: {
              firstName: 'A',
              lastName: 'B',
              email: 'a@b.c',
              mobilePhoneNumber: { number: '5550000', countryId: 'US' },
              countryId: 'US',
            },
          },
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [],
          },
        })
      );

      let makeBody: Record<string, unknown> | undefined;
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path === '/dapi/booking/make-reservation') {
          makeBody = init?.body as Record<string, unknown>;
          return {
            confirmationNumber: 8675309,
            reservationId: 1,
            securityToken: 'sec',
            success: true,
          };
        }
        throw new Error(`unexpected POST: ${path}`);
      });

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        booking_token: token,
      });

      expect(result.isError).toBeFalsy();
      expect(makeBody).toBeDefined();
      expect(makeBody!.experienceId).toBe(514735);
      expect(makeBody!.reservationType).toBe('Experience');
      // tableCategory belongs on the slot-lock body, not on make-reservation
      // — the REST endpoint 400s with "tableCategory is not allowed" if
      // included. Verified live 2026-05-21.
      expect(makeBody!.tableCategory).toBeUndefined();
      // experienceVersion threads through from the token (book_preview reads
      // it from the parsed booking-details-state).
      expect(makeBody!.experienceVersion).toBeDefined();
      // Slot-lock must NOT have fired — token path skips re-lock.
      expect(mockFetchJson).toHaveBeenCalledTimes(1);
      const json = JSON.parse((result.content[0] as { text: string }).text);
      expect(json.confirmation_number).toBe(8675309);
      expect(json.booking_type).toBe('experience_mandatory');
    });

    it('without a token: refuses Experience slots (preview-first gating)', async () => {
      // The handler should reject before any fetch fires.
      mockFetchHtml.mockRejectedValue(new Error('should not be called'));
      mockFetchJson.mockRejectedValue(new Error('should not be called'));

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        experience_ids: [514735], // signals Experience without a token
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/book_preview/);
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('refuses an Experience token when caller-provided experience_id mismatches the token', async () => {
      mockFetchHtml.mockRejectedValue(new Error('should not be called'));
      mockFetchJson.mockRejectedValue(new Error('should not be called'));

      const token = encodeBookingToken({
        slotLockId: 9999,
        restaurantId: 278896,
        diningAreaId: 21881,
        partySize: 5,
        date: '2026-06-25',
        time: '18:00',
        reservationToken: 'tok',
        slotHash: '431673495',
        paymentCard: null,
        ccRequired: false,
        issuedAt: new Date().toISOString(),
        bookingType: 'experience',
        experienceId: 514735,
      });

      const result = await callConfirmed('opentable_book', {
        restaurant_id: 278896,
        date: '2026-06-25',
        time: '18:00',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '431673495',
        dining_area_id: 21881,
        booking_token: token,
        experience_id: 627696, // ← drifted from the token's 514735
      });

      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/booking_token was issued for a different reservation/);
      expect(text).toMatch(/experience_id/);
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });
  });

  describe('opentable_modify_preview', () => {
    // Splice the modifyReservation block onto the existing Experience
    // fixture rather than maintaining a third near-duplicate fixture file.
    const modifyState = {
      ...(fixture('booking-details-state-experience.json') as object),
      modifyReservation: fixture('modify-reservation-block.json'),
    };

    describe("Experience-mandatory slot (Pasqual's style)", () => {
      it('builds the /booking/details URL with confirmationNumber + securityToken + isModify=true + Experience params, slot-locks, returns modify_token', async () => {
        mockFetchHtml.mockResolvedValue(htmlWith(modifyState));
        mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
          if (path.includes('opname=BookDetailsExperienceSlotLock')) {
            return {
              data: { lockExperienceSlot: { success: true, slotLock: { slotLockId: 8888 } } },
              __observed: init?.body,
            };
          }
          throw new Error(`unexpected POST: ${path}`);
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 278896,
          confirmation_number: 10001,
          security_token: '01abc',
          date: '2026-06-25',
          time: '19:15',
          party_size: 5,
          reservation_token: 'tok',
          slot_hash: '4444',
          dining_area_id: 21881,
          experience_id: 514735,
        });

        // URL contains all three modify markers + Experience params
        const htmlUrl = mockFetchHtml.mock.calls[0][0] as string;
        expect(htmlUrl).toContain('confirmationNumber=10001');
        expect(htmlUrl).toContain('securityToken=01abc');
        expect(htmlUrl).toContain('isModify=true');
        expect(htmlUrl).toContain('selectedExperience=514735');
        expect(htmlUrl).toContain('st=Experience');

        // Result shape
        expect(result.isError).toBeFalsy();
        const json = JSON.parse((result.content[0] as { text: string }).text);
        expect(json.booking_type).toBe('experience_mandatory');
        expect(json.existing_reservation).toEqual({
          confirmation_number: 10001,
          restaurant_id: 278896,
          // Enriched from modifyReservation block in the SSR state — lets
          // the agent phrase "moving your booking from June 25 18:00 → 19:15".
          date: '2026-06-25',
          time: '18:00',
          party_size: 5,
          dining_area_id: 21881,
        });
        expect(json.reservation).toMatchObject({
          date: '2026-06-25',
          time: '19:15',
          party_size: 5,
        });

        // Token carries existing-reservation identity + new slot routing info
        const decoded = decodeBookingToken(json.modify_token);
        expect(decoded.existingConfirmationNumber).toBe(10001);
        expect(decoded.existingSecurityToken).toBe('01abc');
        expect(decoded.bookingType).toBe('experience');
        expect(decoded.experienceId).toBe(514735);
      });
      it('refuses an experience_id the booking-details page does not list, before slot-lock', async () => {
        mockFetchHtml.mockResolvedValue(htmlWith(modifyState));
        mockFetchJson.mockRejectedValue(new Error('slot-lock should not be called'));

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 278896,
          confirmation_number: 10001,
          security_token: '01abc',
          date: '2026-06-25',
          time: '19:15',
          party_size: 5,
          reservation_token: 'tok',
          slot_hash: '4444',
          dining_area_id: 21881,
          experience_id: 999999,
        });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain('999999');
        expect(mockFetchJson).not.toHaveBeenCalled();
      });
    });

    describe('Standard slot', () => {
      it('builds the /booking/details URL with modify markers, slot-locks via Standard op, returns modify_token', async () => {
        mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
        mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
          if (path.includes('opname=BookDetailsStandardSlotLock')) {
            return {
              data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
              __observed: init?.body,
            };
          }
          throw new Error(`unexpected POST: ${path}`);
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 1272781,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-05',
          time: '20:00',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        const htmlUrl = mockFetchHtml.mock.calls[0][0] as string;
        expect(htmlUrl).toContain('confirmationNumber=11111');
        expect(htmlUrl).toContain('securityToken=02xyz');
        expect(htmlUrl).toContain('isModify=true');
        expect(htmlUrl).not.toContain('st=Experience');
        // Same Standard slot-lock input as the page (slotAvailabilityToken
        // included), from the isolated world.
        const lockInit = mockFetchJson.mock.calls[0][1] as {
          body: { variables: { input: Record<string, unknown> } };
        };
        expect(lockInit).not.toHaveProperty('inPage');
        expect(lockInit.body.variables.input).toMatchObject({
          slotAvailabilityToken: 'tok',
          slotHash: 'h',
          diningAreaId: 1,
        });

        const json = JSON.parse((result.content[0] as { text: string }).text);
        expect(json.booking_type).toBe('instant');
        expect(json.existing_reservation.confirmation_number).toBe(11111);
        const decoded = decodeBookingToken(json.modify_token);
        expect(decoded.bookingType).toBe('standard');
        expect(decoded.existingConfirmationNumber).toBe(11111);
      });
    });

    describe('dining_area_id auto-resolution (same helper as book_preview)', () => {
      it('resolves dining_area_id from /booking/details when omitted', async () => {
        // no-cc fixture's diningAreasBySeating = [{ diningAreaId: 48750, default }]
        mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
        mockFetchJson.mockResolvedValue({
          data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 1272781,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-05',
          time: '20:00',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          // dining_area_id omitted
        });

        expect(result.isError).toBeFalsy();
        const url = mockFetchHtml.mock.calls[0][0] as string;
        expect(url).not.toContain('diningAreaId=');
        const lockBody = (mockFetchJson.mock.calls[0][1] as {
          body: { variables: { input: { diningAreaId: number } } };
        }).body;
        expect(lockBody.variables.input.diningAreaId).toBe(48750);
        const json = JSON.parse((result.content[0] as { text: string }).text);
        expect(json.reservation.dining_area_id).toBe(48750);
        expect(decodeBookingToken(json.modify_token).diningAreaId).toBe(48750);
      });

      it('errors clearly when omitted and the page has no dining areas', async () => {
        const state = fixture('booking-details-state-no-cc.json') as {
          timeSlot: Record<string, unknown>;
        };
        mockFetchHtml.mockResolvedValue(
          htmlWith({ ...state, timeSlot: { ...state.timeSlot, diningAreasBySeating: [] } })
        );
        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 1272781,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-05',
          time: '20:00',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
        });
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/dining_area_id/);
        expect(mockFetchJson).not.toHaveBeenCalled();
      });
    });

    describe('same-day move (existing reservation excluded from conflict check)', () => {
      it('does not throw when the only conflict on new_date is the existing reservation being moved', async () => {
        const stateWithSelfConflict = {
          ...(fixture('booking-details-state-no-cc.json') as object),
          upcomingReservationConflicts: [
            {
              dateTime: '2026-05-05T18:00',
              confirmationNumber: 11111, // ← same as the existing one
              partySize: 2,
              restaurant: { restaurantId: 1272781, name: 'X' },
            },
          ],
        };
        mockFetchHtml.mockResolvedValue(htmlWith(stateWithSelfConflict));
        mockFetchJson.mockImplementation(async (path: string) => {
          if (path.includes('opname=BookDetailsStandardSlotLock')) {
            return { data: { lockSlot: { success: true, slotLock: { slotLockId: 1 } } } };
          }
          throw new Error(`unexpected POST: ${path}`);
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 1272781,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-05',
          time: '20:00',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        expect(result.isError).toBeFalsy();
      });

      it('still throws if a DIFFERENT same-day reservation exists', async () => {
        const stateWithOtherConflict = {
          ...(fixture('booking-details-state-no-cc.json') as object),
          upcomingReservationConflicts: [
            {
              dateTime: '2026-05-05T13:00',
              confirmationNumber: 99999, // ← different reservation
              partySize: 4,
              restaurant: { restaurantId: 5, name: 'Brunch Spot' },
            },
          ],
        };
        mockFetchHtml.mockResolvedValue(htmlWith(stateWithOtherConflict));

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 1272781,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-05',
          time: '20:00',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/two reservations on the same day/i);
      });
    });

    describe('CC re-hold surface', () => {
      it('throws "No default payment method" when the new slot is CC-required and no card is on file', async () => {
        // CC-required fixture with the wallet.savedCards array forced empty.
        const ccState = fixture('booking-details-state-cc.json') as {
          wallet?: { savedCards?: unknown[]; selectedPaymentCardId?: string | null };
        };
        const stateWithNoCard = {
          ...ccState,
          wallet: { savedCards: [], selectedPaymentCardId: null },
        };
        mockFetchHtml.mockResolvedValue(htmlWith(stateWithNoCard));
        mockFetchJson.mockImplementation(async () => {
          throw new Error('slot-lock should not be reached');
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 2827,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-01',
          time: '20:45',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/No default payment method/);
        expect(mockFetchJson).not.toHaveBeenCalled();
      });

      it('book_preview refuses with a clear error when every saved card is expired or inactive (fleet-audit #631)', async () => {
        const ccState = fixture('booking-details-state-cc.json') as Record<string, unknown>;
        mockFetchHtml.mockResolvedValue(htmlWith({
          ...ccState,
          wallet: {
            savedCards: [
              { cardId: 'card_x', last4: '1111', type: 'Visa', default: true, active: true, expiryMonth: 1, expiryYear: 2020, expired: true },
            ],
            selectedPaymentCardId: 'card_x',
          },
        }));
        mockFetchJson.mockImplementation(async () => {
          throw new Error('slot-lock should not be reached');
        });

        const result = await harness.callTool('opentable_book_preview', {
          restaurant_id: 2827,
          date: '2026-05-01',
          time: '20:45',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/expired or inactive/);
        expect(mockFetchJson).not.toHaveBeenCalled();
      });

      it('populates payment_method + a "re-held only" charges_at_booking description when the new slot is CC-required', async () => {
        mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-cc.json')));
        mockFetchJson.mockImplementation(async (path: string) => {
          if (path.includes('opname=BookDetailsStandardSlotLock')) {
            return { data: { lockSlot: { success: true, slotLock: { slotLockId: 6666 } } } };
          }
          throw new Error(`unexpected POST: ${path}`);
        });

        const result = await harness.callTool('opentable_modify_preview', {
          restaurant_id: 2827,
          confirmation_number: 11111,
          security_token: '02xyz',
          date: '2026-05-01',
          time: '20:45',
          party_size: 2,
          reservation_token: 'tok',
          slot_hash: 'h',
          dining_area_id: 1,
        });

        expect(result.isError).toBeFalsy();
        const json = JSON.parse((result.content[0] as { text: string }).text);
        expect(json.cc_required).toBe(true);
        expect(json.payment_method).toMatchObject({
          brand: expect.any(String),
          last4: expect.any(String),
        });
        // The "re-held only" copy distinguishes modify from a fresh book
        // (where the same string would say "held only" without the "re-").
        expect(json.charges_at_booking.description).toMatch(/re-held/);
      });
    });
  });

  describe('opentable_modify', () => {
    it('with a modify token: submits make-reservation with isModify: true and the existing reservationId', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          header: {
            userProfile: {
              firstName: 'A',
              lastName: 'B',
              email: 'a@b.c',
              mobilePhoneNumber: { number: '5550000', countryId: 'US' },
              countryId: 'US',
            },
          },
          diningDashboard: {
            upcomingReservations: [],
            pastReservations: [],
          },
        })
      );
      let makeBody: Record<string, unknown> | null = null;
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: Record<string, unknown> }) => {
        if (path === '/dapi/booking/make-reservation') {
          makeBody = init?.body ?? null;
          return { confirmationNumber: 10001, reservationId: 900000001, securityToken: 'sec2', success: true };
        }
        throw new Error(`unexpected POST: ${path}`);
      });

      const token = encodeBookingToken({
        slotLockId: 8888, restaurantId: 278896, diningAreaId: 21881,
        partySize: 5, date: '2026-06-25', time: '19:15',
        reservationToken: 'tok', slotHash: '4444',
        paymentCard: { id: 'card-1', last4: '4242', expiryMmYy: '1028', provider: 'spreedly' },
        ccRequired: true,
        issuedAt: new Date().toISOString(),
        bookingType: 'experience', experienceId: 514735, experienceVersion: 7,
        existingConfirmationNumber: 10001,
        existingSecurityToken: '01abc',
      });

      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 278896,
        confirmation_number: 10001,
        security_token: '01abc',
        date: '2026-06-25',
        time: '19:15',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '4444',
        dining_area_id: 21881,
        modify_token: token,
        experience_id: 514735,
      });

      expect(result.isError).toBeFalsy();
      expect(makeBody!.isModify).toBe(true);
      // make-reservation modify identity = isModify + securityToken + confnumber.
      // reservationId is explicitly NOT allowed (live: 400 "reservationId
      // is not allowed"). gpid stays in the token for tamper-check purposes
      // but never goes on the wire.
      expect(makeBody!.reservationId).toBeUndefined();
      expect(makeBody!.securityToken).toBe('01abc');
      expect(makeBody!.confnumber).toBe(10001);
      expect(makeBody!.experienceId).toBe(514735);
      expect(makeBody!.experienceVersion).toBe(7);
      expect(makeBody!.reservationType).toBe('Experience');
      const json = JSON.parse((result.content[0] as { text: string }).text);
      expect(json.confirmation_number).toBe(10001);
      expect(json.was_modified).toBe(true);
      expect(json.booking_type).toBe('experience_mandatory');
    });

    it('uses the token dining area + tcAccepted when dining_area_id is omitted', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith({
          header: {
            userProfile: {
              firstName: 'A',
              lastName: 'B',
              email: 'a@b.c',
              mobilePhoneNumber: { number: '5550000', countryId: 'US' },
              countryId: 'US',
            },
          },
          diningDashboard: { upcomingReservations: [], pastReservations: [] },
        })
      );
      let makeBody: Record<string, unknown> | null = null;
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: Record<string, unknown> }) => {
        if (path === '/dapi/booking/make-reservation') {
          makeBody = init?.body ?? null;
          return { confirmationNumber: 47190, reservationId: 1, securityToken: 'sec2', success: true };
        }
        throw new Error(`unexpected POST: ${path}`);
      });

      const token = encodeBookingToken({
        slotLockId: 139630438, restaurantId: 985138, diningAreaId: 1,
        partySize: 2, date: '2026-10-13', time: '17:45',
        reservationToken: 'tok', slotHash: '4444',
        paymentCard: { id: 'card-1', last4: '4242', expiryMmYy: '1028', provider: 'spreedly' },
        ccRequired: true,
        issuedAt: new Date().toISOString(),
        bookingType: 'standard',
        tcAccepted: true,
        existingConfirmationNumber: 47190,
        existingSecurityToken: 'existing-token-placeholder',
      });

      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 985138,
        confirmation_number: 47190,
        security_token: 'existing-token-placeholder',
        date: '2026-10-13',
        time: '17:45',
        party_size: 2,
        reservation_token: 'tok',
        slot_hash: '4444',
        modify_token: token,
        // dining_area_id omitted — the token is authoritative
      });

      expect(result.isError).toBeFalsy();
      expect(makeBody!.diningAreaId).toBe(1);
      expect(makeBody!.slotLockId).toBe(139630438);
      expect(makeBody!.tcAccepted).toBe(true);
      expect(makeBody!.isModify).toBe(true);
      expect(makeBody!.confnumber).toBe(47190);
      expect(mockFetchJson.mock.calls[0][1]).not.toHaveProperty('inPage');
    });

    it('refuses when a restated dining_area_id diverges from the token', async () => {
      const token = encodeBookingToken({
        slotLockId: 1, restaurantId: 985138, diningAreaId: 1,
        partySize: 2, date: '2026-10-13', time: '17:45',
        reservationToken: 'tok', slotHash: '4444',
        paymentCard: null, ccRequired: false,
        issuedAt: new Date().toISOString(),
        bookingType: 'standard',
        existingConfirmationNumber: 47190,
        existingSecurityToken: 'existing-token-placeholder',
      });
      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 985138,
        confirmation_number: 47190,
        security_token: 'existing-token-placeholder',
        date: '2026-10-13',
        time: '17:45',
        party_size: 2,
        reservation_token: 'tok',
        slot_hash: '4444',
        dining_area_id: 99,
        modify_token: token,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('refuses without a modify_token', async () => {
      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 278896,
        confirmation_number: 10001,
        security_token: '01abc',
        date: '2026-06-25',
        time: '19:15',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '4444',
        dining_area_id: 21881,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/modify_preview/);
    });

    it('refuses a book_preview token (no existingConfirmationNumber)', async () => {
      const bookToken = encodeBookingToken({
        slotLockId: 9999, restaurantId: 278896, diningAreaId: 21881,
        partySize: 5, date: '2026-06-25', time: '19:15',
        reservationToken: 'tok', slotHash: '4444',
        paymentCard: null, ccRequired: false,
        issuedAt: new Date().toISOString(),
        bookingType: 'experience', experienceId: 514735, experienceVersion: 7,
      });

      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 278896,
        confirmation_number: 10001,
        security_token: '01abc',
        date: '2026-06-25',
        time: '19:15',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '4444',
        dining_area_id: 21881,
        modify_token: bookToken,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/book_preview.*not.*opentable_modify_preview/i);
    });

    it('refuses when caller confirmation_number diverges from the token', async () => {
      const token = encodeBookingToken({
        slotLockId: 8888, restaurantId: 278896, diningAreaId: 21881,
        partySize: 5, date: '2026-06-25', time: '19:15',
        reservationToken: 'tok', slotHash: '4444',
        paymentCard: null, ccRequired: false,
        issuedAt: new Date().toISOString(),
        bookingType: 'experience', experienceId: 514735, experienceVersion: 7,
        existingConfirmationNumber: 10001,
        existingSecurityToken: '01abc',
      });

      const result = await callConfirmed('opentable_modify', {
        restaurant_id: 278896,
        confirmation_number: 99999, // ← drifted
        security_token: '01abc',
        date: '2026-06-25',
        time: '19:15',
        party_size: 5,
        reservation_token: 'tok',
        slot_hash: '4444',
        dining_area_id: 21881,
        modify_token: token,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
    });
  });

  describe('database_region plumbing (non-NA restaurants)', () => {
    it('find_slots defaults databaseRegion to NA when omitted', async () => {
      mockGraphqlQuery.mockResolvedValue({ availability: [] });
      await harness.callTool('opentable_find_slots', {
        restaurant_id: 42,
        date: '2026-05-01',
        time: '19:00',
        party_size: 2,
      });
      const variables = mockGraphqlQuery.mock.calls[0][1] as { databaseRegion: string };
      expect(variables.databaseRegion).toBe('NA');
    });

    it('find_slots threads a caller-supplied database_region onto the availability variables', async () => {
      mockGraphqlQuery.mockResolvedValue({ availability: [] });
      await harness.callTool('opentable_find_slots', {
        restaurant_id: 141537,
        date: '2026-05-01',
        time: '21:00',
        party_size: 2,
        database_region: 'EU',
      });
      const variables = mockGraphqlQuery.mock.calls[0][1] as { databaseRegion: string };
      expect(variables.databaseRegion).toBe('EU');
    });

    it('book_preview threads database_region onto the slot-lock input', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-no-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      await harness.callTool('opentable_book_preview', {
        restaurant_id: 141537,
        date: '2026-05-01',
        time: '21:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
        database_region: 'EU',
      });

      const lockBody = (mockFetchJson.mock.calls[0][1] as {
        body: { variables: { input: { databaseRegion: string } } };
      }).body;
      expect(lockBody.variables.input.databaseRegion).toBe('EU');
    });

    it('book_preview slot-lock defaults databaseRegion to NA when omitted', async () => {
      mockFetchHtml.mockResolvedValue(
        htmlWith(fixture('booking-details-state-no-cc.json'))
      );
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } },
      });

      await harness.callTool('opentable_book_preview', {
        restaurant_id: 2827,
        date: '2026-05-01',
        time: '20:45',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
      });

      const lockBody = (mockFetchJson.mock.calls[0][1] as {
        body: { variables: { input: { databaseRegion: string } } };
      }).body;
      expect(lockBody.variables.input.databaseRegion).toBe('NA');
    });

    it('cancel threads database_region onto the cancel input', async () => {
      mockFetchJson.mockResolvedValue({
        data: { cancelReservation: { statusCode: 200, data: { reservationState: 'CANCELLED' } } },
      });
      await callConfirmed('opentable_cancel', {
        restaurant_id: 141537,
        confirmation_number: 12345,
        security_token: 'tok',
        database_region: 'EU',
      });
      const init = mockFetchJson.mock.calls[0][1] as {
        body: { variables: { input: { databaseRegion: string } } };
      };
      expect(init.body.variables.input.databaseRegion).toBe('EU');
    });

    it('cancel is issued from the isolated world — no inPage flag', async () => {
      // 0.18.1 flagged CancelReservation `inPage` to dodge a 403 that turned
      // out to be a relay tab without a CSRF token (see
      // transport-fetchproxy.test.ts). The flag hands page script the
      // request, so it stays off.
      mockFetchJson.mockResolvedValue({
        data: { cancelReservation: { statusCode: 200, data: { reservationState: 'CANCELLED' } } },
      });
      await callConfirmed('opentable_cancel', {
        restaurant_id: 42,
        confirmation_number: 12345,
        security_token: 'tok',
      });
      expect(mockFetchJson.mock.calls[0][1]).not.toHaveProperty('inPage');
    });

    it('cancel defaults databaseRegion to NA when omitted', async () => {
      mockFetchJson.mockResolvedValue({
        data: { cancelReservation: { statusCode: 200, data: { reservationState: 'CANCELLED' } } },
      });
      await callConfirmed('opentable_cancel', {
        restaurant_id: 42,
        confirmation_number: 12345,
        security_token: 'tok',
      });
      const init = mockFetchJson.mock.calls[0][1] as {
        body: { variables: { input: { databaseRegion: string } } };
      };
      expect(init.body.variables.input.databaseRegion).toBe('NA');
    });

    it('book (no-token path) threads database_region onto the slot-lock input', async () => {
      // databaseRegion is only load-bearing on the no-token path — the token
      // path skips the slot-lock entirely.
      const bookUserState = {
        header: {
          userProfile: {
            firstName: 'Test',
            lastName: 'User',
            email: 'test@example.com',
            mobilePhoneNumber: { number: '5551234567', countryId: 'US' },
            countryId: 'US',
          },
        },
        diningDashboard: { upcomingReservations: [], pastReservations: [] },
      };
      mockFetchHtml
        .mockResolvedValueOnce(htmlWith(fixture('booking-details-state-no-cc.json')))
        .mockResolvedValueOnce(htmlWith(fixture('booking-details-state-no-cc.json')))
        .mockResolvedValueOnce(htmlWith(bookUserState));
      let slotLockBody: { variables: { input: { databaseRegion: string } } } | undefined;
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path.includes('SlotLock')) {
          slotLockBody = init?.body as typeof slotLockBody;
          return { data: { lockSlot: { success: true, slotLock: { slotLockId: 5555 } } } };
        }
        if (path.includes('make-reservation')) {
          return {
            success: true,
            reservationId: 1,
            confirmationNumber: 222,
            securityToken: 'st',
            points: 0,
            partnerScaRequired: false,
          };
        }
        throw new Error(`unexpected fetchJson path: ${path}`);
      });

      await callConfirmed('opentable_book', {
        restaurant_id: 141537,
        date: '2026-05-01',
        time: '21:00',
        party_size: 2,
        reservation_token: 'rt',
        slot_hash: 'sh',
        dining_area_id: 1,
        database_region: 'EU',
      });

      expect(slotLockBody?.variables.input.databaseRegion).toBe('EU');
    });

    it('modify_preview threads database_region onto the slot-lock input', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
      let slotLockBody: { variables: { input: { databaseRegion: string } } } | undefined;
      mockFetchJson.mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path.includes('opname=BookDetailsStandardSlotLock')) {
          slotLockBody = init?.body as typeof slotLockBody;
          return { data: { lockSlot: { success: true, slotLock: { slotLockId: 7777 } } } };
        }
        throw new Error(`unexpected POST: ${path}`);
      });

      await harness.callTool('opentable_modify_preview', {
        restaurant_id: 141537,
        confirmation_number: 11111,
        security_token: '02xyz',
        date: '2026-05-05',
        time: '20:00',
        party_size: 2,
        reservation_token: 'tok',
        slot_hash: 'h',
        dining_area_id: 1,
        database_region: 'EU',
      });

      expect(slotLockBody?.variables.input.databaseRegion).toBe('EU');
    });
  });

  describe('confirm-gate (book / modify / cancel)', () => {
    const bookArgs = {
      restaurant_id: 2827, date: '2026-05-01', time: '20:45', party_size: 5,
      reservation_token: 'rt', slot_hash: 'sh',
    };
    const bookToken = () => encodeBookingToken({
      bookingType: 'standard', slotLockId: 12345, restaurantId: 2827, diningAreaId: 1,
      partySize: 5, date: '2026-05-01', time: '20:45', reservationToken: 'rt', slotHash: 'sh',
      paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
      display: { restaurantName: 'Rowes Wharf Sea Grille' },
    });
    const modifyArgs = (modify_token: string) => ({
      restaurant_id: 278896, confirmation_number: 10001, security_token: '01abc',
      date: '2026-06-25', time: '19:15', party_size: 5,
      reservation_token: 'tok', slot_hash: '4444', modify_token,
    });
    const modifyToken = () => encodeBookingToken({
      slotLockId: 8888, restaurantId: 278896, diningAreaId: 21881,
      partySize: 5, date: '2026-06-25', time: '19:15',
      reservationToken: 'tok', slotHash: '4444', paymentCard: null, ccRequired: false,
      issuedAt: new Date().toISOString(), bookingType: 'standard',
      existingConfirmationNumber: 10001, existingSecurityToken: '01abc',
      display: {
        restaurantName: 'Testeria', existingDate: '2026-06-25', existingTime: '18:00', existingPartySize: 4,
      },
    });
    const cancelArgs = { restaurant_id: 123, confirmation_number: 555, security_token: 'st' };
    const profileHtml = htmlWith({
      header: {
        userProfile: {
          firstName: 'A', lastName: 'B', email: 'a@b.c',
          mobilePhoneNumber: { number: '5550000', countryId: 'US' }, countryId: 'US',
        },
      },
      diningDashboard: { upcomingReservations: [], pastReservations: [] },
    });
    const makeReservationOk = () =>
      mockFetchJson.mockImplementation(async (path: string) => {
        if (path === '/dapi/booking/make-reservation') {
          return { confirmationNumber: 10001, reservationId: 1, securityToken: 'sec2', success: true };
        }
        throw new Error(`unexpected POST: ${path}`);
      });
    const cancelOk = () =>
      mockFetchJson.mockResolvedValue({
        data: { cancelReservation: { statusCode: 200, data: { reservationState: 'CANCELLED' } } },
      });
    const makeCalls = () =>
      mockFetchJson.mock.calls.filter(([path]) => path === '/dapi/booking/make-reservation').length;

    const savedEnv = { ...process.env };
    afterEach(() => {
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    });

    it('opentable_book phase 1 (token path) returns a confirmation-required preview and makes NO network call', async () => {
      const result = parseToolResult(await harness.callTool('opentable_book', {
        ...bookArgs, booking_token: bookToken(),
      })) as GateResult;
      expect(result.status).toBe('confirmation-required');
      expect(result.dispatched).toBe(false);
      expect(result.confirmToken).toEqual(expect.any(String));
      expect(result.preview).toMatchObject({
        action: 'Book a table for 5 at Rowes Wharf Sea Grille on 2026-05-01 at 20:45 — no card required',
        willSend: {
          restaurant: 'Rowes Wharf Sea Grille', restaurant_id: 2827,
          date: '2026-05-01', time: '20:45', party_size: 5,
        },
        note: expect.stringMatching(/cancellation policy/),
      });
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book phase 1 (no token) reads the booking page but writes nothing', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(fixture('booking-details-state-no-cc.json')));
      const result = parseToolResult(await harness.callTool('opentable_book', {
        restaurant_id: 123, date: '2026-08-01', time: '19:30', party_size: 2,
        reservation_token: 'rt', slot_hash: 'sh',
      })) as GateResult;
      expect(result.status).toBe('confirmation-required');
      expect(result.dispatched).toBe(false);
      expect(mockFetchHtml).toHaveBeenCalledTimes(1);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book phase 2 with the confirmToken books exactly once', async () => {
      mockFetchHtml.mockResolvedValue(profileHtml);
      makeReservationOk();
      const result = await callConfirmed('opentable_book', { ...bookArgs, booking_token: bookToken() });
      expect(result.isError).toBeFalsy();
      expect(makeCalls()).toBe(1);
    });

    it('opentable_modify phase 1 returns a confirmation-required preview and makes NO network call', async () => {
      const result = parseToolResult(
        await harness.callTool('opentable_modify', modifyArgs(modifyToken()))
      ) as GateResult;
      expect(result.status).toBe('confirmation-required');
      expect(result.preview).toMatchObject({
        action: 'Change reservation 10001 at Testeria from 2026-06-25 at 18:00 (party of 4) to 2026-06-25 at 19:15 (party of 5) — no card required',
        willSend: {
          restaurant: 'Testeria', restaurant_id: 278896, confirmation_number: 10001,
          date: '2026-06-25', time: '19:15', party_size: 5,
        },
        note: expect.stringMatching(/re-hold/),
      });
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_modify phase 2 with the confirmToken modifies exactly once', async () => {
      mockFetchHtml.mockResolvedValue(profileHtml);
      makeReservationOk();
      const result = await callConfirmed('opentable_modify', modifyArgs(modifyToken()));
      expect(result.isError).toBeFalsy();
      expect(makeCalls()).toBe(1);
    });

    it('opentable_cancel phase 1 returns a confirmation-required preview and writes nothing', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith({
        diningDashboard: { upcomingReservations: [], pastReservations: [] },
      }));
      const result = parseToolResult(await harness.callTool('opentable_cancel', cancelArgs)) as GateResult;
      expect(result.status).toBe('confirmation-required');
      expect(result.preview).toMatchObject({
        action: 'Cancel reservation 555 at restaurant 123',
        willSend: { restaurant_id: 123, confirmation_number: 555 },
        note: expect.stringMatching(/fee/),
      });
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_cancel phase 2 with the confirmToken cancels exactly once', async () => {
      cancelOk();
      const result = await callConfirmed('opentable_cancel', cancelArgs);
      expect(result.isError).toBeFalsy();
      expect((parseToolResult(result) as { cancelled: boolean }).cancelled).toBe(true);
      expect(mockFetchJson).toHaveBeenCalledTimes(1);
    });

    it('a guard refuses before asking (book: Experience slot without booking_token)', async () => {
      const result = await harness.callTool('opentable_book', { ...bookArgs, experience_ids: [7] });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/Experience-mandatory/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('replaying a used confirmToken is refused as TOKEN_REUSED and does not cancel again', async () => {
      cancelOk();
      const phaseOne = parseToolResult(await harness.callTool('opentable_cancel', cancelArgs)) as GateResult;
      const withToken = { ...cancelArgs, confirmToken: phaseOne.confirmToken };
      expect((await harness.callTool('opentable_cancel', withToken)).isError).toBeFalsy();
      expect(mockFetchJson).toHaveBeenCalledTimes(1);

      const replay = await harness.callTool('opentable_cancel', withToken);
      expect(replay.isError).toBe(true);
      expect((parseToolResult(replay) as GateResult).error).toBe('TOKEN_REUSED');
      expect(mockFetchJson).toHaveBeenCalledTimes(1);
    });

    it('changing an argument between the phases is refused as DRAFT_CHANGED and does not write', async () => {
      const phaseOne = parseToolResult(await harness.callTool('opentable_book', {
        ...bookArgs, booking_token: bookToken(),
      })) as GateResult;
      // database_region isn't tamper-checked against the booking_token, so
      // only the confirmToken binding catches this change.
      const result = await harness.callTool('opentable_book', {
        ...bookArgs, database_region: 'EU', booking_token: bookToken(), confirmToken: phaseOne.confirmToken,
      });
      expect(result.isError).toBe(true);
      const body = parseToolResult(result) as GateResult;
      expect(body.error).toBe('DRAFT_CHANGED');
      expect(body.dispatched).toBe(false);
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('a client that accepts the elicitation prompt modifies without a token', async () => {
      const elicited = await createTestHarness(
        (server) => registerReservationTools(server, mockClient),
        { elicitation: async () => ({ action: 'accept', content: { confirmed: true } }) },
      );
      try {
        mockFetchHtml.mockResolvedValue(profileHtml);
        makeReservationOk();
        const result = await elicited.callTool('opentable_modify', modifyArgs(modifyToken()));
        expect(result.isError).toBeFalsy();
        expect(makeCalls()).toBe(1);
      } finally {
        await elicited.close();
      }
    });

    it('the elicitation prompt shows the same summary, willSend and note as the token preview (mcp-utils confirmWrite)', async () => {
      let shown = '';
      const elicited = await createTestHarness(
        (server) => registerReservationTools(server, mockClient),
        { elicitation: async (req) => { shown = JSON.stringify(req); return { action: 'decline' }; } },
      );
      try {
        mockFetchHtml.mockResolvedValue(htmlWith({
          diningDashboard: { upcomingReservations: [], pastReservations: [] },
        }));
        await elicited.callTool('opentable_cancel', cancelArgs);
        expect(shown).toContain('Cancel reservation 555 at restaurant 123');
        expect(shown).toContain('willSend');
        expect(shown).toMatch(/may incur a fee/);
        expect(mockFetchJson).not.toHaveBeenCalled();
      } finally {
        await elicited.close();
      }
    });

    // The elicitation prompt must show the user exactly what the two-step token
    // preview would: same action line, same willSend fields, same note. Compare
    // against the live phase-1 preview rather than restating literals, so a
    // drift between the two paths fails here.
    const expectPromptMatchesPreview = async (name: string, args: Record<string, unknown>) => {
      const { preview } = parseToolResult(await harness.callTool(name, args)) as GateResult & {
        preview: { action: string; willSend: Record<string, unknown>; note: string };
      };
      let message = '';
      const elicited = await createTestHarness(
        (server) => registerReservationTools(server, mockClient),
        {
          elicitation: async (req) => {
            message = (req as { params: { message: string } }).params.message;
            return { action: 'decline' };
          },
        },
      );
      try {
        const result = await elicited.callTool(name, args);
        // confirmWrite renders "<heading>\n<JSON>"; the JSON's `details` is
        // the preview the token path returns.
        const shown = JSON.parse(message.slice(message.indexOf('\n') + 1)) as {
          details: { action: string; willSend: Record<string, unknown>; note: string };
        };
        expect(shown.details).toEqual({
          action: preview.action,
          willSend: preview.willSend,
          note: preview.note,
        });
        // Declined: nothing is written.
        expect(result.isError).toBeFalsy();
        expect(mockFetchHtml).not.toHaveBeenCalled();
        expect(mockFetchJson).not.toHaveBeenCalled();
      } finally {
        await elicited.close();
      }
    };

    it('the opentable_book elicitation prompt shows the same summary, willSend and note as the token preview', async () => {
      await expectPromptMatchesPreview('opentable_book', { ...bookArgs, booking_token: bookToken() });
    });

    it('the opentable_modify elicitation prompt shows the same summary, willSend and note as the token preview', async () => {
      await expectPromptMatchesPreview('opentable_modify', modifyArgs(modifyToken()));
    });

    it('a client that declines the elicitation prompt does not cancel', async () => {
      const elicited = await createTestHarness(
        (server) => registerReservationTools(server, mockClient),
        { elicitation: async () => ({ action: 'decline' }) },
      );
      try {
        cancelOk();
        const result = await elicited.callTool('opentable_cancel', cancelArgs);
        expect(JSON.stringify(result)).not.toMatch(/CANCELLED/);
        expect(mockFetchJson).not.toHaveBeenCalled();
      } finally {
        await elicited.close();
      }
    });

    it('MCP_CONFIRM_MODE=refuse refuses on a client without elicitation and does not book', async () => {
      process.env.MCP_CONFIRM_MODE = 'refuse';
      const result = await harness.callTool('opentable_book', { ...bookArgs, booking_token: bookToken() });
      expect((parseToolResult(result) as GateResult).reason).toBe('confirmation-unsupported');
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });
  });

  describe('confirm prompts name the venue, card and policy (SEC-1)', () => {
    const ccState = fixture('booking-details-state-cc.json');
    const noCcState = fixture('booking-details-state-no-cc.json');
    const lockOk = () =>
      mockFetchJson.mockResolvedValue({
        data: { lockSlot: { success: true, slotLock: { slotLockId: 902203460 } } },
      });
    const previewArgs = {
      restaurant_id: 2827, date: '2026-05-01', time: '20:45', party_size: 5,
      reservation_token: 'rt_xxx', slot_hash: '1663920856', dining_area_id: 1,
    };
    const gateOf = async (name: string, args: Record<string, unknown>) =>
      parseToolResult(await harness.callTool(name, args)) as GateResult;
    const dashboard = (rows: Array<Record<string, unknown>>) =>
      htmlWith({ diningDashboard: { upcomingReservations: rows, pastReservations: [] } });

    it('opentable_book_preview mints a token that carries the venue name, card brand and policy text', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(ccState));
      lockOk();
      const body = parseToolResult(
        await harness.callTool('opentable_book_preview', previewArgs)
      ) as { booking_token: string; restaurant_name: string | null };
      expect(body.restaurant_name).toBe('Rowes Wharf Sea Grille');
      const decoded = decodeBookingToken(body.booking_token);
      expect(decoded.display).toMatchObject({
        restaurantName: 'Rowes Wharf Sea Grille',
        cardBrand: 'Mastercard',
        policy: expect.stringMatching(/\$50 per person/),
      });
      // The wire-shaped card reference is unchanged (no brand leaks into the POST).
      expect(decoded.paymentCard).not.toHaveProperty('brand');
    });

    it('opentable_book with a preview token shows venue, card and policy in the gate — no network', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(ccState));
      lockOk();
      const { booking_token } = parseToolResult(
        await harness.callTool('opentable_book_preview', previewArgs)
      ) as { booking_token: string };
      vi.clearAllMocks();

      const gate = await gateOf('opentable_book', { ...previewArgs, booking_token });
      expect(gate.status).toBe('confirmation-required');
      expect(gate.preview!.action).toBe(
        'Book a table for 5 at Rowes Wharf Sea Grille on 2026-05-01 at 20:45 — holds Mastercard •••• 4242'
      );
      expect(gate.preview!.willSend).toMatchObject({
        restaurant: 'Rowes Wharf Sea Grille',
        restaurant_id: 2827,
        card_hold: 'Mastercard •••• 4242',
        cc_required: true,
        cancellation_policy: expect.stringMatching(/\$50 per person/),
      });
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book refuses a token issued for a different restaurant before asking', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(ccState));
      lockOk();
      const { booking_token } = parseToolResult(
        await harness.callTool('opentable_book_preview', previewArgs)
      ) as { booking_token: string };
      vi.clearAllMocks();
      const result = await harness.callTool('opentable_book', {
        ...previewArgs, restaurant_id: 9999, booking_token,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book with a token that lacks the venue name looks the name up (GET only)', async () => {
      const legacy = encodeBookingToken({
        bookingType: 'standard', slotLockId: 1, restaurantId: 2827, diningAreaId: 1,
        partySize: 5, date: '2026-05-01', time: '20:45', reservationToken: 'rt', slotHash: 'sh',
        paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
      });
      mockFetchHtml.mockResolvedValue(
        htmlWith({ restaurantProfile: { restaurant: { restaurantId: 2827, name: 'Looked Up Grill' } } })
      );
      const gate = await gateOf('opentable_book', {
        restaurant_id: 2827, date: '2026-05-01', time: '20:45', party_size: 5,
        reservation_token: 'rt', slot_hash: 'sh', booking_token: legacy,
      });
      expect(gate.preview!.action).toBe(
        'Book a table for 5 at Looked Up Grill on 2026-05-01 at 20:45 — no card required'
      );
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book says so when the venue name cannot be resolved', async () => {
      const legacy = encodeBookingToken({
        bookingType: 'standard', slotLockId: 1, restaurantId: 2827, diningAreaId: 1,
        partySize: 5, date: '2026-05-01', time: '20:45', reservationToken: 'rt', slotHash: 'sh',
        paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
      });
      mockFetchHtml.mockRejectedValue(new Error('offline'));
      const gate = await gateOf('opentable_book', {
        restaurant_id: 2827, date: '2026-05-01', time: '20:45', party_size: 5,
        reservation_token: 'rt', slot_hash: 'sh', booking_token: legacy,
      });
      expect(gate.status).toBe('confirmation-required');
      expect(gate.preview!.action).toMatch(/restaurant 2827 \(name unavailable\)/);
    });

    it('opentable_book without a token reads the booking page (GET only) and names the venue', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(noCcState));
      const gate = await gateOf('opentable_book', {
        restaurant_id: 1272781, date: '2026-05-01', time: '19:00', party_size: 2,
        reservation_token: 'rt', slot_hash: 'sh',
      });
      expect(gate.status).toBe('confirmation-required');
      expect(gate.preview!.action).toBe(
        'Book a table for 2 at State of Confusion on 2026-05-01 at 19:00 — no card required'
      );
      expect(mockFetchHtml).toHaveBeenCalledWith(expect.stringMatching(/^\/booking\/details\?/));
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book without a token refuses a CC-required slot before asking', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(ccState));
      const result = await harness.callTool('opentable_book', {
        restaurant_id: 2827, date: '2026-05-01', time: '20:45', party_size: 5,
        reservation_token: 'rt', slot_hash: 'sh',
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/opentable_book_preview/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_modify names the venue, the existing slot and the new slot in the gate', async () => {
      const modifyState = {
        ...(noCcState as object),
        modifyReservation: fixture('modify-reservation-block.json'),
      };
      mockFetchHtml.mockResolvedValue(htmlWith(modifyState));
      lockOk();
      const modifyArgs = {
        restaurant_id: 1272781, confirmation_number: 10001, security_token: '01abc',
        date: '2026-06-25', time: '19:15', party_size: 4,
        reservation_token: 'tok', slot_hash: '4444', dining_area_id: 1,
      };
      const { modify_token } = parseToolResult(
        await harness.callTool('opentable_modify_preview', modifyArgs)
      ) as { modify_token: string };
      vi.clearAllMocks();

      const gate = await gateOf('opentable_modify', { ...modifyArgs, modify_token });
      expect(gate.preview!.action).toBe(
        'Change reservation 10001 at State of Confusion from 2026-06-25 at 18:00 (party of 5) to 2026-06-25 at 19:15 (party of 4) — no card required'
      );
      expect(gate.preview!.willSend).toMatchObject({
        restaurant: 'State of Confusion',
        existing: { date: '2026-06-25', time: '18:00', party_size: 5 },
      });
      expect(mockFetchHtml).not.toHaveBeenCalled();
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_modify without a modify_token is refused before asking', async () => {
      const result = await harness.callTool('opentable_modify', {
        restaurant_id: 1, confirmation_number: 2, security_token: 's',
        date: '2026-06-25', time: '19:15', party_size: 4, reservation_token: 't', slot_hash: 'h',
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/requires a modify_token/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_cancel looks the reservation up and names the venue, date, time and party', async () => {
      mockFetchHtml.mockResolvedValue(dashboard([
        { confirmationNumber: 555, restaurantId: 123, restaurantName: 'Testeria',
          dateTime: '2026-08-01T19:30:00', partySize: 2, reservationState: 'Pending', securityToken: 'st' },
      ]));
      const gate = await gateOf('opentable_cancel', {
        restaurant_id: 123, confirmation_number: 555, security_token: 'st',
      });
      expect(gate.preview!.action).toBe(
        'Cancel reservation 555 at Testeria on 2026-08-01 at 19:30 (party of 2)'
      );
      expect(gate.preview!.willSend).toMatchObject({
        restaurant: 'Testeria', date: '2026-08-01', time: '19:30', party_size: 2,
      });
      expect(mockFetchHtml).toHaveBeenCalledWith('/user/dining-dashboard');
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_cancel warns when the reservation is not on the dining dashboard', async () => {
      mockFetchHtml.mockResolvedValue(dashboard([]));
      const gate = await gateOf('opentable_cancel', {
        restaurant_id: 123, confirmation_number: 555, security_token: 'st',
      });
      expect(gate.status).toBe('confirmation-required');
      expect(gate.preview!.action).toMatch(/restaurant 123/);
      expect(gate.preview!.warning).toMatch(/not found on your OpenTable dining dashboard/);
    });

    it('opentable_cancel refuses when the confirmation number belongs to a different restaurant', async () => {
      mockFetchHtml.mockResolvedValue(dashboard([
        { confirmationNumber: 555, restaurantId: 999, restaurantName: 'Elsewhere',
          dateTime: '2026-08-01T19:30:00', partySize: 2, securityToken: 'st' },
      ]));
      const result = await harness.callTool('opentable_cancel', {
        restaurant_id: 123, confirmation_number: 555, security_token: 'st',
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/Elsewhere/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_cancel refuses the token when the reservation changed between the phases', async () => {
      const row = { confirmationNumber: 555, restaurantId: 123, restaurantName: 'Testeria',
        dateTime: '2026-08-01T19:30:00', partySize: 2, securityToken: 'st' };
      mockFetchHtml.mockResolvedValue(dashboard([row]));
      const args = { restaurant_id: 123, confirmation_number: 555, security_token: 'st' };
      const phaseOne = await gateOf('opentable_cancel', args);
      mockFetchHtml.mockResolvedValue(dashboard([{ ...row, dateTime: '2026-08-02T21:00:00' }]));
      const result = await harness.callTool('opentable_cancel', { ...args, confirmToken: phaseOne.confirmToken });
      expect(result.isError).toBe(true);
      expect((parseToolResult(result) as GateResult).error).toBe('DRAFT_CHANGED');
      expect(mockFetchJson).not.toHaveBeenCalled();
    });
  });

  describe('date / time inputs are validated (fleet-audit #630)', () => {
    // A free-text time like "7pm" used to reach parse-slots, where
    // Number('7pm') is NaN and `h || 0` silently anchored every slot at
    // midnight. Every reservation tool now rejects malformed date/time at
    // the schema, before any network call.
    const slotArgs = {
      restaurant_id: 123,
      party_size: 2,
      reservation_token: 'tok',
      slot_hash: 'hash',
    };
    const modifyIdentity = { confirmation_number: 555, security_token: 'st' };
    const cases: Array<[string, Record<string, unknown>]> = [
      ['opentable_find_slots', { restaurant_id: 123, party_size: 2 }],
      ['opentable_book_preview', slotArgs],
      ['opentable_book', slotArgs],
      ['opentable_modify_preview', { ...slotArgs, ...modifyIdentity }],
      ['opentable_modify', { ...slotArgs, ...modifyIdentity, modify_token: 'x' }],
    ];

    for (const [tool, base] of cases) {
      it(`${tool} rejects a non-HH:MM time`, async () => {
        const result = await harness.callTool(tool, { ...base, date: '2026-05-01', time: '7pm' });
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/time/i);
        expect(mockFetchHtml).not.toHaveBeenCalled();
        expect(mockFetchJson).not.toHaveBeenCalled();
        expect(mockGraphqlQuery).not.toHaveBeenCalled();
      });

      it(`${tool} rejects a non-YYYY-MM-DD date`, async () => {
        const result = await harness.callTool(tool, { ...base, date: 'May 1', time: '19:00' });
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toMatch(/date/i);
        expect(mockFetchHtml).not.toHaveBeenCalled();
        expect(mockFetchJson).not.toHaveBeenCalled();
        expect(mockGraphqlQuery).not.toHaveBeenCalled();
      });
    }

    it('rejects an out-of-range hour such as 24:00', async () => {
      const result = await harness.callTool('opentable_find_slots', {
        restaurant_id: 123, party_size: 2, date: '2026-05-01', time: '24:00',
      });
      expect(result.isError).toBe(true);
      expect(mockGraphqlQuery).not.toHaveBeenCalled();
    });
  });

  describe("make-reservation carries the slot's own loyalty points (fleet-audit #629)", () => {
    const profileHtml = () =>
      htmlWith({
        header: {
          userProfile: {
            firstName: 'Test', lastName: 'User', email: 'test@example.com',
            mobilePhoneNumber: { number: '5551234567', countryId: 'US' }, countryId: 'US',
          },
        },
        diningDashboard: { upcomingReservations: [], pastReservations: [] },
      });
    const bonusState = () => {
      const base = fixture('booking-details-state-no-cc.json') as { timeSlot: Record<string, unknown> };
      return { ...base, timeSlot: { ...base.timeSlot, pointsType: 'POP', pointsValue: 1000 } };
    };
    const slotArgs = {
      restaurant_id: 1272781, date: '2026-05-01', time: '19:00', party_size: 2,
      reservation_token: 'rt', slot_hash: 'sh', dining_area_id: 48750,
    };
    let sentBody: Record<string, unknown> | undefined;
    const answerJson = async (path: string, init?: { body?: unknown }) => {
      if (path.includes('SlotLock')) return { data: { lockSlot: { success: true, slotLock: { slotLockId: 777 } } } };
      if (path.includes('make-reservation')) {
        sentBody = init?.body as Record<string, unknown>;
        return { success: true, confirmationNumber: 1, reservationId: 2, securityToken: 's', points: 1000 };
      }
      throw new Error(`unexpected fetchJson path: ${path}`);
    };
    beforeEach(() => { sentBody = undefined; });

    it('book_preview bakes the slot points into the token and book sends them', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith(bonusState()));
      mockFetchJson.mockImplementation(answerJson);
      const preview = parseToolResult(await harness.callTool('opentable_book_preview', slotArgs)) as { booking_token: string };
      const payload = decodeBookingToken(preview.booking_token);
      expect(payload.pointsType).toBe('POP');
      expect(payload.pointsValue).toBe(1000);

      mockFetchHtml.mockResolvedValue(profileHtml());
      const result = await callConfirmed('opentable_book', { ...slotArgs, booking_token: preview.booking_token });
      expect(result.isError).toBeFalsy();
      expect(sentBody).toMatchObject({ pointsType: 'POP', points: 1000 });
    });

    it('the no-token book path sends the points from the booking-details page', async () => {
      mockFetchHtml.mockImplementation(async (path: string) =>
        path.startsWith('/booking/details') ? htmlWith(bonusState()) : profileHtml()
      );
      mockFetchJson.mockImplementation(answerJson);
      const result = await callConfirmed('opentable_book', slotArgs);
      expect(result.isError).toBeFalsy();
      expect(sentBody).toMatchObject({ pointsType: 'POP', points: 1000 });
    });

    it('falls back to Standard / 100 for a token minted before points were carried', async () => {
      const token = encodeBookingToken({
        bookingType: 'standard', slotLockId: 5, restaurantId: 1272781, diningAreaId: 48750,
        partySize: 2, date: '2026-05-01', time: '19:00', reservationToken: 'rt', slotHash: 'sh',
        paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
      });
      mockFetchHtml.mockResolvedValue(profileHtml());
      mockFetchJson.mockImplementation(answerJson);
      const result = await callConfirmed('opentable_book', { ...slotArgs, booking_token: token });
      expect(result.isError).toBeFalsy();
      expect(sentBody).toMatchObject({ pointsType: 'Standard', points: 100 });
    });
  });

  describe('a lost reply on a write reports an unknown outcome (fleet-audit #632)', () => {
    const profileHtml = () =>
      htmlWith({
        header: {
          userProfile: {
            firstName: 'Test', lastName: 'User', email: 'test@example.com',
            mobilePhoneNumber: { number: '5551234567', countryId: 'US' }, countryId: 'US',
          },
        },
        diningDashboard: { upcomingReservations: [], pastReservations: [] },
      });
    const slotArgs = {
      restaurant_id: 1272781, date: '2026-05-01', time: '19:00', party_size: 2,
      reservation_token: 'rt', slot_hash: 'sh', dining_area_id: 48750,
    };
    const token = () => encodeBookingToken({
      bookingType: 'standard', slotLockId: 5, restaurantId: 1272781, diningAreaId: 48750,
      partySize: 2, date: '2026-05-01', time: '19:00', reservationToken: 'rt', slotHash: 'sh',
      paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
    });
    const timeout = () => new FetchproxyTimeoutError({
      url: 'https://www.opentable.com/dapi/booking/make-reservation', timeoutMs: 30000, retrySafe: false,
    });

    it('opentable_book says the reservation may exist when make-reservation times out', async () => {
      mockFetchHtml.mockResolvedValue(profileHtml());
      mockFetchJson.mockRejectedValue(timeout());
      const result = await callConfirmed('opentable_book', { ...slotArgs, booking_token: token() });
      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/outcome unknown/i);
      expect(text).toMatch(/opentable_list_reservations/);
      expect(text).toMatch(/before retrying/i);
    });

    it('opentable_book treats a bridge drop on make-reservation the same way', async () => {
      mockFetchHtml.mockResolvedValue(profileHtml());
      mockFetchJson.mockRejectedValue(new FetchproxyBridgeDownError({ originalError: 'port closed' }));
      const result = await callConfirmed('opentable_book', { ...slotArgs, booking_token: token() });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/outcome unknown/i);
    });

    it('an ordinary upstream error is not reported as an unknown outcome', async () => {
      mockFetchHtml.mockResolvedValue(profileHtml());
      mockFetchJson.mockRejectedValue(new Error('HTTP 400 Bad Request'));
      const result = await callConfirmed('opentable_book', { ...slotArgs, booking_token: token() });
      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/400/);
      expect(text).not.toMatch(/outcome unknown/i);
    });

    it('opentable_cancel says the reservation may already be cancelled when the reply is lost', async () => {
      mockFetchHtml.mockResolvedValue(htmlWith({
        diningDashboard: {
          upcomingReservations: [{ confirmationNumber: 555, restaurantId: 123, restaurantName: 'Testeria',
            dateTime: '2026-08-01T19:30:00', partySize: 2, securityToken: 'st' }],
          pastReservations: [],
        },
      }));
      mockFetchJson.mockRejectedValue(timeout());
      const result = await callConfirmed('opentable_cancel', {
        restaurant_id: 123, confirmation_number: 555, security_token: 'st',
      });
      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toMatch(/outcome unknown/i);
      expect(text).toMatch(/opentable_list_reservations/);
    });
  });

  describe('booking_token is server-signed and slot-bound (fleet-audit #636)', () => {
    const slotArgs = {
      restaurant_id: 1272781, date: '2026-05-01', time: '19:00', party_size: 2,
      reservation_token: 'rt', slot_hash: 'sh',
    };
    const payload = {
      bookingType: 'standard' as const, slotLockId: 5, restaurantId: 1272781, diningAreaId: 48750,
      partySize: 2, date: '2026-05-01', time: '19:00', reservationToken: 'rt', slotHash: 'sh',
      paymentCard: null, ccRequired: false, issuedAt: new Date().toISOString(),
    };

    it('opentable_book refuses an unsigned token an agent built itself', async () => {
      const forged = Buffer.from(JSON.stringify({ ...payload, tcAccepted: true }), 'utf8').toString('base64');
      const result = await harness.callTool('opentable_book', { ...slotArgs, booking_token: forged });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/opentable_book_preview/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book refuses a token minted for a different slot_hash', async () => {
      const token = encodeBookingToken(payload);
      const result = await harness.callTool('opentable_book', { ...slotArgs, slot_hash: 'other', booking_token: token });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_book refuses a token minted for a different reservation_token', async () => {
      const token = encodeBookingToken(payload);
      const result = await harness.callTool('opentable_book', { ...slotArgs, reservation_token: 'other', booking_token: token });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });

    it('opentable_modify refuses a modify_token minted for a different slot_hash', async () => {
      const token = encodeBookingToken({ ...payload, existingConfirmationNumber: 555, existingSecurityToken: 'st' });
      const result = await harness.callTool('opentable_modify', {
        ...slotArgs, slot_hash: 'other', confirmation_number: 555, security_token: 'st', modify_token: token,
      });
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/different reservation/);
      expect(mockFetchJson).not.toHaveBeenCalled();
    });
  });

});
