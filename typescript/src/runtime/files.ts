import { Data, Schema } from "effect";
import type { Effect } from "effect";

/**
 * Files in an operation's contract. A file never travels as bytes in an input, an output, a
 * script's code or its result. An input holds a reference the host resolves (`FileInput`); the
 * script hands it to `files.place`, and the host writes the bytes onto the browser's machine and
 * into the page's file input. A download the page starts is collected by the host
 * (`files.collect`), which keeps the bytes and gives the script a `FileOutput` to return, and so
 * is a screenshot of the page or one element (`files.screenshot`).
 *
 * In an operation's published JSON Schema, every file field carries `format: "file"`: an input's
 * is a string reference, an output's an object with one `$file` property.
 */
export const fileFormat = "file";

/** The longest reference a host resolves. */
export const fileReferenceMaxLength = 2048;

/**
 * A caller's file, as an operation's input holds it: a reference the host resolves, such as an
 * upload handle. The script never reads the bytes; it passes the reference to `files.place`.
 */
export const FileInput = Schema.String.pipe(
  Schema.minLength(1),
  Schema.maxLength(fileReferenceMaxLength),
).annotations({
  title: "File",
  description: "A file reference the host resolves, such as an upload handle",
  jsonSchema: { format: fileFormat },
});

/** A file name ending a site takes, such as `.pdf` or `.tar.gz`. */
const FileExtension = Schema.String.pipe(Schema.pattern(/^\.[A-Za-z0-9][A-Za-z0-9._+-]{0,30}$/u));

/**
 * The limits a site states for one file input, such as "PDF or Word, up to 5 MB": `maxBytes`, the
 * most bytes the file may hold, and `extensions`, the name endings it takes, such as `.pdf`,
 * compared without case. A tool declares them on its input with `fileInputWithin` and passes them
 * to `files.place`. The host refuses a caller's file outside them as `InvalidInput`: when a run
 * starts, before it signs in or opens a page, and again before it sets the input. The host's own
 * caps and the input's `accept` still apply.
 */
export interface SiteFileLimits {
  readonly maxBytes?: number;
  readonly extensions?: readonly string[];
}
export const SiteFileLimits = Schema.Struct({
  maxBytes: Schema.optionalWith(Schema.Int.pipe(Schema.positive()), { exact: true }),
  extensions: Schema.optionalWith(
    Schema.Array(FileExtension).pipe(Schema.minItems(1), Schema.maxItems(50)),
    { exact: true },
  ),
});

/**
 * A caller's file input with the limits its site states. The operation's published input schema
 * carries them beside `format: "file"` as `maxBytes` and `extensions`, which is how a host knows
 * them before the run starts. Throws when the limits are not a positive whole number of bytes and
 * name endings such as `.pdf`.
 */
export const fileInputWithin = (limits: SiteFileLimits) =>
  FileInput.annotations({
    jsonSchema: {
      format: fileFormat,
      ...Schema.decodeUnknownSync(SiteFileLimits)(limits, { onExcessProperty: "error" }),
    },
  });

/** A file name as hosts report it: one path segment, no control characters. */
export const FileName = Schema.String.pipe(
  Schema.minLength(1),
  Schema.maxLength(255),
  Schema.filter((name) => !/[/\\\p{Cc}]/u.test(name) && name !== "." && name !== "..", {
    message: () => "a file name is one path segment without control characters",
  }),
);

/** A media type, `type/subtype` with optional parameters dropped. */
export const MediaType = Schema.String.pipe(
  Schema.pattern(/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u),
);

/**
 * A file a run produced, as its output holds it. `id` names it at the host. `download_url`, when
 * the host serves the bytes, is where the caller fetches them, until `expires_at` when it expires.
 */
export const FileFields = Schema.Struct({
  id: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(200)),
  name: FileName,
  media_type: MediaType,
  size: Schema.NonNegativeInt,
  sha256: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{64}$/u)),
  download_url: Schema.optionalWith(Schema.String.pipe(Schema.maxLength(8192)), { exact: true }),
  expires_at: Schema.optionalWith(Schema.String.pipe(Schema.maxLength(64)), { exact: true }),
});
export type FileFields = typeof FileFields.Type;

