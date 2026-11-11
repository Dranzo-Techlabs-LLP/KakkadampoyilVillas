import { NextRequest } from "next/server";
import { q, q1, exec } from "@/lib/db";
import { guard, json, err } from "@/lib/api";
import { audit } from "@/lib/audit";
import { bookingOutOfScope, canAccessVilla, villaForbidden } from "@/lib/scope";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Ctx) {
  return guard("bookings.view", async (user) => {
    const { id } = await params;
    const booking = await q1<any>(
      `SELECT b.*, v.name AS villaName, v.color,
              u.name AS createdByName
         FROM bookings b
         JOIN villas v ON v.id = b.villa_id
         LEFT JOIN users u ON u.id = b.created_by
        WHERE b.id = :id`,
      { id }
    );
    // Outside a scoped user's villas → pretend it doesn't exist.
    if (!booking || !canAccessVilla(user, booking.villa_id)) return err("Not found", 404);
    const payments = await q(
      `SELECT id, kind, amount, b2b_amount AS b2bAmount, method, reference, note, paid_on AS paidOn, created_at AS createdAt
         FROM payments WHERE booking_id = :id ORDER BY paid_on, id`,
      { id }
    );
    return json({ booking, payments });
  });
}

// PATCH update / change status / cancel
export async function PATCH(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const b = await req.json().catch(() => null);
  if (!b) return err("Invalid body");

  // Cancellation path needs the cancel permission
  if (b.status === "cancelled") {
    return guard("bookings.cancel", async (user) => {
      const blocked = await bookingOutOfScope(user, id);
      if (blocked) return blocked;
      await exec(
        `UPDATE bookings SET status = 'cancelled', cancel_reason = :reason WHERE id = :id`,
        { id, reason: b.cancelReason ?? null }
      );
      // B2B commission is only owed if the stay happens. When the booking is
      // cancelled, drop the auto-booked commission expenses so reports and
      // accounting don't count a commission the partner isn't due.
      await exec(
        `DELETE FROM expenses WHERE booking_id = :id AND category = 'B2B Commission'`,
        { id }
      );
      await audit(user.id, "cancel", "booking", Number(id), b.cancelReason ?? "");
      return json({ ok: true });
    });
  }

  return guard("bookings.manage", async (user) => {
    const blocked = await bookingOutOfScope(user, id);
    if (blocked) return blocked;
    if ("villaId" in b && !canAccessVilla(user, b.villaId)) return villaForbidden();
    const fields: string[] = [];
    const p: any = { id };
    const map: Record<string, string> = {
      guestName: "guest_name", guestPhone: "guest_phone", guestPhone2: "guest_phone2",
      guestEmail: "guest_email", checkIn: "check_in", checkOut: "check_out",
      adults: "adults", children: "children", status: "status",
      totalAmount: "total_amount", source: "source", notes: "notes", villaId: "villa_id",
      guestLocation: "guest_location", b2bDetails: "b2b_details",
    };
    // Column widths — clamp so an over-long value can't fail the UPDATE.
    const maxLen: Record<string, number> = { guestLocation: 255, b2bDetails: 500 };
    for (const [k, col] of Object.entries(map)) {
      if (!(k in b)) continue;
      fields.push(`${col} = :${k}`);
      p[k] = k in maxLen
        ? (b[k] ? String(b[k]).trim().slice(0, maxLen[k]) : null)
        : b[k];
    }
    if (!fields.length) return err("Nothing to update");

    // If villa or dates change, validate range + check overlap against other bookings.
    if ("checkIn" in b || "checkOut" in b || "villaId" in b) {
      const current = await q1<any>(
        `SELECT villa_id, check_in, check_out FROM bookings WHERE id = :id`,
        { id }
      );
      if (!current) return err("Not found", 404);
      const villaId = "villaId" in b ? Number(b.villaId) : current.villa_id;
      const checkIn = "checkIn" in b ? String(b.checkIn) : String(current.check_in).slice(0, 10);
      const checkOut = "checkOut" in b ? String(b.checkOut) : String(current.check_out).slice(0, 10);
      if (checkOut <= checkIn) return err("Check-out must be after check-in");
      const clash = await q1<any>(
        `SELECT id, reference FROM bookings
          WHERE villa_id = :villaId AND status <> 'cancelled' AND id <> :id
            AND check_in < :checkOut AND check_out > :checkIn
          LIMIT 1`,
        { id, villaId, checkIn, checkOut }
      );
      if (clash && !b.allowOverlap) {
        return err(`Dates overlap booking ${clash.reference}`, 409);
      }
    }

    await exec(`UPDATE bookings SET ${fields.join(", ")} WHERE id = :id`, p);
    await audit(user.id, "update", "booking", Number(id));
    return json({ ok: true });
  });
}

// DELETE — hard-delete the booking. Payments cascade via FK; linked expenses
// (e.g. auto-booked B2B commission) are removed explicitly so no orphans are
// left behind (the FK only nulls booking_id).
export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return guard("bookings.manage", async (user) => {
    const row = await q1<any>(`SELECT reference, villa_id FROM bookings WHERE id = :id`, { id });
    if (!row || !canAccessVilla(user, row.villa_id)) return err("Not found", 404);
    await exec(`DELETE FROM expenses WHERE booking_id = :id`, { id });
    await exec(`DELETE FROM bookings WHERE id = :id`, { id });
    await audit(user.id, "delete", "booking", Number(id), row.reference);
    return json({ ok: true });
  });
}
