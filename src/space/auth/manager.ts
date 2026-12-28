import { json } from "../http.ts";
import { bearer, isOperator, isOwner, tokenEquals } from "./caller.ts";

/**
 * Who may change what this Space runs on: its model gateway, its agent CLIs and their sign-ins. Only its manager: the
 * owner's session, a device credential, the operator token, or, where the access layer in front is the sign-in
 * (`SPACE_AUTH=external`) and no operator token is set, a request that presents no bearer at all.
 *
 * `isOperator` alone lets every request through in that last case, whatever it presents: an app, an agent's turn, an
 * outside consumer and another Space would all count as the manager. Here a bearer has to be one of the manager's.
 */
export type ManagerGuard = (req: Request) => Promise<Response | undefined>;

export type ManagerGuardOptions = {
  /** The operator token; "" when none is set. */
  token: string;
  /** A device credential (`space auth device-add`). */
  isDevice?: (token: string) => boolean;
  /** An app's, an agent turn's, a consumer's or a hub's credential: told apart from an unknown one only in the answer. */
  isOther: (token: string) => boolean | Promise<boolean>;
};

/** The refusal, or undefined when the request may go on. */
export function managerGuard(o: ManagerGuardOptions): ManagerGuard {
  return async (req) => {
    const presented = bearer(req);
    if (presented && !isOwner(req) && !tokenEquals(presented, o.token) && !(!o.token && o.isDevice?.(presented)))
      return (await o.isOther(presented)) ? json({ ok: false, error: "only the Space's manager may do this" }, 403) : json({ ok: false, error: "unauthorized" }, 401);
    return isOperator(req, o.token) ? undefined : json({ ok: false, error: "unauthorized" }, 401);
  };
}
