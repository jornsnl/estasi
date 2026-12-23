"use server";

import { notFound } from "next/navigation";
import { requireCouple, type CoupleContext } from "@/lib/ws/access";
import { logActivity } from "@/lib/ws/couples";
import { isUuid, one, query } from "@/lib/ws/db";
import { deleteFiles, storeUpload, UploadError } from "@/lib/ws/files";
import { done, str } from "@/lib/ws/redirect";

/**
 * Documents on "Jullie pakket" and "Facturen & Offertes". Sabine uploads,
 * replaces and deletes everywhere. The couple opens and downloads, and since
 * the feedback of december also adds its own invoices and quotes; it can only
 * replace or delete what it uploaded itself.
 */

const SECTIONS = { package: "/pakket#documenten", invoices: "/facturen" } as const;
type Section = keyof typeof SECTIONS;

function sectionOf(formData: FormData): Section {
  return str(formData, "section") === "invoices" ? "invoices" : "package";
}

/** Sabine for both sections; the couple only for the invoices. */
async function editor(formData: FormData, section: Section): Promise<CoupleContext> {
  const ctx = await requireCouple(str(formData, "coupleId", 40));
  if (!ctx.isAdmin && section !== "invoices") notFound();
  return ctx;
}

/** The document, when this account may change it. */
async function editable(ctx: CoupleContext, section: Section, id: string) {
  if (!isUuid(id)) return null;
  return one<{ id: string; title: string; couple_id: string | null; file_id: string }>(
    `select d.id, d.title, d.couple_id, d.file_id from documents d join files f on f.id = d.file_id
      where d.id = $1 and d.section = $3
        and (case when $4 then d.couple_id = $2 or d.couple_id is null
                  else d.couple_id = $2 and exists (select 1 from members m where m.couple_id = $2 and m.user_id = f.uploaded_by) end)`,
    [id, ctx.couple.id, section, ctx.isAdmin],
  );
}

export async function addDocument(formData: FormData) {
  const section = sectionOf(formData);
  const ctx = await editor(formData, section);
  const back = `/k/${ctx.couple.id}${SECTIONS[section]}`;
  // Fixed documents (for all couples) only exist on "Jullie pakket".
  const forAll = ctx.isAdmin && section === "package" && str(formData, "scope") === "all";
  try {
    const file = await storeUpload(formData.get("file"), { coupleId: ctx.couple.id, accountId: ctx.account.id });
    if (!file) done(back, "Kies eerst een bestand.", true);
    if (forAll) await query("update files set couple_id = null where id = $1", [file.id]);
    const title = str(formData, "title", 200) || file.name.replace(/\.[^.]+$/, "");
    await query(
      `insert into documents (couple_id, section, title, file_id, position)
       values ($1, $2, $3, $4, (select coalesce(max(position), 0) + 1 from documents where couple_id is not distinct from $1 and section = $2))`,
      [forAll ? null : ctx.couple.id, section, title, file.id],
    );
    if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, `Factuur of offerte toegevoegd: ${title}`);
  } catch (err) {
    if (err instanceof UploadError) done(back, err.message, true);
    throw err;
  }
  done(back, forAll ? "Document toegevoegd voor alle bruidsparen." : "Document toegevoegd.");
}

/** A new version: the same document, a new file. For a fixed document every couple sees it at once. */
export async function replaceDocument(formData: FormData) {
  const section = sectionOf(formData);
  const ctx = await editor(formData, section);
  const back = `/k/${ctx.couple.id}${SECTIONS[section]}`;
  const doc = await editable(ctx, section, str(formData, "documentId", 40));
  if (!doc) done(back, "Document niet gevonden.", true);
  try {
    const file = await storeUpload(formData.get("file"), { coupleId: ctx.couple.id, accountId: ctx.account.id });
    if (!file) done(back, "Kies eerst het nieuwe bestand.", true);
    if (doc.couple_id === null) await query("update files set couple_id = null where id = $1", [file.id]);
    await query("update documents set file_id = $2, updated_at = now() where id = $1", [doc.id, file.id]);
    await deleteFiles("delete from files where id = $1", [doc.file_id]);
    if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, `Nieuwe versie van document: ${doc.title}`);
  } catch (err) {
    if (err instanceof UploadError) done(back, err.message, true);
    throw err;
  }
  done(back, doc.couple_id === null ? "Nieuwe versie staat nu bij alle bruidsparen." : "Nieuwe versie opgeslagen.");
}

export async function deleteDocument(formData: FormData) {
  const section = sectionOf(formData);
  const ctx = await editor(formData, section);
  const back = `/k/${ctx.couple.id}${SECTIONS[section]}`;
  const doc = await editable(ctx, section, str(formData, "documentId", 40));
  if (!doc) done(back, "Document niet gevonden.", true);
  await query("delete from documents where id = $1", [doc.id]);
  await deleteFiles("delete from files where id = $1", [doc.file_id]);
  if (!ctx.isAdmin) await logActivity(ctx.couple.id, ctx.account.id, `Document verwijderd: ${doc.title}`);
  done(back, "Document verwijderd.");
}
