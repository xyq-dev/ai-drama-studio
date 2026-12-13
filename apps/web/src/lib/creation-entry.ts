// Old creation links name a single tool. Keep arbitrary fragments out of login redirects.
const creationFragments = new Set(["#auto-start", "#series-start", "#title-start", "#script-import", "#manual-start", "#inspiration", "#idea"]);

export function creationFragment(hash: string): string {
  return creationFragments.has(hash) ? hash : "";
}

export function withCreationFragment(path: string, hash: string) {
  const pathname = path.split("?")[0];
  if ((pathname !== "/" && pathname !== "/create") || path.includes("#")) return path;
  return path + creationFragment(hash);
}
