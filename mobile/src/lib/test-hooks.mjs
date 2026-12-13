import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@shared/")) {
    const name = specifier.slice("@shared/".length);
    return { url: pathToFileURL(path.join(repoRoot, "src", `${name}.ts`)).href, shortCircuit: true };
  }
  if (specifier.startsWith(".") && path.extname(specifier) === "") {
    if (!context.parentURL) return nextResolve(specifier, context);
    return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && (url.endsWith(".ts") || url.endsWith(".tsx"))) {
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "strip" });
    return { format: "module", source, shortCircuit: true };
  }
  return nextLoad(url, context);
}
