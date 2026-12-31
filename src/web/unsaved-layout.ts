const fields = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What is still to be saved of the panel's layout once `saved` went through: a key's own entries one by one, as a change names only some of them. */
export function withoutSaved(unsaved: Record<string, unknown>, saved: Record<string, unknown>): Record<string, unknown> {
  const left: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(unsaved)) {
    if (!(key in saved)) left[key] = value;
    else if (fields(value) && fields(saved[key])) {
      const rest = Object.entries(value).filter(([k]) => !(k in (saved[key] as object)));
      if (rest.length) left[key] = Object.fromEntries(rest);
    }
  }
  return left;
}
