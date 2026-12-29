// Public "/" is rewritten by proxy.ts to /theme-internal/<theme>. Reaching this page
// means the host did not resolve to a tenant theme.
export default function UnresolvedHost() {
  return <main><h1>404</h1><p>অজানা ডোমেইন</p></main>;
}
