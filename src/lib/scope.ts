// Villa scoping for villa-limited accounts (Owner role). Every admin API that
// reads or writes villa data goes through these helpers so the rule is
// enforced in one place: a scoped user sees and touches only their villas,
// and a scoped user with no villas sees nothing.
import type { SessionUser } from "./auth";
import { q1 } from "./db";
import { err } from "./api";

export type VillaClause = { sql: string; params: Record<string, number> };

function toId(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * SQL condition limiting `column` to the villas this user may see, optionally
 * narrowed to one `requested` villa (e.g. a ?villa= filter).
 * - staff/admin: no condition, or just the requested villa
 * - scoped user: their villas; a requested villa outside them is ignored
 * - scoped user with no villas: a condition that matches nothing
 * Returns sql "" when no condition is needed. Use `andVilla()` to embed it.
 */
export function villaClause(
  user: SessionUser,
  column: string,
  requested?: unknown,
  prefix = "vs"
): VillaClause {
  const req = toId(requested);
  let ids: number[] | null;
  if (user.scoped) ids = req !== null && user.villaIds.includes(req) ? [req] : user.villaIds;
  else ids = req !== null ? [req] : null;

  if (ids === null) return { sql: "", params: {} };
  if (ids.length === 0) return { sql: "1 = 0", params: {} };
  const params: Record<string, number> = {};
  ids.forEach((id, i) => { params[`${prefix}${i}`] = id; });
  return { sql: `${column} IN (${ids.map((_, i) => `:${prefix}${i}`).join(", ")})`, params };
}

/** " AND <clause>" or "" — for appending to an existing WHERE. */
export function andVilla(c: VillaClause): string {
  return c.sql ? ` AND ${c.sql}` : "";
}

/** May this user see/act on data belonging to `villaId`? */
export function canAccessVilla(user: SessionUser, villaId: unknown): boolean {
  if (!user.scoped) return true;
  const id = toId(villaId);
  return id !== null && user.villaIds.includes(id);
}

/**
 * Guard for routes under /bookings/[id]. Returns a 404 Response when the
 * booking doesn't exist or belongs to a villa outside the user's scope
 * (404 rather than 403 so other villas' booking ids can't be probed),
 * otherwise null.
 */
export async function bookingOutOfScope(user: SessionUser, bookingId: unknown): Promise<Response | null> {
  if (!user.scoped) return null; // existence is checked by the route itself
  const row = await q1<{ villaId: number }>(
    `SELECT villa_id AS villaId FROM bookings WHERE id = :id`,
    { id: bookingId }
  );
  if (!row || !user.villaIds.includes(Number(row.villaId))) return err("Not found", 404);
  return null;
}

/** 403 for a scoped user trying to put data into a villa outside their scope. */
export function villaForbidden(): Response {
  return err("You can only use villas assigned to your account", 403);
}
