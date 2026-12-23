import { firstName } from "@/lib/util/format";

/** The mail with the link to choose a password. Pure, so it is unit tested. */
export function accountMailText(input: { kind: "invite" | "reset"; student: boolean; name: string; link: string; again: string }): { subject: string; text: string } {
  const hello = `Hoi ${firstName(input.name) || "daar"},`;
  const place = input.student ? "de Future Weddings Academy" : "Your Wedding Space";
  const once = `De link werkt één keer en is maar kort geldig. Is hij verlopen? Vraag dan een nieuwe aan via ${input.again}`;
  if (input.kind === "invite") {
    return {
      subject: input.student ? "Welkom bij de Future Weddings Academy: maak je wachtwoord aan" : "Maak je wachtwoord aan voor Your Wedding Space",
      text: [hello, `Welkom bij ${place}! Je omgeving staat klaar.`, `Maak via deze link een wachtwoord aan:\n${input.link}`, `${once}\nJe logt in met dit e-mailadres.`, "Liefs,\nSabine"].join("\n\n"),
    };
  }
  return {
    subject: "Kies een nieuw wachtwoord",
    text: [
      hello,
      `Er is een nieuw wachtwoord aangevraagd voor je account bij ${place}.`,
      `Kies via deze link een nieuw wachtwoord:\n${input.link}`,
      once,
      "Heb je dit niet aangevraagd? Dan hoef je niets te doen, je oude wachtwoord blijft werken.",
      "Groet,\nSabine",
    ].join("\n\n"),
  };
}
