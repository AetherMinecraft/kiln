import { basename, posix } from "node:path"

import {
  CliFilePath,
  CliVolumeName,
  type CliDirectory,
  type CliInvalid,
} from "@workspace/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import {
  forceFlag,
  refuseToReplace,
  saveFileStreamEffect,
} from "../downloads.js"
import {
  createSftpFileSyncTransport,
  renderFileSyncHuman,
  runFileSyncEffect,
  type FileSyncController,
} from "../file-sync.js"
import { commandError, toCommandError, usageError } from "../errors.js"
import { defaultRemotePath, readText } from "../inputs.js"
import { answer, formatBytes, line, lines, tableOr } from "../output.js"
import {
  destinationPath,
  directoryPath,
  instanceId,
  remotePath,
} from "../params.js"
import {
  chmodSftpEffect,
  downloadSftpFileEffect,
  uploadSftpFileEffect,
  withSftp,
} from "../sftp.js"

// `kiln files ...`: an instance's files by ID, through the CLI API; a game server's SFTP transfers and chmod go to its Relay.

// One of an App's or a Relay's volumes, read in place of its own files.
const volumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Use one of an App's volumes, or a Relay's, by its ID or name, rather than its own files"
  ),
  Flag.filter(Schema.is(CliVolumeName), () => "a volume's ID or name"),
  Flag.optional
)
// One of an App's volumes to change; a Relay's are read-only.
const changedVolumeFlag = Flag.String("volume").pipe(
  Flag.withDescription(
    "Change one of an App's volumes, by its ID or name, rather than its own files"
  ),
  Flag.filter(Schema.is(CliVolumeName), () => "a volume's ID or name"),
  Flag.optional
)
const inVolume = (volume: Option.Option<string>) =>
  Option.match(volume, {
    onNone: () => ({}),
    onSome: (name) => ({ volume: name }),
  })

type Entry = (typeof CliDirectory.Type)["entries"][number]

// Folders first, then files, each by name whatever its case. `--json`
// keeps Hearth's order: it is the API's answer, passed on as it is.
const sortedForPeople = (entries: ReadonlyArray<Entry>) =>
  [...entries].sort(
    (left, right) =>
      Number(right.kind === "directory") - Number(left.kind === "directory") ||
      compareNames(left.path, right.path)
  )

const compareNames = (left: string, right: string) => {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  return a < b ? -1 : a > b ? 1 : 0
}

const list = Command.make(
  "list",
  { id: instanceId, path: directoryPath, volume: volumeFlag },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Every page of the directory, as one.
      const entries: Array<Entry> = []
      let cursor: string | null = null
      let directory = path
      do {
        const page: typeof CliDirectory.Type = yield* api.files.list({
          params: { id },
          query: { path, ...(cursor ? { cursor } : {}), ...inVolume(volume) },
        })
        entries.push(...page.entries)
        directory = page.path
        cursor = page.cursor
      } while (cursor !== null)
      return answer({ path: directory, entries, cursor: null }, (listed) =>
        tableOr(
          "No files found.",
          ["PATH", "SIZE"],
          sortedForPeople(listed.entries).map((entry) => [
            // A directory's path ends in / as Hearth answers it.
            entry.kind === "directory" && !entry.path.endsWith("/")
              ? `${entry.path}/`
              : entry.path,
            entry.size === null ? "-" : formatBytes(entry.size),
          ])
        )
      )
    })
  )
).pipe(Command.withDescription("List a directory of an instance's files"))

const read = Command.make(
  "read",
  { id: instanceId, path: remotePath, volume: volumeFlag },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const file = yield* api.files
        .read({ params: { id }, query: { path, ...inVolume(volume) } })
        .pipe(
          Effect.catchIf(
            (refusal): refusal is CliInvalid =>
              refusal._tag === "CliInvalid" && refusal.reason === "too_large",
            (refusal) => tooLargeToRead(id, path, volume, refusal)
          )
        )
      return answer(file, ({ content }) => content)
    })
  )
).pipe(Command.withDescription("Print a file"))

// A value as it can be pasted: quoted when a shell would otherwise split or
// expand it.
const shellQuoted = (value: string) =>
  /^[A-Za-z0-9._/-]+$/u.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`

// A path as it can be pasted after a command's options: after `--` when it
// would read as a flag.
const shellArgument = (value: string) =>
  value.startsWith("-") ? `-- ${shellQuoted(value)}` : shellQuoted(value)

// The Relay hands over a file whole only up to what its editor opens; a
// larger one is downloaded instead.
const tooLargeToRead = (
  id: string,
  path: string,
  volume: Option.Option<string>,
  refusal: CliInvalid
) =>
  commandError({
    code: "invalid_request",
    message: `${path} is too large to print with \`kiln files read\`. Download it with \`kiln files download ${id}${Option.match(volume, { onNone: () => "", onSome: (name) => ` --volume=${shellQuoted(name)}` })} ${shellArgument(path)}\`.`,
    ...(refusal.requestId === undefined
      ? {}
      : { requestId: refusal.requestId }),
    ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
  })

