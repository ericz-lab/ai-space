const through = new WeakSet<Request>();

/** The remote entry let this request of a paired device in (entry.ts). */
export function markRemote(req: Request): void { through.add(req); }
/** Whether this request came through the remote entry, so an answer that names an address names the one reached there. */
export const isRemote = (req: Request): boolean => through.has(req);
