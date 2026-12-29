import type { ReactNode } from "react";
// Root layout carries NO theme CSS/JS. Theme styles load only from the
// theme's own route chunk (CSS module imported by theme pages).
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="bn">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
