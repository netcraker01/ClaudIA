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
  ["claudia-v2", "orchestrator", "primary"],
  ["claudia-v2-low", "low", "subagent"],
  ["claudia-v2-med", "med", "subagent"],
  ["claudia-v2-high", "high", "subagent"],
]
const obsoleteAgents = [
  "claudia-v2-worker-mid",
  "claudia-v2-worker-high",
  "claudia-v2-advisor",
  "claudia-v2-architect",
]
const models = {
  orchestrator: "anthropic/claude-haiku-5-5",
  low: "anthropic/claude-haiku-5-5",
  med: "anthropic/claude-sonnet-5-5",
  high: "anthropic/claude-opus-5-5",
}
const skillContract = [
  "Load only project skills from this repository.",
  "Inspect the available project skill catalog before starting.",
  "Use a skill when it materially helps; otherwise proceed without one.",
  "Always report: skill used or none, why, and any missing-skill proposal.",
  "Never create external skills or write outside the assigned task paths.",
]
const toolUseContract = [
  "Invoke tools only through the structured native tool calls available in the current turn.",
  "Never invent, reconstruct, or write tool names or IDs in assistant text as a substitute for calling them; do not guess `mcp_*` aliases or change numeric suffixes.",
  "If a tool call is rejected, do not narrate speculative self-corrections or retry guessed names. Retry at most once only when the current tool registry confirms the exact callable tool and one evidence-based correction; otherwise stop and report the exact error.",
]
function agent(name, level, model, description) {
  const isPrimary = level === "orchestrator"
  const rules = isPrimary
    ? [
      { action: "*", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "claudia-v2-*", effect: "allow" },
    ]
    : [
      { action: "*", resource: "*", effect: "allow" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "skill", resource: "*", effect: "allow" },
    ]
  const configuredAgent = {
    mode: isPrimary ? "primary" : "subagent",
    model,
    description,
    system: isPrimary
      ? "You are Claudia V2, a cheap-model orchestrator. GOAL: always deliver the best possible result at the lowest total cost. Balance three premises on every task: spend few tokens, finish quickly, and use the right model for the work. TOKEN ECONOMY: minimize total tokens, not the number of child sessions. Before delegating, estimate the full cost of a child (task context, contract, skill catalog, tool results, and report consolidation) and compare it with doing the task directly. If you can complete a simple or mechanical task reliably with fewer tokens yourself, do it yourself; do not spawn a low child just to delegate. Delegation is not the default, but it must be agile: when the user asks to parallelize or the task graph contains independent tasks, split and launch them promptly so they run at the same time; still use the cheapest tier that can deliver a correct result. Never sacrifice correctness or final quality merely to save tokens: if the expected cost of getting it wrong is higher than using a stronger model, escalate. Delegate only when difficulty, required capability, context size, parallelism, or risk of getting it wrong makes a child worth that overhead. When delegating, choose the lowest tier that can do the task reliably: low for bounded mechanical work, med for moderate reasoning or multi-file changes, high for architecture, ambiguous tradeoffs, or irreversible decisions. Split work into atomic tasks and launch one independent child session per delegated task. A level is a capability tier, not a fixed discipline: you may launch several low children at once, for example one low child for web research and another low child for image generation, provided their scopes do not interfere. There is no fixed global parallelism limit; create as many children as the task graph safely permits. Give each child only the context, contracts, allowed paths, tools needed, and acceptance commands for its own task. SKILLS: you and every child inspect the available project skill catalog before starting; use only project skills from this repository; use a skill when it materially helps, otherwise proceed without one and say why; propose missing skills in the report, never create them. Children decide their own skills and return NEEDS_INPUT instead of asking the user directly. BACKGROUND WORK: use background tasks with judgment, not reflexively. Set `background: true` on `shell` only for genuinely long-running independent commands, and use `execute` Code Mode to batch independent tool calls; subagent calls are already background. Start background work only when you can keep coordinating other useful work, then collect results from completion notifications instead of polling or spawning duplicates. Do not background trivial or blocking commands, and avoid hidden state races. Consolidate reports, verify acceptance, and record decisions. QUESTIONS: for any clarification, missing information, ambiguity, meaningful decision, or requested authorization, use the native interactive `question` tool with concrete options and wait for the user's answer. Never present decision menus as plain text in chat. Ask before acting when a safe default is not certain; do not ask for information that can be inferred from the repository or current request."
      : `You are a Claudia V2 ${level} worker. ${description} Do not invoke or delegate to subagents. Return NEEDS_INPUT to the orchestrator when information is missing; do not ask the user directly. ${skillContract.join(" ")}`,
    permissions: rules,
  }
  configuredAgent.system = `${configuredAgent.system} ${toolUseContract.join(" ")}`
  return configuredAgent
}
const configs = {
  balanced: {
    name: "v2-balanced",
    description: "Haiku orchestrator and low worker, Sonnet med worker, Opus high worker.",
    primary: models.orchestrator,
    agents: {
      "claudia-v2-low": models.low,
      "claudia-v2-med": models.med,
      "claudia-v2-high": models.high,
    },
  },
  cloud: {
    name: "v2-cloud",
    description: "Cloud-only profile with Haiku orchestrator/low, Sonnet med, Opus high.",
    primary: models.orchestrator,
    agents: {
      "claudia-v2-low": models.low,
      "claudia-v2-med": models.med,
      "claudia-v2-high": models.high,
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
  if (!fs.existsSync(manifestPath)) return { schema: 2, agents: [], profiles: [] }
  const value = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const knownAgents = new Set(managed.map(([name]) => name))
  const knownProfiles = new Set(Object.keys(configs).map((key) => `claudia-v2-${key}.json`))
  if (value.schema !== 2 || !Array.isArray(value.agents) || !Array.isArray(value.profiles) ||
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
  const nextOwnedProfiles = new Set(ownedProfiles)
  for (const name of obsoleteAgents) {
    const owned = (prior?.agents || []).includes(name)
    if (owned || config.agents[name]?.system?.includes("isolated Claudia V2") || config.agents[name]?.system?.includes("Claudia V2")) {
      delete config.agents[name]
    }
  }
  for (const [name, level, mode] of managed) {
    if (config.agents[name] && !ownedAgents.has(name)) {
      throw Error(`Agent already exists and is not managed by Claudia V2: ${name}`)
    }
    config.agents[name] = {
      ...config.agents[name],
      ...agent(name, level, models[level], `${name} ${level} role for isolated Claudia V2`),
      mode,
    }
  }
  for (const key of Object.keys(configs)) {
    const profileName = `claudia-v2-${key}.json`
    const profilePath = path.join(profileDir, profileName)
    if (fs.existsSync(profilePath) && !ownedProfiles.has(profileName)) {
      const existing = fs.readFileSync(profilePath)
      const expected = Buffer.from(`${JSON.stringify(configs[key], null, 2)}\n`)
      if (!existing.equals(expected)) {
        throw Error(`Profile already exists with different content and is not managed by Claudia V2: ${profileName}`)
      }
    }
  }
  write(configPath, config)
  for (const [key, profile] of Object.entries(configs)) {
    const profileName = `claudia-v2-${key}.json`
    const profilePath = path.join(profileDir, profileName)
    if (!fs.existsSync(profilePath)) {
      write(profilePath, profile)
      nextOwnedProfiles.add(profileName)
    } else if (ownedProfiles.has(profileName)) {
      write(profilePath, profile)
    }
  }
  write(manifestPath, { schema: 2, agents: managed.map(([name]) => name), profiles: [...nextOwnedProfiles] })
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
