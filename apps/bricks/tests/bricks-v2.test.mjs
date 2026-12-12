import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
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

const input = (brick, key) => brick.inputs?.find((item) => item.key === key)

test("the official catalog lists every v2 Brick, and each fits the format", async () => {
  const catalog = await loadYaml("bricks.yml")
  assert.equal(
    validateCatalog(catalog),
    true,
    ajv.errorsText(validateCatalog.errors)
  )
  const files = (await readdir(join(root, "bricks")))
    .filter((name) => name.endsWith(".yml"))
    .map((name) => `bricks/${name}`)
    .sort((left, right) => left.localeCompare(right))
  assert.deepEqual(
    [...catalog.recipes].sort((left, right) => left.localeCompare(right)),
    files
  )

  const ids = new Set()
  for (const path of catalog.recipes) {
    const brick = await loadYaml(path)
    assert.equal(
      validateBrick(brick),
      true,
      `${path}: ${ajv.errorsText(validateBrick.errors)}`
    )
    assert.equal(ids.has(brick.metadata.id), false, `${path}: duplicate ID`)
    ids.add(brick.metadata.id)
    const marker = brick.deploy?.env?.KILN_INSTALLATION_MARKER
    if (marker) assert.match(marker, /^\.kiln-[a-zA-Z0-9._-]{1,58}$/u)
  }
})

// The Java Ember sizes the heap from the container's limit and builds the
// start command itself, so a Brick must not let an answer override either.
test("Java Bricks keep heap sizing and the start command to the Ember", async () => {
  const catalog = await loadYaml("bricks.yml")
  for (const path of catalog.recipes) {
    const brick = await loadYaml(path)
    if (!brick.deploy?.image?.includes("bricks-java:")) continue
    const jar = input(brick, "server_jar_file")
    assert.equal(jar?.type, "text", `${path}: needs server_jar_file`)
    assert.equal(brick.deploy.env.KILN_ARTIFACT_FILE, "{{ server_jar_file }}")
    const jarPattern = new RegExp(jar.pattern, "u")
    assert.equal(jarPattern.test(jar.default), true)
    assert.equal(jarPattern.test("../server.jar"), false, `${path}: jar path`)

    const args = input(brick, "java_args")
    assert.equal(args?.type, "text", `${path}: needs java_args`)
    assert.equal(brick.deploy.env.KILN_JAVA_ARGS, "{{ java_args }}")
    const argsPattern = new RegExp(args.pattern, "u")
    assert.equal(argsPattern.test(args.default), true, `${path}: default`)
    assert.equal(argsPattern.test("-Dcontact=ops@example.com"), true)
    for (const refused of [
      "-Xmx2G",
      "-XX:MaxRAMPercentage=90",
      "-XX:+UseG1GC @flags.txt",
      "-XX:VMOptionsFile=/server/flags.txt",
      "-XX:-UseContainerSupport",
      "--nogui",
      "-jar other.jar",
    ]) {
      assert.equal(argsPattern.test(refused), false, `${path}: ${refused}`)
    }
  }
})

test("NanoLimbo uses its release-matched settings and Kiln's reachable port", async () => {
  const recipe = await loadYaml("bricks/nanolimbo.yml")
  const version = input(recipe, "version").default

  assert.equal(recipe.deploy.image, "ghcr.io/kiln-site/bricks-java:21")
  assert.match(recipe.deploy.env.KILN_ARTIFACT_URL, /v\{\{ version \}\}/u)
  assert.match(recipe.deploy.env.KILN_NANOLIMBO_SETTINGS_URL, /v\{\{ version \}\}/u)
  assert.equal(recipe.deploy.ports[0].port, 25565)
  assert.match(version, /^[0-9]+(?:\.[0-9]+){1,3}$/u)
})

const ENTRYPOINTS = [
  "embers/java/entrypoint.sh",
  "embers/steamcmd/entrypoint.sh",
]

test("entrypoints declare the Bash interpreter", async () => {
  for (const path of ENTRYPOINTS) {
    assert.match(await readFile(join(root, path), "utf8"), /^#!\/usr\/bin\/env bash/u)
  }
})

// Run here rather than from the package script so a host without Bash reports
// one skipped test instead of failing the whole suite. CI runs on Linux, where
// it always executes.
test("entrypoints pass Bash syntax validation", { skip: bashUnavailable() }, () => {
  for (const path of ENTRYPOINTS) {
    // Relative, with root as the working directory: a Windows absolute path
    // reaches Bash with backslashes it reads as escapes.
    const result = spawnSync("bash", ["-n", path], { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, `${path}: ${result.stderr?.trim() ?? ""}`)
  }
})

function bashUnavailable() {
  const probe = spawnSync("bash", ["--version"], { encoding: "utf8" })
  return probe.error || probe.status !== 0
    ? "Bash is not available on this host."
    : false
}
