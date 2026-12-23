import "server-only";
import { query } from "./db";
import { mealTotal, rsvpRowCount } from "./guest-counts";
import { dietSummary } from "./pure";
import { groupsOf } from "./rsvp";

export interface MealMoment {
  id: string;
  name: string;
  active: boolean;
  at_time: string;
  caterer: string;
  menu: string;
  updated_by_name: string;
  updated_at: Date | null;
}

export interface MealRow {
  id: string;
  kind: "person" | "group" | "rsvp";
  name: string;
  role: string;
  group_id: string | null;
  kids: boolean;
  /** RSVP rows: the kind of guest group, so "Deel van de dag" can sit right under the day guests. */
  group_kind: "day" | "evening" | "custom" | null;
  diet: string;
  /** moment id → ticked (person, or RSVP row on) and number (group, or the RSVP count). */
  cells: Record<string, { checked: boolean; count: number }>;
  /** RSVP rows: the diet summary of these guests. */
  summary: string;
  /** A supplier that eats along (Leveranciers, "Eet mee"). */
  supplier_id?: string | null;
  /** The couple itself: partner 1 or 2; the name comes from their details. */
  partner: 1 | 2 | null;
}

export interface MealGuest {
  id: string;
  name: string;
  group: string;
  group_id: string | null;
  is_kid: boolean;
  diet: string;
  attendance: string;
  partial_note: string;
  meals_reviewed: boolean;
  excluded: string[];
}

/**
 * Feedback Sabine (december): the couple is in the list as well. Someone who
 * already typed a partner as a person keeps that row, with its ticks and diet.
 */
async function ensurePartnerRows(coupleId: string) {
  const missing = await query<{ n: 1 | 2; first: string; last: string }>(
    `select p.n, trim(p.first) as first, trim(p.last) as last
       from couples c cross join lateral (values (1, c.partner1_first, c.partner1_last), (2, c.partner2_first, c.partner2_last)) as p (n, first, last)
      where c.id = $1 and trim(p.first) <> '' and not exists (select 1 from meal_rows r where r.couple_id = c.id and r.partner = p.n)
      order by p.n`,
    [coupleId],
  );
  for (const p of missing) {
    const full = `${p.first} ${p.last}`.trim();
    const adopted = await query(
      `update meal_rows set partner = $2 where id = (
         select id from meal_rows where couple_id = $1 and kind = 'person' and partner is null and supplier_id is null
            and (lower(trim(name)) = lower($3)
                 -- Only a first name: Lisa the photographer is not Lisa the bride.
                 or (lower(trim(name)) = lower($4) and (trim(role) = '' or role ~* '^bruid'))) order by position, created_at limit 1)
          and not exists (select 1 from meal_rows where couple_id = $1 and partner = $2) returning id`,
      [coupleId, p.n, full, p.first],
    );
    if (adopted.length) continue;
    // Position 0: above the other people (the order also puts the couple first).
    await query("insert into meal_rows (couple_id, kind, name, role, partner, position) values ($1, 'person', $2, 'Bruidspaar', $3, 0) on conflict do nothing", [coupleId, full, p.n]);
  }
}

/** Everything for "Eten en allergieën"; RSVP rows exist for every guest group, adults and children. */
export async function mealsFor(coupleId: string) {
  const groups = await groupsOf(coupleId);
  await ensurePartnerRows(coupleId);
  for (const g of groups) {
    await query(
      `insert into meal_rows (couple_id, kind, name, group_id, kids, position)
       values ($1, 'rsvp', $2, $3, false, 1000 + $5 * 2), ($1, 'rsvp', $4, $3, true, 1001 + $5 * 2)
       on conflict do nothing`,
      [coupleId, `${g.name} volwassenen`, g.id, `${g.name} kinderen`, g.position],
    );
  }
  const [moments, rows, cells, guests, exclusions] = await Promise.all([
    query<MealMoment>("select id, name, active, at_time, caterer, menu, updated_by_name, updated_at from meal_moments where couple_id = $1 order by position", [coupleId]),
    query<Omit<MealRow, "cells" | "summary">>(
      // A supplier that eats along (feedback Sabine 21) keeps the name and category it has on Leveranciers.
      `select r.id, r.kind,
              case when r.kind = 'rsvp' then g.name || case when r.kids then ' kinderen' else ' volwassenen' end
                   when r.supplier_id is not null then coalesce(nullif(s.name, ''), sc.name, r.name)
                   when r.partner = 1 then coalesce(nullif(trim(c.partner1_first || ' ' || c.partner1_last), ''), r.name)
                   when r.partner = 2 then coalesce(nullif(trim(c.partner2_first || ' ' || c.partner2_last), ''), r.name)
                   else r.name end as name,
              case when r.supplier_id is not null then coalesce(sc.name, r.role) when r.partner is not null then 'Bruidspaar' else r.role end as role,
              r.group_id, r.kids, g.kind as group_kind, r.diet, r.supplier_id, r.partner
         from meal_rows r join couples c on c.id = r.couple_id left join guest_groups g on g.id = r.group_id
         left join couple_suppliers s on s.id = r.supplier_id
         left join supplier_categories sc on sc.id = s.category_id
        where r.couple_id = $1 order by case r.kind when 'person' then 0 when 'group' then 1 else 2 end, r.partner nulls last, r.position, r.created_at`,
      [coupleId],
    ),
    query<{ row_id: string; moment_id: string; checked: boolean; count: number }>(
      "select c.* from meal_cells c join meal_rows r on r.id = c.row_id where r.couple_id = $1",
      [coupleId],
    ),
    query<Omit<MealGuest, "excluded">>(
      `select g.id, trim(g.first_name || ' ' || g.last_name) as name, coalesce(gg.name, 'Zonder groep') as "group", g.group_id, g.is_kid, g.diet,
              g.attendance, g.partial_note, g.meals_reviewed
         from guests g left join guest_groups gg on gg.id = g.group_id
        where g.couple_id = $1 and g.attendance <> 'no' order by gg.position nulls last, g.created_at`,
      [coupleId],
    ),
    query<{ guest_id: string; moment_id: string }>(
      "select e.* from guest_meal_exclusions e join guests g on g.id = e.guest_id where g.couple_id = $1",
      [coupleId],
    ),
  ]);
  const mealGuests: MealGuest[] = guests.map((g) => ({ ...g, excluded: exclusions.filter((e) => e.guest_id === g.id).map((e) => e.moment_id) }));

  const full: MealRow[] = rows.map((r) => {
    const own = Object.fromEntries(cells.filter((c) => c.row_id === r.id).map((c) => [c.moment_id, { checked: c.checked, count: c.count }]));
    if (r.kind !== "rsvp") return { ...r, cells: own, summary: "" };
    // Guests there part of the day are in their own rows ("Deel van de dag"), not in the group.
    const members = mealGuests.filter((g) => g.group_id === r.group_id && g.is_kid === r.kids && g.attendance === "yes");
    const auto = Object.fromEntries(moments.map((m) => [m.id, { checked: own[m.id]?.checked ?? false, count: rsvpRowCount(mealGuests, r, m.id) }]));
    return { ...r, cells: auto, summary: dietSummary(members.map((g) => g.diet)) };
  });
  // Totals per moment: people ticked, group numbers, RSVP groups that are on, partial guests ticked.
  const totals = Object.fromEntries(moments.map((m) => [m.id, mealTotal(full, mealGuests, m.id)]));
  return { moments, rows: full, guests: mealGuests, partial: mealGuests.filter((g) => g.attendance === "partial"), totals, groups };
}
