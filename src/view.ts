import { createViewKit } from '@chrischall/mcp-utils';

/**
 * The rungs this server honours (`@chrischall/mcp-utils`' `view` vocabulary;
 * `chrischall/workflows` `docs/fleet-conventions.md`, "Response shape").
 *
 * **What compact does here, and what it deliberately does NOT do.**
 *
 * The read tools in this server hand back OpenTable's payload close to
 * verbatim, and the repo holds no verified record of what those payloads
 * contain — no captured fixture, no documented field list. So nothing here can
 * honestly say which of OpenTable's fields matter and which are noise.
 *
 * Compact therefore does the one projection that needs no such knowledge: it
 * strips image and avatar URLs (the kit's projector-less compact). That is
 * SUBTRACTIVE, so it cannot lose a field nobody knew about — the failure an
 * invented field list would risk, where a record comes back with holes in it
 * and reads like a verified answer.
 *
 * When a real payload can be captured, a field projection belongs here (as the
 * kit's projector) and will save considerably more. Until then this is the
 * honest ceiling, and this docblock says so rather than implying a shape was
 * checked.
 */
export const OT_VIEWS = ['compact', 'full'] as const;

export const NOTE =
  'compact strips image/avatar URLs from the response; "full" returns OpenTable\'s payload untouched. ' +
  'No field projection: this server has no verified record of which OpenTable fields matter, and inventing ' +
  'one would risk dropping a field a caller needs.';

/**
 * `viewArg()` — the `view` parameter every read tool in this server takes.
 * `viewResponse(view, data)` — answer in the requested rung. Only ever called
 * from a READ tool: a write's response is a receipt — an id, a status — with
 * nothing to strip and everything to keep.
 */
export const { viewArg, viewResponse } = createViewKit(OT_VIEWS, { note: NOTE, label: 'opentable-mcp' });

/**
 * The context-groups `brief` rung, offered only by the canonical read
 * (`opentable_list_reservations`). The one third-party field its lines carry
 * is the restaurant name.
 */
export const briefKit = createViewKit(OT_VIEWS, {
  note: NOTE,
  label: 'opentable-mcp',
  brief: { whoWrote: 'Restaurant names are written by the restaurants on OpenTable.' },
});
