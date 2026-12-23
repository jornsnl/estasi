"use server";

import { notFound } from "next/navigation";
import { requireCouple, type CoupleContext } from "@/lib/ws/access";
import { logActivity } from "@/lib/ws/couples";
import { isUuid, one, query, tx } from "@/lib/ws/db";
import { done, str } from "@/lib/ws/redirect";
import { seatingState, type SeatingState } from "@/lib/ws/seating";
import { ceremonyRows, ceremonySeats, cleanRows, evenRows, headChange, rowChange, tableSeats, type RowSeats, type TableShape } from "@/lib/ws/seating-geometry";
import { isObjectKind, planMove, type MoveSource, type MoveTarget } from "@/lib/ws/seating-moves";

/**
 * Opstelling. Sabine and the couple make the plans (shape, guest groups, tables, ceremony
 * rows; feedback Sabine 15: before, only Sabine could); the couple and Sabine place guests, typed names, styling and
 * ceremony elements, and move or swap them.
 */

type Result = { ok: true; state: SeatingState } | { ok: false; error: string };
const tab = (ctx: CoupleContext, layoutId?: string) => `/k/${ctx.couple.id}/draaiboek?soort=seating${layoutId ? `&opstelling=${layoutId}` : ""}`;

async function layoutOf(ctx: CoupleContext, layoutId: string) {
  if (!isUuid(layoutId)) return null;
  return one<{ id: string; kind: string }>("select id, kind from seating_layouts where id = $1 and couple_id = $2", [layoutId, ctx.couple.id]);
}
async function result(ctx: CoupleContext, layoutId: string): Promise<Result> {
  const state = await seatingState(ctx.couple.id, layoutId);
  return state ? { ok: true, state } : { ok: false, error: "Opstelling niet gevonden." };
}
const clampPct = (v: unknown) => Math.max(2, Math.min(98, Number(v) || 50));

// Plans (Sabine) -------------------------------------------------------------------------------------

async function groupIds(ctx: CoupleContext, formData: FormData) {
  const wanted = formData.getAll("groupIds").map(String).filter(isUuid);
  if (wanted.length === 0) return [];
  const rows = await query<{ id: string }>("select id from guest_groups where couple_id = $1 and id = any($2::uuid[])", [ctx.couple.id, wanted]);
  return rows.map((r) => r.id);
}
const int = (formData: FormData, name: string, fallback: number) => Math.max(1, Math.min(40, Math.round(Number(str(formData, name, 4))) || fallback));

// Feedback Sabine (15): the couple makes and changes layouts too, not only Sabine.
async function editor(coupleId: unknown): Promise<CoupleContext> {
  const ctx = await requireCouple(coupleId);
  if (!ctx.planning) notFound();
  return ctx;
}
const logEdit = async (ctx: CoupleContext, action = "Opstelling bijgewerkt") => {
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, action);
};

