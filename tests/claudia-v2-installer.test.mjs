import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
test("V2 install, update, status, and uninstall are idempotent and preserve v1/light files", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claudia-v2-test-"))
  const configDir = path.join(home, ".config", "opencode")
  fs.mkdirSync(configDir, { recursive: true })
  const v1 = { mode: "primary", model: "openai/gpt-6-luna", system: "V1 untouched" }
  const light = { mode: "primary", model: "openai/gpt-6-luna", system: "Light untouched" }
  fs.writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({ agents: { claudia: v1, "claudia-light": light, keep: { mode: "subagent" } } }))
  const managedDir = path.join(configDir, "agents")
  fs.mkdirSync(managedDir)
  fs.writeFileSync(path.join(managedDir, "claudia.md"), "existing v1 agent prompt\n")
  fs.writeFileSync(path.join(managedDir, "claudia-light.md"), "existing light agent prompt\n")
  const v1Files = ["claudia.md", "claudia-light.md"].map((name) => path.join(managedDir, name))
  const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  const initialHashes = v1Files.map(hash)
  const subobjects = (file) => {
    const config = JSON.parse(fs.readFileSync(file, "utf8"))
    return ["claudia", "claudia-light"].map((name) => crypto.createHash("sha256").update(JSON.stringify(config.agents[name])).digest("hex"))
  }
  const script = path.join(root, "install-claudia-v2.mjs")
  const invoke = (action) => spawnSync(process.execPath, [script, action], { encoding: "utf8", env: { ...process.env, HOME: home } })
  try {
    const staleConfigPath = path.join(configDir, "opencode.json")
    const staleConfig = JSON.parse(fs.readFileSync(staleConfigPath, "utf8"))
    staleConfig.agents["claudia-v2-worker-mid"] = { mode: "subagent", model: "llama-cpp/qwen3.5-9b-q5-k-m", system: "claudia-v2-worker-mid role for isolated Claudia V2 You are a worker" }
    fs.writeFileSync(staleConfigPath, JSON.stringify(staleConfig))
    assert.equal(invoke("install").status, 0)
    const configPath = path.join(configDir, "opencode.json")
    const once = fs.readFileSync(configPath, "utf8")
    const baselineAgents = subobjects(configPath)
    assert.equal(invoke("install").status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), JSON.parse(once))
    assert.equal(invoke("update").status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), JSON.parse(once))
    const config = JSON.parse(once)
    assert.deepEqual(subobjects(configPath), baselineAgents)
    assert.equal(config.agents.keep.mode, "subagent")
    const primary = config.agents["claudia-v2"]
    assert.equal(primary.mode, "primary")
    assert.equal(primary.model, "anthropic/claude-haiku-5-5")
    assert.ok(primary.system.includes("orchestrator"))
    assert.ok(primary.system.includes("best possible result at the lowest total cost"))
    assert.ok(primary.system.includes("spend few tokens, finish quickly"))
    assert.ok(primary.system.includes("TOKEN ECONOMY"))
    assert.ok(primary.system.includes("do it yourself"))
    assert.ok(primary.system.includes("Delegation is not the default, but it must be agile"))
    assert.ok(primary.system.includes("Never sacrifice correctness"))
    assert.ok(primary.system.includes("lowest tier that can do the task reliably"))
    assert.ok(primary.system.includes("you and every child inspect the available project skill catalog"))
    assert.ok(primary.system.includes("low child for web research"))
    assert.ok(primary.system.includes("no fixed global parallelism limit"))
    assert.ok(primary.system.includes("BACKGROUND WORK: use background tasks with judgment, not reflexively"))
    assert.ok(primary.system.includes("`background: true` on `shell`"))
    assert.ok(primary.system.includes("completion notifications instead of polling"))
    assert.ok(primary.system.includes("subagent calls are already background"))
    assert.ok(primary.system.includes("interactive `question` tool"))
    assert.ok(primary.system.includes("Never present decision menus as plain text"))
    assert.ok(primary.system.includes("Never invent, reconstruct, or write tool names or IDs"))
    assert.ok(primary.system.includes("do not guess `mcp_*` aliases or change numeric suffixes"))
    assert.ok(primary.system.includes("Retry at most once only when the current tool registry confirms the exact callable tool"))
    assert.equal(Object.hasOwn(primary, "prompt"), false)
    assert.equal(Object.hasOwn(primary, "permission"), false)
    const denyAllSubagents = primary.permissions.findIndex((rule) => rule.action === "subagent" && rule.resource === "*" && rule.effect === "deny")
    const allowV2Subagents = primary.permissions.findIndex((rule) => rule.action === "subagent" && rule.resource === "claudia-v2-*" && rule.effect === "allow")
    assert.ok(denyAllSubagents >= 0 && allowV2Subagents > denyAllSubagents, "specific V2 allow must follow broad deny")
    const expected = {
      "claudia-v2-low": { model: "anthropic/claude-haiku-5-5", keyword: "low" },
      "claudia-v2-med": { model: "anthropic/claude-sonnet-5-5", keyword: "med" },
      "claudia-v2-high": { model: "anthropic/claude-opus-5-5", keyword: "high" },
    }
    for (const [name, want] of Object.entries(expected)) {
      const configured = config.agents[name]
      assert.equal(configured.mode, "subagent")
      assert.equal(configured.model, want.model)
      assert.ok(configured.system.includes(want.keyword))
      assert.ok(configured.system.includes("project skills"))
      assert.ok(configured.system.includes("NEEDS_INPUT"))
      assert.ok(configured.system.includes("Never invent, reconstruct, or write tool names or IDs"))
      assert.ok(configured.system.includes("do not guess `mcp_*` aliases or change numeric suffixes"))
      assert.ok(configured.permissions.some((rule) => rule.action === "subagent" && rule.resource === "*" && rule.effect === "deny"))
      assert.ok(configured.permissions.some((rule) => rule.action === "skill" && rule.resource === "*" && rule.effect === "allow"))
      assert.ok(configured.permissions.every((rule) => typeof rule.action === "string" && typeof rule.resource === "string" && ["allow", "deny", "ask"].includes(rule.effect)))
    }
    for (const obsolete of ["claudia-v2-worker-mid", "claudia-v2-worker-high", "claudia-v2-advisor", "claudia-v2-architect"]) {
      assert.equal(Object.hasOwn(config.agents, obsolete), false)
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(configDir, "claudia-v2-manifest.json"), "utf8"))
    assert.equal(manifest.schema, 2)
    assert.deepEqual(manifest.agents.sort(), ["claudia-v2", "claudia-v2-high", "claudia-v2-low", "claudia-v2-med"])
    const status = invoke("status")
    assert.equal(status.status, 0)
    assert.match(status.stdout, /4\/4/)
    assert.equal(invoke("uninstall").status, 0)
    assert.equal(invoke("uninstall").status, 0)
    const after = JSON.parse(fs.readFileSync(configPath, "utf8"))
    assert.deepEqual(Object.keys(after.agents).sort(), ["claudia", "claudia-light", "keep"])
    assert.deepEqual(subobjects(configPath), baselineAgents)
    assert.deepEqual(v1Files.map(hash), initialHashes)
    assert.equal(fs.existsSync(path.join(configDir, "profiles", "claudia-v2-balanced.json")), false)
    assert.equal(fs.existsSync(path.join(configDir, "claudia-v2-manifest.json")), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("V2 adopts identical profiles already copied by the orchestration installer without owning them", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claudia-v2-profile-test-"))
  const configDir = path.join(home, ".config", "opencode")
  const profileDir = path.join(configDir, "profiles")
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({ agents: {} }))
  for (const name of ["claudia-v2-balanced.json", "claudia-v2-cloud.json"]) {
    fs.copyFileSync(path.join(root, "profiles", name), path.join(profileDir, name))
  }
  const script = path.join(root, "install-claudia-v2.mjs")
  const invoke = (action) => spawnSync(process.execPath, [script, action], { encoding: "utf8", env: { ...process.env, HOME: home } })
  try {
    const installed = invoke("install")
    assert.equal(installed.status, 0, installed.stderr)
    const ownership = JSON.parse(fs.readFileSync(path.join(configDir, "claudia-v2-manifest.json"), "utf8"))
    assert.deepEqual(ownership.profiles, [])
    assert.equal(invoke("uninstall").status, 0)
    for (const name of ["claudia-v2-balanced.json", "claudia-v2-cloud.json"]) {
      assert.ok(fs.existsSync(path.join(profileDir, name)))
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
