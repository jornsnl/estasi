import { describe, expect, it } from "vitest";
import { accountMailText } from "@/lib/domain/account-mail";
import { packageFromNotes, signupToLead } from "@/lib/pipeline/signup";
import { isSource, SOURCE_LABELS } from "@/lib/pipeline/rules";
import { mealTotal, planChildSync, type SyncGuest } from "@/lib/ws/guest-counts";
import { brandFor, MAIL_KINDS } from "@/lib/ws/mail-format";
import { absentGuests, indexForTime, MAX_ABSENT, timeOutOfOrder } from "@/lib/ws/pure";
import { headChange, tableSeats, type TableShape } from "@/lib/ws/seating-geometry";

describe("uitnodiging en wachtwoordmail (1)", () => {
  const mail = (kind: "invite" | "reset", student = true) =>
    accountMailText({ kind, student, name: "Lisa de Vries", link: "https://x.nl/auth/bevestigen?token_hash=abc", again: "https://x.nl/wachtwoord-vergeten" });
  it("has the link, the first name and where to get a new link", () => {
    for (const kind of ["invite", "reset"] as const) {
      const { subject, text } = mail(kind);
      expect(subject).toMatch(/wachtwoord/);
      expect(text).toContain("Hoi Lisa,");
      expect(text).toContain("https://x.nl/auth/bevestigen?token_hash=abc");
      expect(text).toContain("https://x.nl/wachtwoord-vergeten");
    }
  });
  it("speaks of the right environment, in the Academy brand for students", () => {
    expect(mail("reset", false).text).toContain("Your Wedding Space");
    expect(brandFor("academy_uitnodiging")).toBe("academy");
    expect(brandFor("academy_wachtwoord")).toBe("academy");
    expect(MAIL_KINDS.academy_uitnodiging).toBeTruthy();
  });
});

describe("pipeline (2, 5)", () => {
  it("reads the package back from a sign up", () => {
    const input = { name: "Lisa", email: "lisa@x.nl", phone: "0612345678", city: "Groningen", situation: "", motivation: "Pakket: A lijkt me ook wat", heardFrom: "", consent: true };
    const notes = (pkg: string) => {
      const r = signupToLead({ ...input, package: pkg }, "2026-12-23");
      return r.ok ? r.lead.notes : "";
    };
    expect(packageFromNotes(notes("B"))).toBe("B");
    expect(packageFromNotes(notes("A"))).toBe("A");
    expect(packageFromNotes(notes("twijfel"))).toBe("A");
    expect(packageFromNotes("")).toBe("A");
  });
  it("knows Breedenborg", () => {
    expect(isSource("breedenborg")).toBe(true);
    expect(SOURCE_LABELS.breedenborg).toBe("Breedenborg");
  });
});

describe("anderen afmelden (8)", () => {
  it("takes names, and a number without names", () => {
    expect(absentGuests(3, [{ name: "Piet de Boer", kid: false }, { name: "", kid: true }, { name: " Els ", kid: true }])).toEqual([
      { first: "Piet", last: "de Boer", kid: false },
      { first: "Gast 1 (naam onbekend)", last: "", kid: true },
      { first: "Els", last: "", kid: true },
    ]);
  });
  it("a child that is signed off is not added as coming", () => {
    const g = (id: string, first_name: string, over: Partial<SyncGuest> = {}): SyncGuest => ({ id, response_id: "r1", first_name, last_name: "", is_kid: false, invitation_child_id: null, ...over });
    const plan = (absent: SyncGuest[], names = ["Tim"]) =>
      planChildSync({
        invitations: [{ id: "i1", names: "Jan", group_id: null, response_id: "r1" }],
        children: names.map((name, i) => ({ id: `c${i}`, invitation_id: "i1", name, linked_guest_id: null, position: i })),
        responses: [{ id: "r1", attending: "yes", partial_note: "", form_id: null, group_id: null, relation: "" }],
        guests: [g("jan", "Jan"), ...absent],
      });
    // By name without the "Kind" tick, and only as a number.
    expect(plan([g("x", "Tim", { signed_off: true })])).toMatchObject({ upserts: [], links: [{ childId: "c0", guestId: "x" }] });
    expect(plan([g("x", absentGuests(1, [])[0].first, { signed_off: true })])).toMatchObject({ upserts: [], links: [{ childId: "c0", guestId: "x" }] });
    // Tim by name and coming: the number is about Sara, who is not mentioned.
    const two = plan([g("t", "Tim", { is_kid: true }), g("x", absentGuests(1, [])[0].first, { signed_off: true })], ["Sara", "Tim"]);
    expect(two.upserts).toEqual([]);
    expect(two.links).toEqual([{ childId: "c0", guestId: "x" }, { childId: "c1", guestId: "t" }]);
    // One signed off, two children: the other one is still added.
    expect(plan([g("x", absentGuests(1, [])[0].first, { signed_off: true })], ["Tim", "Sara"]).upserts).toHaveLength(1);
  });
  it("stays within bounds and ignores names beyond the number", () => {
    expect(absentGuests(0, [{ name: "Piet", kid: false }])).toEqual([]);
    expect(absentGuests(Number.NaN, [])).toEqual([]);
    expect(absentGuests(-2, [])).toEqual([]);
    expect(absentGuests(500, [])).toHaveLength(MAX_ABSENT);
  });
});

