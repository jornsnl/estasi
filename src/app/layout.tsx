import type { Metadata } from "next";
import { metadataIcons } from "@/lib/brand-logo-urls";
// Inter, Cormorant Garamond and Playfair Display (the heading font of Your Wedding Space, see .ws-theme).
import "./fonts.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Future Weddings Academy", template: "%s · Future Weddings Academy" },
  description: "De online opleiding tot weddingplanner van Estasi Weddings.",
  robots: { index: false, follow: false },
  // The Academy logo by default (login, sign up page); the beheer and the couple portal set their own.
  icons: metadataIcons("academy"),
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="nl">
      <body>{children}</body>
    </html>
  );
}