/** An output field holding a file the run collected: `{ "$file": { id, name, ... } }`. */
export const FileOutput = Schema.Struct({ $file: FileFields }).annotations({
  title: "File",
  description: "A file the run downloaded; the host serves its bytes",
  jsonSchema: { format: fileFormat },
});
export type FileObject = typeof FileOutput.Type;

/** What `files.place` reports once the page's file input holds the file. */
export interface PlacedFile {
  readonly name: string;
  readonly media_type: string;
  readonly size: number;
}
export const PlacedFile = Schema.Struct({
  name: FileName,
  media_type: MediaType,
  size: Schema.NonNegativeInt,
});

/** Byte caps a host sets for files; `defaultFileLimits` unless the host chooses others. */
export interface FileLimits {
  /** The most bytes one file may hold. */
  readonly fileBytes: number;
  /** The most files a run may place and collect together. */
  readonly runFiles: number;
  /** The most bytes a run's placed and collected files may hold together. */
  readonly runBytes: number;
}
export const defaultFileLimits: FileLimits = {
  fileBytes: 25 * 1024 * 1024,
  runFiles: 10,
  runBytes: 50 * 1024 * 1024,
};

/**
 * A download the host refused over its own caps, with the cap it went over: one file over the
 * per-file cap (`file`, refused `too_large`), or the run's files over its caps (`run`, refused
 * `run_limit`), counting the caller's files the run placed and the downloads it collected, with
 * the most files a run may hold. The page made the file, so it is the host's limit, never the
 * caller's input, and no change to the script's source makes that same file smaller.
 */
export const DownloadCap = Schema.Struct({
  limit: Schema.Literal("file", "run"),
  maxBytes: Schema.NonNegativeInt,
  maxFiles: Schema.optionalWith(Schema.NonNegativeInt, { exact: true }),
});
export type DownloadCap = typeof DownloadCap.Type;

/**
 * Why the host refused a file. Never names the file's contents.
 *
 * - `unknown_reference`: the reference is not one of this run's files.
 * - `unavailable`: the host could not read, write or set the file.
 * - `too_large`: the file is larger than the host's per-file cap.
 * - `run_limit`: the run already placed or collected as many files, or bytes, as the host allows.
 * - `type_mismatch`: the file's bytes are not of the type it declares.
 * - `executable`: the file is a program.
 * - `not_accepted`: the file input's `accept` attribute does not take the file.
 * - `field_not_found`: the field or element locator matched no element, or more than one.
 * - `not_file_input`: the field is not a file input.
 * - `other_site`: the field's page is not on the tool's site.
 * - `no_download`: no download finished within the wait.
 * - `invalid_download`: the server or the name claims a type with a signature, and the download is
 *   empty, its bytes prove no file type (an HTML page sent as a PDF), or it is a PDF cut short.
 * - `not_collected`: an output names a file this run did not collect.
 * - `printing`: the page already started its own print, so its browser refuses to save it as a PDF.
 */
export const FileRefusalReason = Schema.Literal(
  "unknown_reference",
  "unavailable",
  "too_large",
  "run_limit",
  "type_mismatch",
  "executable",
  "not_accepted",
  "field_not_found",
  "not_file_input",
  "other_site",
  "no_download",
  "invalid_download",
  "not_collected",
  "printing",
);
export type FileRefusalReason = typeof FileRefusalReason.Type;

/**
 * Where placing a file failed as the host's own fault (`unavailable`): opening the stored file
 * (`open`), reading its bytes (`read`), copying it to the browser's machine (`copy`), the page call
 * that sets the input (`set`), or the check that the input then held it (`check`). Only `set` and
 * `check` may have reached the page.
 */
export const FilePlacementStage = Schema.Literal("open", "read", "copy", "set", "check");
export type FilePlacementStage = typeof FilePlacementStage.Type;