export async function saveLayout(formData: FormData) {
  const ctx = await editor(str(formData, "coupleId", 40));
  const layoutId = str(formData, "layoutId", 40);
  if (formData.get("intent") === "delete" && isUuid(layoutId)) {
    await query("delete from seating_layouts where id = $1 and couple_id = $2", [layoutId, ctx.couple.id]);
    await logEdit(ctx, "Opstelling verwijderd");
    done(tab(ctx), "Opstelling verwijderd.");
  }
  const kind = str(formData, "kind") === "ceremony" ? "ceremony" : "dinner";
  const shape = ["rows", "half", "circle"].includes(str(formData, "shape")) ? str(formData, "shape") : "rows";
  const rows = int(formData, "rows", 6);
  const perRow = int(formData, "seatsPerRow", 6);
  const values = [
    str(formData, "name", 80) || (kind === "dinner" ? "Dineropstelling" : "Ceremonieopstelling"), await groupIds(ctx, formData), shape,
    rows, perRow, str(formData, "sideLeft", 60), str(formData, "sideRight", 60),
  ];
  if (isUuid(layoutId)) {
    const old = await one<{ rows: number; seats_per_row: number; row_seats: RowSeats[] }>("select rows, seats_per_row, row_seats from seating_layouts where id = $1 and couple_id = $2", [layoutId, ctx.couple.id]);
    // Other numbers in the form = "alle rijen gelijk"; otherwise the rows set per row on the plan stay.
    const same = old && old.rows === rows && old.seats_per_row === perRow && cleanRows(old.row_seats).length > 0;
    const rowSeats = same ? cleanRows(old.row_seats) : evenRows(rows, perRow, perRow);
    await query(
      `update seating_layouts set name = $3, group_ids = $4, shape = $5, rows = $6, seats_per_row = $7, side_left = $8, side_right = $9, row_seats = $10
        where id = $1 and couple_id = $2`,
      [layoutId, ctx.couple.id, ...values, JSON.stringify(rowSeats)],
    );
    await logEdit(ctx);
    done(tab(ctx, layoutId), "Opstelling opgeslagen.");
  }
  const row = await one<{ id: string }>(
    `insert into seating_layouts (couple_id, kind, name, group_ids, shape, rows, seats_per_row, side_left, side_right, row_seats, position)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (select coalesce(max(position), 0) + 1 from seating_layouts where couple_id = $1)) returning id`,
    [ctx.couple.id, kind, ...values, JSON.stringify(kind === "ceremony" ? evenRows(rows, perRow, perRow) : [])],
  );
  await logEdit(ctx, kind === "dinner" ? "Dineropstelling gemaakt" : "Ceremonieopstelling gemaakt");
  done(tab(ctx, row!.id), kind === "dinner" ? "Dineropstelling gemaakt. Voeg tafels toe." : "Ceremonieopstelling gemaakt.");
}

// Tables (Sabine and the couple) -------------------------------------------------------------------------------------

/** A chair Sabine or the couple added themselves stays when it is empty; one made by dropping a guest has no name and goes with the guest. */
const OWN_CHAIR = "Losse stoel";
const dropEmptyChairs = (layoutId: string) =>
  query(
    `delete from seating_tables t where t.layout_id = $1 and t.shape = 'chair' and t.name = ''
        and not exists (select 1 from seating_seats s where s.layout_id = t.layout_id and s.seat_key = 't:' || t.id || ':0')`,
    [layoutId],
  );

/**
 * A guest dropped on an empty spot of the plan: a loose chair with that guest on
 * it (feedback Sabine, december). From the list, or from a chair they sat on.
 */
export async function placePerson(coupleId: string, layoutId: string, who: { guestId: string } | { seat: string }, x: number, y: number): Promise<Result> {
  const ctx = await editor(coupleId);
  const layout = await layoutOf(ctx, layoutId);
  if (!layout || layout.kind !== "dinner") return { ok: false, error: "Niet gevonden." };
  let person: { guest_id: string | null; name: string } | null = null;
  if ("guestId" in who) {
    const guest = isUuid(who.guestId) ? await one("select 1 from guests where id = $1 and couple_id = $2", [who.guestId, ctx.couple.id]) : null;
    if (guest) person = { guest_id: who.guestId, name: "" };
  } else {
    person = await one<{ guest_id: string | null; name: string }>(
      "select guest_id, name from seating_seats where layout_id = $1 and seat_key = $2 and object_id is null",
      [layout.id, String(who.seat)],
    );
  }
  if (!person) return { ok: false, error: "Deze gast is niet gevonden." };
  await tx(async (db) => {
    if ("seat" in who) await query("delete from seating_seats where layout_id = $1 and seat_key = $2", [layout.id, who.seat], db);
    // A guest sits on one chair per plan.
    if (person.guest_id) await query("delete from seating_seats where layout_id = $1 and guest_id = $2", [layout.id, person.guest_id], db);
    const chair = (await one<{ id: string }>(
      "insert into seating_tables (layout_id, shape, name, x, y, seats) values ($1, 'chair', '', $2, $3, 1) returning id",
      [layout.id, clampPct(x), clampPct(y)],
      db,
    ))!;
    await query("insert into seating_seats (layout_id, seat_key, guest_id, name) values ($1, $2, $3, $4)", [layout.id, `t:${chair.id}:0`, person.guest_id, person.name], db);
  });
  await dropEmptyChairs(layout.id);
  await logEdit(ctx);
  return result(ctx, layout.id);
}

