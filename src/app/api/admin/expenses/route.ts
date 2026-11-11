import { NextRequest } from "next/server";
import { q, q1, exec } from "@/lib/db";
import { guard, json, err } from "@/lib/api";
import { audit } from "@/lib/audit";
import { villaClause, canAccessVilla, villaForbidden } from "@/lib/scope";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  return guard("expenses.view", async (user) => {
    const sp = req.nextUrl.searchParams;
    const where: string[] = ["1=1"];
    // Scoped users: only their villas' expenses (general/no-villa rows hidden).
    const scope = villaClause(user, "e.villa_id", sp.get("villa"));
    const p: any = { ...scope.params };
    if (scope.sql) where.push(scope.sql);
    if (sp.get("from")) { where.push("e.spent_on >= :from"); p.from = sp.get("from"); }
    if (sp.get("to")) { where.push("e.spent_on <= :to"); p.to = sp.get("to"); }

    if (sp.get("booking")) { where.push("e.booking_id = :booking"); p.booking = Number(sp.get("booking")); }

    const expenses = await q(
      `SELECT e.id, e.villa_id AS villaId, v.name AS villaName, e.booking_id AS bookingId,
              bk.reference AS bookingRef, e.category, e.amount,
              e.description, e.spent_on AS spentOn, e.created_at AS createdAt
         FROM expenses e
         LEFT JOIN villas v ON v.id = e.villa_id
         LEFT JOIN bookings bk ON bk.id = e.booking_id
        WHERE ${where.join(" AND ")}
        ORDER BY e.spent_on DESC, e.id DESC
        LIMIT 500`,
      p
    );
    return json({ expenses });
  });
}

export async function POST(req: NextRequest) {
  return guard("expenses.manage", async (user) => {
    const b = await req.json().catch(() => null);
    if (!b) return err("Invalid body");
    const amount = Number(b.amount);
    if (!(amount > 0)) return err("Amount must be positive");
    // If a booking is linked but no villa given, inherit the booking's villa.
    let villaId = b.villaId || null;
    const bookingId = b.bookingId || null;
    let bookingVilla: number | null = null;
    if (bookingId) {
      const bk = await q1<any>(`SELECT villa_id AS villaId FROM bookings WHERE id = :id`, { id: bookingId });
      if (!bk) return err("Booking not found", 404);
      bookingVilla = bk.villaId;
      if (!villaId) villaId = bk.villaId;
    }
    // Scoped users may only record expenses against their own villas — no
    // general (villa-less) expenses and no other villa's bookings.
    if (user.scoped && (!canAccessVilla(user, villaId) ||
        (bookingVilla !== null && !canAccessVilla(user, bookingVilla)))) {
      return villaForbidden();
    }

    const res = await exec(
      `INSERT INTO expenses (villa_id, booking_id, category, amount, description, spent_on, created_by)
       VALUES (:villaId, :bookingId, :category, :amount, :description, :spentOn, :uid)`,
      {
        villaId,
        bookingId,
        category: b.category ?? "General",
        amount,
        description: b.description ?? null,
        spentOn: b.spentOn ?? new Date().toISOString().slice(0, 10),
        uid: user.id,
      }
    );
    await audit(user.id, "create", "expense", res.insertId);
    return json({ ok: true, id: res.insertId });
  });
}