/**
 * The host refused a file. `dispatched` is set when the refusal came after the host set the file
 * input, or may have, so an upload may have started; every other refusal reached no page.
 * `detail` says what the host found, such as the type a download claimed and what its bytes are,
 * never the file's contents. `stage` names where an `unavailable` placement failed; such a
 * placement without it says nothing of where, so it may have reached the page.
 */
export class FileRefused extends Data.TaggedError("FileRefused")<{
  readonly reason: FileRefusalReason;
  readonly dispatched?: true;
  readonly detail?: string;
  readonly stage?: FilePlacementStage;
}> {
  override get message() {
    const refused = `The host refused the file: ${this.reason}`;
    if (this.reason === "unknown_reference")
      return `${refused}. Only files sent with the request can be used, so another file needs a new request that includes it.`;
    return this.detail === undefined ? refused : `${refused}. ${this.detail}`;
  }
}

/**
 * Which file input `files.place` fills, as data the host turns into a locator on the page: the
 * input's accessible label (`getByLabel`, exact unless `exact` is false), or a Playwright selector
 * such as `input[type=file][name=receipt]`. Never code.
 */
export type FileField =
  | { readonly label: string; readonly exact?: boolean }
  | { readonly selector: string };
export const FileField = Schema.Union(
  Schema.Struct({
    label: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1000)),
    exact: Schema.optionalWith(Schema.Boolean, { exact: true }),
  }),
  Schema.Struct({ selector: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(2000)) }),
);

/** The longest download address a script is given. */
export const downloadUrlMaxLength = 2048;

/**
 * Why `files.collectAll` took no file from one download it saw.
 *
 * - `canceled`: the browser canceled the download, or it failed before it finished.
 * - `unfinished`: the download had not finished when the wait ended; the host stops it.
 * - `over_max`: the download began after the call's `max` downloads.
 * - `executable`: the download is a program.
 * - `unavailable`: the host could not read the downloaded file.
 * - `too_large`, `run_limit`: the download is over the host's per-file cap, or over what the
 *   run's caps leave, and the host leaves it out rather than failing the call.
 */
export const DownloadFailureReason = Schema.Literal(
  "canceled",
  "unfinished",
  "over_max",
  "executable",
  "unavailable",
  "too_large",
  "run_limit",
);
export type DownloadFailureReason = typeof DownloadFailureReason.Type;

/**
 * One download a `files.collectAll` trigger started: the file it collected, or why it took none
 * and the browser's suggested name. `url`, when the browser reported an `http:` or `https:`
 * address for the download, is that address, so a script can tell which item started it when
 * names repeat. After a redirect it is the final address, which may be a short-lived signed link,
 * so it goes to the script alone and is never stored: the file object carries no address.
 */
export const CollectedDownload = Schema.Union(
  Schema.Struct({
    file: FileOutput,
    url: Schema.optionalWith(Schema.String.pipe(Schema.maxLength(downloadUrlMaxLength)), {
      exact: true,
    }),
  }),
  Schema.Struct({
    failed: DownloadFailureReason,
    name: Schema.optionalWith(FileName, { exact: true }),
    url: Schema.optionalWith(Schema.String.pipe(Schema.maxLength(downloadUrlMaxLength)), {
      exact: true,
    }),
  }),
);
export type CollectedDownload = typeof CollectedDownload.Type;

/**
 * What `files.screenshot` captures: the page's viewport, the whole page with `fullPage`, or the one
 * visible element a Playwright `selector` names, as data the host writes into its own locator.
 */
export const ScreenshotTarget = Schema.Struct({
  selector: Schema.optionalWith(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(2000)), {
    exact: true,
  }),
  fullPage: Schema.optionalWith(Schema.Boolean, { exact: true }),
});
export type ScreenshotTarget = typeof ScreenshotTarget.Type;

/**
 * The run's file service, as the runner binds it into a script's context. The host implements it
 * outside the script's process (`makeRunFiles`), so bytes never reach the script.
 */
