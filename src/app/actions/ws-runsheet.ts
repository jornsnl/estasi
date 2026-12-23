"use server";

import { requireCouple, requireCoupleAdmin, type CoupleContext } from "@/lib/ws/access";
import { logActivity } from "@/lib/ws/couples";
import { isUuid, one, query } from "@/lib/ws/db";
import { moveRow } from "@/lib/ws/order";
import { indexForTime, timeKey } from "@/lib/ws/pure";
import { done, str } from "@/lib/ws/redirect";
import { PALETTE, peopleFor, rowsFor, type Person, type RunsheetRow } from "@/lib/ws/runsheet";

/**
 * Day planning and list tabs, saved row by row from the page. Sabine may
 * change every row; the couple only the rows they added themselves.
 */

type Result = { ok: true; rows: RunsheetRow[]; people: Person[] } | { ok: false; error: string };

const MAX = { at_time: 20, what: 1000, info: 4000, location: 300, rain_location: 300 } as const;
export interface RowInput {
  at_time?: string;
  /** The time is on the day after the wedding (after midnight). */
  next_day?: boolean;
  what?: string;
  info?: string;
  location?: string;
  rain_location?: string;
  people?: string[];
}

async function tabOf(ctx: CoupleContext, tabId: string) {
  if (!isUuid(tabId)) return null;
  return one<{ id: string; kind: string }>("select id, kind from runsheet_tabs where id = $1 and couple_id = $2", [tabId, ctx.couple.id]);
}

async function state(ctx: CoupleContext, tabId: string): Promise<Result> {
  const [rows, people] = await Promise.all([rowsFor(ctx.couple.id, tabId), peopleFor(ctx.couple.id)]);
  return { ok: true, rows, people };
}

/** Names that are new get a colour of their own (the couple may change it later). */
async function ensurePeople(ctx: CoupleContext, names: string[], colors: Record<string, string> = {}) {
  const existing = await peopleFor(ctx.couple.id);
  for (const name of names) {
    if (existing.some((p) => p.name.toLowerCase() === name.toLowerCase())) continue;
    const color = PALETTE.includes(colors[name]) ? colors[name] : PALETTE[(existing.length + 2) % PALETTE.length];
    await query(
      "insert into couple_people (couple_id, name, color, position) values ($1, $2, $3, $4) on conflict do nothing",
      [ctx.couple.id, name, color, existing.length + 1],
    );
    existing.push({ id: "", name, color });
  }
}

const cleanPeople = (list: unknown) =>
  [...new Set((Array.isArray(list) ? list : []).map((n) => String(n).trim().slice(0, 60)).filter(Boolean))].slice(0, 12);

