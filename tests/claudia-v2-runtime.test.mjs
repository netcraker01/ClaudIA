import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { assertAllowedPaths, validateTasks, executeRun, parseYaml, assertWorkerCannotInvokeSubagents } from "../v2/runtime.mjs"

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const skills = new Set(["key-manager", "terminal-browser"])
const task = (id, values = {}) => ({
  id, title: `Do ${id}`, role: "worker-mid", model: "llama-cpp/qwen3.5-9b-q5-k-m",
  depends_on: [], skills: [], acceptance: ["test -f result.txt"],
  allowed_paths: ["*.txt"], max_attempts: 2, command: "touch result.txt",
  mock_command: "touch result.txt", ...values,
})
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claudia-v2-runtime-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const init = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir })
  assert.equal(init.status, 0)
  spawnSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir })
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir })
  fs.writeFileSync(path.join(dir, "README.md"), "toy\n")
  spawnSync("git", ["add", "."], { cwd: dir })
  spawnSync("git", ["commit", "-qm", "baseline"], { cwd: dir })
  return dir
}

test("strict validation rejects missing acceptance, bad deps, cycles, unknown skills", () => {
  assert.throws(() => validateTasks([task("a", { acceptance: [] })], skills), /acceptance/)
  assert.throws(() => validateTasks([task("a", { depends_on: ["missing"] })], skills), /unknown dependency/)
  assert.throws(() => validateTasks([task("a", { depends_on: ["b"] }), task("b", { depends_on: ["a"] })], skills), /cycle/)
  assert.throws(() => validateTasks([task("a", { skills: ["unknown"] })], skills), /not in v2\/skills-index.yaml/)
})
test("tasks.yaml parser rejects unknown schema keys and validates required list fields", (t) => {
  const file = path.join(os.tmpdir(), `claudia-v2-schema-${process.pid}.yaml`)
  t.after(() => fs.rmSync(file, { force: true }))
  fs.writeFileSync(file, "- id: one\n  title: One\n  role: worker-mid\n  model: llama-cpp/qwen3.5-9b-q5-k-m\n  depends_on: []\n  skills: []\n  acceptance:\n    - test -f output.txt\n  allowed_paths:\n    - output.txt\n  max_attempts: 2\n  mock_command: touch output.txt\n")
  const parsed = parseYaml(file)
  assert.equal(parsed.length, 1)
  assert.deepEqual(validateTasks(parsed, skills).map((item) => item.id), ["one"])
  fs.writeFileSync(file, "- id: one\n  title: One\n  arbitrary: unsafe\n")
  assert.throws(() => parseYaml(file), /Unknown tasks.yaml field: arbitrary/)
})
test("bundled three-task example conforms to the accepted schema", () => {
  const tasks = parseYaml(path.join(repo, "v2/tasks.example.yaml"))
  assert.deepEqual(validateTasks(tasks, skills).map((item) => item.id), ["contracts", "module-a", "module-b"])
})
test("worker runtime check requires subagent mode and task deny", () => {
  assert.equal(assertWorkerCannotInvokeSubagents("claudia-v2-worker-mid", { agents: { "claudia-v2-worker-mid": { mode: "subagent", permissions: [{ action: "subagent", resource: "*", effect: "deny" }] } } }), true)
  assert.throws(() => assertWorkerCannotInvokeSubagents("claudia-v2-worker-mid", { agents: { "claudia-v2-worker-mid": { mode: "subagent", permissions: [{ action: "subagent", resource: "*", effect: "allow" }] } } }), /deny subagent invocation/)
})

test("allowed path gate rejects outside changes, accepts matching paths", () => {
  assertAllowedPaths(["src/a.txt"], ["src/**"])
  assert.throws(() => assertAllowedPaths(["outside.js"], ["src/**"]), /outside allowed_paths/)
  assert.throws(() => assertAllowedPaths(["../escape.txt"], ["**"]), /outside allowed_paths/)
})

test("mock E2E runs three contract-linked modules in isolated task branches", (t) => {
  const root = fixture(t)
  const previous = process.cwd()
  process.chdir(root)
  try {
    const tasks = [
      task("contracts", { allowed_paths: ["contracts/**"], command: "mkdir -p contracts && echo api > contracts/api.txt", mock_command: "mkdir -p contracts && echo api > contracts/api.txt", acceptance: ["test -f contracts/api.txt"] }),
      task("module-a", { depends_on: ["contracts"], allowed_paths: ["modules/a/**"], command: "mkdir -p modules/a && echo a > modules/a/result.txt", mock_command: "mkdir -p modules/a && echo a > modules/a/result.txt", acceptance: ["test -f modules/a/result.txt"] }),
      task("module-b", { depends_on: ["contracts"], allowed_paths: ["modules/b/**"], command: "mkdir -p modules/b && echo b > modules/b/result.txt", mock_command: "mkdir -p modules/b && echo b > modules/b/result.txt", acceptance: ["test -f modules/b/result.txt"] }),
    ]
    const result = executeRun({ tasks, skills, runID: "toy-run", mock: true })
    assert.equal(result.status, "completed")
    assert.deepEqual(Object.keys(result.tasks).sort(), ["contracts", "module-a", "module-b"])
    for (const item of Object.values(result.tasks)) {
      assert.equal(item.outcome, "passed")
      assert.match(item.branch, /^v2\/toy-run\//)
      assert.ok(fs.existsSync(item.worktree))
    }
    const log = fs.readFileSync(path.join(root, ".claudia/run/log.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
    assert.ok(log.some((entry) => entry.event === "acceptance" && entry.role && entry.model && Array.isArray(entry.skills) && entry.attempts === 1))
    assert.match(fs.readFileSync(path.join(root, ".claudia/run/report.md"), "utf8"), /Status: \*\*completed\*\*/)
    assert.equal(result.tasks["module-a"].branch, "v2/toy-run/module-a")
  } finally {
    process.chdir(previous)
  }
})

test("acceptance retries are bounded; exhausted task is blocked", (t) => {
  const root = fixture(t), previous = process.cwd()
  process.chdir(root)
  try {
    const result = executeRun({ tasks: [task("fails", { acceptance: ["false"], max_attempts: 2 })], skills, runID: "fail-run", mock: true })
    assert.equal(result.status, "blocked")
    assert.equal(result.tasks.fails.outcome, "blocked")
    assert.equal(result.tasks.fails.attempts, 2)
  } finally { process.chdir(previous) }
})

test("runtime blocks out-of-scope modifications and records blocked outcome", (t) => {
  const root = fixture(t), previous = process.cwd()
  process.chdir(root)
  try {
    const result = executeRun({ tasks: [task("escape", { allowed_paths: ["safe/**"], mock_command: "echo nope > unsafe.txt" })], skills, runID: "escape-run", mock: true })
    assert.equal(result.status, "blocked")
    assert.equal(result.tasks.escape.outcome, "blocked")
    assert.match(result.tasks.escape.reason, /unsafe.txt/)
  } finally { process.chdir(previous) }
})