export interface FileChannel {
  /**
   * Puts the file `reference` names into the one file input `field` names, and reports what the
   * input now holds.
   */
  readonly place: (
    request: {
      readonly reference: string;
      readonly field: FileField;
      readonly timeoutSec: number;
    } & SiteFileLimits,
  ) => Effect.Effect<PlacedFile, FileRefused>;
  /** Starts capturing downloads; the returned slot names this capture. */
  readonly arm: () => Effect.Effect<string, FileRefused>;
  /** Waits for the slot's first finished download and keeps it for the caller. */
  readonly collect: (request: {
    readonly slot: string;
    readonly timeoutMs: number;
  }) => Effect.Effect<FileObject, FileRefused>;
  /**
   * Waits for every download the slot captured to finish, ending the capture, and keeps each
   * one within the caps, in the order downloads began; at most `max` are taken, and none is
   * dropped unreported. Refuses `no_download` when none began within the wait. A host without it
   * cannot run `files.collectAll`, which then fails before it arms a capture.
   */
  readonly collectAll?: (request: {
    readonly slot: string;
    readonly timeoutMs: number;
    readonly max?: number;
  }) => Effect.Effect<readonly CollectedDownload[], FileRefused>;
  /**
   * Takes a PNG screenshot of the run's page, or of one element on it, and keeps it for the caller
   * as `collect` keeps a download. Optional: a host without it refuses `files.screenshot`.
   */
  readonly screenshot?: (
    request: ScreenshotTarget & { readonly timeoutMs: number },
  ) => Effect.Effect<FileObject, FileRefused>;
  /**
   * Saves the run's page as a PDF with its print styles and keeps it for the caller as `collect`
   * keeps a download. Optional: a host without it refuses `files.pdf`.
   */
  readonly pdf?: (request: { readonly timeoutMs: number }) => Effect.Effect<FileObject, FileRefused>;
  /**
   * The host's per-file cap in bytes (`FileLimits.fileBytes`), past which `files.fetch` stops
   * reading an answer, which `collect` then refuses as it refuses any download over the cap.
   * Optional: without it, `files.fetch` reads the whole answer first.
   */
  readonly fileBytes?: number;
}