export async function addTable(coupleId: string, layoutId: string, shape: "round" | "square" | "long" | "chair"): Promise<Result> {
  const ctx = await editor(coupleId);
  const layout = await layoutOf(ctx, layoutId);
  if (!layout || layout.kind !== "dinner") return { ok: false, error: "Niet gevonden." };
  await logEdit(ctx);
  if (shape === "chair") {
    // "+ Losse stoel" (feedback Sabine, december): along the bottom, next to the ones already there.
    const chairs = (await one<{ n: number }>("select count(*)::int as n from seating_tables where layout_id = $1 and shape = 'chair'", [layout.id]))!.n;
    await query("insert into seating_tables (layout_id, shape, name, x, y, seats) values ($1, 'chair', $2, $3, $4, 1)", [layout.id, OWN_CHAIR, 8 + (chairs % 9) * 10.5, 94 - (Math.floor(chairs / 9) % 4) * 6]);
    return result(ctx, layout.id);
  }
  const count = (await one<{ n: number }>("select count(*)::int as n from seating_tables where layout_id = $1 and shape <> 'chair'", [layout.id]))!.n;
  await query(
    "insert into seating_tables (layout_id, shape, name, x, y, seats) values ($1, $2, $3, $4, $5, $6)",
    // A grid of three across, so a new table does not land on an existing one.
    // A long table goes in the middle: at the side its heads would fall off the plan.
    [layout.id, ["round", "square", "long"].includes(shape) ? shape : "round", `Tafel ${count + 1}`, ...(shape === "long" ? [50, 22 + (count % 3) * 30] : [18 + (count % 3) * 32, 22 + (Math.floor(count / 3) % 3) * 30]), shape === "long" ? 10 : shape === "square" ? 4 : 8],
  );
  return result(ctx, layout.id);
}

