// agy cuts a tool result over its size short, saves the whole of it as
// <agy dir>/brain/<session>/.system_generated/steps/<step>/output.txt and
// has the model read that file. With magpie on a server (Docker, or a Linux
// box with the client on a Mac) the file is only where agy runs, so a
// client tool that opens it fails with not found (Dani Ariyanto on
// Discord, plugins#1848). spilledOutput answers such a call here, from the
// file, in every form a client reads with:
//   - a read tool's path, with offset and limit (Claude Code), view_range
//     (the text editor tool's view), or a selector after the path, as Oh My
//     Pi's read takes it: output.txt:1-100, :raw:1-100, :-60, :5+10, :40-,
//     :1-12,-15, :L5..L9;
//   - a shell command that only reads it: cat, head, tail or sed -n on it,
//     each alone or piped into head, tail or sed -n (bash, Codex's command
//     array), Get-Content or type (PowerShell, cmd);
//   - code that only reads it: Python's Path(...).read_text() or
//     open(...).read(), JavaScript's readFileSync(...) or Bun.file(...).text()
//     (Oh My Pi's eval).
// Any other call that names the file (grep on it, a script that works on
// it) can't be answered here: unless the client is known to be on this
// machine, where it can open the file itself, it is told where the file
// is and the forms above. null leaves the call to the client.
import fs from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"

const SPILLED = /^brain[\\/][^\\/]+[\\/]\.system_generated[\\/]steps[\\/][^\\/]+[\\/]output\.txt$/
// what follows the folder in a spilled file's path, as a command spells it
const SPILLED_TAIL = /^[\\/]brain[\\/][^\\/\s'"`;|&<>()]+[\\/]\.system_generated[\\/]steps[\\/][^\\/\s'"`;|&<>()]+[\\/]output\.txt/
// a string that is a shell command or code to run, by its key
const COMMAND_KEY = /^(?:command|commands|cmd|code|script|source)$/i
const READ_TOOL = /^(?:read|read_file|readfile|read_text_file|view|view_file|viewfile|cat_file)$/i
const VIEW_EDITOR = /^(?:str_replace_editor|str_replace_based_edit_tool|text_editor)$/i
const SHELL_TOOL = /^(?:bash|sh|shell|command|run_command|exec|exec_command|terminal|powershell|shell_command|run_terminal_cmd)$/i
const CODE_TOOL = /^(?:eval|python|js|javascript|repl|execute_code|run_code)$/i
const SHELL_WRAPPER = /^(?:sh|bash|zsh|dash)(?:\.exe)?$/i

type LineRange = [from: number, to: number]
type Selector = { raw: boolean; pick(count: number): LineRange[] }
type ArgumentString = { key: string; value: string }
type ReadStage = { files: string[]; run(lines: string[]): string[] }
type SpilledResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

// The real path of a spilled output that file names, null for any other
// file and for a link out of agy's folder.
function spilledFile(agyDir: string, value: unknown): string | null {
  if (typeof value !== "string" || !value) return null
  let file: string = value
  if (/^file:\/\//i.test(file)) {
    try { file = decodeURIComponent(new URL(file).pathname) } catch { return null }
    if (/^\/[A-Za-z]:[\\/]/.test(file)) file = file.slice(1)
  }
  // Reject traversal lexically, even when normalization would land inside the root.
  if (file.split(/[\\/]+/).includes("..")) return null
  if (!path.isAbsolute(file) || !SPILLED.test(path.relative(agyDir, path.resolve(file)))) return null
  try {
    const realHome = fs.realpathSync(path.resolve(agyDir, "..", ".."))
    const realRoot = fs.realpathSync(agyDir)
    const rootRelative = path.relative(realHome, realRoot)
    if (rootRelative === ".." || rootRelative.startsWith(".." + path.sep) || path.isAbsolute(rootRelative)) return null
    const real = fs.realpathSync(file)
    if (!SPILLED.test(path.relative(realRoot, real))) return null
    if (!fs.statSync(real).isFile()) return null
    return real
  } catch {
    return null
  }
}

function fileLines(real: string): string[] {
  const text = fs.readFileSync(real, "utf8")
  const lines = text.split("\n")
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line)
}

