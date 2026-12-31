// Minimal layout for landing pages — no app header/footer/JS.
// The generic LandingFooter is rendered by the page itself so
// templates with their own sign-off/footer (Gur/Food) do not get
// a second generic footer below it.
export default function LandingLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
