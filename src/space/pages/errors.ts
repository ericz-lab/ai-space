/**
 * Every failure the API reports is a code, never page text: the app page maps codes to its own
 * language and the CLI to English. `detail` carries machine facts (a path, a limit) and, for a
 * conversation that could not start, what the Space said.
 */
/** The shared codes; a kind adds its own (kinds/<id>, `errors`), so any string is a code. */
export type BaseErrorCode =
  | "bad_request"
  | "bad_upload"
  | "bad_path"
  | "duplicate_path"
  | "no_files"
  | "no_index"
  | "too_large"
  | "too_many_files"
  | "zip_invalid"
  | "name_invalid"
  | "name_reserved"
  | "not_found"
  | "version_not_found"
  | "cross_origin"
  | "space_unavailable"
  | "message_empty"
  | "busy"
  | "edit_conflict"
  | "conversation_busy"
  | "chat_failed"
  | "interrupted"
  | "reserved_path"
  | "import_source"
  | "folder_not_empty"
  | "internal";

export type ErrorCode = BaseErrorCode | (string & {});

export class PageError extends Error {
  constructor(readonly code: ErrorCode, readonly status = 400, readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

/** English text for each shared code; kinds/index.ts adds the kinds' (ERROR_TEXT). */
export const BASE_ERROR_TEXT: Record<BaseErrorCode, string> = {
  bad_request: "the request is malformed",
  bad_upload: "send multipart form data, a zip, or text/html",
  bad_path: "a file path is not allowed",
  duplicate_path: "two files have the same path",
  no_files: "no files in the upload",
  reserved_path: "the folder _k/ is reserved for the page's own views; rename it",
  no_index: "a page needs index.html at its root (or the file of another kind of page, such as canvas.json)",
  too_large: "the upload is larger than the limit",
  too_many_files: "too many files",
  zip_invalid: "the zip file cannot be read",
  name_invalid: "names are lowercase letters, digits and '-', 1-63 characters, no '-' at either end",
  name_reserved: "that name is reserved",
  not_found: "no such page",
  version_not_found: "no such version",
  cross_origin: "cross-origin write refused",
  space_unavailable: "editing a page by conversation needs the Space's agents",
  message_empty: "write a message or select something on the page",
  edit_conflict: "the page changed since it was opened for editing",
  busy: "this page already has a message being worked on",
  conversation_busy: "that conversation is busy with another turn; try again when it finishes",
  chat_failed: "the conversation could not be started",
  interrupted: "the service restarted while the agent was working",
  import_source: "the import cannot read that source",
  folder_not_empty: "the export writes only into a new or empty folder; name another one, or empty this one first",
  internal: "internal error",
};