/** Adds a row (rowId null) or saves one. A new time moves the row to its place in the time line. */
export async function saveRow(coupleId: string, tabId: string, rowId: string | null, input: RowInput, colors?: Record<string, string>): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const tab = ctx.planning ? await tabOf(ctx, tabId) : null;
  // The seating tab keeps the rows of the old "Opstelling" list as notes.
  if (!tab || !["schedule", "list", "seating"].includes(tab.kind)) return { ok: false, error: "Tabblad niet gevonden." };
  const people = cleanPeople(input.people);
  await ensurePeople(ctx, people, colors);
  const values = {
    at_time: String(input.at_time ?? "").trim().slice(0, MAX.at_time),
    what: String(input.what ?? "").slice(0, MAX.what),
    info: String(input.info ?? "").slice(0, MAX.info),
    location: String(input.location ?? "").trim().slice(0, MAX.location),
    rain_location: String(input.rain_location ?? "").trim().slice(0, MAX.rain_location),
  };
  // Only a row with a time can be on the day after.
  const nextDay = input.next_day === true && timeKey(values.at_time) !== Number.MAX_SAFE_INTEGER;

  if (!rowId) {
    await query(
      `insert into runsheet_rows (couple_id, tab_id, at_time, what, info, location, rain_location, people, who, position, created_by, created_by_name, by_admin, next_day)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, (select coalesce(max(position), 0) + 1 from runsheet_rows where tab_id = $2), $10, $11, $12, $13)`,
      [ctx.couple.id, tab.id, values.at_time, values.what, values.info, values.location, values.rain_location, people, people.join(", "),
       ctx.account.id, ctx.isAdmin ? "Sabine" : ctx.account.name.split(" ")[0], ctx.isAdmin, nextDay],
    );
    if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, "Regel toegevoegd in het draaiboek");
    return state(ctx, tab.id);
  }

  if (!isUuid(rowId)) return { ok: false, error: "Regel niet gevonden." };
  const row = await one<{ by_admin: boolean; at_time: string; next_day: boolean; what: string; source: string | null; source_id: string | null }>(
    "select by_admin, at_time, next_day, what, source, source_id from runsheet_rows where id = $1 and tab_id = $2",
    [rowId, tab.id],
  );
  if (!row) return { ok: false, error: "Regel niet gevonden." };
  if (row.by_admin && !ctx.isAdmin) return { ok: false, error: "Deze regel is van Sabine; die kunnen jullie bekijken maar niet wijzigen." };
  // A row from Eten en allergieën or Leveranciers: the name comes from there. The time can be changed
  // here too (feedback); it is written back to its source, so the meal moment or the supplier shows the
  // same time and the next sync keeps it. One time for one fact, never two that disagree.
  if (row.source) {
    values.what = row.what;
    if (values.at_time !== row.at_time) {
      if (timeKey(values.at_time) === Number.MAX_SAFE_INTEGER) {
        return { ok: false, error: "Vul een tijd in zoals 18:30. Een tijd weghalen doe je bij de bron (Eten of Leveranciers)." };
      }
      const written = await writeTimeToSource(ctx.couple.id, row.source, row.source_id, values.at_time);
      if (!written) values.at_time = row.at_time;
      else if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, `Tijd aangepast in het draaiboek: ${row.what} om ${values.at_time}`);
    }
  }
  await query(
    `update runsheet_rows set at_time = $2, what = $3, info = $4, location = $5, rain_location = $6, people = $7, who = $8, next_day = $9 where id = $1`,
    [rowId, values.at_time, values.what, values.info, values.location, values.rain_location, people, people.join(", "), nextDay],
  );
  if (tab.kind === "schedule" && (values.at_time !== row.at_time || nextDay !== row.next_day)) {
    const rows = await rowsFor(ctx.couple.id, tab.id);
    await moveRow("runsheet_rows", rowId, tab.id, indexForTime(rows, rowId, values.at_time, nextDay));
  }
  return state(ctx, tab.id);
}

/** The time of a meal moment or of a supplier's arrival or departure, changed from the run sheet. */
async function writeTimeToSource(coupleId: string, source: string, sourceId: string | null, time: string): Promise<boolean> {
  if (!isUuid(sourceId)) return false;
  const sql =
    source === "meal"
      ? "update meal_moments set at_time = $3 where id = $1 and couple_id = $2 returning id"
      : source === "supplier_from"
        ? "update couple_suppliers set present_from = $3 where id = $1 and couple_id = $2 returning id"
        : source === "supplier_until"
          ? "update couple_suppliers set present_until = $3 where id = $1 and couple_id = $2 returning id"
          : null;
  return sql ? Boolean(await one(sql, [sourceId, coupleId, time])) : false;
}

export async function deleteRow(coupleId: string, tabId: string, rowId: string): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const tab = ctx.planning ? await tabOf(ctx, tabId) : null;
  if (!tab || !isUuid(rowId)) return { ok: false, error: "Niet gevonden." };
  const row = await one<{ by_admin: boolean; source: string | null }>("select by_admin, source from runsheet_rows where id = $1 and tab_id = $2", [rowId, tab.id]);
  if (!row) return { ok: false, error: "Regel niet gevonden." };
  if (row.by_admin && !ctx.isAdmin) return { ok: false, error: "Deze regel is van Sabine." };
  if (row.source) return { ok: false, error: row.source === "meal" ? "Deze regel komt uit Eten en allergieën; haal daar de tijd weg." : "Deze regel komt uit Leveranciers; haal daar de tijd weg." };
  await query("delete from runsheet_rows where id = $1", [rowId]);
  return state(ctx, tab.id);
}

