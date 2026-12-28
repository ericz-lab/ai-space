/** Machines as a list shows them: the ones that do not answer at the end, each group in the order it had. */
export const offlineLast = <T>(machines: readonly T[], online: (machine: T) => boolean): T[] => [...machines].sort((a, b) => Number(online(b)) - Number(online(a)));
