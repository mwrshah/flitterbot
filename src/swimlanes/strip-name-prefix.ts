const SWIMLANE_NAME_PREFIXES = ["i-", "wr-", "bug-", "bs-", "fix-"] as const;

export function stripSwimlaneNamePrefix(name: string): string {
  for (const prefix of SWIMLANE_NAME_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  return name;
}