/** The context's `files`: what an operation's script calls. */
export interface ScriptFiles {
  /**
   * Puts the caller's file into one file input on the tool's site and returns what the input now
   * holds. `reference` is the input's `FileInput` value, passed as given. `field` names the
   * `<input type="file">` as data, `{ label: "Receipt" }` or `{ selector: "input[name=receipt]" }`;
   * a hidden input is fine. In one page call the host finds that element, checks it is one file
   * input whose frame is on the tool's site and whose `accept` takes the file, and only then sets
   * it. It refuses a reference that is not one of this run's files, a file over its caps, bytes
   * that are not of the declared type, a program, and each failed check; a refusal the caller's
   * file caused throws `InvalidInput`, any other `OperationFailure`. `maxBytes` and `extensions`,
   * the limits the site states for this input (`SiteFileLimits`), make it refuse a file over that
   * size (`too_large`) or with another name ending (`not_accepted`) the same way, before it sets
   * the input. Choosing a file can start an upload, so a run that placed a file may have sent it.
   * Never read a placed file back.
   */
  readonly place: (
    reference: string,
    options: { readonly field: FileField; readonly timeoutSec?: number } & SiteFileLimits,
  ) => Promise<PlacedFile>;
  /**
   * Runs `trigger`, the script's own execute calls that make the page start one download (a
   * click on an export link), with the host capturing downloads, and returns the downloaded
   * file for the output once it finished. It waits up to `timeoutMs` (30 s by default) after
   * the trigger for the download to finish. The bytes stay with the host; the returned object
   * carries only the file's metadata and sha256, and is returned as an output `FileOutput`. A
   * download over the host's per-file cap, or over what the run's caps leave, throws an
   * `OperationFailure` that names the cap, never `InvalidInput`: the page made the file, so the
   * limit is the host's and the caller has no other file to send. A download whose server or name
   * claims a type with a signature, and that is empty, whose bytes prove no file type (an HTML
   * sign-in page sent as a PDF) or that is a PDF cut short, throws an `OperationFailure`
   * (`invalid_download`) that says what came back. Bytes that prove another type are kept as it.
   */
  readonly collect: (
    trigger: () => Promise<unknown>,
    options?: { readonly timeoutMs?: number },
  ) => Promise<FileObject>;
  /**
   * Runs `trigger`, the script's own execute calls that make the page start several downloads,
   * such as one for each listed item, in any page of any browser context the run has, and
   * returns every download it started, in the order they began. It waits up to `timeoutMs`
   * (30 s by default) after the trigger: until the first `max` downloads to begin ended, or at least one began and
   * every one that began ended with no new one beginning for a moment. Each entry is the
   * collected `file`, returned as an output `FileOutput` as `collect` returns it, or `failed`
   * with the reason it holds no file (`canceled`, `unfinished`, `over_max`, `executable`,
   * `unavailable`, `too_large`, `run_limit`) and the browser's suggested `name`. `url` is the
   * download's `http:` or `https:` address when the browser reported one, for telling which item
   * started it; never put it in the output as the file. `max` bounds how many downloads it takes,
   * by default what the run's caps leave; each one past it is `over_max`. A download over the
   * host's per-file cap, or over what the run's caps leave, throws the same `OperationFailure`
   * naming the cap that `collect` throws, or, on a host that leaves it out, is `too_large` or
   * `run_limit`. No download at all, or an invalid one, throws as `collect` does. A host that
   * cannot take every download throws an `OperationFailure` before the trigger runs.
   */
  readonly collectAll: (
    trigger: () => Promise<unknown>,
    options?: { readonly timeoutMs?: number; readonly max?: number },
  ) => Promise<readonly CollectedDownload[]>;
  /**
   * Fetches the file at `url`, an `http:` or `https:` address, from the run's page with the page's
   * own session, and returns it for the output as `collect` returns a download. Use it for a
   * document the browser shows in its own viewer, such as a PDF, which starts no download for
   * `collect` to take. The page makes the request, so the address must be on the page's own site or
   * on one that lets the page read it; when the request fails, the address is asked once more with
   * cookies for the page's own site only, so another site's public link loads. It waits up to
   * `timeoutMs` (30 s by default). An answer other than 2xx, a web page sent without `attachment`,
   * an address the page cannot read, or a file whose transfer was cut off or did not finish in time
   * throws an `OperationFailure` that says which; so does a file `collect` would refuse, and an
   * answer over the host's per-file cap fails as soon as its bytes pass the cap. The site's 403
   * also carries its answer in the failure's `http`, with the transport `files.fetch`.
   */
  readonly fetch: (url: string, options?: { readonly timeoutMs?: number }) => Promise<FileObject>;
  /**
   * Has the host take a PNG screenshot of the page and returns it for the output, as `collect`
   * returns a download: of the viewport, of the whole page with `fullPage`, or of the one element
   * `selector` names once it is visible, waiting up to `timeoutMs` (30 s by default). A selector
   * that matches no visible element, or more than one, throws an `OperationFailure`
   * (`field_not_found`), as does a screenshot over the host's caps, which it names. Taking one
   * sends nothing to the site. The bytes stay with the host.
   */
  readonly screenshot: (
    options?: ScreenshotTarget & { readonly timeoutMs?: number },
  ) => Promise<FileObject>;
  /**
   * Has the host save the page as a PDF with the page's print styles, as the browser's own print
   * would, and returns it for the output as `collect` returns a download, named `page.pdf`. Use it
   * for a document the site offers only to print: call it on the page the site's print button
   * prints, without clicking that button. It waits up to `timeoutMs` (30 s by default). A page that
   * already started its own print, which a browser may let no other print of that tab follow, and a
   * PDF over the host's caps, which it names, throw an `OperationFailure`. Saving one sends nothing
   * to the site. The bytes stay with the host.
   */
  readonly pdf: (options?: { readonly timeoutMs?: number }) => Promise<FileObject>;
}

/** Whether `value` is shaped like a `FileOutput`, the only shape an output file takes. */
export const isFileObject = (value: unknown): value is FileObject =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.prototype.hasOwnProperty.call(value, "$file");
