import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");
const ENTRY = resolve(import.meta.dir, "../client/index.ts");
/**
 * `import`/`export … from`, side-effect and dynamic imports, `import type` included: Bun's own
 * scanner drops type-only imports, and a consumer's compiler still needs what they name.
 */
const SPECIFIERS = /(?:^|[\s;])(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']|(?:^|[\s;])import\s*\(?\s*["']([^"']+)["']/g;

/** every file the entry reaches, and each import in them that is not a relative path */
function closure(entry: string): { files: string[]; foreign: string[] } {
  const files = new Set<string>();
  const foreign: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const [, from, bare] of readFileSync(file, "utf8").matchAll(SPECIFIERS)) {
      const specifier = (from ?? bare)!;
      if (specifier.startsWith(".")) queue.push(sourceOf(file, specifier));
      else foreign.push(`${relative(ROOT, file)}: ${specifier}`);
    }
  }
  return { files: [...files].map((file) => relative(ROOT, file)).sort(), foreign };
}

function sourceOf(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  const found = [`${base}.ts`, join(base, "index.ts"), base].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  if (!found) throw new Error(`${specifier}, imported by ${relative(ROOT, from)}, is not a file`);
  return found;
}

describe("the Redis client a consumer imports", () => {
  const { files, foreign } = closure(ENTRY);

  it("reaches only relative imports: no viem, nothing of Bun or Node, no `@/` alias", () => {
    expect(foreign).toEqual([]);
  });

  it("would be told by the walk, which sees viem and the alias where they are", () => {
    expect(closure(resolve(ROOT, "src/pools/v2/core/abi.ts")).foreign).toEqual([
      "src/pools/v2/core/abi.ts: viem", "src/pools/v2/core/abi.ts: @/pools/v2/float/cpmm-abi",
    ]);
    expect(closure(resolve(ROOT, "src/pools/v4/core/types.ts")).foreign).toEqual([
      "src/pools/v4/core/types.ts: viem", "src/pools/v4/core/types.ts: @/types/chains", "src/pools/v4/core/types.ts: @/types/subgraph",
    ]);
  });

  it("reaches the contract, the client and the families' math, and no tracker code", () => {
    expect(files.filter((file) => !/^src\/redis\/(contract|client\/[\w-]+)\.ts$/.test(file) && !/^src\/pools\/(v[234]\/core|clmm)\/[\w-]+\.ts$/.test(file))).toEqual([]);
    expect(files.filter((file) => readFileSync(join(ROOT, file), "utf8").includes("Bun."))).toEqual([]);
  });
});
