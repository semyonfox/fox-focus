import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, extname } from "node:path";

const tokenLimit = 5000;
const byteLimit = tokenLimit * 4;
const baselinePath = "scripts/token-size-baseline.json";

const lockfiles = new Set([
    "pnpm-lock.yaml",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "uv.lock",
    "Gemfile.lock",
    "composer.lock",
    "go.sum",
]);
const vendoredPath = /(^|\/)(node_modules|vendor|third_party|bower_components)\//;
const generatedPath =
    /(^|\/)(dist|build|coverage|generated|__generated__|\.expo)\/|\.(generated|gen)\.[^/]+$|\.min\.(js|css)$|\.map$|\.d\.ts$/;
const generatedMarker = /@generated|DO NOT EDIT|auto-?generated|automatically generated/i;

function git(args, options = {}) {
    return execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024, ...options });
}

function stagedPaths() {
    const output = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).toString();
    return output.split("\0").filter(Boolean);
}

function trackedPaths() {
    return git(["ls-files", "-z"]).toString().split("\0").filter(Boolean);
}

// hook runs check the staged blob so unstaged edits cannot hide an oversized file
function readContent(path, staged) {
    return staged ? git(["cat-file", "blob", `:${path}`]) : readFileSync(path);
}

function readSize(path, staged) {
    return staged ? Number(git(["cat-file", "-s", `:${path}`]).toString().trim()) : readFileSync(path).length;
}

// same heuristic git uses: a NUL byte in the first 8000 bytes means binary
function isBinary(content) {
    return content.subarray(0, 8000).includes(0);
}

function isGenerated(content) {
    const head = content.subarray(0, 2000).toString("utf8").split("\n").slice(0, 10).join("\n");
    return generatedMarker.test(head);
}

function skipReason(path, content) {
    if (lockfiles.has(basename(path))) return "lockfile";
    if (vendoredPath.test(path)) return "vendored";
    if (generatedPath.test(path)) return "generated";
    if (isBinary(content)) return "binary";
    if (isGenerated(content)) return "generated";
    return undefined;
}

function oversized(paths, staged) {
    const result = [];
    for (const path of paths) {
        const size = readSize(path, staged);
        if (size <= byteLimit) continue;
        if (skipReason(path, readContent(path, staged))) continue;
        result.push({ path, size });
    }
    return result;
}

