# CLAUDE.md — opentable-mcp

Guidance for Claude working in this repo.

## TL;DR

OpenTable MCP server with 16 tools (read + write), fronted by a
pluggable browser bridge. Default transport: localhost WebSocket via
[`@fetchproxy/server`](https://github.com/chrischall/fetchproxy) — the
companion browser extension, ContextMint Bridge, is installed separately
from https://github.com/nullnet-app/contextmint-bridge/releases (Chrome:
unpacked zip; Safari not available yet — use Chrome for now) rather than
embedded in this repo. Opt-in alternative:
`OT_BRIDGE=mcp-chrome` routes through hangwin/mcp-chrome's HTTP MCP
endpoint instead. Either way, every request rides the user's own browser
session — their cookies, their TLS, their JS context — never ours.

## Bridge selection

`OT_BRIDGE` env var picks the transport:

- `OT_BRIDGE=websocket` (default) — wraps `@fetchproxy/server`'s
  `FetchproxyServer` (WebSocket on 127.0.0.1:37149; override with
  `OT_WS_PORT`, else the fleet-wide `FETCHPROXY_WS_PORT`). The user installs the ContextMint Bridge extension once
  (Chrome / Safari) instead of loading a per-MCP embedded extension.
  See https://github.com/nullnet-app/contextmint-bridge/releases.