// A path with Oh My Pi's selector after it: the path and the selector
// ("" for none); null when what follows output.txt isn't a selector.
function splitSelector(value: string): { file: string; selector: string } | null {
  const at = value.lastIndexOf("output.txt")
  if (at < 0) return null
  const end = at + "output.txt".length
  const rest = value.slice(end)
  if (!rest) return { file: value, selector: "" }
  if (!rest.startsWith(":")) return null
  return { file: value.slice(0, end), selector: rest.slice(1) }
}

const RANGE_CHUNK = /^L?(\d+)(?:(\.\.|[-+])L?(\d+)?)?$/i

// Oh My Pi's selector (read-selector.ts, line-ranges.ts) as the lines it
// picks: { raw, pick(count) => [[from, to], ...] }; null when it isn't one.
function parseSelector(selector: string): Selector | null {
  if (!selector) return { raw: false, pick: (count) => [[1, count]] }
  let raw = false
  const lists = []
  for (const chunk of selector.split(":")) {
    if (/^raw$/i.test(chunk)) raw = true
    else lists.push(chunk)
  }
  if (lists.length > 1) return null
  if (!lists.length) return raw ? { raw, pick: (count) => [[1, count]] } : null
  const ranges: LineRange[] = []
  let tail = 0
  for (const part of lists[0].split(",")) {
    const back = /^-(\d+)$/.exec(part)
    if (back) {
      if (Number(back[1]) < 1) return null
      tail = Math.max(tail, Number(back[1]))
      continue
    }
    const m = RANGE_CHUNK.exec(part)
    if (!m) return null
    const from = Number(m[1])
    if (from < 1) return null
    const sep = m[2] === ".." ? "-" : m[2]
    const rhs = m[3] === undefined ? undefined : Number(m[3])
    if (sep === "+") {
      if (rhs === undefined || rhs < 1) return null
      ranges.push([from, from + rhs - 1])
    } else if (sep === "-") {
      if (rhs !== undefined && rhs < from) return null
      ranges.push([from, rhs ?? Infinity])
    } else {
      ranges.push([from, from])
    }
  }
  return {
    raw,
    pick(count) {
      const all: LineRange[] = tail ? [...ranges, [Math.max(1, count - tail + 1), count]] : ranges
      return mergeRanges(all.map(([from, to]) => [from, Math.min(to, count)]))
    },
  }
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const sorted = ranges.filter(([from, to]) => from <= to).sort((a, b) => a[0] - b[0])
  const out: LineRange[] = []
  for (const [from, to] of sorted) {
    const last = out.at(-1)
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else out.push([from, to])
  }
  return out
}

function positive(value: unknown): number {
  const n = typeof value === "number" || typeof value === "string" ? Number(value) : 0
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

// The lines a read tool's arguments ask for, beside the path's own selector.
function argumentRange(args: Record<string, unknown>, count: number): LineRange[] {
  if (Array.isArray(args.view_range) && args.view_range.length === 2) {
    const from = Math.max(1, positive(args.view_range[0]) || 1)
    const value: unknown = args.view_range[1]
    const end = typeof value === "number" || typeof value === "string" ? Number(value) : NaN
    return [[from, end === -1 || !Number.isFinite(end) ? count : Math.min(count, Math.floor(end))]]
  }
  const from = Math.max(1, positive(args.offset))
  const limit = positive(args.limit)
  return [[from, limit ? Math.min(count, from - 1 + limit) : count]]
}

function numbered(lines: string[], ranges: LineRange[]): string {
  const out = []
  for (const [from, to] of ranges) for (let n = from; n <= to; n++) out.push(`${String(n).padStart(6)}\t${lines[n - 1]}`)
  return out.join("\n")
}

function plain(lines: string[], ranges: LineRange[]): string {
  const out = []
  for (const [from, to] of ranges) for (let n = from; n <= to; n++) out.push(lines[n - 1])
  return out.join("\n")
}

function answer(text: string, lines: string[]): SpilledResult {
  if (!text && lines.length && !(lines.length === 1 && lines[0] === "")) text = `(nothing in that range: the file has ${lines.length} lines)`
  return { content: [{ type: "text", text }], isError: false }
}

// Every string in args with the key it sits under (an array's items under
// the array's key), however deep.
function strings(value: unknown, key = "", out: ArgumentString[] = []): ArgumentString[] {
  if (typeof value === "string") out.push({ key, value })
  else if (Array.isArray(value)) for (const item of value) strings(item, key, out)
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) strings(v, k, out)
  return out
}

