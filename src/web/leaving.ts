/**
 * What a page does before it goes away (a reload, the desktop client's restart): boxes save what is
 * typed in them at once instead of a moment later, and what only this page knows can be asked about first.
 */
const saves = new Set<() => void>();
const losses = new Set<() => boolean>();
const add = <T>(to: Set<T>, x: T) => {
  to.add(x);
  return () => void to.delete(x);
};

/** `save` runs when the page goes; returns the cleanup for an effect. */
export const onLeaving = (save: () => void) => add(saves, save);
/** `loses` says whether something would be gone with the page: messages that wait for a turn to end. */
export const atRisk = (loses: () => boolean) => add(losses, loses);

export const saveAll = () => {
  for (const save of saves) save();
};
export const wouldLose = () => [...losses].some((loses) => loses());

if (typeof window !== "undefined") window.addEventListener("pagehide", saveAll);
