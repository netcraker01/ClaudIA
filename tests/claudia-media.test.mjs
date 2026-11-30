import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const readJSON = (file) => JSON.parse(fs.readFileSync(file, "utf8"))

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claudia-media-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const configDir = path.join(home, ".config", "opencode")
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({ custom: true }) + "\n")
  // Installers require an Engram binary; a stub is enough for config-only checks.
  const bin = path.join(home, ".local", "bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, "engram"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  return { home, configDir, configPath: path.join(configDir, "opencode.json") }
}

function run(home, installer) {
  return spawnSync(process.execPath, [path.join(root, installer)], {
    encoding: "utf8",
    env: { ...process.env, HOME: home }
  })
}

// Same selection rule as claudia-model-manager-v2/tui.tsx listAgents("claudia").
const menuSubagents = (config) =>
  Object.entries(config.agents || {})
    .filter(([name, value]) => name.startsWith("claudia-") && !name.startsWith("claudia-v2-") && value?.mode === "subagent")
    .map(([name]) => name)

test("orchestration installer adds claudia-media as a /claudia-selectable subagent", (t) => {
  const s = setup(t)
  const result = run(s.home, "install-claudia-orchestration.mjs")
  assert.equal(result.status, 0, result.stderr)
  const config = readJSON(s.configPath)
  const media = config.agents["claudia-media"]
  assert.ok(media, "claudia-media missing")
  assert.equal(media.mode, "subagent")
  assert.ok(typeof media.model === "string" && media.model.length > 0, "model must be assigned")
  assert.ok(menuSubagents(config).includes("claudia-media"), "not listed by /claudia menu filter")
  assert.ok(media.system.includes("INTAKE GATE"), "brief gate missing")
  assert.ok(media.system.includes("NEEDS_BRIEF"), "NEEDS_BRIEF status missing")
  assert.ok(media.system.includes("Video is not supported yet"), "video scope missing")
  assert.ok(media.system.includes("Do not delegate"), "media must not delegate")
  const claudiaSubagentRules = config.agents.claudia.permissions
    .filter((rule) => rule.action === "subagent")
  assert.ok(claudiaSubagentRules.some((rule) => rule.resource === "claudia-media" && rule.effect === "allow"))
})

test("claudia-media generates images only with gpt_imagegen", (t) => {
  const s = setup(t)
  const result = run(s.home, "install-claudia-orchestration.mjs")
  assert.equal(result.status, 0, result.stderr)
  const media = readJSON(s.configPath).agents["claudia-media"]
  assert.ok(media.system.includes("gpt_imagegen"), "gpt_imagegen missing from prompt")
  assert.ok(media.system.includes("Never use generate_image"), "generate_image not prohibited in prompt")
  assert.ok(
    media.permissions.some((rule) => rule.action === "gpt_imagegen" && rule.effect === "allow"),
    "gpt_imagegen allow permission missing"
  )
  assert.ok(
    media.permissions.some((rule) => rule.action === "generate_image" && rule.effect === "deny"),
    "generate_image deny permission missing"
  )
})

test("claudia-media image prompt documents the gpt_imagegen contract", (t) => {
  const s = setup(t)
  assert.equal(run(s.home, "install-claudia-orchestration.mjs").status, 0)
  const prompt = readJSON(s.configPath).agents["claudia-media"].system
  for (const size of ["1254x1254", "1536x1024", "1024x1536", "1448x1086", "1086x1448", "1672x941", "941x1672"]) {
    assert.ok(prompt.includes(size), `size ${size} missing from prompt`)
  }
  assert.ok(prompt.includes("out (required"), "out must be required")
  assert.ok(prompt.includes("never overwrites") || prompt.includes("never overwrite"), "no-overwrite rule missing")
  assert.ok(prompt.includes("up to 5 paths"), "reference limit missing")
  assert.ok(prompt.includes("Image 1"), "Image 1 labeling missing")
  assert.ok(prompt.includes('"transparent"'), "transparent background missing")
  assert.ok(prompt.includes("halo"), "halo risk missing")
  assert.ok(prompt.includes("NEEDS_BRIEF"), "NEEDS_BRIEF missing for other-size requests")
  assert.ok(prompt.includes("resized"), "resize reporting rule missing")
  assert.ok(prompt.includes("Never use generate_image"), "generate_image not prohibited")
  assert.ok(!prompt.includes("quality"), "quality parameter must not be documented")
})

test("claudia-media keeps its model across reinstall (menu assignment is not overwritten)", (t) => {
  const s = setup(t)
  assert.equal(run(s.home, "install-claudia-orchestration.mjs").status, 0)
  const config = readJSON(s.configPath)
  config.agents["claudia-media"].model = "anthropic/claude-haiku-5-5#low"
  fs.writeFileSync(s.configPath, JSON.stringify(config, null, 2) + "\n")
  const result = run(s.home, "install-claudia-orchestration.mjs")
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readJSON(s.configPath).agents["claudia-media"].model, "anthropic/claude-haiku-5-5#low")
})

test("claudia-light stays single-agent and does not gain claudia-media", (t) => {
  const s = setup(t)
  const result = run(s.home, "install-claudia-light.mjs")
  assert.equal(result.status, 0, result.stderr)
  const config = readJSON(s.configPath)
  assert.equal(config.agents["claudia-media"], undefined)
  assert.equal(
    Object.values(config.agents).filter((agent) => agent?.mode === "subagent").length,
    0,
    "claudia-light must not define subagents"
  )
})

test("every canonical profile assigns a model to claudia-media", () => {
  const dir = path.join(root, "profiles")
  for (const file of fs.readdirSync(dir).filter((name) => /^claudia-(?!v2-).*\.json$/.test(name))) {
    const profile = readJSON(path.join(dir, file))
    assert.ok(profile.agents?.["claudia-media"]?.model, `${file} lacks claudia-media model`)
  }
})

test("V2 profiles stay in the V2 namespace and do not inherit legacy agents", () => {
  const dir = path.join(root, "profiles")
  const files = fs.readdirSync(dir).filter((name) => /^claudia-v2-.*\.json$/.test(name))
  assert.ok(files.length > 0, "V2-scoped profiles missing")
  for (const file of files) {
    const profile = readJSON(path.join(dir, file))
    assert.ok(profile.name.startsWith("v2-"), `${file} is not a V2 profile`)
    assert.ok(profile.primary, `${file} lacks V2 primary model`)
    assert.ok(Object.keys(profile.agents || {}).every((name) => name.startsWith("claudia-v2-")), `${file} contains non-V2 agents`)
    assert.equal(profile.agents?.["claudia-media"], undefined, `${file} must not contain legacy claudia-media`)
  }
})
