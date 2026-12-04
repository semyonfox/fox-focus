import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parseSync } from "vite";

const baselinePath = "scripts/comment-baseline.json";
const jsExtensions = new Set([".js", ".jsx", ".cjs", ".mjs", ".ts", ".tsx", ".cts", ".mts"]);
const hashExtensions = new Set([".sh", ".yaml", ".yml", ".toml"]);
const hashFiles = new Set(["Dockerfile", "Jenkinsfile", ".dockerignore", ".gitignore"]);
const excluded = /(^|\/)(node_modules|vendor|third_party|bower_components|dist|build|coverage|generated|__generated__|fixtures|\.expo)\/|\.(generated|gen)\.[^/]+$|\.min\.(js|css)$/;
const generatedHeader = /^(?:\s*\/\/|\s*\/\*+|\s*\*|\s*#|\s*<!--)\s*(?:@generated\b|(?:this file is )?(?:auto-?generated|automatically generated)\b|do not edit\b)/im;

function matches(source, pattern) {
    return [...source.matchAll(pattern)]
        .flatMap(match => {
            const value = match.slice(1).find(group => group !== undefined);
            return value === undefined ? [] : [{ start: match.index, end: match.index + match[0].length, value }];
        });
}

function supported(path) {
    const extension = extname(path);
    return jsExtensions.has(extension) || hashExtensions.has(extension)
        || hashFiles.has(basename(path)) || basename(path) === ".oxlintrc.json"
        || [".css", ".jsonc", ".html", ".svg", ".py"].includes(extension);
}

function comments(path, source) {
    const extension = extname(path);
    if (jsExtensions.has(extension)) {
        const result = parseSync(path, source);
        if (result.errors.length) throw new Error(`Cannot count comments in ${path}. Fix its syntax first.`);
        return result.comments;
    }
    if (extension === ".css" || basename(path) === ".oxlintrc.json" || extension === ".jsonc") {
        return matches(source, extension === ".css"
            ? /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*([\s\S]*?)\*\//g
            : /"(?:\\[\s\S]|[^"\\])*"|\/\/([^\n]*)|\/\*([\s\S]*?)\*\//g);
    }
    if (extension === ".html" || extension === ".svg") {
        return matches(source, /<!--([\s\S]*?)-->|<(?:"[^"]*"|'[^']*'|[^"'>])*?>/g);
    }
    if (hashExtensions.has(extension) || hashFiles.has(basename(path))) {
        return matches(source, /"(?:\\.|[^"\\\n])*"|'(?:[^'\n])*'|(?<!\S)#(.*)/g);
    }
    if (extension === ".py") {
        return JSON.parse(execFileSync("python3", ["-c", `
import io, json, sys, tokenize
source = sys.stdin.read()
offsets = [0]
for line in source.splitlines(keepends=True):
    offsets.append(offsets[-1] + len(line.encode("utf-16-le")) // 2)
print(json.dumps([
    dict(start=start, end=start + len(token.string.encode("utf-16-le")) // 2, value=token.string[1:])
    for token in tokenize.generate_tokens(io.StringIO(source).readline)
    if token.type == tokenize.COMMENT
    for start in [offsets[token.start[0] - 1] + len(token.line[:token.start[1]].encode("utf-16-le")) // 2]
]))
`], { input: source, encoding: "utf8" }));
    }
    return [];
}

function exempt(value, start, source) {
    const body = value.trim().replace(/^[*!]+\s*/, "");
    return (start === 0 && source.startsWith("#!"))
        || /^(?:(?:eslint|oxlint|stylelint)-(?:disable|enable)\b|eslint(?:-env)?\s|biome-ignore\b|prettier-ignore\b|shellcheck\s+\w+=|(?:fmt|ruff):|@ts-(?:expect-error|ignore|nocheck|check)\b|nolint\b|noqa\b|type:\s*ignore\b|pragma\b|syntax=|check=|escape=|\/\s*<reference\b|@vite-ignore\b|[@#]__PURE__\b|istanbul ignore\b)/i.test(body)
        || /^(?:@license\b|SPDX-License-Identifier:|Copyright\b)/i.test(body)
        || /^ADR-\d{4}\.?$/.test(body);
}

const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\0").filter(Boolean);
const current = {};
const list = process.argv[2] === "--list";
for (const path of [...new Set(paths)].sort()) {
    if (!supported(path) || excluded.test(path) || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const source = readFileSync(path, "utf8");
    if (source.includes("\0") || generatedHeader.test(source.split("\n", 10).join("\n"))) continue;
    const entries = comments(path, source).filter(({ value, start }) => !exempt(value, start, source));
    const count = entries.reduce((sum, { start, end }) => sum + source.slice(start, end).split("\n").length, 0);
    if (count) current[path] = count;
    if (list) {
        for (const { start, end } of entries) {
            const line = source.slice(0, start).split("\n").length;
            console.log(`${path}:${line} ${JSON.stringify(source.slice(start, end))}`);
        }
    }
}

if (process.argv[2] === "--print-baseline") {
    console.log(JSON.stringify(current, null, 2));
} else if (!list) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
        throw new Error(`${baselinePath} must map file names to positive comment line counts.`);
    }
    for (const path of [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort()) {
        const actual = current[path] ?? 0;
        const listed = Object.hasOwn(baseline, path);
        const expected = listed ? baseline[path] : 0;
        if (actual === expected && listed === (actual > 0)) continue;
        console.error(`${path}: ${actual} comment lines, baseline ${expected}. Remove redundant comments or update ${baselinePath} in this PR.`);
        process.exitCode = 1;
    }
}