/** Dragging or the arrows: the time stays as it is (a time that does not fit turns light red). */
export async function moveRunsheetRow(coupleId: string, tabId: string, rowId: string, toIndex: number): Promise<Result> {
  const ctx = await requireCouple(coupleId);
  const tab = ctx.planning ? await tabOf(ctx, tabId) : null;
  if (!tab || !isUuid(rowId)) return { ok: false, error: "Niet gevonden." };
  const row = await one<{ by_admin: boolean }>("select by_admin from runsheet_rows where id = $1 and tab_id = $2", [rowId, tab.id]);
  if (!row) return { ok: false, error: "Regel niet gevonden." };
  if (row.by_admin && !ctx.isAdmin) return { ok: false, error: "Rijen van Sabine kunnen jullie niet verplaatsen." };
  await moveRow("runsheet_rows", rowId, tab.id, Math.max(0, Math.round(Number(toIndex) || 0)));
  return state(ctx, tab.id);
}

/** A colour for a name: every row with that name changes along. */
export async function setPersonColor(coupleId: string, personId: string, color: string): Promise<{ ok: boolean; people?: Person[] }> {
  const ctx = await requireCouple(coupleId);
  if (!isUuid(personId) || !PALETTE.includes(color)) return { ok: false };
  await query("update couple_people set color = $3 where id = $1 and couple_id = $2", [personId, ctx.couple.id, color]);
  return { ok: true, people: await peopleFor(ctx.couple.id) };
}

/** Sabine tidies up the list of names (rows keep the name, it just loses its colour). */
export async function deletePerson(coupleId: string, personId: string): Promise<{ ok: boolean; people?: Person[] }> {
  const ctx = await requireCoupleAdmin(coupleId);
  if (!isUuid(personId)) return { ok: false };
  await query("delete from couple_people where id = $1 and couple_id = $2", [personId, ctx.couple.id]);
  return { ok: true, people: await peopleFor(ctx.couple.id) };
}

// Tabs (Sabine only) ------------------------------------------------------------------------------

export async function saveTab(formData: FormData) {
  const ctx = await requireCoupleAdmin(str(formData, "coupleId", 40));
  const tabId = str(formData, "tabId", 40);
  const back = `/k/${ctx.couple.id}/draaiboek`;
  const title = str(formData, "title", 80);
  if (formData.get("intent") === "delete" && isUuid(tabId)) {
    await query("delete from runsheet_tabs where id = $1 and couple_id = $2", [tabId, ctx.couple.id]);
    done(back, "Tabblad verwijderd.");
  }
  if (!title) done(back, "Geef het tabblad een naam.", true);
  if (isUuid(tabId)) {
    await query("update runsheet_tabs set title = $3 where id = $1 and couple_id = $2", [tabId, ctx.couple.id, title]);
    done(`${back}?tab=${tabId}`, "Tabblad hernoemd.");
  }
  const kind = str(formData, "kind") === "schedule" ? "schedule" : "list";
  const tab = await one<{ id: string }>(
    "insert into runsheet_tabs (couple_id, title, kind, position) values ($1, $2, $3, (select coalesce(max(position), 0) + 1 from runsheet_tabs where couple_id = $1)) returning id",
    [ctx.couple.id, title, kind],
  );
  done(`${back}?tab=${tab!.id}`, "Tabblad toegevoegd.");
}

export async function moveTab(formData: FormData) {
  const ctx = await requireCoupleAdmin(str(formData, "coupleId", 40));
  const tabId = str(formData, "id", 40);
  if (isUuid(tabId)) await moveRow("runsheet_tabs", tabId, ctx.couple.id, str(formData, "direction") === "up" ? "up" : "down");
  done(`/k/${ctx.couple.id}/draaiboek`, "Volgorde aangepast.");
}