const download = Command.make(
  "download",
  {
    id: instanceId,
    remote: remotePath,
    local: Argument.String("local").pipe(
      Argument.withDescription(
        "Where to save it; its name, here, when left out"
      ),
      Argument.optional
    ),
    force: forceFlag,
    volume: volumeFlag,
  },
  asking(({ force, id, local, remote, volume }) =>
    Effect.gen(function* () {
      const localPath = local._tag === "Some" ? local.value : basename(remote)
      yield* refuseToReplace(localPath, force)
      const { api, session } = yield* Hearth
      // A game server's own files come over SFTP, straight from its Relay;
      // any other instance's, or a volume's, isn't served there, and comes
      // through Hearth. Asking for its SFTP connection tells them apart
      // without asking after anything else.
      const sftp = Option.isSome(volume)
        ? Option.none()
        : yield* api.servers.sftp({ params: { id } }).pipe(
            Effect.map(Option.some),
            Effect.catchTag("CliInvalid", () => Effect.succeed(Option.none()))
          )
      const downloaded = Option.isSome(sftp)
        ? yield* downloadSftpFileEffect({
            connection: sftp.value,
            force,
            localPath,
            remotePath: remote,
            session,
          })
        : yield* api.files
            .download({
              params: { id },
              query: { path: remote, ...inVolume(volume) },
            })
            .pipe(
              Effect.provideService(RequestTimeout, longRequest),
              Effect.flatMap(({ body, headers }) =>
                saveFileStreamEffect({
                  force,
                  localPath,
                  size: headers["x-kiln-size"],
                  stream: body,
                })
              ),
              Effect.map((saved) => ({ ...saved, remotePath: remote }))
            )
      return answer(
        {
          bytes: downloaded.bytes,
          localPath: downloaded.localPath,
          remotePath: downloaded.remotePath,
        },
        (result) =>
          line(
            `Downloaded ${result.remotePath} to ${result.localPath} (${formatBytes(result.bytes)}).`
          )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Download a file: a game server's over SFTP, an App's or a volume's through Hearth"
  )
)

// What the CLI API writes at once, as a Relay edits a file; anything larger
// goes over SFTP.
const MAXIMUM_WRITE_BYTES = 2 * 1024 * 1024
const tooLargeToWrite =
  "The CLI API writes at most 2 MiB of text. Send a larger file with `kiln files upload`."

const write = Command.make(
  "write",
  {
    id: instanceId,
    path: remotePath,
    source: Argument.String("source").pipe(
      Argument.withDescription(
        "A local file, or - for standard input, which it reads when left out"
      ),
      Argument.withDefault("-")
    ),
  },
  asking(({ id, path, source }) =>
    Effect.gen(function* () {
      const content = yield* readText(
        source,
        MAXIMUM_WRITE_BYTES,
        tooLargeToWrite
      )
      const { api } = yield* Hearth
      const written = yield* api.files
        .write({ params: { id }, payload: { path, content } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(written, (file) =>
        line(`Wrote ${file.path} (${formatBytes(file.size)}).`)
      )
    })
  )
).pipe(
  Command.withDescription(
    "Write a text file, up to 2 MiB, making the folders it goes in"
  )
)

// What `upload` takes as a URL rather than a local file.
const urlOf = (source: string) =>
  /^https?:\/\//iu.test(source) && URL.canParse(source) ? new URL(source) : null

const upload = Command.make(
  "upload",
  {
    id: instanceId,
    source: Argument.String("source").pipe(
      Argument.withDescription(
        "A local file, sent over SFTP, or an HTTPS URL the Relay downloads"
      )
    ),
    remote: destinationPath,
  },
  asking(({ id, remote, source }) =>
    Effect.gen(function* () {
      const url = urlOf(source)
      if (url && url.protocol !== "https:") {
        return yield* usageError("The Relay downloads from HTTPS URLs only.")
      }
      if (url && (url.username || url.password)) {
        return yield* usageError(
          "The URL can't carry credentials; the Relay downloads public files."
        )
      }
      const path = Option.isSome(remote)
        ? remote.value
        : yield* defaultRemotePath(source, url)
      const { api, session } = yield* Hearth
      if (url) {
        const uploaded = yield* api.files
          .uploadUrl({ params: { id }, payload: { path, url: source } })
          .pipe(Effect.provideService(RequestTimeout, longRequest))
        return answer(uploaded, (file) =>
          line(
            `Downloaded URL to ${file.path} on the Relay (${formatBytes(file.size)}).`
          )
        )
      }
      const connection = yield* api.servers.sftp({ params: { id } })
      const uploaded = yield* uploadSftpFileEffect({
        connection,
        localPath: source,
        remotePath: path,
        session,
      })
      return answer(
        {
          bytes: uploaded.bytes,
          localPath: uploaded.localPath,
          remotePath: uploaded.remotePath,
        },
        (result) =>
          line(
            `Uploaded ${result.localPath} to ${result.remotePath} (${formatBytes(result.bytes)}).`
          )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Upload a local file over SFTP, or have the Relay download an HTTPS URL, making the folders it goes in"
  )
)

// A file or folder inside an instance's files, never their top folder.
const isChangedPath = (path: string) =>
  Schema.is(CliFilePath)(path) &&
  path.split("/").some((part) => part !== "" && part !== ".")
const changedPathExpectation =
  "a file or folder inside the instance's files, such as mods/old.jar, with no / at the start and no .. in it"
const changedPath = (name: string, description: string) =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.filter(isChangedPath, () => changedPathExpectation)
  )

const deleteFiles = Command.make(
  "delete",
  {
    id: instanceId,
    paths: changedPath("path", "A file or folder to delete").pipe(
      Argument.atLeast(1)
    ),
    recursive: Flag.Boolean("recursive").pipe(
      Flag.withAlias("r"),
      Flag.withDescription(
        "Delete folders that aren't empty, with everything in them"
      ),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
    volume: changedVolumeFlag,
  },
  asking(({ id, paths, recursive, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const deleted = yield* api.files
        .delete({
          params: { id },
          payload: { paths, recursive, ...inVolume(volume) },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(deleted, (done) =>
        done.paths.length === 1
          ? line(`Deleted ${done.paths[0]}.`)
          : lines([
              `Deleted ${done.paths.length} files and folders:`,
              ...done.paths.map((path) => `  ${path}`),
            ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Delete files and folders"),
  Command.withDescription(
    "Delete files and folders. A folder that isn't empty needs --recursive. Every path is checked before any is deleted."
  ),
  Command.withExamples([
    {
      command: "kiln files delete <id> logs/old.log crash-reports",
      description: "A file and an empty folder",
    },
    {
      command: "kiln files delete <id> mods/old --recursive",
      description: "A folder and everything in it",
    },
  ])
)

const mkdir = Command.make(
  "mkdir",
  {
    id: instanceId,
    path: changedPath("path", "The folder to make"),
    volume: changedVolumeFlag,
  },
  asking(({ id, path, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const made = yield* api.files
        .mkdir({ params: { id }, payload: { path, ...inVolume(volume) } })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(made, (folder) => line(`Made folder ${folder.path}/.`))
    })
  )
).pipe(
  Command.withDescription("Make a folder and any missing folders above it")
)

const move = Command.make(
  "move",
  {
    id: instanceId,
    from: changedPath("from", "The file or folder to move"),
    to: changedPath(
      "to",
      "Where it goes: a path nothing is at, or a folder ending in / to move it into"
    ),
    volume: changedVolumeFlag,
  },
  asking(({ from, id, to, volume }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      // Into a folder, as `mv` takes one ending in /.
      const destination = to.endsWith("/")
        ? `${to}${posix.basename(posix.normalize(from))}`
        : to
      const moved = yield* api.files
        .move({
          params: { id },
          payload: { from, to: destination, ...inVolume(volume) },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(moved, (done) => line(`Moved ${done.from} to ${done.to}.`))
    })
  )
).pipe(
  Command.withShortDescription("Move or rename a file or folder"),
  Command.withDescription(
    "Move or rename a file or folder. A destination ending in / moves it into that folder."
  ),
  Command.withExamples([
    {
      command: "kiln files move <id> server.properties server.properties.bak",
      description: "Rename a file",
    },
    {
      command: "kiln files move <id> fabric-api.jar mods/",
      description: "Move a file into a folder",
    },
  ])
)

// A mode as `chmod` writes it in octal, such as 755 or 0644.
const isMode = (value: string) => /^0?[0-7]{3}$/u.test(value)

const chmod = Command.make(
  "chmod",
  {
    id: instanceId,
    mode: Argument.String("mode").pipe(
      Argument.withDescription("The mode in octal, such as 755 or 644"),
      Argument.filter(isMode, () => "a mode in octal, such as 755 or 644")
    ),
    paths: changedPath("path", "A file or folder").pipe(Argument.atLeast(1)),
  },
  asking(({ id, mode, paths }) =>
    Effect.gen(function* () {
      const { api, session } = yield* Hearth
      // Only SFTP changes a mode, and it serves a game server's files only.
      const connection = yield* api.servers.sftp({ params: { id } })
      const octal = mode.slice(-3)
      yield* chmodSftpEffect({
        connection,
        mode: Number.parseInt(octal, 8),
        remotePaths: paths,
        session,
      })
      return answer({ mode: octal, paths }, (done) =>
        line(
          done.paths.length === 1
            ? `Changed the mode of ${done.paths[0]} to ${done.mode}.`
            : `Changed the mode of ${done.paths.length} files and folders to ${done.mode}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Change a game server's files' mode"),
  Command.withDescription(
    "Change the mode of a game server's files or folders, over SFTP, as `chmod` does with an octal mode; not recursive"
  ),
  Command.withExamples([
    {
      command: "kiln files chmod <id> 755 start.sh",
      description: "Let a script run",
    },
  ])
)

const sync = Command.make(
  "sync",
  {
    id: instanceId,
    localDirectory: Argument.String("local-directory"),
    plan: Flag.Boolean("plan").pipe(
      Flag.withDescription("Show the plan without changing remote files")
    ),
    atomic: Flag.Boolean("atomic").pipe(
      Flag.withDescription(
        "Stage and verify uploads before activating them together"
      )
    ),
    excludes: Flag.String("exclude").pipe(
      Flag.withDescription("Exclude a relative glob, repeatable"),
      Flag.atLeast(0)
    ),
    deleteManaged: Flag.Boolean("delete-managed").pipe(
      Flag.withDescription(
        "Remove missing files listed in the manifest during atomic sync"
      )
    ),
    manifest: Flag.String("manifest").pipe(
      Flag.withDescription("JSON manifest of managed remote files"),
      Flag.optional
    ),
    maxDelete: Flag.Int("max-delete").pipe(
      Flag.filter(
        (n) => n >= 0 && n <= 100000,
        () => "an integer from 0 to 100000"
      ),
      Flag.withDescription("Maximum managed deletions (default 0)"),
      Flag.optional
    ),
    stagingPath: Flag.String("staging-path").pipe(
      Flag.withDescription("Remote staging directory for atomic sync"),
      Flag.optional
    ),
  },
  asking(
    ({
      id,
      localDirectory,
      plan,
      atomic,
      excludes,
      deleteManaged,
      manifest,
      maxDelete,
      stagingPath,
    }) =>
      Effect.gen(function* () {
        if (deleteManaged && !atomic)
          return yield* usageError("--delete-managed requires --atomic.")
        if (deleteManaged && Option.isNone(manifest))
          return yield* usageError("--delete-managed requires --manifest.")
        if (Option.isSome(manifest) && !deleteManaged)
          return yield* usageError("--manifest requires --delete-managed.")
        if (Option.isSome(maxDelete) && !deleteManaged)
          return yield* usageError("--max-delete requires --delete-managed.")
        if (Option.isSome(stagingPath) && !atomic)
          return yield* usageError("--staging-path requires --atomic.")
        const { api, session } = yield* Hearth
        const params = { id }
        const connection = yield* api.servers.sftp({ params })
        const controller: FileSyncController = {
          prepare: ({ instanceId, ...payload }) =>
            api.files
              .syncPrepare({ params: { id: instanceId }, payload })
              .pipe(Effect.mapError(toCommandError)),
          activate: ({ instanceId, ...payload }) =>
            api.files
              .syncActivate({ params: { id: instanceId }, payload })
              .pipe(
                Effect.provideService(RequestTimeout, longRequest),
                Effect.mapError(toCommandError)
              ),
          cleanup: ({ instanceId, ...payload }) =>
            api.files
              .syncCleanup({ params: { id: instanceId }, payload })
              .pipe(Effect.mapError(toCommandError)),
        }
        const result = yield* withSftp(session, connection, (sftp) =>
          runFileSyncEffect({
            atomic,
            controller,
            deleteManaged,
            excludes,
            instanceId: id,
            localDirectory,
            ...(Option.isSome(manifest) ? { manifest: manifest.value } : {}),
            maxDelete: Option.getOrElse(maxDelete, () => 0),
            planOnly: plan,
            server: id,
            ...(Option.isSome(stagingPath)
              ? { stagingBase: stagingPath.value }
              : {}),
            transport: createSftpFileSyncTransport(sftp, connection.root),
          })
        )
        return answer(result, renderFileSyncHuman)
      })
  )
).pipe(
  Command.withDescription(
    "Plan or synchronize a directory with a game server over SFTP"
  )
)

export const files = Command.make("files").pipe(
  Command.withDescription(
    "Read, write, transfer and organize an instance's files"
  ),
  Command.withSubcommands([
    list,
    read,
    write,
    download,
    upload,
    sync,
    mkdir,
    move,
    deleteFiles,
    chmod,
  ])
)