export async function updateTable(
  coupleId: string,
  tableId: string,
  change: { x?: number; y?: number; rotation?: number; seats?: number; name?: string; long_sides?: string; /** Heads of a long table: none, both, or only one of them (feedback Sabine, december). */ heads?: "none" | "both" | "left" | "right"; duplicate?: boolean; remove?: boolean },
): Promise<Result> {
  const ctx = await editor(coupleId);
  if (!isUuid(tableId)) return { ok: false, error: "Niet gevonden." };
  const table = await one<TableShape & { layout_id: string }>(
    "select t.* from seating_tables t join seating_layouts l on l.id = t.layout_id where t.id = $1 and l.couple_id = $2",
    [tableId, ctx.couple.id],
  );
  if (!table) return { ok: false, error: "Niet gevonden." };
  if (change.remove) {
    await query("delete from seating_seats where layout_id = $1 and seat_key like $2", [table.layout_id, `t:${tableId}:%`]);
    await query("delete from seating_tables where id = $1", [tableId]);
    return result(ctx, table.layout_id);
  }
  if (change.duplicate) {
    await query(
      `insert into seating_tables (layout_id, shape, name, x, y, rotation, seats, long_sides, head_seats, head_side)
       select layout_id, shape, name || ' (kopie)', least(x + 8, 95), least(y + 8, 95), rotation, seats, long_sides, head_seats, head_side from seating_tables where id = $1`,
      [tableId],
    );
    return result(ctx, table.layout_id);
  }
  if (change.x !== undefined || change.y !== undefined) await query("update seating_tables set x = coalesce($2, x), y = coalesce($3, y) where id = $1", [tableId, change.x === undefined ? null : clampPct(change.x), change.y === undefined ? null : clampPct(change.y)]);
  if (change.rotation !== undefined) await query("update seating_tables set rotation = $2 where id = $1", [tableId, change.rotation === 90 ? 90 : 0]);
  if (change.name !== undefined) await query("update seating_tables set name = $2 where id = $1", [tableId, String(change.name).trim().slice(0, 60)]);
  if (change.long_sides !== undefined) await query("update seating_tables set long_sides = $2 where id = $1", [tableId, change.long_sides === "one" ? "one" : "both"]);
  if (change.heads !== undefined && table.shape === "long") {
    const head_seats = change.heads !== "none";
    const head_side = change.heads === "left" || change.heads === "right" ? change.heads : "both";
    await tx(async (db) => {
      await query("update seating_tables set head_seats = $2, head_side = $3 where id = $1", [tableId, head_seats, head_side], db);
      const taken = await query<{ seat_key: string; guest_id: string | null; name: string; object_id: string | null }>(
        "delete from seating_seats where layout_id = $1 and seat_key like $2 returning seat_key, guest_id, name, object_id",
        [table.layout_id, `t:${tableId}:%`],
        db,
      );
      const number = (key: string) => Number(key.split(":")[2]);
      const next = headChange(table, { ...table, head_seats, head_side }, taken.map((s) => number(s.seat_key)));
      for (const s of taken) {
        const to = next.get(number(s.seat_key));
        if (to === undefined) continue;
        await query("insert into seating_seats (layout_id, seat_key, guest_id, name, object_id) values ($1, $2, $3, $4, $5)", [table.layout_id, `t:${tableId}:${to}`, s.guest_id, s.name, s.object_id], db);
      }
    });
  }
  if (change.seats !== undefined && table.shape !== "chair") {
    const seats = Math.max(1, Math.min(60, Math.round(Number(change.seats)) || table.seats));
    await query("update seating_tables set seats = $2 where id = $1", [tableId, seats]);
    // Chairs that no longer exist give their guest back to the list.
    await query("delete from seating_seats where layout_id = $1 and seat_key like $2 and split_part(seat_key, ':', 3)::int >= $3", [table.layout_id, `t:${tableId}:%`, seats]);
  }
  return result(ctx, table.layout_id);
}

/**
 * Ceremony rows with an aisle: chairs per row and side, rows added or taken out
 * (`removed`: the row taken out, so the rows behind it move up with their
 * guests). Guests on chairs that no longer exist go back to "Te plaatsen".
 */
export async function updateRows(coupleId: string, layoutId: string, rows: RowSeats[], removed?: number): Promise<Result> {
  const ctx = await editor(coupleId);
  const layout = await layoutOf(ctx, layoutId);
  if (!layout || layout.kind !== "ceremony") return { ok: false, error: "Niet gevonden." };
  await logEdit(ctx);
  const after = cleanRows(rows);
  if (!after.length) return { ok: false, error: "Er moet minstens één rij blijven." };
  await tx(async (db) => {
    const current = (await one<{ rows: number; seats_per_row: number; row_seats: RowSeats[]; shape: "rows" | "half" | "circle" }>(
      "select rows, seats_per_row, row_seats, shape from seating_layouts where id = $1 for update",
      [layout.id],
      db,
    ))!;
    const before = ceremonyRows(current);
    const placed = (await query<{ seat_key: string }>("select seat_key from seating_seats where layout_id = $1", [layout.id], db)).map((r) => r.seat_key);
    const gone = typeof removed === "number" && Number.isInteger(removed) && removed >= 0 && removed < before.length ? removed : undefined;
    const { moves, lost } = rowChange(before, after, placed, gone);
    if (lost.length) await query("delete from seating_seats where layout_id = $1 and seat_key = any($2::text[])", [layout.id, lost], db);
    for (const m of moves) await query("update seating_seats set seat_key = $3 where layout_id = $1 and seat_key = $2", [layout.id, m.from, m.to], db);
    await query(
      "update seating_layouts set row_seats = $2, rows = $3, seats_per_row = $4 where id = $1",
      [layout.id, JSON.stringify(after), after.length, Math.max(1, ...after.map((r) => Math.max(r.left, r.right)))],
      db,
    );
  });
  return result(ctx, layout.id);
}

