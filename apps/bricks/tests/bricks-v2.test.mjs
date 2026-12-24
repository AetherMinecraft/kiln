import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import Ajv2020 from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import { Result } from "effect"
import { Yaml } from "effect/encoding"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const loadJson = async (path) =>
  JSON.parse(await readFile(join(root, path), "utf8"))
const loadYaml = async (path) =>
  Result.getOrThrow(Yaml.parse(await readFile(join(root, path), "utf8")))

const ajv = new Ajv2020({ allErrors: true, strict: true })
addFormats(ajv)
const validateCatalog = ajv.compile(
  await loadJson("schema/catalog-v1.schema.json")
)
// Generated from the contract Kiln reads Bricks with
// (`packages/contracts/src/brick-recipe.ts`), which also checks what a JSON
// Schema can't say: templates, and which sections a kind and type have.
const validateBrick = ajv.compile(await loadJson("schema/brick-v2.schema.json"))

test("the official catalog and each Brick in it fit the format", async () => {
  const catalog = await loadYaml("current.yml")
  const index = await loadYaml("index.yml")
  assert.equal(
    validateCatalog(catalog),
    true,
    ajv.errorsText(validateCatalog.errors)
  )
  for (const { recipe: path } of index.recipes) {
    const brick = await loadYaml(path)
    assert.equal(
      validateBrick(brick),
      true,
      `${path}: ${ajv.errorsText(validateBrick.errors)}`
    )
    const marker = brick.deploy?.env?.KILN_INSTALLATION_MARKER
    if (marker) assert.match(marker, /^\.kiln-[a-zA-Z0-9._-]{1,58}$/u)
  }
})

test("NanoLimbo uses its release-matched settings and Kiln's reachable port", async () => {
  const recipe = await loadYaml("current/nanolimbo.yml")
  const version = recipe.inputs.find(({ key }) => key === "version").default

  assert.equal(recipe.deploy.image, "ghcr.io/kiln-site/bricks-java:21")
  assert.match(recipe.deploy.env.KILN_ARTIFACT_URL, /v\{\{ version \}\}/u)
  assert.match(
    recipe.deploy.env.KILN_NANOLIMBO_SETTINGS_URL,
    /v\{\{ version \}\}/u
  )
  assert.equal(recipe.deploy.ports[0].port, 25565)
  assert.match(version, /^[0-9]+(?:\.[0-9]+){1,3}$/u)
})

const ENTRYPOINTS = [
  "embers/java/entrypoint.sh",
  "embers/steamcmd/entrypoint.sh",
]

test("entrypoints declare the Bash interpreter", async () => {
  for (const path of ENTRYPOINTS) {
    assert.match(
      await readFile(join(root, path), "utf8"),
      /^#!\/usr\/bin\/env bash/u
    )
  }
})

// Run here rather than from the package script so a host without Bash reports
// one skipped test instead of failing the whole suite. CI runs on Linux, where
// it always executes.
test(
  "entrypoints pass Bash syntax validation",
  { skip: bashUnavailable() },
  () => {
    for (const path of ENTRYPOINTS) {
      // Relative, with root as the working directory: a Windows absolute path
      // reaches Bash with backslashes it reads as escapes.
      const result = spawnSync("bash", ["-n", path], {
        cwd: root,
        encoding: "utf8",
      })
      assert.equal(result.status, 0, `${path}: ${result.stderr?.trim() ?? ""}`)
    }
  }
)

function bashUnavailable() {
  const probe = spawnSync("bash", ["--version"], { encoding: "utf8" })
  return probe.error || probe.status !== 0
    ? "Bash is not available on this host."
    : false
}