- `OT_BRIDGE=mcp-chrome` — talks to hangwin/mcp-chrome at
  `http://127.0.0.1:12306/mcp` (override with `OT_MCP_CHROME_URL`).
  Requires mcp-chrome ≥ the release containing
  [PR #348](https://github.com/hangwin/mcp-chrome/pull/348) — the
  `tabUrl` parameter on `chrome_network_request`. Pre-PR mcp-chrome
  versions are active-tab-only and break credentialed cross-origin
  fetches. Live-verification of this path is pending the upstream merge.
  **Read-only:** writes (book, modify, cancel, favorites) are refused up
  front — they need a CSRF-bearing relay tab this transport can't supply —
  and `opentable_find_slots` / `opentable_find_slots_many` are unavailable
  (no `graphql` capability).

## Commands

- `npm test` — typecheck (`tsconfig.test.json`: src, tests, scripts) + vitest, all mocked, no network. Must stay green.
- `npm run build` — typecheck + `mcp-utils-bundle --ws-no-native` → `dist/bundle.js`.
- `npm run typecheck` — typecheck only (also runs as part of `npm test` and `npm run build`).
- `npm run skills:check` — `skills/opentable/SKILL.md`'s generated `<!-- fleet:* -->` sections are current (after a build; `npx mcp-utils-skill-sections --write` regenerates them).
- `node dist/bundle.js` — launch the MCP server over stdio (also starts the WS listener).
- `npx tsx scripts/probe-find-slots.ts` — live GET round-trip via the extension.
- `npx tsx scripts/probe-favorites-toggle.ts` — live add + remove favorite.
- `npx tsx scripts/probe-book-cancel.ts` — **books and immediately cancels a real reservation.** Pick a restaurant that won't mind a 3-second booking.
- `npx tsx scripts/probe-book-cc-cancel.ts` — same as above but for a CC-required slot (exercises the preview → book flow).
- `npx tsx scripts/probe-book-cancel-uk.ts` — UK-region variant (databaseRegion, country handling).
- `npx tsx scripts/probe-book-cancel-experience.ts` — **books + cancels a real Experience-mandatory slot** (book_preview → book path; targets Cafe Pasqual's).
- `npx tsx scripts/probe-modify-experience.ts` — **books → modifies (moves time) → cancels** a real reservation; the live truth-check for the modify path.
- `npx tsx scripts/probe-find-slots-raw.ts` — dumps the raw (unparsed) `RestaurantsAvailability` response via the `graphql` capability — useful for spotting fields `parse-slots.ts` currently drops. No persisted-query hash involved (see the graphql-capability gotcha in Hot spots/gotchas below).
- `npx tsx scripts/probe-slot-lock.ts [YYYY-MM-DD] [HH:MM]` — exercises the
  slot-lock mutation via `book_preview`. Locks a slot for ~90s and makes NO
  reservation, so it's the safe way to check the write path end-to-end. Prints
  an explicit diagnosis on 403 (a relay tab without a CSRF token — see gotchas).
- `npx tsx scripts/probe-list-res.ts` — dump upcoming reservations; useful after a probe to check for dangling ones.
- `npx tsx scripts/serve-only.ts` — raw WS listener that logs every extension frame. Debugging only.
- `npx tsx scripts/e2e-phase-a.ts` — read-only smoke (list reservations / profile / favorites).

All `probe-*.ts` / `e2e-*.ts` scripts require the ContextMint Bridge extension installed and a signed-in opentable tab — for anything that books, a signed-in **restaurant page** (`/r/…`) tab: it warms `RestaurantsAvailability` for `find_slots` and is the first relay candidate for writes.

## Architecture

```
┌────────────────┐  stdio   ┌──────────────────┐   WS   ┌──────────────────┐    fetch()    ┌─────────────┐
│ MCP client     │◀────────▶│  dist/bundle.js  │◀──────▶│  fetchproxy      │◀────────────▶│ opentable   │
│ (Claude, etc.) │          │  (OpenTable MCP) │ :37149 │  extension       │   (real TLS, │ .com (tab)  │
└────────────────┘          └──────────────────┘        │  (separate)      │   cookies)    └─────────────┘
                                    │                   └──────────────────┘
                                    │ depends on
                                    ▼
                            @fetchproxy/server (npm)
```

- **Dependency on `@fetchproxy/server`** — the WebSocket server and frame validation live in the separate https://github.com/chrischall/fetchproxy repo, whose releases ship `@fetchproxy/server` to npm. The browser extension is ContextMint Bridge, released from https://github.com/nullnet-app/contextmint-bridge/releases as a Chrome unpacked zip (Safari will ship inside the ContextMint app, which has no public download yet — use Chrome for now). opentable-mcp pins `@fetchproxy/server` and `@fetchproxy/protocol` as runtime deps. The cross-repo split lets resy-mcp, future *.com-mcp servers, etc. share one extension instead of bundling their own.
- **`src/transport.ts`** — the `OpenTableTransport` interface (`start/close/fetch`) and shared `FetchInit`/`FetchResult` types. Two implementations:
  - **`src/transport-fetchproxy.ts`** — `FetchproxyTransport`: thin adapter that wraps `@fetchproxy/server`'s `FetchproxyServer`. opentable-mcp passes opentable-relative paths (`/dapi/...`); the adapter prepends `https://www.opentable.com`. GETs relay through whichever opentable.com tab the extension picks; every non-GET walks `WRITE_RELAY_TAB_PREFIXES` (`/r/` → `/booking/` → `/user/`) via fetchproxy's `viaTab`, because only those app pages define the `window.__CSRF_TOKEN__` the write endpoints demand (see gotchas).
  - **`src/transport-mcp-chrome.ts`** — `McpChromeTransport`: opt-in via `OT_BRIDGE=mcp-chrome`. Talks to hangwin/mcp-chrome's HTTP MCP at `127.0.0.1:12306/mcp`. Each fetch maps to a `chrome_network_request` call pinned to `tabUrl: "https://www.opentable.com/"`. Requires the `tabUrl` param landing upstream — see https://github.com/hangwin/mcp-chrome/pull/348.
- **`src/client.ts`** — `OpenTableClient`: thin facade over `OpenTableTransport`. `fetchHtml(path)` for GETs that return HTML, `fetchJson(path, init)` for JSON POSTs/DELETEs. Maps non-2xx, empty-body (204), and sign-in-page responses into typed errors. Transport-agnostic.
- **`src/tools/*.ts`** — one file per concern (reservations, restaurants, favorites, search, user). Each exports `registerXxxTools(server, client)`. See "Tool surface" below. `tools/booking-flow.ts` is the exception: not a tool registrar but the shared booking primitives (`lockSlot`, `makeReservation`) behind `opentable_book`/`opentable_book_preview` and `opentable_modify`/`opentable_modify_preview` — it hides the Standard-vs-Experience and new-book-vs-modify body/response divergence. The persisted-query hashes + endpoint paths stay in `tools/reservations.ts` and are passed in.
- **`src/tools/hints.ts`** — `foodMeta = mintMeta('food')` (`@chrischall/mcp-utils/mint`), the context-group hint (`_meta.mint`, domain `food`) every tool but the healthcheck passes to `registerTool`. `opentable_list_reservations` is the one canonical read (`whats-on`, `when: start_date/end_date`, `view: "brief"`, no subject — one diner). `tests/hints.test.ts` checks the host contract with `expectMintHintContract` and the intent table with `mintHintReport`, so a new tool fails until it declares an intent. The brief lines are built by `briefReservationLine` on mcp-utils' `briefLine` (with `, party of <n>` kept whole) and answered through `briefKit` in `src/view.ts`.
- **`src/parse-*.ts`** — pure HTML/JSON parsers. Fully unit-tested.
- **`src/initial-state.ts`** — extracts `window.__INITIAL_STATE__` from SSR HTML pages.
- **`src/booking-token.ts`** — encodes/decodes the opaque, stateless, HMAC-signed `booking_token` (base64url JSON + signature, 10-minute lifetime) that bridges `opentable_book_preview` → `opentable_book` with a tamper check.
- **`tests/`** — 1:1 mirror of `src/`, importing the in-memory MCP harness (`createTestHarness`, `parseToolResult`) straight from `@chrischall/mcp-utils/test`. The contract tests use the same kit: `tool-annotations.test.ts` (`annotationProblems`), `hints.test.ts` (`expectMintHintContract`), `manifest.test.ts` (`checkPackaging` / `checkManifestRoster` / `checkReleaseFiles`), `server-boot.test.ts` (`defineServerBootSuite`, which boots `dist/bundle.js`; skipped until a build exists) and `version-sync.test.ts`. WS-protocol-level tests live upstream in the fetchproxy repo.
- **`@chrischall/mcp-utils`** — shared helper package used across the fleet (also imported throughout `src/`, e.g. `readEnvVar`, `readPortEnv`, `messageOf`, error/result helpers, `createViewKit`). It also supplies the tsconfig presets (`tsconfig.json` / `tsconfig.test.json` extend them), `defineFleetConfig` for `vitest.config.ts`, and the `mcp-utils-bundle` CLI.

## Tool surface

| Tool | File | Endpoint(s) | Kind |
| --- | --- | --- | --- |
| `opentable_list_reservations` | `tools/reservations.ts` | GET `/user/dining-dashboard` SSR | read |
| `opentable_get_profile` | `tools/user.ts` | GET `/user/dining-dashboard` SSR | read |
| `opentable_list_favorites` | `tools/favorites.ts` | GET `/user/favorites` SSR | read |
| `opentable_search_restaurants` | `tools/search.ts` | POST `/dapi/fe/gql?opname=Autocomplete` | read |
| `opentable_get_restaurant` | `tools/restaurants.ts` | GET `/r/{slug}` SSR (falls back to legacy root `/{slug}`) | read |
| `opentable_get_menu` | `tools/restaurants.ts` | same restaurant page SSR (`restaurantProfile.menus`) | read |
| `opentable_find_slots` | `tools/reservations.ts` | `RestaurantsAvailability` via fetchproxy's `graphql` capability (not a raw fetch — see gotchas) | read |
| `opentable_find_slots_many` | `tools/reservations.ts` | same `RestaurantsAvailability` op, up to 20 restaurant ids in one query | read |
| `opentable_book_preview` | `tools/reservations.ts` | GET `/booking/details` SSR + POST `BookDetailsStandardSlotLock` | read |
| `opentable_book` | `tools/reservations.ts` | (token path) POST `/dapi/booking/make-reservation`; (no-token path) GET `/booking/details` SSR + POST `BookDetailsStandardSlotLock` → POST `/dapi/booking/make-reservation` | write |
| `opentable_modify_preview` | `tools/reservations.ts` | GET `/booking/details?…&isModify=true` SSR + POST `BookDetailsStandardSlotLock` | read |
| `opentable_modify` | `tools/reservations.ts` | GET `/booking/details?…&isModify=true` SSR + slot-lock → POST `/dapi/booking/make-reservation` (`isModify: true`) | write |
| `opentable_cancel` | `tools/reservations.ts` | POST `/dapi/fe/gql?opname=CancelReservation` | write |
| `opentable_add_favorite` | `tools/favorites.ts` | POST `/dapi/wishlist/add` | write |
| `opentable_remove_favorite` | `tools/favorites.ts` | POST `/dapi/wishlist/remove` | write |
| `opentable_healthcheck` | `tools/healthcheck.ts` | GET `/robots.txt` (bridge probe) | read |

The release workflow rewrites versions but not the tool list — if you change the tool surface, update `manifest.json` by hand (`tests/manifest.test.ts` fails until you do).

## Environment

No environment variables required. Auth lives in the user's browser via the companion extension. `.env.example` is kept as a marker only.

Optional knobs, all declared in `manifest.json` (`user_config`) and `server.json` and pinned by `tests/manifest.test.ts`: `OT_BRIDGE`, `OT_MCP_CHROME_URL`, `OT_WS_PORT` (see Bridge selection), plus `FETCHPROXY_WS_HOST` / `FETCHPROXY_IDENTITY_DIR`, which the bundled `@fetchproxy/server` reads because we never pass `host` / `identityDir` (hosted topologies only). `FETCHPROXY_WS_PORT` is honoured as well: an unset `OT_WS_PORT` passes no port, so `@fetchproxy/server` applies its own `FETCHPROXY_WS_PORT ?? 37149`. It is the fleet-wide override, not this server's knob, so it is not declared. The `bundle` script's `--ws-no-native` defines ws's `WS_NO_BUFFER_UTIL` / `WS_NO_UTF_8_VALIDATE` away (the .mcpb ships no `node_modules`, so the optional native addons can never load). The `.mcpb` is packed from the `mcp-publish` allowlist (manifest.json, package.json, dist/bundle.js, LICENSE): there is no `.mcpbignore`.

## Conventions

- All tools are `opentable_*`-prefixed.
- Tool return shape: `{ content: [{ type: 'text', text: JSON.stringify(...) }] }` — MINIFIED, via `minifiedResult` (writes) or `viewResponse` (reads) from `src/view.ts`. Never `JSON.stringify(..., null, 2)`: indentation is roughly a fifth of a large response and nothing downstream reads it. Whitespace *inside* a value is untouched — `JSON.stringify` drops only the indent, so a description's blank lines survive byte-for-byte.
- Read tools take a `view` parameter (`viewArg()`), default `compact`. See `src/view.ts` for what compact does here and, more importantly, what it deliberately does not. Write tools do not: a receipt has nothing to strip.
- Readonly tools set `annotations: { readOnlyHint: true, openWorldHint: true }`. Anything that writes server-side — including the previews, which POST a slot-lock — sets `readOnlyHint: false` with explicit `destructiveHint` / `idempotentHint` (clients auto-approve read-only tools). Every tool sets `openWorldHint: true` (all of them reach opentable.com through the bridge). `destructiveHint` follows the inverse test: add/remove favorite undo each other and the previews' slot-lock lapses on its own (false); book, modify and cancel are destructive — a booking lands on the restaurant's books and may hold a card under a cancellation fee, which `opentable_cancel` cannot undo. `tests/tools/annotations.test.ts` pins them; `tests/tool-annotations.test.ts` is the fleet meta-test over every registered tool.
- Prefer JSON bodies. The write tools hit OpenTable's internal JSON/GraphQL endpoints; don't use `URLSearchParams` unless an endpoint explicitly requires form-encoding.
- Scrub live captures before committing: this repo is public, and a reservation's confirmation number + `securityToken` + restaurant id is enough to cancel or modify it. Replace tokens, `gpid`, confirmation numbers and card digits with obviously synthetic values; `tests/fixture-hygiene.test.ts` fails on fixtures that look real.
- Write a failing test before implementation (TDD). Tool tests live in `tests/tools/<name>.test.ts` and mock `OpenTableClient.fetchJson` / `fetchHtml`.
- Prefer Apollo persisted queries (just the `sha256Hash`, no GraphQL body). Hashes are pinned at the top of the tool file — if OpenTable re-deploys, the server returns `PersistedQueryNotFound` and the hashes need re-capture. Fastest re-capture path: on the page where the op fires (e.g. `/booking/details` for slot-lock ops), once the mutation has run, read `window.__APOLLO_CLIENT__.queryManager.mutationStore['1'].mutation.documentId` from DevTools — Apollo's `documentId` IS the persisted-query sha256Hash. For queries, iterate `queryManager.queries.forEach((q) => q.document.documentId)`. Beats the XHR-logger approach because the cookie/CSRF stays in the page and there's nothing to copy out of a request body.

## Testing

Tests live in `tests/`, a 1:1 mirror of `src/`. Run with `npm test` (vitest). All fetches are mocked — no real network. `vitest.config.ts` (`defineFleetConfig`) enables v8 coverage reporting (`npm run test:coverage`) but does not enforce thresholds.

## Publishing and versioning

The `server.json` description limit, the version-bearing files and release-please's ownership of versions are fleet conventions: see `docs/fleet-conventions.md` in [`chrischall/workflows`](https://github.com/chrischall/workflows). `tests/manifest.test.ts` (`checkPackaging`, `checkReleaseFiles`) and `tests/version-sync.test.ts` enforce them here.

### Release workflow

Commits land on `main` via PR. release-please (`.github/workflows/release-please.yml`) opens or updates a `chore(main): release X.Y.Z` PR whenever Conventional-Commit messages (`feat:`, `fix:`, etc.) accumulate. Merging the release PR creates the tag and a GitHub Release; the `publish` job then packs the `.mcpb` bundle and `.skill` archive, publishes to npm with provenance, and pushes to the MCP Registry.

## Hot spots / gotchas

- **`/r/<numeric-id>` 404s, but numeric ids ARE resolvable.** OpenTable's `/r/` URLs use slugs (`/r/state-of-confusion-charlotte`); a numeric id 404s there and is routed to `/restaurant/profile/{id}` instead, which serves the same parsed state. This matters because a numeric `restaurant_id` is the ONLY venue handle `opentable_list_reservations` and `opentable_list_favorites` return. URL construction lives in `restaurantCandidatePaths` (`src/urls.ts`) — one definition, regression-tested there.
- **`dining_area_id` is auto-resolved — booking no longer depends on `get_restaurant`.** `opentable_book` / `opentable_book_preview` take `dining_area_id` as an *optional* arg. When omitted, it's resolved from the `/booking/details` page they already fetch: `timeSlot.diningAreasBySeating[]` carries `{diningAreaId, tableCategory}`, and `resolveDiningAreaId()` (in `parse-booking-details-state.ts`) picks the first entry matching the seating (default `default`), falling back to the first area. So `find_slots → book` works with no separate lookup; pass `dining_area_id` explicitly only to pin a specific room. `opentable_modify_preview` / `opentable_modify` use the same helper (optional arg, token-authoritative on modify). Why this design: the `RestaurantsAvailability` response (find_slots) carries only the seating *category* (`attributes`, `diningAreasBySeating[].tableCategory`) — **not** the numeric `diningAreaId` (the `SlotDiningArea` objects there expose only `inventoryAccessRuleMap`). The numeric id lives only on `/booking/details`, so that's where we resolve it. Confirmed live 2026-06-03: `/booking/details` returns the full `diningAreasBySeating[]` whether or not `diningAreaId` is in the URL (and again 2026-09-02 on the `isModify=true` variant).
- **`opentable_get_restaurant` does not surface dining areas.** Despite older tool copy, `parse-restaurant.ts` never extracted `diningAreas[]`. Don't rely on it for `dining_area_id` — use the auto-resolution above (or read the ids from a `book_preview` response's `reservation.dining_area_id`).
- **Legacy detail pages live at root `/{slug}`, not `/r/{slug}`.** A subset of (older) listings — e.g. The Cellar at Duckworth's (`/the-cellar-at-duckworths`) — are served at the root path. `opentable_get_restaurant` accepts a slug, an absolute path, or a full URL: a path/URL is fetched verbatim (pass the search result's `url` for a guaranteed hit), while a bare slug tries `/r/{slug}` then falls back to `/{slug}` on a 404. The output `url` echoes whichever path actually resolved, so it stays clickable. See `resolveCandidatePaths` in `src/tools/restaurants.ts`.
- **Extension lifecycle is owned by `@fetchproxy/server`.** Self-healing content scripts, MV3 service-worker keepalive, and CSRF token handling all live upstream in the ContextMint Bridge extension. If a user hits "extension offline" or "Could not establish connection", point them at the ContextMint Bridge installation docs — there's nothing for opentable-mcp to fix. One thing that IS ours: which tab relays a write (see the CSRF gotcha below).
- **Every write needs `x-csrf-token`, and only OpenTable's app pages can supply it.**
  The slot-lock and cancel mutations AND the REST `/dapi/booking/make-reservation`
  POST come back as an empty 403 without the header. The ContextMint Bridge extension
  injects it from the relay tab's `window.__CSRF_TOKEN__` — which restaurant
  profiles (`/r/…`), the booking flow (`/booking/…`) and account pages
  (`/user/…`) define and the homepage / search pages do NOT. fetchproxy's
  default relay is the *first* opentable.com tab in Chrome's tab order, so a
  user whose oldest OpenTable tab was the homepage saw every write fail with
  `403 for POST /dapi/fe/gql?optype=mutation&opname=BookDetailsStandardSlotLock`
  while every read worked. Fix: `FetchproxyTransport.fetch` relays
  non-GETs through `WRITE_RELAY_TAB_PREFIXES` in order, falling back to the
  default relay only on `FetchproxyNoTabError`. Verified live 2026-09-02 with
  the byte-identical slot-lock: 403 through the default tab, 200 through a
  `/r/` or `/user/` tab from the **isolated** world, 403 from the page's own
  MAIN world without the header. So this was never a world distinction —
  0.18.1's `fetch_in_page` routing (fetchproxy PR #267 / #174 here) was
  chasing the relay tab, and is gone: an `inPage` request hands page script
  the request, CSRF header included, and nothing here needs it. Don't
  reintroduce it to clear a 403; check which tab relayed the request.
  `scripts/probe-slot-lock.ts` is the one-command check.