// The spilled outputs a command or code names, by the folder's path in it.
function namedIn(agyDir: string, text: string): string[] {
  const roots = new Set([agyDir])
  try { roots.add(fs.realpathSync(agyDir)) } catch {}
  for (const root of [...roots]) {
    roots.add(root.replace(/\\/g, "/"))
    roots.add(root.replace(/\//g, "\\"))
  }
  const found = new Set<string>()
  for (const root of roots) {
    for (let at = text.indexOf(root); at >= 0; at = text.indexOf(root, at + 1)) {
      const m = SPILLED_TAIL.exec(text.slice(at + root.length))
      if (m) found.add(text.slice(at, at + root.length + m[0].length))
    }
  }
  return [...found]
}

// --- shell -----------------------------------------------------------

// Words of a command of one pipeline, quotes taken off; null for anything
// more (;, &&, redirection to a file, substitution, a variable).
function shellStages(command: string): string[][] | null {
  const text = command.trim()
  // Newlines separate commands just like semicolons. Do not strip redirects.
  if (/[\r\n\u0000]/.test(text)) return null
  const stages: string[][] = [[]]
  let word: string | null = null
  const push = () => { if (word !== null) stages[stages.length - 1].push(word); word = null }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return null
      word = (word ?? "") + text.slice(i + 1, end)
      i = end
    } else if (c === '"') {
      let j = i + 1
      let s = ""
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "\\" && j + 1 < text.length && /["\\$`]/.test(text[j + 1])) s += text[++j]
        else if (/[$`]/.test(text[j])) return null
        else s += text[j]
      }
      if (j >= text.length) return null
      word = (word ?? "") + s
      i = j
    } else if (c === "|") {
      if (text[i + 1] === "|") return null
      push()
      stages.push([])
    } else if (/\s/.test(c)) {
      push()
    } else if (/[;&<>`$(){}*?]/.test(c)) {
      return null
    } else if (c === "\\" && i + 1 < text.length && !/[A-Za-z0-9_.-]/.test(text[i + 1])) {
      word = (word ?? "") + text[++i]
    } else {
      word = (word ?? "") + c
    }
  }
  push()
  return stages.every((stage) => stage.length) ? stages : null
}

// A count after -n, as head and tail take it: "5", "+5" (tail: from line 5).
function countArg(words: string[], i: number): { value: string; used: number } | null {
  const w = words[i]
  let m = /^-n(.*)$/.exec(w) || /^--lines=(.*)$/.exec(w)
  if (m) return m[1] ? { value: m[1], used: 1 } : words[i + 1] !== undefined ? { value: words[i + 1], used: 2 } : null
  m = /^-(\d+)$/.exec(w)
  if (m) return { value: m[1], used: 1 }
  return null
}

// One stage as what it does to the lines: (lines) => lines, and the file it
// reads, if it names one; null for a stage that isn't a plain read.
function shellStage(words: string[]): ReadStage | null {
  const [cmd, ...rest] = words
  const name = cmd.toLowerCase()
  const files: string[] = []
  if (name === "cat" || name === "type" || name === "get-content" || name === "gc") {
    const isGetContent = name === "get-content" || name === "gc"
    let number = false
    let first = 0
    let last = 0
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]
      if (name === "cat" && w === "-n") number = true
      else if (isGetContent && /^-(?:path|literalpath|lp)$/i.test(w) && rest[i + 1] !== undefined) files.push(rest[++i])
      else if (isGetContent && /^-(?:totalcount|head|first)$/i.test(w) && positive(rest[i + 1])) first = positive(rest[++i])
      else if (isGetContent && /^-(?:tail|last)$/i.test(w) && positive(rest[i + 1])) last = positive(rest[++i])
      else if (isGetContent && /^-raw$/i.test(w)) continue
      else if (isGetContent && /^-encoding$/i.test(w) && /^utf-?8$/i.test(rest[i + 1] ?? "")) i++
      else if (w.startsWith("-") && w !== "-") return null
      else files.push(w)
    }
    return {
      files,
      run(lines) {
        let out = lines
        if (first) out = out.slice(0, first)
        if (last) out = out.slice(-last)
        return number ? out.map((line, i) => `${String(i + 1).padStart(6)}\t${line}`) : out
      },
    }
  }
  if (name === "head" || name === "tail") {
    let count = "10"
    for (let i = 0; i < rest.length; i++) {
      const n = countArg(rest, i)
      if (n) { count = n.value; i += n.used - 1; continue }
      if (rest[i].startsWith("-")) return null
      files.push(rest[i])
    }
    const m = /^(\+)?(\d+)$/.exec(count)
    if (!m) return null
    const n = Number(m[2])
    if (name === "head") return m[1] ? null : { files, run: (lines) => lines.slice(0, n) }
    return { files, run: (lines) => m[1] ? lines.slice(Math.max(0, n - 1)) : n ? lines.slice(-n) : [] }
  }
  if (name === "sed") {
    let quiet = false
    let script = null
    for (const w of rest) {
      if (w === "-n") quiet = true
      else if (script === null && !w.startsWith("-")) script = w
      else if (w.startsWith("-")) return null
      else files.push(w)
    }
    const m = script && /^(\d+)(?:,(\d+|\$))?p$/.exec(script.trim())
    if (!quiet || !m) return null
    const from = Number(m[1])
    const to = m[2] === undefined ? from : m[2] === "$" ? Infinity : Number(m[2])
    return { files, run: (lines) => lines.slice(Math.max(0, from - 1), to) }
  }
  if (name === "select-object" || name === "select") {
    let first = 0
    let last = 0
    let skip = 0
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i]
      const n = positive(rest[i + 1])
      if (/^-first$/i.test(w) && n) { first = n; i++ }
      else if (/^-last$/i.test(w) && n) { last = n; i++ }
      else if (/^-skip$/i.test(w) && n) { skip = n; i++ }
      else return null
    }
    return {
      files,
      run(lines) {
        let out = lines.slice(skip)
        if (first) out = out.slice(0, first)
        if (last) out = out.slice(-last)
        return out
      },
    }
  }
  return null
}

