import "server-only";
import { audit } from "@/lib/academy";
import { createDevAccount, deleteDevAccount, setDevPassword } from "@/lib/auth/dev-auth";
import { createAccountWithPassword, createInvitedAccount, deleteAccount } from "@/lib/auth/supabase-auth";
import { setMustChangePassword } from "@/lib/auth/temporary-password";
import { getStore, type PackageType, type User } from "@/lib/data";
import { accountMailText } from "@/lib/domain/account-mail";
import { addMonths } from "@/lib/domain/access";
import { isActivated } from "@/lib/domain/account";
import { PACKAGE_LABELS, plural } from "@/lib/domain/labels";
import { supabaseEnabled } from "@/lib/supabase/config";
import { formatDate } from "@/lib/util/format";
import { newId } from "@/lib/util/id";
import { loginLink } from "@/lib/ws/logins";
import { appUrl, sendMail } from "@/lib/ws/mail";

/**
 * Accounts of students, and the mail with which someone chooses a password.
 *
 * Feedback Sabine (december): the mail "Maak een wachtwoord aan" did not arrive.
 * Supabase sent it with its own mailer, apart from all other mail of the app.
 * Now only the link comes from Supabase; the mail goes out the same way as the
 * other mails, so it is in the mail history too, sent or failed.
 */

/** Mails the link to choose a password: an invitation, or a reset for an account in use. */
export async function sendAccessMail(user: User, sentBy = ""): Promise<{ kind: "invite" | "reset"; sent: boolean }> {
  const kind = isActivated(user) ? "reset" : "invite";
  const student = user.role === "student";
  const link = await loginLink(user);
  const { subject, text } = accountMailText({ kind, student, name: user.name, link, again: `${appUrl()}/wachtwoord-vergeten` });
  const sent = await sendMail({
    to: user.email,
    subject,
    text,
    // sensitive: the link is not kept in the mail history.
    log: { kind: !student ? "inloglink" : kind === "invite" ? "academy_uitnodiging" : "academy_wachtwoord", sentBy, sensitive: true },
  });
  return { kind, sent };
}

export interface NewStudent {
  name: string;
  email: string;
  package: PackageType;
  purchasedAt: string;
  months: number;
  phone: string;
  city: string;
  companyName: string;
  ownerNotes: string;
  /** Sabine sets the password herself; then no mail is sent. */
  password?: { value: string; mustChange: boolean };
}

/**
 * Makes the account, profile and enrollment, and mails the invitation. Used by
 * "Cursist toevoegen" and by the pipeline. Throws AccountError with a message
 * for Sabine. A mail that fails does not undo the account: `mailed` is false.
 */
export async function createStudentAccount(owner: User, input: NewStudent): Promise<{ user: User; mailed: boolean }> {
  const store = getStore();
  const supabase = supabaseEnabled();
  const { name, email, password } = input;
  const now = new Date().toISOString();
  const id = !supabase
    ? await createDevAccount(email, name)
    : password
      ? await createAccountWithPassword(email, name, password.value)
      : await createInvitedAccount(email, name);
  let user: User;
  try {
    user = await store.createUser({ id, email, name, role: "student", activatedAt: password ? now : null, createdAt: now, lastActiveAt: null });
    await store.saveProfile({
      userId: id,
      phone: input.phone,
      city: input.city,
      companyName: input.companyName,
      photoFileId: null,
      instagram: "",
      website: "",
      intro: "",
      goals: "",
      updatedAt: now,
    });
    await store.createEnrollment({
      id: newId(),
      userId: id,
      package: input.package,
      purchasedAt: input.purchasedAt,
      endsAt: addMonths(input.purchasedAt, input.months),
      pausedAt: null,
      pauses: [],
      revokedAt: null,
      onlineCompletedAt: null,
      certificateReleasedAt: null,
      certificateCode: null,
      practicalStatus: "none",
      practicalCertificateReleasedAt: null,
      practicalCertificateCode: null,
      ownerNotes: input.ownerNotes,
    });
    if (password && !supabase) await setDevPassword(id, password.value);
    if (password?.mustChange) await setMustChangePassword(id, true);
  } catch (err) {
    // Do not leave a half made account behind (the users row cascades away with it).
    await (supabase ? deleteAccount(id) : deleteDevAccount(id)).catch(() => undefined);
    throw err;
  }
  await audit(
    owner,
    "Cursist aangemaakt",
    `Pakket ${input.package} · ${PACKAGE_LABELS[input.package]}, aankoopdatum ${formatDate(input.purchasedAt)}, toegang ${plural(input.months, "maand", "maanden")}${
      password ? `, wachtwoord ingesteld door opleider${password.mustChange ? " (cursist kiest bij eerste login een eigen)" : ""}` : ""
    }`,
    id,
  );
  if (password) return { user, mailed: false };
  const mailed = await sendAccessMail(user, owner.name).then(
    (r) => r.sent,
    (err) => {
      console.error(`[uitnodiging] ${(err as Error).message}`);
      return false;
    },
  );
  return { user, mailed };
}

/** What Sabine reads after making a student without a password of her own. */
export const invitedMessage = (email: string, mailed: boolean) =>
  mailed
    ? `De uitnodiging is gemaild naar ${email}.`
    : supabaseEnabled()
      ? "De uitnodiging kon niet worden gemaild. Kijk bij Mailgeschiedenis waarom, kies hieronder Uitnodiging opnieuw mailen, of stel een tijdelijk wachtwoord in."
      : "Stuur de activatielink hieronder naar de cursist.";
