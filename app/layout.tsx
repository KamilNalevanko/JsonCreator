import type { Metadata } from "next";
import "./globals.css";
import HoverHelp from "./HoverHelp";

export const metadata: Metadata = {
  title: "CAP Letak Generator",
  description: "Jednoduchy generator letakov z hierarchie",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="sk">
      <body>
        {children}
        <HoverHelp />
      </body>
    </html>
  );
}