// Chairs and blocks (both) --------------------------------------------------------------------------------

/** A chair: a guest from the list, a typed name, or empty again. */
export async function setSeat(coupleId: string, layoutId: string, seatKey: string, value: { guestId?: string | null; name?: string }): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const layout = ctx.planning ? await layoutOf(ctx, layoutId) : null;
  if (!layout || !/^[A-Za-z]:[\w:-]{1,80}$/.test(seatKey)) return { ok: false, error: "Niet gevonden." };
  const guestId = value.guestId && isUuid(value.guestId) && (await one("select 1 from guests where id = $1 and couple_id = $2", [value.guestId, ctx.couple.id])) ? value.guestId : null;
  const name = String(value.name ?? "").trim().slice(0, 80);
  if (guestId) {
    // A guest sits on one chair per plan.
    await query("delete from seating_seats where layout_id = $1 and guest_id = $2", [layout.id, guestId]);
  }
  if (!guestId && !name) {
    await query("delete from seating_seats where layout_id = $1 and seat_key = $2", [layout.id, seatKey]);
  } else {
    await query(
      `insert into seating_seats (layout_id, seat_key, guest_id, name) values ($1, $2, $3, $4)
       on conflict (layout_id, seat_key) do update set guest_id = excluded.guest_id, name = excluded.name, object_id = null`,
      [layout.id, seatKey, guestId, guestId ? "" : name],
    );
  }
  await dropEmptyChairs(layout.id);
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, "Opstelling bijgewerkt");
  return result(ctx, layout.id);
}

/** Every chair key on the plan as it is now. */
function chairKeys(state: SeatingState): Set<string> {
  const spots = state.layout.kind === "dinner" ? state.tables.flatMap((t) => tableSeats(t)) : ceremonySeats(state.layout);
  return new Set(spots.map((s) => s.key));
}

/**
 * Moves whatever is on a chair, or an object, to another chair, another
 * object or a spot on the plan. A chair or object that is taken = swap.
 * Saved at once; the rest of the plan stays where it is.
 */
export async function moveItem(coupleId: string, layoutId: string, from: MoveSource, to: MoveTarget): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const layout = ctx.planning ? await layoutOf(ctx, layoutId) : null;
  const state = layout ? await seatingState(ctx.couple.id, layout.id) : null;
  if (!layout || !state) return { ok: false, error: "Niet gevonden." };
  const keys = chairKeys(state);
  const objects = new Set(state.blocks.map((b) => b.id));
  const valid = (p: MoveTarget | null | undefined) =>
    !!p && ("seat" in p ? keys.has(p.seat) : "object" in p ? objects.has(p.object) : Number.isFinite(p.point?.x) && Number.isFinite(p.point?.y));
  if (!valid(from) || "point" in from || !valid(to)) return { ok: false, error: "Die plek bestaat niet (meer)." };
  const target: MoveTarget = "point" in to ? { point: { x: clampPct(to.point.x), y: clampPct(to.point.y) } } : to;
  const plan = planMove(state.seats, state.blocks, from, target);
  if (plan.kind === "none") return plan.reason ? { ok: false, error: plan.reason } : { ok: true, state };
  await tx(async (db) => {
    const chairOps = plan.ops.flatMap((o) => (o.op === "chair" ? [o.key] : []));
    await query("delete from seating_seats where layout_id = $1 and seat_key = any($2::text[])", [layout.id, chairOps], db);
    for (const o of plan.ops) {
      if (o.op === "chair" && o.occupant) {
        await query(
          "insert into seating_seats (layout_id, seat_key, guest_id, name, object_id) values ($1, $2, $3, $4, $5)",
          [layout.id, o.key, o.occupant.guest_id, o.occupant.name, o.occupant.object_id],
          db,
        );
      } else if (o.op === "loose") {
        await query("update seating_blocks set x = $3, y = $4 where id = $1 and layout_id = $2", [o.id, layout.id, clampPct(o.x), clampPct(o.y)], db);
      }
    }
  });
  await dropEmptyChairs(layout.id);
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, "Opstelling bijgewerkt");
  return result(ctx, layout.id);
}