- **The page DOES still fire `BookDetailsStandardSlotLock`.** A fetch/XHR-level
  capture from the extension's isolated world misses it (the page's Apollo
  link captured `fetch` at boot, and the resource-timing buffer overflows on
  these pages), which has led to "OpenTable moved the slot lock server-side"
  theories. It hasn't: on 2026-09-02 the tab's `__APOLLO_CLIENT__.queryManager.mutationStore`
  showed the mutation firing on "Complete reservation" with the same
  persisted hash we pin, `__INITIAL_STATE__.slotLock.slotLockId` was `null`
  at SSR time, and the resulting `slotLockId` rode on the make-reservation
  body. The page's Standard input also carries `slotAvailabilityToken`
  (ours now does too), and make-reservation carries `tcAccepted: true`
  whenever the page showed a terms checkbox (preview records that on the
  token as `tcAccepted`).
- **Persisted-query cache lag on `/user/favorites`.** After `add_favorite` returns 204, the SSR dashboard may not reflect the new entry for ~10s. Document this in the tool description, don't fight the cache.
- **Sign-in detection.** `OpenTableClient.throwIfSignInPage` checks for `/authenticate/` in the response URL or sign-in markers in a short response body. When it throws, the user must sign into opentable.com in the bridged Chrome tab.
- **`find_slots` routes through fetchproxy's `graphql` capability, not a raw fetch.** OpenTable's Akamai Bot Manager rejects a raw `RestaurantsAvailability` POST from the isolated-world `fetch()` path at the edge (403/409) — the bot-detection sensor telemetry lives inside the page's own Apollo link chain, not on `window.fetch`. `client.graphqlQuery('availability', variables)` (`client.ts`, delegating to the transport's own `graphqlQuery`) invokes the operation through the bridged tab's *own* `window.__APOLLO_CLIENT__` instead, which carries whatever telemetry the page's link injects. No persisted-query hash is declared for this op — the extension reuses the live `DocumentNode` the tab's Apollo client already observed, so it auto-adapts if OpenTable revises the query. Consequence: the tab must have observed a `RestaurantsAvailability` call at least once (any restaurant page load triggers one) before the *first* `find_slots` call in a session — if not, the bridge returns "operation … not yet observed on this tab", which the tool description surfaces as an actionable retry hint. `AVAILABILITY_GRAPHQL_OP_NAME` (in `client.ts` — the one file tool implementations import from; `transport-fetchproxy.ts` imports it back for its `graphqlOps` declaration) is the single source of truth for the declared op name — `reservations.ts` imports it rather than hardcoding a second copy. `McpChromeTransport` doesn't support this capability at all (no Apollo-bridge equivalent) and throws a clear error instead of silently mis-behaving. The `variables` mirror the restaurant page's own request (captured 2026-09-02) — in particular `restaurantAvailabilityTokens: []`. The old hardcoded token made OpenTable mint `slotAvailabilityToken`s of a different shape (`{"m":1,"c":4}`) from the page's (`{"m":0,"c":6}`); with `[]` they match byte for byte. Warming can't be automated from here: the bridge only proxies an operation the tab has already fired, and no fetchproxy capability navigates a tab, so the "not yet observed" hint stays user-facing.
- **CC-required slots route through preview.** The slot-lock response doesn't carry the CC-required flag or cancellation policy — those live in the `/booking/details` SSR page's `__INITIAL_STATE__` (`timeSlot.creditCardRequired`, `messages.cancellationPolicyMessage`, `wallet.savedCards`). `opentable_book_preview` fetches that page + slot-locks, and mints a `booking_token` that `opentable_book` consumes. `booking_token` is opaque and stateless — no server-side cache — but HMAC-signed with a key that never leaves the server (the fleet confirm key: `MCP_CONFIRM_SECRET`, else per-process random), so an agent can't forge or edit one to skip the preview or flip `ccRequired`/`tcAccepted`. It expires after 10 minutes, and carries a tamper check (restaurant/date/time/party/slot_hash/reservation_token/dining-area must match the caller's own args). Within that window OpenTable's ~90s slot-lock TTL still applies; a stale lock surfaces as `SLOT_LOCK_EXPIRED` which `opentable_book` maps to an actionable error.
- **Same-day conflicts.** OpenTable refuses two reservations on the same date. Both `opentable_book` and `opentable_book_preview` parse `/booking/details` for overlapping reservations and fail early with a human-readable error rather than letting `/dapi/booking/make-reservation` return an opaque 409.
- **3-D Secure (SCA).** If a card's issuer demands a 3DS challenge on book, we can't complete it from outside the browser. `opentable_book` surfaces `partnerScaRedirectUrl` and bails — rare for pre-authenticated saved cards.
- **Experience-mandatory slots use a separate slot-lock op.**
  `BookDetailsExperienceSlotLock` (persisted-query hash captured
  2026-05-20 against Pasqual's) replaces `BookDetailsStandardSlotLock`
  when `slot.type === "Experience"`. The `/booking/details` URL also
  picks up `experienceIds`, `selectedExperience`, `tableCategory`,
  `st=Experience`, and `isMandatory=true` query params, which let us
  skip the `seating-options` and `specials` intermediate pages the
  browser UI walks through. If OpenTable redeploys and invalidates the
  Experience hash, run `scripts/probe-experience-slot-lock-hash.ts`
  against Pasqual's to re-capture.
- **Listing-only restaurants can't be booked through OpenTable.**
  `restaurant.type === "Listing"` (Le Bernardin's classification, e.g.)
  surfaces as `bookable: false` on `opentable_get_restaurant`. There's
  no slot picker; agents should surface the restaurant's phone + URL
  rather than call `opentable_book`.
- **`database_region` defaults to `'NA'` and is not auto-derived.** OpenTable shards reservation data by region; the slot-lock, `RestaurantsAvailability`, and cancel mutations all carry a `databaseRegion` field. `find_slots` / `book_preview` / `book` / `modify_preview` / `cancel` take an **optional** `database_region` input that defaults to `'NA'` (North America). We can't derive it automatically: the booking flow works from `restaurant_id` + slot tokens and never fetches the detail page, and neither the availability response nor the `/booking/details` SSR state surfaces OpenTable's `databaseRegion` enum (the restaurant SSR carries a postal `country`, not the shard id). So a non-NA (UK/EU/APAC) booking or cancel must pass the venue's region explicitly — otherwise it slot-locks/cancels against the wrong shard or fails opaquely. `DEFAULT_DATABASE_REGION` + the `DatabaseRegion` zod schema live at the top of `tools/reservations.ts`; the exact non-NA region string still needs a live capture to confirm — `scripts/probe-book-cancel-uk.ts` is the vehicle.
- **Modify uses the same SSR + slot-lock as book, with three URL markers.** `/booking/details?confirmationNumber=<n>&securityToken=<t>&isModify=true&…<new-slot-params>` returns the modify state. The `make-reservation` body for the modify path keys off `confnumber` (lowercase, no underscore — OpenTable's quirky shorthand) + `securityToken`; `reservationId` is NOT allowed in the modify body even though the SSR state's `modifyReservation.gpid` looks like it should be the identifier. The same-day-conflict helper takes an `excludeConfirmation` arg — `opentable_modify_preview` uses it to avoid false-positives against the reservation being moved.

## Live probing workflow

1. `npm run build` — keep `dist/bundle.js` fresh.
2. `lsof -ti :37149 | xargs -r kill` — clear any orphan MCP server from a prior crashed probe.
3. `npx tsx scripts/probe-<x>.ts` — the probe spawns its own `dist/bundle.js` over stdio. ContextMint Bridge reconnects within ~2s and announces `ready` once it finds an opentable.com tab.
4. If the first call fails with "extension offline", the extension is probably sleeping — reopen the popup or reload it once.

## What to *not* do

- Don't add new transport-layer libraries (cycletls, impersonate-curl, Playwright). v0.2 tried those, and each one builds a separate stand-in identity that the rest of the design has to compensate for. The whole point is to ride the user's own session via fetchproxy — don't replace it with a different client.
- Don't paste cookies or env-configure auth. Auth lives in the user's browser now.
- Don't register tools that can't be tested against a mock `OpenTableClient`. All tool logic should be behind `fetchJson` / `fetchHtml` so tests can drive it without a real WS.
- Don't bump the persisted-query hashes speculatively. Only re-capture when a live request fails with `PersistedQueryNotFound`.
- Don't add WS-server or protocol-frame logic here. That lives upstream in `@fetchproxy/server`. Bugs in extension handshaking, frame validation, or service-worker keepalive should be filed against the fetchproxy repo.

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