describe("tijden na middernacht (9)", () => {
  const day = [{ id: "a", at_time: "09:00" }, { id: "b", at_time: "23:30" }, { id: "c", at_time: "00:30", next_day: true }];
  it("is not out of order on the day after", () => {
    expect(day.map((_, i) => timeOutOfOrder(day, i))).toEqual([false, false, false]);
    expect(timeOutOfOrder([day[0], day[1], { id: "c", at_time: "00:30" }], 2)).toBe(true);
  });
  it("gets its place behind the evening", () => {
    expect(indexForTime(day, "x", "01:00", true)).toBe(3);
    expect(indexForTime(day, "x", "00:15", true)).toBe(2);
    expect(indexForTime(day, "x", "00:15")).toBe(0);
  });
});

describe("bruidspaar bij de eetmomenten (10)", () => {
  it("counts like any other person", () => {
    const row = (checked: boolean) => ({ kind: "person" as const, cells: { diner: { checked, count: 0 } } });
    expect(mealTotal([row(true), row(true), row(false)], [], "diner")).toBe(2);
  });
});

describe("kop van een lange tafel (11)", () => {
  const table = (change: Partial<TableShape> = {}): TableShape => ({ id: "x", shape: "long", x: 50, y: 50, rotation: 0, seats: 10, long_sides: "both", head_seats: false, head_side: "both", ...change });
  const left = table({ head_seats: true, head_side: "left" });
  const right = table({ head_seats: true, head_side: "right" });
  const both = table({ head_seats: true });
  const atHead = (t: TableShape) => tableSeats(t).filter((s) => Math.abs(s.y - 325) < 1).map((s) => (s.x < 500 ? "left" : "right"));

  it("has a chair at the chosen head only, with the same number of chairs", () => {
    expect(atHead(table())).toEqual([]);
    expect(atHead(left)).toEqual(["left"]);
    expect(atHead(right)).toEqual(["right"]);
    expect(atHead(both)).toEqual(["left", "right"]);
    for (const t of [table(), left, right, both]) expect(tableSeats(t)).toHaveLength(10);
  });
  it("a turned table has left at the top", () => {
    const spots = tableSeats({ ...left, rotation: 90 });
    expect(spots[9].y).toBe(Math.min(...spots.map((s) => s.y)));
  });
  it("loses nobody and seats nobody twice, whatever changes", () => {
    const shapes = [table(), left, right, both];
    for (const seats of [1, 2, 3, 9, 10])
      for (const long_sides of ["both", "one"] as const)
        for (const a of shapes)
          for (const b of shapes) {
            const taken = Array.from({ length: seats }, (_, i) => i);
            const next = headChange({ ...a, seats, long_sides }, { ...b, seats, long_sides }, taken);
            expect([...next.values()].sort((p, q) => p - q)).toEqual(taken);
          }
  });
  it("keeps who sits at a head that stays, and the places along the sides", () => {
    // both: 4 + 4 along the sides, 8 = left head, 9 = right head.
    expect(headChange(both, right, [9]).get(9)).toBe(9);
    expect(headChange(both, left, [8]).get(8)).toBe(9);
    // The first chair at the bottom stays the first at the bottom.
    expect(headChange(both, table(), [4]).get(4)).toBe(5);
  });
});

describe("losse stoel (12)", () => {
  it("is one chair exactly where it was put", () => {
    expect(tableSeats({ id: "c", shape: "chair", x: 20, y: 40, rotation: 0, seats: 1, long_sides: "both", head_seats: false })).toEqual([{ key: "t:c:0", x: 200, y: 260 }]);
  });
});
