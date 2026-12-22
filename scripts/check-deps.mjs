import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const ROOT = resolve(".");
const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else if (/\.ts$/.test(name)) acc.push(full);
  }
  return acc;
}

function resolveImport(fromFile, spec) {
  const base = normalize(join(dirname(fromFile), spec));
  for (const cand of [base, `${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(cand) && statSync(cand).isFile()) return relative(ROOT, cand).replaceAll("\\", "/");
  }
  return null;
}

const files = walk(join(ROOT, "server"));
const adj = new Map();
const errors = [];

for (const file of files) {
  const rel = relative(ROOT, file).replaceAll("\\", "/");
  const text = readFileSync(file, "utf8");
  const deps = new Set();
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2];
    if (!spec || !spec.startsWith(".")) continue;
    const target = resolveImport(file, spec);
    if (!target) errors.push(`Unresolved import in ${rel}: ${spec}`);
    else deps.add(target);
  }
  adj.set(rel, [...deps]);
}

let idx = 0;
const stack = [];
const indices = new Map();
const low = new Map();
const onStack = new Set();
const cycles = [];

function scc(v) {
  indices.set(v, idx);
  low.set(v, idx);
  idx++;
  stack.push(v);
  onStack.add(v);
  for (const w of adj.get(v) ?? []) {
    if (!indices.has(w)) {
      scc(w);
      low.set(v, Math.min(low.get(v), low.get(w)));
    } else if (onStack.has(w)) {
      low.set(v, Math.min(low.get(v), indices.get(w)));
    }
  }
  if (low.get(v) === indices.get(v)) {
    const comp = [];
    while (true) {
      const w = stack.pop();
      onStack.delete(w);
      comp.push(w);
      if (w === v) break;
    }
    if (comp.length > 1) cycles.push(comp.sort());
  }
}

for (const v of adj.keys()) if (!indices.has(v)) scc(v);
for (const c of cycles) errors.push(`Circular dependency: ${c.join(" <-> ")}`);

if (errors.length) {
  console.error("tyaga-api dependency check failed:\n- " + errors.join("\n- "));
  process.exit(1);
}
console.log(`tyaga-api dependency check OK (${files.length} server files, 0 cycles).`);