function parseBaseline(text) {
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${baselinePath} must be an object of path to byte size`);
    }
    for (const [path, size] of Object.entries(parsed)) {
        if (!Number.isInteger(size) || size <= 0) throw new Error(`${baselinePath}: bad size for ${path}`);
    }
    return parsed;
}

function readBaseline(staged) {
    try {
        return parseBaseline(staged ? git(["show", `:${baselinePath}`], { stdio: ["ignore", "pipe", "ignore"] }).toString() : readFileSync(baselinePath, "utf8"));
    } catch (error) {
        if (error instanceof SyntaxError) throw error;
        return {};
    }
}

function committedBaseline() {
    try {
        return parseBaseline(git(["show", `HEAD:${baselinePath}`], { stdio: ["ignore", "pipe", "ignore"] }).toString());
    } catch (error) {
        if (error instanceof SyntaxError) throw error;
        return {};
    }
}

function tokens(size) {
    return Math.ceil(size / 4).toLocaleString("en-GB");
}

function splitAdvice(path) {
    const ext = extname(path);
    if (/\.test\.[cm]?[jt]sx?$/.test(path)) {
        return [
            "split by feature: one test file per describe block or behaviour area, named after the module it covers",
            "move fixtures and sample payloads into a fixtures/ file and import them",
            "move shared setup helpers into a small test-helpers module",
        ];
    }
    if (ext === ".tsx" || ext === ".jsx") {
        return [
            "one component per file: move each child component into its own file next to this one",
            "move hooks into use<Name>.ts files and pure helpers into a plain .ts module",
            "move types and constants into <name>-model.ts so components only import what they need",
        ];
    }
    if ([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].includes(ext)) {
        return [
            "split by responsibility: one module per concern (routes, queries, validation, mapping)",
            "move types and interfaces into a <name>-types.ts or <name>-model.ts module",
            "move pure helpers and constants out so the remaining file reads top to bottom",
        ];
    }
    if ([".css", ".scss", ".less"].includes(ext)) {
        return [
            "split by component or view: one stylesheet per screen or component, imported where it is used",
            "move tokens (colours, spacing, fonts) into a tokens.css file",
        ];
    }
    if ([".json", ".yaml", ".yml", ".toml"].includes(ext)) {
        return [
            "move fixtures or sample data into separate files per case",
            "split config by environment or concern and merge it at load time",
        ];
    }
    if (ext === ".md") {
        return ["split by section into separate docs pages and link them from an index"];
    }
    if (ext === ".py") {
        return ["split into a package: one module per responsibility, with types and constants in their own module"];
    }
    if ([".rs", ".go", ".java", ".kt", ".c", ".cpp", ".h"].includes(ext)) {
        return ["split into submodules or files by responsibility, keeping public types in their own file"];
    }
    return ["split the file by responsibility into smaller files"];
}

function sizeProblems(files, baseline) {
    const problems = [];
    for (const { path, size } of files) {
        const allowed = baseline[path];
        if (allowed !== undefined && size <= allowed) continue;
        const reason =
            allowed === undefined
                ? `is ${size.toLocaleString("en-GB")} bytes (~${tokens(size)} tokens), over the ${tokenLimit.toLocaleString("en-GB")} token limit.`
                : `grew to ${size.toLocaleString("en-GB")} bytes (~${tokens(size)} tokens). Its baseline is ${allowed.toLocaleString("en-GB")} bytes and may only shrink.`;
        problems.push(`${path} ${reason}\n${splitAdvice(path).map((line) => `  - ${line}`).join("\n")}`);
    }
    return problems;
}

function report(problems) {
    if (problems.length === 0) return 0;
    console.error("token size check failed\n");
    console.error(problems.join("\n\n"));
    console.error("\nsplit the file instead of raising its baseline. After shrinking a baselined file, run `node scripts/check-token-size.mjs --update-baseline`.");
    return 1;
}

function checkStaged() {
    const staged = stagedPaths();
    const baseline = readBaseline(true);
    const problems = [];

    if (staged.includes(baselinePath)) {
        const before = committedBaseline();
        for (const [path, size] of Object.entries(baseline)) {
            if (!(path in before)) problems.push(`${baselinePath}: new entry ${path}. The baseline may only shrink.`);
            else if (size > before[path]) problems.push(`${baselinePath}: ${path} raised from ${before[path]} to ${size} bytes. The baseline may only shrink.`);
        }
    }

    problems.push(...sizeProblems(oversized(staged, true), baseline));
    return report(problems);
}

function checkTracked() {
    return report(sizeProblems(oversized(trackedPaths(), false), readBaseline(false)));
}

function listTracked() {
    const baseline = readBaseline(false);
    for (const { path, size } of oversized(trackedPaths(), false).sort((a, b) => b.size - a.size)) {
        const note = baseline[path] === undefined ? "not baselined" : `baseline ${baseline[path]}`;
        console.log(`${String(size).padStart(8)} bytes  ~${tokens(size).padStart(7)} tokens  ${path}  (${note})`);
    }
    return 0;
}

// baseline updates can only shrink or drop entries, even if a tracked file has grown
function updateBaseline() {
    const baseline = readBaseline(false);
    const current = new Map(oversized(trackedPaths(), false).map(({ path, size }) => [path, size]));
    const next = {};
    for (const [path, size] of Object.entries(baseline).sort(([a], [b]) => a.localeCompare(b))) {
        const now = current.get(path);
        if (now !== undefined) next[path] = Math.min(size, now);
    }
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`${baselinePath}: ${Object.keys(baseline).length} -> ${Object.keys(next).length} entries`);
    return 0;
}

const mode = process.argv[2];
if (mode === "--list") process.exitCode = listTracked();
else if (mode === "--update-baseline") process.exitCode = updateBaseline();
else if (mode === "--check") process.exitCode = checkTracked();
else process.exitCode = checkStaged();
