#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.dirname(fileURLToPath(import.meta.url))
const configDir = path.join(os.homedir(), ".config", "opencode")
const configPath = path.join(configDir, "opencode.json")
const profileDir = path.join(configDir, "profiles")
const manifestPath = path.join(configDir, "claudia-v2-manifest.json")
const managed = [
  ["claudia-v2", "claudia", "primary"],
  ["claudia-v2-worker-mid", "claudia-v2-worker-mid", "subagent"],
  ["claudia-v2-worker-high", "claudia-v2-worker-high", "subagent"],
  ["claudia-v2-advisor", "claudia-v2-advisor", "subagent"],
  ["claudia-v2-architect", "claudia-v2-architect", "subagent"],
]
const models = {
  orchestrator: "anthropic/claude-haiku-5-5",
  localMed: "llama-cpp/qwen3.5-9b-q5-k-m",
  localMax: "llama-cpp/qwen3.8-27b-ud-q4-k-m",
  cloudMid: "anthropic/claude-haiku-5-5",
  cloudHigh: "anthropic/claude-sonnet-5-5",
  advisor: "anthropic/claude-opus-5-5",
  architect: "anthropic/claude-opus-5-5",
}
function agent(name, model, description, readonly = false) {
  return {
    mode: name === "claudia-v2" ? "primary" : "subagent",
    model,
    description,
    system: name === "claudia-v2"
      ? "You are Claudia V2, an isolated orchestrator. Plan bounded tasks, validate dependencies, acceptance criteria and allowed paths before execution. Delegate only to claudia-v2-* workers; collect reports and verify acceptance criteria. Never use non-v2 agents."
      : `${description} You are a worker, not an orchestrator. Do not invoke or delegate to subagents. Follow assigned task and report evidence.`,
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      ...(name === "claudia-v2"
        ? [
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "subagent", resource: "claudia-v2-*", effect: "allow" },
        ]
        : [{ action: "subagent", resource: "*", effect: "deny" }]),
      ...(readonly ? [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
      ] : []),
    ],
  }
}
const configs = {
  balanced: {
    name: "v2-balanced",
    description: "Haiku orchestrator; verified llama-cpp Qwen workers when available; Opus advisor and architect.",
    primary: models.orchestrator,
    agents: {
      "claudia-v2-worker-mid": models.localMed,
      "claudia-v2-worker-high": models.localMax,
      "claudia-v2-advisor": models.advisor,
      "claudia-v2-architect": models.architect,
    },
  },
  cloud: {
    name: "v2-cloud",
    description: "Cloud-only profile; Haiku orchestrator/worker-mid, Sonnet worker-high, Opus advisor and architect.",
    primary: models.orchestrator,
    agents: {
      "claudia-v2-worker-mid": models.cloudMid,
      "claudia-v2-worker-high": models.cloudHigh,
      "claudia-v2-advisor": models.advisor,
      "claudia-v2-architect": models.architect,
    },
  },
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
}
function readOwnership() {
  if (!fs.existsSync(manifestPath)) return { agents: [], profiles: [] }
  const value = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const knownAgents = new Set(managed.map(([name]) => name))
  const knownProfiles = new Set(Object.keys(configs).map((key) => `claudia-v2-${key}.json`))
  if (value.schema !== 1 || !Array.isArray(value.agents) || !Array.isArray(value.profiles) ||
      value.agents.some((name) => !knownAgents.has(name)) || value.profiles.some((name) => !knownProfiles.has(name))) {
    throw Error("Invalid Claudia V2 ownership manifest")
  }
  return value
}
function install() {
  if (!fs.existsSync(configPath)) throw Error(`OpenCode config missing: ${configPath}`)
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
  config.agents ||= {}
  const prior = fs.existsSync(manifestPath) ? readOwnership() : null
  const ownedAgents = new Set(prior?.agents || [])
  const ownedProfiles = new Set(prior?.profiles || [])
  for (const [name, modelKey, mode] of managed) {
    if (config.agents[name] && !ownedAgents.has(name)) {
      throw Error(`Agent already exists and is not managed by Claudia V2: ${name}`)
    }
    const model = modelKey === "claudia" ? models.orchestrator :
      modelKey === "claudia-v2-worker-mid" ? models.localMed :
      modelKey === "claudia-v2-worker-high" ? models.localMax :
      modelKey === "claudia-v2-advisor" ? models.advisor : models.architect
    const item = agent(name, model, `${name} role for isolated Claudia V2`, name.includes("advisor") || name.includes("architect"))
    item.mode = mode
    config.agents[name] = { ...config.agents[name], ...item }
  }
  for (const key of Object.keys(configs)) {
    const profileName = `claudia-v2-${key}.json`
    if (fs.existsSync(path.join(profileDir, profileName)) && !ownedProfiles.has(profileName)) {
      throw Error(`Profile already exists and is not managed by Claudia V2: ${profileName}`)
    }
  }
  write(configPath, config)
  for (const [key, profile] of Object.entries(configs)) {
    write(path.join(profileDir, `claudia-v2-${key}.json`), profile)
  }
  write(manifestPath, { schema: 1, agents: managed.map(([name]) => name), profiles: Object.keys(configs).map((key) => `claudia-v2-${key}.json`) })
  console.log(`Claudia V2 installed: ${managed.length} namespaced agents and ${Object.keys(configs).length} profiles`)
}
function status() {
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {}
  const ownership = fs.existsSync(manifestPath) ? readOwnership() : { agents: [] }
  const names = (ownership.agents || []).filter((name) => config.agents?.[name])
  console.log(`Claudia V2 agents: ${names.length}/${managed.length}\nConfig: ${configPath}\nProfiles: ${profileDir}`)
}
function uninstall() {
  if (!fs.existsSync(configPath)) return console.log("No OpenCode config; nothing removed.")
  if (!fs.existsSync(manifestPath)) return console.log("No Claudia V2 ownership manifest; nothing removed.")
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"))
  const ownership = readOwnership()
  for (const name of ownership.agents || []) delete config.agents[name]
  write(configPath, config)
  for (const name of ownership.profiles || []) fs.rmSync(path.join(profileDir, name), { force: true })
  fs.rmSync(manifestPath, { force: true })
  console.log("Claudia V2 managed agents and profiles removed.")
}
const [action] = process.argv.slice(2)
try {
  if (action === "install" || action === "update") install()
  else if (action === "status") status()
  else if (action === "uninstall") uninstall()
  else throw Error("Usage: node install-claudia-v2.mjs install|update|status|uninstall")
} catch (error) {
  console.error(`claudia-v2: ${error.message}`)
  process.exitCode = 1
}