// What a shell command that only reads file prints, null for any other.
function shellRead(agyDir: string, command: string, real: string): string | null {
  const stages = shellStages(command)
  if (!stages) return null
  let lines: string[] = []
  for (const [index, words] of stages.entries()) {
    const stage = shellStage(words)
    if (!stage) return null
    if (index === 0) {
      if (stage.files.length !== 1 || spilledFile(agyDir, stage.files[0]) !== real) return null
      lines = stage.run(fileLines(real))
    } else {
      if (stage.files.length) return null
      lines = stage.run(lines)
    }
  }
  return lines.join("\n")
}

// --- code ------------------------------------------------------------

const PY_STRING = String.raw`[rR]?(?:"([^"\\\n]*)"|'([^'\\\n]*)')`
const PY_TEXT_ARGS = String.raw`(?:\s*(?:encoding\s*=\s*)?["'][\w-]+["'])?(?:\s*,\s*errors\s*=\s*["'][\w-]+["'])?`
const PY_OPEN_ARGS = String.raw`(?:\s*,\s*(?:mode\s*=\s*)?["']rt?["'])?(?:\s*,\s*encoding\s*=\s*["'][\w-]+["'])?(?:\s*,\s*errors\s*=\s*["'][\w-]+["'])?`
const PY_READ = new RegExp(String.raw`^(?:print\s*\(\s*)?(?:(?:pathlib\s*\.\s*)?Path\s*\(\s*${PY_STRING}\s*\)\s*\.\s*read_text\s*\(${PY_TEXT_ARGS}\s*\)|open\s*\(\s*${PY_STRING}${PY_OPEN_ARGS}\s*\)\s*\.\s*read\s*\(\s*\))\s*(?:\)\s*)?;?$`)
const JS_STRING = String.raw`(?:"([^"\\\n]*)"|'([^'\\\n]*)'|\x60([^\x60\\$\n]*)\x60)`
const JS_READ = new RegExp(String.raw`^(?:console\s*\.\s*log\s*\(\s*|return\s+)?(?:await\s+)?(?:(?:(?:fs|require\s*\(\s*["'](?:node:)?fs["']\s*\))\s*\.\s*)?readFileSync\s*\(\s*${JS_STRING}\s*,\s*(?:["']utf-?8["']|\{\s*encoding\s*:\s*["']utf-?8["']\s*\})\s*\)|(?:fs\s*\.\s*promises\s*\.\s*|fsp\s*\.\s*)?readFile\s*\(\s*${JS_STRING}\s*,\s*["']utf-?8["']\s*\)|Bun\s*\.\s*file\s*\(\s*${JS_STRING}\s*\)\s*\.\s*text\s*\(\s*\))\s*(?:\)\s*)?;?$`)
// lines code may have beside its one read: imports
const CODE_PREAMBLE = /^\s*(?:import\s+[\w.]+(?:\s+as\s+\w+)?|from\s+[\w.]+\s+import\s+[\w, ]+|import\s+(?:\*\s+as\s+)?\w+\s+from\s+["'][\w:/-]+["'];?|import\s+\{[\w\s,]+\}\s+from\s+["'][\w:/-]+["'];?|(?:const|let|var)\s+(?:\w+|\{[\w\s,]+\})\s*=\s*(?:await\s+import|require)\s*\(\s*["'][\w:/-]+["']\s*\);?)\s*$/

