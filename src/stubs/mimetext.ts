/**
 * Stands in for `mimetext`, which the Agents SDK loads only to reply to
 * emails. This app never sends email, so the real library (about 230 KB) is
 * left out of the Worker bundle; see the alias in vite.config.ts.
 */
export function createMimeMessage(): never {
  throw new Error("Email replies are not supported in ArchArena.");
}
