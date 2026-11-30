import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, "claudia-model-manager-v2", "tui.tsx"), "utf8")

test("TUI menu selector does not collide with the model variant helper", () => {
  assert.match(source, /const claudiaVariants\s*=/)
  assert.match(source, /function variants\s*\(/)
  assert.doesNotMatch(source, /const variants\s*=/)
})