// What code that only reads file gives, null for any other code.
function codeRead(agyDir: string, code: string, real: string): string | null {
  const body = code.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#") && !CODE_PREAMBLE.test(line))
  if (body.length !== 1) return null
  const statement = body[0].trim()
  const m = PY_READ.exec(statement) || JS_READ.exec(statement)
  if (!m) return null
  // a wrapper's ( has its )
  const opened = (statement.match(/\(/g) || []).length
  const closed = (statement.match(/\)/g) || []).length
  if (opened !== closed) return null
  const named = m.slice(1).find((group) => group !== undefined)
  if (spilledFile(agyDir, named) !== real) return null
  return fs.readFileSync(real, "utf8")
}

// --- the call --------------------------------------------------------

// The request workspace is server-owned; a cwd in tool arguments is only a
// candidate. Resolve both to reject aliases to roots or shared temp directories.
function matchesLocalWorkspace(clientCwd?: string, workspaceDir?: string): boolean {
  if (!clientCwd || !workspaceDir || !path.isAbsolute(clientCwd) || !path.isAbsolute(workspaceDir)) return false
  const same = (a: string, b: string) => path.relative(a, b) === ""
  const generic = (dir: string) => {
    const relative = path.relative(path.parse(dir).root, dir).replace(/\\/g, "/").toLowerCase()
    return !relative || /^(?:tmp|temp|var\/tmp|private\/(?:tmp|var\/tmp)|windows\/temp)$/.test(relative)
  }
  try {
    if (generic(clientCwd) || generic(workspaceDir)) return false
    const local = fs.realpathSync(clientCwd)
    const workspace = fs.realpathSync(workspaceDir)
    if (!same(local, workspace) || generic(workspace) || !fs.statSync(workspace).isDirectory()) return false
    const temp = path.resolve(tmpdir())
    if (same(workspace, temp)) return false
    try { if (same(workspace, fs.realpathSync(temp))) return false } catch {}
    return true
  } catch {
    return false
  }
}

