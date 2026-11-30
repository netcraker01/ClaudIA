#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"

let ROOT = process.cwd()
let RUNS = path.join(ROOT, ".claudia", "run")
let STATE = path.join(RUNS, "state.json")
let LOG = path.join(RUNS, "log.jsonl")
const SKILLS_INDEX = path.join(path.dirname(new URL(import.meta.url).pathname), "skills-index.yaml")

function fail(message) { throw new Error(message) }
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options })
  if (result.error || result.status !== 0) fail(`${command} ${args.join(" ")} failed: ${result.stderr || result.error?.message || result.status}`)
  return result
}
export function parseYaml(file) {
  const text = fs.readFileSync(file, "utf8")
  const allowedKeys = new Set(["id", "title", "role", "model", "depends_on", "skills", "acceptance", "allowed_paths", "max_attempts", "command", "mock_command"])
  const records = []
  let current = null, listKey = null
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue
    const start = raw.match(/^- id:\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/)
    if (start) {
      current = { id: start[1], depends_on: [], skills: [], acceptance: [], allowed_paths: [] }
      records.push(current); listKey = null; continue
    }
    if (!current) fail("tasks.yaml must start with a task `- id:` entry")
    const field = raw.match(/^  ([A-Za-z_]+):(?:\s*(.*))?$/)
    if (field) {
      const [, key, value = ""] = field
      if (!allowedKeys.has(key)) fail(`Unknown tasks.yaml field: ${key}`)
      listKey = ["depends_on", "skills", "acceptance", "allowed_paths"].includes(key) ? key : null
      if (listKey) {
        if (value && value !== "[]") fail(`${key} must use YAML list form`)
      } else {
        if (Object.hasOwn(current, key)) fail(`Duplicate tasks.yaml field: ${key}`)
        current[key] = value.replace(/^['"]|['"]$/g, "")
      }
      continue
    }
    const item = raw.match(/^    -\s+(.+?)\s*$/)
    if (item && listKey) {
      current[listKey].push(item[1].replace(/^['"]|['"]$/g, ""))
      continue
    }
    fail(`Invalid tasks.yaml syntax: ${raw}`)
  }
  for (const record of records) {
    if (record.max_attempts !== undefined) record.max_attempts = Number(record.max_attempts)
  }
  if (!records.length || records.some((record) => records.filter((candidate) => candidate.id === record.id).length > 1)) fail("tasks.yaml must contain unique task id entries")
  return records
}
function loadSkills() {
  return new Set([...fs.readFileSync(SKILLS_INDEX, "utf8").matchAll(/^\s*-\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/gm)].map((m) => m[1]))
}
export function validateTasks(tasks, skills) {
  if (!Array.isArray(tasks) || !tasks.length) fail("tasks.yaml must define at least one task")
  const byID = new Map(tasks.map((task) => [task.id, task]))
  if (byID.size !== tasks.length) fail("Duplicate task id")
  for (const task of tasks) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(task.id)) fail(`Invalid task id: ${task.id}`)
    if (!task.title || !task.role || !task.model || !task.acceptance?.length) fail(`Task ${task.id} requires title, role, model and non-empty acceptance`)
    if (!Number.isInteger(task.max_attempts) || task.max_attempts < 1 || task.max_attempts > 10) fail(`Task ${task.id} max_attempts must be an integer from 1 to 10`)
    if (!task.allowed_paths?.length || task.allowed_paths.some((pattern) => typeof pattern !== "string" || path.isAbsolute(pattern) || pattern.split("/").includes(".."))) fail(`Task ${task.id} requires safe allowed_paths globs`)
    for (const skill of task.skills || []) if (!skills.has(skill)) fail(`Task ${task.id} requests skill not in v2/skills-index.yaml: ${skill}`)
    for (const dep of task.depends_on || []) if (!byID.has(dep)) fail(`Task ${task.id} has unknown dependency ${dep}`)
  }
  const visiting = new Set(), visited = new Set(), order = []
  function visit(id) {
    if (visiting.has(id)) fail(`Dependency cycle includes ${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    for (const dep of byID.get(id).depends_on || []) visit(dep)
    visiting.delete(id); visited.add(id); order.push(byID.get(id))
  }
  for (const task of tasks) visit(task.id)
  return order
}
export function assertWorkerCannotInvokeSubagents(agentName, config) {
  const agent = config?.agents?.[agentName]
  const deniesSubagents = agent?.permissions?.some((rule) => rule.action === "subagent" && rule.resource === "*" && rule.effect === "deny")
  if (!agent || agent.mode !== "subagent" || !deniesSubagents) fail(`Worker ${agentName} is not configured to deny subagent invocation`)
  if (agentName === "claudia-v2") fail("V2 primary orchestrator is not a worker")
  return true
}
function globRegex(glob) {
  let out = "^"
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === "*" && glob[i + 1] === "*") { i++; out += ".*" }
    else if (c === "*") out += "[^/]*"
    else if (c === "?") out += "[^/]"
    else out += c.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
  }
  return new RegExp(`${out}$`)
}
export function assertAllowedPaths(changedPaths, allowedGlobs) {
  const patterns = allowedGlobs.map(globRegex)
  const rejected = changedPaths.filter((file) => path.isAbsolute(file) || file.split(/[\\/]/).includes("..") || !patterns.some((pattern) => pattern.test(file.replace(/\\/g, "/"))))
  if (rejected.length) fail(`Changed paths outside allowed_paths: ${rejected.join(", ")}`)
}
function git(args, cwd = ROOT) { return run("git", args, { cwd }) }
function initialize(runID) {
  fs.mkdirSync(RUNS, { recursive: true })
  if (fs.existsSync(STATE)) fail(`Run state already exists: ${STATE}`)
  const state = { schema: 1, run_id: runID, status: "running", started_at: new Date().toISOString(), tasks: {} }
  writeState(state)
  logEntry({ event: "run_started", role: "claudia-v2", model: "configured", tokens: 0, cost: 0, skills: [], attempts: 0, escalations: 0 })
  return state
}
function writeState(state) {
  const temp = `${STATE}.tmp-${process.pid}`
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, STATE)
}
function logEntry(entry) {
  fs.appendFileSync(LOG, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
}
function runTask(task, runID, state, options) {
  if (task.role.startsWith("claudia-v2-") && task.role !== "claudia-v2") {
    const configPath = path.join(process.env.HOME || "", ".config", "opencode", "opencode.json")
    if (!options.mock && !fs.existsSync(configPath)) fail(`Cannot run worker ${task.role}: OpenCode V2 permission config missing`)
    if (fs.existsSync(configPath)) assertWorkerCannotInvokeSubagents(task.role, JSON.parse(fs.readFileSync(configPath, "utf8")))
  }
  const branch = `v2/${runID}/${task.id}`
  const worktree = path.join(ROOT, ".claudia", "worktrees", runID, task.id)
  fs.mkdirSync(path.dirname(worktree), { recursive: true })
  git(["worktree", "add", "-b", branch, worktree])
  const taskState = state.tasks[task.id] = { status: "running", branch, worktree, attempts: 0 }
  writeState(state)
  logEntry({ event: "task_started", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: 0, escalations: 0, branch })
  try {
    for (let attempt = 1; attempt <= task.max_attempts; attempt++) {
      taskState.attempts = attempt
      const command = options.mock ? task.mock_command : task.command
      if (!command) fail(`Task ${task.id} has no ${options.mock ? "mock_command" : "command"}; runtime does not invoke models`)
      const execution = spawnSync("sh", ["-c", command], { cwd: worktree, encoding: "utf8" })
      const changed = git(["-C", worktree, "status", "--short", "--untracked-files=all"]).stdout.split("\n").filter(Boolean).map((line) => line.slice(3))
      try { assertAllowedPaths(changed, task.allowed_paths) } catch (error) {
        taskState.status = "blocked"; taskState.outcome = "blocked"; taskState.reason = error.message
        logEntry({ event: "blocked", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: attempt, escalations: 0, reason: error.message })
        writeState(state); return false
      }
      const acceptanceResults = execution.error || execution.status !== 0 ? [] : task.acceptance.map((acceptanceCommand) => {
        const accepted = spawnSync("sh", ["-c", acceptanceCommand], { cwd: worktree, encoding: "utf8" })
        logEntry({ event: "acceptance", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: attempt, escalations: 0, exit_code: accepted.status })
        return !accepted.error && accepted.status === 0
      })
      const afterAcceptance = git(["-C", worktree, "status", "--short", "--untracked-files=all"]).stdout.split("\n").filter(Boolean).map((line) => line.slice(3))
      try { assertAllowedPaths(afterAcceptance, task.allowed_paths) } catch (error) {
        taskState.status = "blocked"; taskState.outcome = "blocked"; taskState.reason = error.message
        logEntry({ event: "blocked", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: attempt, escalations: 0, reason: error.message })
        writeState(state); return false
      }
      if (!execution.error && execution.status === 0 && acceptanceResults.length === task.acceptance.length && acceptanceResults.every(Boolean)) {
        taskState.status = "completed"; taskState.outcome = "passed"; taskState.acceptance_exit_code = 0
        logEntry({ event: "task_finished", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: attempt, escalations: 0, outcome: "passed" })
        writeState(state); return true
      }
      taskState.status = "retrying"; taskState.last_exit_code = execution.status
      writeState(state)
    }
    taskState.status = "blocked"; taskState.outcome = "blocked"; taskState.reason = "Acceptance failed after max_attempts"
    logEntry({ event: "blocked", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: task.max_attempts, escalations: 0, reason: taskState.reason })
    writeState(state); return false
  } finally {
    taskState.completed_at = new Date().toISOString()
    writeState(state)
  }
}
function report(state) {
  const lines = [`# Claudia V2 run ${state.run_id}`, "", `Status: **${state.status}**`, "", "| Task | Status | Attempts | Branch |", "|---|---:|---:|---|"]
  for (const [id, task] of Object.entries(state.tasks)) lines.push(`| ${id} | ${task.outcome || task.status} | ${task.attempts} | \`${task.branch}\` |`)
  lines.push("", "This run used the configured command/mock executor, not model inference.", "")
  fs.writeFileSync(path.join(RUNS, "report.md"), lines.join("\n"), { mode: 0o600 })
}
export function executeRun({ tasks, skills, runID, mock = false }) {
  ROOT = process.cwd()
  RUNS = path.join(ROOT, ".claudia", "run")
  STATE = path.join(RUNS, "state.json")
  LOG = path.join(RUNS, "log.jsonl")
  const ordered = validateTasks(tasks, skills)
  const state = initialize(runID)
  let blocked = false
  for (const task of ordered) {
    const unavailable = task.depends_on.find((id) => state.tasks[id]?.outcome !== "passed")
    if (unavailable) {
      state.tasks[task.id] = { status: "blocked", outcome: "blocked", reason: `Dependency ${unavailable} did not pass`, attempts: 0 }
      logEntry({ event: "blocked", task_id: task.id, role: task.role, model: task.model, tokens: 0, cost: 0, skills: task.skills, attempts: 0, escalations: 0, reason: state.tasks[task.id].reason })
      blocked = true; writeState(state); continue
    }
    if (!runTask(task, runID, state, { mock })) blocked = true
  }
  state.status = blocked ? "blocked" : "completed"
  state.completed_at = new Date().toISOString()
  writeState(state); report(state)
  logEntry({ event: "run_finished", role: "claudia-v2", model: "configured", tokens: 0, cost: 0, skills: [], attempts: 0, escalations: 0, outcome: state.status })
  return state
}
function cli() {
  const [command, runIDArg, ...args] = process.argv.slice(2)
  if (command !== "run" || !runIDArg) fail("Usage: node v2/runtime.mjs run <run-id> [--mock]")
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runIDArg)) fail("Invalid run id")
  const taskFile = path.resolve(args.find((arg) => !arg.startsWith("--")) || "tasks.yaml")
  const tasks = parseYaml(taskFile)
  const skills = loadSkills()
  const result = executeRun({ tasks, skills, runID: runIDArg, mock: args.includes("--mock") })
  console.log(`Run ${result.run_id}: ${result.status}; details in .claudia/run/`)
  if (result.status !== "completed") process.exitCode = 2
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try { cli() } catch (error) { console.error(`claudia-v2 runtime: ${error.message}`); process.exitCode = 1 }
}
