# Files and transfers

Paths are relative to the selected game server, App or volume. Use
`plugins/example.jar`, never `/data/plugins/example.jar`. Avoid absolute
paths and dot segments. Omit the directory or use `.` for the root listing.
For database data see [imports](databases.md) and [backups](backups.md).

```sh
kiln files list <id>
kiln files read <id> config/settings.yml
kiln files write <id> config/settings.yml ./settings.yml
kiln files download <server-id> plugins/example.jar ./example.jar
kiln files upload <server-id> ./example.jar plugins/example.jar
```

- Check the intended path and existing contents before writing. Avoid
  dumping sensitive files. Text writes accept a file or stdin (`-`) up
  to 2 MiB and can create parent directories.
- Game server local uploads, downloads and `kiln files chmod <id> 755 start.sh`
  use SFTP. Transfer one regular file at a time. Verify the Relay host key.
  App and volume downloads use Hearth. Existing local files require `--force`.
- A trusted HTTPS URL as the upload source asks the Relay to fetch it.
  Check destination, public reachability and redirects. Do not include
  credentials. This path can work without an exposed SFTP port.
- `kiln files mkdir <id> mods` creates parents. `kiln files move <id> old new`
  renames or moves into a directory ending in `/`. Check ownership after changes.
  `kiln files delete <id> <path>` with `--recursive` can erase a whole tree.
  Re-list after any failure before retrying.
- For a volume, add `--volume <volume-id-or-name>` to list, read or download
  with an App or Relay ID. Relay access needs host files mounted. Only
  the App context allows volume mkdir, move or delete. Paths start at
  the volume root. See [storage](storage.md).

## Sync a directory to a game server

```sh
kiln files sync <server-id> ./server --plan --json
kiln files sync <server-id> ./server --exclude 'logs/**' --exclude '*.tmp'
kiln files sync <server-id> ./server --atomic --json
kiln files sync <server-id> ./server --atomic --delete-managed --manifest ./managed.json --max-delete 5
```

- Sync uploads only files whose size or SHA-256 differs, then verifies them.
  Preview with `--plan`. Local symlinks and conflicting remote ones are refused.
- `--exclude` takes a relative glob, repeats, and applies on both sides.
  Exclude a directory by name (`--exclude world`) to keep the remote walk out
  of it. `world/**` still descends into it.
- `--atomic` stages and verifies the files, then has the Relay activate them
  with rollback. `--staging-path <remote>` changes the staging base. Without
  `--atomic`, sync uploads directly and never deletes.
- `--delete-managed` needs `--atomic`, a manifest such as
  `{"version":1,"managed":["plugins/Example.jar"]}` and a high enough
  `--max-delete` (default 0). Only files the manifest names are deleted, never
  worlds, logs, backups, crash reports, excluded paths or `.kiln`. It takes
  `instance.files.delete` as well as `instance.files.write`.
