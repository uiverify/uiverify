import type { ErrorClass, Stage } from "./failure-report";

/** The CLI declining to run for a reason it explains in its own words: an operational failure, so it goes
 *  through `softFail`. `report` is what the failure report sends, or null when the refusal sends none. */
export class RefusalError extends Error {
  constructor(
    message: string,
    readonly report: { stage: Stage; errorClass: ErrorClass } | null,
  ) {
    super(message);
    this.name = "RefusalError";
  }
}