/**
 * An own object on the plan: styling with its own name (dinner) or a ceremony
 * element (BABS, music instrument, signing table, own block). On an empty
 * chair when `seatKey` is given, otherwise loose at x, y.
 */
export async function addObject(
  coupleId: string,
  layoutId: string,
  value: { kind: string; name?: string; seatKey?: string | null; x?: number; y?: number },
): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const layout = ctx.planning ? await layoutOf(ctx, layoutId) : null;
  if (!layout || !isObjectKind(value.kind)) return { ok: false, error: "Niet gevonden." };
  if (value.kind === "styling" ? layout.kind !== "dinner" : layout.kind !== "ceremony") return { ok: false, error: "Niet gevonden." };
  const name = String(value.name ?? "").trim().slice(0, 60);
  if (value.kind === "styling" && !name) return { ok: false, error: "Geef de styling een naam, bijvoorbeeld bloemstuk." };
  if ((value.kind === "music" || value.kind === "custom") && !name) return { ok: false, error: value.kind === "music" ? "Geef het instrument een naam, bijvoorbeeld piano." : "Geef het blok een naam." };
  const state = await seatingState(ctx.couple.id, layout.id);
  const seatKey = value.seatKey && state && chairKeys(state).has(value.seatKey) && !state.seats.some((s) => s.seat_key === value.seatKey) ? value.seatKey : null;
  await tx(async (db) => {
    const block = (await one<{ id: string }>(
      "insert into seating_blocks (layout_id, kind, name, x, y) values ($1, $2, $3, $4, $5) returning id",
      [layout.id, value.kind, name, clampPct(value.x), clampPct(value.y)],
      db,
    ))!;
    if (seatKey) await query("insert into seating_seats (layout_id, seat_key, guest_id, name, object_id) values ($1, $2, null, '', $3)", [layout.id, seatKey, block.id], db);
  });
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, "Opstelling bijgewerkt");
  return result(ctx, layout.id);
}

/** Renames or removes an object (a styling item from the styling plan goes back to the list). */
export async function updateObject(coupleId: string, objectId: string, change: { name?: string; remove?: boolean }): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  if (!ctx.planning || !isUuid(objectId)) return { ok: false, error: "Niet gevonden." };
  const block = await one<{ layout_id: string; styling_item_id: string | null }>(
    "select b.layout_id, b.styling_item_id from seating_blocks b join seating_layouts l on l.id = b.layout_id where b.id = $1 and l.couple_id = $2",
    [objectId, ctx.couple.id],
  );
  if (!block) return { ok: false, error: "Niet gevonden." };
  if (change.remove) await query("delete from seating_blocks where id = $1", [objectId]);
  else if (change.name !== undefined && !block.styling_item_id) await query("update seating_blocks set name = $2 where id = $1", [objectId, String(change.name).trim().slice(0, 60)]);
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, "Opstelling bijgewerkt");
  return result(ctx, block.layout_id);
}

export async function placeBlock(coupleId: string, layoutId: string, stylingItemId: string, x: number, y: number, remove = false): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const layout = ctx.planning ? await layoutOf(ctx, layoutId) : null;
  if (!layout || !isUuid(stylingItemId)) return { ok: false, error: "Niet gevonden." };
  if (remove) {
    await query("delete from seating_blocks where layout_id = $1 and styling_item_id = $2", [layout.id, stylingItemId]);
  } else if (await one("select 1 from styling_items where id = $1 and couple_id = $2", [stylingItemId, ctx.couple.id])) {
    await query(
      `insert into seating_blocks (layout_id, styling_item_id, x, y) values ($1, $2, $3, $4)
       on conflict (layout_id, styling_item_id) do update set x = excluded.x, y = excluded.y`,
      [layout.id, stylingItemId, clampPct(x), clampPct(y)],
    );
  }
  return result(ctx, layout.id);
}
