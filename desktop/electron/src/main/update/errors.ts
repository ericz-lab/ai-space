import type { ManualReason } from "../../core/update.ts";
import type { UpdateProblem } from "../../shared/update.ts";

/** An update that came to nothing: what About says, and the detail for it and the log. */
export class UpdateError extends Error {
  constructor(
    readonly why: UpdateProblem,
    detail: string,
  ) {
    super(detail);
  }
}

/** A good release this copy must not be replaced with: the person installs it. */
export class NotOurs extends Error {
  constructor(
    readonly why: ManualReason,
    detail: string,
  ) {
    super(detail);
  }
}
