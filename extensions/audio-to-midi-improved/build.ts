import * as esbuild from "esbuild";
import * as fs from "node:fs";

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const production = process.argv.includes("--production");

await esbuild.build({
  entryPoints: ["src/extension.ts"],
  outfile: manifest.entry,
  bundle: true,
  format: "cjs",
  platform: "node",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  ignoreAnnotations: true,
  // In the Extension Host a global lookup (`Math`, `Infinity`, ...) goes through a slow interceptor (~100 ns), which makes
  // Math.max / Math.abs / Math.exp in hot loops 5-15x slower than in plain Node. The host evaluates the bundle as a script in
  // the global context, so the whole bundle is wrapped in a function whose locals bind those globals once: every reference
  // (ours and the dependencies') then becomes a fast local access. (`module` / `exports` come from the outer scope.)
  banner: {
    js: '"use strict"; (function () { var Math = globalThis.Math, Infinity = globalThis.Infinity, NaN = globalThis.NaN, ' +
      "Number = globalThis.Number, Array = globalThis.Array, Map = globalThis.Map, Set = globalThis.Set, " +
      "Float32Array = globalThis.Float32Array, Float64Array = globalThis.Float64Array, Int32Array = globalThis.Int32Array, " +
      "Uint8Array = globalThis.Uint8Array, Int8Array = globalThis.Int8Array, Int16Array = globalThis.Int16Array;",
  },
  footer: { js: "})();" },
  loader: { ".html": "text" },
});

// Stage onnxruntime-node (native addon + JS) for the MuScriptor model. The bundle
// loads it at runtime from ort/; `npm run package` ships the ort/ folder. The folder
// is deliberately not named node_modules (the packager skips those), so the
// onnxruntime-common import is rewritten to a relative path.
const ortRoot = "ort";
fs.rmSync(ortRoot, { recursive: true, force: true });
for (const pkg of ["onnxruntime-node", "onnxruntime-common"]) {
  const dest = `${ortRoot}/${pkg}`;
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(`node_modules/${pkg}/package.json`, `${dest}/package.json`);
  fs.cpSync(`node_modules/${pkg}/dist`, `${dest}/dist`, { recursive: true });
}
for (const f of fs.readdirSync(`${ortRoot}/onnxruntime-node/dist`)) {
  if (!f.endsWith(".js")) continue;
  const fp = `${ortRoot}/onnxruntime-node/dist/${f}`;
  fs.writeFileSync(
    fp,
    fs.readFileSync(fp, "utf8").replaceAll('require("onnxruntime-common")', 'require("../../onnxruntime-common")'),
  );
}
for (const platform of ["darwin", "win32"]) {
  fs.cpSync(
    `node_modules/onnxruntime-node/bin/napi-v6/${platform}`,
    `${ortRoot}/onnxruntime-node/bin/napi-v6/${platform}`,
    { recursive: true },
  );
}
fs.writeFileSync(
  `${ortRoot}/realm.cjs`,
  "// Loaded through the same require as onnxruntime-node so these constructors share its realm.\n" +
    "module.exports = { Float32Array, Int32Array, BigInt64Array };\n",
);