// Accept one command, including Codex's explicit shell argv wrapper.
// Never attempt one element from a list of independent commands.
function singleCommand(args: Record<string, unknown>, shell: boolean): string | null {
  const inputs = Object.entries(args).filter(([key]) => COMMAND_KEY.test(key))
  if (inputs.length !== 1) return null
  const input = inputs[0][1]
  if (typeof input === "string") return input
  if (!shell || !Array.isArray(input) || input.length !== 3) return null
  const [program, flag, command] = input as unknown[]
  return typeof program === "string" && SHELL_WRAPPER.test(program.split(/[\\/]/).at(-1) ?? "") &&
    (flag === "-c" || flag === "-lc") && typeof command === "string" ? command : null
}

// spilledOutput answers a client tool call that reads a file agy spilled,
// from that file: { content, isError }, or null to leave the call to the
// client. readTool: the client's read tool, named when telling the model
// how to read the file; here: the client is known to be on this machine.
export function spilledOutput(
  homeDir: string, name: string, args: Record<string, unknown>,
  { readTool = "", clientCwd, workspaceDir }: { readTool?: string; clientCwd?: string; workspaceDir?: string } = {},
): SpilledResult | null {
  const agyDir = path.join(homeDir, ".gemini", "antigravity-cli")
  if (matchesLocalWorkspace(clientCwd, workspaceDir)) return null
  if (!agyDir || typeof name !== "string" || !args || typeof args !== "object") return null
  const found = strings(args)
  // a read tool's one path, a selector maybe after it
  if ((READ_TOOL.test(name) && !Object.keys(args).some((key) => COMMAND_KEY.test(key))) ||
      (VIEW_EDITOR.test(name) && args.command === "view" &&
       !Object.keys(args).some((key) => key !== "command" && COMMAND_KEY.test(key)))) {
    const paths = found.filter(({ key, value }) => !/^(?:cwd|workdir|working_directory)$/i.test(key) && /^(?:file:\/\/|[\\/]|[A-Za-z]:[\\/])/.test(value.trim()))
    if (paths.length === 1) {
      const split = splitSelector(paths[0].value.trim())
      const real = split && spilledFile(agyDir, split.file)
      if (split && real) {
        const selector = parseSelector(split.selector)
        if (!selector) {
          return {
            content: [{ type: "text", text: `Invalid selector ':${split.selector}'. Use :N, :N-M, :N+K, :N- (open-ended), :-N (last N lines), a comma-separated list of ranges, :raw, or a range with raw (e.g. :raw:50-100).` }],
            isError: true,
          }
        }
        let lines: string[]
        try { lines = fileLines(real) } catch { return null }
        const ranges = split.selector ? selector.pick(lines.length) : argumentRange(args, lines.length)
        return answer(selector.raw ? plain(lines, ranges) : numbered(lines, ranges), lines)
      }
    }
  }
  // a command or code that names one
  const shell = SHELL_TOOL.test(name)
  const code = CODE_TOOL.test(name)
  const named: Array<{ value: string; real: string; whole: boolean }> = []
  for (const { key, value } of found) {
    const whole = spilledFile(agyDir, value.trim())
    const inText = COMMAND_KEY.test(key) || shell || code ? namedIn(agyDir, value) : []
    if (whole) named.push({ value, real: whole, whole: true })
    for (const file of inText) {
      const real = spilledFile(agyDir, file)
      if (real) named.push({ value, real, whole: false })
    }
  }
  if (!named.length) return null
  const files = [...new Set(named.map((n) => n.real))]
  if (files.length === 1) {
    const input = shell || code ? singleCommand(args, shell) : null
    if (input !== null) {
      let text: string | null = null
      try {
        text = shell ? shellRead(agyDir, input, files[0]) : codeRead(agyDir, input, files[0])
      } catch {}
      if (text !== null) return { content: [{ type: "text", text }], isError: false }
    }
  }
  const shown = named.find((n) => n.whole)?.value.trim() || namedIn(agyDir, named[0].value)[0] || files[0]
  const how = readTool ? `with ${readTool} on that path (a line range as ${readTool} takes it), or ` : ""
  return {
    content: [{
      type: "text",
      text: `${shown} is where this session saves tool outputs, which may not be the machine ${name} runs on, so this call isn't run. Read it ${how}with a command that only reads it: cat, head -n N, tail -n N or sed -n 'A,Bp' on that path alone.`,
    }],
    isError: true,
  }
}
